// Сайт «Family Smile»: сервер без внешних зависимостей (Node 22.5+, встроенный SQLite)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'clinic.db'));

// ---- пароль и ключ сессий ----
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString('hex');
  console.log('\nADMIN_PASSWORD не задан. Временный пароль админки:', ADMIN_PASSWORD, '\n');
}
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('s:' + ADMIN_PASSWORD).digest('hex');

// ---- схема ----
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, topic TEXT, status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS doctors(id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS services(id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT, price TEXT, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
`);
if (!db.prepare('SELECT COUNT(*) c FROM doctors').get().c) {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
  const d = db.prepare('INSERT INTO doctors(name,role,sort) VALUES(?,?,?)');
  seed.doctors.forEach((x, i) => d.run(x[0], x[1], i));
  const s = db.prepare('INSERT INTO services(title,description,price,sort) VALUES(?,?,?,?)');
  seed.services.forEach((x, i) => s.run(x[0], x[1], x[2] || '', i));
  const k = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)');
  Object.entries(seed.settings).forEach(([a, b]) => k.run(a, b));
}

// ---- утилиты ----
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function makeToken() { const exp = String(Date.now() + 12 * 3600e3); return exp + '.' + sign(exp); }
function validToken(t) { const [exp, sig] = String(t || '').split('.'); return !!sig && Number(exp) > Date.now() && safeEq(sig, sign(exp)); }
function cookie(req, name) { const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; }
const isAdmin = (req) => validToken(cookie(req, 'adm'));
const json = (res, code, obj, extra = {}) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }); res.end(JSON.stringify(obj)); };
function body(req) {
  return new Promise((resolve, reject) => {
    let s = ''; req.on('data', (c) => { s += c; if (s.length > 20000) { reject(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('json')); } });
  });
}
// простой лимит: не больше 5 заявок в 10 минут с одного IP, и 10 попыток входа
const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < ms);
  arr.push(now); hits.set(key, arr); return arr.length > max;
}
const ip = (req) => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();

async function notify(lead) {
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID;
  if (!t || !c) return;
  const text = `Новая заявка с сайта\nИмя: ${lead.name}\nТелефон: ${lead.phone}\nТема: ${lead.topic || '-'}`;
  try { await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: c, text }) }); } catch (e) { console.error('telegram:', e.message); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const PUB = path.join(__dirname, 'public');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  try {
    // ---------- публичное API ----------
    if (p === '/api/content' && req.method === 'GET') {
      const settings = Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map((r) => [r.key, r.value]));
      return json(res, 200, {
        settings,
        doctors: db.prepare('SELECT id,name,role FROM doctors ORDER BY sort,id').all(),
        services: db.prepare('SELECT id,title,description,price FROM services ORDER BY sort,id').all(),
      });
    }
    if (p === '/api/leads' && req.method === 'POST') {
      if (limited('lead:' + ip(req), 5, 10 * 60e3)) return json(res, 429, { error: 'Слишком много заявок, попробуйте позже' });
      const b = await body(req);
      if (b.website) return json(res, 200, { ok: true }); // ловушка для ботов
      const name = clip(b.name, 80), phone = clip(b.phone, 30), topic = clip(b.topic, 80);
      if (name.length < 2 || phone.replace(/\D/g, '').length < 10) return json(res, 400, { error: 'Проверьте имя и телефон' });
      const r = db.prepare('INSERT INTO leads(name,phone,topic) VALUES(?,?,?)').run(name, phone, topic);
      notify({ name, phone, topic });
      return json(res, 201, { ok: true, id: Number(r.lastInsertRowid) });
    }

    // ---------- вход ----------
    if (p === '/api/login' && req.method === 'POST') {
      if (limited('login:' + ip(req), 10, 10 * 60e3)) return json(res, 429, { error: 'Слишком много попыток' });
      const b = await body(req);
      if (!safeEq(clip(b.password, 200), ADMIN_PASSWORD)) return json(res, 401, { error: 'Неверный пароль' });
      const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
      return json(res, 200, { ok: true }, { 'Set-Cookie': `adm=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
    }
    if (p === '/api/logout' && req.method === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': 'adm=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });

    // ---------- админ API ----------
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { error: 'Нужен вход' });
      const parts = p.split('/').slice(3); // [resource, id?]
      const [res1, idRaw] = parts; const id = Number(idRaw);
      if (res1 === 'leads') {
        if (req.method === 'GET' && !idRaw) return json(res, 200, db.prepare('SELECT * FROM leads ORDER BY id DESC LIMIT 1000').all());
        if (idRaw === 'export.csv' && req.method === 'GET') {
          const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
          const rows = db.prepare('SELECT * FROM leads ORDER BY id DESC').all();
          const csv = '\ufeffid;имя;телефон;тема;статус;дата\n' + rows.map((r) => [r.id, r.name, r.phone, r.topic, r.status, r.created_at].map(q).join(';')).join('\n');
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="leads.csv"' }); return res.end(csv);
        }
        if (req.method === 'PATCH' && id) { const b = await body(req); const st = ['new', 'called', 'done', 'spam'].includes(b.status) ? b.status : 'new'; db.prepare('UPDATE leads SET status=? WHERE id=?').run(st, id); return json(res, 200, { ok: true }); }
        if (req.method === 'DELETE' && id) { db.prepare('DELETE FROM leads WHERE id=?').run(id); return json(res, 200, { ok: true }); }
      }
      if (res1 === 'doctors') {
        if (req.method === 'POST') { const b = await body(req); const n = clip(b.name, 120); if (!n) return json(res, 400, { error: 'Нужно имя' }); const r = db.prepare('INSERT INTO doctors(name,role,sort) VALUES(?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM doctors))').run(n, clip(b.role, 120)); return json(res, 201, { id: Number(r.lastInsertRowid) }); }
        if (req.method === 'PUT' && id) { const b = await body(req); db.prepare('UPDATE doctors SET name=?,role=? WHERE id=?').run(clip(b.name, 120), clip(b.role, 120), id); return json(res, 200, { ok: true }); }
        if (req.method === 'DELETE' && id) { db.prepare('DELETE FROM doctors WHERE id=?').run(id); return json(res, 200, { ok: true }); }
      }
      if (res1 === 'services') {
        if (req.method === 'POST') { const b = await body(req); const t = clip(b.title, 120); if (!t) return json(res, 400, { error: 'Нужно название' }); const r = db.prepare('INSERT INTO services(title,description,price,sort) VALUES(?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM services))').run(t, clip(b.description, 300), clip(b.price, 60)); return json(res, 201, { id: Number(r.lastInsertRowid) }); }
        if (req.method === 'PUT' && id) { const b = await body(req); db.prepare('UPDATE services SET title=?,description=?,price=? WHERE id=?').run(clip(b.title, 120), clip(b.description, 300), clip(b.price, 60), id); return json(res, 200, { ok: true }); }
        if (req.method === 'DELETE' && id) { db.prepare('DELETE FROM services WHERE id=?').run(id); return json(res, 200, { ok: true }); }
      }
      if (res1 === 'settings' && req.method === 'PUT') {
        const b = await body(req); const st = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
        for (const k of ['phone', 'address', 'hours']) if (k in b) st.run(k, clip(b[k], 200));
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'Не найдено' });
    }

    // ---------- статические файлы ----------
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Метод не поддерживается' });
    let file = p === '/' ? '/index.html' : p === '/admin' ? '/admin.html' : p;
    const full = path.normalize(path.join(PUB, file));
    if (!full.startsWith(PUB + path.sep)) return json(res, 403, { error: 'Нет доступа' });
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' }); res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (e) {
    if (e.message === 'big' || e.message === 'json') return json(res, 400, { error: 'Некорректный запрос' });
    console.error(e); json(res, 500, { error: 'Ошибка сервера' });
  }
});
server.listen(PORT, () => console.log(`Сайт: http://localhost:${PORT}   Админка: http://localhost:${PORT}/admin`));

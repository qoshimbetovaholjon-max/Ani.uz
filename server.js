require('dotenv').config();
const express = require('express'), path = require('path'), fs = require('fs'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite'), multer = require('multer'), bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken'), rateLimit = require('express-rate-limit');

const PORT = process.env.PORT || 3000, SECRET = process.env.JWT_SECRET || '';
const KEY = process.env.ANTHROPIC_API_KEY, MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const MAXV = (+process.env.MAX_VIDEO_MB || 2048) * 1024 * 1024;
if (SECRET.length < 16) { console.error('.env faylida JWT_SECRET (kamida 16 belgi) kerak'); process.exit(1); }

const DATA = path.join(__dirname, 'data'), UP = path.join(DATA, 'uploads');
fs.mkdirSync(UP, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'aniuz.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','admin')), created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS animes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, genre TEXT DEFAULT 'Boshqa', year INTEGER,
  description TEXT DEFAULT '', cover TEXT, video TEXT, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS subtitles(
  id INTEGER PRIMARY KEY AUTOINCREMENT, anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  lang TEXT NOT NULL DEFAULT 'uz', vtt TEXT NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(anime_id, lang));
CREATE INDEX IF NOT EXISTS idx_anime_title ON animes(title);
`);
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
  if (!process.env.OWNER_PASS || process.env.OWNER_PASS.length < 8) { console.error('.env: OWNER_PASS (kamida 8 belgi) kerak'); process.exit(1); }
  db.prepare('INSERT INTO users(username,password_hash,role) VALUES(?,?,?)')
    .run(process.env.OWNER_USER || 'owner', bcrypt.hashSync(process.env.OWNER_PASS, 12), 'owner');
  console.log('Ega hisobi yaratildi.');
}

// ---------- Yuklash ----------
const IMG = ['.jpg', '.jpeg', '.png', '.webp', '.gif'], VID = ['.mp4', '.webm', '.mkv', '.mov'];
const up = multer({
  storage: multer.diskStorage({
    destination: UP,
    filename: (q, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + path.extname(f.originalname).toLowerCase())
  }),
  limits: { fileSize: MAXV, files: 2 },
  fileFilter: (q, f, cb) => {
    const e = path.extname(f.originalname).toLowerCase();
    const ok = f.fieldname === 'cover' ? IMG.includes(e) && f.mimetype.startsWith('image/')
      : f.fieldname === 'video' ? VID.includes(e) && f.mimetype.startsWith('video/') : false;
    cb(ok ? null : new Error('Fayl turi ruxsat etilmagan'), ok);
  }
});
const memUp = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
const rmFile = u => { if (u) fs.unlink(path.join(UP, path.basename(u)), () => {}); };

// ---------- Autentifikatsiya ----------
const auth = (...roles) => (req, res, next) => {
  try {
    const p = jwt.verify((req.headers.authorization || '').slice(7), SECRET);
    const u = db.prepare('SELECT id,username,role FROM users WHERE id=?').get(p.id);
    if (!u) throw 0;
    if (roles.length && !roles.includes(u.role)) return res.status(403).json({ error: 'Ruxsat yoʻq' });
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Kirish talab qilinadi' }); }
};
const wrap = f => (q, s, n) => Promise.resolve(f(q, s, n)).catch(n);

// ---------- Subtitr yordamchilari ----------
function parseSub(txt) {
  txt = txt.replace(/^\uFEFF/, '').replace(/\r/g, '').replace(/^WEBVTT[^\n]*\n/, '');
  return txt.split(/\n\n+/).map(b => {
    const l = b.trim().split('\n'); let k = /^\d+$/.test(l[0]) ? 1 : 0;
    if (!l[k] || !l[k].includes('-->')) return null;
    return { t: l[k].replace(/,/g, '.').trim(), s: l.slice(k + 1).join('\n') };
  }).filter(Boolean);
}
const toVtt = cues => 'WEBVTT\n\n' + cues.map((c, i) => `${i + 1}\n${c.t}\n${c.u}\n`).join('\n');
async function translate(texts) {
  if (!KEY) { const e = new Error('ANTHROPIC_API_KEY sozlanmagan'); e.status = 503; throw e; }
  const out = [];
  for (let i = 0; i < texts.length; i += 40) {
    const chunk = texts.slice(i, i + 40);
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, max_tokens: 4096,
        system: 'Siz anime subtitrlarini oʻzbek tiliga (lotin yozuvi) tarjima qiladigan tarjimonsiz. Foydalanuvchi JSON massiv beradi. Xuddi shu uzunlikdagi JSON massivni qaytaring: har bir element tarjima, qator uzilishlari (\\n) saqlansin. Ismlar oʻzgarmasin, ohang tabiiy boʻlsin. Faqat JSON qaytaring.',
        messages: [{ role: 'user', content: JSON.stringify(chunk) }]
      })
    });
    if (!r.ok) throw new Error('Tarjima xizmati xatosi: ' + r.status);
    const j = await r.json();
    const t = (j.content?.[0]?.text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    const arr = JSON.parse(t);
    if (!Array.isArray(arr) || arr.length !== chunk.length) throw new Error('Tarjima formati xato, qayta urining');
    out.push(...arr.map(String));
  }
  return out;
}

// ---------- API ----------
const app = express();
app.disable('x-powered-by');
app.use((q, s, n) => { s.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' }); n(); });
app.use(express.json({ limit: '2mb' }));
app.use('/uploads', express.static(UP, { maxAge: '7d' })); // Range (video oqimi) qoʻllab-quvvatlanadi
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Juda koʻp urinish, keyinroq qayta urining' } }),
  (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(req.body.username || ''));
    if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) return res.status(401).json({ error: 'Login yoki parol notoʻgʻri' });
    res.json({ token: jwt.sign({ id: u.id }, SECRET, { expiresIn: '12h' }), user: { username: u.username, role: u.role } });
  });
app.get('/api/me', auth(), (req, res) => res.json(req.user));

const SEL = 'SELECT a.*, EXISTS(SELECT 1 FROM subtitles s WHERE s.anime_id=a.id) AS has_sub FROM animes a';
app.get('/api/animes', (req, res) => {
  const q = '%' + String(req.query.q || '').replace(/[%_]/g, '') + '%', g = String(req.query.genre || '');
  res.json(db.prepare(`${SEL} WHERE a.title LIKE ? AND (?='' OR a.genre=?) ORDER BY a.id DESC`).all(q, g, g));
});
app.get('/api/animes/:id', (req, res) => {
  const a = db.prepare(SEL + ' WHERE a.id=?').get(req.params.id);
  a ? res.json(a) : res.status(404).json({ error: 'Topilmadi' });
});
app.get('/api/animes/:id/sub.vtt', (req, res) => {
  const s = db.prepare('SELECT vtt FROM subtitles WHERE anime_id=? AND lang=?').get(req.params.id, 'uz');
  if (!s) return res.sendStatus(404);
  res.type('text/vtt; charset=utf-8').send(s.vtt);
});
app.post('/api/animes', auth('owner', 'admin'), up.fields([{ name: 'cover', maxCount: 1 }, { name: 'video', maxCount: 1 }]), (req, res) => {
  const f = req.files || {}, cover = f.cover?.[0]?.filename, video = f.video?.[0]?.filename;
  const title = String(req.body.title || '').trim().slice(0, 120);
  if (!title) { rmFile(cover); rmFile(video); return res.status(400).json({ error: 'Nomi kerak' }); }
  const r = db.prepare('INSERT INTO animes(title,genre,year,description,cover,video,created_by) VALUES(?,?,?,?,?,?,?)').run(
    title, String(req.body.genre || 'Boshqa').slice(0, 40), parseInt(req.body.year) || null,
    String(req.body.description || '').slice(0, 2000), cover ? '/uploads/' + cover : null, video ? '/uploads/' + video : null, req.user.id);
  res.status(201).json({ id: r.lastInsertRowid });
});
app.delete('/api/animes/:id', auth('owner', 'admin'), (req, res) => {
  const a = db.prepare('SELECT cover,video FROM animes WHERE id=?').get(req.params.id);
  if (!a) return res.sendStatus(404);
  db.prepare('DELETE FROM animes WHERE id=?').run(req.params.id); rmFile(a.cover); rmFile(a.video);
  res.json({ ok: true });
});

// Avto tarjima: fayl yuklanadi, tarjima qaytadi (hali saqlanmaydi)
app.post('/api/subtitles/translate', auth('owner', 'admin'), memUp.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Subtitr fayli kerak' });
  const cues = parseSub(req.file.buffer.toString('utf8'));
  if (!cues.length) return res.status(400).json({ error: 'Fayl formati notoʻgʻri' });
  if (cues.length > 3000) return res.status(400).json({ error: 'Qatorlar soni 3000 dan oshmasin' });
  const tr = await translate(cues.map(c => c.s));
  res.json({ cues: cues.map((c, i) => ({ t: c.t, s: c.s, u: tr[i] })) });
}));
// Tahrirlangan tarjimani animega saqlash
app.put('/api/animes/:id/subtitle', auth('owner', 'admin'), (req, res) => {
  if (!db.prepare('SELECT 1 FROM animes WHERE id=?').get(req.params.id)) return res.sendStatus(404);
  const cues = req.body.cues;
  if (!Array.isArray(cues) || !cues.length || cues.some(c => typeof c.t !== 'string' || typeof c.u !== 'string' || !c.t.includes('-->')))
    return res.status(400).json({ error: 'Subtitr maʼlumoti notoʻgʻri' });
  db.prepare(`INSERT INTO subtitles(anime_id,lang,vtt) VALUES(?,?,?) ON CONFLICT(anime_id,lang) DO UPDATE SET vtt=excluded.vtt, updated_at=CURRENT_TIMESTAMP`)
    .run(req.params.id, 'uz', toVtt(cues));
  res.json({ ok: true });
});

// Foydalanuvchilar (faqat ega)
app.get('/api/users', auth('owner'), (q, res) => res.json(db.prepare('SELECT id,username,role,created_at FROM users ORDER BY id').all()));
app.post('/api/users', auth('owner'), (req, res) => {
  const u = String(req.body.username || '').trim(), p = String(req.body.password || '');
  if (!/^[a-zA-Z0-9_]{3,30}$/.test(u) || p.length < 8) return res.status(400).json({ error: 'Login 3–30 belgi (harf/raqam), parol kamida 8 belgi' });
  try { db.prepare('INSERT INTO users(username,password_hash,role) VALUES(?,?,?)').run(u, bcrypt.hashSync(p, 12), 'admin'); res.status(201).json({ ok: true }); }
  catch { res.status(409).json({ error: 'Bu login band' }); }
});
app.delete('/api/users/:id', auth('owner'), (req, res) => {
  const r = db.prepare("DELETE FROM users WHERE id=? AND role='admin'").run(req.params.id);
  r.changes ? res.json({ ok: true }) : res.status(404).json({ error: 'Admin topilmadi' });
});

// Qolgan barcha so'rovlar sayt sahifasiga yo'naltiriladi (API yo'llari bundan mustasno)
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return res.status(404).json({ error: 'Topilmadi' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'), err => { if (err) res.status(500).send('public/index.html topilmadi'); });
});

app.use((err, q, res, n) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Fayl juda katta' });
  console.error(err.message);
  res.status(err.status || (err instanceof multer.MulterError || /ruxsat/.test(err.message) ? 400 : 500)).json({ error: err.message });
});
app.listen(PORT, () => console.log('AniUz: http://localhost:' + PORT));

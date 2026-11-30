require('dotenv').config();
const express = require('express'), path = require('path'), fs = require('fs'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite'), multer = require('multer'), bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken'), rateLimit = require('express-rate-limit');
const { Readable } = require('stream');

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
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS episodes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, anime_id INTEGER NOT NULL REFERENCES animes(id) ON DELETE CASCADE,
  number INTEGER NOT NULL, title TEXT DEFAULT '', video TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(anime_id, number));
CREATE TABLE IF NOT EXISTS episode_subs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  lang TEXT NOT NULL DEFAULT 'uz', vtt TEXT NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(episode_id, lang));
-- eski bazadan koʻchirish (bir marta)
INSERT INTO episodes(anime_id,number,title,video) SELECT id,1,'1-qism',video FROM animes
  WHERE video IS NOT NULL AND video<>'' AND id NOT IN (SELECT anime_id FROM episodes);
INSERT OR IGNORE INTO episode_subs(episode_id,lang,vtt) SELECT e.id,'uz',s.vtt FROM subtitles s JOIN episodes e ON e.anime_id=s.anime_id AND e.number=1;
UPDATE animes SET video=NULL WHERE video IS NOT NULL;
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
const rmFile = u => { if (u && String(u).startsWith('/uploads/')) fs.unlink(path.join(UP, path.basename(u)), () => {}); };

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
    const l = b.trim().split('\n'); let k = (!l[0].includes('-->') && /^\d/.test(l[0])) ? 1 : 0;
    if (!l[k] || !l[k].includes('-->')) return null;
    return { t: l[k].replace(/,/g, '.').trim(), s: l.slice(k + 1).join('\n') };
  }).filter(Boolean);
}
const toVtt = cues => 'WEBVTT\n\n' + cues.map((c, i) => (i + 1) + '\n' + c.t + '\n' + c.u + '\n').join('\n');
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
    const t = (j.content?.[0]?.text || '').replace(/```(?:json)?/g, '').trim();
    const arr = JSON.parse(t);
    if (!Array.isArray(arr) || arr.length !== chunk.length) throw new Error('Tarjima formati xato, qayta urining');
    out.push(...arr.map(String));
  }
  return out;
}

// ---------- API ----------
const app = express();
app.disable('x-powered-by');
app.use((q, s, n) => { s.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'strict-origin-when-cross-origin' }); n(); });
app.use(express.json({ limit: '2mb' }));
app.use('/uploads', (req, res, n) => IMG.includes(path.extname(req.path).toLowerCase()) ? n() : res.sendStatus(404), express.static(UP, { maxAge: '7d' })); // faqat rasmlar ochiq, videolar yoʻq
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Juda koʻp urinish, keyinroq qayta urining' } }),
  (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(req.body.username || ''));
    if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) return res.status(401).json({ error: 'Login yoki parol notoʻgʻri' });
    res.json({ token: jwt.sign({ id: u.id }, SECRET, { expiresIn: '12h' }), user: { username: u.username, role: u.role } });
  });
app.get('/api/me', auth(), (req, res) => res.json(req.user));

// ---------- Havola yordamchilari ----------
// Havolani tozalaydi; YouTube, Vimeo va boshqalarni joylashtiriladigan (embed) manzilga aylantiradi
function embedUrl(u) {
  let m;
  if ((m = u.match(/(?:youtube\.com|youtube-nocookie\.com)\/(?:embed|shorts|live|v)\/([\w-]{6,})/) || u.match(/youtu\.be\/([\w-]{6,})/) || u.match(/youtube\.com\/watch\?(?:[^#]*&)?v=([\w-]{6,})/)))
    return 'https://www.youtube.com/embed/' + m[1] + '?rel=0&playsinline=1';
  if ((m = u.match(/vimeo\.com\/(?:video\/)?(\d{5,})/))) {
    const h = u.match(/[?&]h=(\w+)/) || u.match(/vimeo\.com\/\d+\/(\w{6,})/);
    return 'https://player.vimeo.com/video/' + m[1] + (h ? '?h=' + h[1] : '');
  }
  if ((m = u.match(/dailymotion\.com\/(?:embed\/)?video\/(\w+)/) || u.match(/dai\.ly\/(\w+)/))) return 'https://www.dailymotion.com/embed/video/' + m[1];
  if ((m = u.match(/rutube\.ru\/(?:video|play\/embed)\/([\da-f]{32})/))) return 'https://rutube.ru/play/embed/' + m[1];
  if ((m = u.match(/ok\.ru\/(?:video|videoembed)\/(\d+)/))) return 'https://ok.ru/videoembed/' + m[1];
  if ((m = u.match(/streamable\.com\/(?:e\/)?(\w{4,})/))) return 'https://streamable.com/e/' + m[1];
  return null;
}
function cleanUrl(u, kind) {
  u = String(u || '').trim();
  const fr = u.match(/<iframe[^>]*\ssrc=["']([^"']+)["']/i); // "embed kodi"ni ham qabul qiladi
  if (fr) u = fr[1].replace(/&amp;/g, '&').trim();
  if (u.slice(0, 2) === '//') u = 'https:' + u;
  if (!u) return null;
  if (u.length > 2000 || !/^https?:\/\//i.test(u) || /[\s"'<>]/.test(u)) return false;
  const m = u.match(/drive\.google\.com\/file\/d\/([\w-]+)/) || u.match(/drive\.google\.com\/(?:open|uc)\?(?:[^#]*&)?id=([\w-]+)/);
  if (m) return kind === 'cover' ? 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w800' : 'https://drive.google.com/file/d/' + m[1] + '/preview';
  return kind === 'video' ? (embedUrl(u) || u) : u;
}
// Toʻgʻridan-toʻgʻri video havolasi haqiqatan video ekanini saqlashdan oldin tekshiradi
async function probe(url) {
  if (EMBED.test(url) || url.startsWith('/uploads/')) return;
  let host; try { host = new URL(url).hostname; } catch { throw httpErr('Havola notoʻgʻri', 400); }
  if (PRIVATE.test(host)) throw httpErr('Bu havolani ishlatib boʻlmaydi', 400);
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-1', 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(8000) });
    const t = (r.headers.get('content-type') || '').toLowerCase();
    if (r.body) r.body.cancel().catch(() => {});
    if (!r.ok) throw new Error('status');
    if (t.startsWith('text/html')) throw httpErr('Bu havola video emas, veb-sahifa. YouTube, Vimeo, Drive yoki toʻgʻridan-toʻgʻri .mp4 havola kiriting.', 400);
  } catch (e) { if (e.status) throw e; throw httpErr('Havolaga ulanib boʻlmadi. Havolani tekshirib, qayta urinib koʻring.', 400); }
}
const httpErr = (msg, status) => Object.assign(new Error(msg), { status });
function addEpisode(animeId, body, file) {
  const video = file ? '/uploads/' + file.filename : cleanUrl(body.video_url, 'video');
  if (video === false) throw httpErr('Video havolasi notoʻgʻri (http:// yoki https:// bilan boshlansin)', 400);
  if (!video) throw httpErr('Video havolasi yoki fayl kerak', 400);
  const n = parseInt(body.number) || db.prepare('SELECT COALESCE(MAX(number),0)+1 AS n FROM episodes WHERE anime_id=?').get(animeId).n;
  try {
    return db.prepare('INSERT INTO episodes(anime_id,number,title,video) VALUES(?,?,?,?)')
      .run(animeId, n, String(body.ep_title || '').trim().slice(0, 120), video).lastInsertRowid;
  } catch { throw httpErr(n + '-qism allaqachon bor', 409); }
}

const SEL = `SELECT a.id,a.title,a.genre,a.year,a.description,a.cover,a.created_at,
  (SELECT COUNT(*) FROM episodes e WHERE e.anime_id=a.id) AS ep_count,
  EXISTS(SELECT 1 FROM episodes e JOIN episode_subs s ON s.episode_id=e.id WHERE e.anime_id=a.id) AS has_sub FROM animes a`;
app.get('/api/animes', (req, res) => {
  const q = '%' + String(req.query.q || '').replace(/[%_]/g, '') + '%', g = String(req.query.genre || '');
  res.json(db.prepare(SEL + " WHERE a.title LIKE ? AND (?='' OR a.genre=?) ORDER BY a.id DESC").all(q, g, g));
});
app.get('/api/animes/:id', (req, res) => {
  const a = db.prepare(SEL + ' WHERE a.id=?').get(req.params.id);
  a ? res.json(a) : res.status(404).json({ error: 'Topilmadi' });
});
const EMBED = /drive\.google\.com|youtube\.com\/embed|player\.vimeo\.com|dailymotion\.com\/embed|rutube\.ru\/play\/embed|ok\.ru\/videoembed|streamable\.com\/e\//;
app.get('/api/animes/:id/episodes', (req, res) => res.json(db.prepare(
  `SELECT e.id,e.number,e.title,e.video,EXISTS(SELECT 1 FROM episode_subs s WHERE s.episode_id=e.id) AS has_sub
   FROM episodes e WHERE e.anime_id=? ORDER BY e.number`).all(req.params.id)
  .map(e => ({ id: e.id, number: e.number, title: e.title, has_sub: e.has_sub, embed: EMBED.test(e.video) ? e.video : null }))));
// Video manzili yashirin: brauzer faqat shu yoʻlni koʻradi, server videoni oʻzi olib uzatadi (Range qoʻllab-quvvatlanadi)
const PRIVATE = /^(localhost|127\.|10\.|0\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1|\[?f[cd])/i;
app.get('/api/episodes/:id/stream', wrap(async (req, res) => {
  const e = db.prepare('SELECT video FROM episodes WHERE id=?').get(req.params.id);
  if (!e || EMBED.test(e.video)) return res.sendStatus(404);
  if (e.video.startsWith('/uploads/')) return res.sendFile(path.join(UP, path.basename(e.video)));
  if (PRIVATE.test(new URL(e.video).hostname)) return res.sendStatus(403);
  const ctl = new AbortController(); res.on('close', () => ctl.abort());
  const h = { 'Accept-Encoding': 'identity' }; if (req.headers.range) h.Range = req.headers.range;
  const r = await fetch(e.video, { headers: h, signal: ctl.signal });
  if (!r.ok) return res.sendStatus(502);
  res.status(r.status);
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) res.set(k, r.headers.get(k));
  res.set('Cache-Control', 'private, no-store');
  Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
}));
app.get('/api/episodes/:id/sub.vtt', (req, res) => {
  const s = db.prepare('SELECT vtt FROM episode_subs WHERE episode_id=? AND lang=?').get(req.params.id, 'uz');
  if (!s) return res.sendStatus(404);
  res.type('text/vtt; charset=utf-8').send(s.vtt);
});

// Anime qoʻshish: muqova va 1-qism video — havola yoki fayl
app.post('/api/animes', auth('owner', 'admin'), up.fields([{ name: 'cover', maxCount: 1 }, { name: 'video', maxCount: 1 }]), wrap(async (req, res) => {
  const f = req.files || {}, cf = f.cover?.[0], vf = f.video?.[0];
  const clean = () => { if (cf) rmFile('/uploads/' + cf.filename); if (vf) rmFile('/uploads/' + vf.filename); };
  const title = String(req.body.title || '').trim().slice(0, 120);
  const cover = cf ? '/uploads/' + cf.filename : cleanUrl(req.body.cover_url, 'cover');
  const vurl = vf ? null : cleanUrl(req.body.video_url, 'video');
  if (!title || cover === false || vurl === false) {
    clean(); return res.status(400).json({ error: !title ? 'Nomi kerak' : 'Havola notoʻgʻri (http:// yoki https:// bilan boshlansin)' });
  }
  try { if (vurl) await probe(vurl); } catch (e) { clean(); throw e; }
  const id = db.prepare('INSERT INTO animes(title,genre,year,description,cover,created_by) VALUES(?,?,?,?,?,?)').run(
    title, String(req.body.genre || 'Boshqa').slice(0, 40), parseInt(req.body.year) || null,
    String(req.body.description || '').slice(0, 2000), cover, req.user.id).lastInsertRowid;
  const episode = (vf || vurl) ? addEpisode(id, req.body, vf) : null;
  res.status(201).json({ id, episode });
}));
// Qolgan qismlarni qoʻshish
app.post('/api/animes/:id/episodes', auth('owner', 'admin'), up.fields([{ name: 'video', maxCount: 1 }]), wrap(async (req, res) => {
  const vf = req.files?.video?.[0];
  try {
    if (!db.prepare('SELECT 1 FROM animes WHERE id=?').get(req.params.id)) throw httpErr('Anime topilmadi', 404);
    const v = vf ? null : cleanUrl(req.body.video_url, 'video');
    if (v) await probe(v);
    res.status(201).json({ id: addEpisode(req.params.id, req.body, vf) });
  } catch (e) { if (vf) rmFile('/uploads/' + vf.filename); throw e; }
}));
app.delete('/api/episodes/:id', auth('owner', 'admin'), (req, res) => {
  const e = db.prepare('SELECT video FROM episodes WHERE id=?').get(req.params.id);
  if (!e) return res.sendStatus(404);
  db.prepare('DELETE FROM episodes WHERE id=?').run(req.params.id); rmFile(e.video);
  res.json({ ok: true });
});
app.delete('/api/animes/:id', auth('owner', 'admin'), (req, res) => {
  const a = db.prepare('SELECT cover FROM animes WHERE id=?').get(req.params.id);
  if (!a) return res.sendStatus(404);
  const vids = db.prepare('SELECT video FROM episodes WHERE anime_id=?').all(req.params.id);
  db.prepare('DELETE FROM animes WHERE id=?').run(req.params.id); rmFile(a.cover); vids.forEach(v => rmFile(v.video));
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
// Tahrirlangan tarjimani qismga saqlash
app.put('/api/episodes/:id/subtitle', auth('owner', 'admin'), (req, res) => {
  if (!db.prepare('SELECT 1 FROM episodes WHERE id=?').get(req.params.id)) return res.sendStatus(404);
  const cues = req.body.cues;
  if (!Array.isArray(cues) || !cues.length || cues.some(c => typeof c.t !== 'string' || typeof c.u !== 'string' || !c.t.includes('-->')))
    return res.status(400).json({ error: 'Subtitr maʼlumoti notoʻgʻri' });
  db.prepare(`INSERT INTO episode_subs(episode_id,lang,vtt) VALUES(?,?,?) ON CONFLICT(episode_id,lang) DO UPDATE SET vtt=excluded.vtt, updated_at=CURRENT_TIMESTAMP`)
    .run(req.params.id, 'uz', toVtt(cues));
  res.json({ ok: true });
});

// Foydalanuvchilar (faqat ega)
app.get('/api/users', auth('owner'), (q, res) => res.json(db.prepare('SELECT id,username,role,created_at FROM users ORDER BY id').all()));
app.post('/api/users', auth('owner'), (req, res) => {
  const u = String(req.body.username || '').trim(), p = String(req.body.password || '');
  if (u.length < 3 || u.length > 30 || /[^a-zA-Z0-9_]/.test(u) || p.length < 8) return res.status(400).json({ error: 'Login 3–30 belgi (harf/raqam), parol kamida 8 belgi' });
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

// ---------- Reklama videosi (bitta, hamma qismlardan oldin chiqadi) ----------
const getAd = () => { const r = db.prepare("SELECT value FROM settings WHERE key='ad'").get(); return r ? r.value : null; };
async function pipeRemote(req, res, url) {
  const ctl = new AbortController(); res.on('close', () => ctl.abort());
  const h = { 'Accept-Encoding': 'identity' }; if (req.headers.range) h.Range = req.headers.range;
  const r = await fetch(url, { headers: h, signal: ctl.signal });
  if (!r.ok) return res.sendStatus(502);
  res.status(r.status);
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) res.set(k, r.headers.get(k));
  res.set('Cache-Control', 'private, no-store');
  Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
}
app.get('/api/ad', (req, res) => res.json({ set: !!getAd() }));
app.get('/api/ad/stream', wrap(async (req, res) => {
  const v = getAd();
  if (!v) return res.sendStatus(404);
  if (v.startsWith('/uploads/')) return res.sendFile(path.join(UP, path.basename(v)));
  if (PRIVATE.test(new URL(v).hostname)) return res.sendStatus(403);
  await pipeRemote(req, res, v);
}));
app.put('/api/ad', auth('owner', 'admin'), up.single('video'), wrap(async (req, res) => {
  const vf = req.file;
  try {
    let v;
    if (vf) v = '/uploads/' + vf.filename;
    else {
      v = cleanUrl(req.body.video_url, 'video');
      if (!v) throw httpErr('Reklama uchun video fayl yoki havola kerak', 400);
      if (v === false) throw httpErr('Havola notoʻgʻri (http:// yoki https:// bilan boshlansin)', 400);
      if (EMBED.test(v)) throw httpErr('Reklama uchun toʻgʻridan-toʻgʻri video (.mp4) yoki fayl kerak, YouTube/Drive emas', 400);
      await probe(v);
    }
    const old = getAd();
    db.prepare("INSERT INTO settings(key,value) VALUES('ad',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(v);
    if (old && old !== v) rmFile(old);
    res.json({ ok: true });
  } catch (e) { if (vf) rmFile('/uploads/' + vf.filename); throw e; }
}));
app.delete('/api/ad', auth('owner', 'admin'), (req, res) => {
  const old = getAd();
  db.prepare("DELETE FROM settings WHERE key='ad'").run();
  rmFile(old);
  res.json({ ok: true });
});

app.use((err, q, res, n) => {
  if (res.headersSent || err.name === 'AbortError') return res.destroy();
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Fayl juda katta' });
  console.error(err.message);
  res.status(err.status || (err instanceof multer.MulterError || /ruxsat/.test(err.message) ? 400 : 500)).json({ error: err.message });
});
app.listen(PORT, () => console.log('AniUz: http://localhost:' + PORT));

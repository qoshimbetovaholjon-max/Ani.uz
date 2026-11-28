# AniUz — anime sayt (Node.js + SQLite)

## Ishga tushirish
```bash
npm install
cp .env.example .env     # JWT_SECRET, OWNER_PASS, ANTHROPIC_API_KEY ni toʻldiring
npm start                # http://localhost:3000
```
Talab: Node.js 22.13+ (SQLite Node ichiga oʻrnatilgan `node:sqlite` orqali ishlaydi, kompilyatsiya kerak emas). Birinchi ishga tushishda `OWNER_USER` / `OWNER_PASS` bilan **ega** hisobi yaratiladi.
Admin panel: saytda **Admin** tugmasi → kirish.

## Tuzilma
```
server.js        — API, autentifikatsiya, yuklash, avto tarjima
public/index.html — sayt va admin panel
data/aniuz.db    — SQLite baza (avtomatik yaratiladi)
data/uploads/    — video va muqova fayllari
```

## Baza jadvallari
- **users** — id, username, password_hash (bcrypt), role (`owner` | `admin`)
- **animes** — id, title, genre, year, description, cover, video, created_by
- **subtitles** — anime_id, lang (`uz`), vtt (UNIQUE anime_id+lang)

## API
| Usul | Yoʻl | Kim |
|---|---|---|
| POST | /api/login | hamma |
| GET | /api/animes, /api/animes/:id, /api/animes/:id/sub.vtt | hamma |
| POST | /api/animes (multipart: title, genre, year, description, cover, video) | admin, ega |
| DELETE | /api/animes/:id | admin, ega |
| GET | /api/animes/:id/episodes, /api/episodes/:id/sub.vtt | hamma |
| POST | /api/animes/:id/episodes (video_url yoki video fayl, number, ep_title) | admin, ega |
| DELETE | /api/episodes/:id | admin, ega |
| POST | /api/subtitles/translate (multipart: file) | admin, ega |
| PUT | /api/episodes/:id/subtitle ({cues}) | admin, ega |
| GET/POST/DELETE | /api/users | faqat ega |

## Video va rasm havolalari
Admin panelda rasm va video uchun **havola** qoʻyish mumkin, shunda server oʻchsa ham videolar bulutda qoladi. `.mp4/.webm` havolasi toʻgʻridan-toʻgʻri pleyerda oʻynaydi va oʻzbekcha subtitr ham chiqadi. Google Drive (“havolasi bor har kim koʻra oladi”) va YouTube havolalari tashqi pleyerda ochiladi, ularda subtitr chiqmaydi. Subtitrli tomosha uchun videoni toʻgʻridan-toʻgʻri havola beradigan xotiraga (Cloudflare R2, Bunny, oʻz VPS) qoʻying.

## Video manzili yashirin
Havola bilan qoʻyilgan `.mp4/.webm` videolar sayt orqali `/api/episodes/:id/stream` yoʻli bilan uzatiladi, shuning uchun foydalanuvchi asl manzilni koʻrmaydi. Server videoni oʻzi olib berishi sababli trafik server orqali oʻtadi. Drive/YouTube (tashqi pleyer) manzilini yashirib boʻlmaydi.

## Avto tarjima
Server `.srt`/`.vtt` faylni oʻqiydi va Claude API orqali oʻzbekchaga tarjima qiladi (40 qatordan boʻlib). `ANTHROPIC_API_KEY` kerak. Natija bazaga saqlashdan oldin admin panelda tahrirlanadi.

## Haqiqiy serverga (production) joylash
1. VPS (Ubuntu) ga Node 22.13+ oʻrnating, loyihani yuklang, `.env` ni toʻldiring.
2. `pm2 start server.js --name aniuz` (yoki systemd) bilan doimiy ishlating.
3. **HTTPS shart** (parollar ochiq ketmasligi uchun): Caddy yoki nginx + Let’s Encrypt, `reverse_proxy localhost:3000`. nginx’da `client_max_body_size 2g;` qoʻying.
4. `data/` papkasini muntazam zaxiralang (baza + videolar).
5. Katta auditoriya uchun videolarni S3/Cloudflare R2 + CDN ga oʻtkazish tavsiya etiladi.

## Muhim
Faqat oʻzingizda tarqatish huquqi bor kontentni yuklang.

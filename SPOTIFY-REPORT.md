# گزارش فنی کامل: دانلود موزیک از لینک اسپاتیفای (Spotify → Telegram)

> **نوع سند:** گزارش AI-to-AI — برای انتقال به یک هوش مصنوعی دیگر
> **پروژه:** `pouyanRG/telegram-bot` — ربات تلگرام (Next.js 15 + grammy + Supabase/Postgres + Upstash Redis)
> **دامنه:** فقط مسیر «کاربر لینک اسپاتیفای آهنگ می‌فرستد → ربات فایل صوتی تحویل می‌دهد»
> **فایل‌های مرتبط:** `lib/music/handler.ts` ،`lib/music/pipeline.ts` ،`lib/music/providers.ts` ،`lib/music/types.ts` ،`lib/music/cache.ts` ،`lib/music/youtube.ts` ،`lib/music/cobalt.ts` ،`lib/music/persian.ts`

---

## ۱. خلاصهٔ اجرایی (Executive Summary)

این سیستم **هیچ‌وقت فایل صوتی را از خودِ اسپاتیفای نمی‌گیرد**. اسپاتیفای فقط یک **منبع متادیتا/شناسایی** است:

1. کاربر لینک ترک اسپاتیفای می‌فرستد.
2. سیستم از روی لینک، **نام آهنگ + خواننده + مدت + کاور + تاریخ انتشار** را استخراج می‌کند (از oEmbed و صفحهٔ embed اسپاتیفای — بدون نیاز به API Key).
3. سپس فایل صوتی واقعی را از **منابع دیگر** (ساندکلاد، جیوساون، کانورتورهای یوتیوب، سایت‌های ایرانی) پیدا می‌کند.
4. فایل را دانلود، اعتبارسنجی، تگ‌گذاری (ID3) و در تلگرام آپلود می‌کند.
5. `file_id` تلگرام را در کش (Redis + Postgres) ذخیره می‌کند تا درخواست‌های بعدی **فوری** و بدون هیچ فراخوانی خارجی پاسخ داده شوند.

---

## ۲. نقشهٔ معماری و فایل‌ها

| فایل | نقش در مسیر اسپاتیفای |
|---|---|
| `lib/music/handler.ts` | لایهٔ تلگرام: قفل کاربر، پیام وضعیت، تحویل (کاور + فایل صوتی)، آپلود/استریم، ID3، HLS، ترنسکد، بالک ادمین |
| `lib/music/pipeline.ts` | ارکستراسیون resolve: تشخیص نوع ورودی، کش، شناسایی ترک، آبشار منبع‌یابی صدا، deadline ۲۸ ثانیه‌ای |
| `lib/music/providers.ts` | همهٔ ارائه‌دهنده‌ها: متادیتای اسپاتیفای، Spotify Web API (توکن ناشناس)، ساندکلاد، جیوساون، SaveTube، Piped، CnvMP3، OceanSaver، InnerTube، غنی‌سازی iTunes/Deezer |
| `lib/music/types.ts` | تایپ‌ها، `parseMusicLink` (تشخیص لینک)، نرمال‌سازی متن، کلید کش، گارد SSRF (`isSafeHttpUrl`) |
| `lib/music/cache.ts` | کش دو سطحی Redis + Postgres، alias کوئری، ابطال کش کهنه |
| `lib/music/youtube.ts` | جستجوی یوتیوب (`youtube-sr`) با امتیازدهی سخت‌گیرانه |
| `lib/music/cobalt.ts` | استخراج‌کنندهٔ Cobalt (فقط وقتی تنظیم شده باشد) |
| `lib/music/persian.ts` | اسکریپ سایت‌های ایرانی موزیک (آخرین مرجع برای آهنگ‌های فارسی) |

---

## ۳. نقطهٔ ورود: از پیام تلگرام تا pipeline

```
کاربر (در حالت music mode) پیام متنی می‌فرستد
  → lib/bot.ts:1160  → handleMusicText(ctx)          [handler.ts]
      → ensureMusicEnabled (فیچر music فعال یا ادمین)
      → parseMusicLink(query)  ← اگر لینک آرتیست اسپاتیفای بود:
            ادمین → handleSpotifyArtistBulk (بخش ۹)
            کاربر عادی → پیام راهنما
      → acquireMusicLock(userId)  ← قفل Redis music:lock:{userId} با NX و TTL=90s (فال‌بک: Set لوکال)
      → runWithSearchStatus → پیام «🎧 دارم می‌گردم…» + chat action upload_voice
      → resolveMusicFromText(query)                    [pipeline.ts]
      → deliverMusicResolution(ctx, resolution, ...)   [handler.ts]
```

### ۳.۱. تشخیص لینک اسپاتیفای — `parseMusicLink` در `types.ts`

- اولین URL داخل متن با رگکس `https?:\/\/[^\s<>"'`]+` استخراج و کاراکترهای انتهایی `),.;!?` حذف می‌شوند.
- اعتبارسنجی امنیتی `isSafeHttpUrl` (بخش ۱۱).
- قوانین اسپاتیفای:
  - `open.spotify.com/track/{22-char ID}` (با پیشوند اختیاری `/intl-xx/`) → `{ kind: "spotify", trackId, url: canonical }` — URL بازسازی‌شده به فرم استاندارد `https://open.spotify.com/track/{id}`.
  - `open.spotify.com/artist/{22-char ID}` → `{ kind: "spotify_artist" }`.
  - `open.spotify.com/album/...` یا `/playlist/...` → `{ kind: "unsupported_playlist", provider: "spotify" }` (فقط تک‌آهنگ پشتیبانی می‌شود).
  - `spotify.link/...` یا `spoti.fi/...` → `{ kind: "spotify" }` **بدون** trackId (لینک کوتاه؛ بعداً resolve می‌شود).
- نکته: URIهای `spotify:track:...` پشتیبانی **نمی‌شوند** (فقط http/https).

---

## ۴. استخراج متادیتا از لینک اسپاتیفای — `resolveSpotifyLinkMeta` در `providers.ts`

### ۴.۱. resolve کردن لینک کوتاه
اگر `trackId` نبود (لینک `spotify.link` / `spoti.fi`):
- GET روی لینک با `redirect: "follow"` و تایم‌اوت ۵٫۵ ثانیه.
- `trackId` از URL نهایی (`/track/{22}`) یا از بدنهٔ HTML با رگکس `open\.spotify\.com/(intl-.../)?track/([A-Za-z0-9]{22})` استخراج می‌شود.

### ۴.۲. دو فراخوانی موازی (Promise.allSettled)
1. **oEmbed رسمی اسپاتیفای:** `GET https://open.spotify.com/oembed?url={canonicalUrl}` → فقط `title` و `thumbnail_url` (کاور).
2. **صفحهٔ embed:** `GET https://open.spotify.com/embed/track/{trackId}` → HTML کامل که با `parseSpotifyEmbedHtml` پارس می‌شود.

### ۴.۳. فال‌بک صفحهٔ اصلی
اگر بعد از embed هنوز عنوان/خواننده نبود: `GET https://open.spotify.com/track/{trackId}` و پارس همان HTML با همان تابع.

### ۴.۴. منطق `parseSpotifyEmbedHtml` (ترتیب استخراج)
1. **JSON داخل `__NEXT_DATA__`** (اولویت اول): مسیر `props.pageProps.state.data.entity`:
   - عنوان: `name` یا `title`
   - خواننده: `artists[].name` (با `, ` جوین) وگرنه `subtitle`
   - مدت: `duration` (اگر > 10000 بود میلی‌ثانیه است → تقسیم بر ۱۰۰۰)
   - کاور: `coverArt.sources[0].url` یا `visualIdentity.image[0].url`
   - تاریخ انتشار: `releaseDate` / `release_date` / `released_at`
2. **تگ `og:title`** با الگوی `"<Title> - song and lyrics by <Artist> | Spotify"`.
3. **تگ `og:description`** با الگوی `"Listen to <Title> on Spotify. <Artist> · Song · <Year>."` (خواننده + سال انتشار).
4. **تگ `music:musician_description`** (خواننده).
5. **تگ `<title>`** صفحه با همان الگوی `by`.
6. **تگ `og:image`** (کاور).
7. **تگ `music:duration`** (مدت به ثانیه).
8. **تاریخ انتشار:** `music:release_date` / `og:release_date` / `article:published_time` → بعد JSON درون‌خطی `"release_date":"..."` → بعد سالِ انتهای og:description.
9. همهٔ تاریخ‌ها با `normalizeReleaseDate` به `YYYY-MM-DD` (یا فقط `YYYY`) نرمال می‌شوند.

### ۴.۵. خروجی
یک `IdentifiedTrack` برمی‌گرداند:
```ts
{
  title, artist,                       // تمیز شده با cleanMediaTitle
  cacheKey: buildTrackCacheKey(artist, title),
  isPersian: isLikelyPersianTrack(artist, title),
  durationSec, coverUrl, releaseDate,
  coverThumbUrl: toSmallCoverUrl(coverUrl),  // برای کاور اسپاتیفای (i.scdn.co) همیشه undefined
  identifiedBy: "query"                // توجه: برای مسیر لینک مقدار "query" است، نه "spotify"
}
```
اگر عنوانی پیدا نشود → `null` → نتیجهٔ نهایی `not-found / track_not_found`.

---

## ۵. Spotify Web API با توکن ناشناس (فقط برای جستجوی متنی و بالک آرتیست)

این بخش برای **لینک** استفاده نمی‌شود، ولی برای کامل بودن گزارش:

- `getSpotifyAccessToken`: فراخوانی `GET https://open.spotify.com/get_access_token` (توکن ناشناس وب‌پلیر اسپاتیفای — **بدون هیچ API Key یا اکانت**). توکن در حافظهٔ سرور تا زمان انقضا (با حاشیهٔ ۶۰ ثانیه) کش می‌شود.
- `searchSpotifyTracks(query, limit=6)`: فراخوانی `GET https://api.spotify.com/v1/search?q=...&type=track&limit=...` با هدر `Authorization: Bearer {token}`. خروجی: `SpotifyTrackRef[]` شامل `spotifyId, title, artist` (فقط خوانندهٔ اول — برای یکسان شدن کلید کش با مسیرهای دیگر)، `durationSec, coverUrl` (اولین تصویر آلبوم)، `spotifyUrl, popularity`.
  - تمیزکاری عنوان: حذف پسوندهای `(with X)` / `(feat. X)` / `(ft. X)` و `- Remastered YYYY`.
- `pickBestSpotifyTrack(candidates, expected)`: انتخاب سخت‌گیرانهٔ بهترین نتیجه:
  - حالت ساخت‌یافته (خواننده+عنوان معلوم): نسبت تطابق توکن‌های عنوان ≥ ۰٫۸ (برای ≥۲ توکن)، عنوان تک‌توکنی باید دقیق باشد، نسبت تطابق خواننده ≥ ۰٫۸ (با هم‌ارزی لاتین↔فارسی مثل «Shayea» ↔ «شایع»). کاندیدای بدون حتی یک توکن عنوان مشترک اصلاً وارد رقابت نمی‌شود.
  - حالت آزاد: همهٔ توکن‌های ترکیبی باید در عنوان/خوانندهٔ کاندیدا باشند.
  - `popularity` فقط به‌عنوان tie-breaker (امتیاز += popularity/1000).
- در مسیر **ورودی متنی** (نه لینک)، جستجوی اسپاتیفای **مرجع اصلی شناسایی** است و قبل از یوتیوب اجرا می‌شود؛ اگر نتیجه‌ای نبود و نگاشت لاتینِ خواننده وجود داشت، یک بار دیگر با نام فارسی/لاتین معادل جستجو می‌کند.
- `fetchSpotifyArtistTracks(artistId, maxTracks=10)`: گرفتن نام آرتیست + `top-tracks?market=US` + آلبوم‌ها (۱۰ آلبوم اول) و ترک‌های هر آلبوم (تا ۵۰ ترک)، حذف تکراری بر اساس Spotify ID، سقف ۱۰ ترک.

---

## ۶. آبشار منبع‌یابی فایل صوتی — `sourceMp3ForTrack` در `pipeline.ts`

بعد از شناسایی ترک (از لینک اسپاتیفای)، این تابع فایل صوتی را پیدا می‌کند. **ترتیب دقیق:**

### گام ۰ — غنی‌سازی یوتیوب (فقط در مسیر لینک اسپاتیفای، داخل pipeline)
قبل از `sourceMp3ForTrack`، در شاخهٔ `spotify` در `resolveMusicFromLink`:
1. چک کش با `cacheKey` اسپاتیفای.
2. `cleanTrackQuery(artist, title)` ساخته و `searchYoutubeTrack` با `expectedTitle/expectedArtist` اجرا می‌شود (تطابق سخت‌گیرانه — ویدیوی هم‌خواننده با عنوان اشتباه هرگز انتخاب نمی‌شود). نتیجه: `youtubeId/youtubeUrl/durationSec/coverUrl` به ترک اضافه می‌شود.
3. چک کش دوم با `youtubeId`.
4. غنی‌سازی متادیتا (iTunes/Deezer) **فقط اگر** تاریخ انتشار یا کاور نبود — چون اسپاتیفای معمولاً هر دو را دارد، این مرحله معمولاً رد می‌شود. غنی‌سازی هم موازی اجرا می‌شود و حداکثر ۱۲۰۰ms صبر می‌شود (`settleEnrichmentBriefly`) تا تحویل را بلاک نکند.

### گام ۱ — کاتالوگ مستقیم (بدون نیاز به یوتیوب)
اگر `youtubeUrl` نداشتیم: مسابقهٔ موازی `resolveDirectCatalogAudio` (ساندکلاد + جیوساون) در برابر `searchYoutubeTrack`. هیت کاتالوگ بلافاصله برنده است.

### گام ۲ — Cobalt (فقط وقتی تنظیم شده)
اگر `youtubeUrl` داریم و `COBALT_API_URL`/`COBALT_API_KEY` تنظیم شده: `fetchCobaltMp3` → MP3 با کیفیت 320kbps. (API رسمی Cobalt درخواست‌های بدون کلید از سرور را رد می‌کند، پس در حالت پیش‌فرض این گام رد می‌شود.)

### گام ۳ — مسابقهٔ چندمنبعی `resolveMultiProviderAudio`
همه به‌صورت موازی اجرا می‌شوند:
- `fetchSaveTubeMp3` (یوتیوب → MP3 با رمزگشایی AES)
- `fetchCnvMp3` (یوتیوب → MP3)
- `fetchPipedAudio` (یوتیوب → استریم صوتی از اینستنس‌های Piped)
- `searchSoundCloudMp3` (جستجو در ساندکلاد)
- `searchJioSaavnMp3` (جستجو در جیوساون)

**منطق مسابقه:** اولین هیت با رتبهٔ ≥ ۱۰۰ (ساندکلاد progressive MP3) بلافاصله برمی‌گردد؛ وگرنه حداکثر ۸ ثانیه برای جمع شدن کاندیداهای سریع صبر می‌شود (قبلاً `allSettled` بود که باعث انتظار برای کندترین سرویس تا ~۴۰ ثانیه می‌شد). رتبه‌بندی نهایی (`multiProviderRank`):

| رتبه | منبع |
|---|---|
| ۱۰۰ | ساندکلاد (progressive MP3) |
| ۹۵ | جیوساون 320kbps |
| ۸۸ | جیوساون |
| ۸۴ | ساندکلاد (HLS) |
| ۸۰ | SaveTube |
| ۷۸ | CnvMP3 |
| ۷۰ | Piped |
| ۵۰ | بقیه |

اگر هیچ کاندیدایی نبود و `youtubeUrl` داشتیم → موج دوم: `fetchOceanSaverMp3` + کانورتور JSON + `fetchYoutubeInnerTubeM4a`.

### گام ۴ — سایت‌های ایرانی (آخرین مرجع، فقط آهنگ فارسی و غیراینسترومنتال)
اسکریپ با cheerio روی: `music-fa.com`، `upmusics.com`، `ganja2music.com`، `rozmusic.com`، `tabamusic.com`، `pop-music.ir`، `musics-fa.com` برای MP3 مستقیم 320kbps. نتیجه فقط وقتی پذیرفته می‌شود که `matchesRequestedTrack` (همان گیت سخت‌گیرانهٔ اسپاتیفای) پاس شود.

### خروجی
`{ mp3: SourcedMp3 (primary), fallbacks: SourcedMp3[], track }` یا `null` → نتیجهٔ `not-found / mp3_not_found` (همراه دکمهٔ «گوش دادن در یوتیوب» اگر `youtubeUrl` موجود باشد).

---

## ۷. جزئیات ارائه‌دهنده‌های صدا

### ۷.۱. SaveTube (یوتیوب → MP3)
1. `POST https://media.savetube.vip/api/random-cdn` → یک CDN تصادفی (فال‌بک: `cdn51/54/59.savetube.su`).
2. `POST https://{cdn}/v2/info` با `{ url: canonicalYoutubeUrl }` → `data` رمزنگاری‌شدهٔ base64.
3. رمزگشایی **AES-128-CBC**: کلید hex پیش‌فرض `C5D58EF67A7584E4A29F6C35BBC4EB12` (قابل override با `SAVETUBE_SECRET_HEX`)، IV = ۱۶ بایت اول، خروجی JSON شامل `{ key, title, duration }`.
4. `POST https://{cdn}/download` با `{ downloadType: "audio", quality: "320" | "128", key }` → `downloadUrl` مستقیم.

### ۷.۲. SoundCloud
- **client_id:** از `SOUNDCLOUD_CLIENT_ID` (env) → کش Redis (۶ ساعت) → اسکریپ HTML موبایل `m.soundcloud.com` → اسکریپ JS پلیر ویجت → اسکریپ باندل دسکتاپ. روی 401/403 یک بار refresh می‌شود.
- **جستجو:** `GET https://api-v2.soundcloud.com/search/tracks?q=...&limit=10&client_id=...`
- **امتیازدهی کاندیدا:** رد قطعی برای policyهای `BLOCK`/`SNIP`، پیش‌نمایش ۳۰ ثانیه‌ای Go+، مدت < ۱۵ ثانیه یا > ۲۰ دقیقه. تطابق عنوان باید ≥ ۸۰٪ توکن‌ها باشد؛ تطابق خواننده الزامی است (با هم‌ارزی لاتین↔فارسی). جریمه برای slowed/nightcore/karaoke/cover/remix/live. بونوس برای progressive MP3 و نزدیکی مدت‌زمان.
- **استریم:** transcodingها رتبه‌بندی می‌شوند (progressive MP3 > progressive > HLS MP3 > HLS) → GET روی transcoding URL با `client_id` (+`track_authorization` اگر بود) → `{ url }` لینک مستقیم.

### ۷.۳. JioSaavn
- `GET https://www.jiosaavn.com/api.php?__call=search.getResults&...&q=...` → نتایج با `encrypted_media_url`.
- روش اول (رسمی، بدون رمزگشایی): `song.generateAuthToken&url=...&bitrate=320` → `auth_url`.
- فال‌بک: رمزگشایی **DES-ECB خالص TypeScript** (کلید `38346591`، پیاده‌سازی کامل DES در کد — بدون وابستگی به OpenSSL) + ارتقای بیت‌ریت با جایگزینی `_320` در URL.
- آینه‌های عمومی: `saavn.dev` و `jiosaavn-api-privatecvc2.vercel.app`.

### ۷.۴. Piped
اینستنس‌ها: `pipedapi.kavin.rocks`، `api.piped.private.coffee`، `pipedapi.drgns.space` (یا `PIPED_API_URLS` از env) → `GET {instance}/streams/{videoId}` → `audioStreams` رتبه‌بندی‌شده بر اساس MIME (mp3 > m4a > ogg > webm) + بیت‌ریت.

### ۷.۵. CnvMP3 / OceanSaver / InnerTube
- **CnvMP3:** `POST cnvmp3.com/check_database.php` وگرنه `download_video_ucep.php` → لینک دانلود.
- **OceanSaver:** `GET p.oceansaver.in/ajax/download.php?format=mp3&url=...&api=...` → `id` → نظرسنجی `progress.php?id=` تا ۱۰ بار با فاصلهٔ ۱٫۵ ثانیه → `download_url`.
- **InnerTube:** `POST https://www.youtube.com/youtubei/v1/player` با کانتکست کلاینت `ANDROID_VR` (Quest 3) یا `IOS` (iPhone) → `adaptiveFormats` با itag=140 (audio/mp4) → لینک مستقیم googlevideo.

### ۷.۶. Cobalt
`POST` به اندپوینت‌های تنظیم‌شده (یا `api.cobalt.tools`) با `{ url, downloadMode: "audio", audioFormat: "mp3", audioBitrate: "320" }` و هدر `Authorization: Api-Key ...` → پاسخ‌های `tunnel`/`redirect`/`stream`/`picker` → URL صوتی.

---

## ۸. کش — چرا درخواست دوم فوری است

### ۸.۱. کلید کش
`buildTrackCacheKey(artist, title, youtubeId)` → `track:{artist} - {title}` (نرمال‌سازی: ارقام فارسی/عربی → لاتین، lowercase، حذف علائم). اگر خواننده نامشخص بود: `track:unknown - {title}:{youtubeId | sha256(artist:title)[:24]}` — هرگز کلید فقط-عنوان ساخته نمی‌شود تا آهنگ‌های همنام قاطی نشوند.

### ۸.۲. دو سطح ذخیره‌سازی
| سطح | محل | کلیدها | TTL |
|---|---|---|---|
| L1 | Upstash Redis | `music:track:{cacheKey}`، `music:yt:{youtubeId}` | ۳۰ روز |
| L1 | Upstash Redis | `music:q:{sha256(query)}` → cacheKey (alias) | ۷ روز |
| L2 | Postgres جدول `music_cache` | رکورد کامل (شامل `telegramFileId`) | دائمی |
| L2 | Postgres جدول `cache` | `music_q:{hash}` (alias، حداکثر ۳۰ روز)، `music_meta:{hash}` (releaseDate/coverFileId/coverThumbUrl) | — |

### ۸.۳. ترتیب بررسی در مسیر لینک اسپاتیفای
1. alias روی URL کانونی و URL اصلی (تراکینگ‌دار) — `lookupMusicByQueryAlias`
2. `lookupMusicCache({ cacheKey })` با کلید اسپاتیفای
3. بعد از غنی‌سازی یوتیوب: `lookupMusicCache({ cacheKey, youtubeId })`
4. اگر هیچ‌کدام نبود → منبع‌یابی کامل → بعد از تحویل موفق: `saveMusicCache` (ذخیرهٔ `file_id` تلگرام + alias روی URL لینک)

### ۸.۴. ابطال کش کهنه
اگر تلگرام هنگام ارسال با `file_id` کش‌شده خطای 400 بدهد (فایل روی سرور تلگرام منقضی شده)، کش ابطال و کل فرآیند یک بار دیگر با `bypassCache: true` اجرا می‌شود.

---

## ۹. بالک ادمین: لینک آرتیست اسپاتیفای

- فقط **ادمین‌ها**. کاربر عادی پیام راهنما می‌گیرد.
- قفل جدا: Redis `music:bulk:{userId}` با TTL=۶۰۰ ثانیه.
- `fetchSpotifyArtistTracks(artistId, 10)` → تا ۱۰ ترک.
- برای هر ترک: چک کش → اگر نبود، `sourceMp3ForTrack` → ارسال فایل به چت ادمین (تا روی سرور تلگرام ذخیره شود) → گرفتن `file_id` → **حذف فوری پیام** → `saveMusicCache`.
- پیام وضعیت به‌صورت زنده ویرایش می‌شود: `✅ کش‌شده / ⏭ از قبل / ❌ ناموفق`.

---

## ۱۰. تحویل به کاربر — `deliverMusicResolution` در `handler.ts`

### ۱۰.۱. دو پیام
1. **پیام اول:** عکس کاور با کپشن بولد:
   ```
   Artist : …
   Track : …
   
   Release date: YYYY-MM-DD
   ```
   اگر کاور خراب/بزرگ بود یا تلگرام نپذیرفت → همان کپشن به‌صورت متن.
2. **پیام دوم:** فایل صوتی **بدون کپشن**؛ `title`/`performer`/`duration`/`thumbnail` روی خود فایل ست می‌شود و reply به پیام اول است.

### ۱۰.۲. حلقهٔ نامزدها (Candidate Queue)
صف = `[primary, ...fallbacks]`. هر نامزد به‌ترتیب امتحان می‌شود:
- فایل > ۵۰ مگابایت → فقط همان نامزد رد می‌شود (نه کل تحویل) و نامزد بعدی امتحان می‌شود.
- اگر صف تمام شد و fallbackهای تنبل هنوز لود نشده بودند: اول `resolveMultiProviderAudio` و بعد `fetchSecondaryYoutubeMp3` (۵ کانورتور یوتیوب موازی) به صف اضافه می‌شوند.
- اگر هیچ‌کدام موفق نبود: پیام کاورِ تنها حذف می‌شود (پیام یتیم نمی‌ماند) و نتیجهٔ `mp3_not_found` با دکمهٔ یوتیوب برمی‌گردد.

### ۱۰.۳. آماده‌سازی آپلود — `prepareAudioUpload`
- **HLS (.m3u8):** `assembleHlsMp3Buffer` — پارس پلی‌لیست، دانلود سگمنت‌ها در بچ‌های ۶تایی (سقف ۲۴۰ سگمنت، سقف ۵۰MB)، الحاق بافرها.
- **دانلود مستقیم:** تایم‌اوت ۲۵ ثانیه. اعتبارسنجی بایت‌های اول:
  - `hasValidAudioSignature`: امضای `ftyp` (MP4/M4A)، `OggS`، هدر EBML (WebM)، `ID3`، سینک فریم MPEG/ADTS، `RIFF` (WAV).
  - `isBogusUpstreamPayload`: اگر HTML/JSON خطا برگشته بود → رد (سرویس‌های کانورتور گاهی به‌جای صدا صفحهٔ خطا می‌دهند).
- **WebM/OGG:** بافر کامل + ترنسکد WebM→M4A با `ffmpeg-static` (AAC 192k + faststart، تایم‌اوت ۲۰ ثانیه).
- **MP3:** استریم با **بازنویسی ID3v2.3** — تگ قبلی (تبلیغاتی سایت‌های مبدأ) حذف و تگ استاندارد نوشته می‌شود: `TIT2` (عنوان)، `TPE1` (خواننده)، `APIC` (کاور JPEG).
- **M4A/MP4:** استریم خام.
- **تامبنیل:** تلگرام JPEG حداکثر 320×320 و کمتر از 200KB می‌خواهد → `prepareAudioThumbnail` (کاور کوچک آماده یا اسکیل با ffmpeg، هدف ۱۵۰KB).

### ۱۰.۴. بعد از تحویل موفق
`saveMusicCache` با `telegramFileId` پیام صوتی (و `coverFileId` پیام عکس) — از این به بعد همان آهنگ از کش تحویل داده می‌شود.

---

## ۱۱. امنیت و محدودیت‌ها

- **`isSafeHttpUrl` (گارد SSRF):** فقط http/https، بدون username/password در URL، مسدودسازی `localhost`، پسوندهای `.local`/`.internal` و IPهای خصوصی/لوپ‌بک/لینک‌لوکال/CGNAT (IPv4 و IPv6). روی **همهٔ** URLهای خارجی (متادیتا، کاور، صدا، سگمنت‌های HLS، CDNها) اعمال می‌شود.
- **قفل هم‌زمانی:** هر کاربر فقط یک جستجوی موزیک هم‌زمان (Redis NX + TTL ۹۰ ثانیه؛ فال‌بک Set لوکال).
- **Deadline کلی:** کل فرآیند resolve حداکثر ۲۸ ثانیه (`MUSIC_RESOLVE_DEADLINE_MS`) با AbortController؛ در صورت timeout نتیجهٔ `not-found/timeout`.
- **تایم‌اوت ارائه‌دهنده‌ها:** پیش‌فرض ۷٫۵ ثانیه؛ هر سرویس ۴–۸ ثانیهٔ خودش را دارد. غنی‌سازی متادیتا هرگز تحویل را بلاک نمی‌کند (grace ۱۲۰۰ms).
- **سقف‌ها:** ورودی متنی ۲ تا ۲۰۰۰ نویسه؛ فایل ورودی رسانه‌ای ۲۰MB؛ فایل خروجی ۵۰MB (سقف تلگرام)؛ کاور ۲MB؛ تامبنیل ۱۹۵KB.

---

## ۱۲. نتایج نهایی (MusicResolution)

| kind | معنی | پیام کاربر |
|---|---|---|
| `cache-hit` | از کش تحویل داده شد | کاور + فایل صوتی |
| `sourced` | از منابع خارجی پیدا و تحویل شد | کاور + فایل صوتی |
| `unsupported_playlist` | لینک آلبوم/پلی‌لیست/آرتیست بود | «فقط تک‌آهنگ دانلود می‌کنم» |
| `not-found / track_not_found` | ترک شناسایی نشد | «پیدا نکردم» |
| `not-found / mp3_not_found` | ترک شناخته شد ولی صدا پیدا نشد | «لینک MP3 باز نشد» + دکمهٔ یوتیوب |
| `not-found / timeout` | از deadline گذشت | «یه بار دیگه امتحان کن» |

---

## ۱۳. متغیرهای محیطی مرتبط

| متغیر | کاربرد |
|---|---|
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Upstash Redis (کش + قفل‌ها) |
| `DATABASE_URL` | Supabase Postgres (کش دائمی) |
| `COBALT_API_URL` / `COBALT_API_URLS` / `COBALT_API_KEY` | نمونهٔ اختصاصی Cobalt (اختیاری) |
| `SOUNDCLOUD_CLIENT_ID` | client_id ساندکلاد (اختیاری؛ وگرنه اسکریپ می‌شود) |
| `PIPED_API_URLS` | اینستنس‌های سفارشی Piped (اختیاری) |
| `MUSICFA_BASE_URL` / `PERSIAN_MUSIC_URLS` | سایت‌های ایرانی سفارشی (اختیاری) |
| `SAVETUBE_SECRET_HEX` | کلید AES پیش‌فرض SaveTube (اختیاری) |

**نکته:** برای اسپاتیفای هیچ کلید/توکنی لازم نیست — هم oEmbed/embed و هم توکن وب‌پلیر ناشناس‌اند.

---

## ۱۴. نمودار توالی (Sequence)

```
کاربر ──(لینک اسپاتیفای)──▶ handleMusicText
  ├─ parseMusicLink → { kind:"spotify", trackId }
  ├─ acquireMusicLock
  └─ resolveMusicFromText → resolveMusicFromLink
       ├─ lookupMusicByQueryAlias(url) ──هیت──▶ cache-hit ──▶ تحویل از file_id
       ├─ resolveSpotifyLinkMeta:
       │    ├─ (لینک کوتاه؟) GET spotify.link → trackId
       │    ├─ GET open.spotify.com/oembed → title + thumbnail
       │    └─ GET open.spotify.com/embed/track/{id} → __NEXT_DATA__ / og:* → artist,title,duration,cover,releaseDate
       ├─ lookupMusicCache(cacheKey) ──هیت──▶ cache-hit
       ├─ searchYoutubeTrack("artist title", expectedTitle/Artist) → youtubeId/youtubeUrl
       ├─ lookupMusicCache(youtubeId) ──هیت──▶ cache-hit
       ├─ sourceMp3ForTrack:
       │    ├─ [بدون youtubeUrl] resolveDirectCatalogAudio ∥ searchYoutubeTrack
       │    ├─ [Cobalt تنظیم شده] fetchCobaltMp3
       │    ├─ resolveMultiProviderAudio (مسابقه: SaveTube ∥ CnvMP3 ∥ Piped ∥ SoundCloud ∥ JioSaavn)
       │    └─ [فارسی] searchPersianMp3 (اسکریپ سایت‌های ایرانی)
       └─ MusicResolution{sourced}
  └─ deliverMusicResolution:
       ├─ پیام ۱: عکس کاور + کپشن بولد
       ├─ prepareAudioUpload (اعتبارسنجی امضا / HLS / ترنسکد / ID3)
       ├─ پیام ۲: فایل صوتی (با fallback روی نامزدهای بعدی در صورت خطا)
       └─ saveMusicCache(file_id) → Redis + Postgres
```

---

## ۱۵. نکات و محدودیت‌های مهم برای بازسازی

1. **اسپاتیفای منبع صدا نیست** — فقط شناسایی. کیفیت/دسترس‌پذیری صدا کاملاً وابسته به منابع ثانویه است.
2. **توکن ناشناس وب‌پلیر اسپاتیفای** (`open.spotify.com/get_access_token`) ممکن است در آینده تغییر کند؛ مسیر لینک (oEmbed/embed) به آن وابسته نیست.
3. **کلید AES پیش‌فرض SaveTube** هاردکد شده و با تغییر سرویس ممکن است عوض شود (`SAVETUBE_SECRET_HEX` برای override).
4. **client_id ساندکلاد** به‌صورت خودکار اسکریپ می‌شود — ممکن است با تغییر وب‌سایت ساندکلاد بشکند؛ `SOUNDCLOUD_CLIENT_ID` برای پایداری توصیه می‌شود.
5. **DES خالص TypeScript برای JioSaavn** عمداً بدون OpenSSL پیاده شده تا روی همهٔ محیط‌ها (از جمله Vercel) کار کند.
6. **گیت تطابق سخت‌گیرانه** (`pickBestSpotifyTrack`) در همهٔ مسیرها (کش، یوتیوب، کاتالوگ، سایت ایرانی) اعمال می‌شود تا «آهنگ اشتباهِ هم‌خواننده» هرگز تحویل نشود — این مهم‌ترین گارد کیفی سیستم است.
7. **کش بر اساس `file_id` تلگرام** است، نه فایل روی دیسک؛ سرورلس بودن (Vercel) را ممکن می‌کند. انقضای `file_id` با ابطال خودکار کش مدیریت می‌شود.
8. **آلبوم/پلی‌لیست/آرتیست** (به‌جز بالک ادمین) پشتیبانی نمی‌شوند — فقط تک‌آهنگ.

---

## ۱۶. سؤال توسعه: ساخت مدل‌های مشابه برای اینستاگرام و تیک‌تاک

> این بخش برای هوش مصنوعی مقصد است. هدف: همین معماری را برای دو قابلیت جدید پیاده کنیم:
> **(الف) دانلود ویدیوی اینستاگرام با لینک** و **(ب) دانلود ویدیوی تیک‌تاک با لینک** — داخل همین ربات تلگرام.

### ۱۶.۱. زمینهٔ معماری فعلی (خلاصه برای هوش مصنوعی مقصد)

ربات تلگرام (Next.js + grammy، روی Vercel، دیتابیس Supabase/Postgres، کش Upstash Redis) یک موتور موزیک دارد که الگوی کلی آن این است:

1. **تشخیص لینک** (`parseMusicLink`): استخراج URL از متن، اعتبارسنجی SSRF (`isSafeHttpUrl`)، طبقه‌بندی نوع لینک.
2. **حل متادیتا** (`resolveSpotifyLinkMeta`): گرفتن عنوان/خواننده/کاور/مدت از oEmbed و embed بدون API Key.
3. **منبع‌یابی رسانه** (`sourceMp3ForTrack`): آبشار چندمنبعی با مسابقهٔ سرعت و رتبه‌بندی (ساندکلاد/جیوساون/کانورتورهای یوتیوب/سایت‌های ایرانی).
4. **تحویل** (`deliverMusicResolution`): اعتبارسنجی امضای باینری فایل، ترنسکد در صورت نیاز، ارسال به تلگرام، ذخیرهٔ `file_id` در کش دو سطحی (Redis + Postgres) برای تحویل فوری بعدی.
5. **گاردها:** قفل هم‌زمانی کاربر (Redis NX)، deadline کلی ۲۸ ثانیه، تایم‌اوت هر ارائه‌دهنده، گیت تطابق سخت‌گیرانه برای جلوگیری از نتیجهٔ اشتباه.

### ۱۶.۲. سؤال دقیق

اگر بخواهم **همین مدل** را برای دو پلتفرم دیگر بسازم، دقیقاً چه کار باید بکنم؟ برای هر کدام از این دو مورد، یک طرح پیاده‌سازی کامل و عملی بده:

**الف) دانلود ویدیوی اینستاگرام با لینک** (پست ویدیویی و ریلز):
- لینک‌های اینستاگرام چه فرم‌هایی دارند (پست، ریلز، لینک کوتاه) و چطور پارس/نرمال شوند؟
- متادیتا (کپشن، نویسنده، کاور، مدت) از کجا گرفته شود؟ (oEmbed اینستاگرام؟ embed؟)
- فایل ویدیو از چه راهی گرفته شود؟ (Cobalt؟ yt-dlp؟ اسکریپ embed و `video_url`؟ APIهای ثالث؟) مزایا/معایب هر راه روی سرورلس (Vercel) چیست؟
- محدودیت‌های اینستاگرام (نیاز به لاگین برای محتوای خصوصی، انقضای سریع لینک‌های CDN، ریت‌لیمیت) چطور مدیریت شوند؟

**ب) دانلود ویدیوی تیک‌تاک با لینک**:
- لینک‌های تیک‌تاک چه فرم‌هایی دارند (لینک کوتاه `vt.tiktok.com`، لینک کامل، لینک موبایل) و چطور resolve شوند؟
- متادیتا از کجا گرفته شود؟ (oEmbed تیک‌تاک؟)
- ویدیوی **بدون واترمارک** چطور گرفته شود؟ (`downloadAddr` در JSON صفحه؟ Cobalt؟ yt-dlp؟)
- اسلایدشو (پست عکسی) و محدودیت‌های منطقه‌ای چطور مدیریت شوند؟

### ۱۶.۳. خروجی مورد انتظار از هوش مصنوعی مقصد

برای هر دو پلتفرم، این موارد را دقیق و مرحله‌به‌مرحله بده:
1. **نقشهٔ لینک‌ها:** همهٔ فرم‌های URL پشتیبانی‌شده و الگوی پارس آن‌ها.
2. **منبع متادیتا:** اندپوینت دقیق، پارامترها، فیلدهای خروجی و روش استخراج (با مثال JSON).
3. **منبع رسانه:** روش دقیق گرفتن URL ویدیو (اندپوینت/اسکریپ/ابزار)، با مثال کد یا مثال درخواست.
4. **نگاشت به معماری فعلی:** هر مرحله دقیقاً در کدام فایل/تابع موجود قرار می‌گیرد (مثلاً `parseMusicLink`، `resolveMusicFromLink`، `sourceMp3ForTrack`، `deliverMusicResolution`) و چه تایپ‌های جدیدی لازم است.
5. **اعتبارسنجی و تحویل:** چطور امضای فایل چک شود، سقف حجم تلگرام (۵۰MB برای ویدیو در چت عادی، ۲GB در Bot API برای ویدیو؟ — بررسی کن)، و آیا کش `file_id` مثل موزیک قابل استفاده است؟
6. **دام‌ها و محدودیت‌ها:** انقضای لینک CDN، نیاز به کوکی/لاگین، ریت‌لیمیت، واترمارک، تفاوت ویدیو/اسلایدشو/کاروسل.
7. **پیشنهاد نهایی:** کدام روش برای هر پلتفرم روی Vercel (سرورلس) پایدارتر است و چرا؟

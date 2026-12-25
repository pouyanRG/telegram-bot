# AI-to-AI Report: Music Audio Quality Delivered to End Users

> **Superseded.** This describes the multi-provider waterfall and quality probe that have since been removed. For the current master-based design see the music section of `README.md`.

> **Handoff document.** Structured for machine/AI consumption. All claims are grounded in source code at the commit below; file/line references are exact.
>
> - **Repository:** `pouyanRG/telegram-bot`
> - **Branch:** `arena/4ac0a8bb-telegram-bot`
> - **Base commit:** `2e362e164a5bb809153ab13ed2b08bfae150b7fc` ("Use YouTube Music instead of video audio sources (#94)")
> - **Scope:** quality of the audio file ultimately delivered to the Telegram end user
> - **Language of code comments:** Persian (Farsi); identifiers in English
> - **Generated:** 2026-12-19

---

## 1. Executive Summary

The bot sources music through a ranked multi-provider waterfall and delivers the file to Telegram via server-side upload (`InputFile`), not raw URL forwarding. There is **no measured bitrate verification** of the final delivered file: the reported `qualityLabel` is a provider claim, not an `ffprobe` measurement. Effective delivered quality is therefore bounded by the source file quality; a large fraction of deliveries realistically fall in the **128–160 kbps** range, while "320kbps" labels are unverified claims. The only true re-encode in the music path is `webm/ogg → M4A (AAC 192k)`; Telegram does not transcode audio documents, so user-perceived quality equals source quality.

---

## 2. Source Waterfall & Priority Order

Entry point: `sourceMp3ForTrack()` in `lib/music/pipeline.ts` (approx. lines 215–400).

| Step | Source | Notes |
|---|---|---|
| 1 | Direct catalog: **SoundCloud** + **JioSaavn**, run in parallel with YouTube search | Highest priority; catalog hit wins immediately |
| 2 | Ordinary YouTube video converters (incl. Cobalt) | **Intentionally NOT invoked** (comment in `pipeline.ts`); Cobalt code exists in `lib/music/cobalt.ts` but has no caller outside its own file |
| 3 | Multi-provider race with **8-second collection window** | `resolveMultiProviderAudio()` in `lib/music/providers.ts:5341` |
| 4 | Persian MP3 sites | Last resort; only if `preferPersian && !instrumental && identifiedBy !== "shazam"` (`pipeline.ts:353`) |

### 2.1 Candidate ranking — `multiProviderRank()` (`lib/music/providers.ts:5324`)

```
soundcloud (direct, !preferStreamUpload) = 100   ← immediate win in race
jiosaavn && qualityLabel === "320kbps"   =  95
youtube-music                            =  90
jiosaavn (other)                         =  88
soundcloud (HLS / stream upload)         =  84
savetube                                 =  80
cnvmp3                                   =  78
piped                                    =  70
everything else (oceansaver, jsonconverter, youtube-innertube, …) = 50
```

Race mechanics: candidates collected up to 8 s; a rank ≥ 100 (SoundCloud direct) finishes the race immediately; candidates sorted by rank descending; `candidates[0]` is primary, rest are fallbacks (`providers.ts:5404–5467`).

Secondary fallbacks (only if zero primary candidates and a YouTube URL exists): `oceansaver`, `jsonconverter`, `youtube-innertube` (`providers.ts:5436`).

---

## 3. Per-Source Quality Labels vs. Reality

| Source | `qualityLabel` emitted | Ground truth |
|---|---|---|
| SaveTube | `"320kbps"` or `"128kbps"` | Tries `quality: "320"` first, falls back to `"128"` (`providers.ts:466–509`) |
| cnvmp3 | `"320kbps"` | **Hardcoded, unverified** (`providers.ts:2260`, `providers.ts:2295`) |
| JioSaavn | `"320kbps"` / `"160kbps"` / `"M4A"` | Picks `_320` URL only if `more_info["320kbps"] === "true"`, else `_160` (`providers.ts:1870–1907`); auth token requested with `bitrate=320` (`providers.ts:1555`) but actual file may be 160 |
| SoundCloud | `"256kbps"` if `t.quality === "hq"`, else `"MP3"` | Only Go+ HQ tracks are ~256; typical public streams ≈ 128 kbps mp3/ogg (`providers.ts:1143`) |
| Piped / YouTube-Music | actual `bitrate` of chosen stream, e.g. `"160kbps"` | Streams ranked: mp3(+300) > m4a(+200) > ogg(+100) > webm(+50), plus `bitrate/3000` capped at 99 (`providers.ts:2397–2404`); YouTube audio typically 128–160 kbps |
| YouTube Innertube direct | `"128kbps"` | itag 140 (m4a) ≈ 128 kbps AAC (`providers.ts:2759–2781`) |
| Persian sites | `"320kbps"` if `best.score >= 100`, else `"M4A"`/`"MP3"` | Score boosted when URL/label contains `"320"` — string heuristic, not measurement (`lib/music/persian.ts:313`, `persian.ts:410`) |

**Net assessment:** a substantial share of deliveries are realistically **128–160 kbps**; "320kbps" is mostly an unverified label claim.

---

## 4. Pre-Delivery Processing (`lib/music/handler.ts`)

1. **Server-side upload, never raw URL** — `prepareAudioUpload()` (`handler.ts:1419`): file is downloaded, tagged, and sent as `InputFile`. Rationale in code comment: raw-URL `sendAudio` ignores `thumbnail` and leaves upstream ad tags in the MP3.
2. **Tagging (lossless):**
   - MP3: complete ID3v2.3 rewrite (title/artist/album/year/cover) via `tagMp3WithRetryOrOriginal` — metadata only, no audio re-encode.
   - M4A/MP4: ffmpeg with `-c:a copy` + `attached_pic` (`handler.ts:938–939`) — lossless.
3. **Only real transcode in the music path:** `transcodeWebmToM4a()` (`handler.ts:820`): `webm/ogg → aac -b:a 192k`, timeout 20 s, output capped at 50 MB. One generation of lossy re-encode.
4. **HLS assembly:** `assembleHlsMp3Buffer()` (`handler.ts:396`), max `MAX_HLS_SEGMENTS = 240` (`handler.ts:71`), segments fetched in batches of 6, total capped at `MAX_TELEGRAM_AUDIO_URL_BYTES = 50 * 1024 * 1024` (`lib/music/types.ts:5`).
5. **Delivery:** `sendMusicAudioMessage()` → `ctx.replyWithAudio()` with `title`, `performer`, `duration`, `thumbnail` (`handler.ts:1182–1194`). Telegram does **not** transcode audio documents (unlike voice messages), so user receives source-quality bytes.
6. **Voice conversion path is unrelated:** `lib/convert.ts:142` uses `libmp3lame -b:a 96k -ac 1` only for `video-voice` (video→voice note), not for music.

---

## 5. Quality Controls That Exist

| Control | Location | What it does |
|---|---|---|
| Delivered-duration validation | `isDeliveredMusicDurationValid()` in `lib/music/cache.ts` (exported, used at `handler.ts:1826, 1975, 2157, 2612, 2657`) | Rejects/truncates mismatches vs. expected duration; blocks caching of unvalidated deliveries (`handler.ts:2168`) |
| Cache health check | `isCacheEntryHealthy()` (`cache.ts:213`) | Requires `qualityScore ∈ [1,3]`, valid cache key, sane title/artist/duration |
| `qualityScore` semantics | `getIdentityQualityScore()` (`cache.ts:738`) | **Identity confidence, NOT audio quality:** confidence high=3/medium=2/low=1; identifiedBy spotify/shazam/catalog/lrclib=3, youtube=2, filename_hint=0 |
| Diagnostics | `lib/music/musicDiagnostics.ts` | `recordPreparedAudio(format, bytes, streamed)`; `recordDelivery(cached, source, format, fileSizeBytes, mediaDurationSec, qualityLabel, attemptIndex)` — `qualityLabel` stored as-is from provider claim |
| Size cap | 50 MB throughout `handler.ts` (lines 467, 847, 1015, 1370, 1562, 1621, 1660) | Telegram audio limit; raises Persian user-facing error `📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.` |

---

## 6. Quality Controls That Are MISSING

1. **No `ffprobe` bitrate measurement of the final delivered file.** `recordPreparedAudio` captures only format/bytes/streamed. FFprobe tooling already exists (`lib/ffmpeg.ts`, `runFfprobeJson`) and is used for M4A metadata safety (`handler.ts:901`) but never for bitrate verification.
2. **No minimum quality threshold** — no candidate is rejected for being below e.g. 128 kbps; ranking never consults measured bitrate.
3. **Hardcoded/unverified labels** — cnvmp3 `"320kbps"` (`providers.ts:2260, 2295`), Persian string-heuristic `"320kbps"` (`persian.ts:410`), youtube-direct `"128kbps"` (`providers.ts:2779`).
4. **Naming confusion:** `qualityScore` (identity confidence 0–3) can be mistaken for audio quality in cache/diagnostics consumers.
5. **8-second race window** — a higher-ranked candidate arriving after the window is missed; among collected candidates the sort is rank-based only, ignoring actual bitrate.

---

## 7. Risk Register

| # | Risk | Impact | Evidence |
|---|---|---|---|
| R1 | Label/actuality mismatch (user gets 128 kbps labeled "320") | Perceived quality lower than advertised | §3 table |
| R2 | webm→m4a re-encode (AAC 192k) | One lossy generation | `handler.ts:837–839` |
| R3 | 8 s race window picks suboptimal source | Lower-ranked delivery | `providers.ts:5415–5421` |
| R4 | 50 MB Telegram cap | Failure for long/high-bitrate files | `types.ts:5` |
| R5 | Hardcoded 320 claims pollute diagnostics | Misleading telemetry | `providers.ts:2260` |

---

## 8. Recommendations (prioritized)

1. **Measure, don't trust:** run `ffprobe` on the buffer in `prepareAudioUpload()` (or post-tagging), record measured `bit_rate` into `recordPreparedAudio`/`recordDelivery`; keep provider claim alongside measured value for discrepancy analytics. *(FFmpeg/FFprobe helpers already available in `lib/ffmpeg.ts`.)*
2. **Rank by measured quality:** prefer candidates with measured ≥ 128 kbps; demote unverified "320" claims.
3. **Fix labels:** replace hardcoded `"320kbps"` with measured value or `null` (unknown).
4. **Rename/document `qualityScore`** as `identityConfidenceScore` (or add doc comments) to avoid confusion with audio quality.
5. **Optional:** widen or make adaptive the 8 s race window; log window timeouts (already emitted as `windowTimedOut` in `emitWaterfall`, `providers.ts:5455`).

---

## 9. Key File Index

| File | Role |
|---|---|
| `lib/music/pipeline.ts` | 4-step source resolution waterfall (`sourceMp3ForTrack`) |
| `lib/music/providers.ts` | All provider resolvers, `multiProviderRank`, race logic, quality labels |
| `lib/music/handler.ts` | Download, tag, transcode (webm→m4a), thumbnail, `replyWithAudio`, caching triggers |
| `lib/music/cache.ts` | Redis/DB cache, `qualityScore` (identity), health checks, duration validation |
| `lib/music/persian.ts` | Persian-site search; `320kbps` string heuristic |
| `lib/music/musicDiagnostics.ts` | Event/diagnostic emission (`recordDelivery`, `recordPreparedAudio`) |
| `lib/music/types.ts` | `SourcedMp3`, `MAX_TELEGRAM_AUDIO_URL_BYTES = 50MB` |
| `lib/ffmpeg.ts` | FFmpeg/FFprobe binary resolution + `runFfprobeJson` (available for bitrate probing) |
| `lib/convert.ts` | Unrelated sticker/voice conversions (`video-voice` = 96k mono) |
| `lib/music/cobalt.ts` | Cobalt resolver (requests 320 kbps) — **currently dead code, not called by pipeline** |

---

---

## Phase 2 — ادغام در کد پروداکشن (همهٔ ۵ گام انجام و سبز ✅)

| گام | تغییر | فایل |
|---|---|---|
| ۱ | probe (درخواست Range ۲۵۶KB + FFprobe) + رویدادهای ساخت‌یافته + فعال‌ساز mode (off/shadow/on) | `lib/music/qualityProbe.ts` (جدید) |
| ۲ | فراخوانی probe روی تاپ-N کاندیداها در پایان ریس چندprovider و کاتالوگ مستقیم (mode ≠ off) | `providers.ts` (دو جای `await probeCandidatesTopN(...)`) |
| ۳ | کپسول «امتیاز کیفیت»: ادعا (qualityLabel) در برابر اندازهٔ واقعی + سقف source فرود + هندل امتیاز مساوی | `qualityProbe.ts` (`qualityCompositeScore`) |
| ۴ | سخت‌گیری تطابق ترک با پرچم جدید `MUSIC_MATCH_STRICT` (پیش‌فرض خاموش) | `youtube.ts` + `pipeline.ts` (`matchesRequestedTrack`، `scoreCandidate` صادرشده) |
| ۵ | خط «Quality : …» در کپشن تلگرام (پیش‌فرض خاموش؛ نیازمند `MUSIC_QUALITY_PROBE=on`) | `handler.ts` (`buildMusicCaptionHtml` + `measuredQuality` در replyMeta) |

**تست‌های این جلسه (هر دو exit 0):**

- `npm run test:music` → **۸۳ سبز** (baseline ۷۴ + **۹ تست جدید**: شادو، سه‌گانهٔ گام ۳، دو تست گام ۴، تست کپشن، دو تست Phase 3)
- `npm run test:quality` → **۳۵ سبز** (unit + fixtures + envها + scoring)

**گام ۳ — امتیاز کیفیت (`qualityCompositeScore`):**

- بدون probe → **۱۰۰** (بی‌طرف؛ یعنی زیر mode خاموش رفتار قبلی تغییری نمی‌کند)
- امتیاز = kbps اندازه‌گیری‌شده؛ برای منابع مشتق از YouTube سقف از پیش‌تنظیم (پیش‌فرض ۱۶۰)
- ادعای ۲۵۶+ بدون اندازهٔ متناسب در هند shadow → جریمهٔ نرم ×۰.۹
- **هندل امتیاز مساوی: rank قدیمی `multiProviderRank`** (یعنی حتی در mode=on، در تساوی کیفیت، انتخاب امروز حفظ می‌شود)

**گام ۴ — `MUSIC_MATCH_STRICT=1` (فقط در mode=on؛ پیش‌فرض خاموش):**

- پنجرهٔ زمانی دقیق‌تر: **۱۵ ثانیه / ۱۰٪** (به‌جای ۳۰ / ۲۰٪) در `matchesRequestedTrack`
- جریمهٔ شدیدتر انحراف زمان در رتبه‌بندی یوتیوب: **−۶۰** (بیش از ۳۰ ثانیه) و **−۳۰** (۱۵ تا ۳۰ ثانیه)
- ردِ صریح کاندیدای متناظر variantهای خواسته‌نشده (remix/radio/live) با `rejectionReason="variant_not_requested"`
- همه‌جا پشت `mode=on` بسته‌بندی شده → **rollback فقط با `MUSIC_QUALITY_PROBE=off`**

**گام ۵ — خط کیفیت در کپشن (`MUSIC_CAPTION_QUALITY=1` و `MUSIC_QUALITY_PROBE=on`):**

- `Quality : MP3 320kbps` (یا `Quality : AAC ≈89kbps` وقتی تخمینی) بلافاصله بعد از ردیف Track — **فقط وقتی اندازه‌گیری واقعی وجود دارد**
- بدون پرچم / در shadow / روی مسیر cache / بدون دادهٔ اندازه‌گیری → کپشن **بایت‌به‌بایت** قبلی
- `measuredQuality` فقط در حافظه است و در ذخیرهٔ cache نمی‌رود (سند کد در `types.ts`)

**اعتبارسنجی Phase 3 — fail-open و هندل تساوی (تست‌های جدید):**

- **شکست کامل شبکهٔ probe** → صفر رویداد success، انتخاب دقیقاً legacy (soundcloud)، بدون `measuredQuality` ضمیمه‌شده
- **تساوی واقعی امتیاز** (هر دو کاندیدا ۱۲۸ اندازه‌گیری‌شده) → شکسته شدن با rank قدیمی (SoundCloud ۱۰۰ > جیوساون)

**اندازه‌گیری روی اینترنت واقعی (روی ماشین خودتان):**

```bash
node scripts/measure-real-quality.mjs            # ۵ آهنگ پیش‌فرض
node scripts/measure-real-quality.mjs --songs "Artist - Title;Artist2 - Title2"
```

برای هر آهنگ: resolve واقعی با mode=off («انتخاب قدیمی» = رفتار امروز) + providerهای تکمیلی (جیوساون/فارسی) + probe واقعی هر کاندیدا → جدول codec / bit_rate / sample_rate / size / ادعای برچسب / انتخاب قدیمی / انتخاب جدید + خلاصهٔ «ادعای ۳۲۰ در برابر اندازهٔ واقعی» در `measure-real-quality-report.md` (کلیدها فقط از `.env.local`/`.env` خوانده و هرگز چاپ نمی‌شوند).
**تست نشد:** اجرای واقعی روی اینترنت آزاد — سندباکس دسترسی به سایت‌های موزیک ندارد؛ مکانیزم اسکریپت (باندل/‌env/گزارش/پاک‌سازی) همین‌جا آزمایش و سبز شد.

**فعال‌سازی مرحله‌ای + بازگردانی:**

1. `MUSIC_QUALITY_PROBE=shadow` + مشاهدهٔ رویدادهای `music_quality_probe` (داشبورد/لاگ) چند روز → نرخ موفقیت، زمان probe، نرخ تخمین
2. `MUSIC_QUALITY_PROBE=on` → اثر واقعی روی انتخاب (re-rank) — خروجی‌ها را مقایسه کنید
3. `MUSIC_MATCH_STRICT=1` + `MUSIC_CAPTION_QUALITY=1` → سخت‌گیری تطابق + خط کیفیت کپشن
4. **بازگردانی فوری: `MUSIC_QUALITY_PROBE=off`** (strict و caption وابسته به on هستند و خودبه‌خود بی‌اثر می‌شوند)

---

## Phase 4 — «کیفیت مهم است، منبع نه» (گام ۶)

**مشکل مشاهده‌شده در production (لاگ ۲۰۲۶-۱۲-۲۲، correlationId `7123313e`):** با وجود لینک/آیتم یوتیوب، استخر کاندیدا فقط `[youtube-music?, soundcloud]` بود — جیوساون (منبع ۳۲۰ واقعی) و کانورتورهای URL-helpers به‌دلیل `musicMediaStrict` حذف بودند → **تک‌کاندیدای ۹۶kbps (m4a/aac) تحویل شد** در حالی‌که برچسب provider «MP3» بود.

**تغییرات — همه فقط در `MUSIC_QUALITY_PROBE=on` (off/shadow رفتار #94 را بایت‌به‌بایت حفظ می‌کند):**

1. **باز شدن استخر کاندیدا:** +`jiosaavn` همیشه، +کانورتورهای مبتنی بر URL (`savetube`/`cnvmp3`/`piped`) برای لینک معمولی یوتیوب — شکار منابع ۳۲۰ فارغ از منبع.
2. **هدف کیفیت جدید `MUSIC_QUALITY_TARGET_KBPS` (پیش‌فرض ۳۲۰؛ `0` = غیرفعال):** هر کاندیدای اندازه‌گیری‌شده ≥ هدف، **فارغ از rank منبع** فوری برندهٔ پنجره می‌شود (مثلاً جیوساون با rank ۹۵ در برابر ساندکلاد rank ۱۰۰).
3. **probe همهٔ کاندیداها در on** (قبلاً top-3 — کاندیدای ۳۲۰ِ کم‌رتبه گم می‌شد).
4. **مسیر کاتالوگ مستقیم** هم در on همیشه جیوساون را کاندیدا می‌کند.
5. **نرم‌بودن (fail-open):** اگر هیچ‌جا به هدف نرسید → بهترین کاندیدای موجود تحویل می‌شود و خط `Quality : …` در کپشن همان واقعیت را نشان می‌دهد؛ هرگز «پیدا نشد» صرفاً به‌خاطر نبود ۳۲۰ نمی‌گوید.

**تست‌ها (سبز):** `npm run test:music` → **۸۵** (۲ تست جدید گام ۶: برد-زود-هدف با rank ۹۵ و بازشدن استخر on در برابر off)؛ `npm run test:quality` → **۳۵**.

**بازگردانی:** `MUSIC_QUALITY_TARGET_KBPS=0` (فقط هدف خاموش؛ استخر on می‌ماند) یا `MUSIC_QUALITY_PROBE=off` (بازگشت کامل به رفتار قبل از پروژه).

---

*End of report. Phase 2/3 line numbers refer to this same branch `arena/4ac0a8bb-telegram-bot` (base commit `2e362e164a5bb809153ab13ed2b08bfae150b7fc`); Phase 4 landed via a follow-up commit on the same branch.*

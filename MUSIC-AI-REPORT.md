# MUSIC FINDER — AI-to-AI DATA REPORT

```yaml
meta:
  repo: pouyanRG/telegram-bot
  branch: arena/6f0bfdea-telegram-bot
  base_commit: 2a8052554b8e9e0881e41df04abd42c6b500da5d
  date: 2026-12-05
  scope: lib/music/* + entry routing in lib/bot.ts, lib/mode.ts, lib/middleware.ts (cache housekeeping only)
  companion: MUSIC-SEARCH-REPORT.md   # deep-dive on lyrics-vs-title classification only; this file is the full-system superset
  language_of_code_comments: fa/en mix
  runtime: Next.js API route webhook (serverless) + grammY; FFmpeg/FFprobe vendor binaries via platform installers; Upstash Redis optional; Postgres via Drizzle
  evidence: static code audit with line refs; pure-function claims verified by executing replicas on Node (normalize/lyrics/cacheKey/parseArtistAndTitle/regex \b)
```

---

## A. MACHINE-READABLE SYSTEM INVENTORY

### A.1 Entry points

```yaml
entrypoints:
  - trigger: "telegram text message while DB mode == 'music'"
    route: "lib/bot.ts:1155-1162 -> handler.handleMusicText (handler.ts:1322)"
    input: ctx.message.text
  - trigger: "BTN.music button (hears) or callback menu:music"
    route: "handler.registerMusic (handler.ts:1411) -> setMusicMode + sendMusicGuide"
    note: "guide advertises 7 input kinds: spotify link / soundcloud link / youtube-music link / artist+title / lyric fragment / voice / video"
  - trigger: "voice message while mode=='music'"
    route: "handler.ts message:voice -> handleMusicMedia(fileId, durationSec, filenameHint='voice.ogg')"
  - trigger: "audio message while mode=='music'"
    route: "message:audio -> handleMusicMedia(filenameHint=audio.file_name||'audio.mp3')"
  - trigger: "video / video_note while mode=='music'"
    route: "message:video|video_note -> handleMusicMedia"
    NOT_handled: "message:document (audio sent as document), message:video with file_name path traversal guarded in shazam temp only"
state:
  mode_key: "cache table: mode:{userId} = {mode:'music'} (lib/mode.ts) — DB-backed, serverless-safe"
  dedupe:   "middleware.dedupeUpdates: dedupe:upd:{update_id} Redis ex=86400 else processed_updates table"
  lock:     "music:lock:{userId} Redis SET NX ex=45s, fail-open to in-process Set (handler.ts:93)"
```

### A.2 Core types (lib/music/types.ts)

```yaml
MusicResolution:            # pipeline.ts output, discriminated union
  - kind: cache-hit         # {entry: CachedMusicEntry, rawQuery?}
  - kind: sourced           # {track: IdentifiedTrack, mp3: SourcedMp3, fallbacks?: SourcedMp3[], rawQuery?}
  - kind: not-found         # {reason: shazam_no_match|track_not_found|mp3_not_found, track?}
IdentifiedTrack:
  title: string; artist: string; cacheKey: string; isPersian: boolean
  youtubeId?: string; youtubeUrl?: string; durationSec?: number
  coverUrl?: string; coverThumbUrl?: string; coverFileId?: string
  releaseDate?: string; identifiedBy: shazam|youtube|query
SourcedMp3:
  mp3Url: string; source: persian|cobalt|savetube|soundcloud|jiosaavn|piped|cnvmp3|youtube-converter|youtube-direct
  qualityLabel?; title?; artist?; coverUrl?; coverThumbUrl?; releaseDate?; durationSec?
  requestHeaders?; fileExtension?: mp3|m4a|mp4|ogg|webm; preferStreamUpload?
ParsedMusicLink:
  - {kind: youtube,   url: canonical watch URL, originalUrl, videoId[11 chars]}
  - {kind: spotify,   url, originalUrl, trackId?[22 chars]}
  - {kind: soundcloud,url, originalUrl, isShortLink}
CachedMusicEntry:
  cacheKey,title,artist,source,youtubeId?,youtubeUrl?,mp3Url?,telegramFileId(REQUIRED),
  durationSec?,coverUrl?,coverThumbUrl?,coverFileId?,releaseDate?
```

### A.3 Hard limits & timeouts (verified constants)

```yaml
limits:
  text_query_chars:        {min: 2, max: 600, loc: handler.ts:1333, behavior_over_max: REJECT_NO_TRUNCATION}
  media_input_bytes:       20 MiB            # types.MAX_MUSIC_INPUT_BYTES, handler.handleMusicMedia
  telegram_audio_bytes:    50 MiB            # types.MAX_TELEGRAM_AUDIO_URL_BYTES; breach throws UserError (aborts candidate loop)
  cover_bytes:             2 MiB             # handler.MAX_COVER_BYTES
  thumb_bytes:             195 KiB, max_px 300 (target), jpeg only  # handler.MAX_THUMB_BYTES
  filename_chars:          80                # safeAudioFilename slice
  telegram_title_64:       "title/performer sliced to 64 chars on send"
timeouts_ms:
  youtube_search:          9000   # per attempt; lyrics path may do 2 attempts (with/without ' song')
  persian_fetch_html:      6500   # per page fetch (persian.ts)
  persian_wp_rest:         5000
  provider_generic:        7500   # PROVIDER_TIMEOUT_MS (SoundCloud search etc.)
  cobalt_configured:       10000
  cobalt_unauth_default:   2500   # only if fetchCobaltMp3 called without key/custom endpoint
  enrich_itunes_deezer:    4000   # + Deezer detail 1500
  shazam_ffmpeg:           18000  # per window extraction
  shazam_api:              12000  # per recognise attempt; up to 2 attempts/window (recognise + recognizeSong)
  cover_fetch:             3500
  stream_fallback_fetch:   25000  # handler audio stream
  overall_deadline:        NONE   # <-- no end-to-end budget anywhere in pipeline (see I-01)
search_fanout:
  youtube_candidates:      6      # youtube-sr limit, type=video only
  persian_candidates:      keep_top_5_scored, try_top_2_posts_per_site, wp_rest_per_page_5_try_top_2
  soundcloud_candidates:   limit_10, try_top_3_streams, queries_max_2
  jiosaavn_candidates:     n=10, try_top_2
  enrich_candidates:       limit_5 (iTunes & Deezer separately)
  persian_queries_built:   max_3 (buildPersianSearchQueries slice(0,3))
  hls_segments:            max_240, batch_6
```

### A.4 Cache (lib/music/cache.ts)

```yaml
keys:
  track_redis:  "music:track:{cacheKey}"            TTL 30d
  yt_redis:     "music:yt:{youtubeId}"              TTL 30d
  query_redis:  "music:q:{sha256(keySlug(query))[:32]}" -> cacheKey   TTL 7d
  query_db:     "music_q:{same hash}" in cache jsonb table, read-age-limit 30d
  meta_db:      "music_meta:{sha256(cacheKey)[:32]}" {releaseDate,coverFileId,coverThumbUrl}
  sc_client_id: "music:sc:client_id" Redis ex=21600s (6h); in-process TTL 30min
lookup_order:
  alias:  [redis query->cacheKey -> lookupMusicCache] else [db music_q: (<=30d) -> lookupMusicCache]
  track:  [redis track: / yt:] else [postgres music_cache by cacheKey OR youtubeId] -> warm redis
save:     "only AFTER successful Telegram send (handler), keyed by track.cacheKey + optional rawQuery alias"
evict:    "invalidateMusicCache(cacheKey,youtubeId,rawQuery) — only auto-triggered on Telegram 400 stale file_id"
housekeeping: "middleware.ts: delete music_q:% >30d; delete music_cache where created>90d AND hit_count<=1 (popular rows effectively immortal)"
cacheKey_formula:   # types.ts:440 buildTrackCacheKey — youtubeId IGNORED when title present
  if slug(artist) && slug(artist)!='unknown artist' && slug(title): "track:{artist} - {title}"
  elif slug(title):                                                  "track:{title}"        # <-- cross-artist collision
  elif youtubeId:                                                   "yt:{youtubeId}"
  else:                                                             "q:{sha256(artist:title)[:24]}"
keySlug: "normalizeMusicText().toLowerCase(), strip all non-[letter|number|space] to space"
         # folds ي/ك/ة/ZWNJ; does NOT fold fa digits ۱۲۳<->123, does NOT transliterate fa<->latin
```

### A.5 External dependencies (all unofficial/scraped except iTunes/Deezer search + oEmbeds)

```yaml
env_vars:
  COBALT_API_URL, COBALT_API_URLS, COBALT_API_KEY     # cobalt.ts; if none set, Cobalt path is SKIPPED in pipeline (cobalt.ts:31 isCobaltConfiguredOrMocked)
  MUSICFA_BASE_URL, PERSIAN_MUSIC_URLS               # persian.ts custom site waves (prepended)
  SOUNDCLOUD_CLIENT_ID                               # providers.ts; if set, 401-refresh disabled
  SAVETUBE_SECRET_HEX                                # default hardcoded hex in providers.ts:149 area (SAVETUBE_DEFAULT_SECRET_HEX)
  PIPED_API_URLS                                     # providers.ts; defaults pipedapi.kavin.rocks, api.piped.private.coffee, pipedapi.drgns.space
providers:
  identification: [youtube-sr scrape (no API key), Shazam via node-shazam/shazamio-core WASM, Spotify oEmbed+embed scrape, SoundCloud api-v2 resolve/oEmbed/slug, YouTube oEmbed]
  audio_extract:  [persian WP sites scrape, Cobalt (opt-in), SaveTube AES-CBC, CnvMP3, OceanSaver poll, Piped streams, SoundCloud api-v2 transcodings, JioSaavn generateAuthToken + DES fallback + saavn.dev mirrors, JSON converter (prexzyapis), YouTube InnerTube ANDROID_VR/IOS clients]
  metadata:       [iTunes Search API, Deezer public API]
failure_semantics: "every provider failure is swallowed to null + console.warn; no per-stage metric/event reaches the user or persisted state"
```

---

## B. CONTROL FLOW PER INPUT KIND

### B.1 TEXT_FREE — `resolveMusicFromText` (pipeline.ts:403)

```
1. parseMusicLink(raw)  ──hit──> resolveMusicFromLink (B.2)          [pipeline.ts:410]
2. query = normalizeMusicText(raw)                                   [types.ts:192]  (destroys \n and ZWNJ)
3. flags: persianQuery = isPersianText(query) || latin-alias(query)  [pipeline.ts:418]
          instrumental = INSTRUMENTAL_RE.test(query)                 [types.ts:363]
          lyrics       = query.includes("\n") || words>=6            [pipeline.ts:420]  (\n dead, see W-04)
4. cache: lookupMusicByQueryAlias(query)  ──hit──> cache-hit         [pipeline.ts:424]  (NO lyrics gate)
          if !lyrics: lookupMusicCache(track:{whole query}) ──hit──> cache-hit
5. track = searchYoutubeTrack(query)                                 [pipeline.ts:435]  <-- SINGLE SOURCE OF TRUTH
   └─ inside youtube.ts:97: if isLikelyLyrics(types.ts:367) && !/\b(song|music|lyrics|آهنگ|موزیک)\b/ -> query+" song"
                            search youtube-sr limit=6; if empty && suffixed -> retry bare
                            winner = argmax scoreCandidate (youtube.ts:39); REJECT only if best<=-1000
                            artist/title = musicMeta ?? parseArtistAndTitle(video.title, channel)  [types.ts:404]
6a. track==null:
      if persianQuery && !instrumental && !lyrics: searchPersianMp3(query) -> sourced|cache-hit   [pipeline.ts:439]
      searchDirectCatalogFallback(query): parseArtistAndTitle(USER TEXT) [only user-text parse in codebase]
          -> SoundCloud + JioSaavn; hits[0] in Promise order (SoundCloud first) wins  [providers.ts:2314]
      else not-found/track_not_found
6b. track!=null:
      cache lookup(cacheKey|youtubeId) ──hit──> cache-hit
      enrichPromise = iTunes+Deezer (parallel, awaited later)
      sourced = sourceMp3ForTrack(track, rawQuery=query, preferPersian=persianQuery||track.isPersian, instrumental)
      if !sourced -> not-found/mp3_not_found (+track, handler shows YT link)
      applyMetadataEnrichment (may REPLACE artist/title/cacheKey) -> optional refined cache re-check
      -> sourced
7. sourceMp3ForTrack (pipeline.ts:103):
      a. if preferPersian && !instrumental: buildPersianSearchQueries(track.artist,title,rawQuery) [persian.ts:464, max3]
           rawQuery included ONLY if !isLikelyLyrics(rawQuery); searchPersianMp3 -> hit returns early
           (and OVERWRITES track.title/artist with persian post's parsed heading if present)
      b. if !track.youtubeUrl: searchYoutubeTrack(cleanTrackQuery(artist,title)) to fill youtubeUrl
      c. if youtubeUrl && Cobalt configured: fetchCobaltMp3 -> hit returns
      d. resolveMultiProviderAudio (providers.ts:2249): parallel [SaveTube, CnvMP3, Piped, SoundCloud, JioSaavn]
           rank by SOURCE only: savetube100 cnv98 sc-progressive95 jiosaavn320=90 jiosaavn82 sc-hls76 piped70 other50
           if empty && youtubeUrl: secondary [OceanSaver, JsonConverter, InnerTube]
8. handler.deliverMusicResolution (handler.ts:1048):
      cache-hit: send cover(fileId) + audio(fileId); on Grammy 400 -> invalidate + retryFresh(bypassCache)
      sourced:   send cover FIRST, then try candidateQueue [primary, ...fallbacks];
                 if queue exhausted && !lazyLoaded: resolveMultiProviderAudio again (+YT search if no youtubeUrl)
                 if still exhausted && youtubeUrl: fetchSecondaryYoutubeMp3 [Cnv,Ocean,Piped,Json,InnerTube]
                 dedup by mp3Url only. UserError (>50MB) ABORTS loop immediately (no next candidate).
                 if sent: saveMusicCache(entry, rawQuery)   <-- alias poison point
                 if !sent: delete cover msg ONLY if coverFileId==null (photo covers leave orphan), return mp3_not_found text
```

### B.2 LINK kinds — `resolveMusicFromLink` (pipeline.ts:196)

```
alias cache by canonical+original URL first.
youtube:  oembed(title,author,thumb) else searchYoutubeTrack(videoId STRING) [see W-09]
          track{title,artist from oembed|ytMeta, youtubeId=link id}; cache; enrich ∥ sourceMp3ForTrack(cleanHint)
spotify:  resolveSpotifyLinkMeta: shortlink follow -> oembed + /embed/track scrape (__NEXT_DATA__/meta) -> page scrape fallback
          if null -> track_not_found. Then searchYoutubeTrack(cleanTrackQuery(artist,title)) fills youtubeId/url ONLY
          (metadata stays Spotify's) -> sourceMp3ForTrack(searchHint)
soundcloud: resolveSoundCloudLinkTrack: api-v2/resolve (needs client_id) -> stream if full track
          else oEmbed -> else slug parse /{artist}/{track} (-_ -> space)
          if mp3 present -> sourced directly; else sourceMp3ForTrack(cleanHint)
parseMusicLink (types.ts:588): FIRST http(s) URL in text only; youtube needs valid 11-char id;
  spotify needs /track/{22}; soundcloud needs /{a}/{b} non-system root & not sets.
  => playlists/albums/sets/search URLs return null -> fall through to TEXT_FREE with URL string as query (see N-08)
```

### B.3 MEDIA (voice/audio/video) — `resolveMusicFromMedia` (pipeline.ts:542)

```
identifyWithShazam(buffer,{durationSec,filenameHint})   [shazam.ts]
  ffmpeg -> wav16k mono; W1 @0s 12s; W2 if dur>=16 @min(dur/3,20)s 12s; W3 if dur>=36 @min(0.65*dur,45)s 12s
  per window: recognise() 12s timeout, fallback recognizeSong(PCM) 12s
  if ffmpeg missing: raw file straight to recognise (mp4/ogg likely fail)
  mapShazamResult requires track.title && track.subtitle else null
null -> not-found/shazam_no_match   (filename/ID3 metadata NEVER consulted — filenameHint used only for ext)
cache by cacheKey; if !youtubeUrl||!durationSec: searchYoutubeTrack("{artist} {title}") fills youtubeUrl (see W-10)
enrich ∥ sourceMp3ForTrack(preferPersian=isPersian(track), instrumental=false)
```

---

## C. SCORING FORMULAS (exact, from code)

```yaml
youtube_scoreCandidate (youtube.ts:39):   # winner-take-all over <=6 videos; accept iff best > -1000
  live: -10000 | duration>15min: -5000 | duration in [20s,8min]: +40 | duration<20s: -40 | duration 8-15min: 0 | duration 0/unknown: 0
  shorts: -50 | video.music[] present: +35 | channel.verified: +15
  title has 'official audio' or channel endswith '- topic': +30
  elif 'official music video'|'official video': +20 | elif 'lyric'|'audio' in title: +10
  for term in [reaction,tutorial,piano tutorial,karaoke,1 hour,loop,slowed,nightcore,cover,remix]:
      if term in titleLower and term not in queryLower: -25 each   # English substrings only; fa equivalents unpenalized
  token_overlap: round(35 * matched/len(queryTokens>=2chars))     # substring includes() on title|channel
  # views field fetched but UNUSED. No minimum-confidence threshold besides >-1000.
persian_post_score (persian.ts:123 scoreSearchPost):
  per meaningful token (len>=2, stopwords removed): +30 if substring in normalized title OR decoded href
  matched==0 -> -100 (reject) | matched==all -> +40 | matched < min(2,ceil(n/2)) -> -15
  title has ریمیکس & query lacks ریمیکس/remix: -20 | آلبوم: -15 | موزیک ویدیو|تیزر: -25 | دمو: -25   # fa words only
  accept score>=0; sort desc; keep 5; caller tries top 2 posts only
persian_mp3_link_score (persian.ts:236 parseMusicFaPostHtml):
  url/label contains '320'|کیفیت عالی: +100 | '128'|متوسط: +30 | else +50; .mp3:+10 .m4a:+5
  demo|preview|teaser|دمو|پیش نمایش|تیزر in url/label: -120   # filtered out at >=0
soundcloud_candidate (providers.ts:454):
  hard reject -10000: policy BLOCK/SNIP, streamable==false, dur<15s or >20min, full_duration>dur+5s (30s previews),
                      no transcodings
  matchedTitle==0 && matchedRaw==0 -> -5000   # artist-only match does NOT save it; matchedRaw=[] if isLikelyLyrics(raw)
  score = 30*matchedTitle + 20*matchedArtist + 15*matchedRaw
        +35 if all title tokens | +20 if all artist tokens | +25 if progressive-mp3 transcoding
        duration: <=20s diff +30 | <=60s +15 | else -10 (missing duration: 0)
        -10 each for [slowed,nightcore,8d,karaoke,cover,remix,live] in candidate not in (artist+title+rawQuery)
jiosaavn_candidate (providers.ts:893):
  matchedTitle==0 -> -1000 (hard reject); score = 30*matchedTitle + 20*matchedArtist +25 if all title tokens
  duration <=15s +25 | <=60s +10 | else -10 ; karaoke/tribute -20 if not requested
  accept score>=0  # NO artist-match requirement: same-title/different-artist passes
  entry gate: searchJioSaavnMp3 returns null immediately if resolved query isPersianText
enrichment_match (providers.ts:2067/2128, iTunes & Deezer identical shape):
  score = 100*tokenOverlapRatio(title) + 40*tokenOverlapRatio(artist in artist+title) +12 if |dur diff|<=15s, -25 if >90s
  skip if score<45 | matched := titleRatio>=0.6 || (titleRatio>=0.4 && artistRatio>=0.5)
  tokenOverlapRatio = fraction of target tokens substring-found in candidate (extractTokens: len>=2, stoplist)
  if matched: applyMetadataEnrichment REPLACES artist/title + rebuilds cacheKey (pipeline.ts:51)
piped_stream_rank (providers.ts:1373): mp3/mpeg +300 | mp4/m4a +200 | ogg +100 | webm +50 | + min(99, bitrate/3000)
text_classifiers:
  normalizeMusicText (types.ts:192): ي->ی ك->ک ة->ه, strip U+064B..U+065F+U+0670, ZWNJ->space, \s+->single space, trim
  isPersianText (types.ts:203): /[\u0600-\u06FF]/ anywhere (Arabic script counts as Persian)
  isLikelyPersianTrack (types.ts:346): isPersianText(artist+title+raw) OR latin-alias map hit (~110 hardcoded Iranian artists)
  isLikelyInstrumental (types.ts:363): /بی[\s‌]*کلام|اینسترومنتال|کارائوکه|\binstrumental\b|\bkaraoke\b|\bpiano cover\b|\bguitar cover\b|\bsoundtrack\b|\bbacking track\b|\btype beat\b/i
  isLikelyLyrics_A (types.ts:367): cleaned.includes(\n)[DEAD] || words>=6 || (len>=36 && !/[-–—]/)
  lyrics_B_pipeline (pipeline.ts:420): query.includes(\n)[DEAD] || split(/\s+/).length>=6     # '-' counts as a word; A superset of B
  parseArtistAndTitle (types.ts:404): '|'->first fa segment; ^(.{2,60}?)\s+[-–—]\s+(.{2,100})$ -> artist|title; else artist=channel-cleaned|Unknown
  cleanTrackQuery (types.ts:511): strip (),[],{} segments; -Topic/VEVO/Official; (ft|feat|featuring) X... to end/dash; prod. by...;
                                  official/lyric/visualizer/hd/4k... words; dedup artist-prefix in title
```

---

## D. BUG CATALOG — causes of WRONG TRACK or NOT FOUND

Severity: `P0` = wrong audio delivered confidently / whole input class broken · `P1` = frequent wrong-or-notfound · `P2` = edge/robustness.
Class: `WRONG` | `NOTFOUND` | `BOTH` | `UX/LATENCY`.

### D.1 WRONG_TRACK class

| ID | Sev | Location | Root cause | Trigger example | Impact |
|---|---|---|---|---|---|
| W-01 | P0 | `youtube.ts:39-95,97` | No confidence threshold: winner accepted iff score>`-1000`. A Shorts-length/unknown-duration/wrong-version candidate with negative score still wins if it's the max. Token overlap capped at +35 while duration+music+official+verified can reach +120 — a polished WRONG version (cover/live/remix on verified Topic channel) beats the correct one. Penalty for cover/remix/live variants is only −25 and English-only. `views` unused. Limit 6. | Query matches a famous cover's title tokens; original is #7 or unpolished upload | Wrong recording delivered with confident caption; then cached (W-07) |
| W-02 | P0 | `pipeline.ts:435` + `youtube.ts:120` | Single-source-of-truth identification: free text is NEVER parsed into artist/title (except catalog fallback) and NEVER cross-checked against Persian catalog/lyrics DB. Whatever YouTube returns becomes canonical; all downstream sourcing (Persian queries, SC, Saavn) uses that possibly-wrong artist/title. Lyrics-mode makes it worse: raw lyric is excluded from every downstream query (`persian.ts:491,503`, `providers.ts:495,637,2205`), so no corrective signal exists. | Lyric fragment → YT returns popular song sharing a word/duration profile | Wrong track + wrong caption, self-confirming pipeline |
| W-03 | P1 | `providers.ts:893,2275` | JioSaavn accepts same-title/different-artist (artist match not required, score≥0). SoundCloud accepts title-only or raw-only match (`matchedTitle==0&&matchedRaw==0` is the only reject). Multi-provider ranking is by SOURCE prestige, not identity confidence — SaveTube/CnvMP3 (converters of the YT url) always outrank catalog hits, so catalog's possibly-correct match never overrides a wrong YT identification. | Two artists have a song named "Alone"/"Love"; catalog returns the other artist's | Wrong artist's audio under right title caption (or vice versa) |
| W-04 | P1 | `types.ts:367` vs `pipeline.ts:420` | **Dual lyrics definitions.** A⊃B: texts with words<6 but len≥36 and no dash are lyrics for youtube/persian/providers but NOT for pipeline gates. Verified: `Ludwig van Beethoven Moonlight Sonata` → A=true, B=false. Behavior depends on which subsystem touches the query first. | Long 5-word titles/lyrics without dash | Unpredictable query mutation (+" song", raw exclusion) on title queries; or raw inclusion on lyric queries |
| W-05 | P1 | `types.ts:192,367` + `pipeline.ts:420` | **`\n` check is dead code** (normalize collapses whitespace first) and **ZWNJ→space inflates fa word counts** (`می‌خوام`=2 words). `\b(?:…\|آهنگ\|موزیک)\b` in `youtube.ts:121` never matches Persian (JS `\b` is ASCII-only — verified on Node), so ` song` is appended even when user wrote «آهنگ». | 2-line short lyric; «آهنگ محسن چاوشی کوه …» long query | Short lyrics treated as titles (no suffix, wrong search); long titles treated as lyrics |
| W-06 | P1 | `types.ts:440` `buildTrackCacheKey` | **Cache-key collisions (verified by execution):** (a) `youtubeId` ignored whenever title exists → original/remix/live/sped-up of same artist+title share one entry; first-served version wins forever. (b) Unknown artist → key is title-only → `track:hello` for EVERY artist's "Hello" (verified). (c) fa digits ≠ latin digits → duplicate entries (miss, not wrong). | Search "Adele Hello" after someone cached unknown-artist "Hello" | Wrong audio served instantly from cache; 400-retry never fires because file_id is valid |
| W-07 | P1 | `handler.ts:1230` save + `cache.ts:134` alias | **Alias poisoning:** every successful delivery saves `rawQuery → cacheKey` (Redis 7d / DB 30d). A one-time YT misidentification of a lyric fragment becomes permanent for that exact text. Alias lookup has no lyrics/confidence gate. Invalidation only on Telegram-400 stale file_id. | Same lyric fragment sent by another user later | Repeated wrong track for that fragment across users |
| W-08 | P1 | `providers.ts:2067,2128` + `pipeline.ts:51` | **Enrichment overwrite:** iTunes/Deezer `matched` needs only titleRatio≥0.6 (substring tokens). On match, artist/title are REPLACED and cacheKey rebuilt — even when the AUDIO was correctly sourced. Loose (unmatched) enrichment still donates releaseDate/cover. | Same-title song by another artist with similar duration | Correct audio, wrong caption/ID3/cache entry (user-visible "wrong song" perception + polluted cache) |
| W-09 | P1 | `pipeline.ts:218-228` | **YouTube-link oEmbed failure path:** falls back to `searchYoutubeTrack(videoId)` — searching the 11-char ID as text. If it returns a different video, code overwrites only id/url, keeping the WRONG video's title/artist/duration/cover. Audio (from link URL) is right; metadata + cacheKey are wrong. | oEmbed rate-limited/blocked for a valid video link | Wrong caption, wrong cache key, possible collision with the other track |
| W-10 | P1 | `pipeline.ts:542-575` | **Shazam→YouTube version drift:** if Shazam gives no youtubeUrl/duration, `searchYoutubeTrack("{artist} {title}")` fills it (W-01 applies). Converters then extract THAT version (e.g. live/remix) while caption keeps Shazam's original. First Shazam window hit is accepted without cross-window voting. | Shazam identifies original; YT search picks Topic/live version | Caption says original, audio is another version |
| W-11 | P2 | `types.ts:404` `parseArtistAndTitle` | Assumes `Artist - Title` order, dash surrounded by spaces, artist ≤60ch, title ≤100ch (verified): reversed `Shape of You - Ed Sheeran` → artist="Shape of You". Artist >60ch → artist=channel, title keeps whole string. `A\|B` picks first Persian segment even if it's title-only → artist=channel. Affects YT results, Persian headings, catalog probe, SC/Saavn titles. | Titles with internal " - ", featuring separators, long names | Swapped/garbage artist-title → wrong downstream queries + caption |
| W-12 | P2 | `persian.ts:123,510` | **First-hit-wins across sites/queries:** `searchPersianMp3` returns the first non-null in (query × wave × site-array) order via `Promise.allSettled` iteration — scores are never compared ACROSS sites or queries. A weak same-artist-different-song post (score≥0, has mp3) on music-fa beats a perfect match on rozmusic. Only top-2 scored posts per site are opened. | Artist has two songs sharing a word; first site's top post is the other song | Wrong Persian track (320kbps, confident) |
| W-13 | P2 | `providers.ts:454` SC scoring | `queryContext` for variant penalties includes rawQuery even for lyrics; duration mismatch >60s is only −10; artist tokens are substring-matched (`includes`) so partial-token false matches inflate scores. | Live version vs studio with similar duration | Live/cover SC audio chosen |
| W-14 | P2 | `types.ts:511` `cleanTrackQuery` | `(ft\|feat\|featuring)\s+[^-\|–—]+` eats everything to end/dash — titles legitimately containing "feat" mid-string lose their tail; bracket stripping removes meaningful parenthetical differentiators (e.g. `(Taylor's Version)`, `(Live)`) from search hints, blurring version identity for Spotify/SC link paths. | "Song (Taylor's Version)", "Title ft. X - Remix" | Version-blurred YT search → W-01 |

### D.2 NOT_FOUND class

| ID | Sev | Location | Root cause | Trigger example | Impact |
|---|---|---|---|---|---|
| N-01 | P0 | `pipeline.ts:439` | Persian lyric gate: direct Persian search requires `!lyrics_B`. A fa lyric ≥6 words NEVER reaches `searchPersianMp3(query)` when YT misses. Catalog fallback then uses `title=whole lyric` whose tokens can't match SC/Saavn titles (hard rejects −5000/−1000, and raw tokens are emptied by `isLikelyLyrics`). | Any fa lyric line ≥6 words not surfaced by YT search | `track_not_found` despite the song being on every Persian WP site |
| N-02 | P0 | `youtube.ts:97` | YouTube identification is a hard dependency for TEXT_FREE: `youtube-sr` scrape (9s timeout, catch→null) with limit 6, type=video only. IP rate-limit/block on serverless egress ⇒ null ⇒ only gated Persian/catalog fallbacks remain (see N-01/N-03). No InnerTube/search-API alternative. | Vercel IP throttled by YouTube | Mass not-found for non-Persian tracks |
| N-03 | P1 | `providers.ts:2314,454,893` | Catalog fallback scoring requires title/raw token match in candidate titles. Lyric fragments and fa-script queries structurally cannot match Latin SC/Saavn titles; JioSaavn additionally bails on any Persian-script query (`providers.ts:1051` area). | Finglish lyric; fa title in Latin catalogs | Fallback exists in code but is unreachable for the inputs that need it |
| N-04 | P1 | `types.ts:367` + `pipeline.ts:420` (threshold) | **False-negative lyrics:** ≤5-word lyrics (`hello from the other side`, `من هنوز عاشق چشماتم`, 2-line short lyrics) are treated as titles: no ` song` suffix, Persian direct search uses lyric tokens against post TITLES (`scoreSearchPost` matched==0 → −100). **False-positive lyrics:** ≥6-word titles (full YT titles, «دانلود آهنگ … با کیفیت ۳۲۰», feat. chains) lose raw-query inclusion everywhere (W-04) and Persian direct search. | Short famous lyric; copied YouTube title as query | Both directions degrade to YT-luck or not-found |
| N-05 | P1 | `types.ts:346,203` | `isPersianText` = any Arabic-script char (Arabic lyrics misrouted to Persian sites; mixed fa/en lyric flips `preferPersian` and SKIPS Cobalt-first ordering). Pinglish (Latin-script Persian) lyrics/titles are not Persian unless the ARTIST is in the ~110-entry hardcoded alias map — title/lyric Pinglish alone never triggers Persian path. | Pinglish lyric; Arabic song; fa title + Latin artist not in map | Persian sites never searched, or searched uselessly |
| N-06 | P1 | `types.ts:363` instrumental regex | False positive (`بی‌کلام` etc. inside a vocal title, or `soundtrack` in a song title) sets `instrumental=true` → Persian path skipped in BOTH direct (`pipeline.ts:439`) and `sourceMp3ForTrack` (`pipeline.ts:114`), and Persian queries are never built. False negative (fa «بدون کلام/نسخه پیانو» variants not in regex) wastes Persian search. | Title containing "Soundtrack" | Persian 320 source skipped → mp3_not_found or lower-quality fallback |
| N-07 | P1 | `youtube.ts:39` duration gates | Candidates >15min score −5000 (only live version exists → reject), 8–15min get 0 duration points (long mixes lose to short wrong uploads), duration=0 (unknown) gets 0 (no signal). Long classical/full-album/live recordings systematically lose. | 20-min classical piece; album-version only upload | not-found or wrong short version |
| N-08 | P1 | `types.ts:588` `parseMusicLink` | Only FIRST url; playlists/albums/sets (`list=` without `v=`, `/album/`, `/sets/`) return null → TEXT_FREE path runs `normalizeMusicText(url-string)` as a search query → garbage → not-found. User perceives "bot can't open this link". | `music.youtube.com/playlist?list=…`, Spotify album link | not-found for valid links |
| N-09 | P1 | `persian.ts:159,236,444` | Persian extraction brittleness: cheerio selectors, mp3/m4a-only links (HLS/stream-only posts yield null), top-2 posts only, WP-REST may be disabled, site HTML redesign or Cloudflare ⇒ null per site. Inline-JS mp3 fallback only when zero `<a>` mp3 links found. | Post uses stream player without direct mp3 anchor | Persian source missed despite track existing |
| N-10 | P1 | all providers | Silent provider death ⇒ `mp3_not_found`: SaveTube hardcoded secret/CDNs (`providers.ts:182`), CnvMP3/OceanSaver/prexzy endpoints, Piped instance list, SoundCloud `client_id` scrape (mobile→widget→desktop bundle; failure = whole SC provider null; env id disables 401-refresh), JioSaavn API/mirror churn, Cobalt unconfigured by default. No health signal to user/admin per stage. | Any single-provider outage on a YT-only track | Track identified, YT link shown, no audio |
| N-11 | P2 | `handler.ts:1333` | Text length gate 2..600 chars: full lyrics (>600) rejected outright; 1-char titles rejected. No truncation/first-line extraction. | User pastes full song text | Immediate rejection message (arguably correct UX, but kills the advertised "lyric fragment" use at realistic lengths) |
| N-12 | P2 | `shazam.ts` + `pipeline.ts:542` | Media path: no fallback to filename/ID3 (filenameHint used only for extension — verified), windows limited (unknown duration ⇒ only W1@0s), ffmpeg missing ⇒ raw-file recognise (mp4/ogg likely fail), `mapShazamResult` requires BOTH title+subtitle. Noisy/short/silent-intro clips ⇒ `shazam_no_match`. `message:document` audio never routed. | MP3 file named "Artist - Title.mp3" with unrecognizable audio | not-found despite perfect embedded metadata |
| N-13 | P2 | `providers.ts:1051` | JioSaavn skipped entirely for Persian-script queries and for Persian titles generally — correct for its Indian catalog, but combined with N-03 means fa tracks have exactly ONE catalog fallback (SoundCloud), which itself needs Latin-matching titles. | fa track absent from WP sites | mp3_not_found |
| N-14 | P2 | `youtube.ts:120` + `types.ts:367` | Lyrics suffix logic: if the lyric already contains the word "song/music/lyrics" (common in English lyrics: "this song…"), no suffix is added (fine), but the fa branch of the regex is dead (W-05) so fa lyrics ALWAYS get English ` song` appended — diluting fa YT searches. Retry-without-suffix only fires when results are EMPTY, not when they're wrong. | fa lyric containing «آهنگ» | Diluted YT query → wrong/no results |

### D.3 LATENCY / INFRA / UX class (perceived as not-found)

| ID | Sev | Location | Root cause | Impact |
|---|---|---|---|---|
| I-01 | P0 | whole pipeline | **No end-to-end deadline.** Worst-case TEXT_FREE latency stacks: YT 9s×2 → Persian direct (≤3 queries × waves × [search 6.5s + ≤2 posts×6.5s + WP 5s]) → enrich 4s (awaited even on success paths) → Cobalt 10s → multi-provider parallel ~7.5–15s → handler lazy re-runs of the same providers on delivery failure. Easily exceeds serverless/webhook budgets ⇒ generic error or silence, and no cache save. | Intermittent "bot doesn't answer" on hard queries |
| I-02 | P1 | `handler.ts:93` lock | Lock TTL 45s < worst-case search (I-01): lock expires mid-flight; second query from same user runs concurrently (duplicate provider load, interleaved replies). Redis-down fallback lock is per-process only — ineffective across serverless instances. Lock is per-user, so cache-miss stampedes across users are unguarded. | Duplicate work, out-of-order replies |
| I-03 | P1 | `handler.ts:1048` delivery | Cover message is sent BEFORE audio upload; on total candidate failure it's deleted only when `coverFileId==null` — photo-cover failures leave an orphan cover+caption above the error text. `UserError` (>50MB) aborts the candidate loop instead of trying a smaller fallback source. | Confusing orphan cover; size-fail even when a smaller source existed |
| I-04 | P2 | `cache.ts:173` | `lookupMusicCache(cacheKey+ytId)` uses OR — can return a row matching only youtubeId (or only cacheKey) whose other key differs; entry is then served/saved under mismatched keys. DB track rows have no read-age check (only alias rows do); housekeeping spares `hit_count>1` rows >90d forever. | Stale/wrong-version entries persist indefinitely |
| I-05 | P2 | observability | Failures are `console.warn` + null (providers), `logOperationalError` only for thrown errors in `runWithSearchStatus`. No persisted per-stage outcome (which classifier fired, YT best score, which provider/hit rank, cache-key used) ⇒ wrong-track reports are not diagnosable from data. No user feedback/correction path to invalidate a bad entry. | Bugs above are invisible in production telemetry |
| I-06 | P2 | `middleware.ts` housekeeping + `cache.ts` | Cleanup deletes `music_q:%` >30d and unpopular `music_cache` >90d, but popular WRONG entries (W-06/W-07) accumulate hits and become immortal. | Wrong answers get more permanent over time |

---

## E. FAILURE-MODE MATRIX (input → expected → actual)

```yaml
cases:
  - {in: "شادمهر عقیلی - تقدیر", expected: "fa track via Persian site", actual: "OK (works: YT id + persianQueries from track)"}
  - {in: "وقتی که دلت تنگ شده و بارون میباره تو شب (fa lyric, YT weak)", expected: "find via lyric", actual: "YT-luck or not-found (N-01); fa sites never queried with the lyric"}
  - {in: "من هنوز عاشق چشماتم (short fa lyric)", expected: "lyric search", actual: "treated as title (N-04); fa direct search token-matches post titles -> -100 reject"}
  - {in: "Mohsen Chavoshi - Kooh (Official Audio)", expected: "title search", actual: "classified lyrics (both defs) -> raw excluded from SC/Saavn/persian queries (W-04)"}
  - {in: "hello from the other side", expected: "lyric -> Adele", actual: "5 words -> title mode; YT search bare fragment, token-overlap ~0 for correct video (W-01)"}
  - {in: "Adele Hello (unknown-artist cache exists for Hello)", expected: "Adele's Hello", actual: "possible track:hello collision hit (W-06b)"}
  - {in: "https://music.youtube.com/playlist?list=RDAMVM...", expected: "handle or clear error", actual: "parseMusicLink null -> searches URL text -> not-found (N-08)"}
  - {in: "valid YT link, oEmbed blocked", expected: "correct metadata", actual: "metadata from search-by-videoId result, possibly another video (W-09)"}
  - {in: "audio file 'Artist - Title.mp3', noisy audio", expected: "use ID3/filename", actual: "Shazam only -> shazam_no_match (N-12)"}
  - {in: "20-min classical piece (title query)", expected: "find it", actual: "YT candidate -5000; SC >20min reject -> not-found/short wrong version (N-07)"}
  - {in: "full lyrics paste >600 chars", expected: "search first lines", actual: "rejected at handler gate (N-11)"}
  - {in: "same lyric fragment, second user, after first misidentified", expected: "fresh search", actual: "alias cache-hit returns wrong track (W-07)"}
```

---

## F. TEST COVERAGE GAPS (`scripts/test-music-engine.mjs`)

```yaml
covered_well: [normalize fa, isPersianText, 2x isLikelyLyrics (lines 242-243), parseArtistAndTitle happy paths,
               persian cheerio 320>128>demo, youtube scoring happy path, cobalt, shazam windows, cache redis/db roundtrip,
               link parsing happy paths, jiosaavn/scoring tolerances, enrich happy paths, ID3/thumbnail]
missing_for_bugs_above:
  - dual-definition divergence (A vs B) and dead-\n behavior          # W-04 W-05
  - fa \b regex in youtube.ts:121                                       # W-05
  - low-confidence YT acceptance (best score << 0 still delivered)      # W-01
  - cacheKey collisions (unknown-artist title-only; same artist+title diff videos)  # W-06
  - alias poisoning across queries                                      # W-07
  - enrichment overwrite on same-title diff-artist                      # W-08
  - YT-link oEmbed-fail metadata path                                   # W-09
  - shazam->YT version drift; filename/ID3 fallback absence             # W-10 N-12
  - persian lyric gate (pipeline.ts:439) with YT=null                    # N-01
  - unsupported link fallthrough (playlist/album/sets)                  # N-08
  - >600 char lyric rejection                                           # N-11
  - cross-site first-hit-wins (persian.ts:510)                          # W-12
```

---

## G. PRIORITIZED FIX DIRECTION (summary; details in MUSIC-SEARCH-REPORT.md §6)

```yaml
P0:
  - single classifier before normalize (keep \n/ZWNJ), delete one lyrics definition [W-04 W-05 N-04]
  - YT confidence threshold + reject/clarify below it; version-aware scoring (views, fa variant terms) [W-01]
  - real lyric path: query Persian sites WITH lyric tokens (or lyrics API) instead of gating them out [N-01 W-02]
  - end-to-end deadline + per-stage budget [I-01]
P1:
  - cacheKey: include youtubeId always (or version discriminator); never title-only keys [W-06]
  - alias: skip/shorten for lyric-classified queries; add confidence to cache entries [W-07]
  - enrichment: don't replace artist/title unless artistRatio also high; keep audio-track identity separate from display metadata [W-08]
  - link fallbacks: playlist/album -> first track or explicit message; YT-link metadata only from oembed/page, never search-by-id [W-09 N-08]
  - media: filename/ID3 fallback when Shazam misses [N-12]
P2:
  - cross-site best-score selection for Persian; artist-required scoring for Saavn/SC [W-03 W-12 W-13]
  - parseArtistAndTitle: handle reversed/long titles, or stop parsing user text altogether and rely on provider metadata [W-11]
  - per-stage structured logging (classifier flags, yt best score, provider, rank, cacheKey) + user "wrong song" invalidation [I-05]
```

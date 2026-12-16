# Spotify music video diagnostics

Every event for one request shares a `correlationId` and hashed track ID. Filter on that ID and inspect metadata, cache, search, provider, download, validation, Telegram and summary events in order. A missing event is **not** evidence that its stage succeeded; a terminated serverless invocation may not emit a summary. These logs are diagnostic, not a delivery fix.

## Cache and comparison with older releases

The cache event reports `operation`, layer statuses, `cachePolicyVersion`, `missReason`, and source on a hit. `unverified_entry` means a legacy entry was rejected because it lacked v2 verification; it does not prove it was the source of a previous successful request. `expired`, `not_found`, `duration_mismatch`, and read failures have distinct meanings. A successful `cache_hit` uploads an existing Telegram file, not a fresh YouTube download. A fresh `delivered` result should have successful download, validation and Telegram events; the save event separately reports whether cache writing succeeded.

## BOT_CHECK and relay metadata

The `spotify_music_video_provider` event preserves the primary failure and records optional relay attempts. `get_info.elapsedMs` measures the primary direct lookup as a whole, not each client. Its individual client errors come from ytdl-core and must not be interpreted as measured per-client timings.

When a relay is attempted, `relayDiscovery` records the source and instance count: `registry` (registry lookup or shared in-flight lookup), `registry_cache`, `stale_cache`, `default`, `configured`, or `test_override`. For a failed registry lookup, a cached fallback also records the latest safe failure category and, for HTTP failure, status. The discovery cache is shared within a process; those fallback details may describe an earlier request, not this request's network traffic.

An attempt with `relayPhase: metadata` concerns `/api/v1/videos` metadata, **not media download**. `relayRound`, `budgetMsAtStart`, `elapsedMs`, `responsePhase` and `httpStatus` distinguish rounds, available shared budget and whether headers arrived. A bounded retry round (after transient failures only, still inside the shared deadline) asks instances not yet tried first and repeats a failed instance only when no untried instance remains; the same `relayRound` labels show which round produced each attempt. `contentType` is limited to a short allowlist. `relayServer` is a coarse classification of the `Server` header; `relayChallenge: cloudflare_managed` means the response explicitly had `cf-mitigated: challenge`. `not_indicated` only means that marker was absent: it does not rule out a challenge, proxy or upstream YouTube refusal. A `cloudflare` server header alone does not prove where a 403 originated. No raw body or raw header is recorded; some 403s therefore remain impossible to attribute precisely from these observations alone.

`anonymous_retry_skipped` indicates why a direct retry was not started; it is optional and never replaces the primary failure. A `retry_budget_exhausted` result indicates the shared resolution deadline had too little time left, not that retry would otherwise have succeeded. Subsequent download/validation/upload stages are logged separately.

Logs do not contain raw response bodies, media URLs, cookies, tokens, signed query parameters or Telegram file IDs. Avoid adding raw upstream values when diagnosing incidents. No network requests are made solely for these diagnostics, and the existing trust, deadline and media validation gates remain authoritative.

## Media probe availability

`mp4_validation` may fail with `failureReason: "probe_unavailable"` when the bundled FFprobe binary cannot be executed. `probeFailureDetail` is a static, non-sensitive code:

- `binary_not_found`, `package_load_failed`, `platform_manifest_missing`, `platform_binary_missing`: the packaged binary was not resolvable.
- `binary_not_executable`: non-POSIX platform where the file has no execute attribute.
- `copy_permission_denied`: materializing a private executable copy in the temp dir was refused with `EACCES`/`EPERM`/`EROFS`.
- `copy_no_space`: the temp filesystem had no space (`ENOSPC`).
- `materialized_not_executable`: the copy and `chmod 0700` succeeded, but the runtime still refused to execute it (for example a `noexec` temp filesystem).
- `copy_failed`: any other error while creating the private copy (for example `EIO`).
- `spawn_not_found`, `spawn_permission_denied`, `binary_runtime_failed`: the binary was resolved but spawning it failed.

`probe_unavailable`, `media_probe_timeout` and `probeFailure: "io"` are terminal for a request: the video is not re-downloaded, not uploaded and not cached.

### FFmpeg demux fallback (`probeSource: "ffmpeg-demux"`)

Completeness verification never degrades to trusting container headers. When FFprobe cannot be executed in the runtime at all (`probe_unavailable`), but FFmpeg can, the probe demuxes the whole file with the same binary that muxes adaptive streams:

```
ffmpeg -hide_banner -nostdin -i candidate.mp4 -map 0:v:0? -map 0:a:0? -c copy -f null -progress pipe:1 -nostats -
```

`packetStreamVerified` is then true only when **all** of these hold:

- the process exits `0` (FFmpeg exits `0` even for a truncated `mdat`, so this alone is not evidence),
- stderr has no media error (`partial file`, `Invalid data found when processing input`, `moov atom not found`, decoder errors, …),
- `-progress` reports `out_time_us` that reaches the container duration (2 % slack, clamped to 1–5 s).

`probeSource: "ffmpeg-demux"` is logged in `spotify_music_video_mp4_validation`, so an environment where FFprobe stopped working stays visible instead of silently changing the verification method. The build step `scripts/ensure-ffprobe-executable.mjs` still restores the execute bit on `@ffprobe-installer`'s binary before `next build` traces it; when that does not survive into the function, the fallback keeps the media gate working and file-based verification is unchanged.

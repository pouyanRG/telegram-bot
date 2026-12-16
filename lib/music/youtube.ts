import { YouTube, type Video } from "youtube-sr";
import { pickBestSpotifyTrack } from "./providers";
import {
  isAudioOnlyMusicVideoUpload,
  musicVideoDurationRejection,
  validateMusicVideoCandidate,
} from "./musicVideoRules";
import {
  classifyFetchError,
  notifyDiagnostic,
  type YoutubeCandidateTrace,
  type YoutubeSearchObserver,
  type YoutubeSearchTrace,
} from "./spotifyMusicVideoDiagnostics";
import {
  buildTrackCacheKey,
  classifyUserInput,
  cleanMediaTitle,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  isDurationWithinTolerance,
  normalizeMusicText,
  parseArtistAndTitle,
  type IdentifiedTrack,
} from "./types";

const YT_SEARCH_TIMEOUT_MS = 9_000;
/** حداقل امتیاز برای پذیرش کاندیدای یوتیوب به‌عنوان ترک قطعی (W-01) */
const YT_MIN_ACCEPT_SCORE = 20;
/**
 * تشخیص کلمات کلیدیِ «آهنگ» در کوئری با الگوی یونیکد-ایمن (بدون تکیه بر \b که برای فارسی کار نمی‌کند).
 */
const SONG_WORD_RE =
  /(?:^|[\s,.\-–—])(?:song|music|lyrics|آهنگ|موزیک|ترانه|اهنگ)(?:$|[\s,.\-–—])/i;
const MAX_SONG_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const MIN_SONG_DURATION_MS = 20 * 1000; // 20 seconds

export type YoutubeVideoLike = Pick<
  Video,
  "id" | "title" | "url" | "duration" | "live" | "shorts" | "views"
> & {
  channel?: { name?: string | null; verified?: boolean } | null;
  thumbnail?: { url?: string | null } | null;
  music?: { title?: string; artist?: string; cover?: string; album?: string }[];
};

type YoutubeSearchFn = (
  query: string,
  options?: { limit?: number; type?: "video"; safeSearch?: boolean; requestOptions?: RequestInit }
) => Promise<YoutubeVideoLike[]>;

let _searchOverride: YoutubeSearchFn | null = null;

/** فقط برای تست‌های خودکار */
export function setYoutubeSearchForTests(fn: YoutubeSearchFn | null) {
  _searchOverride = fn;
}

function scoreCandidate(
  video: YoutubeVideoLike,
  queryNorm: string,
  expected?: {
    titleTokens: string[];
    artistTokens: string[];
    expectedDurationSec?: number;
    preferMusicVideo?: boolean;
  }
): {
  score: number;
  matchedTokens: number;
  titleMatchedTokens: number;
  expectedTitleMatched: number;
  rejectionReason: string | null;
} {
  const none = { score: 0, matchedTokens: 0, titleMatchedTokens: 0, expectedTitleMatched: 0, rejectionReason: null as string | null };
  if (!video.id || !video.title) return { ...none, score: -10_000, rejectionReason: "missing_id_or_title" };
  if (video.live) return { ...none, score: -10_000, rejectionReason: "live_upload" };

  const durationMs = typeof video.duration === "number" ? video.duration : 0;
  if (durationMs > MAX_SONG_DURATION_MS) return { ...none, score: -5_000, rejectionReason: "duration_too_long" };

  let score = 0;
  const titleLower = normalizeMusicText(video.title).toLowerCase();
  const channelLower = normalizeMusicText(video.channel?.name ?? "").toLowerCase();
  const queryLower = queryNorm.toLowerCase();

  // Duration is neutral unless compared with an independent expected duration.
  // A normal-length video must not pass the acceptance threshold by duration alone.
  const candidateDurationSec = durationMs / 1000;
  if (expected?.preferMusicVideo) {
    const rejection = musicVideoDurationRejection(candidateDurationSec, expected.expectedDurationSec);
    if (rejection) return { ...none, score: -5_000, rejectionReason: rejection };
    if (expected.expectedDurationSec && expected.expectedDurationSec > 0) {
      const signedDiff = candidateDurationSec - expected.expectedDurationSec;
      const diff = Math.abs(signedDiff);
      // Prefer an exact/complete cut. A bounded longer cinematic cut outranks
      // a slightly shortened upload instead of being punished for its intro.
      if (diff <= 5) score += 45;
      else if (signedDiff >= -2 && signedDiff <= 30) score += 30;
      else if (signedDiff > 30) score += 20;
      else score += 10;
    }
  } else if (expected?.expectedDurationSec && expected.expectedDurationSec > 0) {
    if (durationMs <= 0) return { ...none, score: -5_000, rejectionReason: "missing_duration" };
    const diff = Math.abs(candidateDurationSec - expected.expectedDurationSec);
    if (!isDurationWithinTolerance(candidateDurationSec, expected.expectedDurationSec, 45, 0.25)) {
      return { ...none, score: -5_000, rejectionReason: "duration_mismatch" };
    }
    if (diff <= 5) score += 45;
    else if (diff <= 15) score += 25;
    else if (diff > 30) score -= 25;
  } else if (durationMs > 0 && durationMs < MIN_SONG_DURATION_MS) {
    score -= 40;
  }

  if (video.shorts) score -= 50;
  if (Array.isArray(video.music) && video.music.length > 0) score += 35;
  if (video.channel?.verified) score += 15;

  const isOfficialMusicVideo = /official music video|official video|music video/.test(titleLower);
  const isAudioOnly = isAudioOnlyMusicVideoUpload({
    title: video.title,
    channelName: video.channel?.name,
  });
  if (expected?.preferMusicVideo) {
    if (isOfficialMusicVideo) score += 70;
    if (isAudioOnly) score -= 60;
  } else if (isAudioOnly) score += 30;
  else if (isOfficialMusicVideo) score += 20;
  else if (titleLower.includes("lyric") || titleLower.includes("audio")) score += 10;

  // Penalize unwanted variants unless the user specifically asked for them (EN + FA equivalents)
  const penalizeIfNotRequested = [
    "reaction",
    "tutorial",
    "piano tutorial",
    "karaoke",
    "1 hour",
    "loop",
    "slowed",
    "nightcore",
    "cover",
    "remix",
    "کاور",
    "ریمیکس",
    "اجرای زنده",
    "پیانو",
  ];
  for (const term of penalizeIfNotRequested) {
    if (titleLower.includes(term) && !queryLower.includes(term)) {
      score -= 25;
    }
  }

  // Token overlap bonus — تفکیک تطابق عنوان از کانال تا ویدیوی هم‌خواننده با عنوان اشتباه
  // صرفاً با توکن‌های کانال برنده نشود (گزارش کاربر: «Lovely» بیلی ایلیش ← آهنگ دیگر او)
  const queryTokens = queryLower.split(/\s+/).filter((t) => t.length >= 2);
  let matched = 0;
  let titleMatched = 0;
  for (const tok of queryTokens) {
    const inTitle = titleLower.includes(tok);
    if (inTitle) titleMatched++;
    if (inTitle || channelLower.includes(tok)) matched++;
  }

  let expectedTitleMatched = 0;
  if (expected && expected.titleTokens.length > 0) {
    expectedTitleMatched = expected.titleTokens.filter((t) => titleLower.includes(t)).length;
    const expArtistMatched = expected.artistTokens.filter(
      (t) => titleLower.includes(t) || channelLower.includes(t)
    ).length;
    score += Math.round((expectedTitleMatched / expected.titleTokens.length) * 80);
    if (expected.artistTokens.length > 0) {
      score += Math.round((expArtistMatched / expected.artistTokens.length) * 20);
    }
  } else if (queryTokens.length > 0) {
    // وزن تطابق کوئری با عنوان/کانال بالا است تا ویدیوی صرفاً رسمیِ نامرتبط برنده نشود (W-01)
    score += Math.round((matched / queryTokens.length) * 65);
  }

  return { score, matchedTokens: matched, titleMatchedTokens: titleMatched, expectedTitleMatched, rejectionReason: null };
}

function combineSignals(
  external?: AbortSignal,
  timeoutMs: number = YT_SEARCH_TIMEOUT_MS
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  return typeof anyFn === "function" ? anyFn([timeoutSignal, external]) : timeoutSignal;
}

export async function searchYoutubeTrack(
  rawQuery: string,
  options?: {
    signal?: AbortSignal;
    /** عنوان قطعی ترک (وقتی از اسپاتیفای/شازم/لینک معلوم است) — تطابق عنوان الزامی می‌شود */
    expectedTitle?: string;
    expectedArtist?: string;
    /** Duration from a separate catalog/Shazam/full-audio source, in seconds. */
    expectedDurationSec?: number;
    /** Prefer an actual music video over audio/lyrics uploads. */
    preferMusicVideo?: boolean;
    /** Active only for Spotify Music Video requests; never changes selection. */
    musicVideoObserver?: YoutubeSearchObserver;
  }
): Promise<IdentifiedTrack | null> {
  const observer = options?.musicVideoObserver;
  const trace: YoutubeSearchTrace = { resultCount: 0, searchAttempts: 0, candidates: [] };
  const finish = (result: IdentifiedTrack | null, failureReason: string | null = null) => {
    trace.failureReason = failureReason;
    notifyDiagnostic(observer, trace);
    return result;
  };
  const cleaned = normalizeMusicText(rawQuery);
  if (!cleaned) return finish(null, "empty_query");

  const ytApi =
    typeof YouTube?.search === "function"
      ? YouTube
      : (YouTube as unknown as { YouTube?: typeof YouTube })?.YouTube;

  const searchFn: YoutubeSearchFn =
    _searchOverride ??
    ((q, opts) => {
      if (!ytApi || typeof ytApi.search !== "function") {
        throw new Error("youtube-sr YouTube.search unavailable");
      }
      return ytApi.search(q, {
        type: "video",
        limit: opts?.limit ?? 6,
        safeSearch: opts?.safeSearch ?? false,
        requestOptions: opts?.requestOptions,
      }) as Promise<YoutubeVideoLike[]>;
    });

  // طبقه‌بندی روی متن خام (حفظ ZWNJ/خط جدید) — فقط برای ورودی شعری پسوند song اضافه می‌شود
  const classification = classifyUserInput(rawQuery);
  const queryForSearch =
    classification.kind === "lyrics" && !SONG_WORD_RE.test(cleaned)
      ? `${cleaned} song`
      : cleaned;

  let videos: YoutubeVideoLike[] = [];
  const searchLimit = options?.preferMusicVideo ? 10 : 6;
  try {
    trace.searchAttempts += 1;
    videos = await searchFn(queryForSearch, {
      type: "video",
      limit: searchLimit,
      safeSearch: false,
      requestOptions: { signal: combineSignals(options?.signal) },
    });
  } catch (err) {
    trace.searchError = err;
    if (!observer) console.warn("youtube-sr search error:", err instanceof Error ? err.message : "unknown");
    return finish(null, classifyFetchError(err, options?.signal).failureReason);
  }

  // Fallback to exact query if adding "song" yielded nothing
  if ((!videos || videos.length === 0) && queryForSearch !== cleaned) {
    try {
      trace.searchAttempts += 1;
      videos = await searchFn(cleaned, {
        type: "video",
        limit: searchLimit,
        safeSearch: false,
        requestOptions: { signal: combineSignals(options?.signal) },
      });
    } catch (err) {
      trace.searchError = err;
      videos = [];
    }
  }

  trace.resultCount = videos?.length ?? 0;
  if (!videos || videos.length === 0) {
    return finish(null, trace.searchError ? classifyFetchError(trace.searchError, options?.signal).failureReason : "no_results");
  }

  const expected =
    options?.expectedTitle && normalizeMusicText(options.expectedTitle).trim()
      ? {
          titleTokens: normalizeMusicText(options.expectedTitle)
            .toLowerCase()
            .split(/\s+/)
            .filter((t) => t.length >= 2),
          artistTokens: normalizeMusicText(options.expectedArtist || "")
            .toLowerCase()
            .split(/\s+/)
            .filter((t) => t.length >= 2),
          expectedDurationSec: options.expectedDurationSec,
          preferMusicVideo: options.preferMusicVideo,
        }
      : options?.expectedDurationSec && options.expectedDurationSec > 0
        ? { titleTokens: [], artistTokens: [], expectedDurationSec: options.expectedDurationSec, preferMusicVideo: options.preferMusicVideo }
        : undefined;
  const expectedTitleRequired =
    expected && expected.titleTokens.length > 0
      ? expected.titleTokens.length <= 2
        ? 1
        : Math.ceil(expected.titleTokens.length / 2)
      : 0;

  let bestVideo: YoutubeVideoLike | null = null;
  let bestScore = -9_999;
  let bestMatchedTokens = 0;
  let bestExpectedTitleMatched = 0;
  const evaluations: Array<{
    video: YoutubeVideoLike;
    score?: number;
    matchedTokens: number;
    expectedTitleMatched: number;
    rejectionReason: string | null;
  }> = [];

  for (const video of videos) {
    if (options?.preferMusicVideo && options.expectedTitle) {
      const rejectionReason = validateMusicVideoCandidate({
        id: video.id,
        title: video.title,
        channelName: video.channel?.name,
        channelVerified: video.channel?.verified,
        durationSec: typeof video.duration === "number" ? video.duration / 1000 : null,
        live: video.live,
        shorts: video.shorts,
        music: video.music,
      }, {
        title: options.expectedTitle,
        artist: options.expectedArtist ?? "",
        durationSec: options.expectedDurationSec,
      });
      if (rejectionReason) {
        evaluations.push({ video, matchedTokens: 0, expectedTitleMatched: 0, rejectionReason });
        continue;
      }
    } else if (options?.preferMusicVideo && isAudioOnlyMusicVideoUpload({
      title: video.title,
      channelName: video.channel?.name,
    })) {
      evaluations.push({ video, matchedTokens: 0, expectedTitleMatched: 0, rejectionReason: "audio_only_upload" });
      continue;
    }
    if (options?.preferMusicVideo && video.shorts) {
      evaluations.push({ video, matchedTokens: 0, expectedTitleMatched: 0, rejectionReason: "shorts_upload" });
      continue;
    }
    if (options?.expectedTitle && options.expectedArtist && options.expectedArtist !== "Unknown Artist") {
      const meta = video.music?.[0];
      const parsed = parseArtistAndTitle(video.title || "", video.channel?.name);
      const candidate = { spotifyId: "youtube", spotifyUrl: "", title: meta?.title || parsed.title, artist: meta?.artist || parsed.artist };
      if (!pickBestSpotifyTrack([candidate], { title: options.expectedTitle, artist: options.expectedArtist })) {
        const missingIdentity = !candidate.title || !candidate.artist || candidate.artist === "Unknown Artist";
        evaluations.push({ video, matchedTokens: 0, expectedTitleMatched: 0, rejectionReason: missingIdentity ? "missing_candidate_identity" : "identity_mismatch" });
        continue;
      }
    }
    const scored = scoreCandidate(video, cleaned, expected);
    const { score, matchedTokens, expectedTitleMatched } = scored;
    // با عنوان قطعی معلوم، کاندیدای بدون تطابق عنوان اصلاً وارد رقابت نمی‌شود
    // (حتی اگر با امتیازهای ظاهری مثل رسمی/تاپیک برنده شود)
    const titleRejected = expectedTitleRequired > 0 && expectedTitleMatched < expectedTitleRequired;
    evaluations.push({
      video,
      score,
      matchedTokens,
      expectedTitleMatched,
      rejectionReason: scored.rejectionReason ?? (titleRejected ? "expected_title_mismatch" : null),
    });
    if (titleRejected) continue;
    if (score > bestScore) {
      bestScore = score;
      bestMatchedTokens = matchedTokens;
      bestExpectedTitleMatched = expectedTitleMatched;
      bestVideo = video;
    }
  }

  const acceptanceFailure = (score: number, matchedTokens: number, titleMatches: number): string | null => {
    if (score < YT_MIN_ACCEPT_SCORE) return "low_match_score";
    if (matchedTokens === 0) return "no_query_token_overlap";
    if (titleMatches < expectedTitleRequired) return "expected_title_mismatch";
    return null;
  };

  // آستانهٔ اطمینان: کاندیدای کم‌امتیاز به‌عنوان ترک قطعی پذیرفته نمی‌شود تا
  // مسیرهای دیگر (LRCLIB/فارسی/کاتالوگ) فرصت بررسی داشته باشند (W-01).
  // طول عادی دیگر امتیاز مثبتِ مستقل ندارد؛ تطابق نام لازم است تا کاندیدا پذیرفته شود.
  if (
    !bestVideo ||
    !bestVideo.id ||
    bestScore < YT_MIN_ACCEPT_SCORE ||
    bestMatchedTokens === 0 ||
    bestExpectedTitleMatched < expectedTitleRequired
  ) {
    const bestFailure = !bestVideo
      ? "all_candidates_rejected"
      : !bestVideo.id
        ? "missing_youtube_id"
        : acceptanceFailure(bestScore, bestMatchedTokens, bestExpectedTitleMatched) ?? "all_candidates_rejected";
    trace.candidates = evaluations.map((evaluation, index): YoutubeCandidateTrace => {
      const individualFailure = evaluation.rejectionReason ??
        (evaluation.score === undefined
          ? "all_candidates_rejected"
          : acceptanceFailure(evaluation.score, evaluation.matchedTokens, evaluation.expectedTitleMatched));
      if (evaluation.video === bestVideo) {
        return { index, youtubeId: evaluation.video.id, disposition: "rejected", rejectionReason: bestFailure, score: evaluation.score };
      }
      return individualFailure
        ? { index, youtubeId: evaluation.video.id, disposition: "rejected", rejectionReason: individualFailure, score: evaluation.score }
        : { index, youtubeId: evaluation.video.id, disposition: "not_selected", rejectionReason: "lower_match_score", score: evaluation.score };
    });
    return finish(null, bestFailure);
  }

  trace.candidates = evaluations.map((evaluation, index): YoutubeCandidateTrace => {
    if (evaluation.video === bestVideo) {
      return { index, youtubeId: evaluation.video.id, disposition: "selected", rejectionReason: null, score: evaluation.score };
    }
    const rejected = evaluation.rejectionReason ??
      (evaluation.score === undefined
        ? "all_candidates_rejected"
        : acceptanceFailure(evaluation.score, evaluation.matchedTokens, evaluation.expectedTitleMatched));
    return rejected
      ? { index, youtubeId: evaluation.video.id, disposition: "rejected", rejectionReason: rejected, score: evaluation.score }
      : { index, youtubeId: evaluation.video.id, disposition: "not_selected", rejectionReason: "lower_match_score", score: evaluation.score };
  });

  const musicMeta = Array.isArray(bestVideo.music) && bestVideo.music[0] ? bestVideo.music[0] : null;
  const parsed = parseArtistAndTitle(bestVideo.title ?? cleaned, bestVideo.channel?.name);
  const title = cleanMediaTitle(musicMeta?.title || parsed.title) || parsed.title;
  const artist = cleanMediaTitle(musicMeta?.artist || parsed.artist) || parsed.artist;

  const youtubeId = bestVideo.id;
  const youtubeUrl =
    isSafeHttpUrl(bestVideo.url) ? bestVideo.url : `https://www.youtube.com/watch?v=${youtubeId}`;

  const durationSec =
    typeof bestVideo.duration === "number" && bestVideo.duration > 0
      ? Math.round(bestVideo.duration / 1000)
      : undefined;

  const rawCover = musicMeta?.cover || bestVideo.thumbnail?.url || null;
  const coverUrl = isSafeHttpUrl(rawCover) ? rawCover : undefined;
  const isPersian =
    isPersianText(cleaned) ||
    isPersianText(title) ||
    isPersianText(artist) ||
    isLikelyPersianTrack(artist, title, cleaned);

  return finish({
    title,
    artist,
    cacheKey: buildTrackCacheKey(artist, title, youtubeId),
    isPersian,
    youtubeId,
    youtubeUrl,
    youtubeTitle: bestVideo.title?.trim() || undefined,
    youtubeChannel: bestVideo.channel?.name?.trim() || undefined,
    durationSec,
    coverUrl,
    identifiedBy: "youtube",
    confidence: "medium",
  });
}

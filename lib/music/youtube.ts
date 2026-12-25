import { YouTube, type Video } from "youtube-sr";
import { pickBestSpotifyTrack } from "./providers";
import {
  assessMusicVideoCandidate,
  isAudioOnlyMusicVideoUpload,
  musicVideoDurationRejection,
  musicVideoTitleWithoutFeatures,
  validateMusicVideoCandidate,
} from "./musicVideoRules";
import {
  classifyFetchError,
  hashDiagnosticId,
  notifyDiagnostic,
  type YoutubeCandidateTrace,
  type YoutubeSearchObserver,
  type YoutubeSearchTrace,
} from "./spotifyMusicVideoDiagnostics";
import { emitMusicEvent, emitMusicFailure } from "./musicDiagnostics";
import {
  buildTrackCacheKey,
  classifyUserInput,
  cleanMediaTitle,
  isGenericMusicArtist,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  isDurationWithinTolerance,
  isStrictMatchEnabled,
  normalizeMusicText,
  normalizeTrackIdentity,
  parseArtistAndTitle,
  type IdentifiedTrack,
} from "./types";

const YT_SEARCH_TIMEOUT_MS = 9_000;
/** تلاش دوباره فقط وقتی جستجو خطا داده؛ کمتر از اولی، تا هنوز برای ساندکلاد و ارسال فایل وقت بماند */
const YT_SEARCH_RETRY_MS = 5_000;
/** حداقل امتیاز برای پذیرش کاندیدای یوتیوب به‌عنوان ترک قطعی (W-01) */
const YT_MIN_ACCEPT_SCORE = 20;
/**
 * تشخیص کلمات کلیدیِ «آهنگ» در کوئری با الگوی یونیکد-ایمن (بدون تکیه بر \b که برای فارسی کار نمی‌کند).
 */
const SONG_WORD_RE =
  /(?:^|[\s,.\-–—])(?:song|music|lyrics|آهنگ|موزیک|ترانه|اهنگ)(?:$|[\s,.\-–—])/i;
const MAX_SONG_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const MIN_SONG_DURATION_MS = 20 * 1000; // 20 seconds

function shazamArtistSearchText(artist: string): string {
  return normalizeTrackIdentity(artist)
    .replace(/\b(?:music|official|topic|vevo)\b/gu, " ")
    .replace(/\s+/g, " ").trim();
}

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

export function scoreCandidate(
  video: YoutubeVideoLike,
  queryNorm: string,
  expected?: {
    titleTokens: string[];
    artistTokens: string[];
    expectedDurationSec?: number;
    durationToleranceSec?: number;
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
  // گام ۴: آیا تطبیق سخت‌گیرانه فعال است (MUSIC_MATCH_STRICT)؟
  const strictMatch = isStrictMatchEnabled();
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
    if (!isDurationWithinTolerance(candidateDurationSec, expected.expectedDurationSec, expected.durationToleranceSec ?? 45, expected.durationToleranceSec ? undefined : 0.25)) {
      return { ...none, score: -5_000, rejectionReason: "duration_mismatch" };
    }
    if (diff <= 5) score += 45;
    else if (diff <= 15) score += 25;
    // گام ۴ (strict): انحراف بیش از ۳۰ثانیه → −۶۰ (قبلاً −۲۵)؛ ۱۵<t≤۳۰ → −۳۰ (قبلاً صفر).
    else if (diff > 30) score -= strictMatch ? 60 : 25;
    else if (strictMatch) score -= 30;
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
      if (strictMatch) {
        // گام ۴ (strict): گیت سخت variant — نسخهٔ خواسته‌نشده (ریمیکس/کاور/زنده…)
        // اصلاً وارد رقابت نمی‌شود؛ کاربر باید خودش variant را در پرسش بیاورد.
        return { ...none, score: -5_000, rejectionReason: "variant_not_requested" };
      }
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

type MusicVideoSearchOptions = {
  signal?: AbortSignal;
  expectedTitle: string;
  expectedArtist: string;
  expectedDurationSec?: number;
  featuredArtists?: string[];
  musicVideoObserver?: YoutubeSearchObserver;
};

type MusicVideoQuery = { source: string; query: string };

async function searchSpotifyMusicVideoCandidates(
  rawQuery: string,
  searchFn: YoutubeSearchFn,
  options: MusicVideoSearchOptions,
  trace: YoutubeSearchTrace
): Promise<{ track: IdentifiedTrack | null; failureReason: string | null }> {
  const expectedTitle = musicVideoTitleWithoutFeatures(options.expectedTitle);
  const expectedArtist = options.expectedArtist.trim();
  const features = [...new Set((options.featuredArtists ?? []).map((value) => value.trim()).filter(Boolean))];
  const queries: MusicVideoQuery[] = [
    { source: "spotify_primary", query: rawQuery },
    { source: "spotify_exact_title", query: `${expectedArtist} "${expectedTitle}" official music video` },
    {
      source: features.length ? "spotify_featured_artist" : "spotify_official_video",
      query: features.length
        ? `${expectedArtist} ${expectedTitle} ${features.join(" ")} official music video`
        : `${expectedArtist} ${expectedTitle} official video`,
    },
  ];
  const uniqueQueries = [...new Map(queries
    .map((item) => ({ ...item, key: item.query.trim().toLowerCase().replace(/\s+/g, " ") }))
    .filter((item) => item.key)
    .map((item) => [item.key, { source: item.source, query: item.query }])).values()].slice(0, 3);

  const totalBudgetMs = 18_000;
  const deadlineAt = Date.now() + totalBudgetMs;
  const candidates = new Map<string, { video: YoutubeVideoLike; source: string }>();
  const searches: NonNullable<YoutubeSearchTrace["searches"]> = [];
  let rawResultCount = 0;
  let duplicateResultCount = 0;
  let successfulSearchCount = 0;
  let lastSearchError: unknown;

  for (const query of uniqueQueries) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0 || options.signal?.aborted) break;
    const timeoutMs = Math.min(YT_SEARCH_TIMEOUT_MS, remainingMs);
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const signal = combineSignals(options.signal, timeoutMs);
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("YouTube search timeout"), { name: "TimeoutError" })), timeoutMs);
      });
      const response = await Promise.race([
        searchFn(query.query, {
          type: "video",
          limit: 10,
          safeSearch: true,
          requestOptions: { signal },
        }),
        timeout,
      ]);
      clearTimeout(timer);
      timer = undefined;
      const videos = Array.isArray(response) ? response : [];
      successfulSearchCount++;
      rawResultCount += videos.length;
      for (const video of videos) {
        const key = video.id?.trim() || `missing-id:${query.source}:${candidates.size}`;
        const previous = candidates.get(key);
        if (previous) {
          duplicateResultCount++;
          candidates.set(key, {
            source: previous.source,
            video: {
              ...previous.video,
              ...video,
              title: video.title?.trim() ? video.title : previous.video.title,
              url: video.url || previous.video.url,
              duration: typeof video.duration === "number" && video.duration > 0 ? video.duration : previous.video.duration,
              channel: video.channel?.verified || !previous.video.channel?.name
                ? video.channel ?? previous.video.channel
                : previous.video.channel,
              music: Array.isArray(video.music) && video.music.length ? video.music : previous.video.music,
              thumbnail: video.thumbnail?.url ? video.thumbnail : previous.video.thumbnail,
            },
          });
          continue;
        }
        candidates.set(key, { video, source: query.source });
      }
      searches.push({
        source: query.source,
        queryHash: hashDiagnosticId(query.query)!,
        resultCount: videos.length,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        failureReason: null,
      });
    } catch (error) {
      if (timer) clearTimeout(timer);
      lastSearchError = error;
      const searchSafe = classifyFetchError(error, options.signal);
      searches.push({
        source: query.source,
        queryHash: hashDiagnosticId(query.query)!,
        resultCount: 0,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        failureReason: searchSafe.failureReason,
      });
      emitMusicEvent({
        event: "music_resolve",
        stage: "youtube_search",
        status: "failure",
        failureReason: searchSafe.failureReason,
        startedAt,
        details: {
          operation: "searchSpotifyMusicVideoCandidates",
          querySource: query.source,
          priorSuccessfulSearches: successfulSearchCount,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          ...searchSafe,
        },
      });
    }

    // Validate every unique candidate gathered so far. A successful search
    // stops the fallback chain immediately; invalid batches proceed to the next query.
    const evaluations = [...candidates.entries()].map(([key, item], index) => {
      const video = item.video;
      const assessment = assessMusicVideoCandidate({
        id: video.id,
        title: video.title,
        channelName: video.channel?.name,
        channelVerified: video.channel?.verified,
        durationSec: typeof video.duration === "number" ? video.duration / 1000 : null,
        live: video.live,
        shorts: video.shorts,
        music: video.music,
      }, {
        title: expectedTitle,
        artist: expectedArtist,
        featuredArtists: features,
        durationSec: options.expectedDurationSec,
      });
      const scored = scoreCandidate(video, `${expectedArtist} ${expectedTitle} official music video`, {
        titleTokens: expectedTitle.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/).filter((token) => token.length >= 2),
        artistTokens: expectedArtist.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/).filter((token) => token.length >= 2),
        expectedDurationSec: options.expectedDurationSec,
        preferMusicVideo: true,
      });
      const score = scored.score + (assessment.channelMatch ? 10 : 0) +
        (assessment.channelMatch && assessment.channelVerified ? 5 : 0) +
        (assessment.featuredArtistMatch ? 4 : 0);
      const rejectionReason = assessment.rejectionReason ?? scored.rejectionReason ??
        (score < YT_MIN_ACCEPT_SCORE ? "low_match_score" : scored.matchedTokens === 0 ? "no_query_token_overlap" : null);
      return {
        key,
        source: item.source,
        video,
        index,
        score,
        assessment,
        rejectionReason,
        matchedTokens: scored.matchedTokens,
      };
    });

    for (const evaluation of evaluations) {
    if (!evaluation.rejectionReason) continue;
    const parsed = parseArtistAndTitle(evaluation.video.title || "", evaluation.video.channel?.name);
    emitMusicEvent({
      event: "music_resolve", stage: "youtube_search", status: "empty",
      failureReason: evaluation.rejectionReason,
      details: {
        operation: "searchYoutubeTrack_candidate_rejected",
        candidateTitle: normalizeTrackIdentity(evaluation.video.title || ""),
        channelName: normalizeTrackIdentity(evaluation.video.channel?.name || ""),
        comparedTitle: normalizeTrackIdentity(options.expectedTitle || rawQuery),
        comparedArtist: normalizeTrackIdentity(options?.expectedArtist || parsed.artist),
        rejectionReason: evaluation.rejectionReason,
      },
    });
  }

  const eligible = evaluations.filter((item) => !item.rejectionReason && item.video.id);
    if (eligible.length) {
      eligible.sort((a, b) => b.score - a.score);
      const best = eligible[0];
      trace.resultCount = candidates.size;
      trace.rawResultCount = rawResultCount;
      trace.uniqueCandidateCount = candidates.size;
      trace.duplicateResultCount = duplicateResultCount;
      trace.searchAttempts = searches.length;
      trace.searches = searches;
      trace.searchError = undefined;
      trace.candidates = evaluations.map((item): YoutubeCandidateTrace => ({
        index: item.index,
        youtubeId: item.video.id,
        disposition: item === best ? "selected" : item.rejectionReason ? "rejected" : "not_selected",
        rejectionReason: item === best ? null : item.rejectionReason ?? "lower_match_score",
        score: item.score,
        querySource: item.source,
        candidateTitle: item.video.title ?? "",
        titleMatchPercent: item.assessment.titleMatchPercent,
        primaryArtistMatch: item.assessment.primaryArtistMatch,
        featuredArtistMatch: item.assessment.featuredArtistMatch,
        channelMatch: item.assessment.channelMatch,
        channelVerified: item.assessment.channelVerified,
        durationResult: item.assessment.durationResult,
      }));
      const video = best.video;
      const meta = Array.isArray(video.music) && video.music[0] ? video.music[0] : null;
      const parsed = parseArtistAndTitle(video.title ?? expectedTitle, video.channel?.name);
      const title = cleanMediaTitle(musicVideoTitleWithoutFeatures(meta?.title || parsed.title)) || expectedTitle;
      const youtubeId = video.id!;
      const youtubeUrl = isSafeHttpUrl(video.url)
        ? video.url
        : `https://www.youtube.com/watch?v=${youtubeId}`;
      const durationSec = typeof video.duration === "number" && video.duration > 0
        ? Math.round(video.duration / 1000)
        : undefined;
      const rawCover = meta?.cover || video.thumbnail?.url || null;
      const coverUrl = isSafeHttpUrl(rawCover) ? rawCover : undefined;
      return {
        track: {
          title,
          artist: expectedArtist,
          cacheKey: buildTrackCacheKey(expectedArtist, title, youtubeId),
          isPersian: isPersianText(`${expectedArtist} ${title} ${rawQuery}`),
          youtubeId,
          youtubeUrl,
          youtubeTitle: video.title?.trim() || undefined,
          youtubeChannel: video.channel?.name?.trim() || undefined,
          durationSec,
          coverUrl,
          identifiedBy: "youtube",
          confidence: "medium",
        },
        failureReason: null,
      };
    }
  }

  trace.resultCount = candidates.size;
  trace.rawResultCount = rawResultCount;
  trace.uniqueCandidateCount = candidates.size;
  trace.duplicateResultCount = duplicateResultCount;
  trace.searchAttempts = searches.length;
  trace.searches = searches;
  if (successfulSearchCount === 0 && lastSearchError !== undefined) {
    trace.searchError = lastSearchError;
    const failureReason = classifyFetchError(lastSearchError, options.signal).failureReason;
    trace.candidates = [];
    return { track: null, failureReason };
  }
  trace.searchError = undefined;
  if (candidates.size === 0) {
    const failureReason = options.signal?.aborted ? "aborted" : Date.now() >= deadlineAt ? "timeout" : "no_results";
    trace.candidates = [];
    return { track: null, failureReason };
  }

  const rejected = [...candidates.values()].map((item, index) => {
    const video = item.video;
    const assessment = assessMusicVideoCandidate({
      id: video.id,
      title: video.title,
      channelName: video.channel?.name,
      channelVerified: video.channel?.verified,
      durationSec: typeof video.duration === "number" ? video.duration / 1000 : null,
      live: video.live,
      shorts: video.shorts,
      music: video.music,
    }, {
      title: expectedTitle,
      artist: expectedArtist,
      featuredArtists: features,
      durationSec: options.expectedDurationSec,
    });
    const scored = scoreCandidate(video, `${expectedArtist} ${expectedTitle} official music video`, {
      titleTokens: expectedTitle.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/).filter((token) => token.length >= 2),
      artistTokens: expectedArtist.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/).filter((token) => token.length >= 2),
      expectedDurationSec: options.expectedDurationSec,
      preferMusicVideo: true,
    });
    const score = scored.score + (assessment.channelMatch ? 10 : 0) +
      (assessment.channelMatch && assessment.channelVerified ? 5 : 0) +
      (assessment.featuredArtistMatch ? 4 : 0);
    const reason = assessment.rejectionReason ?? scored.rejectionReason ??
      (score < YT_MIN_ACCEPT_SCORE ? "low_match_score" : scored.matchedTokens === 0 ? "no_query_token_overlap" : "all_candidates_rejected");
    return {
      index,
      youtubeId: video.id,
      disposition: "rejected" as const,
      rejectionReason: reason,
      score,
      querySource: item.source,
      candidateTitle: video.title ?? "",
      titleMatchPercent: assessment.titleMatchPercent,
      primaryArtistMatch: assessment.primaryArtistMatch,
      featuredArtistMatch: assessment.featuredArtistMatch,
      channelMatch: assessment.channelMatch,
      channelVerified: assessment.channelVerified,
      durationResult: assessment.durationResult,
    };
  });
  trace.candidates = rejected;
  const failureReason = rawResultCount === 0
    ? "no_results"
    : "all_candidates_rejected";
  emitMusicEvent({
    event: "music_resolve",
    stage: "youtube_search",
    status: "empty",
    failureReason,
    details: {
      operation: "searchSpotifyMusicVideoCandidates",
      rawResultCount,
      uniqueCandidates: candidates.size,
      successfulSearchCount,
      duplicateResultCount,
      rejectedCandidates: rejected.length,
      searchFailures: searches.filter((search) => search.failureReason).length,
    },
  });
  return { track: null, failureReason };
}

export async function searchYoutubeTrack(
  rawQuery: string,
  options?: {
    signal?: AbortSignal;
    /** عنوان قطعی ترک (وقتی از اسپاتیفای/شازم/لینک معلوم است) — تطابق عنوان الزامی می‌شود */
    expectedTitle?: string;
    expectedArtist?: string;
    /** Shazam provides authoritative metadata but must not depend on Spotify's catalog. */
    identifiedByShazam?: boolean;
    /** Internal guard for the bounded Shazam fallback query chain. */
    _fallbackAttempt?: boolean;
    /** Strict fallback-duration window, in seconds. */
    durationToleranceSec?: number;
    /** Duration from a separate catalog/Shazam/full-audio source, in seconds. */
    expectedDurationSec?: number;
    /** Prefer an actual music video over audio/lyrics uploads. */
    preferMusicVideo?: boolean;
    /** Active only for Spotify Music Video requests; never changes selection. */
    musicVideoObserver?: YoutubeSearchObserver;
    /** Non-required collaborators from Spotify; search/ranking hints only. */
    featuredArtists?: string[];
  }
): Promise<IdentifiedTrack | null> {
  const observer = options?.musicVideoObserver;
  const trace: YoutubeSearchTrace = { resultCount: 0, searchAttempts: 0, candidates: [] };
  let fallbackSearched = Boolean(options?._fallbackAttempt);
  const startedAt = Date.now();
  const finish = (result: IdentifiedTrack | null, failureReason: string | null = null) => {
    trace.failureReason = failureReason;
    notifyDiagnostic(observer, trace);
    try {
      const rejected = (trace.candidates ?? []).filter((candidate) => candidate.disposition === "rejected");
      emitMusicEvent({
        event: "music_resolve",
        stage: "youtube_search",
        status: result ? "success" : "empty",
        failureReason: result ? null : failureReason ?? "no_results",
        startedAt,
        details: {
          operation: "searchYoutubeTrack",
          resultCount: trace.resultCount,
          searchAttempts: trace.searchAttempts,
          candidateCount: (trace.candidates ?? []).length,
          rejectedCount: rejected.length,
          rejectionReasons: rejected.slice(0, 6).map((candidate) => candidate.rejectionReason ?? "unknown"),
          fallbackSearched: fallbackSearched || Boolean(trace.searchError && trace.searchAttempts > 1),
        },
      });
    } catch {
      // Logging must stay fail-open.
    }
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
  const queryForSearch = options?.identifiedByShazam
    ? `${shazamArtistSearchText(options.expectedArtist || "")} ${normalizeMusicText(options.expectedTitle || cleaned)}`.trim()
    : classification.kind === "lyrics" && !SONG_WORD_RE.test(cleaned)
      ? `${cleaned} song`
      : cleaned;
  const plainQuery = classification.cleanQuery || cleaned;

  if (options?.preferMusicVideo && options.expectedTitle) {
    const result = await searchSpotifyMusicVideoCandidates(queryForSearch, searchFn, {
      signal: options.signal,
      expectedTitle: options.expectedTitle,
      expectedArtist: options.expectedArtist ?? "",
      expectedDurationSec: options.expectedDurationSec,
      featuredArtists: options.featuredArtists,
      musicVideoObserver: observer,
    }, trace);
    return finish(result.track, result.failureReason);
  }

  let videos: YoutubeVideoLike[] = [];
  const searchLimit = options?.preferMusicVideo ? 10 : options?.identifiedByShazam ? 12 : 6;
  const callerAborted = () => Boolean(options?.signal?.aborted);
  /** مهلت سیگنال را خودِ youtube-sr نمی‌بیند؛ اگر جواب ندهد، منتظرش نمی‌مانیم */
  const searchOnce = async (query: string, limit: number, timeoutMs: number): Promise<YoutubeVideoLike[]> => {
    trace.searchAttempts += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("YouTube search timeout"), { name: "TimeoutError" })), timeoutMs);
    });
    try {
      const response = await Promise.race([
        searchFn(query, {
          type: "video",
          limit,
          safeSearch: false,
          requestOptions: { signal: combineSignals(options?.signal, timeoutMs) },
        }),
        timeout,
      ]);
      return Array.isArray(response) ? response : [];
    } finally {
      clearTimeout(timer);
    }
  };
  // یوتیوب گاهی یک‌بار خطا می‌دهد و درست بعدی جواب می‌دهد؛ همان جستجو فقط یک بار دیگر
  const retryOnce = async (query: string, limit: number): Promise<void> => {
    if (callerAborted()) return;
    emitMusicEvent({
      event: "music_resolve", stage: "youtube_search", status: "success",
      details: { operation: "searchYoutubeTrack_retry", attempt: trace.searchAttempts + 1, query: normalizeTrackIdentity(query) },
    });
    try {
      videos = await searchOnce(query, limit, YT_SEARCH_RETRY_MS);
      trace.searchError = undefined;
      emitMusicEvent({
        event: "music_resolve", stage: "youtube_search", status: videos.length ? "success" : "empty",
        details: { operation: "searchYoutubeTrack_retry_result", resultCount: videos.length },
      });
    } catch (retryError) {
      trace.searchError = retryError;
      if (!observer) console.warn("youtube-sr retry error:", retryError instanceof Error ? retryError.message : "unknown");
      emitMusicFailure({
        event: "music_resolve",
        stage: "youtube_search",
        error: retryError,
        signal: options?.signal,
        failureReason: classifyFetchError(retryError, options?.signal).failureReason,
        details: { operation: "searchYoutubeTrack_retry", attempt: trace.searchAttempts },
      });
    }
  };
  try {
    videos = await searchOnce(queryForSearch, searchLimit, YT_SEARCH_TIMEOUT_MS);
  } catch (err) {
    trace.searchError = err;
    if (!observer) console.warn("youtube-sr search error:", err instanceof Error ? err.message : "unknown");
    const searchSafe = classifyFetchError(err, options?.signal);
    emitMusicFailure({
      event: "music_resolve",
      stage: "youtube_search",
      error: err,
      signal: options?.signal,
      failureReason: searchSafe.failureReason,
      details: { operation: "searchYoutubeTrack", attempt: trace.searchAttempts, observer: Boolean(observer) },
    });
    if (searchSafe.failureReason === "aborted" || callerAborted()) {
      return finish(null, searchSafe.failureReason);
    }
    await retryOnce(queryForSearch, searchLimit);
    if (!videos.length) {
      const retrySafe = trace.searchError ? classifyFetchError(trace.searchError, options?.signal) : searchSafe;
      if (retrySafe.failureReason === "aborted" || callerAborted()) return finish(null, retrySafe.failureReason);
      if (!options?.identifiedByShazam || options._fallbackAttempt) return finish(null, retrySafe.failureReason);
    }
    if (!videos.length) {
      // youtube-sr may throw while parsing a malformed/missing channel browseId.
      // Treat that as a failed query, not a failed Shazam resolution: try the
      // remaining bounded query variants before giving up.
      const artist = shazamArtistSearchText(options?.expectedArtist || "");
      const title = (options?.expectedTitle || "").trim();
      const recoveryQueries = [
        `${artist} ${title} official audio`.trim(),
        `${title} ${artist} lyrics`.trim(),
        title,
      ].filter(Boolean);
      for (let index = 0; index < recoveryQueries.length; index++) {
        if (callerAborted() || !options) break;
        fallbackSearched = true;
        emitMusicEvent({
          event: "music_resolve", stage: "youtube_search", status: "success",
          details: { operation: "searchYoutubeTrack_fallback", fallbackSearched: true, fallbackIndex: index + 1, afterSearchError: true, query: normalizeTrackIdentity(recoveryQueries[index]) },
        });
        try {
          videos = await searchOnce(recoveryQueries[index], 12, YT_SEARCH_TIMEOUT_MS);
          trace.searchError = undefined;
          if (videos.length) break;
        } catch (fallbackError) {
          trace.searchError = fallbackError;
        }
      }
      if (!videos.length) return finish(null, trace.searchError ? classifyFetchError(trace.searchError, options?.signal).failureReason : searchSafe.failureReason);
    }
  }

  // جستجوی موفق بدون نتیجه: عبارتی که کاربر با آن نوشته (بدون پسوند «song» یا عبارت پاک‌شده) پرسیده می‌شود
  if (!videos.length && queryForSearch !== plainQuery) {
    // لغو شدن بین دو جستجو هم باید همان‌جا متوقف شود؛ جستجوی جایگزین هم «تلاش دوباره» است.
    if (callerAborted()) return finish(null, "aborted");
    try {
      videos = await searchOnce(plainQuery, searchLimit, YT_SEARCH_TIMEOUT_MS);
      trace.searchError = undefined;
    } catch (err) {
      trace.searchError = err;
      videos = [];
      emitMusicFailure({
        event: "music_resolve",
        stage: "youtube_search",
        error: err,
        signal: options?.signal,
        failureReason: "youtube_fallback_search_failed",
        details: { operation: "searchYoutubeTrack", fallbackQuery: true, attempt: trace.searchAttempts },
      });
      if (classifyFetchError(err, options?.signal).failureReason === "aborted" || callerAborted()) {
        return finish(null, trace.searchError ? classifyFetchError(trace.searchError, options?.signal).failureReason : "aborted");
      }
      await retryOnce(plainQuery, searchLimit);
      if (!videos.length) return finish(null, trace.searchError ? classifyFetchError(trace.searchError, options?.signal).failureReason : "no_results");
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
          durationToleranceSec: options.durationToleranceSec,
          preferMusicVideo: options.preferMusicVideo,
        }
      : options?.expectedDurationSec && options.expectedDurationSec > 0
        ? { titleTokens: [], artistTokens: [], expectedDurationSec: options.expectedDurationSec, durationToleranceSec: options.durationToleranceSec, preferMusicVideo: options.preferMusicVideo }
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
    if (options?.expectedTitle && (options.expectedArtist || options.identifiedByShazam)) {
      const meta = video.music?.[0];
      const parsed = parseArtistAndTitle(video.title || "", video.channel?.name);
      const candidateTitle = meta?.title || parsed.title;
      const candidateArtist = meta?.artist || (parsed.artist !== "Unknown Artist" ? parsed.artist : video.channel?.name || "");
      let identityMatch = false;
      if (options.identifiedByShazam) {
        const expectedTitleTokens = normalizeTrackIdentity(options.expectedTitle).split(/\s+/).filter(Boolean);
        const candidateTitleTokens = new Set(normalizeTrackIdentity(candidateTitle).split(/\s+/).filter(Boolean));
        const titleOverlap = expectedTitleTokens.length
          ? expectedTitleTokens.filter((token) => candidateTitleTokens.has(token)).length / expectedTitleTokens.length
          : 0;
        const usableExpectedArtist = options.expectedArtist && !isGenericMusicArtist(options.expectedArtist)
          ? options.expectedArtist
          : "";
        const artistTokens = normalizeTrackIdentity(usableExpectedArtist).split(/\s+/).filter((token) => Boolean(token) && !["music", "official", "topic", "vevo"].includes(token));
        const candidateArtistTokens = new Set(normalizeTrackIdentity(candidateArtist).split(/\s+/).filter(Boolean));
        const artistMatched = artistTokens.some((token) => candidateArtistTokens.has(token));
        identityMatch = titleOverlap >= 0.6 && (artistTokens.length === 0 || artistMatched);
      } else {
        const candidate = { spotifyId: "youtube", spotifyUrl: "", title: candidateTitle, artist: candidateArtist };
        identityMatch = Boolean(pickBestSpotifyTrack([candidate], { title: options.expectedTitle, artist: options.expectedArtist }));
      }
      if (!identityMatch) {
        const missingIdentity = !candidateTitle || (!candidateArtist && !options.identifiedByShazam);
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
      rejectionReason: scored.rejectionReason ?? (titleRejected ? "expected_title_mismatch" : score < YT_MIN_ACCEPT_SCORE ? "low_match_score" : matchedTokens === 0 ? "no_query_token_overlap" : null),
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
    for (const evaluation of evaluations) {
      if (!evaluation.rejectionReason && evaluation.score !== undefined && evaluation.score >= YT_MIN_ACCEPT_SCORE) continue;
      const parsed = parseArtistAndTitle(evaluation.video.title || "", evaluation.video.channel?.name);
      emitMusicEvent({
        event: "music_resolve", stage: "youtube_search", status: "empty",
        failureReason: evaluation.rejectionReason ?? acceptanceFailure(evaluation.score ?? -9999, evaluation.matchedTokens, evaluation.expectedTitleMatched) ?? "all_candidates_rejected",
        details: {
          operation: "searchYoutubeTrack_candidate_rejected",
          candidateTitle: normalizeTrackIdentity(evaluation.video.title || ""),
          channelName: normalizeTrackIdentity(evaluation.video.channel?.name || ""),
          comparedTitle: normalizeTrackIdentity(options?.expectedTitle || cleaned),
          comparedArtist: normalizeTrackIdentity(options?.expectedArtist || parsed.artist),
          rejectionReason: evaluation.rejectionReason ?? acceptanceFailure(evaluation.score ?? -9999, evaluation.matchedTokens, evaluation.expectedTitleMatched) ?? "all_candidates_rejected",
        },
      });
    }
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
    if (options?.identifiedByShazam && !options._fallbackAttempt && !options.signal?.aborted) {
      const artist = shazamArtistSearchText(options.expectedArtist || "");
      const title = (options.expectedTitle || "").trim();
      const fallbackQueries = [
        `${artist} ${title}`.trim(),
        `${title} ${artist} official audio`.trim(),
        `${title} ${artist} lyrics`.trim(),
        title,
      ].filter(Boolean);
      for (let index = 0; index < fallbackQueries.length; index++) {
        const fallbackQuery = fallbackQueries[index];
        fallbackSearched = true;
        emitMusicEvent({
          event: "music_resolve", stage: "youtube_search", status: "success",
          details: { operation: "searchYoutubeTrack_fallback", fallbackSearched: true, fallbackIndex: index + 1, query: normalizeTrackIdentity(fallbackQuery) },
        });
        const fallback = await searchYoutubeTrack(fallbackQuery, {
          ...options,
          _fallbackAttempt: true,
          // For title-only fallback, keep Shazam duration as a strong independent filter.
          durationToleranceSec: index === 3 ? 10 : options.expectedDurationSec ? 45 : undefined,
        });
        if (fallback) return finish(fallback);
      }
    }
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
    youtubeMusicTrack: isAudioOnlyMusicVideoUpload({
      title: bestVideo.title,
      channelName: bestVideo.channel?.name,
    }),
    durationSec,
    coverUrl,
    identifiedBy: "youtube",
    confidence: "medium",
  });
}

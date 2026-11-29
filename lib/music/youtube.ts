import { YouTube, type Video } from "youtube-sr";
import {
  buildTrackCacheKey,
  cleanMediaTitle,
  isLikelyLyrics,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  normalizeMusicText,
  parseArtistAndTitle,
  type IdentifiedTrack,
} from "./types";

const YT_SEARCH_TIMEOUT_MS = 9_000;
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

function scoreCandidate(video: YoutubeVideoLike, queryNorm: string): number {
  if (!video.id || !video.title) return -10_000;
  if (video.live) return -10_000;

  const durationMs = typeof video.duration === "number" ? video.duration : 0;
  if (durationMs > MAX_SONG_DURATION_MS) return -5_000;

  let score = 0;
  const titleLower = normalizeMusicText(video.title).toLowerCase();
  const channelLower = normalizeMusicText(video.channel?.name ?? "").toLowerCase();
  const queryLower = queryNorm.toLowerCase();

  if (durationMs >= MIN_SONG_DURATION_MS && durationMs <= 8 * 60 * 1000) {
    score += 40;
  } else if (durationMs > 0 && durationMs < MIN_SONG_DURATION_MS) {
    score -= 40;
  }

  if (video.shorts) score -= 50;
  if (Array.isArray(video.music) && video.music.length > 0) score += 35;
  if (video.channel?.verified) score += 15;

  if (titleLower.includes("official audio") || channelLower.endsWith("- topic")) score += 30;
  else if (titleLower.includes("official music video") || titleLower.includes("official video")) score += 20;
  else if (titleLower.includes("lyric") || titleLower.includes("audio")) score += 10;

  // Penalize unwanted variants unless the user specifically asked for them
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
  ];
  for (const term of penalizeIfNotRequested) {
    if (titleLower.includes(term) && !queryLower.includes(term)) {
      score -= 25;
    }
  }

  // Token overlap bonus
  const queryTokens = queryLower.split(/\s+/).filter((t) => t.length >= 2);
  let matched = 0;
  for (const tok of queryTokens) {
    if (titleLower.includes(tok) || channelLower.includes(tok)) matched++;
  }
  if (queryTokens.length > 0) {
    score += Math.round((matched / queryTokens.length) * 35);
  }

  return score;
}

export async function searchYoutubeTrack(rawQuery: string): Promise<IdentifiedTrack | null> {
  const cleaned = normalizeMusicText(rawQuery);
  if (!cleaned) return null;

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

  const queryForSearch =
    isLikelyLyrics(cleaned) && !/\b(?:song|music|lyrics|آهنگ|موزیک)\b/i.test(cleaned)
      ? `${cleaned} song`
      : cleaned;

  let videos: YoutubeVideoLike[] = [];
  try {
    videos = await searchFn(queryForSearch, {
      type: "video",
      limit: 6,
      safeSearch: false,
      requestOptions: { signal: AbortSignal.timeout(YT_SEARCH_TIMEOUT_MS) },
    });
  } catch (err) {
    console.warn("youtube-sr search error:", err instanceof Error ? err.message : "unknown");
    return null;
  }

  // Fallback to exact query if adding "song" yielded nothing
  if ((!videos || videos.length === 0) && queryForSearch !== cleaned) {
    try {
      videos = await searchFn(cleaned, {
        type: "video",
        limit: 6,
        safeSearch: false,
        requestOptions: { signal: AbortSignal.timeout(YT_SEARCH_TIMEOUT_MS) },
      });
    } catch {
      videos = [];
    }
  }

  if (!videos || videos.length === 0) return null;

  let bestVideo: YoutubeVideoLike | null = null;
  let bestScore = -9_999;

  for (const video of videos) {
    const s = scoreCandidate(video, cleaned);
    if (s > bestScore) {
      bestScore = s;
      bestVideo = video;
    }
  }

  if (!bestVideo || !bestVideo.id || bestScore <= -1_000) return null;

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

  return {
    title,
    artist,
    cacheKey: buildTrackCacheKey(artist, title, youtubeId),
    isPersian,
    youtubeId,
    youtubeUrl,
    durationSec,
    coverUrl,
    identifiedBy: "youtube",
  };
}

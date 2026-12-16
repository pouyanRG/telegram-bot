import { pickBestSpotifyTrack } from "./providers";
import {
  cleanMediaTitle,
  normalizeMusicText,
  parseArtistAndTitle,
} from "./types";

/**
 * Spotify audio and a cinematic music video are not expected to have identical
 * durations. A real MV commonly adds an intro/outro, while a materially shorter
 * upload is usually a radio edit, Short, trailer or truncated re-upload.
 *
 * Shortness is therefore deliberately strict and asymmetric. Longer official
 * edits remain eligible within a bounded cinematic allowance.
 */
export const MUSIC_VIDEO_DOWNLOAD_DURATION_TOLERANCE_SEC = 3;
const MAX_SHORT_DIFF_RATIO = 0.04;
const MAX_SHORT_DIFF_SEC = 10;
const MIN_SHORT_DIFF_SEC = 5;
const MAX_LONG_DIFF_RATIO = 0.60;
const MAX_LONG_DIFF_SEC = 120;
const MIN_LONG_DIFF_SEC = 45;

export type MusicVideoDurationRejection =
  | "missing_duration"
  | "duration_too_short"
  | "duration_too_long";

export interface MusicVideoExpectation {
  title: string;
  artist: string;
  /** Independent Spotify recording duration, when public metadata provides it. */
  durationSec?: number;
  /** Duration of the exact search-selected ID; player metadata must match this too. */
  selectedDurationSec?: number;
  /** Raw title/channel returned by direct YouTube search; cross-checks any relay resolver. */
  selectedYoutubeTitle?: string;
  selectedYoutubeChannel?: string;
}

export interface MusicVideoCandidateMetadata {
  id?: string | null;
  title?: string | null;
  channelName?: string | null;
  channelVerified?: boolean;
  durationSec?: number | null;
  live?: boolean;
  shorts?: boolean;
  music?: Array<{ title?: string; artist?: string }>;
}

function validDuration(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 24 * 60 * 60;
}

export function musicVideoDurationRejection(
  candidateDurationSec: number | null | undefined,
  expectedDurationSec?: number | null
): MusicVideoDurationRejection | null {
  if (!validDuration(candidateDurationSec)) return "missing_duration";
  if (!validDuration(expectedDurationSec)) return null;

  const shortAllowance = Math.min(
    MAX_SHORT_DIFF_SEC,
    Math.max(MIN_SHORT_DIFF_SEC, expectedDurationSec * MAX_SHORT_DIFF_RATIO)
  );
  if (expectedDurationSec - candidateDurationSec > shortAllowance) {
    return "duration_too_short";
  }

  const longAllowance = Math.min(
    MAX_LONG_DIFF_SEC,
    Math.max(MIN_LONG_DIFF_SEC, expectedDurationSec * MAX_LONG_DIFF_RATIO)
  );
  if (candidateDurationSec - expectedDurationSec > longAllowance) {
    return "duration_too_long";
  }
  return null;
}

export function isMusicVideoDurationAcceptable(
  candidateDurationSec: number | null | undefined,
  expectedDurationSec?: number | null
): boolean {
  return musicVideoDurationRejection(candidateDurationSec, expectedDurationSec) === null;
}

export function isCompleteMusicVideoDuration(
  actualDurationSec: number | null | undefined,
  youtubeDurationSec: number | null | undefined
): boolean {
  return validDuration(actualDurationSec) && validDuration(youtubeDurationSec) &&
    Math.abs(actualDurationSec - youtubeDurationSec) <= MUSIC_VIDEO_DOWNLOAD_DURATION_TOLERANCE_SEC;
}

export function isAudioOnlyMusicVideoUpload(candidate: {
  title?: string | null;
  channelName?: string | null;
}): boolean {
  const title = normalizeMusicText(candidate.title ?? "").toLowerCase();
  const channel = normalizeMusicText(candidate.channelName ?? "").toLowerCase();
  return /official audio|lyrics?|audio only|visuali[sz]er/.test(title) || channel.endsWith("- topic");
}

function variantWords(value: string): string {
  return ` ${normalizeMusicText(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

const UNREQUESTED_VARIANTS: ReadonlyArray<{ code: string; phrases: readonly string[] }> = [
  { code: "variant_preview", phrases: ["teaser", "trailer", "preview", "snippet", "shorts", "تیزر", "پیش نمایش"] },
  { code: "variant_short_edit", phrases: ["edit", "edited", "radio edit", "short edit", "short version", "shortened version", "video edit", "tv edit", "نسخه کوتاه"] },
  { code: "variant_live", phrases: ["live at", "live from", "live in", "live session", "live recording", "live version", "live performance", "concert", "unplugged", "اجرای زنده", "کنسرت"] },
  { code: "variant_cover", phrases: ["cover", "کاور"] },
  { code: "variant_remix", phrases: ["remix", "club mix", "ریمیکس"] },
  { code: "variant_extended", phrases: ["extended", "extended mix", "extended version", "ورژن کامل توسعه یافته"] },
  { code: "variant_acoustic", phrases: ["acoustic", "آکوستیک"] },
  { code: "variant_modified_speed", phrases: ["slowed", "sped up", "speed up", "nightcore", "reverb", "bass boosted", "8d"] },
  { code: "variant_karaoke", phrases: ["karaoke", "instrumental", "کارائوکه", "بی کلام"] },
  { code: "variant_loop", phrases: ["1 hour", "one hour", "hour loop", "loop"] },
  { code: "variant_reaction", phrases: ["reaction", "reacts to", "ری اکشن", "واکنش"] },
  { code: "variant_behind_scenes", phrases: ["behind the scenes", "making of", "پشت صحنه"] },
];

/** Reject a different recording/edit unless that exact variant was requested. */
export function musicVideoVariantRejection(
  rawTitle: string,
  expectedTitle?: string
): string | null {
  const title = variantWords(rawTitle);
  const expected = variantWords(expectedTitle ?? "");
  for (const variant of UNREQUESTED_VARIANTS) {
    const present = variant.phrases.some((phrase) => title.includes(` ${variantWords(phrase).trim()} `));
    if (!present) continue;
    const requested = variant.phrases.some((phrase) => expected.includes(` ${variantWords(phrase).trim()} `));
    if (!requested) return variant.code;
  }
  // "(Live)", "Song Live" and "Live 2019" are recording variants, whereas a
  // title such as "Live Forever" is not. Compare with the requested title so a
  // song actually called "Live" remains valid.
  const explicitLive = /(?:^|[\s([|–—-])live(?:\s*[)\]]|\s*$|\s+(?:19|20)\d{2}\b)/i;
  if (explicitLive.test(rawTitle) && !explicitLive.test(expectedTitle ?? "")) return "variant_live";
  return null;
}

export function musicVideoIdentityRejection(
  candidate: MusicVideoCandidateMetadata,
  expected: MusicVideoExpectation
): "missing_candidate_identity" | "identity_mismatch" | "expected_title_mismatch" | null {
  const title = normalizeMusicText(candidate.title ?? "").trim();
  if (!title) return "missing_candidate_identity";

  if (expected.artist && expected.artist !== "Unknown Artist") {
    const meta = candidate.music?.[0];
    const parsed = parseArtistAndTitle(title, candidate.channelName);
    const identity = {
      spotifyId: "youtube",
      spotifyUrl: "",
      title: meta?.title || parsed.title,
      artist: meta?.artist || parsed.artist,
    };
    if (!pickBestSpotifyTrack([identity], { title: expected.title, artist: expected.artist })) {
      return !identity.title || !identity.artist || identity.artist === "Unknown Artist"
        ? "missing_candidate_identity"
        : "identity_mismatch";
    }
  }

  const expectedTokens = variantWords(expected.title).trim().split(/\s+/).filter((token) => token.length >= 2);
  const required = expectedTokens.length <= 2 ? 1 : Math.ceil(expectedTokens.length / 2);
  if (required > 0) {
    const cleanedTitle = variantWords(cleanMediaTitle(title));
    const matched = expectedTokens.filter((token) => cleanedTitle.includes(` ${token} `)).length;
    if (matched < required) return "expected_title_mismatch";
  }
  return null;
}

/** Strict gate shared by search results and the actual InnerTube player metadata. */
export function validateMusicVideoCandidate(
  candidate: MusicVideoCandidateMetadata,
  expected: MusicVideoExpectation
): string | null {
  if (!candidate.title) return "missing_id_or_title";
  if (candidate.live) return "live_upload";
  if (candidate.shorts) return "shorts_upload";
  if (isAudioOnlyMusicVideoUpload(candidate)) return "audio_only_upload";
  const variantFailure = musicVideoVariantRejection(candidate.title, expected.title);
  if (variantFailure) return variantFailure;
  const identityFailure = musicVideoIdentityRejection(candidate, expected);
  if (identityFailure) return identityFailure;
  return musicVideoDurationRejection(candidate.durationSec, expected.durationSec);
}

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
  /** Known Spotify collaborator/featured credits; they are hints, not required channel names. */
  featuredArtists?: string[];
  /** Independent Spotify recording duration, when public metadata provides it. */
  durationSec?: number;
  /** Duration of the exact search-selected ID; player metadata must match this too. */
  selectedDurationSec?: number;
  /** Raw upload title returned by direct YouTube search; cross-checks any relay resolver. */
  selectedYoutubeTitle?: string;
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

export interface MusicVideoCandidateAssessment {
  rejectionReason: string | null;
  titleMatchPercent: number;
  primaryArtistMatch: boolean | null;
  featuredArtistMatch: boolean | null;
  channelMatch: boolean;
  channelVerified: boolean;
  durationResult: string | null;
}

const FEAT_MARKER = /(?:^|[\s([{,])(?:feat(?:uring)?|ft)\.?(?:\s*[:：])?\s*/iu;

/** Parse feat./ft./featuring credits without making the extra name mandatory. */
export function splitFeaturedArtistCredit(value: string): { primary: string; featured: string[] } {
  const normalized = normalizeMusicText(value).trim();
  const match = FEAT_MARKER.exec(normalized);
  if (!match || match.index < 0) return { primary: normalized, featured: [] };
  const markerOffset = match[0].search(/(?:feat(?:uring)?|ft)\.?/iu);
  const markerStart = match.index + Math.max(0, markerOffset);
  const markerEnd = match.index + match[0].length;
  const primary = normalized.slice(0, markerStart).replace(/[\s([{,;–—-]+$/u, "").trim();
  const suffix = normalized.slice(markerEnd).replace(/^[\s)\]}:：,;–—-]+/u, "");
  const featured = suffix
    .replace(/(?:\s*[-–—|]\s*)(?:official\b.*|lyrics?\b.*|audio\b.*)$/iu, "")
    .split(/\s*(?:,|&|\band\b|\bx\b)\s*/iu)
    .map((name) => cleanMediaTitle(name).trim())
    .filter(Boolean);
  return { primary, featured };
}

/** Remove feature suffixes from Spotify's public title while preserving the credits separately. */
export function musicVideoTitleWithoutFeatures(title: string): string {
  return cleanMediaTitle(splitFeaturedArtistCredit(title).primary)
    .replace(/[()[\]{}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Prefer Spotify's structured primary credit; infer from feature notation only as fallback. */
export function resolvePrimaryMusicVideoArtist(input: {
  artist: string;
  primaryArtist?: string | null;
  title: string;
  featuredArtists?: string[];
}): { primaryArtist: string; featuredArtists: string[]; title: string } {
  const fromTitle = splitFeaturedArtistCredit(input.title);
  const explicitPrimary = cleanMediaTitle(input.primaryArtist ?? "").trim();
  const credit = splitFeaturedArtistCredit(input.artist);
  const featuredArtists = [...new Set([
    ...fromTitle.featured,
    ...credit.featured,
    ...(input.featuredArtists ?? []).map((name) => cleanMediaTitle(name).trim()).filter(Boolean),
  ])];
  let primaryArtist = explicitPrimary || credit.primary;
  if (!explicitPrimary && featuredArtists.length) {
    const remaining = primaryArtist
      .split(/\s*,\s*/u)
      .filter((name) => !featuredArtists.some((featured) => sameArtistName(name, featured)));
    if (remaining.length) primaryArtist = remaining[0];
  }
  return {
    primaryArtist: cleanMediaTitle(primaryArtist).trim(),
    featuredArtists,
    title: musicVideoTitleWithoutFeatures(input.title),
  };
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

function artistNameKey(value: string): string {
  return normalizeMusicText(value)
    .toLowerCase()
    .replace(/\s*-\s*topic$/u, "")
    .replace(/(?:\s+|-)vevo$/u, "")
    .replace(/\s+official$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function sameArtistName(left: string, right: string): boolean {
  const a = artistNameKey(left);
  const b = artistNameKey(right);
  return Boolean(a && b && a === b);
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

function normalizedTitleCore(value: string): string {
  return musicVideoTitleWithoutFeatures(value)
    .toLowerCase()
    .replace(/\b(?:official|music|video|visualizer|lyrics?|hd|hq|4k|8k|uhd)\b/giu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleMatchPercent(candidate: MusicVideoCandidateMetadata, expected: MusicVideoExpectation): number {
  const expectedCore = normalizedTitleCore(expected.title);
  const expectedTokens = expectedCore.split(/\s+/).filter(Boolean);
  if (!expectedTokens.length) return 0;
  const parsed = parseArtistAndTitle(candidate.title ?? "", candidate.channelName);
  const candidates = [candidate.music?.[0]?.title, parsed.title, candidate.title]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(normalizedTitleCore);
  let best = 0;
  for (const core of candidates) {
    if (!core) continue;
    const tokens = core.split(/\s+/).filter(Boolean);
    const matched = expectedTokens.filter((token) => tokens.includes(token)).length;
    const overlap = matched / expectedTokens.length;
    const candidateCoverage = matched / Math.max(1, tokens.length);
    best = Math.max(best, Math.round(overlap * candidateCoverage * 100));
    if (core === expectedCore) return 100;
  }
  return best;
}

function artistCreditPrimary(credit: string, featuredArtists: string[]): string | null {
  const split = splitFeaturedArtistCredit(credit);
  let primary = split.primary;
  const knownFeatured = [...featuredArtists, ...split.featured];
  if (!primary) return null;
  if (knownFeatured.length) {
    const credits = primary.split(/\s*(?:,|&|\band\b|\bx\b)\s*/iu).filter(Boolean);
    const remaining = credits.filter((name) => !knownFeatured.some((featured) => sameArtistName(name, featured)));
    if (!remaining.length) return null;
    primary = remaining[0];
  }
  return cleanMediaTitle(primary).trim() || null;
}

function artistMatches(expectedArtist: string, candidateArtist: string): boolean {
  if (sameArtistName(expectedArtist, candidateArtist)) return true;
  const identity = {
    spotifyId: "youtube",
    spotifyUrl: "",
    title: "music video identity",
    artist: candidateArtist,
  };
  return Boolean(pickBestSpotifyTrack([identity], { title: "music video identity", artist: expectedArtist }));
}

export function musicVideoIdentityRejection(
  candidate: MusicVideoCandidateMetadata,
  expected: MusicVideoExpectation
): "missing_candidate_identity" | "identity_mismatch" | "expected_title_mismatch" | null {
  const titleMatches = titleMatchPercent(candidate, expected) === 100;
  const expectedArtist = cleanMediaTitle(expected.artist).trim();
  if (!expectedArtist || expectedArtist === "Unknown Artist") return "missing_candidate_identity";

  const featuredArtists = [...new Set([
    ...(expected.featuredArtists ?? []),
    ...splitFeaturedArtistCredit(expected.title).featured,
  ].map((name) => cleanMediaTitle(name).trim()).filter(Boolean))];
  const parsed = parseArtistAndTitle(candidate.title ?? "", candidate.channelName);
  const hasExplicitTitleArtist = /^.{2,60}?\s+[-–—]\s+.{2,100}$/.test(cleanMediaTitle(candidate.title ?? ""));
  const credits = [
    ...(candidate.music ?? []).map((item) => item.artist ?? ""),
    ...(hasExplicitTitleArtist ? [parsed.artist] : []),
  ].map((credit) => artistCreditPrimary(credit, featuredArtists));
  const usableCredits = credits.filter((value): value is string => Boolean(value));
  const explicitMatch = usableCredits.some((artist) => artistMatches(expectedArtist, artist));
  const explicitMismatch = usableCredits.some((artist) => !artistMatches(expectedArtist, artist));
  const channel = candidate.channelName?.trim() ?? "";
  const channelMatch = Boolean(channel && artistMatches(expectedArtist, channel));

  // A verified/name-matched artist channel can fill missing title credits, but
  // it may not override an explicitly different primary artist in the title.
  if (explicitMismatch) return "identity_mismatch";
  if (explicitMatch || channelMatch) return titleMatches ? null : "expected_title_mismatch";
  if (usableCredits.length || channel) return "identity_mismatch";
  return "missing_candidate_identity";
}

/** Detailed, deterministic assessment shared by search scoring and diagnostics. */
export function assessMusicVideoCandidate(
  candidate: MusicVideoCandidateMetadata,
  expected: MusicVideoExpectation
): MusicVideoCandidateAssessment {
  const titleMatch = titleMatchPercent(candidate, expected);
  const expectedArtist = cleanMediaTitle(expected.artist).trim();
  const featuredArtists = [...new Set([
    ...(expected.featuredArtists ?? []),
    ...splitFeaturedArtistCredit(expected.title).featured,
  ].map((name) => cleanMediaTitle(name).trim()).filter(Boolean))];
  const parsed = parseArtistAndTitle(candidate.title ?? "", candidate.channelName);
  const hasExplicitTitleArtist = /^.{2,60}?\s+[-–—]\s+.{2,100}$/.test(cleanMediaTitle(candidate.title ?? ""));
  const rawCredits = [
    ...(candidate.music ?? []).map((item) => item.artist ?? ""),
    ...(hasExplicitTitleArtist ? [parsed.artist] : []),
  ].filter(Boolean);
  const credits = rawCredits.map((credit) => artistCreditPrimary(credit, featuredArtists));
  const usableCredits = credits.filter((value): value is string => Boolean(value));
  const primaryArtistMatch = !expectedArtist || expectedArtist === "Unknown Artist"
    ? null
    : usableCredits.some((artist) => artistMatches(expectedArtist, artist)) ||
      (!usableCredits.some((artist) => !artistMatches(expectedArtist, artist)) &&
        Boolean(candidate.channelName && artistMatches(expectedArtist, candidate.channelName)));
  const channelMatch = Boolean(candidate.channelName && expectedArtist && artistMatches(expectedArtist, candidate.channelName));
  const candidateFeatureText = [candidate.title ?? "", ...(candidate.music ?? []).map((item) => item.artist ?? "")].join(" ");
  const candidateFeatured = splitFeaturedArtistCredit(candidateFeatureText).featured;
  const featuredArtistMatch = featuredArtists.length
    ? featuredArtists.some((feature) => candidateFeatured.some((candidateFeature) => sameArtistName(feature, candidateFeature)) ||
      (candidate.music ?? []).some((item) => item.artist && item.artist.split(/\s*,\s*/u).some((name) => sameArtistName(name, feature))))
    : null;
  const durationResult = musicVideoDurationRejection(candidate.durationSec, expected.durationSec);

  let rejectionReason: string | null = null;
  if (!candidate.id) rejectionReason = "missing_candidate_id";
  else if (!candidate.title) rejectionReason = "missing_candidate_title";
  else if (candidate.live) rejectionReason = "live_upload";
  else if (candidate.shorts) rejectionReason = "shorts_upload";
  else if (isAudioOnlyMusicVideoUpload(candidate)) rejectionReason = "audio_only_upload";
  else rejectionReason = musicVideoVariantRejection(candidate.title, expected.title);
  if (!rejectionReason) rejectionReason = musicVideoIdentityRejection(candidate, expected);
  if (!rejectionReason) rejectionReason = durationResult;

  return {
    rejectionReason,
    titleMatchPercent: titleMatch,
    primaryArtistMatch,
    featuredArtistMatch,
    channelMatch,
    channelVerified: candidate.channelVerified === true,
    durationResult,
  };
}

/** Strict gate shared by search results and the actual InnerTube player metadata. */
export function validateMusicVideoCandidate(
  candidate: MusicVideoCandidateMetadata,
  expected: MusicVideoExpectation
): string | null {
  return assessMusicVideoCandidate(candidate, expected).rejectionReason;
}

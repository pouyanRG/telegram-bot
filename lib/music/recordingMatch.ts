import { recordingVariantTokens } from "./cache";
import { pickBestSpotifyTrack } from "./providers";
import { isDurationWithinTolerance } from "./types";

export interface RecordingIdentity {
  artist: string;
  title: string;
  durationSec?: number | null;
  isrc?: string | null;
}

/**
 * آیا این دقیقاً همان ضبط است؟ سخت‌گیرتر از گیت عمومی `matchesRequestedTrack`:
 * نسخه (live/remix/…) باید یکی باشد و مدت حداکثر ۵ ثانیه فرق کند، چون نتیجه‌اش
 * برای همیشه در انبار مستر می‌ماند.
 */
export function matchesRecording(candidate: RecordingIdentity, expected: RecordingIdentity): boolean {
  if (
    expected.durationSec && candidate.durationSec &&
    !isDurationWithinTolerance(candidate.durationSec, expected.durationSec, 5, 0.05)
  ) return false;
  if (candidate.isrc && expected.isrc && candidate.isrc === expected.isrc) return true;
  const variants = (title: string) => recordingVariantTokens(title).sort().join(" ");
  if (variants(candidate.title) !== variants(expected.title)) return false;
  return Boolean(pickBestSpotifyTrack(
    [{ spotifyId: "candidate", spotifyUrl: "", artist: candidate.artist, title: candidate.title }],
    { artist: expected.artist, title: expected.title }
  ));
}

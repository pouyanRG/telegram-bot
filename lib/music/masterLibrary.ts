/**
 * کاتالوگ مسترهای تأییدشده — سمت «خواندن» که ربات با آن کار می‌کند.
 *
 * درخواست کاربر فقط lookup است؛ دانلود، تأیید و انکود در masterIngest انجام می‌شود.
 * هر خطا در این ماژول یعنی «مستری نداریم»: حالت ۳۲۰ در این صورت چیزی نمی‌فرستد.
 */
import { and, desc, eq, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import { musicDeliveries, musicMasters, musicTracks, musicUpgradeQueue } from "../schema";
import { emitMusicFailure } from "./musicDiagnostics";
import { isMasterStorageConfigured, presignMasterObject } from "./masterStorage";
import { matchesRecording } from "./recordingMatch";
import {
  buildTrackCacheKey,
  isGenericMusicArtist,
  normalizeTrackIdentity,
  type CachedMusicEntry,
  type DeliveredQuality,
  type IdentifiedTrack,
  type SourcedMp3,
} from "./types";

export interface MasterDelivery {
  mp3: SourcedMp3;
  /** فقط وقتی همین فایل قبلاً به تلگرام آپلود شده باشد */
  entry: CachedMusicEntry | null;
}

export function resultRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

function reportFailure(operation: string, error: unknown) {
  console.error(`music master ${operation} failed:`, error instanceof Error ? error.message : "unknown");
  emitMusicFailure({
    event: "music_resolve",
    stage: "master_library",
    error,
    failureReason: "master_library_unavailable",
    details: { operation },
  });
}

type TrackLookup = Pick<IdentifiedTrack, "artist" | "title" | "durationSec" | "spotifyId" | "isrc" | "cacheKey">;

export async function findMasterDelivery(track: TrackLookup): Promise<MasterDelivery | null> {
  if (!isMasterStorageConfigured()) return null;
  try {
    const titleKey = normalizeTrackIdentity(track.title);
    if (!titleKey) return null;
    const rows = await getDb()
      .select({ track: musicTracks, master: musicMasters, delivery: musicDeliveries })
      .from(musicDeliveries)
      .innerJoin(musicMasters, eq(musicDeliveries.masterId, musicMasters.id))
      .innerJoin(musicTracks, eq(musicDeliveries.trackId, musicTracks.id))
      .where(and(
        eq(musicDeliveries.format, "mp3"),
        or(
          track.isrc ? eq(musicTracks.isrc, track.isrc) : undefined,
          track.spotifyId ? eq(musicTracks.spotifyId, track.spotifyId) : undefined,
          eq(musicTracks.titleKey, titleKey)
        )
      ))
      .orderBy(desc(musicMasters.verifiedAt))
      .limit(50);
    const hit = rows.find((row) =>
      (track.spotifyId && row.track.spotifyId === track.spotifyId) || matchesRecording(row.track, track)
    );
    if (!hit) return null;

    const master = {
      deliveryId: hit.delivery.id,
      codec: hit.master.codec,
      attribution: hit.master.attribution ?? undefined,
    };
    const quality: DeliveredQuality = {
      codec: "MP3",
      kbps: hit.delivery.measuredKbps,
      constantBitrate: true,
      origin: "lossless",
      masterCodec: hit.master.codec,
    };
    return {
      mp3: {
        mp3Url: await presignMasterObject(hit.delivery.objectKey),
        source: "master",
        artist: hit.track.artist,
        title: hit.track.title,
        durationSec: hit.track.durationSec,
        fileExtension: "mp3",
        master,
      },
      entry: hit.delivery.telegramFileId
        ? {
            cacheKey: track.cacheKey,
            title: track.title,
            artist: track.artist,
            source: "master",
            spotifyId: track.spotifyId ?? null,
            telegramFileId: hit.delivery.telegramFileId,
            durationSec: hit.track.durationSec,
            quality,
            master,
          }
        : null,
    };
  } catch (error) {
    reportFailure("lookup", error);
    return null;
  }
}

export async function saveMasterTelegramFile(deliveryId: number, telegramFileId: string): Promise<void> {
  try {
    await getDb()
      .update(musicDeliveries)
      .set({ telegramFileId })
      .where(eq(musicDeliveries.id, deliveryId));
  } catch (error) {
    // فایل تحویل شده؛ دفعهٔ بعد دوباره از انبار آپلود می‌شود.
    reportFailure("save_file_id", error);
  }
}

/** ثبت «این آهنگ مستر لازم دارد». درخواست‌های تکراری فقط شمارنده را بالا می‌برند. */
export async function enqueueMasterUpgrade(track: TrackLookup): Promise<void> {
  if (!isMasterStorageConfigured() || isGenericMusicArtist(track.artist)) return;
  try {
    await getDb()
      .insert(musicUpgradeQueue)
      .values({
        identityKey: buildTrackCacheKey(track.artist, track.title, undefined, track.spotifyId),
        title: track.title.slice(0, 200),
        artist: track.artist.slice(0, 200),
        isrc: track.isrc ?? null,
        spotifyId: track.spotifyId ?? null,
        durationSec: track.durationSec ? Math.round(track.durationSec) : null,
      })
      .onConflictDoUpdate({
        target: musicUpgradeQueue.identityKey,
        set: {
          requestCount: sql`${musicUpgradeQueue.requestCount} + 1`,
          isrc: sql`coalesce(${musicUpgradeQueue.isrc}, excluded.isrc)`,
          durationSec: sql`coalesce(${musicUpgradeQueue.durationSec}, excluded.duration_sec)`,
          updatedAt: new Date(),
        },
      });
  } catch (error) {
    reportFailure("enqueue", error);
  }
}

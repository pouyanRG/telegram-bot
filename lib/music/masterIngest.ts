/**
 * سمت «نوشتن» انبار مستر: دانلود → تأیید سه‌لایه → انکود ۳۲۰ → تأیید خروجی → ذخیره.
 * ردیف دیتابیس آخر از همه و در یک تراکنش ساخته می‌شود، پس مستر نیمه‌کاره دیده نمی‌شود.
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { eq, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import { musicDeliveries, musicMasters, musicTracks } from "../schema";
import { encodeMaster320, MasterRejectedError, verifyMaster, type VerifiedMaster } from "./losslessMaster";
import { resultRows } from "./masterLibrary";
import { configuredMasterSources, type MasterCandidate, type MasterRequest } from "./masterSources";
import { putMasterObject } from "./masterStorage";
import { matchesRecording } from "./recordingMatch";
import { normalizeTrackIdentity } from "./types";

const MAX_MASTER_BYTES = 300 * 1024 * 1024;
const MAX_UPGRADE_ATTEMPTS = 6;
/** فاصلهٔ تلاش‌ها وقتی منبعی این آهنگ را ندارد یا همهٔ نامزدها رد شده‌اند */
const RETRY_DAYS = [1, 3, 7, 14, 30];

export interface IngestInput {
  path: string;
  identity: MasterRequest;
  origin: Omit<MasterCandidate, "url" | "sourceRef"> & { sourceRef?: string };
  acceptInconclusive?: boolean;
  signal?: AbortSignal;
}

export interface IngestResult {
  trackId: number;
  masterId: number;
  verified: VerifiedMaster;
  deliveredKbps: number;
}

async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "music-master-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function ingestMaster(input: IngestInput): Promise<IngestResult> {
  const { identity, origin, signal } = input;
  const verified = await verifyMaster(input.path, {
    expected: identity,
    acceptInconclusive: input.acceptInconclusive,
    signal,
  });
  return withTempDir(async (dir) => {
    const encoded = await encodeMaster320(input.path, join(dir, "out.mp3"), verified, signal);
    const master = await readFile(input.path);
    // کلید محتوایی: همان فایل دوباره وارد شود، روی همان شیء می‌نشیند.
    const hash = createHash("sha256").update(master).digest("hex");
    const isWav = verified.codec === "WAV";
    const masterKey = `masters/${hash}.${isWav ? "wav" : verified.codec === "ALAC" ? "m4a" : "flac"}`;
    const deliveryKey = `deliveries/${hash}-320.mp3`;
    await putMasterObject(masterKey, master, isWav ? "audio/wav" : verified.codec === "ALAC" ? "audio/mp4" : "audio/flac", signal);
    await putMasterObject(deliveryKey, encoded.buffer, "audio/mpeg", signal);

    const saved = await getDb().transaction(async (tx) => {
      const durationSec = Math.round(verified.durationSec);
      const titleKey = normalizeTrackIdentity(identity.title);
      const known = (await tx
        .select()
        .from(musicTracks)
        .where(or(
          identity.isrc ? eq(musicTracks.isrc, identity.isrc) : undefined,
          identity.spotifyId ? eq(musicTracks.spotifyId, identity.spotifyId) : undefined,
          eq(musicTracks.titleKey, titleKey)
        )))
        .find((row) =>
          (identity.spotifyId && row.spotifyId === identity.spotifyId) ||
          matchesRecording(row, { ...identity, durationSec })
        );
      const trackId = known?.id ?? (await tx
        .insert(musicTracks)
        .values({
          title: identity.title,
          artist: identity.artist,
          titleKey,
          durationSec,
          isrc: identity.isrc ?? null,
          spotifyId: identity.spotifyId ?? null,
          acoustid: verified.acoustid,
        })
        .returning({ id: musicTracks.id }))[0].id;
      const masterValues = {
        trackId,
        source: origin.source,
        sourceRef: origin.sourceRef ?? null,
        codec: verified.codec,
        sampleRate: verified.sampleRate,
        bitDepth: verified.bitDepth,
        measuredKbps: verified.measuredKbps,
        spectralVerdict: verified.spectral.verdict,
        spectralCutoffHz: verified.spectral.cutoffHz,
        spectralDropDb: verified.spectral.dropDb,
        identityCheck: verified.identityCheck,
        objectKey: masterKey,
        licenseUrl: origin.licenseUrl ?? null,
        attribution: origin.attribution ?? null,
        verifiedAt: new Date(),
      };
      const [{ id: masterId }] = await tx
        .insert(musicMasters)
        .values(masterValues)
        .onConflictDoUpdate({ target: musicMasters.objectKey, set: masterValues })
        .returning({ id: musicMasters.id });
      const deliveryValues = {
        trackId,
        masterId,
        format: "mp3",
        measuredKbps: encoded.measuredKbps,
        objectKey: deliveryKey,
      };
      await tx
        .insert(musicDeliveries)
        .values(deliveryValues)
        .onConflictDoUpdate({
          target: [musicDeliveries.masterId, musicDeliveries.format],
          // فایل دوباره انکود شده؛ آپلود قبلی تلگرام دیگر معرف آن نیست.
          set: { ...deliveryValues, telegramFileId: null },
        });
      return { trackId, masterId };
    });
    return { ...saved, verified, deliveredKbps: encoded.measuredKbps };
  });
}

async function downloadCandidate(url: string, path: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal, redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`master download failed (${response.status})`);
  let bytes = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > MAX_MASTER_BYTES) done(new MasterRejectedError("unreadable_file", "larger than 300MB"));
      else done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as unknown as WebReadableStream), cap, createWriteStream(path));
}

type UpgradeJob = {
  identity_key: string;
  title: string;
  artist: string;
  isrc: string | null;
  spotify_id: string | null;
  duration_sec: number | null;
  attempts: number;
};

/** پرتقاضاترین آهنگِ آماده؛ lease منقضی یعنی worker قبلی وسط کار مرده است. */
export async function claimUpgradeJob(): Promise<UpgradeJob | null> {
  const result = await getDb().execute(sql`
    WITH candidate AS (
      SELECT identity_key FROM music_upgrade_queue
      WHERE (status = 'pending' AND next_attempt_at <= now())
         OR (status = 'processing' AND lease_until < now())
      ORDER BY request_count DESC, created_at
      FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE music_upgrade_queue q
    SET status = 'processing', attempts = q.attempts + 1, lease_until = now() + interval '10 minutes', updated_at = now()
    FROM candidate c WHERE q.identity_key = c.identity_key
    RETURNING q.identity_key, q.title, q.artist, q.isrc, q.spotify_id, q.duration_sec, q.attempts
  `);
  return resultRows<UpgradeJob>(result)[0] ?? null;
}

async function finishUpgradeJob(
  job: UpgradeJob,
  outcome: { status: "done" } | { status: "retry"; delayHours: number; error: string }
): Promise<void> {
  if (outcome.status === "done") {
    await getDb().execute(sql`
      UPDATE music_upgrade_queue SET status = 'done', lease_until = NULL, last_error = NULL, updated_at = now()
      WHERE identity_key = ${job.identity_key}`);
    return;
  }
  await getDb().execute(sql`
    UPDATE music_upgrade_queue SET
      status = ${job.attempts >= MAX_UPGRADE_ATTEMPTS ? "failed" : "pending"},
      next_attempt_at = now() + (${outcome.delayHours} * interval '1 hour'),
      lease_until = NULL, last_error = ${outcome.error.slice(0, 500)}, updated_at = now()
    WHERE identity_key = ${job.identity_key}`);
}

export type UpgradeOutcome =
  | { status: "done"; artist: string; title: string; source: string }
  | { status: "retry"; artist: string; title: string; error: string };

export async function processUpgradeJob(job: UpgradeJob, signal?: AbortSignal): Promise<UpgradeOutcome> {
  const { artist, title } = job;
  const request: MasterRequest = {
    artist,
    title,
    durationSec: job.duration_sec ?? undefined,
    isrc: job.isrc ?? undefined,
    spotifyId: job.spotify_id ?? undefined,
  };
  const errors: string[] = [];
  let transient = false;
  for (const source of configuredMasterSources()) {
    try {
      for (const candidate of await source.find(request, signal)) {
        try {
          await withTempDir(async (dir) => {
            const path = join(dir, "master.flac");
            await downloadCandidate(candidate.url, path, signal);
            await ingestMaster({ path, identity: request, origin: candidate, signal });
          });
          await finishUpgradeJob(job, { status: "done" });
          return { status: "done", artist, title, source: source.name };
        } catch (error) {
          if (!(error instanceof MasterRejectedError)) throw error;
          errors.push(`${source.name}/${candidate.sourceRef}: ${error.message}`);
        }
      }
    } catch (error) {
      transient = true;
      errors.push(`${source.name}: ${error instanceof Error ? error.message : "unknown"}`);
    }
  }
  const error = errors.join(" | ") || "no configured source has this recording";
  await finishUpgradeJob(job, {
    status: "retry",
    delayHours: transient ? 1 : 24 * RETRY_DAYS[Math.min(job.attempts, RETRY_DAYS.length) - 1],
    error,
  });
  return { status: "retry", artist, title, error };
}

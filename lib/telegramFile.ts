import type { Api } from "grammy";
import { UserError } from "./errors";

/** تنها بخشی از Api که برای دانلود لازم است (امکان تست بدون تلگرام) */
export type FileApi = Pick<Api, "getFile">;

export async function downloadTelegramFile(
  api: FileApi,
  fileId: string,
  maxBytes: number,
  timeoutMs = 10_000,
  timings?: { telegram_get_file_ms?: number; telegram_download_ms?: number },
  onStage?: (stage: "telegram_get_file" | "telegram_download") => void
) {
  onStage?.("telegram_get_file");
  let started = Date.now();
  let file;
  try { file = await api.getFile(fileId); } finally { if (timings) timings.telegram_get_file_ms = Date.now() - started; }
  started = Date.now();
  onStage?.("telegram_download");
  try {
    if (!file.file_path) throw new Error("telegram: no file_path");
    if ((file.file_size ?? Infinity) > maxBytes) {
      throw new UserError("📦 این فایل از حد مجاز بزرگ‌تره.");
    }

    // این URL شامل توکن ربات است: هرگز لاگ نشود
    const res = await fetch(
      `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`,
      { signal: AbortSignal.timeout(timeoutMs) }
    );
    if (!res.ok || !res.body) throw new Error(`telegram download failed (${res.status})`);

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new UserError("📦 این فایل از حد مجاز بزرگ‌تره.");

    // خواندن stream با سقف حجم (به content-length اعتماد نمی‌کنیم)
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel();
        throw new UserError("📦 این فایل از حد مجاز بزرگ‌تره.");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { if (timings) timings.telegram_download_ms = Date.now() - started; }
}

/**
 * گزارش زمان‌بندی تبدیل رسانه در یک خط JSON.
 * بدون این داده، هیچ ادعای «سریع‌تر شد» قابل اثبات نیست.
 */
export type MediaTiming = {
  kind: string;
  ok: boolean;
  totalMs: number;
  queueWaitMs?: number;
  downloadMs?: number;
  probeMs?: number;
  ffmpegMs?: number;
  thumbMs?: number;
  sendMs?: number;
  attempts?: number;
  bytes?: number;
  inputBytes?: number;
  reason?: string;
};

export function logMediaTiming(timing: MediaTiming) {
  const entry = { event: "media_conversion", at: new Date().toISOString(), ...timing };
  console.info(JSON.stringify(entry));
}

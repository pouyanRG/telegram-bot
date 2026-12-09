import { UserError } from "./errors";
import { geminiFetch, type GeminiMetrics } from "./geminiKeys";

export const TRANSCRIBE_MODEL = "gemini-3.5-transcribe";

const BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
]);

export async function transcribeAudio(audio: Buffer, mimeType: string, maxOutputTokens: number, metrics?: GeminiMetrics) {
  const res = await geminiFetch(
    TRANSCRIBE_MODEL,
    {
      contents: [
        {
          role: "user",
          parts: [
            { text: "Transcribe the audio in its original spoken language. Do not translate, summarize or answer." },
            { inlineData: { mimeType, data: audio.toString("base64") } },
          ],
        },
      ],
      generationConfig: { maxOutputTokens, audioTranscriptionConfig: { mode: "SMART", languageCodes: [] } },
    },
    30_000,
    metrics
  );

  if (res.status === 429) {
    throw new UserError("⏳ سرویس صوتی شلوغه؛\nچند دقیقه دیگه دوباره بفرست. (توکنی کم نشد)");
  }
  if (!res.ok) throw new Error(`gemini http ${res.status}`);

  const bodyStarted = Date.now();
  let json;
  try {
    json = await res.json();
  } finally {
    if (metrics) metrics.gemini_response_ms += Date.now() - bodyStarted;
  }
  const blockReason = json?.promptFeedback?.blockReason as string | undefined;
  const cand = json?.candidates?.[0];
  const finishReason = cand?.finishReason as string | undefined;

  if (blockReason || (finishReason && BLOCKED_FINISH_REASONS.has(finishReason))) {
    throw new UserError(
      "🚫 این صدا به دلیل محدودیت‌های ایمنی قابل تبدیل به متن نبود.\nتوکن برگشت."
    );
  }

  const text = ((cand?.content?.parts ?? []) as { text?: string; audioTranscription?: { text?: string } }[])
    .map((p) => p.audioTranscription?.text ?? p.text ?? "")
    .join("")
    .trim();

  return {
    text: text === "[EMPTY]" ? "" : text,
    promptTokens: json?.usageMetadata?.promptTokenCount as number | undefined,
    truncated: finishReason === "MAX_TOKENS" && text !== "" && text !== "[EMPTY]",
  };
}

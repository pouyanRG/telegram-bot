// lib/webhookRouting.ts
var HEAVY_MESSAGE_KEYS = [
  "voice",
  "audio",
  "video",
  "video_note",
  "photo",
  "document",
  "animation",
  "sticker"
];
function isHeavyUpdate(update) {
  if (update.callback_query)
    return false;
  const msg = update.message;
  if (!msg)
    return false;
  for (const key of HEAVY_MESSAGE_KEYS) {
    if (key in msg && msg[key]) {
      return key !== "sticker";
    }
  }
  return false;
}
function shouldProcessInline(update) {
  return !isHeavyUpdate(update);
}
export {
  isHeavyUpdate,
  shouldProcessInline
};

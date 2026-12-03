// The context sizes the pages offer (Settings, and a model's own settings). The server's list is in
// server/model-settings.mjs. 96K sits between 64K, which a long conversation with tools can outgrow, and 128K, whose
// memory may not fit beside the model on a 24 GB card.
export const CTX = [8192, 16384, 32768, 65536, 98304, 131072, 262144];

/** The sizes to offer: the list up to `max`, plus the saved size when it is not on the list (so the box is not empty). */
export function ctxChoices(saved = 0, max = Infinity) {
  const list = CTX.filter((c) => c <= max);
  if (saved > 0 && !list.includes(saved)) list.push(saved);
  return list.sort((a, b) => a - b);
}

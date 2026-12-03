// What the pages show about graphics cards on a computer with more than one: which card the Monitor's tiles are
// about, which cards "This computer" lists, and when a loaded model should be loaded again. No page code here, so it
// can be tested without a browser. The server side is server/cards.mjs.

const GB = 1024 ** 3;

/** The card the Monitor's tiles show: the one picked on the page if it is still there, else the server's (the model's). */
export function shownCard(stats, pickedId = '') {
  if (!stats) return null;
  return (pickedId && (stats.gpus || []).find((c) => c.id === pickedId)) || stats.gpu || null;
}

/** The cards "This computer" lists: every real one; the processor's own small chip only when there is no other. */
export function computerCards(hw) {
  const gpus = hw?.gpus || [];
  if (hw?.unified) return gpus.slice(0, 1);
  const real = gpus.filter((g) => g.vram >= 2 * GB);
  return real.length ? real : gpus;
}

/** True when a model is loaded and the card chosen for models is no longer the one it was loaded with. */
export function cardChangedSinceLoad(run, engines) {
  if (!engines || run?.status !== 'ready') return false;
  return (run.card || '') !== (engines.card || '');
}

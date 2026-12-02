// What the page says about Hearth's own version. Plain functions, no page needed: app-update.js and the tests use them.

/** What is new in a release, in the page's language (the words come from the signed update, never from the web). */
export const notesOf = (latest, lang) => (latest?.notes?.[lang]?.length ? latest.notes[lang] : latest?.notes?.en || []);

/**
 * What to show about Hearth's own version, from /api/updates: { kind, version }.
 * kind: '' (nothing), 'ready' (press Update), 'setup' (this release needs the setup program), 'unchecked' (its update
 * did not pass the check: never something to install by hand either), 'later' (its update did not download; the next
 * look tries again), 'failed' (the update was installed but did not start; Hearth runs the version before).
 */
export function updateView(app) {
  if (!app?.packaged) return { kind: '', version: '' };
  const l = app.latest;
  if (app.failed && (!l || l.version === app.failed)) return { kind: 'failed', version: app.failed };
  if (!l) return { kind: '', version: '' };
  if (l.ready && app.canRestart) return { kind: 'ready', version: l.version };
  if (l.installer || l.ready) return { kind: 'setup', version: l.version };
  if (l.refused) return { kind: 'unchecked', version: l.version };
  return { kind: 'later', version: l.version };
}

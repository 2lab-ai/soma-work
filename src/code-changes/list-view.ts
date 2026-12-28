import type { ChangedFile, CodeChangesDoc } from './types';

/** The document without patches — the list answer (.prd/27 §6). */
export function listView(doc: CodeChangesDoc): CodeChangesDoc {
  const strip = (files: ChangedFile[]) => files.map(({ patch: _p, ...rest }) => rest);
  return {
    ...doc,
    checkouts: doc.checkouts.map((c) => ({
      ...c,
      uncommitted: { ...c.uncommitted, files: strip(c.uncommitted.files) },
      committed: { ...c.committed, files: strip(c.committed.files) },
    })),
    prs: doc.prs.map((p) => ({ ...p, files: strip(p.files) })),
    counted: { commits: [] },
  };
}

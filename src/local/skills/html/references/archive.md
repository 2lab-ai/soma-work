# The publish archive

How `server/serve.mjs` (Step 7) keeps pages. Read it when its JSON carries a `note` or
`migrationErrors`, when a published page is missing, or before changing where pages are
kept.

**Serve root = archive.** The root resolves in this order (first hit wins):
`SOMA_HTML_SERVE_ROOT` env override → `$XDG_DATA_HOME/soma-html-serve` →
`~/.local/share/soma-html-serve` (the default on macOS and Linux) → the
legacy `/tmp/soma-html-serve` only when no home directory is resolvable.
Never point the root at a system temp directory yourself: OS temp cleanup
deletes every published artifact — a week of reports once vanished this way
and had to be reconstructed from session transcripts. Archive policy:
artifacts are timestamped by the Step 4 filename, retained indefinitely
(no auto-pruning), and listable at the daemon's `/` index newest-first;
reclaiming disk is a human decision, not the server's.

**Migration & mixed versions** (automatic): every publish and daemon start
sweeps regular files still in the legacy `/tmp` root into the durable
archive (existing names are never overwritten; symlinks are never followed).
Sweep failures don't block publishing but are surfaced on stderr and as a
`migrationErrors` count in the JSON — a silent sweep is not assumed to have
worked. The printed link is **verified with a real HTTP 200 before it is
handed out**: if an older daemon is still serving a different root, publish
places a compat copy, verifies, and marks the JSON with a `note`; if the old
daemon can't be verified, publish starts a fresh daemon on the next free
port instead of printing a dead link. (Old publishers meeting a new daemon
read its health reply as foreign and self-heal onto another port — accepted
port drift, never a silent 404.) Re-publishing the same filename refreshes
that artifact in place and keeps the bytes it replaces in the name's own
namespace, `.versions/<name>/v<N><ext>` (served at
`/.versions/<name>/v<N><ext>`; the JSON says `version` and `archived`; the
same bytes keep nothing and say `unchanged`) — a name keeps its newest 10
earlier versions.

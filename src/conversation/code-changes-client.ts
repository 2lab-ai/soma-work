/**
 * 변경점 tab (.prd/26 §4, #1296) — the detail card's view of what the session did to code, and the full-screen file viewer.
 *
 *   tab     summary line · scope chips (전체 · 커밋 안 함 · 커밋함 · PR · 머지됨) · the session's PRs (a row = that PR as the
 *           scope) · repo → directory → file tree (single-child directory chains folded, every row with its +/−)
 *   viewer  two modes (.prd/28 §4): beside a docked detail card with room on its left, a panel where the board is
 *           (not modal — the card's tree picks the file); else a modal <dialog> over the whole page: the same tree on the left (the shown file marked), the file's layers on
 *           the right — each a block of hunks with old and new line numbers, like a GitHub PR
 *
 *   status  what the tab says of the read itself (.prd/49 §2): under way — for how long, at which step, waiting for
 *           what — or done, or failed; above the last list read, or above a skeleton while there is none
 *
 * Data: GET /api/dashboard/session/:cid/changes (list, no patches; ?refresh=start begins a read and answers at once),
 * …/changes/progress (how far that read is) and …/changes/file?repo=&path= (one file's layers).
 * RN-7 (#1538) — a node card's tab is the same tab: its node's checkouts in the same document. An offline node is said
 * ("노드 오프라인" — over the last read, or instead of "no changes yet"), and for the card's owner and admins
 * (`node.files`) a checkout layer offers the file's content as it is on the node (…/changes/node-file?path=), escaped.
 * Every string from the server is escaped here (chgEsc). The pure functions (chgFilesOf, chgTree, chgCounts,
 * chgHunkRows, chgSummaryText) take no DOM and are what the tests load.
 *
 * Client script: String.raw, no template substitutions and no backticks (ships byte for byte). Korean strings have
 * en-page.json entries (#771).
 */

export const CODE_CHANGES_JS = String.raw`
// ── 변경점 (.prd/26 §4) ──
var CHG_LAYERS = ['uncommitted', 'committed', 'pr', 'merged'];
var CHG_LAYER_LABEL = { uncommitted: '커밋 안 함', committed: '커밋함', pr: 'PR', merged: '머지됨', closed: '닫힘' };
var CHG_PR_STATE = { open: '열림', draft: '초안', merged: '머지됨', closed: '닫힘' };
var CHG_STATUS_MARK = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
var CHG_STATUS_TITLE = { added: '추가된 파일', modified: '수정된 파일', deleted: '삭제된 파일', renamed: '이름이 바뀐 파일' };
var CHG_EMPTY = '아직 변경 기록이 없습니다';
// A server on an older build still answers 403 to anyone but the owner and admins (this build: whoever sees the card).
var CHG_DENIED = '이 작업의 변경점은 볼 수 없어요';
var CHG_FAILED = '변경점을 불러오지 못했어요';
// #1533 (R21) — a node card: its checkouts are on its node. The server's 409 says it (in the reader's language).
var CHG_NODE_CARD = '노드 카드에서는 아직 지원 안 함';
// RN-7 — a node card's node is not online: the last read stands, said so (never "no changes yet").
var CHG_NODE_OFFLINE = '노드 오프라인';
var CHG_NODE_FILE = '노드의 파일 보기';
var CHG_NODE_FILE_HEAD = '노드의 파일';
var CHG_NODE_FILE_BINARY = '바이너리 파일 — 내용을 보여 주지 않습니다';
var CHG_NODE_FILE_FAILED = '노드의 파일을 불러오지 못했어요';
var CHG_LOADING = '불러오는 중…';
var CHG_SCOPE_ALL = '전체';
var CHG_REFRESH = '새로 고침';
var CHG_REPOS = '레포 수';
var CHG_FILES = '파일 수';
var CHG_FILE_LIST = '바뀐 파일';
var CHG_AS_OF = ' 기준';
// .prd/49 §2 — what the tab says about the read itself: under way (the step, its time, what it waits for), done, failed.
var CHG_READING = '읽는 중';
var CHG_READ = '다 읽음';
var CHG_READ_FAILED = '끝까지 읽지 못했어요';
var CHG_READ_PART = '다 읽지는 못했어요';
var CHG_MISSED_SHOWN = 5;
var CHG_STORED = '저장된 기록';
var CHG_KEPT = '아래는 전에 읽은 기록이에요';
var CHG_RETRY = '다시 읽기';
var CHG_ASKING = '서버 답을 기다리고 있어요';
var CHG_SLOWEST = '가장 오래 걸린 단계';
var CHG_STEPS_LABEL = '읽은 단계';
var CHG_STEP = { queue: '순서 기다림', scan: '저장소 찾기', pr: 'PR 확인', checkout: '폴더 읽기' };
var CHG_STEP_WHY = { queue: '다른 세션을 먼저 읽고 있어요', scan: '세션 폴더에서 git 저장소를 찾고 있어요', pr: 'GitHub 답을 기다리고 있어요', checkout: 'git으로 바뀐 파일을 비교하고 있어요' };
var CHG_STEP_FAILED = '실패';
var CHG_PR_SILENT = 'GitHub이 내주지 않음';
var CHG_AHEAD = '앞에 ';
var CHG_AHEAD_UNIT = '개';
var CHG_MORE = '외 ';
var CHG_SECONDS = '초';
var CHG_MINUTES = '분 ';
var CHG_PRS = 'PR';
// .prd/29 — the session's issue tree (in place of the PR list).
var CHG_ITREE = '이슈 · PR';
var CHG_INTERNAL = '내부';
var CHG_FOLD = '접기';
var CHG_UNFOLD = '펼치기';
var CHG_NO_FILES = '이 범위에 바뀐 파일이 없습니다';
// A PR neither GitHub (a private repository the host's token cannot read) nor a session checkout could give.
var CHG_UNREAD = '읽지 못함';
var CHG_UNREAD_WHY = 'GitHub이 이 PR을 내주지 않았고(비공개 레포라 호스트 토큰에 권한이 없거나, 없는 PR이거나, 일시적 실패), 세션 폴더의 클론에서도 이 세션이 한 머지를 찾지 못해 파일을 보여 줄 수 없어요';
var CHG_LOCAL_WHY = 'GitHub이 내주지 않은 PR이라 세션 폴더 클론의 머지 커밋에서 읽은 변경입니다';
var CHG_BINARY = '바이너리 파일 — 줄 단위 변경을 보여 주지 않습니다';
var CHG_TOO_BIG = '변경이 너무 커서 여기에 다 보여 주지 않습니다';
var CHG_OPEN_GITHUB = 'GitHub에서 보기';
var CHG_CLOSE = '닫기';
var CHG_PREV = '이전 파일';
var CHG_NEXT = '다음 파일';
var CHG_TREE_TOGGLE = '파일 목록';
var CHG_FULL = '전체 화면';
var CHG_TO_PANEL = '패널로';
// .prd/28 §4 — the panel needs 640px beside the card (left of it, or right of it when it docks on the left) (two line-number columns and the code); the card docks from 840px.
var CHG_PANEL_MIN = 640;
var CHG_DOCK_AT = 840;
var CHG_PREF_KEY = 'soma-chg-viewer';
var CHG_SKIPPED = {
  'repo-config-runs-commands': '저장소 설정이 명령을 실행하게 되어 있어 이 체크아웃은 읽지 않았습니다',
  'repo-alternates': '다른 저장소의 객체를 빌려 쓰는 체크아웃이라 읽지 않았습니다',
  'repo-links-outside': '저장소 폴더 안에 심볼릭 링크가 있어 이 체크아웃은 읽지 않았습니다',
  'too-many-files': '추적 파일이 너무 많아 커밋 안 한 변경을 읽지 않았습니다',
  'git-config-unreadable': '저장소 설정을 읽지 못해 이 체크아웃은 읽지 않았습니다',
  'git-diff-failed': '커밋 안 한 변경을 읽지 못했습니다',
  'repo-changed-during-read': '읽는 동안 저장소 폴더가 바뀌어 이번 읽기는 버렸습니다 — 마지막으로 읽은 변경입니다',
  'git-failed': 'git이 응답하지 않아 이번에는 읽지 못했습니다 — 마지막으로 읽은 변경입니다',
};
// The committed layer's own reasons (the uncommitted note names the checkout-wide ones).
var CHG_SKIPPED_COMMITTED = {
  'git-diff-failed': '커밋한 변경을 이번에 읽지 못했습니다 — 마지막으로 읽은 변경입니다',
};
var CHG_FILE_FAILED = '이 파일의 변경을 불러오지 못했어요';
var CHG_MODE = '실행 권한이 바뀜';
var CHG_NO_CONTENT = '내용 변경 없음';
var CHG_RENAMED_FROM = '이전 이름';

var _chg = { cid: '', doc: null, state: 'idle', scope: 'all', closed: Object.create(null), files: Object.create(null), viewer: null, gen: 0, treeClosed: Object.create(null), treeHidden: false, treeSig: '', node: null };
// How often the progress of a read under way is asked for, and how often its times are drawn again.
var CHG_WATCH_MS = 400;
var CHG_TICK_MS = 200;
var CHG_ASK_QUIET_MS = 300;
// An answer that has not come by then is not coming: said so, and asked again (the progress) or offered to be (the list).
var CHG_POLL_LIMIT_MS = 10000;
var CHG_LIST_LIMIT_MS = 20000;
var _chgTick = null;
// RN-7 (review R1 of #1611, F6) — the node file answer the view waits for: each ask, and each repaint of its box, moves
// it on, so an answer for a file the reader has left never paints over the one now chosen.
var _chgNodeSeq = 0;
// Closes the viewer makes itself to change mode: their close events (queued in a browser, at once in a test DOM) skip the clean-up.
var _chgSkipClose = 0;

function chgEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function chgNum(v) {
  var n = Number(v);
  return isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function chgPrLayer(p) {
  return p.state === 'merged' ? 'merged' : p.state === 'closed' ? 'closed' : 'pr';
}

// Pure: the files a scope shows, one row per repo + path, oldest layer's status first (a file a merged PR added and the
// working tree changed again is still "added"), +/− summed over its layers, the layers it is in.
// scope: 'all' | a layer | 'pr:<id>' (one PR — closed ones only this way).
function chgFilesOf(doc, scope) {
  var rows = Object.create(null);
  var add = function(repo, f, layer) {
    if (!f || !f.path) return;
    var key = repo + '\n' + f.path;
    var r = rows[key];
    if (!r) r = rows[key] = { repo: repo, path: String(f.path), status: f.status || 'modified', oldPath: f.oldPath || '', additions: 0, deletions: 0, layers: [] };
    r.additions += chgNum(f.additions);
    r.deletions += chgNum(f.deletions);
    if (r.layers.indexOf(layer) < 0) r.layers.push(layer);
  };
  var prs = (doc && doc.prs) || [];
  var checkouts = (doc && doc.checkouts) || [];
  var want = function(layer) { return scope === 'all' || scope === layer; };
  // Oldest first: merged, open PRs, committed, uncommitted — the first one fixes the row's status.
  for (var i = prs.length - 1; i >= 0; i--) {
    var p = prs[i];
    var pl = chgPrLayer(p);
    var take = scope === 'pr:' + p.id || (pl !== 'closed' && want(pl));
    if (take && pl === 'merged') (p.files || []).forEach(function(f) { add(p.repo, f, 'merged'); });
  }
  for (var j = prs.length - 1; j >= 0; j--) {
    var q = prs[j];
    var ql = chgPrLayer(q);
    var takeq = scope === 'pr:' + q.id || (ql !== 'closed' && want(ql));
    if (takeq && ql !== 'merged') (q.files || []).forEach(function(f) { add(q.repo, f, ql); });
  }
  if (want('committed')) checkouts.forEach(function(c) { ((c.committed && c.committed.files) || []).forEach(function(f) { add(c.repo, f, 'committed'); }); });
  if (want('uncommitted')) checkouts.forEach(function(c) { ((c.uncommitted && c.uncommitted.files) || []).forEach(function(f) { add(c.repo, f, 'uncommitted'); }); });
  return Object.keys(rows).map(function(k) { return rows[k]; }).sort(function(a, b) {
    return a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

// Pure: how many files each scope chip counts.
function chgCounts(doc) {
  var out = { all: chgFilesOf(doc, 'all').length };
  CHG_LAYERS.forEach(function(l) { out[l] = chgFilesOf(doc, l).length; });
  return out;
}

// Pure: files → repo → directory → file nodes. A directory with one child directory and no file is folded into it
// ('src/conversation'). Every node carries its +/− and file count; key is stable across paints (the open state).
function chgTree(files) {
  var repos = [];
  // Maps without a prototype: a folder may be called constructor or __proto__.
  var byRepo = Object.create(null);
  files.forEach(function(f) {
    var r = byRepo[f.repo];
    if (!r) {
      r = byRepo[f.repo] = { type: 'repo', name: f.repo, key: 'r:' + f.repo, children: [], dirs: Object.create(null), additions: 0, deletions: 0, count: 0 };
      repos.push(r);
    }
    var parts = f.path.split('/');
    var node = r;
    var key = r.key;
    for (var i = 0; i < parts.length - 1; i++) {
      key = key + '/' + parts[i];
      var d = node.dirs[parts[i]];
      if (!d) {
        d = node.dirs[parts[i]] = { type: 'dir', name: parts[i], key: key, children: [], dirs: Object.create(null), additions: 0, deletions: 0, count: 0 };
        node.children.push(d);
      }
      node = d;
    }
    node.children.push({ type: 'file', name: parts[parts.length - 1], key: 'f:' + f.repo + '\n' + f.path, file: f });
  });
  var finish = function(node) {
    var adds = 0;
    var dels = 0;
    var count = 0;
    node.children = node.children.map(function(c) {
      if (c.type === 'file') {
        adds += c.file.additions;
        dels += c.file.deletions;
        count += 1;
        return c;
      }
      finish(c);
      while (c.children.length === 1 && c.children[0].type === 'dir') {
        var only = c.children[0];
        c = { type: 'dir', name: c.name + '/' + only.name, key: only.key, children: only.children, additions: only.additions, deletions: only.deletions, count: only.count };
      }
      adds += c.additions;
      dels += c.deletions;
      count += c.count;
      return c;
    });
    node.children.sort(function(a, b) {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    delete node.dirs;
    node.additions = adds;
    node.deletions = dels;
    node.count = count;
  };
  repos.forEach(finish);
  return repos;
}

// Pure: a unified patch → rows with old and new line numbers. type: hunk | ctx | add | del | note.
function chgHunkRows(patch) {
  var rows = [];
  var a = 0;
  var b = 0;
  var lines = String(patch || '').split('\n');
  // A patch ending in a newline is no extra empty line.
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.forEach(function(line) {
    var m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (m) {
      a = Number(m[1]);
      b = Number(m[2]);
      rows.push({ type: 'hunk', old: '', nu: '', text: line });
      return;
    }
    var c = line.charAt(0);
    if (c === '+') rows.push({ type: 'add', old: '', nu: b++, text: line.slice(1) });
    else if (c === '-') rows.push({ type: 'del', old: a++, nu: '', text: line.slice(1) });
    else if (c === '\\') rows.push({ type: 'note', old: '', nu: '', text: line.slice(1).trim() });
    else if (rows.length) rows.push({ type: 'ctx', old: a++, nu: b++, text: line.charAt(0) === ' ' ? line.slice(1) : line });
  });
  return rows;
}

function chgTime(ms) {
  var d = new Date(Number(ms) || 0);
  if (!isFinite(d.getTime()) || !ms) return '';
  var p = function(n) { return (n < 10 ? '0' : '') + n; };
  return p(d.getHours()) + ':' + p(d.getMinutes());
}
function chgDelta(a, d) {
  return '<span class="chg-add">+' + chgNum(a) + '</span> <span class="chg-del">−' + chgNum(d) + '</span>';
}

// Pure: the summary line's parts — repos, files, +/−.
function chgSummaryText(doc) {
  var files = chgFilesOf(doc, 'all');
  var repos = {};
  var adds = 0;
  var dels = 0;
  files.forEach(function(f) { repos[f.repo] = 1; adds += f.additions; dels += f.deletions; });
  return { repos: Object.keys(repos).length, files: files.length, additions: adds, deletions: dels };
}

function chgEl() { return document.getElementById('panel-changes'); }

// The tab opened (or the panel's conversation changed): one request answers the stored list at once and starts a fresh
// read of a live session (.prd/49 D1); what that read does is watched until it ends. An answer for a conversation the
// panel left is dropped.
function chgOpen(cid) {
  if (!cid) { _chg = chgFresh('', 'idle'); chgPaint(); return; }
  if (_chg.cid !== cid) {
    // Another session's card: a viewer still open shows the last one's file — it closes (.prd/28 §4).
    chgCloseViewer();
    _chg = chgFresh(cid, 'loading');
  }
  chgLoad(cid, 'start');
}
// The card opened (.prd/49 D1): its stored list is fetched now, so that the tab draws it the moment it is pressed,
// however far the server is. Nothing is read anew for it, and nothing is drawn before the tab shows.
function chgReady(cid) {
  if (!cid || _chg.cid === cid) return;
  chgCloseViewer();
  _chg = chgFresh(cid, 'loading');
  chgLoad(cid, '');
}
function chgFresh(cid, state) {
  return { cid: cid, doc: null, state: state, scope: 'all', closed: Object.create(null), files: Object.create(null), viewer: null, gen: _chg.gen + 1, treeClosed: Object.create(null), treeHidden: false, treeSig: '', node: null, run: null, skew: 0, live: false, askedAt: 0, lost: false, watch: null, seq: 0, heard: 0 };
}
// One GET, read by read(response) — or a failure once ms have gone by without all of it.
function chgGet(url, ms, read) {
  var ctl = new AbortController();
  var timer = null;
  var late = new Promise(function(_, fail) {
    timer = setTimeout(function() { fail(new Error('no answer')); ctl.abort(); }, ms);
  });
  return Promise.race([fetch(url, { credentials: 'same-origin', signal: ctl.signal }).then(read), late])
    .finally(function() { clearTimeout(timer); });
}
// Answers can land in any order: what one says of the read counts only when none asked after it has been heard.
function chgHeard(c, seq) {
  if (seq < c.heard) return false;
  c.heard = seq;
  return true;
}
// ask: 'start' (a read, unless one has just ended), 'force' (the button: a read), '' (the stored list alone).
function chgLoad(cid, ask) {
  var gen = _chg.gen;
  var seq = ++_chg.seq;
  var url = '/api/dashboard/session/' + encodeURIComponent(cid) + '/changes' + (ask ? '?refresh=' + ask : '');
  if (ask) {
    if (!chgRunning(_chg.run)) { _chg.askedAt = Date.now(); _chg.lost = false; }
    chgPaint();
  }
  return chgGet(url, CHG_LIST_LIMIT_MS, function(r) {
      if (r.status === 403) return { denied: true };
      if (r.status === 409) {
        return r.json().then(function(b) {
          if (b && b.code === 'node_card_unsupported') return { nodeCard: String(b.error || CHG_NODE_CARD) };
          throw new Error('HTTP 409');
        });
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(body) {
      if (gen !== _chg.gen || _chg.cid !== cid) return;
      var newest = chgHeard(_chg, seq);
      if (newest && ask) _chg.askedAt = 0;
      if (newest) _chg.lost = false;
      if (body && body.denied) { _chg.state = 'denied'; chgPaint(); return; }
      if (body && body.nodeCard) { _chg.state = 'node'; _chg.note = body.nodeCard; _chg.doc = null; chgPaint(); return; }
      if (newest && ask) _chg.live = !!(body && body.live);
      if (newest) chgTakeRun(body && body.progress, body && body.now);
      // RN-7 — a node card's answer says whether its node is offline and whether this viewer reads its files. (A plain
      // read of the list does not ask the node: what the last ask said stands.)
      if (ask || !_chg.node) _chg.node = (body && body.node) || null;
      var doc = (body && body.doc) || null;
      _chg.state = 'ok';
      // No document (not collected yet) never clears one that is shown, and two answers of one conversation can land in
      // either order: an older collect never replaces a newer one.
      if (!doc || (_chg.doc && Number(doc.updatedAt) <= Number(_chg.doc.updatedAt))) { chgPaint(); return; }
      _chg.files = Object.create(null);
      _chg.doc = doc;
      chgPaint();
      if (_chg.viewer) chgViewerPaint();
    })
    .catch(function() {
      if (gen !== _chg.gen || _chg.cid !== cid || !chgHeard(_chg, seq)) return;
      if (ask) _chg.askedAt = 0;
      _chg.lost = true;
      // The read may have ended with this list as its result: asked again how far it is, and then for the list.
      if (chgRunning(_chg.run)) chgWatch();
      if (!_chg.doc) _chg.state = 'error';
      chgPaint();
    });
}

// ── The read itself (.prd/49 §2) ──
function chgRunning(run) { return !!run && (run.state === 'queued' || run.state === 'running'); }
// The server's word on the read, with its clock (skew): the times shown are this page's.
function chgTakeRun(run, now) {
  _chg.run = run || null;
  _chg.skew = now ? Number(now) - Date.now() : 0;
  if (chgRunning(_chg.run)) chgWatch();
}
// The section is on screen: its nodes go when another tab shows (psecClear).
function chgShown() {
  var el = chgEl();
  return !!el && !!el._chgHtml;
}
// Ask how far the read is, until it ends — then the list is read again, with what it found.
function chgWatch() {
  if (_chg.watch) return;
  var mine = _chg;
  mine.watch = setTimeout(function() {
    mine.watch = null;
    if (mine !== _chg || !chgRunning(mine.run) || !chgShown()) return;
    if (document.hidden) { chgWatch(); return; }
    var seq = ++mine.seq;
    chgGet('/api/dashboard/session/' + encodeURIComponent(mine.cid) + '/changes/progress', CHG_POLL_LIMIT_MS, function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
      .then(function(b) {
        if (mine !== _chg) return;
        // A list asked for after it has answered already: that one's word stands.
        if (!chgHeard(mine, seq)) { if (chgRunning(mine.run)) chgWatch(); return; }
        mine.lost = false;
        if (!chgRunning(b && b.progress)) return chgLoad(mine.cid, '');
        chgTakeRun(b.progress, b.now);
        chgPaintStatus();
      })
      .catch(function() {
        // The server does not answer (a restart, the network): said so, and asked again.
        if (mine !== _chg) return;
        // An answer that was asked for later is here already: that one stands.
        if (!chgHeard(mine, seq)) { if (chgRunning(mine.run)) chgWatch(); return; }
        mine.lost = true;
        chgWatch();
        chgPaintStatus();
      });
  }, CHG_WATCH_MS);
}
// Pure: a length of time — 0.4초, 42초, 1분 20초.
function chgSpan(ms) {
  var s = Math.max(0, Number(ms) || 0) / 1000;
  if (s < 10) return (Math.floor(s * 10) / 10).toFixed(1) + CHG_SECONDS;
  if (s < 60) return Math.floor(s) + CHG_SECONDS;
  return Math.floor(s / 60) + CHG_MINUTES + Math.floor(s % 60) + CHG_SECONDS;
}
// Pure: what the tab says of the read, from its state (c) and the time: kind = running · done · partial (done, but not
// everything) · failed · lost · stored (no live session behind it), or '' (nothing to say: nothing was ever read here).
function chgStatusOf(c, now) {
  var run = c.run;
  var at = now + (c.skew || 0);
  if (chgRunning(run)) return { kind: 'running', ms: at - run.startedAt, steps: chgStepsOf(run, at), lost: !!c.lost };
  // Asked, not answered yet: said at once where there is no list; one already shown keeps its own word for the moment a
  // normal answer takes.
  if (c.askedAt && (!c.doc || now - c.askedAt >= CHG_ASK_QUIET_MS)) return { kind: 'running', ms: now - c.askedAt, steps: [] };
  if (c.lost) return { kind: 'lost' };
  // The last read of a session that has ended says nothing of what can be read now — but a node that is off does.
  if (run && !c.live && run.reason !== 'node-offline') run = null;
  if (run && run.state === 'failed') return { kind: 'failed', reason: run.reason || '', steps: chgStepsOf(run, at) };
  if (run && run.state === 'done') return { kind: run.missed && run.missed.length ? 'partial' : 'done', missed: run.missed || [], ms: run.endedAt - run.startedAt, steps: chgStepsOf(run, at) };
  return { kind: c.doc ? 'stored' : '' };
}
// Pure: a run's steps with their lengths — those still open first, then the longest.
function chgStepsOf(run, at) {
  return (run.steps || []).map(function(s) {
    var open = s.endedAt === undefined || s.endedAt === null;
    return { kind: s.kind, target: s.target || '', open: open, ms: Math.max(0, (open ? at : s.endedAt) - s.startedAt), files: s.files, failed: !!s.failed, ahead: s.kind === 'queue' ? run.ahead : 0 };
  }).sort(function(a, b) { return a.open !== b.open ? (a.open ? -1 : 1) : b.ms - a.ms; });
}
function chgStepName(s) { return (CHG_STEP[s.kind] || s.kind) + (s.target ? ' ' + s.target : ''); }
function chgStepHtml(s) {
  var note = s.open
    ? (CHG_STEP_WHY[s.kind] || '') + (s.ahead ? ' (' + CHG_AHEAD + chgNum(s.ahead) + CHG_AHEAD_UNIT + ')' : '')
    : s.failed ? (s.kind === 'pr' ? CHG_PR_SILENT : CHG_STEP_FAILED) : s.files === undefined || s.files === null ? '' : CHG_FILES + ' ' + chgNum(s.files);
  return '<li class="chg-step' + (s.open ? ' is-open' : s.failed ? ' is-failed' : '') + '"><span class="chg-step-name">' + chgEsc(chgStepName(s)) + '</span>' +
    '<span class="chg-step-t">' + chgEsc(chgSpan(s.ms)) + '</span>' + (note ? '<span class="chg-step-why">' + chgEsc(note) + '</span>' : '') + '</li>';
}
function chgStepsHtml(steps, max) {
  var more = steps.length - max;
  return '<ul class="chg-steps">' + steps.slice(0, max).map(chgStepHtml).join('') +
    (more > 0 ? '<li class="chg-step">' + chgEsc(CHG_MORE + more + CHG_AHEAD_UNIT) + '</li>' : '') + '</ul>';
}
// Pure: the status as HTML; at: the time of the record shown ('' = none).
function chgStatusHtml(st, at, offline) {
  var asOf = at ? at + CHG_AS_OF : '';
  var line = function(parts) { return parts.filter(Boolean).map(chgEsc).join(' · '); };
  if (st.kind === 'running') {
    return '<div class="chg-line"><span class="ui-spinner is-sm" aria-hidden="true"></span><b>' + chgEsc(CHG_READING) + '</b> <span class="chg-num">' + chgEsc(chgSpan(st.ms)) + '</span>' +
      (st.lost || (!st.steps.length && st.ms >= 1000) ? ' <span class="chg-muted">' + chgEsc(CHG_ASKING) + '</span>' : '') +
      (asOf ? ' <span class="chg-muted">' + line([CHG_KEPT, asOf]) + '</span>' : '') + '</div>' +
      (st.steps.length ? chgStepsHtml(st.steps, 6) : '');
  }
  if (st.kind === 'lost') return '<div class="chg-line is-failed"><b>' + chgEsc(CHG_FAILED) + '</b>' + (asOf ? ' <span class="chg-muted">' + line([CHG_KEPT, asOf]) + '</span>' : '') + '</div>';
  if (st.kind === 'failed') {
    var bad = st.steps.filter(function(s) { return s.failed; })[0];
    var why = st.reason === 'node-offline' ? CHG_NODE_OFFLINE : bad ? chgStepName(bad) + ' ' + CHG_STEP_FAILED : '';
    return '<div class="chg-line is-failed"><b>' + chgEsc(CHG_READ_FAILED) + '</b>' + (why ? ' <span>' + chgEsc(why) + '</span>' : '') + (asOf ? ' <span class="chg-muted">' + line([CHG_KEPT, asOf]) + '</span>' : '') + '</div>';
  }
  if (st.kind === 'partial' && !offline) {
    var more = st.missed.length - CHG_MISSED_SHOWN;
    var names = st.missed.slice(0, CHG_MISSED_SHOWN).concat(more > 0 ? [CHG_MORE + more + CHG_AHEAD_UNIT] : []).join(', ');
    return '<details class="chg-line is-failed"><summary><b>' + chgEsc(CHG_READ_PART) + '</b> <span>' + chgEsc(names) + '</span> <span class="chg-muted">' + line([chgSpan(st.ms), asOf]) + '</span></summary>' +
      (st.steps.length ? '<div class="chg-h">' + chgEsc(CHG_STEPS_LABEL) + '</div>' + chgStepsHtml(st.steps, 50) : '') + '</details>';
  }
  if (st.kind === 'done' && !offline) {
    var slow = st.ms >= 3000 && st.steps[0] ? CHG_SLOWEST + ': ' + chgStepName(st.steps[0]) + ' ' + chgSpan(st.steps[0].ms) : '';
    return '<details class="chg-line"><summary><b>' + chgEsc(CHG_READ) + '</b> <span class="chg-muted">' + line([chgSpan(st.ms), asOf, slow]) + '</span></summary>' +
      (st.steps.length ? '<div class="chg-h">' + chgEsc(CHG_STEPS_LABEL) + '</div>' + chgStepsHtml(st.steps, 50) : '') + '</details>';
  }
  return asOf ? '<div class="chg-line"><b>' + chgEsc(CHG_STORED) + '</b> <span class="chg-muted">' + chgEsc(asOf) + '</span></div>' : '';
}
// The status line alone: its times move while a read is under way, the list below it does not. A read that starts or
// ends changes what stands under it (the skeleton, the empty note): the whole tab is drawn.
function chgPaintStatus() {
  if (_chgTick) { clearTimeout(_chgTick); _chgTick = null; }
  var box = document.getElementById('chg-status');
  if (!box) return;
  var st = chgStatusOf(_chg, Date.now());
  var text = box.querySelector('.chg-status-text');
  var html = chgStatusHtml(st, chgTime(_chg.doc && _chg.doc.updatedAt), !!chgNodeOffline());
  if (text && text._html !== html) { text._html = html; text.innerHTML = html; }
  box.setAttribute('data-state', st.kind || 'none');
  // Something to press: nothing to read again while a read runs, or where no live session (or no right) is behind it.
  var bad = st.kind === 'failed' || st.kind === 'lost' || st.kind === 'partial';
  var again = bad || (st.kind !== 'running' && (_chg.live || !!chgNodeOffline()));
  var btn = box.querySelector('.chg-refresh');
  if (btn) {
    btn.hidden = !again;
    var label = bad ? CHG_RETRY : CHG_REFRESH;
    if (btn.textContent !== label) btn.textContent = label;
  }
  box.setAttribute('aria-busy', st.kind === 'running' ? 'true' : 'false');
  if (st.kind === 'running' || _chg.askedAt) _chgTick = setTimeout(function() { _chgTick = null; if (chgShown()) chgPaintStatus(); }, CHG_TICK_MS);
}
// How the last read ended is on screen: said by an answer that was asked for after the one numbered from.
function chgSays(cid, from) {
  return _chg.cid === cid && chgShown() && _chg.heard > from && !_chg.askedAt && !_chg.lost && !chgRunning(_chg.run);
}
// No list yet: its shape, still, for as long as one may come.
function chgSkeletonHtml() {
  var row = function(w, i) { return '<div class="ui-skeleton is-line" style="width:' + w + '%;--i:' + i + '"></div>'; };
  return '<div class="chg-skel" aria-hidden="true">' + row(38, 0) + row(72, 1) + row(64, 2) + row(80, 3) + row(56, 4) + '</div>';
}
// A card push says the session's changes moved (codeChangesAt): read the stored list again.
function chgNoteCard(cid, at) {
  if (!cid || cid !== _chg.cid || !at || _chg.state === 'denied' || _chg.state === 'node') return;
  if (_chg.doc && Number(at) <= Number(_chg.doc.updatedAt)) return;
  chgLoad(cid, '');
}

function chgScopeChips(doc) {
  var counts = chgCounts(doc);
  var chips = [{ id: 'all', label: CHG_SCOPE_ALL, n: counts.all }];
  CHG_LAYERS.forEach(function(l) { chips.push({ id: l, label: CHG_LAYER_LABEL[l], n: counts[l] }); });
  return '<div class="chg-scopes" role="group" aria-label="' + chgEsc(CHG_FILE_LIST) + '">' + chips.map(function(c) {
    var on = _chg.scope === c.id;
    var off = c.n === 0 && c.id !== 'all';
    return '<button type="button" class="chg-chip' + (on ? ' on' : '') + '" data-chg-scope="' + chgEsc(c.id) + '"' + (off ? ' disabled' : '') + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + chgEsc(c.label) + ' <b>' + c.n + '</b></button>';
  }).join('') + '</div>';
}
// .prd/29 — the open card's issue tree (its session's, on the board's card data): null when the page has none.
function chgIssueTreeView() {
  var s = typeof _sessionCache !== 'undefined' && typeof panelSessionKey !== 'undefined' && panelSessionKey ? _sessionCache[panelSessionKey] : null;
  return s && s.issueTree && Array.isArray(s.issueTree.nodes) ? s.issueTree : null;
}
// As the host's node id (issueTreeNodeId): www.github.com is github.com, the scheme's default port is no port.
function chgCanonUrl(u) {
  return String(u || '').toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '')
    .replace(/^(https?:\/\/)www\.github\.com(?=[:/]|$)/, '$1github.com')
    .replace(/^(https:\/\/[^/:]+):443(?=\/|$)/, '$1').replace(/^(http:\/\/[^/:]+):80(?=\/|$)/, '$1');
}
// Pure: the tree's roots — the session's issue tree with each PR's collected numbers. A collected PR the tree does not
// have (a session from before the tree) sits under the representative issue (the first external root issue, else the
// first root issue); with no tree at all, under one stand-in issue for the session.
function chgIssueForest(view, doc) {
  var prs = (doc && doc.prs) || [];
  var byUrl = Object.create(null);
  prs.forEach(function(p) { byUrl[chgCanonUrl(p.url)] = p; });
  var items = ((view && view.nodes) || []).map(function(n) {
    return { node: n, pr: n.kind === 'pr' ? byUrl[chgCanonUrl(n.url)] || null : null, children: [] };
  });
  var byId = Object.create(null);
  items.forEach(function(it) { byId[it.node.id] = it; });
  var roots = [];
  items.forEach(function(it) {
    var parent = it.node.parent && byId[it.node.parent];
    if (parent && parent !== it) parent.children.push(it);
    else roots.push(it);
  });
  var listed = Object.create(null);
  items.forEach(function(it) { if (it.pr) listed[it.pr.id] = true; });
  var stray = prs.filter(function(p) { return !listed[p.id]; });
  if (stray.length) {
    var issues = roots.filter(function(it) { return it.node.kind === 'issue'; });
    var rep = issues.filter(function(it) { return it.node.source !== 'internal'; })[0] || issues[0];
    if (!rep) {
      rep = { node: { id: 'session', kind: 'issue', source: 'internal' }, pr: null, children: [] };
      roots.unshift(rep);
    }
    stray.forEach(function(p) {
      rep.children.push({ node: { id: 'pr:' + p.id, kind: 'pr', source: 'github', url: p.url, title: p.title, status: p.state }, pr: p, children: [] });
    });
  }
  return roots;
}
function chgForestCount(items) {
  return items.reduce(function(n, it) { return n + 1 + chgForestCount(it.children); }, 0);
}
// An issue's mark: GitHub "#12", a Jira key, a session-only issue "내부".
function chgIssueMark(n) {
  if (n.source === 'internal') return CHG_INTERNAL;
  if (n.label) return String(n.label);
  var u = String(n.url || '');
  var gh = /\/issues\/(\d+)$/.exec(u);
  if (gh) return '#' + gh[1];
  var jira = /\/browse\/([A-Z][A-Z0-9_]*-\d+)$/i.exec(u);
  return jira ? jira[1].toUpperCase() : '';
}
function chgLinkOut(url) {
  var href = /^https:\/\//.test(String(url || '')) ? String(url) : '';
  return href ? '<a class="chg-pr-link" href="' + chgEsc(href) + '" target="_blank" rel="noopener noreferrer" title="' + chgEsc(CHG_OPEN_GITHUB) + '">↗</a>' : '';
}
function chgStateChip(state, labels) {
  if (!state) return '';
  return ' <span class="chg-state chg-state-' + chgEsc(state) + '">' + chgEsc(labels[state] || state) + '</span>';
}
// The issue tree as rows: an issue — its mark, title and state; a PR — the PR row (pressed: that PR's files). Each node
// with children folds; the head folds the whole tree.
function chgIssueTreeHtml(doc) {
  var roots = chgIssueForest(chgIssueTreeView(), doc);
  if (!roots.length) return '';
  var hidden = !!_chg.treeHidden;
  var out = [];
  var walk = function(it, depth) {
    var n = it.node;
    var kids = it.children.length;
    var shut = !!_chg.treeClosed[n.id];
    var caret = kids
      ? '<button type="button" class="chg-icaret" data-chg-itree="' + chgEsc(n.id) + '" aria-expanded="' + (shut ? 'false' : 'true') + '" aria-label="' + chgEsc(shut ? CHG_UNFOLD : CHG_FOLD) + '">' + (shut ? '▸' : '▾') + '</button>'
      : '<span class="chg-icaret" aria-hidden="true"></span>';
    var pad = ' style="--chg-depth:' + depth + '"';
    if (n.kind === 'pr') {
      var p = it.pr;
      var num = p ? chgNum(p.number) : chgNum((/\/pull\/(\d+)/.exec(String(n.url || '')) || [])[1]);
      var title = (p && p.title) || n.title || (p && p.repo) || '';
      var state = (p && p.state) || n.status || '';
      if (p) {
        var on = _chg.scope === 'pr:' + p.id;
        out.push('<div class="chg-inode chg-pr' + (on ? ' on' : '') + '"' + pad + ' data-chg-node="' + chgEsc(n.id) + '">' + caret +
          '<button type="button" class="chg-pr-main" data-chg-scope="pr:' + chgEsc(p.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '"' +
          (p.source === 'local' ? ' title="' + chgEsc(CHG_LOCAL_WHY) + '"' : '') + '>' +
          '<span class="chg-pr-num">#' + num + '</span> <span class="chg-pr-title">' + chgEsc(title) + '</span>' + chgStateChip(state, CHG_PR_STATE) +
          ' <span>' + chgDelta(p.additions, p.deletions) + '</span> <span class="chg-muted">' + chgEsc(CHG_FILES) + ' ' + chgNum(p.changedFiles) + '</span></button>' +
          chgLinkOut(p.url) + '</div>');
      } else {
        var unread = ((doc && doc.unreadPrs) || []).some(function(u) { return chgCanonUrl(u.url) === chgCanonUrl(n.url); });
        out.push('<div class="chg-inode chg-pr chg-pr-bare"' + pad + ' data-chg-node="' + chgEsc(n.id) + '">' + caret +
          '<span class="chg-pr-main">' + (num ? '<span class="chg-pr-num">#' + num + '</span> ' : '') + '<span class="chg-pr-title">' + chgEsc(title) + '</span>' + chgStateChip(state, CHG_PR_STATE) +
          (unread ? ' <span class="chg-unread" title="' + chgEsc(CHG_UNREAD_WHY) + '">' + chgEsc(CHG_UNREAD) + '</span>' : '') + '</span>' +
          chgLinkOut(n.url) + '</div>');
      }
    } else {
      out.push('<div class="chg-inode chg-issue chg-issue-' + chgEsc(n.source || 'unknown') + '"' + pad + ' data-chg-node="' + chgEsc(n.id) + '">' + caret +
        '<span class="chg-imain"><span class="chg-imark">' + chgEsc(chgIssueMark(n)) + '</span> <span class="chg-pr-title">' + chgEsc(n.title || n.url || '') + '</span>' + chgStateChip(n.status, CHG_PR_STATE) + '</span>' +
        chgLinkOut(n.url) + '</div>');
    }
    if (!shut) it.children.forEach(function(c) { walk(c, depth + 1); });
  };
  if (!hidden) roots.forEach(function(r) { walk(r, 0); });
  return '<div class="chg-itree"><button type="button" class="chg-h chg-ith" data-chg-itree="*" aria-expanded="' + (hidden ? 'false' : 'true') + '">' +
    '<span class="chg-caret">' + (hidden ? '▸' : '▾') + '</span>' + chgEsc(CHG_ITREE) + ' <span class="chg-muted">' + chgForestCount(roots) + '</span></button>' +
    (hidden ? '' : '<div class="chg-itree-rows" role="tree">' + out.join('') + '</div>') + '</div>';
}
// A push for the open card (repaintPanelSession): the tab is painted again only when its issue tree changed.
function chgNoteTree() {
  if (!_chg.cid || _chg.state === 'denied') return;
  var sig = JSON.stringify(chgIssueTreeView());
  if (sig === _chg.treeSig) return;
  chgPaint();
}
function chgLayerBadges(f) {
  return f.layers.map(function(l) { return '<span class="chg-badge chg-badge-' + l + '">' + chgEsc(CHG_LAYER_LABEL[l]) + '</span>'; }).join('');
}
// The tree as rows (tab and viewer). current marks the viewer's file.
function chgTreeHtml(tree, current) {
  var out = [];
  var walk = function(node, depth) {
    var pad = ' style="--chg-depth:' + depth + '"';
    if (node.type === 'file') {
      var f = node.file;
      var on = current && current === node.key;
      out.push('<button type="button" class="chg-row chg-file' + (on ? ' on' : '') + '"' + pad + ' data-chg-file="' + chgEsc(node.key) + '"' + (on ? ' aria-current="true"' : '') + ' title="' + chgEsc(f.path) + '">' +
        '<span class="chg-mark chg-mark-' + chgEsc(f.status) + '" title="' + chgEsc(CHG_STATUS_TITLE[f.status] || '') + '">' + chgEsc(CHG_STATUS_MARK[f.status] || 'M') + '</span>' +
        '<span class="chg-name">' + chgEsc(node.name) + '</span>' + chgLayerBadges(f) + '<span class="chg-delta">' + chgDelta(f.additions, f.deletions) + '</span></button>');
      return;
    }
    var shut = !!_chg.closed[node.key];
    out.push('<button type="button" class="chg-row chg-' + node.type + '"' + pad + ' data-chg-dir="' + chgEsc(node.key) + '" aria-expanded="' + (shut ? 'false' : 'true') + '">' +
      '<span class="chg-caret">' + (shut ? '▸' : '▾') + '</span><span class="chg-name">' + chgEsc(node.name) + '</span>' +
      '<span class="chg-muted">' + node.count + '</span><span class="chg-delta">' + chgDelta(node.additions, node.deletions) + '</span></button>');
    if (!shut) node.children.forEach(function(c) { walk(c, depth + 1); });
  };
  tree.forEach(function(r) { walk(r, 0); });
  return out.join('');
}
// The PRs the server could not read, per repository: which, and why their files are missing.
function chgUnreadNote(doc) {
  var byRepo = {};
  ((doc && doc.unreadPrs) || []).forEach(function(u) {
    (byRepo[u.repo] = byRepo[u.repo] || []).push('#' + chgNum(u.number));
  });
  return Object.keys(byRepo).map(function(repo) {
    return '<div class="chg-note chg-note-unread">' + chgEsc(repo) + ' ' + chgEsc(byRepo[repo].join(' ')) + ' — ' + chgEsc(CHG_UNREAD_WHY) + '</div>';
  }).join('');
}
// A checkout the server did not read (its config runs commands, it borrows another store), or a layer it could not
// read this time (the last read stands): say which, and why.
function chgSkippedNote(doc) {
  var notes = [];
  ((doc && doc.checkouts) || []).forEach(function(c) {
    var u = c.uncommitted && CHG_SKIPPED[c.uncommitted.skipped];
    var k = c.committed && CHG_SKIPPED_COMMITTED[c.committed.skipped];
    [u, k].forEach(function(text) {
      if (text) notes.push('<div class="chg-note">' + chgEsc(c.repo) + ' · ' + chgEsc(c.dir) + ' — ' + chgEsc(text) + '</div>');
    });
  });
  return notes.join('');
}

// RN-7 — a node card whose node is offline: what the tab says over (or instead of) the last read.
function chgNodeOffline() {
  return _chg.node && _chg.node.offline ? String(_chg.node.note || CHG_NODE_OFFLINE) : '';
}
function chgPaint() {
  var el = chgEl();
  // Only the section on screen holds nodes (psecClear): an answer that comes while another tab shows is kept, not drawn.
  if (!el || (typeof _psec !== 'undefined' && _psec !== 'changes')) return;
  var html;
  var status = '<div class="chg-status" id="chg-status"><div class="chg-status-text"></div><button type="button" class="chg-refresh" data-chg-refresh="1" hidden>' + chgEsc(CHG_REFRESH) + '</button></div>';
  if (_chg.state === 'denied') html = '<div class="chg-empty">' + chgEsc(CHG_DENIED) + '</div>';
  // A node card: nothing of this host is its changes — the feature is not there yet, said so (never "no changes yet").
  else if (_chg.state === 'node') html = '<div class="chg-empty">' + chgEsc(_chg.note || CHG_NODE_CARD) + '</div>';
  // No changes document: its shape while one may still come, else why there is none (a failed read says so itself, in
  // the status). The card's issue tree shows from the board either way.
  else if (!_chg.doc) {
    var kind = chgStatusOf(_chg, Date.now()).kind;
    html = status + (kind === 'running' ? chgSkeletonHtml()
      : chgNodeOffline() ? '<div class="chg-empty">' + chgEsc(chgNodeOffline()) + '</div>'
      : kind === 'lost' || kind === 'failed' || _chg.state !== 'ok' ? '' : '<div class="chg-empty">' + chgEsc(CHG_EMPTY) + '</div>') + chgIssueTreeHtml(null);
  } else {
    var doc = _chg.doc;
    var s = chgSummaryText(doc);
    var files = chgFilesOf(doc, _chg.scope);
    html = status + '<div class="chg-summary"><span>' + chgEsc(CHG_REPOS) + ' <b>' + s.repos + '</b></span><span>' + chgEsc(CHG_FILES) + ' <b>' + s.files + '</b></span><span>' + chgDelta(s.additions, s.deletions) + '</span></div>' +
      (chgNodeOffline() ? '<div class="chg-note chg-note-offline">' + chgEsc(chgNodeOffline()) + '</div>' : '') +
      chgScopeChips(doc) + chgIssueTreeHtml(doc) + chgUnreadNote(doc) + chgSkippedNote(doc) +
      (files.length ? '<div class="chg-tree" role="tree">' + chgTreeHtml(chgTree(files), chgPanelKey()) + '</div>' : '<div class="chg-empty">' + chgEsc(CHG_NO_FILES) + '</div>');
  }
  _chg.treeSig = JSON.stringify(chgIssueTreeView());
  if (el._chgHtml !== html) {
    el._chgHtml = html;
    el.innerHTML = html;
  }
  chgPaintStatus();
  // (.prd/49 §6) What waited behind this tab has been seen once it is said here.
  if (typeof tabNoticesPainted === 'function') tabNoticesPainted();
}

// ── The viewer ──
function chgFileOfKey(key) {
  var files = chgFilesOf(_chg.doc, _chg.scope);
  for (var i = 0; i < files.length; i++) if ('f:' + files[i].repo + '\n' + files[i].path === key) return { list: files, at: i };
  return { list: files, at: -1 };
}
function chgViewerEl() {
  var d = document.getElementById('chg-viewer');
  if (d) return d;
  d = document.createElement('dialog');
  d.id = 'chg-viewer';
  d.className = 'chg-viewer';
  d.setAttribute('aria-label', '변경점');
  d.innerHTML = '<div class="chg-v-head"><button type="button" class="chg-v-tree-toggle" data-chg-v="tree" aria-expanded="true">' + chgEsc(CHG_TREE_TOGGLE) + '</button>' +
    '<span class="chg-v-title" id="chg-v-title"></span>' +
    '<button type="button" data-chg-v="prev" aria-label="' + chgEsc(CHG_PREV) + '" title="' + chgEsc(CHG_PREV) + '">‹</button>' +
    '<button type="button" data-chg-v="next" aria-label="' + chgEsc(CHG_NEXT) + '" title="' + chgEsc(CHG_NEXT) + '">›</button>' +
    '<button type="button" class="chg-v-full" data-chg-v="full">' + chgEsc(CHG_FULL) + '</button>' +
    '<button type="button" class="chg-v-panel" data-chg-v="panel">' + chgEsc(CHG_TO_PANEL) + '</button>' +
    '<button type="button" data-chg-v="close" aria-label="' + chgEsc(CHG_CLOSE) + '" title="' + chgEsc(CHG_CLOSE) + '">✕</button></div>' +
    '<div class="chg-v-body"><nav class="chg-v-tree" id="chg-v-tree" aria-label="' + chgEsc(CHG_FILE_LIST) + '"></nav><section class="chg-v-main" id="chg-v-main" tabindex="-1"></section></div>';
  d.addEventListener('click', chgOnClick);
  // Escape closes this dialog only (its native cancel): the page's own Escape (which closes the detail card) never sees it.
  d.addEventListener('keydown', function(e) { if (e.key === 'Escape') e.stopPropagation(); });
  d.addEventListener('close', function() {
    if (_chgSkipClose > 0) { _chgSkipClose--; return; }
    var v = _chg.viewer;
    _chg.viewer = null;
    if (!v) return;
    // The viewer's tree folds the tab's folders too (and the panel's file is marked there): paint the tab as it is now.
    chgPaint();
    // The row that opened it — or, when the tab was painted again meanwhile, the row of the file last shown.
    var back = v.opener && v.opener.isConnected ? v.opener : chgRowOf(v.key) || chgRowOf(v.openedKey);
    if (back && typeof back.focus === 'function') back.focus();
  });
  // The panel is no modal dialog, so no native cancel: Escape — wherever focus is — closes it first, and marks the key
  // handled so the detail card (its drawer's own Escape, the page's) leaves itself open.
  document.addEventListener('keydown', function(e) {
    if (e.key !== 'Escape' || e.isComposing || !chgViewerPanelOpen()) return;
    e.preventDefault();
    chgCloseViewer();
  }, true);
  document.body.appendChild(d);
  return d;
}
// ── The viewer's two modes (.prd/28 §4) ──
// Pure: 'panel' beside a docked detail card with CHG_PANEL_MIN beside it (either side), unless the device chose the full screen.
function chgViewerModeFor(vw, panelW, docked, pref) {
  if (pref === 'full' || !docked || vw < CHG_DOCK_AT) return 'full';
  return vw - panelW >= CHG_PANEL_MIN ? 'panel' : 'full';
}
// The choice this page made wins over the device's copy: storage that is denied or full never undoes it (#1313 review).
var _chgPrefMem = null;
function chgPref() {
  if (_chgPrefMem !== null) return _chgPrefMem;
  try { return localStorage.getItem(CHG_PREF_KEY) || ''; } catch (_e) { return ''; }
}
function chgSetPref(v) {
  _chgPrefMem = v || '';
  try { if (v) localStorage.setItem(CHG_PREF_KEY, v); else localStorage.removeItem(CHG_PREF_KEY); } catch (_e) {}
}
// The card's width as the page keeps it (syncPanelWidth writes --panel-w on the root), and whether it is open beside the board.
function chgCardWidth() {
  var w = parseFloat(document.documentElement.style.getPropertyValue('--panel-w'));
  return w > 0 ? w : 440;
}
function chgCardDocked() {
  var card = document.getElementById('slide-panel');
  return !!card && card.hasAttribute('open');
}
function chgModeNow(pref) {
  return chgViewerModeFor(window.innerWidth, chgCardWidth(), chgCardDocked(), pref);
}
function chgViewerPanelOpen() {
  var d = document.getElementById('chg-viewer');
  return !!(d && d.open && d.getAttribute('data-mode') === 'panel');
}
// The panel's file, which the tab's tree marks (the full screen marks it in its own tree).
function chgPanelKey() {
  return _chg.viewer && chgViewerPanelOpen() ? _chg.viewer.key : '';
}
function chgShowViewer(d, mode) {
  d.setAttribute('data-mode', mode);
  if (chgModeNow('') === 'panel') d.setAttribute('data-fits', '');
  else d.removeAttribute('data-fits');
  if (mode === 'panel') { if (typeof d.show === 'function') d.show(); }
  else if (typeof d.showModal === 'function') d.showModal();
}
// The same file in the other mode: a dialog shown modal cannot turn modeless (or back), so it closes and opens again.
function chgSetMode(mode) {
  var d = document.getElementById('chg-viewer');
  if (!d || !d.open || !_chg.viewer || d.getAttribute('data-mode') === mode) return;
  _chgSkipClose++;
  d.close();
  chgViewerPaint();
  chgShowViewer(d, mode);
  chgPaint();
  var main = document.getElementById('chg-v-main');
  if (main) main.focus();
}
// The window or the card changed width: the mode follows (the device's full-screen choice stays).
function chgSyncViewerMode() {
  var d = document.getElementById('chg-viewer');
  if (!d || !d.open || !_chg.viewer) return;
  var want = chgModeNow(chgPref());
  if (want !== d.getAttribute('data-mode')) chgSetMode(want);
  else if (chgModeNow('') === 'panel') d.setAttribute('data-fits', '');
  else d.removeAttribute('data-fits');
}
function chgCloseViewer() {
  var d = document.getElementById('chg-viewer');
  if (d && d.open) d.close();
}
// The tab's row of a file key (keys hold a newline, so no attribute selector).
function chgRowOf(key) {
  var el = chgEl();
  if (!el || !key) return null;
  var rows = el.querySelectorAll('[data-chg-file]');
  for (var i = 0; i < rows.length; i++) if (rows[i].getAttribute('data-chg-file') === key) return rows[i];
  return null;
}
function chgOpenViewer(key, opener) {
  if (!_chg.doc) return;
  var d = chgViewerEl();
  chgRetry(key);
  // The panel is open: a row of the card's tree switches its file (the tab is painted again — focus that file's row).
  if (d.open && _chg.viewer && chgViewerPanelOpen()) {
    _chg.viewer.key = key;
    _chg.viewer.opener = null;
    chgViewerPaint();
    chgPaint();
    var row = chgRowOf(key);
    if (row && typeof row.focus === 'function') row.focus();
    return;
  }
  _chg.viewer = { key: key, openedKey: key, opener: opener || null };
  chgViewerPaint();
  if (!d.open) chgShowViewer(d, chgModeNow(chgPref()));
  if (chgViewerPanelOpen()) chgPaint();
  var main = document.getElementById('chg-v-main');
  if (main) main.focus();
}
function chgViewerPaint() {
  var v = _chg.viewer;
  if (!v) return;
  var found = chgFileOfKey(v.key);
  var tree = document.getElementById('chg-v-tree');
  var title = document.getElementById('chg-v-title');
  var main = document.getElementById('chg-v-main');
  if (tree) tree.innerHTML = chgTreeHtml(chgTree(found.list), v.key);
  var f = found.at >= 0 ? found.list[found.at] : null;
  var scopeLabel = _chg.scope === 'all' ? CHG_SCOPE_ALL : CHG_LAYER_LABEL[_chg.scope] || _chg.scope.replace(/^pr:.*#/, '#');
  if (title) title.innerHTML = '<span class="chg-muted">' + chgEsc(scopeLabel) + '</span> ' + (f ? chgEsc(f.repo) + ' › <b>' + chgEsc(f.path) + '</b>' : '');
  if (!main) return;
  if (!f) { main.innerHTML = '<div class="chg-empty">' + chgEsc(CHG_NO_FILES) + '</div>'; return; }
  var cached = _chg.files[v.key];
  var head = '<div class="chg-v-file"><span class="chg-mark chg-mark-' + chgEsc(f.status) + '">' + chgEsc(CHG_STATUS_MARK[f.status] || 'M') + '</span> <b>' + chgEsc(f.path) + '</b> ' + chgDelta(f.additions, f.deletions) +
    (f.oldPath ? ' <span class="chg-muted">' + chgEsc(CHG_RENAMED_FROM) + ': ' + chgEsc(f.oldPath) + '</span>' : '') + '</div>';
  if (!cached || cached === 'loading') {
    // A newer collect emptied the cache (each turn end, while the panel stays open): the file already shown — this
    // session's, never the same path of another — stays, and where the reader is in it, until its new read lands
    // (.prd/28 §4, independent review #6).
    if (main._chgFor === _chg.cid + '\n' + v.key && main._chgShown) {
      if (!cached) chgFetchFile(v.key, f);
      return;
    }
    main.innerHTML = head + '<div class="chg-empty">' + chgEsc(CHG_LOADING) + '</div>';
    main._chgFor = _chg.cid + '\n' + v.key;
    main._chgShown = false;
    main.scrollTop = 0;
    if (!cached) chgFetchFile(v.key, f);
    return;
  }
  if (cached === 'error') {
    main.innerHTML = head + '<div class="chg-empty">' + chgEsc(CHG_FILE_FAILED) + '</div>';
    main._chgFor = _chg.cid + '\n' + v.key;
    main._chgShown = false;
    return;
  }
  var srcs = (cached.sources || []).filter(function(s) { return chgSourceInScope(s); });
  // The same file of the same session keeps its scroll; another file — or the same path in another session — starts at the top.
  var keep = main._chgFor === _chg.cid + '\n' + v.key ? main.scrollTop : 0;
  // RN-7 — the owner's and the admins' view of the file as it is on the node goes under the layers.
  if (_chg.node && _chg.node.files) _chgNodeSeq++;
  main.innerHTML = head + srcs.map(chgSourceHtml).join('') + (_chg.node && _chg.node.files ? '<div class="chg-v-node" id="chg-v-node" aria-live="polite"></div>' : '');
  main._chgFor = _chg.cid + '\n' + v.key;
  main._chgShown = true;
  main.scrollTop = keep;
}
function chgSourceInScope(s) {
  var scope = _chg.scope;
  if (scope === 'all') return s.layer !== 'closed';
  if (scope.indexOf('pr:') === 0) return !!s.prNumber && scope.slice(-('#' + s.prNumber).length) === '#' + s.prNumber;
  return s.layer === scope;
}
function chgSourceHtml(s) {
  var f = s.file || {};
  var label = CHG_LAYER_LABEL[s.layer] + ' · ' + s.label;
  var link = s.prUrl && /^https:\/\/github\.com\//.test(String(s.prUrl)) ? ' <a href="' + chgEsc(s.prUrl + '/files') + '" target="_blank" rel="noopener noreferrer">' + chgEsc(CHG_OPEN_GITHUB) + '</a>' : '';
  var body;
  var mode = f.modeChange ? '<div class="chg-note">' + chgEsc(CHG_MODE) + ' · ' + chgEsc(f.modeChange) + '</div>' : '';
  if (f.binary) body = '<div class="chg-note">' + chgEsc(CHG_BINARY) + '</div>';
  else if (!f.patch && mode && !f.additions && !f.deletions) body = '';
  // A rename with no edit, an empty file added or removed: nothing to show, and nothing too big either.
  else if (!f.patch && !f.patchTruncated && !f.additions && !f.deletions) body = '<div class="chg-note">' + chgEsc(CHG_NO_CONTENT) + '</div>';
  else if (!f.patch) body = '<div class="chg-note">' + chgEsc(CHG_TOO_BIG) + '</div>';
  else {
    body = '<table class="chg-diff"><tbody>' + chgHunkRows(f.patch).map(function(r) {
      if (r.type === 'hunk') return '<tr class="chg-d-hunk"><td colspan="3">' + chgEsc(r.text) + '</td></tr>';
      if (r.type === 'note') return '<tr class="chg-d-note"><td></td><td></td><td>' + chgEsc(r.text) + '</td></tr>';
      var sign = r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' ';
      return '<tr class="chg-d-' + r.type + '"><td class="chg-ln">' + r.old + '</td><td class="chg-ln">' + r.nu + '</td><td class="chg-code"><span class="chg-sign">' + sign + '</span>' + chgEsc(r.text) + '</td></tr>';
    }).join('') + '</tbody></table>' + (f.patchTruncated ? '<div class="chg-note">' + chgEsc(CHG_TOO_BIG) + '</div>' : '');
  }
  // RN-7 — a checkout's file of a node card, for its owner and admins: its content as it is on the node (a PR's never).
  var nodeFile = '';
  if (_chg.node && _chg.node.files && (s.layer === 'uncommitted' || s.layer === 'committed') && f.status !== 'deleted' && f.path) {
    var rel = !s.label || s.label === '.' ? String(f.path) : String(s.label) + '/' + String(f.path);
    nodeFile = ' <button type="button" class="chg-nodefile" data-chg-nodefile="' + chgEsc(rel) + '">' + chgEsc(CHG_NODE_FILE) + '</button>';
  }
  return '<div class="chg-src"><div class="chg-src-head"><span class="chg-badge chg-badge-' + chgEsc(s.layer) + '" title="' + chgEsc(label) + '">' + chgEsc(label) + '</span> ' + chgDelta(f.additions, f.deletions) + link + nodeFile + '</div>' + mode + body + '</div>';
}
// RN-7 — a file of a node card's folder as it is on the node (owner and admins), shown escaped under the layers; an
// offline node or the node's refusal is said. An answer for a card the panel left is dropped.
function chgNodeFile(p) {
  var cid = _chg.cid;
  var gen = _chg.gen;
  var seq = ++_chgNodeSeq;
  var box = document.getElementById('chg-v-node');
  var head = '<div class="chg-src-head"><span class="chg-badge">' + chgEsc(CHG_NODE_FILE_HEAD) + '</span> ' + chgEsc(p) + '</div>';
  var show = function(inner) {
    if (seq !== _chgNodeSeq || gen !== _chg.gen || cid !== _chg.cid) return;
    var el = document.getElementById('chg-v-node');
    if (el) el.innerHTML = '<div class="chg-src">' + head + inner + '</div>';
  };
  if (box) box.innerHTML = '<div class="chg-src">' + head + '<div class="chg-empty">' + chgEsc(CHG_LOADING) + '</div></div>';
  var url = '/api/dashboard/session/' + encodeURIComponent(cid) + '/changes/node-file?path=' + encodeURIComponent(p);
  return fetch(url, { credentials: 'same-origin' })
    .then(function(r) {
      return r.json().catch(function() { return null; }).then(function(b) { return { ok: r.ok, body: b || {} }; });
    })
    .then(function(res) {
      var b = res.body;
      if (!res.ok) return show('<div class="chg-note">' + chgEsc(b.error || CHG_NODE_FILE_FAILED) + '</div>');
      if (b.binary) return show('<div class="chg-note">' + chgEsc(CHG_NODE_FILE_BINARY) + '</div>');
      show('<pre class="chg-node-text">' + chgEsc(String(b.text == null ? '' : b.text)) + '</pre>');
    })
    .catch(function() { show('<div class="chg-note">' + chgEsc(CHG_NODE_FILE_FAILED) + '</div>'); });
}
// One file's layers, for the collect the list came from: an answer that lands after the list moved on (a newer collect
// cleared the cache) is dropped — it would put an old patch under new counts. A failure shows, and is asked again the
// next time the file is opened or chosen.
function chgFetchFile(key, f) {
  var cid = _chg.cid;
  var gen = _chg.gen;
  var ver = _chg.doc ? _chg.doc.updatedAt : null;
  var current = function() { return gen === _chg.gen && cid === _chg.cid && !!_chg.doc && _chg.doc.updatedAt === ver; };
  _chg.files[key] = 'loading';
  var url = '/api/dashboard/session/' + encodeURIComponent(cid) + '/changes/file?repo=' + encodeURIComponent(f.repo) + '&path=' + encodeURIComponent(f.path);
  fetch(url, { credentials: 'same-origin' })
    .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(body) {
      if (!body || !Array.isArray(body.sources)) throw new Error('no sources');
      if (!current()) return;
      // A newer collect than the list: read the list again (it clears the cache and asks for this file anew).
      if (body.updatedAt != null && body.updatedAt !== ver) { delete _chg.files[key]; chgLoad(cid, false); return; }
      _chg.files[key] = body;
      chgViewerPaint();
    })
    .catch(function() { if (current()) { _chg.files[key] = 'error'; chgViewerPaint(); } });
}
// Whether the viewer is open (the page's Escape leaves the detail card alone then).
function chgViewerOpen() {
  var d = document.getElementById('chg-viewer');
  return !!(d && d.open);
}
// After the viewer's tree is painted again, focus the row it was on (else the viewer's body): a node replaced under focus
// drops focus to the page.
function chgRefocus(attr, key) {
  var tree = document.getElementById('chg-v-tree');
  var rows = tree ? tree.querySelectorAll('[' + attr + ']') : [];
  for (var i = 0; i < rows.length; i++) if (rows[i].getAttribute(attr) === key) { rows[i].focus(); return; }
  var main = document.getElementById('chg-v-main');
  if (main) main.focus();
}
// A file whose read failed is asked again when it is opened or chosen.
function chgRetry(key) {
  if (_chg.files[key] === 'error') delete _chg.files[key];
}
function chgStep(delta) {
  var v = _chg.viewer;
  if (!v) return;
  var found = chgFileOfKey(v.key);
  if (!found.list.length) return;
  var at = (found.at + delta + found.list.length) % found.list.length;
  var f = found.list[at];
  v.key = 'f:' + f.repo + '\n' + f.path;
  chgRetry(v.key);
  chgViewerPaint();
  if (chgViewerPanelOpen()) chgPaint();
}

// One delegated handler for the tab and the viewer.
function chgOnClick(e) {
  var t = e.target && e.target.closest ? e.target.closest('[data-chg-scope],[data-chg-dir],[data-chg-file],[data-chg-refresh],[data-chg-v],[data-chg-itree],[data-chg-nodefile]') : null;
  if (!t) return;
  if (t.hasAttribute('data-chg-nodefile')) { chgNodeFile(t.getAttribute('data-chg-nodefile')); return; }
  var inViewer = !!(t.closest && t.closest('#chg-viewer'));
  if (t.hasAttribute('data-chg-itree')) {
    // .prd/29 — fold a node of the issue tree, or the whole tree (its head).
    var nid = t.getAttribute('data-chg-itree');
    if (nid === '*') _chg.treeHidden = !_chg.treeHidden;
    else _chg.treeClosed[nid] = !_chg.treeClosed[nid];
    chgPaint();
    // The rows were drawn again: the toggle that was pressed keeps the focus.
    var host = chgEl();
    var again = host ? host.querySelectorAll('[data-chg-itree]') : [];
    for (var ti = 0; ti < again.length; ti++) if (again[ti].getAttribute('data-chg-itree') === nid) { again[ti].focus(); break; }
  } else if (t.hasAttribute('data-chg-scope')) {
    var sc = t.getAttribute('data-chg-scope');
    _chg.scope = _chg.scope === sc && sc.indexOf('pr:') === 0 ? 'all' : sc;
    chgPaint();
  } else if (t.hasAttribute('data-chg-dir')) {
    var k = t.getAttribute('data-chg-dir');
    _chg.closed[k] = !_chg.closed[k];
    if (inViewer) {
      chgViewerPaint();
      chgRefocus('data-chg-dir', k);
    } else chgPaint();
  } else if (t.hasAttribute('data-chg-file')) {
    var fk = t.getAttribute('data-chg-file');
    if (inViewer && _chg.viewer) {
      _chg.viewer.key = fk;
      chgRetry(fk);
      // A phone's tree panel covers the file: it steps aside once a file is chosen.
      var dv = document.getElementById('chg-viewer');
      if (dv && window.matchMedia && window.matchMedia('(max-width: 720px)').matches) dv.setAttribute('data-tree', 'off');
      chgViewerPaint();
      chgRefocus('data-chg-file', fk);
    }
    else chgOpenViewer(fk, t);
  } else if (t.hasAttribute('data-chg-refresh')) {
    if (_chg.cid) chgLoad(_chg.cid, 'force');
  } else {
    var act = t.getAttribute('data-chg-v');
    var d = document.getElementById('chg-viewer');
    if (act === 'close' && d) d.close();
    else if (act === 'prev') chgStep(-1);
    else if (act === 'next') chgStep(1);
    else if (act === 'full') { chgSetPref('full'); chgSetMode('full'); }
    else if (act === 'panel') { chgSetPref(''); if (chgModeNow('') === 'panel') chgSetMode('panel'); }
    else if (act === 'tree' && d) {
      var panel = document.getElementById('chg-v-tree');
      var shown = !!panel && getComputedStyle(panel).display !== 'none';
      d.setAttribute('data-tree', shown ? 'off' : 'on');
      t.setAttribute('aria-expanded', shown ? 'false' : 'true');
    }
  }
}
function chgWire() {
  var el = chgEl();
  if (el && !el._chgWired) {
    el._chgWired = true;
    el.addEventListener('click', chgOnClick);
  }
}
`;

export const CODE_CHANGES_CSS = String.raw`
/* ── 변경점 (.prd/26 §4) ── */
.panel-changes { overflow: auto; padding: 8px 10px 16px; font-size: 13px; color: var(--text); }
.chg-summary { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; margin-bottom: 8px; }
.chg-status { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; min-height: 24px; }
.chg-status-text { flex: 1 1 auto; min-width: 0; color: var(--text-secondary); }
.chg-status > .chg-refresh { flex: 0 0 auto; }
.chg-status > .chg-refresh[hidden] { display: none; }
.chg-line b { color: var(--text); font-weight: 600; }
.chg-line.is-failed b { color: var(--red); }
.chg-line > .ui-spinner { vertical-align: -2px; margin-right: 6px; }
details.chg-line > summary { cursor: pointer; }
.chg-num, .chg-step-t { font-variant-numeric: tabular-nums; }
.chg-steps { list-style: none; margin: 6px 0 0; padding: 0; font-size: 12px; }
.chg-step { display: flex; gap: 8px; padding: 2px 0; min-width: 0; color: var(--text-tertiary); }
.chg-step.is-open { color: var(--text); }
.chg-step.is-failed .chg-step-why { color: var(--red); }
.chg-step-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chg-step-t { flex: 0 0 auto; min-width: 42px; text-align: right; }
.chg-step-why { flex: 1 1 auto; min-width: 0; color: var(--text-secondary); }
.chg-skel { display: flex; flex-direction: column; gap: 10px; padding: 6px 4px 14px; }
.chg-add { color: var(--green); font-variant-numeric: tabular-nums; }
.chg-del { color: var(--red); font-variant-numeric: tabular-nums; }
.chg-muted { color: var(--text-tertiary); }
.chg-scopes { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.chg-chip, .chg-refresh { border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary); border-radius: 999px; padding: 2px 10px; font: inherit; cursor: pointer; }
.chg-chip.on { border-color: var(--accent); color: var(--text); }
.chg-chip:disabled { opacity: .45; cursor: default; }
.chg-h { color: var(--text-tertiary); font-size: 12px; margin: 6px 0 2px; }
.chg-itree { margin-bottom: 8px; }
.chg-ith { display: flex; align-items: center; gap: 4px; border: 0; background: none; padding: 0; cursor: pointer; font: inherit; font-size: 12px; color: var(--text-tertiary); }
.chg-inode { display: flex; align-items: center; gap: 4px; padding-left: calc(var(--chg-depth, 0) * 14px); }
.chg-icaret { flex: 0 0 auto; width: 16px; height: 18px; padding: 0; border: 0; background: none; color: var(--text-tertiary); font: inherit; font-size: 11px; cursor: pointer; }
span.chg-icaret { cursor: default; }
.chg-imain { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 6px; padding: 3px 6px; white-space: nowrap; }
.chg-imain > * { flex: 0 0 auto; }
.chg-imain > .chg-pr-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chg-issue .chg-pr-title { font-weight: 600; }
.chg-imark { font-size: 11px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.chg-issue-internal .chg-imark { border: 1px dashed var(--border); border-radius: 4px; padding: 0 4px; }
.chg-pr-bare .chg-pr-main { cursor: default; }
.chg-pr { display: flex; align-items: center; gap: 6px; }
.chg-pr-main { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 6px; text-align: left; border: 1px solid transparent; background: none; color: inherit; font: inherit; padding: 3px 6px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.chg-pr-main > * { flex: 0 0 auto; }
.chg-pr-main > .chg-pr-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chg-pr.on .chg-pr-main { border-color: var(--accent); }
.chg-pr-num { color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.chg-pr-link { color: var(--text-secondary); text-decoration: none; padding: 0 4px; }
.chg-state { font-size: 11px; border-radius: 4px; padding: 0 5px; border: 1px solid var(--border); }
.chg-state-merged { color: var(--purple); border-color: var(--purple); }
.chg-state-open { color: var(--green); border-color: var(--green); }
.chg-state-closed { color: var(--red); border-color: var(--red); }
.chg-tree { display: flex; flex-direction: column; }
.chg-row { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; border: 0; background: none; color: inherit; font: inherit; padding: 3px 6px 3px calc(6px + var(--chg-depth, 0) * 14px); border-radius: 4px; cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 1.45em; }
.chg-row:hover, .chg-row:focus-visible { background: var(--surface); }
.chg-row.on { background: var(--surface); box-shadow: inset 2px 0 0 var(--accent); }
.chg-repo .chg-name { font-weight: 600; }
.chg-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chg-delta { margin-left: auto; white-space: nowrap; font-size: 12px; }
.chg-caret { width: 10px; color: var(--text-tertiary); }
.chg-mark { font-family: var(--mono); font-size: 11px; width: 14px; text-align: center; border-radius: 3px; }
.chg-mark-added { color: var(--green); }
.chg-mark-deleted { color: var(--red); }
.chg-mark-renamed { color: var(--purple); }
.chg-mark-modified { color: var(--orange); }
.chg-badge { font-size: 10.5px; border-radius: 4px; padding: 0 5px; background: var(--surface); color: var(--text-secondary); border: 1px solid var(--border); white-space: nowrap; }
.chg-badge-uncommitted { color: var(--orange); border-color: var(--orange); }
.chg-badge-committed { color: var(--yellow); border-color: var(--yellow); }
.chg-badge-pr { color: var(--green); border-color: var(--green); }
.chg-badge-merged { color: var(--purple); border-color: var(--purple); }
.chg-empty { color: var(--text-tertiary); padding: 16px 4px; }
.chg-note { color: var(--text-secondary); font-size: 12px; padding: 6px 4px; }
.chg-note-offline { color: var(--warning, var(--text-secondary)); font-weight: 600; }
.chg-nodefile { margin-left: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary); border-radius: 999px; padding: 1px 8px; font: inherit; font-size: 12px; cursor: pointer; }
.chg-node-text { margin: 0; padding: 8px; font-family: var(--mono, ui-monospace, monospace); font-size: 12px; white-space: pre-wrap; word-break: break-word; max-height: 60vh; overflow: auto; }
.chg-unread { font-size: 11px; padding: 0 5px; border-radius: 4px; border: 1px dashed var(--border); color: var(--text-secondary); white-space: nowrap; }
dialog.chg-viewer { position: fixed; inset: 0; width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; background: var(--bg); color: var(--text); display: none; flex-direction: column; }
dialog.chg-viewer[open] { display: flex; }
dialog.chg-viewer::backdrop { background: rgba(0, 0, 0, .4); }
/* .prd/28 §4 — the panel: where the board is, under the top bar, from the left edge to the docked card's; not modal. */
dialog.chg-viewer[data-mode="panel"] { inset: var(--topbar-b, 0px) var(--panel-w, 440px) 0 0; width: auto; height: auto; z-index: 99; border-right: 1px solid var(--border); }
/* The card docked on the left (SSOT 2026-11-19): the board, and so the panel, is on its right. */
html[data-panel-side="left"] dialog.chg-viewer[data-mode="panel"] { inset: var(--topbar-b, 0px) 0 0 var(--panel-w, 440px); border-right: 0; border-left: 1px solid var(--border); }
dialog.chg-viewer[data-mode="panel"] .chg-v-tree, dialog.chg-viewer[data-mode="panel"] .chg-v-tree-toggle, dialog.chg-viewer[data-mode="panel"] .chg-v-panel { display: none; }
dialog.chg-viewer[data-mode="full"] .chg-v-full, dialog.chg-viewer[data-mode="full"]:not([data-fits]) .chg-v-panel { display: none; }
body:has(dialog.chg-viewer[open][data-mode="panel"]) .new-task-fab { display: none !important; }
.chg-v-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
.chg-v-head button { flex: 0 0 auto; white-space: nowrap; border: 1px solid var(--border); background: var(--surface); color: var(--text); border-radius: 6px; padding: 2px 10px; font: inherit; cursor: pointer; }
.chg-v-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chg-v-body { flex: 1 1 auto; min-height: 0; display: flex; }
.chg-v-tree { width: 300px; flex: 0 0 auto; overflow: auto; border-right: 1px solid var(--border); padding: 6px 4px; font-size: 13px; }
dialog.chg-viewer[data-tree="off"] .chg-v-tree { display: none; }
.chg-v-main { flex: 1 1 auto; min-width: 0; overflow: auto; padding: 10px 14px 40px; outline: none; }
.chg-v-file { position: sticky; top: -10px; background: var(--bg); padding: 6px 0; margin-bottom: 6px; z-index: 1; }
.chg-src { border: 1px solid var(--border); border-radius: 8px; margin-bottom: 14px; overflow: hidden; }
.chg-src-head { display: flex; gap: 8px; align-items: center; padding: 6px 10px; background: var(--surface); border-bottom: 1px solid var(--border); font-size: 12px; }
.chg-src-head a { margin-left: auto; color: var(--accent); }
/* A long folder name gives way (ellipsis); the +/− counts never wrap (dev phone, 2026-11-16). */
.chg-src-head > .chg-badge { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chg-src-head > .chg-add, .chg-src-head > .chg-del { flex-shrink: 0; white-space: nowrap; }
.chg-diff { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12px; line-height: 1.5; }
.chg-diff td { padding: 0 8px; vertical-align: top; }
.chg-ln { width: 1%; min-width: 40px; text-align: right; color: var(--text-tertiary); user-select: none; white-space: nowrap; }
.chg-code { white-space: pre-wrap; word-break: break-word; }
.chg-sign { user-select: none; display: inline-block; width: 1.2em; color: var(--text-tertiary); }
.chg-d-add { background: color-mix(in srgb, var(--green) 14%, transparent); }
.chg-d-del { background: color-mix(in srgb, var(--red) 14%, transparent); }
.chg-d-hunk td { color: var(--text-secondary); background: color-mix(in srgb, var(--accent) 10%, transparent); padding: 2px 8px; }
.chg-d-note td { color: var(--text-tertiary); font-style: italic; }
@media (max-width: 720px) {
  .chg-v-tree { position: absolute; z-index: 2; top: 45px; bottom: 0; left: 0; width: min(85vw, 320px); background: var(--bg); box-shadow: 2px 0 8px rgba(0,0,0,.2); }
  dialog.chg-viewer:not([data-tree="on"]) .chg-v-tree { display: none; }
}
`;

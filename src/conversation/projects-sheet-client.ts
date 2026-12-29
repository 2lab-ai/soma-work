/**
 * A project's page, a task read beside it: the whole answer, the questions it waits on and its conversation, in the
 * dashboard's own card panel. The panel is the dashboard page itself in a frame as wide as a phone, where the card
 * fills it; when it closes, the page says so (`closePanel` in dashboard.ts) and the sheet goes with it.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const PROJECT_SHEET_JS = String.raw`
var TS_WIDTH = 760; // narrower than this, a task takes the whole window: the link is followed
function tsIsTask(href) {
  return /^\/dashboard\/[^/?]+\?session=/.test(href) || /^\/conversations\/[^/?]+$/.test(href);
}
// The card opens a moment after its page has loaded, or not at all: one that is gone by now.
function tsUntilCard(frame, left) {
  if (!frame.isConnected || !left) return;
  var panel = frame.contentDocument && frame.contentDocument.getElementById('slide-panel');
  if (panel && panel.open) return pjShow('ts-head', false);
  setTimeout(function () { tsUntilCard(frame, left - 1); }, 200);
}
function tsOpen(href, name) {
  var card = href.indexOf('/dashboard/') === 0;
  var frame = document.createElement('iframe');
  frame.title = name;
  // The card has a head and a way out of its own; until it is there, and over a conversation, the sheet's are.
  if (card) frame.addEventListener('load', function () { tsUntilCard(frame, 50); });
  frame.src = href;
  pjShow('ts-head', true);
  pjEl('ts-name').textContent = name;
  pjEl('ts-out').setAttribute('href', href);
  pjEl('ts-body').textContent = '';
  pjEl('ts-body').appendChild(frame);
  pjEl('task-sheet').showModal();
}
PJ_ACTS.tsClose = function () { pjEl('task-sheet').close(); };
function tsInit() {
  // Its page goes with it: a frame left behind would go on listening.
  pjEl('task-sheet').addEventListener('close', function () {
    pjEl('ts-body').textContent = '';
    pjRefresh();
  });
  window.addEventListener('message', function (e) {
    var frame = pjEl('ts-body').querySelector('iframe');
    if (frame && e.source === frame.contentWindow && e.data && e.data.type === 'soma-panel-closed') PJ_ACTS.tsClose();
  });
  pjEl('pp').addEventListener('click', function (e) {
    var link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!link || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    var href = link.getAttribute('href');
    if (!tsIsTask(href) || window.innerWidth < TS_WIDTH) return;
    e.preventDefault();
    tsOpen(href, link.textContent.trim());
  });
}
`;

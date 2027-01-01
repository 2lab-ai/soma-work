/**
 * Showing where in a picture: a picture opens large, a press marks a point and a drag marks an area, and the picture with
 * its marks goes into a composer together with a line that names each place in per cent and in pixels. Whoever gets it, the
 * project's chat or a task, has the place both ways: drawn on the picture, and as numbers in the person's own words.
 *
 * For the dashboard and the project's page. A page opens a picture with `imOpen({ src, name, composer })`; a press on the
 * thumbnail of a picture that is attached to any `<ui-composer>` opens it by itself, and its marked copy takes its place.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const IMAGE_MARKS_CSS = `
.im { width: min(1100px, calc(100vw - 24px)); max-width: none; height: min(900px, calc(100dvh - 24px)); max-height: none; margin: auto; padding: 0; border: 1px solid var(--ib-card-border, var(--border)); border-radius: 14px; background: var(--ib-card, var(--surface)); color: var(--text); overflow: hidden; }
.im[open] { display: flex; flex-direction: column; }
.im::backdrop { background: rgb(0 0 0 / .55); }
.im header, .im footer { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 14px; }
.im header strong { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.im p { flex: 1 1 100%; margin: 0; font-size: 13px; color: var(--ib-muted, var(--text-secondary)); }
.im-body { display: grid; flex: 1 1 auto; min-height: 0; place-items: center; padding: 0 14px; overflow: hidden; }
.im-stage { position: relative; display: inline-block; max-width: 100%; max-height: 100%; line-height: 0; touch-action: none; cursor: crosshair; user-select: none; -webkit-user-select: none; }
.im-stage img { display: block; max-width: 100%; max-height: calc(min(900px, 100dvh - 24px) - 210px); -webkit-user-drag: none; }
.im-mark { position: absolute; border: 3px solid #ff3b30; border-radius: 4px; box-shadow: 0 0 0 1.5px #fff, inset 0 0 0 1.5px #fff; pointer-events: none; }
.im-mark.is-point { width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 50%; }
.im-mark b { position: absolute; left: -3px; bottom: 100%; min-width: 20px; padding: 0 5px; border-radius: 5px; background: #ff3b30; color: #fff; font: 700 12px/20px system-ui, sans-serif; text-align: center; }
.im-mark.is-low b { bottom: auto; top: 100%; }
.im textarea { flex: 1 1 100%; min-height: 60px; padding: 10px 12px; border: 1px solid var(--ib-card-border, var(--border)); border-radius: 10px; background: transparent; color: inherit; font: inherit; font-size: 15px; resize: none; }
.im footer .im-gap { flex: 1 1 auto; }
`;

export const IMAGE_MARKS_JS = String.raw`
var IM_RED = '#ff3b30';
// The longest side of the marked copy, and how short a drag still is a press.
var IM_SIDE = 2400;
var IM_PRESS = 6;
var _im = null; // { src, name, composer, marks, from, busy, replace }

function imPercent(n) {
  return Math.round(n * 1000) / 10;
}
// One line for each mark: which picture, and where in it.
function imText(name, width, height, marks) {
  return marks.map(function (m, i) {
    var head = '[' + '그림 표시' + ' ' + (i + 1) + ': ' + name + ' (' + width + '×' + height + ')] ';
    if (!m.w && !m.h) return head + '점' + ' x ' + imPercent(m.x) + '% y ' + imPercent(m.y) + '% (px ' + Math.round(m.x * width) + ', ' + Math.round(m.y * height) + ')';
    return head + '구역' + ' x ' + imPercent(m.x) + '–' + imPercent(m.x + m.w) + '% y ' + imPercent(m.y) + '–' + imPercent(m.y + m.h) + '% (px ' + Math.round(m.x * width) + ', ' + Math.round(m.y * height) + ' – ' + Math.round((m.x + m.w) * width) + ', ' + Math.round((m.y + m.h) * height) + ')';
  }).join('\n');
}
// The mark a drag from one place to another is, in parts of the picture; both in its own box.
function imMarkOf(from, to, box) {
  function part(v, all) { return Math.min(1, Math.max(0, all ? v / all : 0)); }
  if (Math.abs(to.x - from.x) < IM_PRESS && Math.abs(to.y - from.y) < IM_PRESS) return { x: part(from.x, box.width), y: part(from.y, box.height), w: 0, h: 0 };
  var x = part(Math.min(from.x, to.x), box.width);
  var y = part(Math.min(from.y, to.y), box.height);
  return { x: x, y: y, w: part(Math.max(from.x, to.x), box.width) - x, h: part(Math.max(from.y, to.y), box.height) - y };
}
function imName(name) {
  return String(name || 'image').replace(/\.[A-Za-z0-9]{1,5}$/, '') + '-marked.png';
}

function imDialog() {
  var d = document.getElementById('im');
  if (d) return d;
  d = document.createElement('dialog');
  d.id = 'im';
  d.className = 'im';
  d.setAttribute('aria-labelledby', 'im-name');
  d.innerHTML = '<header><strong id="im-name"></strong><a class="ui-btn is-sm" id="im-out" target="_blank" rel="noopener">새 탭에서 열기</a><button type="button" class="ui-btn is-sm" id="im-close">닫기</button>'
    + '<p>누르면 점, 끌면 구역을 표시합니다. 표시한 곳은 그림과 함께 입력창에 들어갑니다.</p></header>'
    + '<div class="im-body"><div class="im-stage" id="im-stage"><img id="im-img" alt="" draggable="false"></div></div>'
    + '<footer><textarea id="im-say" aria-label="표시한 곳에 시킬 말" placeholder="표시한 곳을 어떻게 할까요? 예) 이 UI를 모던하게 개선해줘"></textarea><button type="button" class="ui-btn" id="im-undo">표시 지우기</button><span class="im-gap"></span><button type="button" class="ui-btn is-primary" id="im-put">입력창에 넣기</button></footer>';
  document.body.appendChild(d);
  document.getElementById('im-close').addEventListener('click', imClose);
  document.getElementById('im-undo').addEventListener('click', function () { if (_im) { _im.marks.pop(); imPaint(); } });
  document.getElementById('im-put').addEventListener('click', imPut);
  d.addEventListener('close', function () { _im = null; });
  // The page under it hears neither its keys nor its presses.
  d.addEventListener('keydown', function (e) { e.stopPropagation(); });
  var stage = document.getElementById('im-stage');
  function at(e) {
    var box = document.getElementById('im-img').getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top, box: box };
  }
  stage.addEventListener('pointerdown', function (e) {
    if (!_im || _im.busy || (e.button !== undefined && e.button > 0)) return;
    e.preventDefault();
    _im.from = at(e);
    _im.draft = null;
    if (stage.setPointerCapture && e.pointerId !== undefined) { try { stage.setPointerCapture(e.pointerId); } catch (_e) {} }
  });
  stage.addEventListener('pointermove', function (e) {
    if (!_im || !_im.from) return;
    var to = at(e);
    _im.draft = imMarkOf(_im.from, to, to.box);
    imPaint();
  });
  stage.addEventListener('pointerup', function (e) {
    if (!_im || !_im.from) return;
    var to = at(e);
    _im.marks.push(imMarkOf(_im.from, to, to.box));
    _im.from = null;
    _im.draft = null;
    imPaint();
  });
  stage.addEventListener('pointercancel', function () { if (_im) { _im.from = null; _im.draft = null; imPaint(); } });
  return d;
}
function imClose() {
  var d = document.getElementById('im');
  if (d && d.open) d.close();
  _im = null;
}
// A field that serves several tasks says which it is for now (_imFor): marks made for one go into no other.
// o: { src, name, composer: the element it goes to, take: instead of it (file, text), replace: the attached file it is }
function imOpen(o) {
  var d = imDialog();
  _im = { src: o.src, name: String(o.name || 'image'), composer: o.composer || null, take: o.take || null, replace: o.replace || null, for: o.composer ? o.composer._imFor : undefined, marks: [], from: null, draft: null, busy: false };
  document.getElementById('im-name').textContent = _im.name;
  var out = document.getElementById('im-out');
  out.hidden = /^blob:/.test(o.src);
  out.href = o.src;
  document.getElementById('im-img').src = o.src;
  document.getElementById('im-say').value = '';
  imPaint();
  if (!d.open) d.showModal();
}
function imPaint() {
  var stage = document.getElementById('im-stage');
  var old = stage.querySelectorAll('.im-mark');
  for (var i = 0; i < old.length; i++) old[i].remove();
  if (!_im) return;
  var all = _im.draft ? _im.marks.concat(_im.draft) : _im.marks;
  all.forEach(function (m, n) {
    var el = document.createElement('span');
    el.className = 'im-mark' + (m.w || m.h ? '' : ' is-point') + (m.y < 0.06 ? ' is-low' : '');
    el.style.left = m.x * 100 + '%';
    el.style.top = m.y * 100 + '%';
    if (m.w || m.h) { el.style.width = m.w * 100 + '%'; el.style.height = m.h * 100 + '%'; }
    var b = document.createElement('b');
    b.textContent = String(n + 1);
    el.appendChild(b);
    stage.appendChild(el);
  });
  document.getElementById('im-undo').disabled = !_im.marks.length || _im.busy;
  document.getElementById('im-put').disabled = !_im.marks.length || _im.busy;
}
// The picture as it is, with the marks drawn on it: outlines alone, so what is marked can still be seen.
function imDraw(img, marks) {
  var width = img.naturalWidth || img.width;
  var height = img.naturalHeight || img.height;
  var scale = Math.min(1, IM_SIDE / Math.max(width, height, 1));
  var canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  var c = canvas.getContext('2d');
  c.drawImage(img, 0, 0, canvas.width, canvas.height);
  var line = Math.max(3, Math.round(Math.max(canvas.width, canvas.height) / 300));
  marks.forEach(function (m, i) {
    var x = m.x * canvas.width;
    var y = m.y * canvas.height;
    function shape() {
      c.beginPath();
      if (m.w || m.h) c.rect(x, y, m.w * canvas.width, m.h * canvas.height);
      else c.arc(x, y, line * 4, 0, Math.PI * 2);
      c.stroke();
    }
    c.strokeStyle = '#fff';
    c.lineWidth = line * 2;
    shape();
    c.strokeStyle = IM_RED;
    c.lineWidth = line;
    shape();
    var size = line * 7;
    var left = Math.min(Math.max(0, m.w || m.h ? x : x + line * 5), canvas.width - size * 1.4);
    var top = y - size - line >= 0 ? y - size - line : Math.min(y + (m.h ? m.h * canvas.height : line * 5) + line, canvas.height - size);
    c.fillStyle = IM_RED;
    c.fillRect(left, top, size * 1.4, size);
    c.fillStyle = '#fff';
    c.font = '700 ' + Math.round(size * 0.8) + 'px system-ui, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(String(i + 1), left + size * 0.7, top + size / 2);
  });
  return canvas;
}
// Whether the field is still the one it was: for the same task, and with the picture that was opened from it.
function imStands(it) {
  var box = it.composer;
  return !box || (box._imFor === it['for'] && (!it.replace || Array.prototype.indexOf.call(box.files || [], it.replace) >= 0));
}
async function imPut() {
  var it = _im;
  if (!it || it.busy || !it.marks.length) return;
  it.busy = true;
  imPaint();
  try {
    var img = document.getElementById('im-img');
    if (img.decode) await img.decode();
    var width = img.naturalWidth || img.width;
    var height = img.naturalHeight || img.height;
    var canvas = imDraw(img, it.marks);
    var blob = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/png'); });
    if (!blob) throw new Error('no picture');
    var file = new File([blob], imName(it.name), { type: 'image/png' });
    // Closed while it was drawn: nothing goes anywhere.
    if (_im !== it) return;
    var say = document.getElementById('im-say').value.trim();
    var text = (say ? say + '\n' : '') + imText(it.name, width, height, it.marks);
    if (!imStands(it)) { imStays(it, '그사이 입력창이 바뀌어 넣지 않았습니다. 닫고 그 작업의 그림에서 다시 해 주세요'); return; }
    var went = it.take ? it.take(file, text) : imInto(it.composer, file, text, it.replace);
    if (went === false) { imStays(it, '표시한 그림을 붙이지 못했습니다. 붙인 파일의 수와 크기를 줄인 뒤 다시 해 주세요'); return; }
    imClose();
  } catch (_e) {
    if (_im === it) imStays(it, '이 그림에는 표시할 수 없습니다. 그림을 내려받아 붙인 뒤 다시 해 주세요');
  }
}
function imStays(it, why) {
  it.busy = false;
  imPaint();
  document.querySelector('#im header p').textContent = why;
}
// Into the field: the marked copy, in the place of the file it was made of, and the words after those that are there.
// False: the field did not take it, and everything in it is as it was.
function imInto(box, file, text, replace) {
  if (!box || !box.addFiles) return false;
  function has(one) { return Array.prototype.indexOf.call(box.files || [], one) >= 0; }
  var old = !!replace && !!box.removeFile && has(replace);
  // First: together they may be more than the field takes.
  if (old) box.removeFile(Array.prototype.indexOf.call(box.files, replace));
  box.addFiles([file]);
  if (!has(file)) {
    if (old) box.addFiles([replace]);
    return false;
  }
  var had = String(box.value || '').replace(/\s+$/, '');
  box.value = had ? had + '\n' + text : text;
  // A value the page sets says nothing by itself: whoever keeps drafts hears of it.
  box.dispatchEvent(new CustomEvent('ui-input', { bubbles: true, composed: true, detail: { value: box.value } }));
  if (box.focus) box.focus();
  return true;
}
// The thumbnail of a picture that waits to be sent.
document.addEventListener('click', function (e) {
  var path = e.composedPath ? e.composedPath() : [];
  var img = path[0];
  if (!img || img.tagName !== 'IMG' || !img.classList || !img.classList.contains('cp-thumb')) return;
  var box = null;
  for (var i = 0; i < path.length && !box; i++) if (path[i].tagName === 'UI-COMPOSER') box = path[i];
  if (!box || !box.shadowRoot) return;
  var tiles = box.shadowRoot.querySelectorAll('.cp-thumb, .cp-tile');
  var file = (box.files || [])[Array.prototype.indexOf.call(tiles, img)];
  if (!file) return;
  e.preventDefault();
  e.stopPropagation();
  imOpen({ src: img.src, name: file.name, composer: box, replace: file });
}, true);
`;

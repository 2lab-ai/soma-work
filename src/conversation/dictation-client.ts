/**
 * Live dictation (받아쓰기, SSOT 2026-11-01): what is said is written into a composer while it is said. One script for the
 * pages that have composers. Each page says where a dictation writes (its host: `{ id, el, text, status, clear, paint }`,
 * `ntDictationHost` on the dashboard, `pfDictationHost` on a project's page) and has these variables of its own:
 * `NT_DICTATION_LANG`, `_ntDictation`, `_ntDictationAutoOff`, `_recording`, `_pcSending`. It runs after DICTATION_PREF_JS,
 * DICTATION_SERVER_JS and DICTATION_BROWSER_JS.
 *
 * Client script: String.raw, no `${…}` and no backticks (ships byte for byte).
 */

export const DICTATION_JS = String.raw`
// The browser's speech recogniser, or null: Firefox has none, and an iPhone web app opened from the Home Screen
// (navigator.standalone) cannot use it (WebKit bug 225298) — both keep the audio voice note.
function ntDictationEngine(w) {
  if (!w) return null;
  if (w.navigator && w.navigator.standalone === true) return null;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

// The engine this device chose in Settings › 받아쓰기 (dictation-pref.ts — this browser's storage only): 'device'
// (the recogniser above, the default), 'server' (the server's Whisper) or 'browser'. Read at each press, so a choice
// made in another tab applies.
function ntDictationChoice() {
  var store = null;
  try {
    store = typeof localStorage !== 'undefined' ? localStorage : null;
  } catch (e) {
    store = null;
  }
  return typeof dictationEngineChoice === 'function' ? dictationEngineChoice(store) : 'device';
}

// Can 받아쓰기 run here: the browser's recogniser — or, with a Whisper chosen, a microphone stream (to the server, or
// to a Web Worker with WebAssembly) — Firefox and an iPhone Home Screen web app too.
function ntDictationUsable(w) {
  var choice = ntDictationChoice();
  if (choice === 'server' || choice === 'browser') {
    var n = w && w.navigator;
    var mic = !!(n && n.mediaDevices && typeof n.mediaDevices.getUserMedia === 'function');
    if (choice === 'server') return mic && !!w.WebSocket;
    return mic && !!w.Worker && typeof WebAssembly !== 'undefined';
  }
  return !!ntDictationEngine(w);
}

// The composer's 받아쓰기 tool: a pencil (the voice note keeps the mic), a toggle pressed while it listens. Its word
// shows on a wide screen; on a phone the row has no room beside the counter and 작업 시작, so the icon carries it (its
// name stays as the button's label).
function ntDictationTool(on) {
  var t = { id: 'dictate', label: '받아쓰기', icon: 'edit', pressed: !!on };
  if (ntDictationWide()) t.showLabel = true;
  return t;
}

// A screen wide enough for the tool row to carry words (and the counter beside 작업 시작).
function ntDictationWide() {
  var w = typeof window !== 'undefined' ? window : null;
  return !!(w && w.matchMedia && w.matchMedia('(min-width: 640px)').matches);
}

// Is a dictation listening in this composer ('nt' — the new task, 'pc' — the session panel)?
function ntDictating(id) {
  return !!_ntDictation && !_ntDictation.stopping && _ntDictation.host.id === id;
}

// Stop the dictation of this composer, hard: its person typed, sent, closed it or left the session.
function ntDictateStopIn(id) {
  if (_ntDictation && _ntDictation.host.id === id) ntDictateStop(true);
}

// Two pieces of text joined with one space, unless one side already has the whitespace.
function ntJoinSpoken(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (!a) return b;
  if (!b) return a;
  return /\s$/.test(a) || /^\s/.test(b) ? a + b : a + ' ' + b;
}

// The field while dictating: what was there when it started, the settled words, then the words still being heard.
function ntDictationText(base, finals, interim) {
  var heard = ntJoinSpoken(finals, interim).replace(/[ \t]+/g, ' ').trim();
  return heard ? ntJoinSpoken(base, heard) : String(base || '');
}

// One result event, read from its first result (the list holds the whole session): the settled words and the words
// still being heard. When cumulative (Android Chrome): it resends what it already settled inside a longer copy — that
// copy replaces the settled words, so nothing is written twice. Elsewhere results are separate segments, so a phrase
// said twice ("아니, 아니요 …") stays as said.
function ntDictationRead(results, cumulative) {
  var finals = '';
  var interim = '';
  var n = results && results.length ? results.length : 0;
  for (var i = 0; i < n; i++) {
    var r = results[i];
    var t = r && r[0] && r[0].transcript ? String(r[0].transcript) : '';
    if (!t) continue;
    if (!r.isFinal) {
      interim += t;
      continue;
    }
    var had = finals.trim();
    if (cumulative && had && t.trim().indexOf(had) === 0) finals = t.trim();
    else finals = ntJoinSpoken(finals, t);
  }
  var settled = finals.trim();
  var rest = interim.trim();
  if (cumulative && settled && rest.indexOf(settled) === 0) interim = rest.slice(settled.length);
  return { finals: finals, interim: interim };
}

// Why a dictation ended, in the page's words; '' for silence and a stop the page asked for (an utterance it could not
// match arrives as a nomatch event, then an end: it listens again). On Android (Chrome or
// Samsung Internet on a Galaxy) the recogniser is Google's speech app on the phone, so the words name what to turn on.
function ntDictationErrorText(code, android) {
  switch (String(code || '')) {
    case 'no-speech':
    case 'aborted':
      return '';
    case 'not-allowed':
      if (android)
        return '마이크 권한이 없어 받아쓸 수 없습니다 — 주소창의 사이트 권한과 휴대폰 설정 › 애플리케이션 › 이 브라우저 › 권한에서 마이크를 허용해 주세요';
      return '마이크 권한이 없어 받아쓸 수 없습니다 — 브라우저 설정에서 마이크를 허용해 주세요';
    case 'service-not-allowed':
      if (android)
        return '이 휴대폰의 음성 인식이 꺼져 있습니다 — 설정 › 애플리케이션에서 ‘Google 음성 인식 및 합성’과 ‘Google’ 앱을 켜 주세요';
      return '이 브라우저에서 받아쓰기가 꺼져 있습니다 — iPhone은 설정 › 일반 › 키보드에서 받아쓰기를 켜 주세요';
    case 'audio-capture':
      return '마이크를 찾지 못했습니다 — 마이크 연결을 확인해 주세요';
    case 'network':
      return '음성 인식 서비스에 연결하지 못했습니다 — 네트워크를 확인해 주세요';
    case 'language-not-supported':
      if (android) return '이 휴대폰의 음성 인식이 한국어를 지원하지 않습니다 — ‘Google 음성 인식 및 합성’을 업데이트해 주세요';
      return '이 브라우저는 한국어 받아쓰기를 지원하지 않습니다';
    default:
      return '받아쓰기를 계속하지 못했습니다 — 다시 눌러 주세요';
  }
}

// Said plainly (not "말이 들리지 않아"): 'dead' — a recogniser that never opened the microphone (a red line: it does not
// work); 'mute' — three sessions that heard sound and gave back no words: a noisy room, or a recogniser that shows
// listening and returns nothing (Samsung Internet) — the status line says what to try if it keeps happening.
function ntDictationDeadText(kind, android) {
  var fix = android
    ? '설정 › 애플리케이션에서 ‘Google 음성 인식 및 합성’을 켜거나 업데이트하고, 안 되면 Chrome에서 열어 주세요'
    : '다른 브라우저(Chrome·Safari)에서 열어 주세요';
  if (kind === 'mute') return '말소리는 들렸지만 글자로 바뀐 것이 없어 멈췄습니다 — 계속 이러면 ' + fix;
  return '이 브라우저의 음성 인식이 마이크를 열지 못했습니다 — ' + fix;
}

// A promise's answer, or the fallback when it takes longer than ms.
function ntWithin(p, ms, fallback) {
  var timer = 0;
  return Promise.race([
    Promise.resolve(p),
    new Promise(function (resolve) {
      timer = setTimeout(function () {
        resolve(fallback);
      }, ms);
    }),
  ]).finally(function () {
    clearTimeout(timer);
  });
}

// Where this dictation is processed, asked of Chrome's on-device Web Speech (139+, desktop): 'local' when Korean is
// on this device; for 'downloadable' — also Chrome's answer until this site has asked once, for privacy — install()
// in this press: a language already there answers at once ('local'), a real download goes on in the background and
// this dictation runs through the browser's service ('installing'). Anything else, or a slow answer: 'service'.
async function ntDictationLocal(Rec) {
  var q = { langs: [NT_DICTATION_LANG], processLocally: true };
  try {
    var a = await ntWithin(Rec.available(q), 1500, 'timeout');
    if (a === 'available') return 'local';
    if (a !== 'downloadable' || typeof Rec.install !== 'function') return 'service';
    var ok = await ntWithin(Rec.install(q), 1500, 'pending');
    if (ok === true) return 'local';
    return ok === 'pending' ? 'installing' : 'service';
  } catch (e) {
    return 'service';
  }
}

// Apple's speech engine — Safari on a Mac, any browser on an iPhone or iPad (all WebKit): on the device for Korean
// (WebKit asks Apple for on-device recognition whenever the language has it).
function ntIsAppleSpeech(w) {
  var ua = String((w && w.navigator && w.navigator.userAgent) || '');
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua);
}

// Android — Chrome or Samsung Internet on a Galaxy: the recogniser is the phone's own (Google's speech app), which a
// page cannot keep on the device and which ends each session at the end of an utterance (continuous has no effect).
function ntIsAndroid(w) {
  var n = w && w.navigator;
  if (/Android/i.test(String((n && n.userAgent) || ''))) return true;
  var ud = n && n.userAgentData;
  return !!(ud && /Android/i.test(String(ud.platform || '')));
}

// The status line while it listens, saying where the words are processed.
function ntDictationStatus(where) {
  var how = {
    local: '이 기기에서 처리합니다',
    apple: '이 기기의 Apple 음성 인식으로 처리합니다',
    phone: '이 휴대폰의 음성 인식(Google — 기기 밖 서버를 쓸 수 있음)으로 처리합니다',
    installing: '이번에는 기기 밖, 브라우저의 음성 서비스로 처리합니다 (기기용 한국어 모델을 내려받는 중)',
    service: '기기 밖, 브라우저의 음성 서비스로 처리합니다',
  }[where];
  return '듣는 중… ' + (how ? how + ' · ' : '') + '다시 누르거나 키보드로 쓰면 멈춥니다';
}

// 받아쓰기 pressed: a recogniser for this dictation — ko-KR, the words while they are said (interimResults), until it
// is stopped (continuous; on Android one utterance per session, listened to again). It starts in the press itself
// unless Chrome's available() is asked first (Safari asks for the mic in the press). No question first (SSOT_5): the
// status line says where the words are processed.
async function ntDictateStart(host, auto) {
  host = host || ntDictationHost('nt');
  var w = typeof window !== 'undefined' ? window : null;
  var Rec = ntDictationEngine(w);
  var el = host.el();
  // The new task's composer is never held by a launch (it left the dialog at once — SSOT 2026-11-02 T1); a session
  // note is, while its files are read.
  var engine = ntDictationChoice();
  if ((!Rec && engine === 'device') || !el || (host.id !== 'nt' && _pcSending)) return;
  // One microphone: a voice note recording keeps it.
  if (ntRecordingNow()) {
    host.status('음성 녹음 중에는 받아쓸 수 없습니다 — 녹음을 마치고 눌러 주세요', true);
    host.paint();
    return;
  }
  if (_ntDictation) {
    // Listening here already: nothing to do. Still settling the last words of a stopped one, or listening in the
    // other composer: drop that one (its words show already) and start here at once.
    if (_ntDictation.host.id === host.id && !_ntDictation.stopping) return;
    ntDictateStop(true);
  }
  if (engine === 'server' || engine === 'browser') {
    ntDictateStartWhisper(host, el, engine);
    return;
  }
  var android = ntIsAndroid(w);
  var d = {
    host: host,
    auto: !!auto,
    android: android,
    live: '',
    rec: null,
    base: String(el.value || ''),
    finals: '',
    interim: '',
    stopping: false,
    hard: false,
    heard: false,
    silent: 0,
    sessions: 0,
    error: '',
    bad: false,
    // This session opened the microphone (audiostart) / heard sound (speechstart); sessions in a row that never
    // opened it (a recogniser that does not work), and whether the silent run so far heard sound (ntDictationEnded).
    audio: false,
    spoke: false,
    dead: 0,
    spokeRun: false,
    // The microphone opened at least once in this dictation (its permission is a yes).
    opened: false,
    // Android refused a restart (still busy): one more try after a moment, once per stretch without words.
    retry: false,
    retried: false,
    // The session whose end was handled (an end the engine never sends is played once — ntDictationFallback).
    handled: 0,
    // This session was aborted by the browser (a hidden page); the moment before Android's retry (no session running).
    aborted: false,
    waiting: false,
    // Android Chrome repeats settled words in longer copies (ntDictationRead folds them there only).
    cumulative: android,
  };
  _ntDictation = d;
  host.clear();
  host.paint();
  // Where the words are processed: Apple's engine (on the device); the phone's own recogniser on Android (Chrome and
  // Samsung Internet on a Galaxy — a page cannot ask it to stay on the device, so available() is not asked there);
  // else Chrome's available() when it has one, or a speech service off the device (older Chrome, Edge).
  var where = ntIsAppleSpeech(w) ? 'apple' : android ? 'phone' : 'service';
  if (where === 'service' && typeof Rec.available === 'function') {
    d.live = '받아쓰기 준비 중…';
    host.status(d.live);
    where = await ntDictationLocal(Rec);
    if (_ntDictation !== d) return;
  }
  // Opened listening (SSOT_4) where the words stay on the device or the phone's own recogniser takes them (a Galaxy,
  // SSOT_5): elsewhere (desktop Chrome without Korean on it, Edge) it stays off, quietly — the press still starts it.
  if (auto && where !== 'local' && where !== 'apple' && where !== 'phone') {
    ntDictationEnd(d, '');
    return;
  }
  var rec;
  try {
    rec = new Rec();
    d.rec = rec;
    rec.lang = NT_DICTATION_LANG;
    rec.interimResults = true;
    // Android ignores continuous at best; Samsung Internet may give nothing in dictation mode. One utterance per
    // session there, and ntDictationEnded listens again.
    rec.continuous = !android;
    rec.maxAlternatives = 1;
    if (where === 'local') rec.processLocally = true;
    rec.onresult = function (e) {
      ntDictationHeard(d, e);
    };
    rec.onaudiostart = function () {
      d.audio = true;
      d.opened = true;
    };
    rec.onspeechstart = function () {
      d.spoke = true;
    };
    rec.onerror = function (e) {
      var code = e && e.error;
      if (code === 'aborted') d.aborted = true;
      if (ntPageHidden() && (android || d.aborted) && code !== 'aborted' && code !== 'no-speech') {
        d.error = NT_DICTATION_HIDDEN;
        d.bad = false;
        d.stopping = true;
        ntDictationFallback(d);
        return;
      }
      var why = ntDictationErrorText(code, android);
      if (!why) return;
      // A why the person acts on goes on the red error line.
      d.bad = true;
      if (code === 'not-allowed') {
        // Android reports its recogniser still busy (a dictation just dropped, a restart) as not-allowed too: one more
        // try after a moment (ntDictationEnded), once per stretch without words; refused again, it is the permission.
        if (android && !d.retried) {
          d.retried = true;
          d.retry = true;
          ntDictationFallback(d);
          return;
        }
        // iOS refusing a restart after the mic was open may want a fresh press: not a missing permission.
        if (!android && d.opened) {
          why = '받아쓰기가 멈췄습니다 — 다시 누르면 이어서 받아씁니다';
          d.bad = false;
        }
      }
      // A mic or a recogniser refused before it ever opened: the new task stops opening listening on this page (the
      // 받아쓰기 press still tries).
      if (!d.opened && /^(not-allowed|service-not-allowed|audio-capture)$/.test(String(code))) _ntDictationAutoOff = true;
      d.error = why;
      d.stopping = true;
      ntDictationFallback(d);
    };
    rec.onend = function () {
      ntDictationEnded(d);
    };
    ntDictationListen(d);
    d.live = ntDictationStatus(where);
    host.status(d.live);
    // The session panel has no status line: where the voice may leave the device, its toast says so.
    if (host.id === 'pc' && (where === 'service' || where === 'installing' || where === 'phone'))
      host.status(d.live, true);
  } catch (e) {
    ntDictationEnd(d, ntDictationErrorText('', android), true);
  }
}

// 받아쓰기 through Whisper (epic #737): the server's (#739 — the microphone streams to the server) or this browser's
// (#740 — a Web Worker on this device; the model downloads once). Its words come back as they settle — the settled
// ones and those still heard, like a recogniser's results. Opens listening like the device engine (the person chose
// it); a press, a key or sending stops it.
function ntDictateStartWhisper(host, el, engine) {
  var d = { host: host, engine: engine, live: '', base: String(el.value || ''), finals: '', interim: '', stopping: false, hard: false, srv: null };
  var name = engine === 'browser' ? '브라우저 위스퍼' : '서버 위스퍼';
  _ntDictation = d;
  host.clear();
  d.live = name + ' 준비 중…';
  host.status(d.live);
  host.paint();
  var start = engine === 'browser' ? dictationBrowserStart : dictationServerStart;
  d.srv = start({
    onProgress: function (pct) {
      if (_ntDictation !== d) return;
      d.live = name + ' 모델을 내려받는 중… ' + pct + '% (처음 한 번만)';
      host.status(d.live);
    },
    onReady: function (model) {
      if (_ntDictation !== d) return;
      d.live =
        '듣는 중… ' +
        name +
        '(' +
        (model || 'Whisper') +
        ')' +
        (engine === 'browser' ? '로 이 기기 안에서 처리합니다' : '로 처리합니다') +
        ' · 다시 누르거나 키보드로 쓰면 멈춥니다';
      host.status(d.live);
      if (host.id === 'pc') host.status(d.live, true);
    },
    onText: function (finals, interim) {
      if (d.hard || _ntDictation !== d) return;
      d.finals = finals;
      d.interim = interim;
      var cur = d.host.el();
      if (!cur) return;
      var text = ntDictationText(d.base, d.finals, d.interim);
      cur.value = text;
      d.host.text(text);
    },
    onError: function (code, message) {
      if (_ntDictation !== d) return;
      // A server without Whisper or a refused microphone: a why to act on (the red line). A dropped connection says
      // a press continues.
      var bad = code !== 'closed';
      var why = /^(unavailable|unsupported|model|failed)$/.test(String(code)) ? message + ' — 설정 › 받아쓰기에서 기기 기본으로 바꿀 수 있습니다' : message;
      ntDictationEnd(d, why, bad);
    },
    // The words are in (onText); why, when the server ended it (its time limit).
    onDone: function (final, why) {
      if (_ntDictation === d) ntDictationEnd(d, why || '');
    },
  });
}

// Does a result event carry any words?
function ntDictationAnyWords(results) {
  var n = results && results.length ? results.length : 0;
  for (var i = 0; i < n; i++) {
    var r = results[i];
    if (r && r[0] && String(r[0].transcript || '').trim()) return true;
  }
  return false;
}

// A result: the field becomes what was there + what is heard; the new task's draft and state follow (the composer
// sends no ui-input for a value the page sets).
function ntDictationHeard(d, e) {
  if (d.hard || _ntDictation !== d) return;
  var results = e && e.results;
  // Android's on-device recogniser sends results with no words between words, and may end an utterance with nomatch,
  // no final: one that comes right after words (within 1.2 s) is a placeholder — the shown words stay (and an end
  // keeps them as the start), only the time moves on. After a pause it is the boundary the fresh-list rule reads; on
  // other engines an empty list is a withdrawal (astra review, PR #719).
  if (d.android && !ntDictationAnyWords(results) && Date.now() - (d.at || 0) <= 1200) {
    d.at = Date.now();
    return;
  }
  var r0 = results && results.length ? results[0] : null;
  var first = r0 && r0[0] ? String(r0[0].transcript || '').trim() : '';
  var got = ntDictationRead(results, d.cumulative);
  var was = ntJoinSpoken(d.finals, d.interim).trim();
  var now = ntJoinSpoken(got.finals, got.interim).trim();
  var at = Date.now();
  // A new utterance in a fresh list (real Chrome, after a pause, drops an utterance it never finalised — no isFinal,
  // no end): the words that show stay as the start, so nothing said disappears. Only two signs count, so a revision
  // is never doubled: a settled first result that is gone (a final does not change inside a list), or — after a
  // pause — a list holding less than half of what showed.
  var fresh =
    (d.firstFinal && d.first && now.indexOf(d.first) !== 0) ||
    (!d.firstFinal && at - (d.at || at) > 1200 && now.length * 2 < was.length);
  if (was && fresh) d.base = ntDictationText(d.base, d.finals, d.interim);
  d.first = first;
  d.firstFinal = !!(r0 && r0.isFinal);
  d.at = at;
  d.finals = got.finals;
  d.interim = got.interim;
  // Words, not whitespace, count as heard (three sessions without words still end it).
  if (ntDictationAnyWords(results)) {
    d.heard = true;
    d.silent = 0;
    d.retried = false;
  }
  var el = d.host.el();
  if (!el) return;
  var text = ntDictationText(d.base, d.finals, d.interim);
  el.value = text;
  d.host.text(text);
}

// The page went to the background (another app, the screen off): Android — or any browser that aborted the session —
// refuses a restart there (as not-allowed, or a network error) — the dictation stops, saying a press continues,
// instead of calling it a missing permission. Desktop Chrome keeps listening in a background tab and restarts there:
// it goes on (fable review R2 P2).
var NT_DICTATION_HIDDEN = '다른 화면으로 가서 받아쓰기를 멈췄습니다 — 다시 누르면 이어서 받아씁니다';
function ntPageHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

// An error with no end after it (Edge can go silent): the end is played after 3 s, once per session.
function ntDictationFallback(d) {
  var n = d.sessions;
  setTimeout(function () {
    if (d.sessions === n && d.handled !== n) ntDictationEnded(d);
  }, 3000);
}

// One recognition session. One that answers nothing in 12 s — no audiostart, no words (an Android recogniser that
// cannot be reached raises a toast and sends the page no event at all) — is a recogniser that does not work.
function ntDictationListen(d) {
  d.rec.start();
  d.sessions++;
  ntDictationWatch(d, d.sessions, 0);
}

// The watch of session n: a session with no audiostart and no words.
// - Before the mic has opened once in this dictation (12 s): audiostart comes only after the yes, so while the browser
//   still asks for the mic (permission 'prompt') it waits, up to a minute, then says it is waiting for that yes; it
//   waits once more anyway (iOS asks for speech recognition separately). Still silent with the mic granted: the
//   recogniser does not work — the red line, and the new task stops opening listening. Denied: the mic's why.
// - After (30 s): the recogniser is proven, so a slow restart is not a broken one (grok review R2 P1) — but a restart
//   that never answers is let go, saying a press continues, without the red line or the auto-start (astra R5).
function ntDictationWatch(d, n, waited) {
  var proven = d.opened;
  var idle = function () {
    return _ntDictation === d && !d.hard && !d.stopping && d.sessions === n && !d.audio && !d.heard;
  };
  var letGo = function (why, bad) {
    d.hard = true;
    ntDictationEnd(d, why, bad);
    try {
      d.rec.abort();
    } catch (e) {}
  };
  setTimeout(
    function () {
      if (!idle()) return;
      if (proven) {
        letGo('받아쓰기가 멈췄습니다 — 다시 누르면 이어서 받아씁니다', false);
        return;
      }
      ntDictationMicState().then(function (state) {
        if (!idle()) return;
        if ((state === 'prompt' && waited < 4) || waited < 1) {
          ntDictationWatch(d, n, waited + 1);
          return;
        }
        if (state === 'prompt') {
          letGo('마이크 허용을 기다리다 받아쓰기를 멈췄습니다 — 허용한 뒤 다시 눌러 주세요', false);
          return;
        }
        if (state === 'granted' || state === 'denied') _ntDictationAutoOff = true;
        letGo(
          state === 'denied' ? ntDictationErrorText('not-allowed', d.android) : ntDictationDeadText('dead', d.android),
          true,
        );
      });
    },
    proven ? 30000 : 12000,
  );
}

// The microphone permission as the browser says it: 'granted', 'prompt', 'denied', or '' when it cannot say.
function ntDictationMicState() {
  try {
    var w = typeof window !== 'undefined' ? window : null;
    var p = w && w.navigator && w.navigator.permissions;
    if (!p || typeof p.query !== 'function') return Promise.resolve('');
    return Promise.resolve(p.query({ name: 'microphone' })).then(
      function (st) {
        return String((st && st.state) || '');
      },
      function () {
        return '';
      },
    );
  } catch (e) {
    return Promise.resolve('');
  }
}

// The recogniser ended. Stopped or failed: the dictation lets go. Ended by itself (iOS after a pause, Android after
// each utterance, Chrome after a while): it listens again with the words so far as its start; three sessions in a row
// without words end it — said as silence, or, when sound was heard (a noisy room, Samsung Internet returning nothing),
// with what to try. Two sessions in a row that never opened the microphone are a recogniser that does not work: it
// ends on the red line, and the new task stops opening listening.
function ntDictationEnded(d) {
  if (d.hard || _ntDictation !== d || d.handled === d.sessions) return;
  d.handled = d.sessions;
  if (d.stopping) {
    ntDictationEnd(d, d.error, d.bad);
    return;
  }
  d.base = ntDictationText(d.base, d.finals, d.interim);
  d.finals = '';
  d.interim = '';
  var aborted = d.aborted;
  d.aborted = false;
  if (ntPageHidden() && (d.android || aborted)) {
    ntDictationEnd(d, NT_DICTATION_HIDDEN);
    return;
  }
  if (d.retry) {
    // Android refused the restart (still busy): listen again after a moment, unless the dictation ended meanwhile.
    d.retry = false;
    d.heard = false;
    d.audio = false;
    d.spoke = false;
    d.waiting = true;
    setTimeout(function () {
      d.waiting = false;
      if (_ntDictation !== d || d.hard || d.stopping) return;
      if (ntPageHidden() && d.android) {
        ntDictationEnd(d, NT_DICTATION_HIDDEN);
        return;
      }
      try {
        ntDictationListen(d);
      } catch (e) {
        ntDictationEnd(d, ntDictationErrorText('', d.android), true);
      }
    }, 400);
    return;
  }
  // Only before the mic has ever opened: after that the recogniser is proven, and empty sessions are a silent run.
  d.dead = !d.opened && !d.heard && !d.audio ? d.dead + 1 : 0;
  if (d.dead >= 2) {
    _ntDictationAutoOff = true;
    ntDictationEnd(d, ntDictationDeadText('dead', d.android), true);
    return;
  }
  d.spokeRun = !d.heard && (d.spokeRun || d.spoke);
  d.silent = d.heard ? 0 : d.silent + 1;
  d.heard = false;
  d.audio = false;
  d.spoke = false;
  if (d.silent >= 3) {
    ntDictationEnd(d, d.spokeRun ? ntDictationDeadText('mute', d.android) : '말이 들리지 않아 받아쓰기를 멈췄습니다');
    return;
  }
  try {
    ntDictationListen(d);
  } catch (e) {
    ntDictationEnd(d, ntDictationErrorText('', d.android), true);
  }
}

// The dictation is over: the tool lets go, and the page says why (or nothing) — bad: a why the person acts on.
function ntDictationEnd(d, why, bad) {
  if (_ntDictation === d) _ntDictation = null;
  d.stopping = true;
  d.host.status(why || '', true, !!(why && bad));
  d.host.paint();
}

// Stop the dictation. Soft (the tool pressed again): the recogniser settles what it heard, and that still lands.
// Hard (the person types, sends or closes the sheet): what is still coming is dropped; the field keeps what it shows.
function ntDictateStop(hard) {
  var d = _ntDictation;
  if (!d) return;
  if (d.engine === 'server' || d.engine === 'browser') {
    if (hard) {
      d.hard = true;
      ntDictationEnd(d, '');
      if (d.srv) d.srv.abort();
      return;
    }
    if (d.stopping) return;
    d.stopping = true;
    d.live = '마무리하는 중… 마지막 말을 받아쓰고 있습니다';
    d.host.status(d.live);
    d.host.paint();
    if (d.srv) d.srv.stop();
    // The last words arrive with done — behind one transcription in flight and other dictations on the server's one
    // worker (20 s allowed each), or from this browser's WebAssembly, that can take a while: a minute end to end. One
    // that never answers does not hold the tool for ever, and says what was lost. The minute starts when the server's
    // model is loaded: a stop can come before that (the server ends a load that does not finish).
    var lastWords = function () {
      setTimeout(function () {
        if (_ntDictation !== d) return;
        d.hard = true;
        ntDictationEnd(d, '마지막 말이 제때 오지 않아 보이는 글자까지만 남겼습니다', true);
        if (d.srv) d.srv.abort();
      }, 60000);
    };
    if (d.srv && d.srv.whenLoaded) d.srv.whenLoaded(lastWords);
    else lastWords();
    return;
  }
  if (hard) {
    d.hard = true;
    ntDictationEnd(d, '');
    try {
      if (d.rec) d.rec.abort();
    } catch (e) {}
    return;
  }
  if (d.stopping) return;
  d.stopping = true;
  d.host.paint();
  // No session running (none yet, or the moment before Android's retry): nothing to settle — let go at once.
  if (!d.rec || d.waiting) {
    ntDictationEnd(d, '');
    return;
  }
  try {
    d.rec.stop();
  } catch (e) {
    ntDictationEnd(d, '');
    return;
  }
  // A recogniser that never confirms the stop (Edge can go silent) does not hold the tool: let go after 3 s.
  setTimeout(function () {
    if (_ntDictation === d) ntDictateStop(true);
  }, 3000);
}

// A composer's ui-tool (the new task's, or the session panel's with its host): 받아쓰기 is the page's one tool (the
// voice note and the camera are the element's own).
function ntOnComposerTool(e, host) {
  var t = e && e.detail;
  if (!t || t.id !== 'dictate') return;
  var h = host || ntDictationHost('nt');
  if (t.pressed) ntDictateStart(h);
  else if (_ntDictation && _ntDictation.host.id === h.id) ntDictateStop(false);
}

// Is a voice note recording in a composer still on the page (a composer swapped out mid-recording never says it
// stopped — it is dropped here)?
function ntRecordingNow() {
  _recording = _recording.filter(function (el) {
    return el && el.isConnected !== false;
  });
  return _recording.length > 0;
}

`;

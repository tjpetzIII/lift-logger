/* Lift Logger: iPhone-first logging screen for the "Strength log" tab.
 * Everything shown comes from the sheet at runtime (sessions, exercises, sets, targets,
 * plan weights), so edits to the program in the sheet show up on the next sync. */
(() => {
  'use strict';
  const CFG = window.LL_CONFIG || {};
  const $ = s => document.querySelector(s);
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('ll_' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('ll_' + k, JSON.stringify(v)); } catch (e) {} },
  };
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------- access token ----------
   * iOS keeps home-screen apps' storage separate from Safari, so the token can arrive
   * via the URL hash (setup link / bookmarked URL) or be pasted once. */
  const hashTok = (location.hash.match(/token=([\w-]{16,})/) || [])[1];
  if (hashTok) LS.set('token', hashTok);
  if (hashTok && standalone) history.replaceState(null, '', location.pathname);
  let token = LS.get('token', null);

  /* ---------- state ---------- */
  const st = {
    sessions: LS.get('sessions', []),
    current: null,          // session detail
    currentId: LS.get('currentId', null),
    sel: null,              // { ex: exercise name, set: index }
    wOpen: {}, nOpen: {},   // weight editor / notes open per exercise
    loading: false, lastSync: 0,
  };
  let queue = LS.get('queue', []);   // pending writes, persisted so nothing is lost if the app is closed
  let nextId = LS.get('qid', 1);
  const inflight = new Set();

  /* ---------- API ---------- */
  async function api(body) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 25000);
    try {
      const res = await fetch(CFG.apiUrl, {
        method: 'POST', redirect: 'follow', signal: ctl.signal,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // "simple" request: no CORS preflight
        body: JSON.stringify(Object.assign({ token }, body)),
      });
      const j = await res.json();
      if (!j.ok) { const e = new Error(j.error || 'error'); e.server = true; throw e; }
      return j;
    } finally { clearTimeout(t); }
  }

  /* ---------- helpers ---------- */
  const todayISO = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const fmtDate = iso => { if (!iso) return ''; const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); };
  // "STRENGTH B (UPPER + SWIM PREP) (recovery week)" -> "Strength B: upper + swim prep"
  const sessionLabel = name => {
    const n = String(name || '').replace(/\s*\(recovery week\)/i, '').trim();
    const m = n.match(/^strength\s+([a-z])\s*\((.*)\)$/i);
    if (m) return 'Strength ' + m[1].toUpperCase() + ': ' + m[2].toLowerCase();
    const s = n.toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1);
  };
  const roleClass = r => { const k = String(r || '').toLowerCase().trim(); return ['heavy', 'support', 'secondary', 'accessory'].includes(k) ? ' role-' + k : ''; };
  const num = v => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const firstInt = s => { const m = String(s).match(/\d+/); return m ? Number(m[0]) : null; };
  const isSecs = ex => /\d\s*s(ec)?\b/i.test(ex.target);
  const isAssist = ex => /assist/i.test(ex.exercise);
  const setCount = ex => Math.max(1, Math.min(num(ex.sets) || 1, ex.reps.length));
  const curIdx = () => st.sessions.findIndex(s => s.id === st.currentId);

  function defaultSession() {
    const today = todayISO(), dated = st.sessions.filter(s => s.date);
    const s = dated.find(s => s.date === today && s.logged < s.exercises) || dated.find(s => s.date >= today) || st.sessions[st.sessions.length - 1];
    return s ? s.id : null;
  }

  /* ---------- local edits + write queue ---------- */
  function setField(ex, field, value) {
    if (field.startsWith('set')) ex.reps[Number(field.slice(3)) - 1] = value;
    else ex[field] = value;
  }
  function pendingFor(sessionId, exName, field) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i];
      if (q.session === sessionId && q.exercise === exName && q.field === field) return q;
    }
    return null;
  }
  function edit(ex, field, value) {
    value = value === '' || value == null ? '' : String(value);
    setField(ex, field, value);
    const sid = st.current.id;
    queue = queue.filter(q => inflight.has(q.id) || !(q.session === sid && q.exercise === ex.exercise && q.field === field));
    queue.push({ id: nextId++, session: sid, exercise: ex.exercise, row: ex.row, field, value });
    LS.set('queue', queue); LS.set('qid', nextId);
    cacheCurrent(); render(); flushSoon(400);
  }
  function overlayPending(sess) {   // keep unsynced edits visible over fresh sheet data
    queue.filter(q => q.session === sess.id).forEach(q => {
      const ex = sess.exercises.find(e => e.exercise === q.exercise);
      if (ex) setField(ex, q.field, q.value);
    });
    return sess;
  }

  let flushing = false, flushTimer = null, backoff = 2000, lastFailed = false;
  function flushSoon(ms) { clearTimeout(flushTimer); flushTimer = setTimeout(flush, ms == null ? 0 : ms); }
  async function flush() {
    flushTimer = null;
    if (flushing || !queue.length || !token) return status();
    flushing = true; status();
    const batch = queue.slice();
    batch.forEach(q => inflight.add(q.id));
    try {
      const j = await api({ action: 'write', writes: batch });
      const sent = new Set(batch.map(q => q.id));
      queue = queue.filter(q => !sent.has(q.id));
      LS.set('queue', queue);
      backoff = 2000; lastFailed = false;
      mergeRows(j.rows || []);
      if (j.rejected && j.rejected.length) {
        toast(j.rejected.length + ' entr' + (j.rejected.length > 1 ? 'ies' : 'y') +
          " couldn't be saved because the plan changed in the sheet (" +
          j.rejected.map(r => r.exercise + ' ' + r.field + '=' + r.value).join(', ') + '). Reloaded the latest plan.');
        refresh(true);
      }
    } catch (e) {
      if (e.server && e.message === 'unauthorized') { token = null; LS.set('token', null); render(); }
      else { lastFailed = true; backoff = Math.min(backoff * 2, 60000); flushSoon(backoff); }
    } finally {
      batch.forEach(q => inflight.delete(q.id));
      flushing = false; status();
      if (queue.length && !flushTimer) flushSoon(300);
    }
  }
  function mergeRows(rows) {
    if (!st.current) return;
    rows.forEach(r => {
      const ex = st.current.exercises.find(e => e.exercise === r.exercise);
      if (!ex) return;
      ['planLb', 'total', 'result', 'e1rm', 'sets', 'target', 'role'].forEach(k => { ex[k] = r[k]; });
      ex.row = r.row;
      ['actualLb', 'rir', 'notes'].forEach(k => { if (!pendingFor(st.current.id, ex.exercise, k)) ex[k] = r[k]; });
      r.reps.forEach((v, i) => { if (!pendingFor(st.current.id, ex.exercise, 'set' + (i + 1))) ex.reps[i] = v; });
    });
    cacheCurrent(); render();
  }

  /* ---------- loading (always from the sheet, cache only as offline fallback) ---------- */
  function cacheCurrent() { if (st.current) LS.set('sess:' + st.current.id, st.current); }
  async function refresh(keepSelection) {
    if (!token || st.loading) return;
    st.loading = true; status();
    try {
      const j = await api({ action: 'sessions' });
      st.sessions = j.sessions; LS.set('sessions', st.sessions);
      const dayChanged = LS.get('openedOn', '') !== todayISO();
      if (!keepSelection && dayChanged) st.currentId = null;
      if (!st.sessions.some(s => s.id === st.currentId)) st.currentId = defaultSession();
      LS.set('openedOn', todayISO());
      await loadSession(st.currentId);
      st.lastSync = Date.now();
    } catch (e) {
      if (e.server && e.message === 'unauthorized') { token = null; LS.set('token', null); }
      if (!st.current && st.currentId) st.current = LS.get('sess:' + st.currentId, null);
    } finally { st.loading = false; render(); status(); }
  }
  async function loadSession(id, depth) {
    if (!id) { st.current = null; return; }
    st.currentId = id; LS.set('currentId', id);
    const cached = LS.get('sess:' + id, null);
    if (cached && (!st.current || st.current.id !== id)) { st.current = overlayPending(cached); render(); }
    try {
      const j = await api({ action: 'session', id });
      st.current = overlayPending(j.session); cacheCurrent();
    } catch (e) {
      if (e.server && e.message === 'session-not-found' && !depth) {   // session renamed/moved in the sheet
        const j = await api({ action: 'sessions' });
        st.sessions = j.sessions; LS.set('sessions', st.sessions);
        return loadSession(defaultSession(), 1);
      }
      if (!cached) throw e;
    }
  }
  async function go(id) { st.sel = null; st.wOpen = {}; st.nOpen = {}; window.scrollTo(0, 0); st.loading = true; status(); try { await loadSession(id); } catch (e) {} st.loading = false; render(); status(); }

  /* ---------- rendering ---------- */
  function status() {
    const el = $('#status');
    const n = queue.length;
    if (!token) { el.textContent = 'Not connected'; el.className = 'err'; return; }
    if (n && (!navigator.onLine || (lastFailed && !flushing))) { el.textContent = n + ' waiting to sync'; el.className = 'warn'; }
    else if (n) { el.textContent = 'Saving…'; el.className = ''; }
    else if (st.loading) { el.textContent = 'Syncing…'; el.className = ''; }
    else if (!navigator.onLine) { el.textContent = 'Offline'; el.className = 'warn'; }
    else { el.textContent = 'Saved'; el.className = 'ok'; }
  }

  let renderDeferred = false;
  function render() {
    const main = $('#main'), a = document.activeElement;
    // Don't rebuild the screen under the keyboard (would drop a half-typed note); redo on blur.
    if (a && main.contains(a) && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT')) { renderDeferred = true; return; }
    renderDeferred = false;
    if (!CFG.apiUrl) { main.innerHTML = '<div class="setup"><h1>Not configured</h1><p>config.js has no API URL.</p></div>'; return; }
    if (!token) return renderSetup(main);
    const i = curIdx(), s = st.current;
    $('#prev').disabled = i <= 0; $('#next').disabled = i < 0 || i >= st.sessions.length - 1;
    if (!s) { $('#tMain').textContent = 'Lifts'; $('#tSub').textContent = ''; $('#progress').textContent = '';
      main.innerHTML = '<div class="empty">' + (st.loading ? 'Loading your plan from the sheet…' : 'No sessions found. Add a session block to the Strength log tab, then tap Sync.') + '</div>'; return; }
    $('#tMain').textContent = s.date === todayISO() ? 'Today' : (s.date ? fmtDate(s.date) : 'Session');
    $('#tSub').textContent = sessionLabel(s.name) + (s.week != null ? ', week ' + s.week : '') + (s.recovery ? ' (recovery)' : '');
    const doneN = s.exercises.filter(ex => ex.reps.slice(0, setCount(ex)).every(v => v !== '' && v != null)).length;
    $('#progress').textContent = s.exercises.length ? (doneN === s.exercises.length ? 'All ' + doneN + ' lifts logged' : doneN + ' of ' + s.exercises.length + ' lifts logged') : '';
    const summ = st.sessions[i];   // keep the list's "logged" count in step with local edits
    if (summ) { summ.logged = s.exercises.filter(ex => ex.reps.some(v => v !== '' && v != null)).length; summ.exercises = s.exercises.length; }
    main.innerHTML = s.exercises.map(card).join('') || '<div class="empty">This session has no exercises yet. Add rows under it in the Strength log, then tap Sync.</div>';
    st.landing = null;
  }

  function card(ex, k) {
    const n = setCount(ex), plan = num(ex.planLb), act = num(ex.actualLb), secs = isSecs(ex);
    const used = act != null ? act : plan, tgt = firstInt(ex.target), unit = secs ? 's' : 'reps';
    // load shown top-right: the number, or the sheet's word for unweighted work
    let load;
    if (plan != null) load = '<p class="load">' + used + '<small>' + (isAssist(ex) ? 'lb assist' : 'lb') + '</small></p>';
    else if (/^bw$/i.test(ex.planLb)) load = '<p class="load word">Bodyweight</p>';
    else load = ex.planLb ? '<p class="load word">' + esc(ex.planLb.charAt(0).toUpperCase() + ex.planLb.slice(1)) + '</p>' : '';
    const role = String(ex.role || '').toLowerCase();
    let rx = esc(ex.sets) + ' sets of ' + esc(ex.target) + (secs ? '' : ' reps') + (role ? ', ' + esc(role) : '');
    if (act != null && plan != null && act !== plan) rx += '. <span class="changed">Planned ' + plan + ' lb</span>';
    // the bar: one plate per set, loaded from the collar outward
    let plates = '';
    for (let i = 0; i < n; i++) {
      const v = ex.reps[i], filled = v !== '' && v != null;
      const sel = st.sel && st.sel.ex === ex.exercise && st.sel.set === i;
      const short = filled && tgt != null && Number(v) < tgt;
      const landing = st.landing && st.landing.ex === ex.exercise && st.landing.set === i;
      plates += '<button class="plate' + (filled ? (short ? ' short' : ' loaded') : '') + (sel ? ' sel' : '') + (landing ? ' landing' : '') +
        '" data-act="chip" data-k="' + k + '" data-i="' + i + '" aria-label="Set ' + (i + 1) + ': ' + (filled ? esc(v) + ' ' + unit : 'not logged, tap to log ' + (tgt != null ? tgt : '')) + '">' +
        (filled ? esc(v) : (tgt != null ? tgt : '+')) + '<small>' + (filled ? unit : 'set ' + (i + 1)) + '</small></button>';
    }
    let stepper = '';
    if (st.sel && st.sel.ex === ex.exercise) {
      const v = ex.reps[st.sel.set];
      stepper = '<div class="stepper"><button data-act="dec" data-k="' + k + '" aria-label="One less">−</button><span class="val">' +
        (v === '' ? '–' : esc(v)) + '</span><button data-act="inc" data-k="' + k + '" aria-label="One more">+</button>' +
        '<button class="quiet" data-act="clear" data-k="' + k + '">Clear</button><button class="go" data-act="done">Done</button></div>';
    }
    const weight = plan != null && st.wOpen[ex.exercise]
      ? '<div class="wedit"><button data-act="wdec" data-k="' + k + '" aria-label="5 lb less">−5</button><input type="number" inputmode="decimal" aria-label="Weight used in lb" data-act="wset" data-k="' + k + '" value="' + used + '"><button data-act="winc" data-k="' + k + '" aria-label="5 lb more">+5</button><button class="quiet" data-act="wplan" data-k="' + k + '">Use planned</button></div>'
      : '';
    const rir = plan != null ? '<div class="rir" role="group" aria-label="Reps in reserve"><span>RIR</span>' + [0, 1, 2, 3, 4].map(r =>
      '<button class="' + (String(ex.rir) === String(r) ? 'on' : '') + '" data-act="rir" data-k="' + k + '" data-v="' + r + '">' + r + '</button>').join('') + '</div>' : '';
    const notesOpen = st.nOpen[ex.exercise] || ex.notes;
    let res = '';
    const allIn = ex.reps.slice(0, n).every(v => v !== '' && v != null);   // the sheet says Miss until every set is in
    if (!allIn) res = '';
    else {
      const goal = tgt != null ? n * tgt : null, of = goal ? ' of ' + goal : '';
      if (ex.result === 'Hit') res = '<p class="result"><b class="hit">Hit</b>, ' + esc(ex.total) + of + ' ' + unit + '. ' + (plan != null ? (isAssist(ex) ? 'Next session: 5 lb less assist.' : 'Next session: +5 lb.') : '') + '</p>';
      else if (ex.result) res = '<p class="result"><b class="miss">Missed</b>, ' + esc(ex.total) + of + ' ' + unit + '. ' + (plan != null ? 'Same weight next session.' : '') + '</p>';
    }
    return '<section class="lift' + roleClass(ex.role) + '">' +
      '<div class="lift-head"><h2>' + esc(ex.exercise) + '</h2>' + load + '</div>' +
      '<p class="rx">' + rx + '</p><div class="bar">' + plates + '</div>' + stepper +
      '<div class="tools">' + (plan != null ? '<button class="tool" data-act="wtoggle" data-k="' + k + '">' + (st.wOpen[ex.exercise] ? 'Hide weight' : 'Change weight') + '</button>' : '') +
      (notesOpen ? '' : '<button class="tool" data-act="note" data-k="' + k + '">Add note</button>') + rir + '</div>' + weight +
      (notesOpen ? '<textarea data-act="notes" data-k="' + k + '" aria-label="Notes" placeholder="How did it feel?">' + esc(ex.notes) + '</textarea>' : '') + res + '</section>';
  }

  function renderSetup(main) {
    $('#tMain').textContent = 'Lifts'; $('#tSub').textContent = 'Setup';
    if (!standalone && hashTok) {
      main.innerHTML = '<div class="setup"><h1>Add Lifts to your home screen</h1><ol>' +
        '<li>Tap the <b>Share</b> button in Safari.</li><li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li>' +
        '<li>Open <b>Lifts</b> from your home screen. If it asks for a code, paste this one:</li></ol>' +
        '<p><code>' + esc(hashTok) + '</code></p><button class="big" data-act="copy">Copy code</button>' +
        '<p><a href="#" data-act="usehere">Use it in Safari instead</a></p></div>';
      return;
    }
    main.innerHTML = '<div class="setup"><h1>Connect to your log</h1><p>Paste the access code from your setup link.</p>' +
      '<input id="codeIn" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Access code">' +
      '<button class="big" data-act="savecode">Connect</button></div>';
  }

  /* ---------- interactions ---------- */
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act, ex = st.current && st.current.exercises[Number(b.dataset.k)];
    switch (act) {
      case 'chip': {
        const i = Number(b.dataset.i), v = ex.reps[i];
        if (v === '' || v == null) {
          // select + mark before edit(), which does the single redraw (a second one would cut the slide-on short)
          st.sel = { ex: ex.exercise, set: i }; st.landing = { ex: ex.exercise, set: i }; startRest();
          return edit(ex, 'set' + (i + 1), firstInt(ex.target) != null ? firstInt(ex.target) : 0);
        } else st.sel = (st.sel && st.sel.ex === ex.exercise && st.sel.set === i) ? null : { ex: ex.exercise, set: i };
        return render();
      }
      case 'inc': case 'dec': {
        const f = 'set' + (st.sel.set + 1), cur = num(ex.reps[st.sel.set]) || 0, step = isSecs(ex) ? 5 : 1;
        return edit(ex, f, Math.max(0, cur + (act === 'inc' ? step : -step)));
      }
      case 'clear': { const f = 'set' + (st.sel.set + 1); st.sel = null; return edit(ex, f, ''); }
      case 'done': st.sel = null; return render();
      case 'wtoggle': st.wOpen[ex.exercise] = !st.wOpen[ex.exercise]; return render();
      case 'winc': case 'wdec': {
        const base = num(ex.actualLb) != null ? num(ex.actualLb) : num(ex.planLb);
        const v = Math.max(0, base + (act === 'winc' ? 5 : -5));
        return edit(ex, 'actualLb', v === num(ex.planLb) ? '' : v);
      }
      case 'wplan': return edit(ex, 'actualLb', '');
      case 'rir': return edit(ex, 'rir', String(ex.rir) === b.dataset.v ? '' : b.dataset.v);
      case 'note': st.nOpen[ex.exercise] = true; render(); { const t = document.querySelector('textarea[data-k="' + b.dataset.k + '"]'); if (t) t.focus(); } return;
      case 'copy': navigator.clipboard && navigator.clipboard.writeText(hashTok).then(() => { b.textContent = 'Copied ✓'; }); return;
      case 'usehere': e.preventDefault(); token = hashTok; render(); refresh(); return;
      case 'savecode': {
        const v = ($('#codeIn').value || '').trim().replace(/^.*token=/, '');
        if (v.length < 16) return toast('That code looks too short.');
        token = v; LS.set('token', v); render(); refresh(); return;
      }
    }
  });
  document.addEventListener('change', e => {
    const t = e.target, act = t.dataset && t.dataset.act;
    if (!act || !st.current) return;
    const ex = st.current.exercises[Number(t.dataset.k)];
    if (act === 'notes' && t.value !== ex.notes) edit(ex, 'notes', t.value);
    if (act === 'wset') { const v = num(t.value); edit(ex, 'actualLb', v == null || v === num(ex.planLb) ? '' : v); }
  });
  document.addEventListener('focusout', () => setTimeout(() => { if (renderDeferred) render(); }, 0));
  $('#prev').onclick = () => { const i = curIdx(); if (i > 0) go(st.sessions[i - 1].id); };
  $('#next').onclick = () => { const i = curIdx(); if (i >= 0 && i < st.sessions.length - 1) go(st.sessions[i + 1].id); };
  $('#refresh').onclick = () => { flushSoon(); refresh(true); };
  $('#titleBtn').onclick = openList;
  $('#sheetClose').onclick = () => { $('#sheet').hidden = true; };

  function openList() {
    if (!st.sessions.length) return;
    const today = todayISO();
    let html = '', wk = null;
    st.sessions.forEach(s => {
      if (s.week !== wk) { wk = s.week; html += '<div class="wk">Week ' + (wk == null ? '?' : wk) + (s.recovery ? ', recovery' : '') + '</div>'; }
      html += '<button class="srow' + (s.id === st.currentId ? ' cur' : '') + (s.date === today ? ' today' : '') + '" data-sid="' + esc(s.id) + '">' +
        '<span class="d">' + (s.date === today ? 'Today' : fmtDate(s.date)) + '</span><span class="n">' + esc(sessionLabel(s.name)) + '</span>' +
        '<span class="c' + (s.logged >= s.exercises && s.exercises ? ' full' : '') + '">' + (s.logged ? (s.logged >= s.exercises ? 'Done' : s.logged + '/' + s.exercises) : '') + '</span></button>';
    });
    $('#sheetList').innerHTML = html;
    $('#sheet').hidden = false;
    const cur = $('#sheetList .cur'); if (cur) cur.scrollIntoView({ block: 'center' });
  }
  $('#sheetList').addEventListener('click', e => {
    const r = e.target.closest('[data-sid]'); if (!r) return;
    $('#sheet').hidden = true; go(r.dataset.sid);
  });

  /* ---------- rest timer (visual only: iOS web apps can't vibrate) ---------- */
  let restEnd = 0, restLen = LS.get('rest', 120), restTick = null;
  function startRest() {
    restEnd = Date.now() + restLen * 1000; $('#timer').hidden = false; $('#timer').classList.remove('doneflash');
    clearInterval(restTick); restTick = setInterval(tickRest, 250); tickRest();
  }
  function tickRest() {
    const left = Math.max(0, restEnd - Date.now()), s = Math.ceil(left / 1000);
    $('#timerText').innerHTML = left ? '<small>Rest</small>' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : '<small>Rest over</small>Next set';
    $('#timerFill').style.width = (100 - (left / (restLen * 1000)) * 100) + '%';
    document.querySelectorAll('#timer .presets button').forEach(b => b.classList.toggle('on', Number(b.dataset.rest) === restLen));
    if (!left) { $('#timer').classList.add('doneflash'); clearInterval(restTick); }
  }
  document.querySelectorAll('#timer .presets button').forEach(b => b.onclick = () => { restLen = Number(b.dataset.rest); LS.set('rest', restLen); startRest(); });
  $('#timerClose').onclick = () => { clearInterval(restTick); $('#timer').hidden = true; };

  /* ---------- keep screen awake during a session (iOS 18.4+ home-screen apps) ---------- */
  let wake = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch (e) {}
  }

  /* ---------- toast ---------- */
  let toastT = null;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 7000); }
  $('#toast').onclick = () => { $('#toast').hidden = true; };

  /* ---------- lifecycle: re-read the sheet whenever the app comes back ---------- */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    keepAwake(); flushSoon();
    if (Date.now() - st.lastSync > 20000) refresh(false);
  });
  addEventListener('online', () => { status(); flushSoon(); refresh(true); });
  addEventListener('offline', status);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  if (st.currentId) { const c = LS.get('sess:' + st.currentId, null); if (c) st.current = overlayPending(c); }
  render(); status(); keepAwake();
  if (token) { refresh(false); flushSoon(); }
})();

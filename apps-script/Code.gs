/**
 * Lift Logger API: reads and writes the "Strength log" tab of the training plan.
 *
 * Nothing about the program is hard-coded. Every request re-reads the sheet:
 *  - sessions are found by their title rows ("WEEK n · DOW MON D · TITLE"),
 *  - columns are found by header names ("Exercise", "Set 1", "RIR", ...),
 *  - writes are addressed by (session title, exercise name, field), with the row
 *    number only as a hint, so inserted/moved rows and edited programs keep working.
 *
 * The script is bound to the spreadsheet (scope: spreadsheets.currentonly), so it can only
 * reach this one file. Config lives in Config.gs (TOKEN, START_YEAR), never committed to GitHub.
 */

const LOG_SHEET = 'Strength log';
const HEADER_KEY = 'Exercise';                 // column B of every block header row
const FIELD_HEADERS = {                        // logical field -> header label
  week: 'Week', exercise: 'Exercise', role: 'Role', sets: 'Sets', target: 'Target reps',
  planLb: 'Plan lb', actualLb: 'Actual lb', total: 'Total reps', result: 'Result',
  rir: 'RIR', e1rm: 'Top set e1RM', notes: 'Notes', override: 'Start / override lb',
};
const WRITABLE = ['actualLb', 'rir', 'notes']; // plus set1..setN
const MAX_WRITES = 200, MAX_NOTE = 1000;
const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

function doGet() {
  return json_({ ok: true, app: 'lift-logger' });
}

function doPost(e) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!TOKEN || req.token !== TOKEN) return json_({ ok: false, error: 'unauthorized' });
    const model = readModel_();
    switch (req.action) {
      case 'sessions': return json_({ ok: true, sessions: model.sessions.map(summary_), sets: model.setCount });
      case 'session': {
        const s = findSession_(model, req.id, req.title);
        if (!s) return json_({ ok: false, error: 'session-not-found' });
        return json_({ ok: true, session: detail_(model, s) });
      }
      case 'write': {
        const w = req.writes;
        if (!Array.isArray(w) || w.length > MAX_WRITES) return json_({ ok: false, error: 'bad-writes' });
        return json_(write_(model, w));
      }
      default: return json_({ ok: false, error: 'unknown-action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ---------- reading the sheet ---------- */

function sheet_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOG_SHEET);
  if (!sh) throw new Error('Tab "' + LOG_SHEET + '" not found');
  return sh;
}

function readModel_() {
  const sh = sheet_();
  const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  const vals = sh.getRange(1, 1, lastRow, lastCol).getDisplayValues();

  // Column map from the most complete header row (some header rows have blank labels).
  let best = null, bestScore = -1;
  vals.forEach(r => {
    if (String(r[1]).trim() !== HEADER_KEY) return;
    const score = r.filter(c => String(c).trim()).length;
    if (score > bestScore) { best = r; bestScore = score; }
  });
  if (!best) throw new Error('No header row with "' + HEADER_KEY + '" in column B');
  const cols = {};
  best.forEach((label, i) => {
    const l = String(label).trim();
    Object.keys(FIELD_HEADERS).forEach(f => { if (FIELD_HEADERS[f] === l) cols[f] = i; });
    const m = l.match(/^Set\s*(\d+)$/i);
    if (m) cols['set' + m[1]] = i;
  });
  if (cols.exercise === undefined) throw new Error('Exercise column not found');
  let setCount = 0;
  while (cols['set' + (setCount + 1)] !== undefined) setCount++;

  // Sessions: a title row is followed by a header row; exercises run until a blank/next title.
  const sessions = [];
  const exCol = cols.exercise;
  for (let i = 0; i < vals.length - 1; i++) {
    const title = String(vals[i][exCol]).trim();
    if (!title || String(vals[i + 1][exCol]).trim() !== HEADER_KEY) continue;
    const rows = [];
    for (let j = i + 2; j < vals.length; j++) {
      const name = String(vals[j][exCol]).trim();
      if (!name || name === HEADER_KEY || (j + 1 < vals.length && String(vals[j + 1][exCol]).trim() === HEADER_KEY)) break;
      rows.push(j);
    }
    const loggedCount = rows.filter(j => {
      for (let k = 1; k <= setCount; k++) if (String(vals[j][cols['set' + k]]).trim() !== '') return true;
      return false;
    }).length;
    sessions.push(Object.assign({ titleIdx: i, rows: rows, title: title, loggedCount: loggedCount }, parseTitle_(title)));
  }
  return { vals: vals, cols: cols, setCount: setCount, sessions: sessions };
}

function parseTitle_(title) {
  const out = { week: null, date: null, name: title, recovery: /recovery/i.test(title) };
  const parts = title.split('·').map(s => s.trim());
  const wk = title.match(/WEEK\s+(\d+)/i);
  if (wk) out.week = Number(wk[1]);
  const d = title.match(/\b(?:MON|TUE|WED|THU|FRI|SAT|SUN)\w*\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\w*\s+(\d{1,2})\b/i);
  if (d) {
    const mon = MONTHS[d[1].toUpperCase()];
    // Plan runs Dec 2026 -> Aug 2027. Change START_YEAR in Config.gs for a new plan.
    const year = mon >= 9 ? START_YEAR : START_YEAR + 1;
    out.date = year + '-' + pad_(mon) + '-' + pad_(Number(d[2]));
  }
  if (parts.length >= 3) out.name = parts.slice(2).join(' · ');
  return out;
}

function summary_(s) {
  return { id: s.title, title: s.title, name: s.name, week: s.week, date: s.date, recovery: s.recovery,
           exercises: s.rows.length, logged: s.loggedCount };
}

function detail_(model, s) {
  return Object.assign(summary_(s), {
    setCount: model.setCount,
    exercises: s.rows.map(i => rowObj_(model, i)),
  });
}

function rowObj_(model, i) {
  const c = model.cols, r = model.vals[i];
  const get = f => (c[f] === undefined ? '' : String(r[c[f]]));
  const reps = [];
  for (let k = 1; k <= model.setCount; k++) reps.push(get('set' + k));
  return {
    row: i + 1, exercise: get('exercise'), role: get('role'), sets: get('sets'), target: get('target'),
    planLb: get('planLb'), actualLb: get('actualLb'), reps: reps, total: get('total'), result: get('result'),
    rir: get('rir'), e1rm: get('e1rm'), notes: get('notes'),
  };
}

function findSession_(model, id, title) {
  const key = id || title;
  return model.sessions.find(s => s.title === key) || null;
}

/* ---------- writing ---------- */

/**
 * writes: [{ session: <title>, exercise: <name>, row: <hint>, field: 'set1'|'actualLb'|'rir'|'notes', value }]
 * Each write is located by session title + exercise name. The row number is used only if it still
 * matches; otherwise the exercise is searched for again within its session. Writes that can no longer
 * be placed (session or exercise removed/renamed) come back in `rejected` instead of landing anywhere wrong.
 */
function write_(model, writes) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sh = sheet_();
    const applied = [], rejected = [], touched = {};
    writes.forEach(w => {
      const field = String(w.field || '');
      const isSet = /^set\d+$/.test(field) && model.cols[field] !== undefined;
      if (!isSet && WRITABLE.indexOf(field) < 0) return rejected.push(Object.assign({ reason: 'field-not-writable' }, w));
      const col = model.cols[field];
      if (col === undefined) return rejected.push(Object.assign({ reason: 'column-missing' }, w));
      const s = findSession_(model, w.session);
      if (!s) return rejected.push(Object.assign({ reason: 'session-not-found' }, w));
      const exCol = model.cols.exercise;
      let idx = s.rows.indexOf(Number(w.row) - 1);
      if (idx < 0 || String(model.vals[s.rows[idx]][exCol]).trim() !== w.exercise) {
        idx = s.rows.findIndex(i => String(model.vals[i][exCol]).trim() === w.exercise);
      }
      if (idx < 0) return rejected.push(Object.assign({ reason: 'exercise-not-found' }, w));
      const rowIdx = s.rows[idx];
      let value = w.value === null || w.value === undefined ? '' : w.value;
      if (field === 'notes') {
        // Always store notes as plain text. Sheets turns text starting with = + - @ into a formula,
        // which could read other tabs and send them to an outside site (formula injection).
        value = String(value).slice(0, MAX_NOTE);
        if (/^[=+\-@]/.test(value)) value = "'" + value;
      } else if (value !== '') {
        const n = Number(value);
        if (!isFinite(n) || n < 0 || n > 2000) return rejected.push(Object.assign({ reason: 'bad-value' }, w));
        value = n;
      }
      sh.getRange(rowIdx + 1, col + 1).setValue(value);
      touched[rowIdx] = true;
      applied.push({ id: w.id, row: rowIdx + 1 });
    });
    SpreadsheetApp.flush();
    // Re-read so formula columns (Total, Result, e1RM, next Plan lb) come back fresh.
    const fresh = readModel_();
    const rows = Object.keys(touched).map(i => rowObj_(fresh, Number(i)));
    return { ok: true, applied: applied, rejected: rejected, rows: rows };
  } finally {
    lock.releaseLock();
  }
}

/* ---------- helpers ---------- */

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
function pad_(n) { return (n < 10 ? '0' : '') + n; }

/** Run from the editor to check the sheet parses (View → Logs). */
function debugModel() {
  const m = readModel_();
  Logger.log(JSON.stringify({ cols: m.cols, setCount: m.setCount, sessions: m.sessions.length,
    first: m.sessions[0] && detail_(m, m.sessions[0]) }, null, 1));
}

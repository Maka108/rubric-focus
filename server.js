'use strict';
/* Daily Focus - local server (no dependencies, localhost only).
   Plan files live in Obsidian; this server builds them, reads them, notifies, and feeds the timer + dashboard. */
const http = require('http'), fs = require('fs'), path = require('path'), cp = require('child_process');

const PORT = +process.env.FOCUS_PORT || 50021;
const APP = __dirname;
const ROOT = process.env.FOCUS_ROOT || path.join(__dirname, 'plans');
const CFG = JSON.parse(fs.readFileSync(path.join(APP, 'schedule.json'), 'utf8'));
const STATE_FILE = process.env.FOCUS_STATE || path.join(APP, 'state.json');
const PUB = path.join(APP, 'public');

/* ---------- small helpers ---------- */
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const parseYmd = s => { const [a, b, c] = s.split('-').map(Number); return new Date(a, b - 1, c); };
const toMin = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const hhmm = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const nice = m => { const h = Math.floor(m / 60), mm = m % 60; return `${h % 12 || 12}${mm ? ':' + pad(mm) : ''}${h >= 12 ? 'pm' : 'am'}`; };
const longDate = d => d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const dayDir = date => path.join(ROOT, date);
/* new layout: one flat file per day, named just the date. Older days keep their folder + 'Plan <date>.md'. */
const flatPlan = date => path.join(ROOT, `${date}.md`);
const legacyPlan = date => path.join(dayDir(date), `Plan ${date}.md`);
const planPath = date => (!fs.existsSync(flatPlan(date)) && fs.existsSync(legacyPlan(date))) ? legacyPlan(date) : flatPlan(date);
const exists = p => { try { fs.accessSync(p); return true; } catch { return false; } };
const read = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const mtime = p => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
const BLOCKS = CFG.blocks.map(b => ({ ...b, s: toMin(b.start), e: toMin(b.end) }));
const BLOCK_BY_ID = Object.fromEntries(BLOCKS.map(b => [b.id, b]));

let state = { ran: { plan: {}, gen: {}, blank: {} }, genMtime: {}, notified: {}, focus: {}, focusBlock: {}, started: {}, water: {}, waterTask: {}, pomos: {}, sw: null, weekly: {} };
try { state = Object.assign(state, JSON.parse(read(STATE_FILE) || '{}')); } catch { }
const saveState = () => { try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 1)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); } catch (e) { console.error('state save', e.message); } };

/* ---------- plan + block file parsing ---------- */
const STAMP = /\s*⏱.*$/;   /* " ⏱ started 4:46pm · 12 min" written by the timer at the end of a task line */
const ITEM = /^\s*(?:[-*+]|\d+\.)\s+(?:\[([ xX])\]\s*)?(.*)$/;
/* notes: indented quote lines right under a task line, e.g. "   > called, sent deck" (Obsidian shows them inside the list item) */
const NOTE = /^\s+>\s?(.*)$/;
function noteCount(lines, i) { let n = 0; while (NOTE.test(lines[i + 1 + n] || '')) n++; return n; }
function notesAfter(lines, i) { const out = []; for (let j = i + 1; j < lines.length; j++) { const m = lines[j].match(NOTE); if (!m) break; out.push(m[1]); } return out.join('\n'); }
function parseTimed(text, blk) {
  const m = text.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?(?![a-z0-9])/i);
  if (!m || !(m[2] || m[3])) return null;
  let h = +m[1]; const mi = +(m[2] || 0); const ap = m[3] && m[3].toLowerCase();
  if (h > 24 || mi > 59) return null;
  if (ap) h = (h % 12) + (ap === 'pm' ? 12 : 0);
  else if (h > 0 && h < 12 && blk) {
    const c = [h, h + 12].map(x => x * 60 + mi);
    const hit = c.find(x => x >= blk.s && x < blk.e);
    h = Math.floor((hit != null ? hit : c[0]) / 60);
  }
  return { time: h * 60 + mi, rest: text.slice(m[0].length).replace(/^[\s\-–—:]+/, '') };
}
function splitDur(t) {
  const m = t.match(/\((\d+)\s*(m|min|h|hr)\)\s*$/i);
  if (!m) return { title: t.trim(), dur: null };
  return { title: t.slice(0, m.index).trim(), dur: +m[1] * (/^h/i.test(m[2]) ? 60 : 1) };
}
function taskFromItem(it, blk, i, file) {
  const t = parseTimed(it.text, blk);
  const { title, dur } = splitDur(t ? t.rest : it.text);
  if (!title) return null;
  return { block: blk.id, time: t ? t.time : null, title, dur, done: it.done, line: i, file };
}
function items(text) {
  return text.split(/\r?\n/).map((ln, i) => { const m = ln.match(ITEM); return m ? { i, done: m[1] ? m[1].toLowerCase() === 'x' : false, hasBox: !!m[1], text: m[2].replace(STAMP, '').trim() } : null; });
}
/* the 8pm file: sections by "## " heading */
function parsePlan(text) {
  const out = { main: [], todo: [], queue: [], work: { work1: [], work2: [], work3: [] }, custom: [] };
  let sec = null, curC = null, curSub = null;
  const L = text.split(/\r?\n/);
  L.forEach((ln, i) => {
    const h = ln.match(/^##\s+(.*)$/);
    if (h) {
      const cm = h[1].match(/^block:\s*(.+?)\s*$/i);
      if (cm) { curC = { title: cm[1], tasks: [], blocks: [] }; curSub = null; out.custom.push(curC); sec = 'cb'; return; }
      const t = h[1].toLowerCase(); let m;
      sec = /main things/.test(t) ? 'main' : /to-?do/.test(t) ? 'todo' : /^(also|queue|extra)/.test(t) ? 'queue' : (m = t.match(/work block (\d)/)) ? 'work' + m[1] : null;
      return;
    }
    const h3 = ln.match(/^###\s+(.*)$/);
    if (h3 && sec === 'cb') { const wm = h3[1].match(/work block (\d)/i); curSub = wm ? { id: 'work' + wm[1], name: h3[1].trim(), tasks: [], slots: [] } : null; if (curSub) curC.blocks.push(curSub); return; }
    const m = ln.match(ITEM); if (!m || !sec) return;
    const it = { i, done: m[1] ? m[1].toLowerCase() === 'x' : false, text: m[2].replace(STAMP, '').trim() };
    if (sec === 'cb') {
      const om = it.text.match(/\s*\|\s*offers?\s*:?\s*(\d+)\s*$/i), offers = om ? parseInt(om[1], 10) : 0, t0 = om ? it.text.slice(0, om.index) : it.text;
      const vm = t0.match(/\s*\|\s*\$\s*(-?[\d,]*\.?\d+)\s*$/), value = vm ? (parseFloat(vm[1].replace(/,/g, '')) || 0) : 0, base = vm ? t0.slice(0, vm.index) : t0;
      const tm = parseTimed(base, curSub ? BLOCK_BY_ID[curSub.id] : null), title = tm ? tm.rest : base;
      if (!title) { if (curSub && it.text) curSub.slots.push({ text: it.text, line: i }); return; }
      const task = { time: tm ? hhmm(tm.time) : null, title, done: it.done, line: i, value, offers, notes: notesAfter(L, i) };
      curC.tasks.push(task); if (curSub) curSub.tasks.push(task); return;
    }
    if (!it.text) return;
    if (sec === 'main' || sec === 'todo' || sec === 'queue') out[sec].push({ text: it.text, done: it.done, line: i });
    else if (BLOCK_BY_ID[sec]) { const t = taskFromItem(it, BLOCK_BY_ID[sec], i, null); if (t) out.work[sec].push(t); }
  });
  return out;
}
function parseBlockFile(text, blk, file) {
  const tasks = [];
  items(text).forEach((it, i) => { if (it && it.text) { const t = taskFromItem(it, blk, i, file); if (t) tasks.push(t); } });
  return tasks;
}
const keyOf = t => `${t.block}|${t.time == null ? '--' : hhmm(t.time)}|${t.title}`;

/* ---------- load one day ---------- */
function loadDay(date) {
  const dir = dayDir(date), plan = planPath(date);
  const planText = read(plan);
  const res = { date, folder: dir, exists: exists(dir), planFile: plan, hasPlan: planText != null, main: [], todo: [], queue: [], blocks: [] };
  const parsed = planText ? parsePlan(planText) : null;
  if (parsed) { res.main = parsed.main; res.todo = parsed.todo; res.queue = parsed.queue; }
  for (const b of BLOCKS) {
    const blk = { id: b.id, name: b.name, start: b.s, end: b.e, go: b.go, water: b.water, work: b.work, file: path.join(dir, b.file), tasks: [] };
    if (b.work) {
      const ftext = read(blk.file);
      if (ftext != null) blk.tasks = parseBlockFile(ftext, b, blk.file);
      else if (parsed) blk.tasks = parsed.work[b.id].map(t => ({ ...t, file: plan }));
      blk.built = ftext != null;
      { const src = (ftext != null ? ftext : planText || '').split(/\r?\n/); blk.tasks.forEach(t => { t.notes = notesAfter(src, t.line); }); }
      blk.tasks.sort((a, c) => (a.time ?? 9999) - (c.time ?? 9999));
      blk.tasks.forEach((t, i) => {
        t.key = keyOf(t);
        const nxt = blk.tasks.slice(i + 1).find(x => x.time != null && t.time != null && x.time > t.time);
        t.plan = t.dur || (t.time != null ? ((nxt ? nxt.time : blk.end) - t.time) : null);
        t.focus = state.focus[`${date}|${t.key}`] || 0;
        t.progress = t.done ? 1 : (t.plan ? Math.min(.99, t.focus / t.plan) : 0);
      });
    }
    res.blocks.push(blk);
  }
  return res;
}
function summary(date) {
  const day = loadDay(date);
  const work = day.blocks.filter(b => b.work);
  const all = work.flatMap(b => b.tasks);
  const useMain = all.length === 0;
  const total = useMain ? day.main.length : all.length;
  const done = useMain ? day.main.filter(m => m.done).length : all.filter(t => t.done).length;
  const pomos = state.pomos[date] || 0;
  const focusMin = Object.entries(state.focus).filter(([k]) => k.startsWith(date + '|')).reduce((a, [, v]) => a + v, 0);
  return {
    date, hasPlan: day.hasPlan, basis: useMain ? 'main things' : 'work tasks', total, done, pct: total ? Math.round(100 * done / total) : 0,
    pomos, focusMin: Math.round(focusMin),
    main: day.main, todo: day.todo,
    blocks: work.map(b => {
      const d = b.tasks.filter(t => t.done).length;
      return { id: b.id, name: b.name, start: hhmm(b.start), end: hhmm(b.end), built: !!b.built, total: b.tasks.length, done: d, pct: b.tasks.length ? Math.round(100 * d / b.tasks.length) : 0,
        tasks: b.tasks.map(t => ({ key: t.key, eline: t.file === planPath(date) ? t.line : null, time: t.time == null ? null : hhmm(t.time), title: t.title, done: t.done, plan: t.plan, focus: Math.round(t.focus), focusSec: Math.round(t.focus * 60), pct: Math.round(100 * t.progress), notes: t.notes || '' })) };
    })
  };
}
/* KPIs: the "## KPIs" section, split by "### " headings; every line may carry "gained $x" and "lost $y" */
function parseKpis(text) {
  const out = { blocks: [], gained: 0, lost: 0 };
  if (!text) return out;
  let inK = false, cur = null;
  const num = v => parseFloat(String(v).replace(/,/g, '')) || 0;
  text.split(/\r?\n/).forEach(ln => {
    const h2 = ln.match(/^##\s+(.*)$/);
    if (h2) { inK = /^kpis?\b/i.test(h2[1].trim()); cur = null; return; }
    if (!inK) return;
    const h3 = ln.match(/^###\s+(.*)$/);
    if (h3) { cur = { name: h3[1].trim(), items: [] }; out.blocks.push(cur); return; }
    const m = ln.match(ITEM); if (!m || !cur) return;
    let t = m[2].replace(STAMP, '');
    const g = t.match(/gained\s*:?\s*\$?\s*(-?[\d,]*\.?\d+)/i), l = t.match(/lost\s*:?\s*\$?\s*(-?[\d,]*\.?\d+)/i);
    t = t.replace(/\|?\s*gained\s*:?\s*\$?\s*-?[\d,]*\.?\d*/i, '').replace(/\|?\s*lost\s*:?\s*\$?\s*-?[\d,]*\.?\d*/i, '').replace(/[\s|]+$/, '').replace(/^[\s|]+/, '');
    const tm = parseTimed(t, null); if (tm) t = tm.rest.replace(/^[\s|]+/, '');
    if (!t && !g && !l) return;
    cur.items.push({ text: t.trim(), time: tm ? hhmm(tm.time) : null, gained: g ? num(g[1]) : 0, lost: l ? num(l[1]) : 0, done: !!(m[1] && m[1].toLowerCase() === 'x') });
  });
  out.blocks.forEach(b => { b.gained = b.items.reduce((a, x) => a + x.gained, 0); b.lost = b.items.reduce((a, x) => a + x.lost, 0); });
  /* day total = the "All my KPIs" list when it has anything, else the block lines */
  const all = out.blocks.find(b => /^all\b/i.test(b.name));
  const src = all && all.items.length ? [all] : out.blocks.filter(b => !/^all\b/i.test(b.name));
  out.gained = src.reduce((a, b) => a + b.gained, 0); out.lost = src.reduce((a, b) => a + b.lost, 0);
  return out;
}
function week(endDate) {
  const out = []; const end = parseYmd(endDate);
  for (let i = 6; i >= 0; i--) { const d = ymd(addDays(end, -i)); const s = summary(d); out.push({ date: d, dow: parseYmd(d).toLocaleDateString('en-US', { weekday: 'short' }), pct: s.pct, done: s.done, total: s.total }); }
  return out;
}
/* every day folder in the vault, oldest first: what the OS widget and the history page draw */
/* empty hourly slots of a work block in the plan file, e.g. "1. [ ] 8:00am " with nothing after the time */
function emptySlots(text, blockId) {
  if (!text) return [];
  const lines = text.split(/\r?\n/), re = new RegExp('^##\\s+.*work block ' + blockId.replace('work', '') + '\\b', 'i'), h = lines.findIndex(l => re.test(l));
  if (h < 0) return [];
  const out = [];
  for (let i = h + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) { const m = lines[i].match(ITEM); if (m && /^\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*$/i.test(m[2].replace(STAMP, '').trim())) out.push({ text: m[2].trim(), line: i }); }
  return out;
}
function history() {
  let names = [];
  try { names = [...new Set(fs.readdirSync(ROOT).map(n => n.replace(/\.md$/, '')).filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n)))]; } catch { }
  names.sort();
  return names.map(d => {
    const x = summary(d);
    return { date: d, dow: parseYmd(d).toLocaleDateString('en-US', { weekday: 'short' }), pct: x.pct, done: x.done, total: x.total, basis: x.basis, pomos: x.pomos, focusMin: x.focusMin,
      kpis: parseKpis(read(planPath(d))),
      custom: parsePlan(read(planPath(d)) || '').custom.map(c => { c.tasks.forEach(t => { t.focusSec = Math.round((state.focus[d + '|cb|' + c.title + '|' + (t.time || '--') + '|' + t.title] || 0) * 60); }); return c; }),
      main: x.main.map(m => ({ text: m.text, done: m.done, line: m.line })),
      blocks: x.blocks.filter(b => b.tasks.length || (x.hasPlan && x.date >= ymd(new Date()))).map(b => ({ id: b.id, name: b.name, start: b.start, end: b.end, slots: b.built ? [] : emptySlots(read(planPath(d)), b.id), tasks: b.tasks.map(t => ({ key: t.key, line: t.eline, time: t.time, title: t.title, done: t.done, focus: t.focus, focusSec: t.focusSec, notes: t.notes })) })) };
  });
}
/* stopwatch: counts up from the moment you press start on a task until you stop it; the time is logged to that task */
function swInfo() { return state.sw ? { key: state.sw.key, title: state.sw.title, date: state.sw.date, startedAt: state.sw.startedAt, elapsedSec: Math.round((Date.now() - state.sw.startedAt) / 1000) } : null; }
function stopSw() {
  const sw = state.sw; if (!sw) return 0;
  const min = Math.min(24 * 60, (Date.now() - sw.startedAt) / 60000);
  state.sw = null;
  const k = sw.date + '|' + sw.key;
  state.focus[k] = (state.focus[k] || 0) + min;
  if (!state.started[k]) { const n = new Date(sw.startedAt); state.started[k] = nice(n.getHours() * 60 + n.getMinutes()); }
  if (sw.key.startsWith('main|')) { const nb = nowInfo().block; if (nb) state.focusBlock[k] = nb.id; }
  saveState();
  try { writeTimeLog(sw.date); } catch (e) { console.error('timelog', e.message); }
  return min;
}
function startSw(key, title) {
  stopSw();
  state.sw = { date: ymd(new Date()), key, title: title || key.split('|').slice(2).join('|'), startedAt: Date.now() };
  saveState();
}
/* tick / untick one task box in its plan (or block) file; body: {date, key} for work tasks or {date, main: line} for the main list */
function setDone(date, key, mainLine, want) {
  const day = loadDay(date);
  let file, line;
  if (mainLine != null) { file = day.planFile; line = Number(mainLine); }
  else { const t = day.blocks.flatMap(b => b.tasks).find(x => x.key === key); if (!t) return { ok: false, error: 'task not found' }; file = t.file; line = t.line; }
  const text = read(file); if (text == null) return { ok: false, error: 'file missing' };
  const nl = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/);
  const m = (lines[line] || '').match(/^(\s*(?:[-*+]|\d+\.)\s+)(?:\[([ xX])\]\s*)?(.*)$/);
  if (!m) return { ok: false, error: 'line not a list item' };
  const cur = !!(m[2] && m[2].toLowerCase() === 'x'), next = want == null ? !cur : !!want;
  lines[line] = m[1] + (next ? '[x] ' : '[ ] ') + m[3];
  fs.writeFileSync(file, lines.join(nl));
  if (next && state.sw && state.sw.date === date && state.sw.key === key) stopSw();
  return { ok: true, done: next };
}
/* add a task to a work block: fills an empty hourly slot (when no time typed) or appends a numbered line to that block's section of the plan file */
function addTask(date, blockId, text) {
  text = String(text || '').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'empty' };
  if (blockId.startsWith('c:')) {
    let title = blockId.slice(2), sub = null; const bar = title.lastIndexOf('|'); if (bar >= 0) { sub = title.slice(bar + 1); title = title.slice(0, bar); }
    const file = planPath(date), src = read(file); if (src == null) return { ok: false, error: 'no plan file' };
    const nl = src.includes('\r\n') ? '\r\n' : '\n', lines = src.split(/\r?\n/), re = new RegExp('^##\\s+block:\\s*' + escRe(title) + '\\s*$', 'i'), h = lines.findIndex(l => re.test(l));
    if (h < 0) return { ok: false, error: 'block not found' };
    let start = h, end = lines.length; for (let i = h + 1; i < lines.length; i++) if (/^##\s/.test(lines[i])) { end = i; break; }
    if (sub) {
      const sre = new RegExp('^###\\s+.*work block ' + sub.replace('work', '') + '\\b', 'i'), sh = lines.findIndex((l, i) => i > h && i < end && sre.test(l));
      if (sh >= 0) { start = sh; for (let i = sh + 1; i < end; i++) if (/^#{2,3}\s/.test(lines[i])) { end = i; break; } }
    }
    const hasT = !!parseTimed(text, sub ? BLOCK_BY_ID[sub] : null);
    let last = start, num = 0;
    for (let i = start + 1; i < end; i++) {
      const m = lines[i].match(ITEM); if (!m) continue; last = i; num++;
      const body = m[2].replace(STAMP, '').trim();
      if (m[1] != null && (!body || (!hasT && /^\d{1,2}(?::\d\d)?\s*(?:am|pm)?$/i.test(body)))) { lines[i] = lines[i].replace(/\s*$/, '') + ' ' + text; fs.writeFileSync(file, lines.join(nl)); return { ok: true, filled: true }; }
    }
    last += noteCount(lines, last); lines.splice(last + 1, 0, (num + 1) + '. [ ] ' + text); fs.writeFileSync(file, lines.join(nl)); return { ok: true };
  }
  const day = loadDay(date), blk = day.blocks.find(b => b.id === blockId && b.work);
  if (!blk) return { ok: false, error: 'unknown block' };
  const hasTime = !!parseTimed(text, BLOCK_BY_ID[blockId]);
  if (blk.built) {
    const t = read(blk.file) || '', nl = t.includes('\r\n') ? '\r\n' : '\n', n = t.split(/\r?\n/).filter(l => ITEM.test(l)).length;
    fs.writeFileSync(blk.file, t.replace(/\s*$/, '') + nl + (n + 1) + '. [ ] ' + text + nl);
    return { ok: true };
  }
  const file = day.planFile, src = read(file);
  if (src == null) return { ok: false, error: 'no plan file' };
  const nl = src.includes('\r\n') ? '\r\n' : '\n', lines = src.split(/\r?\n/), re = new RegExp('^##\\s+.*work block ' + blockId.replace('work', '') + '\\b', 'i');
  const h = lines.findIndex(l => re.test(l));
  if (h < 0) return { ok: false, error: 'block heading not found' };
  let end = lines.length; for (let i = h + 1; i < lines.length; i++) if (/^##\s/.test(lines[i])) { end = i; break; }
  let last = h, num = 0;
  for (let i = h + 1; i < end; i++) {
    const m = lines[i].match(ITEM); if (!m) continue;
    last = i; num++;
    if (!hasTime && m[1] != null && /^\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*$/i.test(m[2].trim()) && !lines[h + 1 + 0].startsWith('\u0000')) {
      lines[i] = lines[i].replace(/\s*$/, '') + ' ' + text; fs.writeFileSync(file, lines.join(nl)); return { ok: true, filled: true };
    }
  }
  last += noteCount(lines, last);
  lines.splice(last + 1, 0, (num + 1) + '. [ ] ' + text);
  fs.writeFileSync(file, lines.join(nl));
  return { ok: true };
}
function nowInfo() {
  const d = new Date(), date = ymd(d), min = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  const day = loadDay(date);
  const first = BLOCKS[0], last = BLOCKS[BLOCKS.length - 1];
  let block = day.blocks.find(b => min >= b.start && min < b.end) || null;
  const nextBlock = day.blocks.find(b => b.start > min) || null;
  const info = { now: d.toISOString(), date, minute: min, block: null, nextBlock: nextBlock && { name: nextBlock.name, start: nextBlock.start, startsIn: Math.ceil(nextBlock.start - min) }, task: null, source: null, main: day.main, hasPlan: day.hasPlan, pomo: CFG.pomodoro, sw: swInfo() };
  if (!block && min >= last.end) info.night = true;
  if (block) info.block = { id: block.id, name: block.name, start: block.start, end: block.end, left: Math.ceil(block.end - min), go: block.go, water: block.water, work: block.work, waterDone: !!state.water[date + '|' + block.id] };
  let task = null, source = null;
  if (block && block.work) {
    const timed = block.tasks.filter(t => t.time != null && t.time <= min);
    const cur = timed.length ? timed[timed.length - 1] : null;
    const curEnd = cur ? cur.time + (cur.plan || (block.end - cur.time)) : 0;
    if (cur && !cur.done && min < Math.max(curEnd, cur.time + 1)) { task = cur; source = 'timed'; }
    if (!task) { const u = block.tasks.find(t => t.time == null && !t.done) || timed.slice().reverse().find(t => !t.done && min < t.time + (t.plan || (block.end - t.time))); if (u) { task = u; source = 'queue'; } }
    if (!task) { const nx = block.tasks.find(t => t.time != null && t.time > min); if (nx) { info.nextTask = { title: nx.title, time: nx.time, startsIn: Math.ceil(nx.time - min) }; } }
  }
  if (!task && (!block || block.work)) {
    const m = day.main.find(x => !x.done);
    if (m && block && block.work) { task = { key: `main|--|${m.text}`, title: m.text, time: null, plan: null, done: false, block: block.id }; source = 'main'; }
  }
  if (task) {
    info.task = { key: task.key, title: task.title, time: task.time == null ? null : hhmm(task.time), until: task.time != null && task.plan ? hhmm(task.time + task.plan) : null, plan: task.plan, done: !!task.done, focus: task.focus || 0, waterDone: !!state.waterTask[date + '|' + task.key] };
    info.source = source;
  }
  return info;
}

/* ---------- writing: toggle, pomodoro, plan template, block files ---------- */
function toggleLine(file, line, done) {
  const text = read(file); if (text == null) return false;
  const lines = text.split(/\r?\n/); const ln = lines[line]; if (ln == null) return false;
  const m = ln.match(/^(\s*(?:[-*+]|\d+\.)\s+)(?:\[[ xX]\]\s*)?(.*)$/); if (!m) return false;
  lines[line] = `${m[1]}[${done ? 'x' : ' '}] ${m[2]}`;
  fs.writeFileSync(file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
  return true;
}
function setTask(date, key, done) {
  const day = loadDay(date);
  if (key.startsWith('main|')) {
    const m = day.main.find(x => `main|--|${x.text}` === key); if (!m) return false;
    return toggleLine(day.planFile, m.line, done);
  }
  for (const b of day.blocks) { const t = b.tasks.find(x => x.key === key); if (t) { const ok = toggleLine(t.file, t.line, done); if (ok) { try { writeTimeLog(date); } catch { } } return ok; } }
  return false;
}
function logFocus(date, key, minutes) {
  if (!(minutes > 0) || minutes > 180) return;
  if (key) {
    const k = `${date}|${key}`; state.focus[k] = (state.focus[k] || 0) + minutes;
    if (key.startsWith('main|')) { const nb = nowInfo().block; if (nb) state.focusBlock[k] = nb.id; }   /* a main thing has no block of its own: log it in the block it was worked on */
  }
  saveState();
  try { writeTimeLog(date); } catch (e) { console.error('timelog', e.message); }
}
/* Time log: a table at the bottom of each work block file (tasks keep their own lines untouched, so keys, ticks and notifications are not affected).
   It sits last in the file and is rewritten whole, so generate() re-adds it after a rebuild. Only table rows, so the task parser never reads it. */
/* the water tick, written into the block file: "**Water:** 3 cups ✅ drank" in work blocks, the checklist box in the others */
function writeWater(date, id) {
  const b = BLOCK_BY_ID[id]; if (!b) return;
  const file = path.join(dayDir(date), b.file), text = read(file); if (text == null) return;
  const done = !!state.water[date + '|' + id];
  const out = b.work
    ? text.replace(/^(\*\*Water:\*\* \d+ cups)( ✅ drank)?[ \t]*$/m, (m, a) => a + (done ? ' ✅ drank' : ''))
    : text.replace(/^- \[[ xX]\] (\d+ cups of water)/m, (m, a) => '- [' + (done ? 'x' : ' ') + '] ' + a);
  if (out !== text) fs.writeFileSync(file, out);
}
function writeTimeLog(date) {
  Object.keys(state.water).filter(k => k.startsWith(date + '|')).forEach(k => writeWater(date, k.split('|')[1]));
  const day = loadDay(date);
  const all = []; let allTotal = 0;
  const strip = t => t.replace(/\n*## Time log[\s\S]*$/, '\n');
  const table = rows => '| Block | Planned | Started | Task | Focused | Status |\n|---|---|---|---|---|---|\n' + rows.map(r => '| ' + r.join(' | ') + ' |').join('\n');
  const stamp = (st, min, water, doneFlag) => { const p = []; if (st) p.push('started ' + st); if (min > 0) p.push(Math.round(min) + ' min'); if (water) p.push('\uD83D\uDCA7 water'); if (doneFlag) p.push('\u2705 complete'); return ' \u23F1 ' + (p.length ? p.join(' \u00B7 ') : '0 min'); };
  /* put the stamp at the end of a task line (replacing an older stamp) */
  const applyStamps = (text, edits) => {
    const nl = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/);
    edits.forEach(e => { if (lines[e.line] != null && ITEM.test(lines[e.line])) lines[e.line] = lines[e.line].replace(STAMP, '') + e.stamp; });
    return lines.join(nl);
  };
  const planEdits = [];
  const ptext0 = read(day.planFile), parsedPlan = ptext0 != null ? parsePlan(ptext0) : null;
  for (const b of day.blocks) {
    if (!b.work) continue;
    const rows = []; const edits = []; let total = 0;
    b.tasks.forEach(t => {
      const st = state.started[date + '|' + t.key];
      if (t.focus > 0 || st) {
        total += t.focus; rows.push([b.name, t.time == null ? '-' : nice(t.time), st || '-', t.title, Math.round(t.focus) + ' min', (t.done ? 'done' : 'open') + (state.waterTask[date + '|' + t.key] ? ' \u00B7 \uD83D\uDCA7 water' : '')]);
        const wt = !!state.waterTask[date + '|' + t.key];
        const e = { line: t.line, stamp: stamp(st, t.focus, wt, t.done) };
        if (b.built) edits.push(e);
        const pt = parsedPlan && parsedPlan.work[b.id].find(x => keyOf(x) === t.key);   /* the same task in the 8pm plan file */
        if (pt) planEdits.push({ line: pt.line, stamp: e.stamp });
      }
    });
    Object.entries(state.focus).forEach(([k, v]) => { if (k.startsWith(date + '|main|') && v > 0 && (state.focusBlock[k] === b.id || (!state.focusBlock[k] && b.id === 'work1'))) { total += v; rows.push([state.focusBlock[k] ? b.name : '(main thing)', '-', state.started[k] || '-', 'main: ' + k.split('|').slice(3).join('|'), Math.round(v) + ' min', '']); } });
    rows.forEach(r => all.push(r)); allTotal += total;
    if (!b.built) continue;
    const text = read(b.file); if (text == null) continue;
    let base = applyStamps(strip(text), edits);
    const out = rows.length ? base.replace(/\n+$/, '\n') + '\n## Time log\n' + table(rows) + '\n\n**Total focused: ' + Math.round(total) + ' min**\n' : base;
    if (out !== text) fs.writeFileSync(b.file, out);
  }
  /* main things: stamp their lines in the plan too */
  /* custom block tasks (key "cb|<block>|<time>|<title>"): stamp the task line and add a row to the day table */
  if (parsedPlan) parsedPlan.custom.forEach(c => c.tasks.forEach(t => {
    const k = date + '|cb|' + c.title + '|' + (t.time || '--') + '|' + t.title, v = state.focus[k] || 0, st = state.started[k];
    if (v > 0 || st) { planEdits.push({ line: t.line, stamp: stamp(st, v, false, t.done) }); all.push([c.title, t.time ? nice(toMinS(t.time)) : '-', st || '-', t.title, Math.round(v) + ' min', t.done ? 'done' : 'open']); allTotal += v; }
  }));
  if (parsedPlan) parsedPlan.main.forEach(m => { const k = date + '|main|--|' + m.text, v = state.focus[k] || 0, st = state.started[k]; if (v > 0 || st) planEdits.push({ line: m.line, stamp: stamp(st, v, false, m.done) }); });
  /* the whole day in the plan file too, so it is all in one place. Writing the plan must not trigger a rebuild of the block files,
     so genMtime follows - but only if nothing else was waiting to be rebuilt. */
  const pf = day.planFile;
  if (ptext0 != null) {
    const base = applyStamps(strip(ptext0), planEdits);
    const out = all.length ? base.replace(/\n+$/, '\n') + '\n## Time log\nWhere the time went today (written by the timer; one table per block is also at the bottom of each block file).\n\n' + table(all) + '\n\n**Total focused: ' + Math.round(allTotal) + ' min**\n' : base;
    if (out !== ptext0) {
      const pending = state.genMtime[date] && mtime(pf) > state.genMtime[date] + 500;
      fs.writeFileSync(pf, out);
      if (state.genMtime[date] && !pending) { state.genMtime[date] = mtime(pf); saveState(); }
    }
  }
}
function toMinS(hm) { const [h, m] = String(hm).split(':').map(Number); return h * 60 + (m || 0); }
function bumpPomo(date) { state.pomos[date] = (state.pomos[date] || 0) + 1; saveState(); }

function recapText(prev) {
  const s = summary(prev);
  const lines = [`## Recap of today (${prev})`, ''];
  if (!s.hasPlan && s.total === 0) lines.push('- No plan file found for that day, so nothing is pre-filled. Fill the headings below from memory.');
  else {
    lines.push(`- Tasks done: ${s.done}/${s.total} (${s.pct}%) - ${s.basis}`);
    lines.push(`- Pomodoros: ${s.pomos} (${s.focusMin} min focused)`);
    const dn = [], nd = [];
    s.blocks.forEach(b => b.tasks.forEach(t => (t.done ? dn : nd).push(`${t.time ? t.time + ' ' : ''}${t.title}`)));
    s.main.forEach(m => (m.done ? dn : nd).push(`main: ${m.text}`));
    lines.push('', '**Done**', ...(dn.length ? dn.map(x => `- ${x}`) : ['- (nothing ticked)']), '', '**Not done (carry over?)**', ...(nd.length ? nd.map(x => `- ${x}`) : ['- (nothing left)']));
  }
  lines.push('', '### YouTube videos I studied', '- video title or link - what I learned', '- ', '', '### What I learned today', '- ', '', '### KPIs done today', '- (list the KPI skills and numbers; see [[daily to do list]])', '- ', '', '### Problems', '- ', '', '### Anything else (wins, ideas, notes)', '- ', '');
  return lines.join('\n');
}
/* KPI section: the same 3 work blocks (hourly lines), then all KPIs of the day. Each line: gained $ and lost $. */
function kpiBlockText(b) { return Array.from({ length: Math.ceil((b.e - b.s) / 60) }, (_, i) => (i + 1) + '. [ ] ' + nice(b.s + 60 * i).replace(/^(\d+)(am|pm)$/, '$1:00$2') + '  | gained $ | lost $').join('\n'); }
function kpiSection() {
  return '## KPIs\n> One line per KPI, for example: 1. [ ] 9:00am emails sent | gained $50 | lost $0\n\n' +
    ['work1', 'work2', 'work3'].map(id => { const b = BLOCK_BY_ID[id]; return '### ' + b.name + ' (' + nice(b.s) + '-' + nice(b.e) + ')\n' + kpiBlockText(b) + '\n'; }).join('\n') +
    '\n### All my KPIs\n1. [ ]  | gained $ | lost $\n2. [ ]  | gained $ | lost $\n3. [ ]  | gained $ | lost $\n';
}
/* custom work blocks: "## Block: Title" sections in the plan file, added from the history page */
const escRe = s => s.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
/* edit one custom-block task line: new text (time + title) and its dollar value; keeps the numbering and the tick */
function editTask(date, line, text, value, offers) {
  text = String(text || '').replace(/\s+/g, ' ').trim().replace(/\s*\|\s*(\$|offers?).*$/i, '');
  if (!text) return { ok: false, error: 'empty' };
  const file = planPath(date), src = read(file); if (src == null) return { ok: false, error: 'no plan file' };
  const nl = src.includes('\r\n') ? '\r\n' : '\n', lines = src.split(/\r?\n/); line = Number(line);
  const m = (lines[line] || '').match(/^(\s*(?:[-*+]|\d+\.)\s+)(?:\[([ xX])\]\s*)?(.*)$/);
  if (!m) return { ok: false, error: 'line not a list item' };
  let h = line; while (h >= 0 && !/^##\s/.test(lines[h])) h--;
  if (h < 0 || !/^##\s+(block:|.*work block \d)/i.test(lines[h])) return { ok: false, error: 'not a work block line' };
  const v = parseFloat(String(value == null ? '' : value).replace(/[^0-9.\-]/g, ''));
  const o = parseInt(String(offers == null ? '' : offers).replace(/[^0-9]/g, ''), 10);
  lines[line] = m[1] + '[' + (m[2] || ' ') + '] ' + text + (v ? ' | $' + v : '') + (o ? ' | offers ' + o : '');
  fs.writeFileSync(file, lines.join(nl));
  return { ok: true };
}
/* delete one task or empty slot line: {date, key} for work tasks (plan or block file) or {date, line} for plan-file lines */
function deleteTask(date, key, line) {
  let file, ln;
  if (key) { const t = loadDay(date).blocks.flatMap(b => b.tasks).find(x => x.key === key); if (!t) return { ok: false, error: 'task not found' }; file = t.file; ln = t.line; }
  else { file = planPath(date); ln = Number(line); }
  const src = read(file); if (src == null) return { ok: false, error: 'file missing' };
  const nl = src.includes('\r\n') ? '\r\n' : '\n', lines = src.split(/\r?\n/);
  if (!Number.isInteger(ln) || !ITEM.test(lines[ln] || '')) return { ok: false, error: 'line not a list item' };
  /* deleting a timed task in a work block of the plan file clears the task but keeps its time slot (delete the empty slot to remove the line) */
  const im = lines[ln].match(ITEM), tm = im && im[2].replace(STAMP, '').trim().match(/^(\d{1,2}(?::\d\d)?\s*(?:am|pm)?)(?![a-z0-9])\s*\S/i);
  let hh = ln; while (hh >= 0 && !/^##\s/.test(lines[hh])) hh--;
  if (tm && file === planPath(date) && hh >= 0 && /^##\s+(block:|.*work block \d)/i.test(lines[hh]) && /[ap]m|:/i.test(tm[1])) {
    const pre = lines[ln].match(/^(\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s*)?)/)[1].replace(/\[[xX]\]/, '[ ]');
    lines.splice(ln, 1 + noteCount(lines, ln), pre + tm[1].trim() + ' ');
    fs.writeFileSync(file, lines.join(nl));
    if (key && state.sw && state.sw.date === date && state.sw.key === key) { state.sw = null; saveState(); }
    return { ok: true, cleared: true };
  }
  lines.splice(ln, 1 + noteCount(lines, ln));
  fs.writeFileSync(file, lines.join(nl));
  if (key && state.sw && state.sw.date === date && state.sw.key === key) { state.sw = null; saveState(); }
  return { ok: true };
}
/* write the notes under one task line (replaces old notes; empty text removes them) */
function setNotes(date, key, line, notes) {
  let file, ln;
  if (key) { const t = loadDay(date).blocks.flatMap(b => b.tasks).find(x => x.key === key); if (!t) return { ok: false, error: 'task not found' }; file = t.file; ln = t.line; }
  else { file = planPath(date); ln = Number(line); }
  const src = read(file); if (src == null) return { ok: false, error: 'file missing' };
  const nl = src.includes('\r\n') ? '\r\n' : '\n', lines = src.split(/\r?\n/);
  if (!Number.isInteger(ln) || !ITEM.test(lines[ln] || '')) return { ok: false, error: 'line not a list item' };
  const ind = (lines[ln].match(/^\s*/)[0]) + '   ';
  const body = String(notes || '').replace(/\r/g, '').replace(/\s+$/, '').slice(0, 5000);
  const add = body ? body.split('\n').map(x => ind + '>' + (x.trim() ? ' ' + x.replace(/\s+$/, '') : '')) : [];
  lines.splice(ln + 1, noteCount(lines, ln), ...add);
  fs.writeFileSync(file, lines.join(nl));
  return { ok: true };
}
/* clear the time logged on one task: focus minutes, start time, the stamp on its line, and its row in the Time log */
function clearTime(date, key, line) {
  if (!key) return { ok: false, error: 'no key' };
  const k = date + '|' + key;
  delete state.focus[k]; delete state.started[k]; delete state.waterTask[k];
  if (state.sw && state.sw.date === date && state.sw.key === key) state.sw = null;
  saveState();
  let file = null, ln = null;
  if (line != null && line !== '') { file = planPath(date); ln = Number(line); }
  else { const t = loadDay(date).blocks.flatMap(b => b.tasks).find(x => x.key === key); if (t) { file = t.file; ln = t.line; } }
  const strip1 = f => { const src = read(f); if (src == null) return; const nl = src.includes('\r\n') ? '\r\n' : '\n', L = src.split(/\r?\n/); if (L[ln] != null && ITEM.test(L[ln]) && STAMP.test(L[ln])) { L[ln] = L[ln].replace(STAMP, ''); fs.writeFileSync(f, L.join(nl)); } };
  if (file && Number.isInteger(ln)) strip1(file);
  /* a plain-block task built into a block file also has its copy in the plan file */
  if (!key.startsWith('cb|')) { const pt = read(planPath(date)); if (pt != null) { const pp = parsePlan(pt), id = key.split('|')[0], m = pp.work[id] && pp.work[id].find(x => keyOf(x) === key); if (m && file !== planPath(date)) { ln = m.line; strip1(planPath(date)); } } }
  try { writeTimeLog(date); } catch (e) { console.error('timelog', e.message); }
  return { ok: true };
}
function customBlockLines(title) {
  const out = ['## Block: ' + title];
  ['work1', 'work2', 'work3'].forEach(id => {
    const b = BLOCK_BY_ID[id];
    out.push('### ' + b.name + ' (' + nice(b.s) + '-' + nice(b.e) + ')');
    for (let i = 0; i < Math.ceil((b.e - b.s) / 60); i++) out.push((i + 1) + '. [ ] ' + nice(b.s + 60 * i).replace(/^(\d+)(am|pm)$/, '$1:00$2') + ' ');
    out.push('');
  });
  return out;
}
function addBlock(date, title) {
  title = String(title || '').replace(/[\r\n#]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!title) return { ok: false, error: 'empty title' };
  const file = planPath(date), src = read(file);
  if (src == null) return { ok: false, error: 'no plan file for ' + date };
  const nl = src.includes('\r\n') ? '\r\n' : '\n', lines = src.split(/\r?\n/);
  if (lines.some(l => new RegExp('^##\\s+block:\\s*' + escRe(title) + '\\s*$', 'i').test(l))) return { ok: false, error: 'block exists' };
  let last = -1; lines.forEach((l, i) => { if (/^##\s+(.*work block \d|block:)/i.test(l)) last = i; });
  let at = lines.length;
  if (last >= 0) { at = lines.length; for (let i = last + 1; i < lines.length; i++) if (/^##\s/.test(lines[i])) { at = i; break; } }
  else { const k = lines.findIndex(l => /^##\s+(time log|recap)/i.test(l)); if (k >= 0) at = k; }
  while (at > 0 && at <= lines.length && lines[at - 1] !== undefined && lines[at - 1].trim() === '' && at > last + 1) at--;
  lines.splice(at, 0, '', ...customBlockLines(title));
  fs.writeFileSync(file, lines.join(nl));
  return { ok: true };
}
function customTitlesBefore(date) {
  let names = []; try { names = fs.readdirSync(ROOT).map(n => n.replace(/\.md$/, '')).filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < date); } catch { }
  names.sort().reverse();
  for (const n of names) { const t = read(planPath(n)); if (t) { const c = parsePlan(t).custom; if (c.length) return c.map(b => b.title); } }
  return [];
}
function customBlocksText(date) { return customTitlesBefore(date).map(t => '\n' + customBlockLines(t).join('\n')).join(''); }
function planTemplate(date) {
  const d = parseYmd(date), prev = ymd(addDays(d, -1));
  const wb = id => { const b = BLOCK_BY_ID[id]; return `## ${b.name} (${nice(b.s)}-${nice(b.e)}) - ${b.go}${b.water ? ` - ${b.water} cups water` : ''}\n${Array.from({ length: Math.ceil((b.e - b.s) / 60) }, (_, i) => (i + 1) + '. [ ] ' + nice(b.s + 60 * i).replace(/^(\d+)(am|pm)$/, '$1:00$2') + ' ').join('\n')}\n`; };
  const routine = BLOCKS.map(b => `| ${nice(b.s)}-${nice(b.e)} | ${b.name} | ${b.go} | ${b.water ? b.water + ' cups' : ''} |`).join('\n');
  return `---
date: ${date}
type: daily-plan
status: needs-filling
---
# Daily plan - ${longDate(d)}

> **Fill this in at 8pm.** Claude reads it at 8:30pm, builds the timer from it, and notifies you at each timed task. No other files are made.
> Timed task line: \`- 08:00 task name\` or \`- 2:30pm task name (25m)\`. Only timed lines in the work blocks send notifications. A line with no time still shows on the timer and the chart.

## 3 main things to get done today
1. [ ]
2. [ ]
3. [ ]

## To-do list (not time based)
1. [ ]

${wb('work1')}
${wb('work2')}
${wb('work3')}
${customBlocksText(date)}
## YouTube videos I studied today (fill in during the day)
- video title or link - what I learned
-

## Fixed routine (repeats every day)
| Time | Block | Go to | Water |
|---|---|---|---|
${routine}

${recapText(prev)}`;
}
function createPlan(date) {
  fs.mkdirSync(ROOT, { recursive: true });
  const p = planPath(date);
  if (exists(p)) return { created: false, file: p };
  fs.writeFileSync(p, planTemplate(date)); return { created: true, file: p };
}
function blockFileText(date, b, tasks) {
  const head = `---\nblock: ${b.id}\ndate: ${date}\ntime: ${b.start}-${b.end}\n---\n# ${b.name} - ${nice(b.s)}-${nice(b.e)}\n**Go:** ${b.go}${b.water ? `  \n**Water:** ${b.water} cups` : ''}\n\n`;
  if (b.work) {
    const rows = tasks.length ? tasks.map(t => `- [${t.done ? 'x' : ' '}] ${t.time == null ? '' : hhmm(t.time) + ' '}${t.title}${t.dur ? ` (${t.dur}m)` : ''}`).join('\n') : '- [ ] ';
    return `${head}## Tasks\nTimed lines (\`- [ ] 08:00 task\`) send a notification and show on the timer.\n\n${rows}\n`;
  }
  return `${head}## Checklist\n${b.water ? `- [ ] ${b.water} cups of water\n` : ''}- [ ] ${b.go}\n`;
}
/* the main list is a copy of every bullet in work blocks 1-3 (ticks follow the work lines) */
function syncMain(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/), got = [];
  let sec = null, hs = -1, he = -1;
  lines.forEach((ln, i) => {
    const h = ln.match(/^##\s+(.*)$/);
    if (h) {
      const t = h[1].toLowerCase();
      if (sec === 'main' && he < 0) he = i;
      sec = /main things/.test(t) ? 'main' : /work block \d/.test(t) ? 'work' : null;
      if (sec === 'main') hs = i;
      return;
    }
    if (sec !== 'work') return;
    const m = ln.match(ITEM); if (!m) return;
    const tx = m[2].replace(STAMP, '').trim();
    if (tx) got.push('- [' + (m[1] && m[1].toLowerCase() === 'x' ? 'x' : ' ') + '] ' + tx);
  });
  if (hs < 0) return text;
  if (he < 0) he = lines.length;
  lines.splice(hs + 1, he - hs - 1, ...got, '');
  return lines.join(nl);
}
function generate(date) {
  const p = planPath(date), text = read(p);
  if (text == null) return { ok: false, reason: 'no plan file' };
  const parsed = parsePlan(text);
  const nWork = Object.values(parsed.work).reduce((a, x) => a + x.length, 0);
  if (!parsed.main.length && !nWork) return { ok: false, reason: 'plan is still blank' };
  const flat = path.resolve(path.dirname(p)) === path.resolve(ROOT);   /* flat plan files: no per-block files, everything stays in the one plan file */
  for (const b of flat ? [] : BLOCKS) {
    const file = path.join(dayDir(date), b.file);
    let tasks = [];
    if (b.work) {
      tasks = parsed.work[b.id];
      const old = read(file);   /* keep ticks when rebuilding */
      if (old) { const prev = parseBlockFile(old, b, file); tasks = tasks.map(t => { const o = prev.find(x => keyOf(x) === keyOf(t)); return o ? { ...t, done: o.done } : t; }); }
    } else if (exists(file)) continue;
    fs.writeFileSync(file, blockFileText(date, b, tasks));
  }
  fs.writeFileSync(p, text.replace(/^status:.*$/m, 'status: built'));
  state.genMtime[date] = mtime(p); saveState();
  try { writeTimeLog(date); } catch { }
  return { ok: true, main: parsed.main.length, tasks: nWork, folder: dayDir(date) };
}

/* ---------- notifications ---------- */
function toast(title, body, launch) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP, 'notify.ps1'), '-Title', title, '-Body', body || ''];
  if (launch) args.push('-Launch', launch);
  try { cp.spawn('powershell.exe', args, { windowsHide: true, stdio: 'ignore' }).on('error', () => { }); } catch { }
  console.log('[toast]', title, '-', body || '');
}
const obsidianUri = file => 'obsidian://open?path=' + encodeURIComponent(file.replace(/\//g, '\\'));

/* ---------- the clock: 8pm plan, 8:30 build, timed-task notifications ---------- */
function tick() {
  try {
    const d = new Date(), today = ymd(d), tomorrow = ymd(addDays(d, 1)), m = d.getHours() * 60 + d.getMinutes();
    if (m >= toMin(CFG.planAt) && !state.ran.plan[tomorrow]) {
      const r = createPlan(tomorrow); state.ran.plan[tomorrow] = 1; saveState();
      if (r.created) toast("Fill in tomorrow's plan", 'Bullets for work blocks 1-3 (timed lines get a notification). Click to open.', obsidianUri(r.file));
    }
    if (m >= toMin(CFG.buildAt)) {
      const p = planPath(tomorrow);
      if (exists(p) && (!state.ran.gen[tomorrow] || mtime(p) > (state.genMtime[tomorrow] || 0) + 500)) {
        const g = generate(tomorrow);
        if (g.ok) { state.ran.gen[tomorrow] = 1; saveState(); console.log('[build]', tomorrow, g); }
        else if (!state.ran.blank[tomorrow]) { state.ran.blank[tomorrow] = 1; saveState(); toast("Tomorrow's plan is still blank", 'Fill the work block bullets. Click to open.', obsidianUri(p)); }
      }
    }
    /* edits made to today's plan during the day */
    const tp = planPath(today);
    if (exists(tp) && state.genMtime[today] && mtime(tp) > state.genMtime[today] + 500) generate(today);
    /* timed tasks inside work blocks - the only per-task notifications */
    const day = loadDay(today);
    for (const b of day.blocks) if (b.work) for (const t of b.tasks) {
      if (t.time == null || t.done) continue;
      const k = `${today}|${t.key}`;
      if (m >= t.time && m < t.time + 5 && !state.notified[k]) {
        state.notified[k] = 1; saveState();
        toast(`${nice(t.time)}  ${t.title}`, `${b.name}${t.plan ? ` - ${t.plan} min` : ''}`);
        alertTimer();
      }
    }
  } catch (e) { console.error('tick', e); }
}

/* ---------- timer window ---------- */
function edgePath() { return ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(exists); }
function runPin(cb, flash) {
  cp.execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(APP, 'pin-top.ps1'), '-Title', 'Focus Timer'].concat(flash ? ['-Flash'] : []), { windowsHide: true, timeout: 15000 }, (e, out) => cb((out || '').trim()));
}
/* bring the timer to the front and flash it (task start/end); opens it if it is not running */
let lastAlert = 0;
let alarmProc = null;
function stopAlarmSound() { if (alarmProc) { try { alarmProc.kill(); } catch { } alarmProc = null; } }
function startAlarmSound() {
  stopAlarmSound();
  try {
    alarmProc = cp.spawn('powershell.exe', ['-NoProfile', '-Command', '$end=(Get-Date).AddSeconds(40); while((Get-Date) -lt $end){ [System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 1200 }'], { windowsHide: true, stdio: 'ignore' });
    alarmProc.on('exit', () => { alarmProc = null; }); alarmProc.on('error', () => { });
  } catch { }
}
function alertTimer() {
  if (Date.now() - lastAlert < 3000) return; lastAlert = Date.now();
  runPin(res => { if (res !== 'pinned') launchTimer(() => { }); }, true);
  startAlarmSound();
}
function launchTimer(cb) {
  runPin(res => {
    if (res === 'pinned') return cb({ ok: true, already: true });
    const edge = edgePath(); if (!edge) return cb({ ok: false, error: 'Edge not found' });
    const prof = path.join(APP, 'edge-profile');
    const c = cp.spawn(edge, [`--app=http://127.0.0.1:${PORT}/timer`, '--window-size=380,340', '--window-position=40,40', `--user-data-dir=${prof}`, '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check'], { detached: true, stdio: 'ignore' });
    c.on('error', () => { }); c.unref();
    let tries = 0; const t = setInterval(() => { runPin(r => { if (r === 'pinned' || ++tries > 6) clearInterval(t); }); }, 1500);
    cb({ ok: true, already: false });
  });
}

/* ---------- http ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.json': 'application/json' };
const sendJson = (res, obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
const hostOk = req => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '');
const originOk = req => !req.headers.origin || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin);

const server = http.createServer(async (req, res) => {
  if (!hostOk(req)) { res.writeHead(403); return res.end('bad host'); }
  const u = new URL(req.url, 'http://x'), p = u.pathname, post = req.method === 'POST';
  if (post && !originOk(req)) return sendJson(res, { error: 'bad origin' }, 403);
  const dateQ = validDate(u.searchParams.get('date')) ? u.searchParams.get('date') : ymd(new Date());
  try {
    if (p === '/api/health') return sendJson(res, { ok: true, port: PORT, root: ROOT, rootExists: exists(ROOT), time: new Date().toISOString() });
    if (p === '/api/weekly' && !post) return sendJson(res, { weekly: state.weekly || {} });
    if (post && p === '/api/weekly') { const b = await body(req); if (!validDate(b.week)) return sendJson(res, { ok: false, error: 'bad week' }); const kp = (Array.isArray(b.kpis) ? b.kpis : []).slice(0, 40).map(k => ({ name: String(k.name || '').replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60), target: Math.max(1, Math.min(999, parseInt(k.target, 10) || 1)) })).filter(k => k.name); if (!state.weekly) state.weekly = {}; state.weekly[b.week] = { goal: String(b.goal || '').slice(0, 200), kpis: kp }; saveState(); return sendJson(res, { ok: true, weekly: state.weekly }); }
    if (p === '/api/now') return sendJson(res, nowInfo());
    if (p === '/api/history') return sendJson(res, { days: history(), today: ymd(new Date()) });
    if (p === '/api/summary') return sendJson(res, summary(dateQ));
    if (p === '/api/dashboard') return sendJson(res, { summary: summary(dateQ), week: week(dateQ) });
    if (post && p === '/api/task') { const b = await body(req); const d = validDate(b.date) ? b.date : ymd(new Date()); return sendJson(res, { ok: setTask(d, String(b.key || ''), !!b.done) }); }
    if (post && p === '/api/edittask') { const b = await body(req); return sendJson(res, editTask(String(b.date || ''), b.line, b.text, b.value, b.offers)); }
    if (post && p === '/api/addblock') { const b = await body(req); return sendJson(res, addBlock(String(b.date || ''), b.title)); }
    if (post && p === '/api/notes') { const b = await body(req); return sendJson(res, setNotes(String(b.date || ''), b.key ? String(b.key) : '', b.line, b.notes)); }
    if (post && p === '/api/cleartime') { const b = await body(req); return sendJson(res, clearTime(String(b.date || ''), String(b.key || ''), b.line)); }
    if (post && p === '/api/deltask') { const b = await body(req); return sendJson(res, deleteTask(String(b.date || ''), b.key ? String(b.key) : '', b.line)); }
    if (post && p === '/api/addtask') { const b = await body(req); return sendJson(res, addTask(String(b.date || ''), String(b.block || ''), b.text)); }
    if (post && p === '/api/done') { const b = await body(req); return sendJson(res, setDone(String(b.date || ''), b.key ? String(b.key) : null, b.main != null ? b.main : null, b.done)); }
    if (post && p === '/api/sw') { const b = await body(req); let min = 0; if (b.action === 'start' && b.key) startSw(String(b.key), String(b.title || '')); else min = stopSw(); return sendJson(res, { ok: true, minutes: Math.round(min * 10) / 10, sw: swInfo() }); }
    if (post && p === '/api/pomodoro') { const b = await body(req); const d = ymd(new Date()); if (b.completed) bumpPomo(d); logFocus(d, b.key ? String(b.key) : null, +b.minutes || 0); return sendJson(res, { ok: true }); }
    if (post && p === '/api/plan') { const b = await body(req); const d = validDate(b.date) ? b.date : ymd(addDays(new Date(), 1)); const r = createPlan(d); return sendJson(res, { ok: true, ...r }); }
    if (post && p === '/api/generate') { const b = await body(req); const d = validDate(b.date) ? b.date : ymd(addDays(new Date(), 1)); return sendJson(res, generate(d)); }
    if (post && p === '/api/open-plan') { const b = await body(req); const d = validDate(b.date) ? b.date : ymd(new Date()); const f = planPath(d); if (!exists(f)) return sendJson(res, { ok: false, error: 'no plan file' }); cp.spawn('cmd.exe', ['/c', 'start', '', obsidianUri(f)], { windowsHide: true, stdio: 'ignore', detached: true }).unref(); return sendJson(res, { ok: true }); }
    if (post && p === '/api/water') { const b = await body(req); const d = ymd(new Date()); if (!BLOCK_BY_ID[b.block]) return sendJson(res, { ok: false }); if (b.key) { state.waterTask[d + '|' + b.key] = !!b.done; state.water[d + '|' + b.block] = Object.keys(state.waterTask).some(k => k.startsWith(d + '|' + b.block + '|') && state.waterTask[k]); } else state.water[d + '|' + b.block] = !!b.done;
      saveState(); try { writeTimeLog(d); } catch { } try { writeWater(d, b.block); } catch { } return sendJson(res, { ok: true }); }
    if (post && p === '/api/alarm-stop') { stopAlarmSound(); return sendJson(res, { ok: true }); }
    if (post && p === '/api/started') { const b = await body(req); const d = ymd(new Date()); const k = `${d}|${String(b.key || '')}`; if (b.key && !state.started[k]) { const n = new Date(); state.started[k] = nice(n.getHours() * 60 + n.getMinutes()); saveState(); try { writeTimeLog(d); } catch { } } return sendJson(res, { ok: true }); }
    if (post && p === '/api/alert') { alertTimer(); return sendJson(res, { ok: true }); }
    if (post && p === '/api/launch-timer') return launchTimer(r => sendJson(res, r));
    if (p === '/' ) { res.writeHead(302, { location: '/dash' }); return res.end(); }
    const file = { '/dash': 'dash.html', '/timer': 'timer.html', '/history': 'history.html' }[p] || p.replace(/^\/+/, '');
    const fp = path.join(PUB, file);
    if (!fp.startsWith(PUB + path.sep) || !exists(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(fp).pipe(res);
  } catch (e) { console.error(e); sendJson(res, { error: String(e.message) }, 500); }
});
server.listen(PORT, '127.0.0.1', () => { console.log(`Daily Focus on http://127.0.0.1:${PORT}  (plans: ${ROOT})`); try { writeTimeLog(ymd(new Date())); } catch (e) { console.error('timelog', e.message); } tick(); setInterval(tick, 20000); });
server.on('error', e => { console.error('server error', e.message); process.exit(1); });
module.exports = { parsePlan, parseTimed, summary, loadDay, generate, createPlan };

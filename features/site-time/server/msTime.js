


let C = null;
const D = () => C.db;
const ADMIN = ['Admin', 'System Administrator'];
const bad = (res, m) => res.status(400).json({ error: 'Validation Error: ' + m });
const pad = n => String(n).padStart(2, '0');
const DEFAULT_TZ = 'UTC';

function validZone(tz) { if (typeof tz !== 'string' || !tz || tz.length > 64) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
const fmtCache = {};
function parts(ms, tz) {
  const f = fmtCache[tz] || (fmtCache[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const o = {}; for (const p of f.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return { y: o.year, m: o.month, d: o.day, hh: o.hour % 24, mm: o.minute, ss: o.second };
}
function offsetMin(ms, tz) { const p = parts(ms, tz); return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(ms / 1000) * 1000) / 60000); }
function wallToUtc(y, m, d, hh, mm, tz) {
  const t = Date.UTC(y, m - 1, d, hh, mm);
  const o = offsetMin(t, tz); let u = t - o * 60000;
  const o2 = offsetMin(u, tz); if (o2 !== o) u = t - o2 * 60000;
  return u;
}
const offText = o => { const a = Math.abs(o); return 'UTC' + (o < 0 ? '-' : '+') + Math.floor(a / 60) + (a % 60 ? ':' + pad(a % 60) : ''); };
const isoOff = (ms, tz) => { const p = parts(ms, tz), o = offsetMin(ms, tz), a = Math.abs(o); return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}:${pad(p.ss)}${o < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`; };
const dateKey = p => `${p.y}-${pad(p.m)}-${pad(p.d)}`;


function sundayOf(y, m, d) { const t = new Date(Date.UTC(y, m - 1, d)); return new Date(t - t.getUTCDay() * 86400000); }
function sunWeek(y, m, d) {
  const sun = sundayOf(y, m, d), sat = new Date(+sun + 6 * 86400000), wy = sat.getUTCFullYear();
  const w1 = sundayOf(wy, 1, 1);
  return { year: wy, week: 1 + Math.round((sun - w1) / (7 * 86400000)), sun, sat };
}
function isoWeek(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d)); const dow = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - dow + 3);
  const wy = t.getUTCFullYear(); const first = new Date(Date.UTC(wy, 0, 4)); const fdow = (first.getUTCDay() + 6) % 7;
  return { year: wy, week: 1 + Math.round(((t - first) / 86400000 - 3 + fdow) / 7) };
}
const zoneOf = site => { const r = D().prepare('SELECT tz FROM site_timezones WHERE site = ?').get(site); return r ? r.tz : DEFAULT_TZ; };
const setting = (k, d) => { try { const r = D().prepare('SELECT value FROM system_settings WHERE key = ?').get(k); return r && r.value !== null && r.value !== '' ? r.value : d; } catch (e) { return d; } };
function shiftCfg() {
  const m = String(setting('shift_start_time', '00:00')).match(/^(\d{1,2}):(\d{2})/);
  const hours = Number(setting('shift_duration_hours', 24)) || 24, perDay = Math.max(1, Math.floor(24 / hours + 1e-9)), raw = Number(setting('shift_count', null));
  return { sh: m ? Number(m[1]) : 0, sm: m ? Number(m[2]) : 0, hours, count: Number.isInteger(raw) && raw >= 1 ? Math.min(raw, perDay) : perDay, cadence: Number(setting('production_cadence_minutes', 30)) || 30 };
}

function shiftOfDay(y, m, d, k, tz, cfg) {
  const a = cfg.sh * 60 + cfg.sm + k * cfg.hours * 60, b = a + cfg.hours * 60;
  const wall = mins => wallToUtc(y, m, d + Math.floor(mins / 1440), Math.floor((mins % 1440) / 60), mins % 60, tz);
  return { startMs: wall(a), endMs: wall(b), no: k + 1, night: (a % 1440) + cfg.hours * 60 > 1440, day: `${y}-${pad(m)}-${pad(d)}` };
}
function shiftContaining(ms, tz, cfg) {
  const p = parts(ms, tz);
  for (let back = 0; back <= 2; back++) {
    const t = new Date(Date.UTC(p.y, p.m - 1, p.d - back));
    for (let k = 0; k < cfg.count; k++) {
      const s = shiftOfDay(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), k, tz, cfg);
      if (ms >= s.startMs && ms < s.endMs) return s;
    }
  }
  return null;
}
const parseDate = v => { if (!v) return NaN; const s = String(v); return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z'); };

function lineLimitOf(user) {
  if (ADMIN.includes(user.role)) return null;
  const o = require('../../../server/msOps');
  return o.lineLimit(o.userRow(user.username) || user);
}

function plantLimitOf(user) {
  if (ADMIN.includes(user.role)) return null;
  const o = require('../../../server/msOps');
  return o.plantLimit(o.userRow(user.username) || user);
}

function rowLimitOf(user) {
  const A = lineLimitOf(user); if (A) return A;
  const P = plantLimitOf(user); return P && P.lines ? P : null;
}
const inLines = (A, site, line) => require('../../../server/msOps').inLines(A, site, line);
function sitesFor(user, want) {
  const all = D().prepare('SELECT DISTINCT site_name AS s FROM master_lines WHERE active = 1').all().map(r => r.s);
  const o = require('../../../server/msOps');
  const A = lineLimitOf(user), P = A ? null : plantLimitOf(user);
  const mine = A ? D().prepare('SELECT site_name, name FROM master_lines WHERE active = 1').all().filter(r => inLines(A, r.site_name, r.name)).map(r => r.site_name) : null;
  const ok = all.filter(s => (mine ? mine.includes(s) : P ? P.sites.includes(s) : ADMIN.includes(user.role) || o.covers(o.userRow(user.username) || user, s, null)));
  return want && want !== 'all' ? ok.filter(s => s === want) : ok;
}
function periodOf(q) {
  const p = String(q.period || 'day');
  if (!['shift', 'day', 'week', 'month'].includes(p)) return null;
  let date = q.date, month = q.month, week = q.week;
  if (p === 'month') { const m = String(month || (date || '').slice(0, 7)).match(/^(\d{4})-(\d{2})$/); return m ? { p, y: +m[1], m: +m[2], label: null } : null; }
  if (p === 'week' && week) { const m = String(week).match(/^(\d{4})-W(\d{2})$/); if (!m) return null; const sun = new Date(+sundayOf(+m[1], 1, 1) + (+m[2] - 1) * 7 * 86400000); date = sun.toISOString().slice(0, 10); }
  const m = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return null;
  return { p, y: +m[1], m: +m[2], d: +m[3] };
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function labelOf(per) {
  if (per.p === 'month') return `${MON[per.m - 1]} ${per.y}, site time zone`;
  const t = new Date(Date.UTC(per.y, per.m - 1, per.d));
  if (per.p === 'week') { const w = sunWeek(per.y, per.m, per.d); return `Week ${w.week} ${w.year} (Sun ${w.sun.getUTCDate()} ${MON[w.sun.getUTCMonth()]} - Sat ${w.sat.getUTCDate()} ${MON[w.sat.getUTCMonth()]}), site time zone`; }
  return `${DOW[t.getUTCDay()]} ${per.d} ${MON[per.m - 1]} ${per.y}${per.p === 'shift' ? ' (shift)' : ''}, site time zone`;
}
function inPeriod(per, key, basisDay) {
  const [y, m, d] = key.split('-').map(Number);
  if (per.p === 'month') return y === per.y && m === per.m;
  if (per.p === 'week') return +sundayOf(y, m, d) === +sundayOf(per.y, per.m, per.d);
  return y === per.y && m === per.m && d === per.d;
}
function siteReport(site, per, q, limit) {
  const tz = zoneOf(site), cfg = shiftCfg();
  const basis = q.basis === 'shift' || q.basis === 'calendar' ? q.basis : (per.p === 'day' || per.p === 'shift' ? 'shift' : 'calendar');
  const rows = [];
  for (const r of D().prepare('SELECT * FROM production_logs WHERE site = ? ORDER BY id').all(site)) {
    const ms = parseDate(r.date); if (!Number.isFinite(ms)) continue;
    const sh = shiftContaining(ms, tz, cfg);
    const key = basis === 'shift' && sh ? sh.day : dateKey(parts(ms, tz));
    if (!inPeriod(per, key)) continue;
    if (q.line && r.line !== C.canonLine(site, String(q.line))) continue;
    if (limit && !inLines(limit, site, r.line)) continue;
    if (per.p === 'shift') { const want = String(q.shift || '1').toLowerCase(); if (!sh || !(want === 'night' ? sh.night : sh.no === Number(want))) continue; }
    rows.push({ site, site_tz: tz, slot_start: isoOff(ms, tz), slot_utc: new Date(ms).toISOString(), report_day: key, shift_no: sh ? sh.no : null, line: r.line, product: r.product, work_order: r.work_order,
      total: r.total_output, good: r.good_output, rejects: r.rejects, planned_min: r.planned_production_time, run_min: r.run_time, missed: r.work_order === 'MISSED-WINDOW' });
  }
  const t = { records: rows.length, slots: new Set(rows.map(r => r.slot_utc)).size, missed: rows.filter(r => r.missed).length, total: 0, good: 0, rejects: 0, planned_min: 0, run_min: 0 };
  for (const r of rows) { t.total += r.total; t.good += r.good; t.rejects += r.rejects; t.planned_min += r.planned_min; t.run_min += r.run_min; }
  return { site, site_tz: tz, basis, rows, totals: t };
}

function register(app, ctx) {
  C = ctx;
  const { requireAuth } = ctx;
  app.put('/api/config/ms/site-timezone', requireAuth, (req, res) => {
    if (!ADMIN.includes(req.user.role)) return res.status(403).json({ error: 'Forbidden: only the admin sets the plant time zone.' });
    const b = req.body || {}; const site = String(b.site || '').trim();
    if (!site || !D().prepare('SELECT 1 FROM master_lines WHERE site_name = ?').get(site)) return bad(res, 'site (plant) not found.');
    if (!validZone(b.tz)) return bad(res, `'${String(b.tz).slice(0, 64)}' is not a valid IANA time zone (for example Europe/Berlin).`);
    const old = D().prepare('SELECT tz FROM site_timezones WHERE site = ?').get(site);
    D().prepare('INSERT INTO site_timezones (site, tz, set_by, set_at) VALUES (?,?,?,?) ON CONFLICT(site) DO UPDATE SET tz = excluded.tz, set_by = excluded.set_by, set_at = excluded.set_at').run(site, b.tz, req.user.username, new Date().toISOString());
    ctx.logAudit('site_timezones', site, 'TIMEZONE_SET', req.user.username, old ? { tz: old.tz } : null, { tz: b.tz });
    res.json({ success: true, site, tz: b.tz, old_tz: old ? old.tz : null });
  });
  app.get('/api/config/ms/site-timezones', requireAuth, (req, res) => {
    res.json(D().prepare('SELECT DISTINCT site_name AS site FROM master_lines WHERE active = 1 ORDER BY site_name').all().map(r => ({ site: r.site, tz: zoneOf(r.site) })));
  });
  app.get('/api/site-time', requireAuth, (req, res) => {
    const site = String(req.query.site || req.user.site || '');
    const tz = zoneOf(site), now = Date.now(), p = parts(now, tz), o = offsetMin(now, tz);
    const short = site.split(' - ')[0] || site;
    res.json({ site, tz, now_utc: new Date(now).toISOString(), local_iso: isoOff(now, tz), utc_offset: offText(o), text: `${short} - ${tz} - ${pad(p.hh)}:${pad(p.mm)} (${offText(o)})` });
  });


  const PERIOD_ROLES = ['Plant Manager', 'Continuous Improvement Lead', 'Admin', 'System Administrator'];
  app.get('/api/reports/period', requireAuth, (req, res, next) => {
    if (!req.user || !PERIOD_ROLES.includes(req.user.role)) return res.status(403).json({ error: `Forbidden: the period report belongs to the Plant manager, the CI lead and the administrator; your role ${req.user ? req.user.role : 'unknown'} cannot read or export it.` });
    next();
  }, (req, res) => {
    const per = periodOf(req.query); if (!per) return bad(res, 'period (shift, day, week, month) with date YYYY-MM-DD, week YYYY-Www or month YYYY-MM is required.');
    const sites = sitesFor(req.user, String(req.query.site || 'all'));
    if (!sites.length) return res.status(403).json({ error: 'Forbidden: no plant in your scope for this report.' });
    const limit = rowLimitOf(req.user);
    const reps = sites.map(s => siteReport(s, per, req.query, limit));
    const all = { records: 0, slots: 0, missed: 0, total: 0, good: 0, rejects: 0, planned_min: 0, run_min: 0 };
    for (const r of reps) for (const k of Object.keys(all)) all[k] += r.totals[k];
    const label = labelOf(per);
    if (req.query.format === 'csv') {
      const cols = ['site', 'site_tz', 'slot_start', 'report_day', 'shift_no', 'line', 'product', 'work_order', 'total', 'good', 'rejects', 'planned_min', 'run_min', 'missed'];


      const esc = require('../../../server/csvCell').csvCell;
      const lines = [`# ${label}`, cols.join(',')];
      for (const r of reps) for (const x of r.rows) lines.push(cols.map(c => esc(x[c])).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); return res.send(lines.join('\n') + '\n');
    }
    res.json({ period: per.p, label, sites: reps, all_plants: all });
  });
  app.get('/api/reports/shift-slots', requireAuth, (req, res) => {
    const site = String(req.query.site || ''); const sites = sitesFor(req.user, site);
    if (!sites.length) return res.status(403).json({ error: 'Forbidden: that plant is outside your scope.' });
    const m = String(req.query.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return bad(res, 'date YYYY-MM-DD is required.');
    const tz = zoneOf(site), cfg = shiftCfg(); const want = String(req.query.shift || 'night').toLowerCase();
    let sh = null;
    for (let k = 0; k < cfg.count; k++) { const s = shiftOfDay(+m[1], +m[2], +m[3], k, tz, cfg); if (want === 'night' ? s.night : s.no === Number(want)) { sh = s; break; } }
    if (!sh) return res.status(404).json({ error: 'No such shift on that day.' });
    const step = cfg.cadence * 60000, slots = [];
    for (let t = sh.startMs; t < sh.endMs; t += step) slots.push({ slot_id: new Date(t).toISOString(), local_label: (p => `${pad(p.hh)}:${pad(p.mm)}`)(parts(t, tz)), local_iso: isoOff(t, tz) });
    const have = new Set(D().prepare('SELECT date, line, product FROM production_logs WHERE site = ?').all(site).map(r => new Date(parseDate(r.date)).toISOString() + '|' + r.line + '|' + r.product));
    const lines = D().prepare('SELECT name FROM master_lines WHERE active = 1 AND site_name = ?').all(site).map(r => r.name).filter(l => !req.query.line || l === C.canonLine(site, String(req.query.line)));
    const limit = rowLimitOf(req.user);
    const zero = [];
    for (const l of lines.filter(n => !limit || inLines(limit, site, n))) for (const p of D().prepare('SELECT DISTINCT name FROM master_products WHERE active = 1 AND line_name = ?').all(l)) for (const s of slots) if (!have.has(s.slot_id + '|' + l + '|' + p.name)) zero.push({ slot_id: s.slot_id, local_label: s.local_label, line: l, product: p.name });
    res.json({ site, site_tz: tz, shift_day: sh.day, shift_no: sh.no, night: sh.night, start: isoOff(sh.startMs, tz), end: isoOff(sh.endMs, tz), real_hours: (sh.endMs - sh.startMs) / 3600000, planned_min: (sh.endMs - sh.startMs) / 60000, slot_count: slots.length, slots, zero_rows: zero });
  });
}



function siteWallShiftMin(site, ms) {
  try {
    if (!C || !site) return 0;
    const r = D().prepare('SELECT tz FROM site_timezones WHERE site = ?').get(String(site));
    if (!r || !r.tz) return 0;
    const server = -new Date(ms).getTimezoneOffset();
    return offsetMin(ms, r.tz) - server;
  } catch (e) { return 0; }
}






const SHIFT_NAMES = ['Shift 1 (Day)', 'Shift 2 (Swing)', 'Shift 3 (Night)', 'Shift 4'];
function zonedShiftSchedule(site, startStr, durHours, nowMs) {
  let tz = null;
  try { const r = site ? D().prepare('SELECT tz FROM site_timezones WHERE site = ?').get(String(site)) : null; tz = r && r.tz && validZone(r.tz) ? r.tz : null; } catch (e) { tz = null; }
  if (!tz) return null;
  const mt = String(startStr || '08:00').match(/^(\d{1,2}):(\d{2})/);
  const hours = Number(durHours) || 8;
  const cfg = { sh: mt ? Number(mt[1]) : 8, sm: mt ? Number(mt[2]) : 0, hours };
  const per = Math.max(1, Math.round(24 / hours));
  const p = parts(nowMs, tz);
  let cur = null, curK = 0, curDay = null;
  for (let back = 0; back <= 2 && !cur; back++) {
    const t = new Date(Date.UTC(p.y, p.m - 1, p.d - back));
    for (let k = per - 1; k >= 0 && !cur; k--) {
      const sh = shiftOfDay(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), k, tz, cfg);
      if (nowMs >= sh.startMs && nowMs < sh.endMs) { cur = sh; curK = k; curDay = t; }
    }
  }
  if (!cur) return null;
  const nk = (curK + 1) % per;
  const nd = nk === 0 ? new Date(curDay.getTime() + 86400000) : curDay;
  const nxt = shiftOfDay(nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate(), nk, tz, cfg);
  const hm = ms => { const q = parts(ms, tz); return `${pad(q.hh)}:${pad(q.mm)}`; };
  const len = cur.endMs - cur.startMs;
  const curName = SHIFT_NAMES[curK] || `Shift ${curK + 1}`, nextName = SHIFT_NAMES[nk] || `Shift ${nk + 1}`;
  return {
    shift_start_time: startStr || '08:00', shift_duration_hours: hours, site: String(site), site_tz: tz,
    current_shift: { index: curK + 1, name: curName, start_time: hm(cur.startMs), end_time: hm(cur.endMs), start_iso: new Date(cur.startMs).toISOString(), end_iso: new Date(cur.endMs).toISOString(),
      start_local: isoOff(cur.startMs, tz), end_local: isoOff(cur.endMs, tz), real_hours: len / 3600000, ms_remaining: Math.max(0, cur.endMs - nowMs), ms_elapsed: Math.max(0, nowMs - cur.startMs),
      pct_remaining: Number(((Math.max(0, cur.endMs - nowMs) / len) * 100).toFixed(1)) },
    next_shift: { index: nk + 1, name: nextName, start_time: hm(nxt.startMs), end_time: hm(nxt.endMs), start_iso: new Date(nxt.startMs).toISOString(), end_iso: new Date(nxt.endMs).toISOString(),
      real_hours: (nxt.endMs - nxt.startMs) / 3600000 },
    handover_summary: `${curName} (${hm(cur.startMs)} → ${hm(cur.endMs)}) handing over to ${nextName} (${hm(nxt.startMs)} → ${hm(nxt.endMs)}), plant time ${String(site)} (${tz})`
  };
}


function plantZone(site) {
  try { if (!C || !site) return null; const r = D().prepare('SELECT tz FROM site_timezones WHERE site = ?').get(String(site)); return r && r.tz && validZone(r.tz) ? r.tz : null; } catch (e) { return null; }
}

function zoneMidnightMs(ms, tz, addDays) {
  const p = parts(ms, tz); const t = new Date(Date.UTC(p.y, p.m - 1, p.d + (addDays || 0)));
  return wallToUtc(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), 0, 0, tz);
}


function periodBounds(site, kind, nowMs) {
  const tz = plantZone(site);
  let y, m, d, dow;
  if (tz) { const p = parts(nowMs, tz); y = p.y; m = p.m; d = p.d; dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
  else { const n = new Date(nowMs); y = n.getFullYear(); m = n.getMonth() + 1; d = n.getDate(); dow = n.getDay(); }
  const at = (yy, mm, dd) => { if (tz) { const t = new Date(Date.UTC(yy, mm - 1, dd)); return wallToUtc(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), 0, 0, tz); } return new Date(yy, mm - 1, dd, 0, 0, 0, 0).getTime(); };
  const ymd = ms => { if (tz) return dateKey(parts(ms, tz)); const x = new Date(ms); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; };
  let f, t;
  if (kind === 'today') { f = at(y, m, d); t = at(y, m, d + 1); }
  else if (kind === 'yesterday') { f = at(y, m, d - 1); t = at(y, m, d); }
  else if (kind === 'this_week') { f = at(y, m, d - dow); t = at(y, m, d + 1); }
  else if (kind === 'last_week') { f = at(y, m, d - dow - 7); t = at(y, m, d - dow); }
  else if (kind === 'this_month') { f = at(y, m, 1); t = at(y, m, d + 1); }
  else if (kind === 'last_month') { f = at(y, m - 1, 1); t = at(y, m, 1); }
  else return null;
  return { fromMs: f, toMs: t, from: ymd(f), to: ymd(t - 1), tz: tz || null };
}
module.exports = { register, validZone, siteWallShiftMin, zonedShiftSchedule, plantZone, zoneMidnightMs, periodBounds };

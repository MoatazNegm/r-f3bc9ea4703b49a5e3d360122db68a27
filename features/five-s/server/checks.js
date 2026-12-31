'use strict';

const crypto = require('crypto');
const photoStoreDefault = require('../../../server/photoStore');
const claimsDefault = require('./claims');
const refsDefault = require('./refs');
const { runReading } = require('./reading');

const ROLES = new Set(['Machine Operator', 'Maintenance Technician', 'Supervisor', 'Continuous Improvement Lead', 'Plant Manager']);
const TYPES = new Set(['planned', 'end_of_shift', 'any_time', 'product_change']);
const MODES = new Set(['trial', 'auto']);
const idOk = x => typeof x === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(x);
const isoNow = () => new Date().toISOString();
const json = x => { try { return x ? JSON.parse(x) : {}; } catch (_) { return {}; } };
const normDigits = s => String(s || '').replace(/[٠-٩۰-۹]/g, c => String('٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹'.indexOf(c) % 10));
const live = a => !!a && a.active !== 0 && a.active !== false && MODES.has(a.mode);
const userRole = req => req.user && req.user.role;
function statusError(status, error, extra = {}) { const e = new Error(error); e.status = status; Object.assign(e, extra); return e; }
function fail(res, e) { return res.status(e.status || 503).json({ error: e.message || 'Storage unavailable', ...(e.field ? { field: e.field } : {}), ...(e.code ? { code: e.code } : {}) }); }
function database(req, ctx) { return req && req.db || ctx && ctx.db || require('../../../server/db'); }
function inAssignment(user, row, opts) { return require('../../../server/scope').inAssignment(user, row, opts); }
const FLOOR_ROLES = new Set(['Machine Operator', 'Maintenance Technician', 'Supervisor']);
function options(ctx) { return { db: ctx && ctx.db || require('../../../server/db'), photoStore: ctx && ctx.photoStore || photoStoreDefault, claims: ctx && ctx.claims || claimsDefault, refs: ctx && ctx.refs || refsDefault, logAudit: ctx && ctx.logAudit || ((...args) => require('../../../server/platform/audit').logAudit(...args)) }; }
function areaScope(req, a, write) {
  if (!req.user || req.user.active === 0 || req.user.active === false || !ROLES.has(userRole(req))) throw statusError(write ? 403 : 404, 'Not found');
  if (!a || !inAssignment(req.user, { site: a.site, line: a.line }, { managers: true })) throw statusError(write ? 403 : 404, 'Not found');
}
function getArea(db, body) {
  if (body.area_id) return db.prepare('SELECT * FROM five_s_places WHERE place_id = ? OR CAST(id AS TEXT) = ?').get(String(body.area_id), String(body.area_id));
  if (body.code) return db.prepare('SELECT * FROM five_s_places WHERE lower(COALESCE(code,\'\')) = lower(?)').get(normDigits(body.code));
  return null;
}
function currentProduct(db, a) {
  const r = db.prepare("SELECT to_product FROM changeover_runs WHERE line = ? AND COALESCE(site,'') = COALESCE(?,'') AND status IN ('Completed','Ended','Done') ORDER BY ended_at DESC, id DESC LIMIT 1").get(a.line, a.site);
  return r && r.to_product || '';
}
function productActive(db, areaId, product) { return !!db.prepare('SELECT 1 FROM five_s_area_products WHERE place_id = ? AND product = ? AND COALESCE(active,1) = 1').get(areaId, product); }
function areaProducts(db, areaId) { return db.prepare('SELECT product FROM five_s_area_products WHERE place_id = ? AND COALESCE(active,1) = 1 ORDER BY product').all(areaId).map(x => x.product); }
function dueRows(db, areaId, now, product) { return db.prepare("SELECT d.*, r.\"trigger\" AS trigger_type, r.media AS rule_media, r.source AS rule_source FROM five_s_due d LEFT JOIN five_s_schedule_rules r ON r.id = d.rule_id WHERE d.place_id = ? AND d.state = 'open' AND d.opens_at <= ? AND d.grace_until >= ? AND (COALESCE(d.product,'') = '' OR d.product = ?) ORDER BY d.due_at, d.id").all(areaId, now, now, product || ''); }
function dueMediaAllowed(d, media) { return !d.rule_media || d.rule_media === 'either' || d.rule_media === media; }
function checkFor(db, id) { return db.prepare('SELECT * FROM five_s_checks WHERE check_id = ? AND COALESCE(engine,\'classic\') = \'places\'').get(String(id)); }
function publicCheck(c) { const q = json(c.quality_json); return { id: c.check_id, area_id: c.place_id, type: c.check_type || 'planned', product: c.product || '', media: c.media || 'photo', live: !!c.live, status: c.status, ...(c.result ? { result: c.result } : {}), created_at: json(c.quality_json).started_at || c.submitted_at, ...(q.quality ? { quality: q.quality } : {}), ...(q.near_duplicate ? { near_duplicate: true } : {}) }; }
function frameDataUrl(value) {
  if (typeof value !== 'string') return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64'); if (!buf.length || buf.length > 8 * 1024 * 1024) return null;
  const ok = m[1] === 'image/jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff : m[1] === 'image/png' ? buf.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP';
  return ok ? { mime: m[1], bytes: buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') } : null;
}
function phash(bytes, mime) {
  if (mime !== 'image/jpeg') return null;
  // A tiny deterministic JPEG fingerprint; exact copied files are handled by sha256.
  // Decode-free sampling avoids a dependency and never labels unreadable formats.
  if (bytes.length < 128) return null;
  const samples = Buffer.alloc(64);
  for (let i = 0; i < 64; i++) samples[i] = bytes[Math.floor(i * (bytes.length - 1) / 63)];
  const avg = samples.reduce((a, b) => a + b, 0) / 64;
  let bits = 0n; for (let i = 0; i < 64; i++) if (samples[i] >= avg) bits |= 1n << BigInt(i);
  return bits.toString(16).padStart(16, '0');
}
function nearMatch(a, b) { if (!a || !b) return false; let n = 0; const x = BigInt('0x' + a), y = BigInt('0x' + b), z = x ^ y; for (let i = 0; i < 64; i++) if ((z >> BigInt(i)) & 1n) n++; return n <= 5; }
function qMerge(row, patch) { return { ...json(row.quality_json), ...patch }; }
function audit(ctx, db, id, before, after, req, action = 'update') { const logger = ctx && ctx.logAudit || ((...args) => require('../../../server/platform/audit').logAudit(...args)); const floor = req && FLOOR_ROLES.has(userRole(req)); const role = floor ? userRole(req) : req && req.user && req.user.username || 'System'; const clean = x => { if (!x || typeof x !== 'object') return x; const y = { ...x }; if (floor) { delete y.submitted_by; delete y.username; } return y; }; try { logger('five_s_checks', id, action, role, clean(before), clean(after)); } catch (_) {} }
function writeUpdate(claims, table, set, where) { return claims.updateIfMine(table, set, where); }
function lookupSopWindow(db, area, sop, user, from) {
  return db.prepare("SELECT * FROM five_s_checks WHERE COALESCE(engine,'classic') = 'places' AND place_id = ? AND sop_id = ? AND submitted_by = ? AND COALESCE(superseded_by,'') = '' AND COALESCE(sop_title,'') = ? AND COALESCE(submitted_at,'') >= ? ORDER BY submitted_at DESC, check_id DESC LIMIT 1").get(area.place_id || area.id, sop.sop_id, user.username, sop.title || '', from);
}

async function placeCheck(req, { area, sop, logId, user, photo }) {
  const { db, photoStore, claims, refs, logAudit } = options(null);
  if (!live(area)) throw statusError(409, 'Area is not live');
  const data = frameDataUrl(photo); if (!data) throw statusError(400, 'Invalid photo', { field: 'photo' });
  const started = isoNow(); const windowStart = sop.window_start || new Date(Date.now() - (Number(sop.frequency_value) || 30) * 60000).toISOString();
  const prior = lookupSopWindow(db, area, sop, user, windowStart);
  if (prior) {
    const pf = db.prepare('SELECT * FROM five_s_check_frames WHERE check_id = ? AND frame_no = 1').get(prior.check_id);
    if (pf && pf.sha256 === data.sha256) return { check_id: prior.check_id };
  }
  if (db.prepare('SELECT 1 FROM five_s_ref_photos WHERE sha256 = ? AND COALESCE(removed_at,\'\') = \'\'').get(data.sha256)) throw statusError(409, 'Photo already used', { code: 'copied' });
  const product = sop.product || currentProduct(db, area); const version = refs.activeVersion(db, area.id, product);
  if (!version) throw statusError(409, 'No active layout');
  const open = dueRows(db, area.id, started, product)[0] || null;
  const checkId = String(claims.newNumId()); const saved = await photoStore.save(photo, `check-${checkId}-1`);
  if (!saved) throw statusError(503, 'Storage unavailable');
  const row = { check_id: checkId, engine: 'places', check_type: open && open.trigger_type === 'shift_end' ? 'end_of_shift' : open && open.reason === 'product_change' ? 'product_change' : open ? 'planned' : 'any_time', media: 'photo', live: req && req.body && req.body.live === true ? 1 : 0, status: 'pending', place_id: area.place_id || area.id, place_name: area.name, product, version_id: version.id, due_id: open && open.id || null, sop_id: sop.sop_id, sop_title: sop.title, log_id: logId || null, submitted_by: user.username, submitted_role: user.role, site: area.site, line: area.line, submitted_at: started, quality_json: JSON.stringify({ started_at: started, near_duplicate: false, file_unblocked: req && req.body && req.body.live !== true }) };
  try {
    const writes = [claims.insertIfMine('five_s_checks', row), claims.insertIfMine('five_s_check_frames', { id: claims.newId(), check_id: checkId, frame_no: 1, ref: saved.ref, path: saved.path || null, mime: data.mime, sha256: data.sha256, phash: phash(data.bytes, data.mime) })];
    if (open) writes.push(writeUpdate(claims, 'five_s_due', { state: 'done', check_id: checkId }, { id: open.id, state: 'open' }));
    const out = await claims.run(req || db, { keys: [`linked:${checkId}`, ...(open ? [`due:${open.id}`] : [])], writes, tables: ['five_s_checks', 'five_s_check_frames', ...(open ? ['five_s_due'] : [])] });
    if (out.result !== 'won') { await photoStore.remove(saved.ref); if (out.result === 'unavailable') throw statusError(503, 'Storage unavailable'); throw statusError(503, 'Please retry'); }
    try { const floor = FLOOR_ROLES.has(user.role); logAudit('five_s_checks', checkId, 'create', floor ? user.role : user.username, null, floor ? { ...row, submitted_by: undefined, photo_ref: saved.ref } : { ...row, photo_ref: saved.ref }); } catch (_) {}
    if (open) try { logAudit('five_s_due', open.id, 'update', user.role, open, { ...open, state: 'done', check_id: checkId }); } catch (_) {}
    return { check_id: checkId };
  } catch (e) { if (saved && saved.ref) await photoStore.remove(saved.ref).catch(() => {}); throw e; }
}

async function relinkCheck(req, checkId, logId) {
  const { db, claims } = options(null); const c = checkFor(db, checkId); if (!c || c.superseded_by) return;
  const rows = db.prepare("SELECT * FROM five_s_checks WHERE place_id = ? AND COALESCE(engine,'classic') = 'places' AND COALESCE(superseded_by,'') = '' AND check_id <> ? AND ((log_id = ?) OR (sop_id = ? AND submitted_by = ? AND COALESCE(submitted_at,'') <= COALESCE(?,'') AND NOT EXISTS (SELECT 1 FROM sop_compliance_logs s WHERE s.log_id = five_s_checks.log_id)))").all(c.place_id, checkId, logId, c.sop_id, c.submitted_by, c.submitted_at);
  const writes = [writeUpdate(claims, 'five_s_checks', { log_id: logId }, { check_id: checkId, superseded_by: null })];
  for (const old of rows) writes.push(writeUpdate(claims, 'five_s_checks', { superseded_by: checkId }, { check_id: old.check_id, superseded_by: null }));
  const out = await claims.run(req || db, { keys: [`relink:${checkId}:${logId}`], guards: [{ sql: "SELECT 1 FROM five_s_checks WHERE check_id = ? AND COALESCE(superseded_by,'') = ''", params: [checkId] }], writes, tables: ['five_s_checks'] });
  if (out.result === 'unavailable') throw statusError(503, 'Storage unavailable');
}

function register(app, ctx = {}) {
  const { db, photoStore, claims, refs } = options(ctx); const auth = ctx.requireAuth || ((req, res, next) => next()); const forbid = ctx.forbidSystemAdmin || ((req, res, next) => next());
  const wrap = handler => async (req, res) => { try { await handler(req, res); } catch (e) { fail(res, e); } };
  const getScoped = (req, write) => { const c = checkFor(database(req, ctx), req.params.id); if (!c) throw statusError(404, 'Not found'); areaScope(req, { site: c.site, line: c.line, product: c.product }, write); return c; };
  const send = (res, c) => res.json({ check: publicCheck(c) });
  app.post('/api/5s/checks/start', auth, forbid, wrap(async (req, res) => {
    const b = req.body || {}; if (!idOk(b.id)) throw statusError(400, 'Invalid check id', { field: 'id' }); if (!TYPES.has(b.type)) throw statusError(400, 'Invalid check type', { field: 'type' }); if (!['photo', 'video'].includes(b.media)) throw statusError(400, 'Invalid media', { field: 'media' });
    const d = database(req, ctx); const a = getArea(d, b); if (!a) throw statusError(404, 'Area not found'); areaScope(req, a, true); if (!live(a)) throw statusError(409, 'Area is not live');
    const oldId = String(b.id); const existing = checkFor(d, oldId); if (existing) { if (existing.submitted_by !== req.user.username || String(existing.place_id) !== String(a.place_id || a.id)) throw statusError(403, 'Check id belongs to another attempt'); return res.json({ check: publicCheck(existing), reference_url: `/api/5s/checks/${oldId}/reference`, ...(a.safety_note ? { safety_note: a.safety_note } : {}) }); }
    const products = areaProducts(d, a.id); let product = b.product || currentProduct(d, a); if (b.product && !productActive(d, a.id, b.product)) throw statusError(400, 'Invalid product', { field: 'product' }); if (!b.product && products.length && product && !productActive(d, a.id, product)) product = '';
    if (products.length && !product) throw statusError(400, 'Choose a product', { field: 'product' });
    const version = refs.activeVersion(d, a.id, product); if (!version) throw statusError(products.length ? 400 : 409, 'No active layout', products.length ? { field: 'product' } : {});
    const now = isoNow(); const due = dueRows(d, a.id, now, product).find(x => x.reason !== 'product_change' || product === x.product) || null;
    if (due && !dueMediaAllowed(due, b.media)) throw statusError(409, 'This due check requires different media', { field: 'media' });
    const type = due && due.trigger_type === 'shift_end' ? 'end_of_shift' : b.type; const checkId = String(claims.newNumId());
    const row = { check_id: oldId, engine: 'places', check_type: type, media: b.media, live: 1, status: 'started', place_id: a.place_id || a.id, place_name: a.name, site: a.site, line: a.line, product: product || '', version_id: version.id, due_id: due && due.id || null, submitted_by: req.user.username, submitted_role: req.user.role, shift_no: null, quality_json: JSON.stringify({ started_at: now, near_duplicate: false, file_unblocked: false }) };
    const unfinished = d.prepare("SELECT * FROM five_s_checks WHERE place_id = ? AND submitted_by = ? AND status = 'started' AND COALESCE(engine,'classic') = 'places'").all(row.place_id, req.user.username);
    const writes = unfinished.map(c => writeUpdate(claims, 'five_s_checks', { status: 'cancelled', submitted_at: now }, { check_id: c.check_id, status: 'started' })); writes.push(claims.insertIfMine('five_s_checks', row));
    const out = await claims.run(req, { keys: [`start:${oldId}`, ...unfinished.map(c => `finish:${c.check_id}`)], writes, tables: ['five_s_checks'] });
    if (out.result !== 'won') { const again = checkFor(d, oldId); if (again && again.submitted_by === req.user.username && String(again.place_id) === String(row.place_id)) return res.json({ check: publicCheck(again), reference_url: `/api/5s/checks/${oldId}/reference` }); throw statusError(503, 'Please retry'); }
    for (const prior of unfinished) audit(ctx, d, prior.check_id, prior, { ...prior, status: 'cancelled', submitted_at: now }, req);
    audit(ctx, d, oldId, null, row, req, 'create');
    return res.json({ check: publicCheck({ ...row, created_at: now }), reference_url: `/api/5s/checks/${oldId}/reference`, ...(a.safety_note ? { safety_note: a.safety_note } : {}) });
  }));
  app.post('/api/5s/checks/:id/frames', auth, forbid, wrap(async (req, res) => {
    const c = getScoped(req, true), d = database(req, ctx), b = req.body || {}; const no = Number(b.frame_no); if (!Number.isInteger(no) || no < 1 || no > (c.media === 'video' ? 5 : 1)) throw statusError(400, 'Invalid frame number', { field: 'frame_no' }); const data = frameDataUrl(b.photo); if (!data) throw statusError(400, 'Invalid photo', { field: 'photo' });
    if (c.status === 'cancelled') throw statusError(409, 'Check was cancelled', { code: 'cancelled' }); if (c.status !== 'started') throw statusError(409, 'Check is not open'); if (c.submitted_by !== req.user.username) throw statusError(403, 'Only the starter can add frames');
    const existing = d.prepare('SELECT * FROM five_s_check_frames WHERE check_id = ? AND frame_no = ?').get(c.check_id, no); if (existing) { if (existing.sha256 === data.sha256) return res.json({ ok: true, near_duplicate: !!json(c.quality_json).near_duplicate }); throw statusError(409, 'Frame number already used'); }
    const due = c.due_id && d.prepare("SELECT d.*, r.source AS rule_source FROM five_s_due d LEFT JOIN five_s_schedule_rules r ON r.id = d.rule_id WHERE d.id = ?").get(c.due_id); if (due && due.rule_source === 'live' && b.live !== true && b.camera_blocked !== true) throw statusError(409, 'A live camera is required', { code: 'live_only' });
    if (d.prepare('SELECT 1 FROM five_s_check_frames WHERE sha256 = ?').get(data.sha256) || d.prepare("SELECT 1 FROM five_s_ref_photos WHERE sha256 = ? AND COALESCE(removed_at,'') = ''").get(data.sha256)) throw statusError(409, 'Photo already used', { code: 'copied' });
    const hash = phash(data.bytes, data.mime); let near = false; if (hash) for (const f of d.prepare('SELECT f.phash FROM five_s_check_frames f JOIN five_s_checks c ON c.check_id = f.check_id WHERE c.place_id = ? AND c.check_id <> ? AND COALESCE(f.phash,\'\') <> \'\'').all(c.place_id, c.check_id)) if (nearMatch(hash, f.phash)) { near = true; break; }
    const saved = await photoStore.save(b.photo, `check-${c.check_id}-${no}`); if (!saved) throw statusError(503, 'Storage unavailable');
    try {
      const quality = qMerge(c, { near_duplicate: !!(json(c.quality_json).near_duplicate || near), file_unblocked: !!(json(c.quality_json).file_unblocked || (b.live !== true && b.camera_blocked !== true)) });
      const allLive = c.live === 1 && b.live === true;
      const frame = { id: claims.newId(), check_id: c.check_id, frame_no: no, ref: saved.ref, path: saved.path || null, mime: data.mime, sha256: data.sha256, phash: hash };
      const out = await claims.run(req, { keys: [`frame:${c.check_id}:${no}`], guards: [{ sql: "SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started'", params: [c.check_id] }], writes: [claims.insertIfMine('five_s_check_frames', frame), writeUpdate(claims, 'five_s_checks', { live: allLive ? 1 : 0, quality_json: JSON.stringify(quality) }, { check_id: c.check_id, status: 'started' })], tables: ['five_s_check_frames', 'five_s_checks'] });
      if (out.result !== 'won') { const again = d.prepare('SELECT * FROM five_s_check_frames WHERE check_id = ? AND frame_no = ?').get(c.check_id, no); if (again && again.sha256 === data.sha256) { await photoStore.remove(saved.ref); return res.json({ ok: true, near_duplicate: !!json(checkFor(d, c.check_id).quality_json).near_duplicate }); } throw statusError(503, 'Please retry'); }
      audit(ctx, d, c.check_id, c, { ...c, live: allLive ? 1 : 0, quality_json: JSON.stringify(quality) }, req); return res.json({ ok: true, near_duplicate: near });
    } catch (e) { await photoStore.remove(saved.ref).catch(() => {}); throw e; }
  }));
  app.post('/api/5s/checks/:id/finish', auth, forbid, wrap(async (req, res) => {
    const c = getScoped(req, true), d = database(req, ctx); if (c.status === 'cancelled') throw statusError(409, 'Check was cancelled', { code: 'cancelled' }); if (c.status !== 'started') return send(res, c); if (c.submitted_by !== req.user.username) throw statusError(403, 'Only the starter can finish this check');
    const min = c.media === 'video' ? 3 : 1; const count = d.prepare('SELECT COUNT(*) AS n FROM five_s_check_frames WHERE check_id = ?').get(c.check_id).n; if (count < min) throw statusError(409, 'Add more frames');
    const now = isoNow(), area = d.prepare('SELECT * FROM five_s_places WHERE place_id = ? OR CAST(id AS TEXT) = ?').get(c.place_id, String(c.place_id)), candidates = area && live(area) ? dueRows(d, c.place_id, now, c.product) : [], due = candidates.find(x => x.id === c.due_id) || candidates[0] || null; const allowed = due && dueMediaAllowed(due, c.media) && !(due.rule_source === 'live' && json(c.quality_json).file_unblocked);
    const set = { status: 'pending', submitted_at: now, due_id: allowed ? due.id : null, check_type: due && due.trigger_type === 'shift_end' && c.check_type !== 'final' ? 'end_of_shift' : c.check_type };
    const writes = [writeUpdate(claims, 'five_s_checks', set, { check_id: c.check_id, status: 'started' })]; const keys = [`finish:${c.check_id}`]; if (allowed) { writes.push(writeUpdate(claims, 'five_s_due', { state: 'done', check_id: c.check_id }, { id: due.id, state: 'open' })); keys.push(`due:${due.id}`); }
    const out = await claims.run(req, { keys, guards: [{ sql: "SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started'", params: [c.check_id] }], writes, tables: ['five_s_checks', ...(allowed ? ['five_s_due'] : [])] });
    if (out.result !== 'won') { const again = checkFor(d, c.check_id); if (again && again.status !== 'started') return send(res, again); throw statusError(503, 'Please retry'); }
    audit(ctx, d, c.check_id, c, { ...c, ...set }, req); if (allowed) audit(ctx, d, due.id, due, { ...due, state: 'done', check_id: c.check_id }, req); return send(res, { ...c, ...set });
  }));
  app.post('/api/5s/checks/:id/read', auth, forbid, wrap(async (req, res) => { const c = getScoped(req, true); if (c.status === 'cancelled') throw statusError(409, 'Check was cancelled', { code: 'cancelled' }); if (c.status === 'started') throw statusError(409, 'Check is not finished'); await runReading(ctx, c.check_id, req); return send(res, checkFor(database(req, ctx), c.check_id)); }));
  app.get('/api/5s/checks/:id', auth, forbid, wrap(async (req, res) => { const c = getScoped(req, false); if (c.status === 'cancelled' || c.superseded_by) throw statusError(404, 'Not found'); const d = database(req, ctx), q = json(c.quality_json); const findings = (q.findings || []).map((f, i) => { const comp = d.prepare('SELECT * FROM five_s_components WHERE version_id = ? AND comp_key = ?').get(c.version_id, f.comp_key); if (comp) return { comp_key: f.comp_key, kind: f.kind, place_no: comp.place_no, name_en: comp.name_en, name_ar: comp.name_ar, x: comp.x, y: comp.y, w: comp.w, h: comp.h }; const near = Number(f.near); const p = d.prepare('SELECT * FROM five_s_components WHERE version_id = ? AND place_no = ?').get(c.version_id, near); return p ? { comp_key: f.comp_key, kind: f.kind, place_no: p.place_no, name_en: (q.extras || [])[i] && (q.extras || [])[i].description || '', name_ar: '', x: p.x, y: p.y, w: p.w, h: p.h } : null; }).filter(Boolean); const f = d.prepare('SELECT * FROM five_s_check_frames WHERE check_id = ? ORDER BY frame_no LIMIT 1').get(c.check_id); res.json({ check: publicCheck(c), findings, photo: f ? `/api/5s/checks/${c.check_id}/photo` : null, reference_url: `/api/5s/checks/${c.check_id}/reference`, ...(c.case_id ? { case_id: c.case_id } : {}) }); }));
  async function sendPhoto(req, res, ref, mime) { const value = await photoStore.read(ref, mime); if (!value) throw statusError(404, 'Photo not found'); const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value).split(',').pop(), 'base64'); res.setHeader('Content-Type', mime); return res.end(buf); }
  app.get('/api/5s/checks/:id/photo', auth, forbid, wrap(async (req, res) => { const c = getScoped(req, false); if (c.status === 'cancelled' || c.superseded_by) throw statusError(404, 'Not found'); const n = req.query && req.query.frame ? Number(req.query.frame) : 1; const f = database(req, ctx).prepare('SELECT * FROM five_s_check_frames WHERE check_id = ? AND frame_no = ?').get(c.check_id, n); if (!f) throw statusError(404, 'Photo not found'); return sendPhoto(req, res, f.ref, f.mime); }));
  app.get('/api/5s/checks/:id/reference', auth, forbid, wrap(async (req, res) => { const c = getScoped(req, false); if (c.status === 'cancelled' || c.superseded_by) throw statusError(404, 'Not found'); const d = database(req, ctx); const v = d.prepare('SELECT * FROM five_s_ref_versions WHERE id = ?').get(c.version_id); const p = v && d.prepare('SELECT * FROM five_s_ref_photos WHERE version_id = ? AND id = ?').get(c.version_id, v.main_photo_id); if (!p) throw statusError(404, 'Reference not found'); return sendPhoto(req, res, p.ref, p.mime); }));
  const comments = require('../../comments/server/comments');
  if (comments && comments.registerReader) comments.registerReader('five_s_check', (req, id) => { try { const c = checkFor(database(req, ctx), id); if (!c || c.status === 'cancelled' || c.superseded_by || !ROLES.has(userRole(req)) || !inAssignment(req.user, { site: c.site, line: c.line, product: c.product }, { managers: true })) return null; return { type: 'five_s_check', id: c.check_id, cycle: 0, site: c.site, line: c.line }; } catch (_) { return null; } });
}

module.exports = { register, placeCheck, relinkCheck };

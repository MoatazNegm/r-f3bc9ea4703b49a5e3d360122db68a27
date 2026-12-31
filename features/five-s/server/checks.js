// Taking a 5S check: the API of the places engine, and the linked SOP confirm.
const crypto = require('crypto');
const claims = require('./claims');
const reading = require('./reading');
const refs = require('./refs');
const photoStore = require('../../../server/photoStore');
const comments = require('../../comments/server/comments');
const scope = require('../../../server/scope');

const TAKERS = ['Machine Operator', 'Maintenance Technician', 'Supervisor', 'Continuous Improvement Lead', 'Plant Manager'];
const TYPES = ['planned', 'end_of_shift', 'any_time', 'product_change'];
const MEDIA = ['photo', 'video'];
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_BYTES = 8 * 1024 * 1024;
const TRIES = 5;
// Longest value read from a caller, in characters. Everything is refused or cut before any work is done on it.
const MAX = { number: 20, code: 64, product: 200, checkId: 100, sopId: 100, logId: 100, window: 64, title: 500, description: 500, minutes: 366 * 24 * 60 };

let C = null;
const D = () => (C ? C.db : require('../../../server/db'));

class Fail extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra || {}; }
}
const busy = () => new Fail(503, 'Nothing was saved. Please try again.');
const badInput = (field, message) => new Fail(400, message, { field, code: 'invalid' });
const cancelled = () => new Fail(409, 'This check was cancelled. Start again with new photos.', { code: 'cancelled' });
const copied = () => new Fail(409, 'This photo was used before. Take a new photo.', { code: 'copied', field: 'photo' });

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const json = v => { try { const j = JSON.parse(v); return j && typeof j === 'object' ? j : {}; } catch (e) { return {}; } };
const nowIso = () => new Date().toISOString();
// A number or a short text as text; null for anything else (a list, an object, a long text).
const short = (v, max) => (typeof v === 'number' || (typeof v === 'string' && v.length <= max) ? String(v) : null);
const isLive = a => !!a && ['trial', 'auto'].includes(a.mode) && Number(a.active) !== 0;
const superseded = c => !!c.superseded_by;

// Other tables of the engine name an area by its number; older ones by its text id.
const areaKeys = a => [String(a.id), a.id, a.place_id];
const IN_AREA = 'place_id IN (?, ?, ?)';

function audit(table, id, action, user, before, after) {
  const who = scope.FLOOR.includes(user.role) ? user.role : user.username;
  const log = C ? C.logAudit : require('../../../server/platform/audit').logAudit;
  try { log(table, id, action, who, before, after); } catch (e) { console.error('Audit log failed:', e.message); }
}

const AUDITED = ['check_id', 'sop_id', 'sop_title', 'log_id', 'place_id', 'place_name', 'submitted_role', 'site', 'line', 'submitted_at',
  'status', 'engine', 'check_type', 'media', 'live', 'due_id', 'version_id', 'product', 'shift_no', 'superseded_by'];
function snapshot(row, user) {
  const out = {};
  for (const k of AUDITED) if (row[k] !== undefined) out[k] = row[k];
  if (row.quality_json) {
    const q = json(row.quality_json); // only the marks set here; the readings belong to the reading package
    out.near_duplicate = !!q.near_duplicate;
    out.file_unblocked = !!q.file_unblocked;
  }
  if (!scope.FLOOR.includes(user.role) && !scope.FLOOR.includes(row.submitted_role)) out.submitted_by = row.submitted_by;
  return out;
}
const auditCheck = (user, before, changes) => audit('five_s_checks', before.check_id, 'UPDATE', user, snapshot(before, user), snapshot({ ...before, ...changes }, user));

async function commit(target, batch) {
  let r;
  try { r = await claims.run(target, batch); } catch (e) { console.error('5S check claim failed:', e.message); throw busy(); }
  if (r.result === 'unavailable') throw busy();
  return r.result === 'won';
}

// ---- rights ----
function mayView(user, row) {
  if (!user || !TAKERS.includes(user.role)) return false;
  const u = D().prepare('SELECT * FROM users WHERE username = ?').get(user.username);
  if (!u || (u.active !== null && u.active !== '' && u.active !== undefined && Number(u.active) === 0)) return false;
  return scope.inAssignment({ ...u, role: user.role }, { site: row.site, line: row.line }, { managers: true });
}
const forbidden = () => new Fail(403, 'You may not take a check for this area.');
const notFound = () => new Fail(404, 'Not found.');

function findCheck(id) {
  const key = short(id, MAX.checkId);
  return key === null ? undefined : D().prepare("SELECT * FROM five_s_checks WHERE check_id = ? AND engine = 'places'").get(key);
}
const areaOf = row => D().prepare('SELECT * FROM five_s_places WHERE place_id = ?').get(row.place_id);

function writable(req, ownOnly) {
  const row = findCheck(req.params.id);
  if (!row) throw notFound();
  if (!mayView(req.user, row) || (ownOnly && row.submitted_by !== req.user.username)) throw forbidden();
  return row;
}
function readable(req) {
  const row = findCheck(req.params.id);
  if (!row || !mayView(req.user, row)) throw notFound();
  return row;
}

// ---- area, product, due ----
const digits = s => String(s).replace(/[\u0660-\u0669]/g, c => c.charCodeAt(0) - 0x660).replace(/[\u06f0-\u06f9]/g, c => c.charCodeAt(0) - 0x6f0);
const codeKey = s => digits(s).trim().toLowerCase();

function findArea(body) {
  if (body.area_id !== undefined && body.area_id !== null && body.area_id !== '') {
    const text = short(body.area_id, MAX.number);
    if (text === null) throw badInput('area_id', 'Unknown area.');
    return areaById(Number(digits(text)));
  }
  if (typeof body.code === 'string' && body.code.length > MAX.code) throw badInput('code', `A label code has at most ${MAX.code} characters.`);
  const want = typeof body.code === 'string' ? codeKey(body.code) : '';
  if (!want) throw badInput('area_id', 'Name the area or its label code.');
  const hits = D().prepare("SELECT id, code, mode, active FROM five_s_places WHERE COALESCE(code, '') != '' AND length(code) <= ? ORDER BY id").all(MAX.code)
    .filter(a => codeKey(a.code) === want);
  const hit = hits.find(isLive) || hits[0];
  return hit && areaById(hit.id);
}
function areaById(n) {
  return Number.isInteger(n) ? D().prepare('SELECT * FROM five_s_places WHERE id = ?').get(n) : undefined;
}

const areaProducts = area => D().prepare(`SELECT product FROM five_s_area_products WHERE ${IN_AREA} AND COALESCE(active, 1) = 1`)
  .all(...areaKeys(area)).map(r => r.product).filter(Boolean);

function currentProduct(area) {
  // The changeovers grow for ever, so only the few spellings of the lines are compared here, not every run.
  const lines = D().prepare("SELECT DISTINCT line FROM changeover_runs WHERE COALESCE(ended_at, '') != ''").all().map(r => r.line).filter(l => scope.lineHit(l, area.line));
  let newest = null;
  const last = D().prepare("SELECT id, ended_at, to_product FROM changeover_runs WHERE line = ? AND COALESCE(ended_at, '') != '' AND (? = '' OR COALESCE(site, '') IN ('', ?)) ORDER BY ended_at DESC, id DESC LIMIT 1");
  for (const line of lines) {
    const r = last.get(line, area.site || '', area.site || '');
    if (r && (!newest || r.ended_at > newest.ended_at || (r.ended_at === newest.ended_at && r.id > newest.id))) newest = r;
  }
  return (newest && newest.to_product) || '';
}

function ruleOf(row) {
  return (row && row.rule_id && D().prepare('SELECT * FROM five_s_schedule_rules WHERE id = ?').get(row.rule_id)) || {};
}
const isProductChange = d => d.row.reason === 'product_change' || d.rule.trigger === 'product_change';
const isShiftEnd = d => !isProductChange(d) && d.rule.trigger === 'shift_end';
const mediaOk = (d, media) => !d.rule.media || d.rule.media === 'either' || d.rule.media === media;

// Open due checks of the area whose window holds `now` and whose product is met, earliest due first.
function openDue(area, product, now, current = currentProduct(area)) {
  return D().prepare(`SELECT * FROM five_s_due WHERE ${IN_AREA} AND state = 'open'`).all(...areaKeys(area))
    .filter(r => Date.parse(r.opens_at) <= now && now <= Date.parse(r.grace_until))
    .map(row => ({ row, rule: ruleOf(row) }))
    .filter(d => !d.row.product || d.row.product === product || (!isProductChange(d) && !!current && product === current))
    .sort((a, b) => Date.parse(a.row.due_at) - Date.parse(b.row.due_at) || String(a.row.id).localeCompare(String(b.row.id)));
}

// The area may be switched off between the read and the batch, so the batch looks again.
const endDue = (due, checkId, area) => ({
  key: `due:${due.row.id}`,
  guard: {
    sql: "SELECT 1 FROM five_s_due WHERE id = ? AND state = 'open' AND EXISTS (SELECT 1 FROM five_s_places WHERE id = ? AND COALESCE(mode, 'classic') IN ('trial', 'auto') AND COALESCE(active, 1) != 0)",
    params: [due.row.id, area.id],
  },
  write: { sql: "UPDATE five_s_due SET state = 'done', check_id = ? WHERE id = ? AND state = 'open' AND {{mine}}", params: [checkId, due.row.id] },
});
const auditDue = (user, due, checkId) => audit('five_s_due', due.row.id, 'UPDATE', user,
  { state: due.row.state, check_id: due.row.check_id }, { state: 'done', check_id: checkId });

function shiftNo(site, ms) {
  try {
    const wall = ms + require('../../site-time/server/msTime').siteWallShiftMin(site, ms) * 60000;
    return require('../../andon/server/msAndon').shiftNoAt(wall);
  } catch (e) { return 0; }
}

function newRow(area, user, fields) {
  return {
    id: claims.newNumId(), engine: 'places', place_id: area.place_id, place_name: area.name, site: area.site, line: area.line,
    submitted_by: user.username, submitted_role: user.role, shift_no: shiftNo(area.site, Date.now()), ...fields,
  };
}

// ---- answers ----
function view(row) {
  const q = json(row.quality_json), area = areaOf(row);
  const out = {
    id: row.check_id, area_id: area ? area.id : null, type: row.check_type, product: row.product || '', media: row.media,
    live: Number(row.live) === 1, status: row.status, created_at: q.started_at || row.submitted_at,
  };
  if (row.result) out.result = row.result;
  if (q.quality !== undefined && q.quality !== null) out.quality = q.quality;
  if (q.near_duplicate) out.quality = { ...(typeof out.quality === 'object' ? out.quality : {}), near_duplicate: true };
  return out;
}
const referenceUrl = id => `/api/5s/checks/${id}/reference`;
const photoUrl = id => `/api/5s/checks/${id}/photo`;

function findingsOf(row) {
  const q = json(row.quality_json);
  if (!Array.isArray(q.findings)) return [];
  const byKey = new Map(), byNumber = new Map(); // the first component of a key or number counts
  for (const p of D().prepare('SELECT * FROM five_s_components WHERE version_id = ?').all(row.version_id)) {
    if (!byKey.has(p.comp_key)) byKey.set(p.comp_key, p);
    if (p.place_no !== null && !byNumber.has(Number(p.place_no))) byNumber.set(Number(p.place_no), p);
  }
  const extras = Array.isArray(q.extras) ? q.extras : [];
  let extra = 0;
  return q.findings.filter(f => f && typeof f === 'object').map(f => {
    const isExtra = f.kind === 'extra';
    const near = short(f.near, MAX.number);
    const c = (isExtra ? near && byNumber.get(Number(near)) : byKey.get(f.comp_key)) || {};
    const e = isExtra ? extras[extra++] || {} : null;
    const n = v => (v === undefined ? null : v);
    const text = isExtra && typeof e.description === 'string' ? e.description.slice(0, MAX.description) : '';
    return {
      comp_key: f.comp_key, kind: f.kind, place_no: n(c.place_no), name_en: isExtra ? text : c.name_en || '', name_ar: isExtra ? '' : c.name_ar || '',
      x: n(c.x), y: n(c.y), w: n(c.w), h: n(c.h),
    };
  });
}

// ---- photos ----
const MAGIC = {
  'image/jpeg': b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': b => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': b => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};
const MAX_URL = 'data:image/jpeg;base64,'.length + Math.ceil(MAX_BYTES / 3) * 4;
function parsePhoto(url) {
  const bad = () => badInput('photo', 'The photo must be a JPEG, PNG or WebP image of at most 8 MB.');
  if (typeof url !== 'string' || url.length > MAX_URL) throw bad();
  const m = /^data:(image\/(?:jpeg|png|webp));base64,/.exec(url);
  if (!m) throw bad();
  const body = url.slice(m[0].length), pad = body.indexOf('=');
  if (!body || /[^A-Za-z0-9+/=]/.test(body) || (pad >= 0 && !/^={1,2}$/.test(body.slice(pad, pad + 3)))) throw bad();
  const bytes = Buffer.from(body, 'base64');
  if (bytes.length > MAX_BYTES || !MAGIC[m[1]](bytes)) throw bad();
  return { url, mime: m[1], bytes, sha: sha256(bytes) };
}

// Luminance of each 8x8 block of a Huffman JPEG (its DC values), or null when the file cannot be read.
// The file comes from the client and is read on the request thread, so every header loop has a limit,
// and reading the scan lets other requests run every SLICE_MS.
const MAX_SEGMENTS = 1000; // segments up to the first scan
const MAX_TABLES = 64; // quantization and Huffman tables together
const SLICE_MS = 15;
const letOthersRun = () => new Promise(resolve => setImmediate(resolve));
async function jpegBlocks(buf) {
  const quant = [], tables = [[], []];
  let frame = null, restart = 0, pos = 2, segments = 0, defined = 0;
  const u16 = p => buf.readUInt16BE(p);
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos++; continue; }
    const len = u16(pos + 2), end = pos + 2 + len;
    let p = pos + 4;
    if (len < 2 || end > buf.length || ++segments > MAX_SEGMENTS) return null;
    if (marker === 0xdb) {
      while (p < end) {
        const wide = buf[p] >> 4, id = buf[p] & 15, size = wide ? 129 : 65;
        if (wide > 1 || p + size > end || ++defined > MAX_TABLES) return null;
        quant[id] = wide ? u16(p + 1) : buf[p + 1];
        p += size;
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        if (p + 17 > end || ++defined > MAX_TABLES) return null;
        const cls = buf[p] >> 4, id = buf[p] & 15, counts = buf.subarray(p + 1, p + 17), codes = new Map();
        const total = counts.reduce((sum, c) => sum + c, 0);
        p += 17;
        if (total > 256 || p + total > end) return null;
        let code = 0;
        for (let l = 1; l <= 16; l++) {
          for (let i = 0; i < counts[l - 1]; i++) codes.set((l << 16) | code++, buf[p++]);
          code <<= 1;
        }
        tables[cls & 1][id] = codes;
      }
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const count = buf[p + 5], comps = [];
      if (frame || !(count >= 1 && count <= 4) || len < 8 + count * 3) return null; // one frame, at most 4 components
      const height = u16(p + 1), width = u16(p + 3);
      for (let i = 0; i < count; i++) comps.push({ id: buf[p + 6 + i * 3], h: buf[p + 7 + i * 3] >> 4, v: buf[p + 7 + i * 3] & 15, q: buf[p + 8 + i * 3], pred: 0 });
      if (buf[p] !== 8 || !width || !height || width * height > 1e8 || comps.some(c => !c.h || !c.v || c.h > 4 || c.v > 4)) return null;
      frame = { width, height, comps, progressive: marker === 0xc2 };
    } else if (marker === 0xdd) {
      restart = u16(p);
    } else if (marker === 0xda) {
      if (!frame) return null;
      const scan = [], count = buf[p];
      if (!(count >= 1 && count <= frame.comps.length) || len < 6 + count * 2) return null;
      for (let i = 0; i < count; i++) {
        const c = frame.comps.find(x => x.id === buf[p + 1 + i * 2]);
        if (!c || scan.includes(c)) return null; // a component listed twice would be decoded twice
        c.dc = tables[0][buf[p + 2 + i * 2] >> 4];
        c.ac = tables[1][buf[p + 2 + i * 2] & 15];
        scan.push(c);
      }
      const low = buf[p + 1 + scan.length * 2 + 2] & 15;
      return scan.includes(frame.comps[0]) ? readScan(buf, end, frame, scan, restart, low, quant) : null;
    }
    pos = end;
  }
  return null;
}

async function readScan(buf, start, frame, scan, restart, low, quant) {
  const Y = frame.comps[0];
  const hMax = Math.max(...frame.comps.map(c => c.h)), vMax = Math.max(...frame.comps.map(c => c.v));
  const cols = Math.ceil(Math.ceil(frame.width * Y.h / hMax) / 8), rows = Math.ceil(Math.ceil(frame.height * Y.v / vMax) / 8);
  const single = scan.length === 1;
  const mcuX = single ? cols : Math.ceil(frame.width / (8 * hMax)), mcuY = single ? rows : Math.ceil(frame.height / (8 * vMax));
  const grid = new Float64Array(cols * rows), q = quant[Y.q];
  if (!q || mcuX * mcuY > (buf.length - start) * 8) return null; // fewer than one bit for each unit

  let pos = start, bits = 0, left = 0;
  const bit = () => {
    if (!left) {
      if (pos >= buf.length) throw new Error('short');
      bits = buf[pos++];
      if (bits === 0xff) { if (buf[pos] !== 0) throw new Error('marker'); pos++; }
      left = 8;
    }
    return (bits >> --left) & 1;
  };
  const take = n => { let v = 0; while (n--) v = v * 2 + bit(); return v; };
  const symbol = table => {
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      code = (code << 1) | bit();
      const s = table.get((l << 16) | code);
      if (s !== undefined) return s;
    }
    throw new Error('code');
  };
  const block = c => {
    const n = symbol(c.dc);
    let diff = take(n);
    if (n && diff < (1 << (n - 1))) diff -= (1 << n) - 1;
    c.pred += diff;
    if (frame.progressive) return c.pred << low;
    for (let k = 1; k < 64; k++) {
      const rs = symbol(c.ac), size = rs & 15;
      if (!size) { if (rs !== 0xf0) break; k += 15; continue; }
      k += rs >> 4;
      take(size);
    }
    return c.pred;
  };

  let began = Date.now();
  for (let m = 0; m < mcuX * mcuY; m++) {
    if (m % 32 === 0 && Date.now() - began > SLICE_MS) { await letOthersRun(); began = Date.now(); }
    if (restart && m && m % restart === 0) {
      left = 0;
      while (pos + 1 < buf.length && !(buf[pos] === 0xff && buf[pos + 1] >= 0xd0 && buf[pos + 1] <= 0xd7)) pos++;
      pos += 2;
      for (const c of scan) c.pred = 0;
    }
    for (const c of scan) {
      const h = single ? 1 : c.h, v = single ? 1 : c.v;
      for (let j = 0; j < v; j++) {
        for (let i = 0; i < h; i++) {
          const dc = block(c);
          if (c !== Y) continue;
          const x = (m % mcuX) * h + i, y = Math.floor(m / mcuX) * v + j;
          if (x < cols && y < rows) grid[y * cols + x] = Math.max(0, Math.min(255, 128 + dc * q / 8));
        }
      }
    }
  }
  return { grid, cols, rows };
}

const SIDE = 16;
async function phashOf(photo) {
  if (photo.mime !== 'image/jpeg') return null;
  let img = null;
  try { img = await jpegBlocks(photo.bytes); } catch (e) { img = null; }
  if (!img) return null;
  const out = Buffer.alloc(SIDE * SIDE);
  const span = (i, n) => [Math.floor(i * n / SIDE), Math.max(Math.floor(i * n / SIDE) + 1, Math.ceil((i + 1) * n / SIDE))];
  for (let y = 0; y < SIDE; y++) {
    const [y0, y1] = span(y, img.rows);
    for (let x = 0; x < SIDE; x++) {
      const [x0, x1] = span(x, img.cols);
      let sum = 0;
      for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) sum += img.grid[j * img.cols + i];
      out[y * SIDE + x] = Math.round(sum / ((y1 - y0) * (x1 - x0)));
    }
  }
  return out.toString('hex');
}
function almostSame(A, hex) {
  const B = Buffer.from(hex, 'hex');
  if (B.length !== A.length) return false;
  let sum = 0;
  for (let i = 0; i < A.length; i++) {
    const d = Math.abs(A[i] - B[i]);
    sum += d;
    if (d > 24 || sum > 4 * A.length) return false;
  }
  return true;
}
function nearDuplicate(phash, placeId, checkId) {
  if (!phash) return false;
  const mine = Buffer.from(phash, 'hex');
  return D().prepare('SELECT phash FROM five_s_check_frames WHERE check_id IN (SELECT check_id FROM five_s_checks WHERE place_id = ?) AND check_id != ? AND length(phash) = ?')
    .all(placeId, checkId, phash.length).some(r => almostSame(mine, r.phash));
}

const isReference = sha => !!D().prepare('SELECT 1 FROM five_s_ref_photos WHERE sha256 = ?').get(sha);
const framesWith = sha => D().prepare('SELECT check_id FROM five_s_check_frames WHERE sha256 = ?').all(sha);

async function storePhoto(photo, checkId, frameNo) {
  try {
    return await photoStore.save(photo.url, `five-s-check-${checkId}-${frameNo}-${crypto.randomBytes(4).toString('hex')}`);
  } catch (e) { console.error('5S photo not stored:', e.message); throw busy(); }
}
const dropPhoto = async saved => { try { await photoStore.remove(saved.ref); } catch (e) { console.error('5S photo not removed:', e.message); } };

// Stores the file, then runs the batch built for it; the file goes away again unless the batch was won.
async function withPhoto(target, photo, checkId, frameNo, batchFor) {
  const saved = await storePhoto(photo, checkId, frameNo);
  let won = false;
  try {
    const frame = { id: claims.newId(), check_id: checkId, frame_no: frameNo, ref: saved.ref, mime: photo.mime, path: saved.path || null, sha256: photo.sha };
    won = await commit(target, batchFor(frame));
    return won ? frame : null;
  } finally {
    if (!won) await dropPhoto(saved);
  }
}
const auditFrame = (user, f) => audit('five_s_check_frames', f.id, 'CREATE', user, null,
  { check_id: f.check_id, frame_no: f.frame_no, mime: f.mime, photo: `${photoUrl(f.check_id)}?frame=${f.frame_no}` });

// ---- routes ----
async function start(req, res) {
  const body = req.body || {}, user = req.user;
  if (!TAKERS.includes(user.role)) throw forbidden();
  if (typeof body.id !== 'string' || !ID_RE.test(body.id)) throw badInput('id', 'The check id must be 8 to 64 letters, digits, _ or -.');
  if (!TYPES.includes(body.type)) throw badInput('type', 'Unknown type of check.');
  if (!MEDIA.includes(body.media)) throw badInput('media', 'Choose photo or video.');
  if (body.product !== undefined && body.product !== null && (typeof body.product !== 'string' || body.product.length > MAX.product)) throw badInput('product', 'Unknown product.');
  const id = body.id;

  for (let attempt = 0; attempt < TRIES; attempt++) {
    const area = findArea(body);
    if (!area) throw new Fail(404, 'Area not found.');
    if (!mayView(user, area)) throw forbidden();
    const answer = row => {
      const out = { check: view(row), reference_url: referenceUrl(id) };
      if (area.safety_note) out.safety_note = area.safety_note;
      res.status(200).json(out);
    };
    const existing = D().prepare('SELECT * FROM five_s_checks WHERE check_id = ?').get(id);
    if (existing) {
      if (existing.engine !== 'places' || existing.submitted_by !== user.username || existing.place_id !== area.place_id) throw new Fail(403, 'This check id belongs to another check.');
      return answer(existing);
    }
    if (!isLive(area)) throw new Fail(409, 'This area does not take checks now.');
    const products = areaProducts(area);
    let product = body.product || '';
    if (product && !products.includes(product)) throw badInput('product', 'This product is not set up for the area.');
    const current = currentProduct(area);
    if (!product && products.includes(current)) product = current;
    const version = refs.activeVersion(D(), area.id, product);
    if (!version) {
      if (products.length && !product) throw badInput('product', 'Choose the product.');
      throw new Fail(409, 'This area has no approved layout yet.');
    }
    const due = openDue(area, product, Date.now(), current)[0];
    if (due && !mediaOk(due, body.media)) throw new Fail(409, `This due check asks for a ${due.rule.media}.`, { field: 'media' });

    const old = D().prepare("SELECT * FROM five_s_checks WHERE engine = 'places' AND status = 'started' AND submitted_by = ? AND place_id = ?").all(user.username, area.place_id);
    const row = newRow(area, user, {
      check_id: id, status: 'started', check_type: due && isShiftEnd(due) ? 'end_of_shift' : body.type, media: body.media, live: null,
      version_id: version.id, product, due_id: due ? due.row.id : null, quality_json: JSON.stringify({ started_at: nowIso() }),
    });
    const won = await commit(req, {
      keys: [`start:${id}`, ...old.map(o => `finish:${o.check_id}`)],
      guards: [
        { sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_checks WHERE check_id = ?)', params: [id] },
        ...old.map(o => ({ sql: "SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started'", params: [o.check_id] })),
        {
          sql: `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_checks WHERE engine = 'places' AND status = 'started' AND submitted_by = ? AND place_id = ?${old.length ? ` AND check_id NOT IN (${old.map(() => '?').join(', ')})` : ''})`,
          params: [user.username, area.place_id, ...old.map(o => o.check_id)],
        },
      ],
      writes: [
        ...old.map(o => ({ sql: "UPDATE five_s_checks SET status = 'cancelled' WHERE check_id = ? AND status = 'started' AND {{mine}}", params: [o.check_id] })),
        claims.insertIfMine('five_s_checks', row),
      ],
      tables: ['five_s_checks'],
    });
    if (!won) continue;
    for (const o of old) auditCheck(user, o, { status: 'cancelled' });
    audit('five_s_checks', id, 'CREATE', user, null, snapshot(row, user));
    return answer(findCheck(id));
  }
  throw busy();
}

async function frames(req, res) {
  const body = req.body || {}, user = req.user;
  let photo = null, phash; // both are costly, so they are made once and kept for a retry
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const check = writable(req, true);
    if (check.status === 'cancelled') throw cancelled();
    const no = Number(short(body.frame_no, MAX.number) || NaN), max = check.media === 'video' ? 5 : 1;
    if (!Number.isInteger(no) || no < 1 || no > max) throw badInput('frame_no', `The frame number must be from 1 to ${max}.`);
    if (!photo) photo = parsePhoto(body.photo);
    const q = json(check.quality_json);
    const same = D().prepare('SELECT sha256 FROM five_s_check_frames WHERE check_id = ? AND frame_no = ?').get(check.check_id, no);
    if (same) {
      if (same.sha256 !== photo.sha) throw new Fail(409, 'Another photo is already stored under this number.');
      return res.status(200).json({ ok: true, near_duplicate: !!q.near_duplicate });
    }
    if (check.status !== 'started') throw new Fail(409, 'This check is already finished.');
    const live = body.live === true, blocked = body.camera_blocked === true;
    const dueRow = check.due_id && D().prepare('SELECT * FROM five_s_due WHERE id = ?').get(check.due_id);
    if (!live && !blocked && ruleOf(dueRow).source === 'live') throw new Fail(409, 'This check must be taken with the live camera.', { code: 'live_only' });
    if (framesWith(photo.sha).length || isReference(photo.sha)) throw copied();

    if (phash === undefined) phash = await phashOf(photo);
    const near = nearDuplicate(phash, check.place_id, check.check_id);
    const nq = { ...q };
    if (near) nq.near_duplicate = true;
    if (!live && !blocked) nq.file_unblocked = true;
    const nowLive = live && (check.live === null || Number(check.live) === 1) ? 1 : 0;
    const quality = JSON.stringify(nq);
    const changed = check.live === null || Number(check.live) !== nowLive || quality !== JSON.stringify(q);
    const frame = await withPhoto(req, photo, check.check_id, no, f => ({
      keys: [`frame:${check.check_id}:${no}`],
      guards: [
        { sql: "SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started' AND COALESCE(quality_json, '') = ? AND COALESCE(live, -1) = ?", params: [check.check_id, check.quality_json || '', check.live === null ? -1 : check.live] },
        { sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_check_frames WHERE (check_id = ? AND frame_no = ?) OR sha256 = ?)', params: [check.check_id, no, photo.sha] },
      ],
      writes: [
        claims.insertIfMine('five_s_check_frames', { ...f, phash }),
        ...(changed ? [{ sql: "UPDATE five_s_checks SET live = ?, quality_json = ? WHERE check_id = ? AND status = 'started' AND {{mine}}", params: [nowLive, quality, check.check_id] }] : []),
      ],
      tables: ['five_s_check_frames', 'five_s_checks'],
    }));
    if (!frame) continue;
    auditFrame(user, frame);
    if (changed) auditCheck(user, check, { live: nowLive, quality_json: quality });
    return res.status(200).json({ ok: true, near_duplicate: near });
  }
  throw busy();
}

async function finish(req, res) {
  const user = req.user;
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const check = writable(req, true);
    if (check.status === 'cancelled') throw cancelled();
    if (check.status !== 'started') return res.status(200).json({ check: view(check) });
    const count = D().prepare('SELECT COUNT(*) AS n FROM five_s_check_frames WHERE check_id = ?').get(check.check_id).n;
    const need = check.media === 'video' ? 3 : 1;
    if (count < need) throw new Fail(409, `Send at least ${need} photo(s) before finishing.`);
    const area = areaOf(check);
    let due = null;
    if (isLive(area)) {
      const unblocked = !!json(check.quality_json).file_unblocked;
      const list = openDue(area, check.product || '', Date.now()).filter(d => mediaOk(d, check.media) && !(unblocked && d.rule.source === 'live'));
      due = list.find(d => d.row.id === check.due_id) || list[0] || null;
    }
    const changes = {
      status: 'pending', submitted_at: nowIso(), due_id: due ? due.row.id : null,
      check_type: due && isShiftEnd(due) && check.check_type !== 'final' ? 'end_of_shift' : check.check_type,
    };
    const end = due && endDue(due, check.check_id, area);
    const won = await commit(req, {
      keys: [`finish:${check.check_id}`, ...(end ? [end.key] : [])],
      // quality_json as read: a frame that arrives meanwhile may mark the check file_unblocked.
      guards: [{ sql: "SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started' AND COALESCE(quality_json, '') = ?", params: [check.check_id, check.quality_json || ''] }, ...(end ? [end.guard] : [])],
      writes: [
        { sql: "UPDATE five_s_checks SET status = ?, submitted_at = ?, due_id = ?, check_type = ? WHERE check_id = ? AND status = 'started' AND {{mine}}", params: [changes.status, changes.submitted_at, changes.due_id, changes.check_type, check.check_id] },
        ...(end ? [end.write] : []),
      ],
      tables: ['five_s_checks', 'five_s_due'],
    });
    if (!won) continue;
    auditCheck(user, check, changes);
    if (due) auditDue(user, due, check.check_id);
    return res.status(200).json({ check: view(findCheck(check.check_id)) });
  }
  throw busy();
}

async function read(req, res) {
  const check = writable(req, false);
  if (check.status === 'cancelled') throw cancelled();
  if (check.status === 'started') throw new Fail(409, 'Finish the check first.');
  await reading.runReading(C, check.check_id, req);
  res.status(200).json({ check: view(findCheck(check.check_id)) });
}

function detail(req, res) {
  const row = readable(req);
  const framed = D().prepare('SELECT 1 FROM five_s_check_frames WHERE check_id = ?').get(row.check_id);
  const out = { check: view(row), findings: findingsOf(row), photo: framed ? photoUrl(row.check_id) : null, reference_url: referenceUrl(row.check_id) };
  if (row.case_id) out.case_id = row.case_id;
  res.status(200).json(out);
}

async function send(res, stored) {
  if (!stored || !stored.ref) throw notFound();
  let data = await photoStore.read(stored.ref, stored.mime);
  if (typeof data === 'string') data = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
  if (!data) throw notFound();
  res.setHeader('Content-Type', stored.mime || 'image/jpeg');
  res.end(data);
}

async function photoBytes(req, res) {
  const row = readable(req);
  const asked = req.query && req.query.frame;
  const list = D().prepare('SELECT * FROM five_s_check_frames WHERE check_id = ? ORDER BY frame_no').all(row.check_id);
  const no = short(asked, MAX.number);
  await send(res, asked === undefined ? list[0] : list.find(f => String(f.frame_no) === no));
}

async function referenceBytes(req, res) {
  const row = readable(req), db = D(), area = areaOf(row);
  let version = db.prepare('SELECT id, main_photo_id FROM five_s_ref_versions WHERE id = ?').get(row.version_id);
  let active = null;
  if (!version && area) { active = refs.activeVersion(db, area.id, row.product || ''); if (active && active.id === row.version_id) version = active; }
  if (!version) throw notFound();
  let photo = db.prepare('SELECT ref, mime FROM five_s_ref_photos WHERE id = ?').get(version.main_photo_id);
  if (!photo && active) photo = (active.photos || []).find(p => p.id === version.main_photo_id);
  await send(res, photo);
}

const handle = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof Fail) return res.status(e.status).json({ error: e.message, ...e.extra });
    console.error('5S check failed:', e.message);
    res.status(503).json({ error: busy().message });
  }
};

function register(app, ctx) {
  C = ctx;
  const guard = [ctx.requireAuth, ctx.forbidSystemAdmin];
  app.post('/api/5s/checks/start', ...guard, handle(start));
  app.post('/api/5s/checks/:id/frames', ...guard, handle(frames));
  app.post('/api/5s/checks/:id/finish', ...guard, handle(finish));
  app.post('/api/5s/checks/:id/read', ...guard, handle(read));
  app.get('/api/5s/checks/:id', ...guard, handle(detail));
  app.get('/api/5s/checks/:id/photo', ...guard, handle(photoBytes));
  app.get('/api/5s/checks/:id/reference', ...guard, handle(referenceBytes));
  comments.registerReader('five_s_check', (req, id) => {
    const key = short(id, MAX.checkId);
    const row = key === null ? null : D().prepare('SELECT * FROM five_s_checks WHERE check_id = ?').get(key);
    if (!row || row.status === 'cancelled' || !mayView(req.user, row)) return null;
    return { type: 'five_s_check', id: row.check_id, cycle: 0, site: row.site, line: row.line };
  });
}

// ---- linked SOP confirm ----
function limited(v, max, field) {
  const text = short(v, max);
  if (text === null) throw badInput(field, `The ${field} must be a text of at most ${max} characters.`);
  return text;
}
const sopWindow = (sop, start, now) => {
  const asked = Number(short(sop.frequency_value, MAX.number));
  const min = asked > 0 ? Math.min(asked, MAX.minutes) : 30;
  return { start, min, from: start ? Date.parse(start) : now - min * 60000 };
};
// Is `row` a check of the SOP window described by `w`?
function inWindow(row, w) {
  const stored = json(row.quality_json).window_start;
  if (stored && w.start) return stored === w.start;
  return Date.parse(row.submitted_at) >= w.from;
}

async function placeCheck(req, { area, sop, logId, user, photo: dataUrl }) {
  if (!isLive(area)) throw new Fail(409, 'This area does not take checks now.');
  const sopId = limited(sop.sop_id, MAX.sopId, 'sop_id');
  const log = logId === undefined || logId === null ? null : limited(logId, MAX.logId, 'log_id');
  const windowStart = sop.window_start ? limited(sop.window_start, MAX.window, 'window_start') : null;
  const title = typeof sop.title === 'string' ? sop.title.slice(0, MAX.title) || null : null;
  const photo = parsePhoto(dataUrl);
  let phash;
  const live = !!(req.body && req.body.live === true);
  const blocked = !!(req.body && req.body.camera_blocked === true);

  for (let attempt = 0; attempt < TRIES; attempt++) {
    // A lost claim: the area may be what changed.
    if (attempt && !isLive(D().prepare('SELECT * FROM five_s_places WHERE id = ?').get(area.id))) throw new Fail(409, 'This area does not take checks now.');
    const now = Date.now(), window = sopWindow(sop, windowStart, now);
    if (isReference(photo.sha)) throw copied();
    const used = framesWith(photo.sha);
    for (const u of used) {
      const row = D().prepare('SELECT * FROM five_s_checks WHERE check_id = ?').get(u.check_id);
      if (!row || superseded(row) || row.submitted_by !== user.username || row.sop_id !== sopId || !inWindow(row, window)) throw copied();
      if (row.place_id === area.place_id) return { check_id: row.check_id };
    }
    if (phash === undefined) phash = await phashOf(photo); // before the reads below, which must be fresh
    const products = areaProducts(area), current = currentProduct(area);
    let product = sop.product && products.includes(sop.product) ? sop.product : '';
    if (!product && products.includes(current)) product = current;
    const version = refs.activeVersion(D(), area.id, product);
    if (!version) throw new Fail(409, 'This area has no approved layout yet.');
    const due = openDue(area, product, now, current).find(d => mediaOk(d, 'photo') && (live || blocked || d.rule.source !== 'live')) || null;

    const checkId = claims.newId(), at = new Date(now).toISOString();
    const q = { started_at: at, window_min: window.min };
    if (window.start) q.window_start = window.start;
    if (!live && !blocked) q.file_unblocked = true;
    if (nearDuplicate(phash, area.place_id, checkId)) q.near_duplicate = true;
    const row = newRow(area, user, {
      check_id: checkId, status: 'pending', submitted_at: at, media: 'photo', live: live ? 1 : 0, version_id: version.id, product,
      check_type: !due ? 'any_time' : isProductChange(due) ? 'product_change' : isShiftEnd(due) ? 'end_of_shift' : 'planned',
      due_id: due ? due.row.id : null, sop_id: sopId, sop_title: title, log_id: log,
      quality_json: JSON.stringify(q),
    });
    const end = due && endDue(due, checkId, area);
    const frame = await withPhoto(req, photo, checkId, 1, f => ({
      keys: [`linked:${checkId}`, ...(end ? [end.key] : [])],
      guards: [
        { sql: 'SELECT 1 WHERE (SELECT COUNT(*) FROM five_s_check_frames WHERE sha256 = ?) = ?', params: [photo.sha, used.length] },
        { sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_checks WHERE check_id = ?)', params: [checkId] },
        ...(end ? [end.guard] : []),
      ],
      writes: [claims.insertIfMine('five_s_checks', row), claims.insertIfMine('five_s_check_frames', { ...f, phash }), ...(end ? [end.write] : [])],
      tables: ['five_s_checks', 'five_s_check_frames', 'five_s_due'],
    }));
    if (!frame) continue;
    audit('five_s_checks', checkId, 'CREATE', user, null, snapshot(row, user));
    auditFrame(user, frame);
    if (due) auditDue(user, due, checkId);
    return { check_id: checkId };
  }
  throw busy();
}

const AUDIT_SLICE = 50; // audit lines written before other requests may run
// Classic checks may hold their whole photo in the row, so it is not read.
const RELINK_COLUMNS = [...AUDITED, 'submitted_by', 'quality_json'].join(', ');
async function relinkCheck(req, checkId, logId) {
  if (logId === undefined || logId === null || logId === '') return;
  const log = limited(logId, MAX.logId, 'log_id'), id = limited(checkId, MAX.checkId, 'check_id'), key = `relink:${id}:${log}`;
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const db = D();
    const check = db.prepare(`SELECT ${RELINK_COLUMNS} FROM five_s_checks WHERE check_id = ?`).get(id);
    if (!check || superseded(check)) return;
    const renumber = check.log_id !== log;
    const sameNumber = db.prepare(`SELECT ${RELINK_COLUMNS} FROM five_s_checks WHERE place_id = ? AND log_id = ? AND check_id != ? AND COALESCE(superseded_by, '') = ''`)
      .all(check.place_id, log, check.check_id);
    const q = json(check.quality_json), min = Number(q.window_min) > 0 ? Number(q.window_min) : 30;
    const sent = Date.parse(check.submitted_at);
    const window = { start: q.window_start || null, from: q.window_start ? Date.parse(q.window_start) : sent - min * 60000 };
    const failed = db.prepare(`SELECT ${RELINK_COLUMNS} FROM five_s_checks c WHERE c.place_id = ? AND c.submitted_by = ? AND c.sop_id = ? AND c.check_id != ? AND COALESCE(c.superseded_by, '') = '' AND NOT EXISTS (SELECT 1 FROM sop_compliance_logs l WHERE l.log_id = c.log_id)`)
      .all(check.place_id, check.submitted_by, check.sop_id, check.check_id)
      .filter(o => Date.parse(o.submitted_at) <= sent && inWindow(o, window));
    const old = [...new Map([...sameNumber, ...failed].map(o => [o.check_id, o])).values()];
    if (!renumber && !old.length) return;
    if (!renumber && db.prepare('SELECT 1 FROM five_s_claims WHERE claim_key = ?').get(key)) return;

    const free = "COALESCE(superseded_by, '') = ''";
    const won = await commit(req, {
      keys: [key],
      guards: [{ sql: `SELECT 1 FROM five_s_checks WHERE check_id = ? AND ${free} AND COALESCE(log_id, '') = ?`, params: [check.check_id, check.log_id || ''] }],
      writes: [
        { sql: `UPDATE five_s_checks SET log_id = ? WHERE check_id = ? AND ${free} AND {{mine}}`, params: [log, check.check_id] },
        // One statement for all of them, however many there are.
        ...(old.length ? [{ sql: `UPDATE five_s_checks SET superseded_by = ? WHERE check_id IN (SELECT value FROM json_each(?)) AND ${free} AND {{mine}}`, params: [check.check_id, JSON.stringify(old.map(o => o.check_id))] }] : []),
      ],
      tables: ['five_s_checks'],
    });
    if (!won) continue;
    const user = req.user || { username: check.submitted_by, role: check.submitted_role };
    if (renumber) auditCheck(user, check, { log_id: log });
    for (let i = 0; i < old.length; i++) {
      if (i && i % AUDIT_SLICE === 0) await letOthersRun();
      auditCheck(user, old[i], { superseded_by: check.check_id });
    }
    return;
  }
  throw busy();
}

// The SOP confirm gets an error with a status: a failure of the storage or database is 503.
const stored = fn => async (...args) => {
  try {
    return await fn(...args);
  } catch (e) {
    if (e instanceof Fail) throw e;
    console.error('5S check failed:', e.message);
    throw busy();
  }
};

module.exports = { register, placeCheck: stored(placeCheck), relinkCheck: stored(relinkCheck) };

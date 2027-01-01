// Taking a 5S check: start, frames, finish, read, view, and the checks made from SOP confirms.
const crypto = require('crypto');
const claims = require('./claims');
const refs = require('./refs');
const reading = require('./reading');
const photoStore = require('../../../server/photoStore');
const comments = require('../../comments/server/comments');
const { inAssignment, lineHit, FLOOR } = require('../../../server/scope');

const TAKERS = ['Machine Operator', 'Maintenance Technician', 'Supervisor', 'Continuous Improvement Lead', 'Plant Manager'];
const TYPES = ['planned', 'end_of_shift', 'any_time', 'product_change'];
const MEDIA = ['photo', 'video'];
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TABLES = 1000; // quantisation and Huffman tables of one JPEG; real files have a few dozen at most
const TRIES = 10;

let C = null;
const D = () => (C && C.db) || require('../../../server/db');
const audit = (...a) => ((C && C.logAudit) || require('../../../server/platform/audit').logAudit)(...a);
const nowMs = () => Date.now();
const iso = ms => new Date(ms).toISOString();
const one = (sql, ...p) => D().prepare(sql).get(...p);
const all = (sql, ...p) => D().prepare(sql).all(...p);

function fail(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.extra = extra || {};
  return e;
}
const busy = () => fail(503, 'Could not save. Please try again.');
const bad = (field, message) => fail(400, message, { field, code: 'invalid' });
const copied = () => fail(409, 'This photo was already used. Take a new one.', { code: 'copied' });
const cancelled = () => fail(409, 'This check was cancelled. Start again with new photos.', { code: 'cancelled' });

// ---------------------------------------------------------------- small picture hash (JPEG only)
const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
const COS = Array.from({ length: 8 }, (_, x) => Array.from({ length: 8 }, (_, u) => (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos((2 * x + 1) * u * Math.PI / 16)));

function idct(coef, out, at, stride) {
  const tmp = new Float64Array(64);
  for (let v = 0; v < 8; v++) for (let x = 0; x < 8; x++) { let s = 0; for (let u = 0; u < 8; u++) s += COS[x][u] * coef[v * 8 + u]; tmp[v * 8 + x] = s; }
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
    let s = 0; for (let v = 0; v < 8; v++) s += COS[y][v] * tmp[v * 8 + x];
    out[at + y * stride + x] = Math.max(0, Math.min(255, s + 128));
  }
}

function huffTable(counts, values) {
  const min = [], max = [], ptr = [];
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    const n = counts[len - 1];
    min[len] = code; ptr[len] = k; max[len] = n ? code + n - 1 : -1;
    code = (code + n) << 1; k += n;
  }
  return { min, max, ptr, values };
}

// Reads the luma picture (full pixels for small pictures, block averages otherwise) and the mean colour.
// The file comes from outside: at most one scan per component is decoded, a table must lie inside its
// segment and the number of tables is limited, so a crafted file costs no more than a large picture.
function readJpeg(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const quant = [], dcT = [], acT = [];
  let frame = null, restart = 0, pos = 2, tables = 0;
  const u16 = p => (buf[p] << 8) | buf[p + 1];

  const scan = (list, ss, al, start) => {
    let p = start, bits = 0, left = 0;
    const bit = () => {
      if (!left) {
        if (p >= buf.length) throw new Error('short');
        bits = buf[p++];
        if (bits === 0xff) { if (buf[p] !== 0) throw new Error('marker'); p++; }
        left = 8;
      }
      left--;
      return (bits >> left) & 1;
    };
    const decode = t => {
      let code = 0;
      for (let len = 1; len <= 16; len++) {
        code = (code << 1) | bit();
        if (code <= t.max[len]) return t.values[t.ptr[len] + code - t.min[len]];
      }
      throw new Error('code');
    };
    const receive = n => {
      let v = 0;
      for (let i = 0; i < n; i++) v = (v << 1) | bit();
      return n && v < (1 << (n - 1)) ? v - (1 << n) + 1 : v;
    };
    const coef = new Float64Array(64);
    const block = (s, bx, by) => {
      const c = s.comp, q = quant[c.q];
      s.pred += receive(decode(dcT[s.dc]));
      const dc = (s.pred << al) * q[0];
      c.dc[by * c.bw + bx] = dc;
      if (frame.progressive) { if (c.pix) { coef.fill(0); coef[0] = dc; idct(coef, c.pix, by * 8 * c.bw * 8 + bx * 8, c.bw * 8); } return; }
      coef.fill(0); coef[0] = dc;
      for (let k = 1; k < 64; k++) {
        const rs = decode(acT[s.ac]), size = rs & 15, run = rs >> 4;
        if (!size) { if (run < 15) break; k += 15; continue; }
        k += run;
        const v = receive(size);
        if (k > 63) throw new Error('run');
        coef[ZIGZAG[k]] = v * q[k];
      }
      if (c.pix) idct(coef, c.pix, by * 8 * c.bw * 8 + bx * 8, c.bw * 8);
    };
    const single = list.length === 1;
    const s0 = list[0].comp;
    const across = single ? Math.ceil(Math.ceil(frame.width * s0.h / frame.hmax) / 8) : frame.mx;
    const down = single ? Math.ceil(Math.ceil(frame.height * s0.v / frame.vmax) / 8) : frame.my;
    for (let n = 0; n < across * down; n++) {
      if (restart && n && n % restart === 0) {
        left = 0;
        if (buf[p] !== 0xff || buf[p + 1] < 0xd0 || buf[p + 1] > 0xd7) throw new Error('restart');
        p += 2;
        for (const s of list) s.pred = 0;
      }
      const x = n % across, y = Math.floor(n / across);
      if (single) block(list[0], x, y);
      else for (const s of list) for (let v = 0; v < s.comp.v; v++) for (let h = 0; h < s.comp.h; h++) block(s, x * s.comp.h + h, y * s.comp.v + v);
    }
    for (const s of list) s.comp.done = true;
    return p;
  };

  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    const m = buf[pos + 1];
    if (m === 0xff) { pos++; continue; }
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { pos += 2; continue; }
    if (m === 0xd9) break;
    const end = pos + 2 + u16(pos + 2);
    let p = pos + 4;
    if (end > buf.length) break;
    if (m === 0xdb) {
      while (p < end) {
        const wide = buf[p] >> 4, id = buf[p++] & 15;
        if (++tables > MAX_TABLES || p + (wide ? 128 : 64) > end) return null;
        quant[id] = Array.from({ length: 64 }, (_, i) => (wide ? u16(p + 2 * i) : buf[p + i]));
        p += wide ? 128 : 64;
      }
    } else if (m === 0xc4) {
      while (p < end) {
        const cls = buf[p] >> 4, id = buf[p++] & 15;
        if (++tables > MAX_TABLES || p + 16 > end) return null;
        const counts = Array.from(buf.subarray(p, p + 16)); p += 16;
        const n = counts.reduce((a, b) => a + b, 0);
        if (n > 256 || p + n > end) return null;
        (cls ? acT : dcT)[id] = huffTable(counts, Array.from(buf.subarray(p, p + n))); p += n;
      }
    } else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      const height = u16(p + 1), width = u16(p + 3), n = buf[p + 5];
      if (frame || buf[p] !== 8 || !width || !height || width * height > 50e6 || (n !== 1 && n !== 3)) return null;
      const comps = Array.from({ length: n }, (_, i) => ({ id: buf[p + 6 + 3 * i], h: buf[p + 7 + 3 * i] >> 4, v: buf[p + 7 + 3 * i] & 15, q: buf[p + 8 + 3 * i] }));
      if (comps.some(c => c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4)) return null;
      const hmax = Math.max(...comps.map(c => c.h)), vmax = Math.max(...comps.map(c => c.v));
      frame = { width, height, comps, hmax, vmax, progressive: m === 0xc2, mx: Math.ceil(width / (8 * hmax)), my: Math.ceil(height / (8 * vmax)) };
      for (const c of comps) { c.bw = frame.mx * c.h; c.bh = frame.my * c.v; c.dc = new Float64Array(c.bw * c.bh); }
      if (width * height <= 256 * 256) comps[0].pix = new Float64Array(comps[0].bw * comps[0].bh * 64);
    } else if (m >= 0xc3 && m <= 0xcf && m !== 0xc8 && m !== 0xcc) {
      return null;
    } else if (m === 0xdd) {
      restart = u16(p);
    } else if (m === 0xda) {
      if (!frame) return null;
      const n = buf[p++];
      if (!n || n > frame.comps.length || p + 2 * n + 3 > end) return null;
      const list = [];
      for (let i = 0; i < n; i++) {
        const comp = frame.comps.find(c => c.id === buf[p + 2 * i]);
        if (!comp || list.some(s => s.comp === comp)) return null;
        list.push({ comp, dc: buf[p + 2 * i + 1] >> 4, ac: buf[p + 2 * i + 1] & 15, pred: 0 });
      }
      p += 2 * n;
      const ss = buf[p], ah = buf[p + 2] >> 4, al = buf[p + 2] & 15;
      // a progressive picture: only the first scan of the block averages is needed.
      // A component is decoded once: a later scan of it is passed over.
      const wanted = (!frame.progressive || (ss === 0 && ah === 0)) && !list.some(s => s.comp.done);
      pos = wanted ? scan(list, ss, frame.progressive ? al : 0, end) : end;
      if (frame.comps.every(c => c.done)) break;
      continue;
    }
    pos = end;
  }
  return frame && frame.comps[0].done ? frame : null;
}

// 16 x 16 area averages of the luma picture, plus the mean colour. null = cannot be read.
function pictureHash(buf) {
  let f;
  try { f = readJpeg(buf); } catch (e) { return null; }
  if (!f) return null;
  const y = f.comps[0];
  const W = f.width * y.h / f.hmax, H = f.height * y.v / f.vmax;
  const unit = y.pix ? 1 : 8, src = y.pix || y.dc, stride = y.pix ? y.bw * 8 : y.bw;
  const value = (i, j) => (y.pix ? src[j * stride + i] : src[j * stride + i] / 8 + 128);
  const out = Buffer.alloc(256);
  for (let gy = 0; gy < 16; gy++) for (let gx = 0; gx < 16; gx++) {
    const x0 = gx * W / 16, x1 = (gx + 1) * W / 16, y0 = gy * H / 16, y1 = (gy + 1) * H / 16;
    let sum = 0, area = 0;
    for (let j = Math.floor(y0 / unit); j * unit < y1; j++) for (let i = Math.floor(x0 / unit); i * unit < x1; i++) {
      const a = (Math.min(x1, (i + 1) * unit) - Math.max(x0, i * unit)) * (Math.min(y1, (j + 1) * unit) - Math.max(y0, j * unit));
      if (a <= 0) continue;
      sum += a * value(i, j); area += a;
    }
    out[gy * 16 + gx] = Math.max(0, Math.min(255, Math.round(sum / area)));
  }
  const colour = f.comps.slice(1).filter(c => c.done).map(c => Math.round(c.dc.reduce((a, b) => a + b, 0) / c.dc.length / 8 + 128));
  return out.toString('hex') + (colour.length === 2 ? ':' + colour.join(',') : '');
}

function similar(a, b) {
  if (!a || !b) return false;
  const [ga, ca] = a.split(':'), [gb, cb] = b.split(':');
  const x = Buffer.from(ga, 'hex'), y = Buffer.from(gb, 'hex');
  if (x.length !== 256 || y.length !== 256) return false;
  let sum = 0, worst = 0;
  for (let i = 0; i < 256; i++) { const d = Math.abs(x[i] - y[i]); sum += d; if (d > worst) worst = d; }
  if (sum / 256 > 3 || worst > 20) return false;
  const p = ca ? ca.split(',').map(Number) : [128, 128], q = cb ? cb.split(',').map(Number) : [128, 128];
  return Math.abs(p[0] - q[0]) <= 6 && Math.abs(p[1] - q[1]) <= 6;
}

const nearInArea = (hash, placeId, checkId) => !!hash && all(
  `SELECT f.phash FROM five_s_check_frames f JOIN five_s_checks c ON c.check_id = f.check_id
    WHERE c.place_id = ? AND f.check_id <> ? AND f.phash IS NOT NULL`, placeId, checkId).some(r => similar(hash, r.phash));

// ---------------------------------------------------------------- shared reading
function parsePhoto(photo) {
  const m = typeof photo === 'string' && photo.length <= MAX_BYTES * 2 && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo);
  if (!m) throw bad('photo', 'Send one JPEG, PNG or WebP photo.');
  const mime = m[1], bytes = Buffer.from(m[2], 'base64');
  const starts = mime === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : mime === 'image/png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!starts) throw bad('photo', 'The file is not the picture type it claims to be.');
  if (bytes.length > MAX_BYTES) throw bad('photo', 'The photo is larger than 8 MB.');
  return { mime, bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), phash: mime === 'image/jpeg' ? pictureHash(bytes) : null };
}

const quality = row => { try { const q = JSON.parse(row.quality_json); return q && typeof q === 'object' && !Array.isArray(q) ? q : {}; } catch (e) { return {}; } };
const checkRow = id => one('SELECT * FROM five_s_checks WHERE check_id = ?', String(id));
const areaByPlace = placeId => one('SELECT * FROM five_s_places WHERE place_id = ?', placeId);
const isLive = area => ['trial', 'auto'].includes(area.mode || 'classic') && area.active !== 0;
const frameRows = checkId => all('SELECT * FROM five_s_check_frames WHERE check_id = ? ORDER BY frame_no', checkId);
const isReference = sha => !!one('SELECT 1 FROM five_s_ref_photos WHERE sha256 = ?', sha);
const areaProducts = area => all('SELECT product FROM five_s_area_products WHERE place_id = ? AND COALESCE(active, 1) = 1', area.place_id).map(r => r.product).filter(Boolean);

function currentProduct(area) {
  const runs = all(`SELECT site, line, to_product, ended_at FROM changeover_runs WHERE ended_at IS NOT NULL AND ended_at <> '' ORDER BY ended_at DESC, id DESC`);
  const run = runs.find(r => lineHit(r.line, area.line) && (!r.site || !area.site || r.site === area.site));
  return (run && run.to_product) || '';
}

const stamp = v => { const s = String(v || ''); return Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z'); };
const ruleOf = due => (due && due.rule_id ? one('SELECT * FROM five_s_schedule_rules WHERE id = ?', due.rule_id) : null) || null;
const mediaAllows = (rule, media) => !rule || (rule.media || 'photo') === 'either' || (rule.media || 'photo') === media;
const liveOnly = rule => !!rule && rule.source === 'live';
const isShiftEnd = rule => !!rule && rule.trigger === 'shift_end';

// Open due checks of the area that a check of this product may meet now, earliest first.
function openDue(area, product, now) {
  const current = currentProduct(area);
  return all(`SELECT * FROM five_s_due WHERE place_id = ? AND COALESCE(NULLIF(state, ''), 'open') = 'open'`, area.place_id)
    .filter(d => stamp(d.opens_at) <= now && now <= stamp(d.grace_until))
    .filter(d => !d.product || d.product === product || (d.reason !== 'product_change' && !!product && product === current))
    .sort((a, b) => stamp(a.due_at) - stamp(b.due_at) || String(a.id).localeCompare(String(b.id)));
}

function shiftNo(site, ms) {
  try {
    const shift = require('../../site-time/server/msTime').siteWallShiftMin(site, ms) || 0;
    return require('../../andon/server/msAndon').shiftNoAt(ms + shift * 60000);
  } catch (e) { return null; }
}

// The due row is still open and its area still live, decided together with the claim.
const dueGuard = id => ({
  sql: `SELECT 1 FROM five_s_due WHERE id = ? AND COALESCE(NULLIF(state, ''), 'open') = 'open'
    AND EXISTS (SELECT 1 FROM five_s_places p WHERE p.place_id = five_s_due.place_id AND p.mode IN ('trial', 'auto') AND COALESCE(p.active, 1) <> 0)`,
  params: [id]
});
const dueDone = (dueId, checkId) => ({ sql: `UPDATE five_s_due SET state = 'done', check_id = ? WHERE id = ? AND {{mine}}`, params: [checkId, dueId] });

// Floor staff are audited by role, without their user name.
function who(user) {
  return FLOOR.includes(user.role) ? user.role : user.username;
}
function log(user, table, id, action, before, after) {
  const clean = row => {
    if (!row) return null;
    const out = { ...row };
    delete out.photo;
    if (FLOOR.includes(user.role)) delete out.submitted_by;
    return out;
  };
  audit(table, id, action, who(user), clean(before), clean(after));
}
const logDue = (user, due, checkId) => log(user, 'five_s_due', due.id, 'DUE_DONE', due, { ...due, state: 'done', check_id: checkId });

// ---------------------------------------------------------------- rights and views
function mayView(req, site, line) {
  const user = req.user;
  if (!user || !TAKERS.includes(user.role)) return false;
  const row = one('SELECT * FROM users WHERE username = ?', user.username);
  if (!row || row.active === 0) return false;
  return inAssignment({ ...row, role: user.role }, { site, line }, { managers: true });
}

// The places check of the route, after the rights; `read` answers 404 where a write answers 403.
function loadCheck(req, { read = false, starter = false } = {}) {
  const row = checkRow(req.params.id);
  const area = row && row.engine === 'places' ? areaByPlace(row.place_id) : null;
  if (!area) throw fail(404, 'Check not found.');
  if (!mayView(req, area.site, area.line)) throw read ? fail(404, 'Check not found.') : fail(403, 'This check is outside your assignment.');
  if (starter && row.submitted_by !== req.user.username) throw fail(403, 'Only the person who started the check may do this.');
  return { row, area };
}

function view(row, area) {
  const q = quality(row);
  const out = { id: row.check_id, area_id: area.id, type: row.check_type, product: row.product || '', media: row.media, live: row.live === 1, status: row.status, created_at: q.started_at || row.submitted_at || null };
  if (row.result !== null && row.result !== undefined && row.result !== '') out.result = row.result;
  let marks = q.quality;
  if (q.near_duplicate) marks = marks && typeof marks === 'object' && !Array.isArray(marks) ? { ...marks, near_duplicate: true } : { near_duplicate: true };
  if (marks !== undefined && marks !== null) out.quality = marks;
  return out;
}

const referenceUrl = id => `/api/5s/checks/${id}/reference`;
const photoUrl = id => `/api/5s/checks/${id}/photo`;

function findings(row) {
  const q = quality(row);
  const list = Array.isArray(q.findings) ? q.findings : [];
  const parts = all('SELECT * FROM five_s_components WHERE version_id = ?', row.version_id);
  let extra = 0;
  return list.filter(f => f && typeof f === 'object').map(f => {
    const isExtra = f.kind === 'extra';
    const c = (isExtra ? parts.find(p => f.near !== undefined && f.near !== null && p.place_no === Number(f.near)) : parts.find(p => p.comp_key === f.comp_key)) || {};
    const out = { comp_key: f.comp_key === undefined ? null : f.comp_key, kind: f.kind, place_no: c.place_no ?? null, name_en: c.name_en || '', name_ar: c.name_ar || '', x: c.x ?? null, y: c.y ?? null, w: c.w ?? null, h: c.h ?? null };
    if (isExtra) {
      const e = Array.isArray(q.extras) ? q.extras[extra] : null;
      extra++;
      out.name_en = (e && e.description) || '';
      out.name_ar = '';
    }
    return out;
  });
}

async function sendPhoto(res, photo) {
  const ref = photo && (photo.ref || photo.path);
  if (!ref) throw fail(404, 'Photo not found.');
  const mime = photo.mime || 'image/jpeg';
  let data;
  try { data = await photoStore.read(ref, mime); } catch (e) { throw fail(503, 'The photo cannot be read now. Please try again.'); }
  if (!data) throw fail(404, 'Photo not found.');
  const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data).replace(/^data:[^,]*,/, ''), 'base64');
  res.setHeader('Content-Type', mime);
  res.end(body);
}

// ---------------------------------------------------------------- storing
async function saveFile(dataUrl, baseName) {
  try { return await photoStore.save(dataUrl, baseName); } catch (e) { throw busy(); }
}
// Only for a file stored a moment ago that no row points to.
async function dropFile(saved) {
  try { await photoStore.remove(saved.ref); } catch (e) { console.error('5S: unused photo not removed:', e.message); }
}

// Runs the batch; if it is not stored, the file just saved for it is taken away again.
async function runWithFile(req, saved, batch) {
  let r;
  try { r = await claims.run(req, batch); } catch (e) {
    await dropFile(saved);
    throw busy();
  }
  if (r.result !== 'won') await dropFile(saved);
  if (r.result === 'unavailable') throw busy();
  return r.result === 'won';
}

// ---------------------------------------------------------------- start
function findArea(body) {
  if (body.area_id !== undefined && body.area_id !== null && body.area_id !== '') {
    const id = Number(body.area_id);
    return (Number.isSafeInteger(id) && one('SELECT * FROM five_s_places WHERE id = ?', id)) || null;
  }
  const plain = v => String(v).trim()
    .replace(/[\u0660-\u0669]/g, d => d.charCodeAt(0) - 0x660)
    .replace(/[\u06f0-\u06f9]/g, d => d.charCodeAt(0) - 0x6f0)
    .toLowerCase();
  if (typeof body.code !== 'string' || !body.code.trim()) return null;
  const code = plain(body.code);
  const hits = all(`SELECT * FROM five_s_places WHERE code IS NOT NULL AND code <> '' ORDER BY id`).filter(a => plain(a.code) === code);
  return hits.find(a => a.active !== 0) || hits[0] || null;
}

async function start(req) {
  const body = req.body || {};
  const { id, type, media } = body;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw bad('id', 'A check id of 8 to 64 letters, digits, - or _ is needed.');
  if (!TYPES.includes(type)) throw bad('type', 'Unknown check type.');
  if (!MEDIA.includes(media)) throw bad('media', 'Choose photo or video.');
  const area = findArea(body);
  if (!area) throw fail(404, 'Area not found.');
  if (!mayView(req, area.site, area.line)) throw fail(403, 'This area is outside your assignment.');
  const answer = row => {
    const out = { check: view(row, area), reference_url: referenceUrl(row.check_id) };
    if (area.safety_note) out.safety_note = area.safety_note;
    return out;
  };

  for (let i = 0; i < TRIES; i++) {
    const existing = checkRow(id);
    if (existing) {
      if (existing.submitted_by !== req.user.username || existing.place_id !== area.place_id) throw fail(403, 'This check id belongs to another check.');
      return answer(existing);
    }
    if (!isLive(area)) throw fail(409, 'This area does not take these checks now.');
    const products = areaProducts(area);
    let product = body.product === undefined || body.product === null ? '' : body.product;
    if (product !== '') {
      if (typeof product !== 'string' || !products.includes(product)) throw bad('product', 'This is not a product of the area.');
    } else {
      const current = currentProduct(area);
      if (products.includes(current)) product = current;
    }
    const version = await refs.activeVersion(D(), area.id, product);
    if (!version) {
      if (products.length && !product) throw bad('product', 'Choose the product.');
      throw fail(409, 'This area has no approved layout yet.');
    }
    const now = nowMs();
    const due = openDue(area, product, now)[0] || null;
    const rule = ruleOf(due);
    if (due && !mediaAllows(rule, media)) throw fail(409, `This check needs a ${rule.media || 'photo'}.`, { field: 'media' });

    const old = all(`SELECT * FROM five_s_checks WHERE engine = 'places' AND status = 'started' AND submitted_by = ? AND place_id = ?`, req.user.username, area.place_id);
    const row = {
      id: claims.newNumId(), check_id: id, engine: 'places', status: 'started', version_id: version.id, product, media,
      check_type: isShiftEnd(rule) ? 'end_of_shift' : type, due_id: due ? due.id : null,
      submitted_by: req.user.username, submitted_role: req.user.role, place_id: area.place_id, place_name: area.name,
      site: area.site, line: area.line, shift_no: shiftNo(area.site, now), quality_json: JSON.stringify({ started_at: iso(now) })
    };
    // no clause for an empty list: NOT IN (NULL) is never true and would let every start pass
    const others = old.length ? ` AND check_id NOT IN (${old.map(() => '?').join(', ')})` : '';
    const r = await claims.run(req, {
      keys: [`start:${id}`, ...old.map(o => `finish:${o.check_id}`)],
      guards: [
        { sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_checks WHERE check_id = ?)', params: [id] },
        { sql: `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_checks WHERE engine = 'places' AND status = 'started' AND submitted_by = ? AND place_id = ?${others})`, params: [req.user.username, area.place_id, ...old.map(o => o.check_id)] },
        ...old.map(o => ({ sql: `SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started'`, params: [o.check_id] }))
      ],
      writes: [
        ...old.map(o => ({ sql: `UPDATE five_s_checks SET status = 'cancelled' WHERE check_id = ? AND {{mine}}`, params: [o.check_id] })),
        claims.insertIfMine('five_s_checks', row)
      ],
      tables: ['five_s_checks']
    });
    if (r.result === 'unavailable') throw busy();
    if (r.result !== 'won') continue;
    for (const o of old) log(req.user, 'five_s_checks', o.check_id, 'CHECK_CANCEL', o, { ...o, status: 'cancelled' });
    const stored = checkRow(id);
    log(req.user, 'five_s_checks', id, 'CHECK_START', null, stored);
    return answer(stored);
  }
  throw busy();
}

// ---------------------------------------------------------------- frames
async function addFrame(req) {
  let { row, area } = loadCheck(req, { starter: true });
  const body = req.body || {};
  const no = body.frame_no;
  if (!Number.isInteger(no) || no < 1 || no > (row.media === 'video' ? 5 : 1)) throw bad('frame_no', 'Wrong frame number.');
  const photo = parsePhoto(body.photo);
  const live = body.live === true, blocked = body.camera_blocked === true;

  for (let i = 0; i < TRIES; i++) {
    row = checkRow(row.check_id);
    if (row.status === 'cancelled') throw cancelled();
    const q = quality(row);
    const have = one('SELECT sha256 FROM five_s_check_frames WHERE check_id = ? AND frame_no = ?', row.check_id, no);
    if (have) {
      if (have.sha256 === photo.sha256) return { ok: true, near_duplicate: !!q.near_duplicate };
      throw fail(409, 'This frame number is already used.', { code: 'frame_used' });
    }
    if (row.status !== 'started') throw fail(409, 'This check is already finished.');
    const due = row.due_id ? one('SELECT * FROM five_s_due WHERE id = ?', row.due_id) : null;
    if (!live && !blocked && liveOnly(ruleOf(due))) throw fail(409, 'This check needs a photo from the live camera.', { code: 'live_only' });
    if (one('SELECT 1 FROM five_s_check_frames WHERE sha256 = ?', photo.sha256) || isReference(photo.sha256)) throw copied();

    const near = nearInArea(photo.phash, area.place_id, row.check_id);
    const next = { ...q };
    if (near) next.near_duplicate = true;
    if (!live && !blocked) next.file_unblocked = true;
    const saved = await saveFile(body.photo, `5s_${row.check_id}_${no}_${claims.newId()}`);
    const frame = { id: claims.newId(), check_id: row.check_id, frame_no: no, ref: saved.ref, mime: photo.mime, path: saved.path, sha256: photo.sha256, phash: photo.phash };
    const won = await runWithFile(req, saved, {
      keys: [`frame:${row.check_id}:${no}`],
      guards: [
        { sql: `SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started' AND COALESCE(quality_json, '') = ?`, params: [row.check_id, row.quality_json || ''] },
        { sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_check_frames WHERE (check_id = ? AND frame_no = ?) OR sha256 = ?)', params: [row.check_id, no, photo.sha256] }
      ],
      writes: [
        claims.insertIfMine('five_s_check_frames', frame),
        { sql: 'UPDATE five_s_checks SET live = CASE WHEN ? = 0 THEN 0 ELSE COALESCE(live, 1) END, quality_json = ? WHERE check_id = ? AND {{mine}}', params: [live ? 1 : 0, JSON.stringify(next), row.check_id] }
      ],
      tables: ['five_s_check_frames', 'five_s_checks']
    });
    if (!won) continue;
    log(req.user, 'five_s_check_frames', frame.id, 'CHECK_FRAME', null, { check_id: row.check_id, frame_no: no, link: `${photoUrl(row.check_id)}?frame=${no}`, live });
    log(req.user, 'five_s_checks', row.check_id, 'CHECK_FRAME', row, checkRow(row.check_id));
    return { ok: true, near_duplicate: near };
  }
  throw busy();
}

// ---------------------------------------------------------------- finish, read
async function finish(req) {
  const loaded = loadCheck(req, { starter: true });
  const { area } = loaded;
  const id = loaded.row.check_id;
  for (let i = 0; i < TRIES; i++) {
    const row = checkRow(id);
    if (row.status === 'cancelled') throw cancelled();
    if (row.status !== 'started') return { check: view(row, area) };
    const need = row.media === 'video' ? 3 : 1;
    if (frameRows(id).length < need) throw fail(409, need > 1 ? 'Send at least 3 frames first.' : 'Send the photo first.');
    const now = nowMs();
    const q = quality(row);
    let due = null;
    if (isLive(areaByPlace(row.place_id))) {
      const fit = openDue(area, row.product || '', now).filter(d => {
        const rule = ruleOf(d);
        return mediaAllows(rule, row.media) && !(q.file_unblocked && liveOnly(rule));
      });
      due = fit.find(d => d.id === row.due_id) || fit[0] || null;
    }
    const type = row.check_type !== 'final' && isShiftEnd(ruleOf(due)) ? 'end_of_shift' : row.check_type;
    const r = await claims.run(req, {
      keys: [`finish:${id}`, ...(due ? [`due:${due.id}`] : [])],
      guards: [
        { sql: `SELECT 1 FROM five_s_checks WHERE check_id = ? AND status = 'started' AND COALESCE(quality_json, '') = ?`, params: [id, row.quality_json || ''] },
        ...(due ? [dueGuard(due.id)] : [])
      ],
      writes: [
        { sql: `UPDATE five_s_checks SET status = 'pending', submitted_at = ?, due_id = ?, check_type = ? WHERE check_id = ? AND {{mine}}`, params: [iso(now), due ? due.id : null, type, id] },
        ...(due ? [dueDone(due.id, id)] : [])
      ],
      tables: due ? ['five_s_checks', 'five_s_due'] : ['five_s_checks']
    });
    if (r.result === 'unavailable') throw busy();
    if (r.result !== 'won') continue;
    const after = checkRow(id);
    log(req.user, 'five_s_checks', id, 'CHECK_FINISH', row, after);
    if (due) logDue(req.user, due, id);
    return { check: view(after, area) };
  }
  throw busy();
}

async function read(req) {
  const { row, area } = loadCheck(req);
  if (row.status === 'cancelled') throw cancelled();
  if (row.status === 'started') throw fail(409, 'This check is not finished yet.');
  await reading.runReading(C, row.check_id, req);
  return { check: view(checkRow(row.check_id), area) };
}

// ---------------------------------------------------------------- checks from SOP confirms
const sameTime = (a, b) => a === b || stamp(a) === stamp(b);

async function placeCheck(req, { area, sop, logId, user, photo }) {
  try {
    return await storeLinked(req, { area, sop, logId, user, photo });
  } catch (e) {
    if (!e.status) {
      console.error('5S: SOP photo not stored:', e.message);
      throw busy();
    }
    throw e;
  }
}

async function storeLinked(req, { area: given, sop, logId, user, photo }) {
  const pic = parsePhoto(photo);
  const body = (req && req.body) || {};
  const live = body.live === true;
  const unblocked = !live && body.camera_blocked !== true;
  const window = sop.window_start ? String(sop.window_start) : '';

  for (let i = 0; i < TRIES; i++) {
    const area = areaByPlace(given.place_id) || given;
    const now = nowMs();
    const begin = window ? stamp(window) : now - (Number(sop.frequency_value) || 30) * 60000;
    const uses = all(`SELECT c.* FROM five_s_check_frames f JOIN five_s_checks c ON c.check_id = f.check_id WHERE f.sha256 = ?`, pic.sha256);
    const sameConfirm = c => {
      if (c.submitted_by !== user.username || String(c.sop_id) !== String(sop.sop_id)) return false;
      const had = quality(c).sop_window;
      return window && had ? sameTime(had, window) : stamp(c.submitted_at) >= begin;
    };
    const stored = uses.find(c => c.place_id === area.place_id && !c.superseded_by && sameConfirm(c));
    if (stored) return { check_id: stored.check_id };
    if (isReference(pic.sha256) || uses.some(c => c.place_id === area.place_id || !sameConfirm(c))) throw copied();
    if (!isLive(area)) throw fail(409, 'This area does not take these checks now.');

    const products = areaProducts(area);
    let product = sop.product && products.includes(sop.product) ? sop.product : '';
    if (!product) {
      const current = currentProduct(area);
      if (products.includes(current)) product = current;
    }
    const version = await refs.activeVersion(D(), area.id, product);
    if (!version) throw fail(409, 'This area has no approved layout yet.');
    const due = openDue(area, product, now).find(d => {
      const rule = ruleOf(d);
      return mediaAllows(rule, 'photo') && !(unblocked && liveOnly(rule));
    }) || null;
    const type = !due ? 'any_time' : due.reason === 'product_change' ? 'product_change' : isShiftEnd(ruleOf(due)) ? 'end_of_shift' : 'planned';
    const id = claims.newId();
    const q = { started_at: iso(now) };
    if (window) q.sop_window = window;
    if (nearInArea(pic.phash, area.place_id, id)) q.near_duplicate = true;
    if (unblocked) q.file_unblocked = true;
    const row = {
      id: claims.newNumId(), check_id: id, engine: 'places', status: 'pending', version_id: version.id, product, media: 'photo', check_type: type,
      due_id: due ? due.id : null, live: live ? 1 : 0, sop_id: sop.sop_id, sop_title: sop.title, log_id: logId,
      submitted_by: user.username, submitted_role: user.role, submitted_at: iso(now), place_id: area.place_id, place_name: area.name,
      site: area.site, line: area.line, shift_no: shiftNo(area.site, now), quality_json: JSON.stringify(q)
    };
    const saved = await saveFile(photo, `5s_${id}_1_${claims.newId()}`);
    const frame = { id: claims.newId(), check_id: id, frame_no: 1, ref: saved.ref, mime: pic.mime, path: saved.path, sha256: pic.sha256, phash: pic.phash };
    const won = await runWithFile(req, saved, {
      keys: [`linked:${id}`, ...(due ? [`due:${due.id}`] : [])],
      guards: [
        { sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM five_s_checks WHERE check_id = ?)', params: [id] },
        { sql: 'SELECT 1 WHERE (SELECT COUNT(*) FROM five_s_check_frames WHERE sha256 = ?) = ?', params: [pic.sha256, uses.length] },
        ...(due ? [dueGuard(due.id)] : [])
      ],
      writes: [
        claims.insertIfMine('five_s_checks', row),
        claims.insertIfMine('five_s_check_frames', frame),
        ...(due ? [dueDone(due.id, id)] : [])
      ],
      tables: ['five_s_checks', 'five_s_check_frames', ...(due ? ['five_s_due'] : [])]
    });
    if (!won) continue;
    log(user, 'five_s_checks', id, 'CHECK_LINKED', null, { ...checkRow(id), link: photoUrl(id) });
    if (due) logDue(user, due, id);
    return { check_id: id };
  }
  throw busy();
}

const sopRow = logId => (logId ? one('SELECT * FROM sop_compliance_logs WHERE log_id = ?', String(logId)) : null) || null;

// What a relink of this check to this SOP number still has to change.
function relinkPlan(row, logId) {
  const renumber = String(row.log_id ?? '') !== String(logId);
  const open = all(`SELECT * FROM five_s_checks WHERE place_id = ? AND check_id <> ? AND COALESCE(superseded_by, '') = ''`, row.place_id, row.check_id);
  const same = open.filter(c => String(c.log_id ?? '') === String(logId));
  const written = sopRow(logId);
  const window = quality(row).sop_window || (written && written.window_start) || '';
  const at = stamp(row.submitted_at);
  const begin = window ? stamp(window) : at - (Number(written && written.frequency_value) || 30) * 60000;
  const failed = open.filter(c => {
    if (!row.sop_id || c.sop_id !== row.sop_id || c.submitted_by !== row.submitted_by || String(c.log_id ?? '') === String(logId) || sopRow(c.log_id)) return false;
    if (!(stamp(c.submitted_at) <= at)) return false;
    const had = quality(c).sop_window, mine = quality(row).sop_window;
    return had && mine ? sameTime(had, mine) : stamp(c.submitted_at) >= begin;
  });
  return { renumber, superseded: [...same, ...failed] };
}

async function relinkCheck(req, checkId, logId) {
  if (logId === undefined || logId === null || logId === '') return;
  try {
    const key = `relink:${checkId}:${logId}`;
    for (let i = 0; i < TRIES; i++) {
      const row = checkRow(checkId);
      if (!row || row.superseded_by) return;
      const plan = relinkPlan(row, logId);
      if (!plan.renumber && !plan.superseded.length) return;
      const r = await claims.run(req, {
        keys: [key],
        guards: [
          { sql: `SELECT 1 FROM five_s_checks WHERE check_id = ? AND COALESCE(superseded_by, '') = '' AND COALESCE(log_id, '') = ?`, params: [row.check_id, String(row.log_id ?? '')] },
          ...plan.superseded.map(c => ({ sql: `SELECT 1 FROM five_s_checks WHERE check_id = ? AND COALESCE(superseded_by, '') = ''`, params: [c.check_id] }))
        ],
        writes: [
          { sql: 'UPDATE five_s_checks SET log_id = ? WHERE check_id = ? AND {{mine}}', params: [String(logId), row.check_id] },
          ...plan.superseded.map(c => ({ sql: 'UPDATE five_s_checks SET superseded_by = ? WHERE check_id = ? AND {{mine}}', params: [row.check_id, c.check_id] }))
        ],
        tables: ['five_s_checks']
      });
      if (r.result === 'unavailable') throw busy();
      if (r.result !== 'won') {
        // the same relink was already stored once
        if (one('SELECT 1 FROM five_s_claims WHERE claim_key = ?', key)) return;
        continue;
      }
      const user = (req && req.user) || { username: row.submitted_by, role: row.submitted_role };
      if (plan.renumber) log(user, 'five_s_checks', row.check_id, 'CHECK_RELINK', row, { ...row, log_id: String(logId) });
      for (const c of plan.superseded) log(user, 'five_s_checks', c.check_id, 'CHECK_SUPERSEDE', c, { ...c, superseded_by: row.check_id });
      return;
    }
    throw busy();
  } catch (e) {
    if (e.status) throw e;
    console.error('5S: relink failed:', e.message);
    throw busy();
  }
}

// ---------------------------------------------------------------- routes
function register(app, ctx) {
  C = ctx;
  const guard = [ctx.requireAuth, ctx.forbidSystemAdmin];
  const route = fn => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined) res.status(200).json(out);
    } catch (e) {
      if (!e.status) console.error('5S check:', e.message);
      const err = e.status ? e : busy();
      res.status(err.status).json({ error: err.message, ...err.extra });
    }
  };

  app.post('/api/5s/checks/start', ...guard, route(start));
  app.post('/api/5s/checks/:id/frames', ...guard, route(addFrame));
  app.post('/api/5s/checks/:id/finish', ...guard, route(finish));
  app.post('/api/5s/checks/:id/read', ...guard, route(read));

  app.get('/api/5s/checks/:id', ...guard, route(req => {
    const { row, area } = loadCheck(req, { read: true });
    const out = { check: view(row, area), findings: findings(row), photo: frameRows(row.check_id).length ? photoUrl(row.check_id) : null, reference_url: referenceUrl(row.check_id) };
    if (row.case_id) out.case_id = row.case_id;
    return out;
  }));

  app.get('/api/5s/checks/:id/photo', ...guard, route(async (req, res) => {
    const { row } = loadCheck(req, { read: true });
    const asked = req.query ? req.query.frame : undefined;
    const frames = frameRows(row.check_id);
    await sendPhoto(res, asked === undefined ? frames[0] : frames.find(f => String(f.frame_no) === String(asked)));
  }));

  app.get('/api/5s/checks/:id/reference', ...guard, route(async (req, res) => {
    const { row, area } = loadCheck(req, { read: true });
    let version = one('SELECT main_photo_id FROM five_s_ref_versions WHERE id = ?', row.version_id);
    if (!version) {
      const active = await refs.activeVersion(D(), area.id, row.product || '');
      version = active && active.id === row.version_id ? active : null;
    }
    await sendPhoto(res, version && one('SELECT * FROM five_s_ref_photos WHERE id = ?', version.main_photo_id));
  }));

  comments.registerReader('five_s_check', (req, id) => {
    const row = checkRow(id);
    if (!row || row.status === 'cancelled') return null;
    const area = areaByPlace(row.place_id);
    if (!mayView(req, area ? area.site : row.site, area ? area.line : row.line)) return null;
    return { type: 'five_s_check', id: row.check_id, cycle: 0, site: row.site, line: row.line };
  });
}

module.exports = { register, placeCheck, relinkCheck };

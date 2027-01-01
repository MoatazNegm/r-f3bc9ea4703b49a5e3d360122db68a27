// Shared set-up for the "taking a check" tests: fake app, made-up data, a fixed clock and a tiny JPEG writer.
const db = require('../server/db');
const auth = require('../server/auth');
const claims = require('../features/five-s/server/claims');
const refs = require('../features/five-s/server/refs');
const reading = require('../features/five-s/server/reading');
const photoStore = require('../server/photoStore');
const comments = require('../features/comments/server/comments');
const checks = require('../features/five-s/server/checks');

const NOW = Date.parse('2027-03-10T10:00:00.000Z');
const clock = { now: NOW };
Date.now = () => clock.now;
const at = minutes => new Date(NOW + minutes * 60000).toISOString();

const audits = [];
const routes = [];
const app = {};
for (const method of ['get', 'post']) app[method] = (path, ...handlers) => routes.push({ method, path, handlers });
checks.register(app, {
  db, masterDb: db.masterDb, requireAuth: auth.requireAuth, requireRole: auth.requireRole,
  forbidSystemAdmin: (req, res, next) => (req.user.role === 'System Administrator' ? res.status(403).json({ error: 'no' }) : next()),
  logAudit: (table, id, action, user, before, after) => audits.push({ table, id, action, user, before, after })
});

const USERS = {
  op: ['Machine Operator', 'Plant A', ['Line 1']],
  op2: ['Machine Operator', 'Plant A', ['Line 1']],
  sup: ['Supervisor', 'Plant A', ['Line 1']],
  far: ['Machine Operator', 'Plant A', ['Line 2']],
  mgr: ['Plant Manager', 'Plant B', ['All']],
  ci: ['Continuous Improvement Lead', 'Plant A', ['All']],
  tech: ['Maintenance Technician', 'Plant A', ['Line 1']],
  boss: ['Admin', 'Plant A', ['All']],
  gone: ['Machine Operator', 'Plant A', ['Line 1']]
};
const userOf = name => ({ username: name, role: USERS[name][0] });

function insert(table, row) {
  const cols = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => row[c]));
}

function seedUsers() {
  for (const [username, [role, site, lines]] of Object.entries(USERS)) {
    insert('users', { username, password_hash: 'x', role, name: username, site, lines: JSON.stringify(lines), plants: JSON.stringify([site]), active: username === 'gone' ? 0 : 1 });
  }
}

let areas = 0;
function area(extra = {}) {
  const n = ++areas;
  insert('five_s_places', { place_id: `PL-${n}`, name: `Station ${n}`, site: 'Plant A', line: 'Line 1', active: 1, mode: 'auto', code: `ST-${n}`, ...extra });
  return db.prepare('SELECT * FROM five_s_places WHERE place_id = ?').get(`PL-${n}`);
}

let dues = 0;
function due(place, extra = {}, rule) {
  const n = ++dues;
  let ruleId = null;
  if (rule) { ruleId = `R-${n}`; insert('five_s_schedule_rules', { id: ruleId, place_id: place.place_id, trigger: 'time', media: 'either', source: 'any', ...rule }); }
  insert('five_s_due', { id: `D-${n}`, place_id: place.place_id, rule_id: ruleId, product: '', reason: 'schedule', opens_at: at(-30), due_at: at(10), grace_until: at(40), state: 'open', slot_key: `S-${n}`, ...extra });
  return `D-${n}`;
}
const dueRow = id => db.prepare('SELECT * FROM five_s_due WHERE id = ?').get(id);
const row = id => db.prepare('SELECT * FROM five_s_checks WHERE check_id = ?').get(id);

refs.state.version = areaId => ({ id: `V-${areaId}`, version_no: 1, main_photo_id: `M-${areaId}`, photos: [], components: [], zones: [] });

async function call(method, path, { user = 'op', body = {}, params = {}, query = {} } = {}) {
  const route = routes.find(r => r.method === method && r.path === path);
  if (!route) throw new Error('no route ' + path);
  const req = { user: user ? userOf(user) : undefined, body, params, query, headers: {} };
  const out = { status: 200, body: null, headers: {} };
  await new Promise((resolve, reject) => {
    const res = {
      status(s) { out.status = s; return res; },
      json(j) { out.body = j; resolve(); return res; },
      setHeader(k, v) { out.headers[k] = v; },
      end(b) { out.bytes = b; resolve(); }
    };
    let i = 0;
    const next = () => Promise.resolve(route.handlers[i++](req, res, next)).catch(reject);
    next();
  });
  return out;
}

const BASE = '/api/5s/checks';
const api = {
  start: (body, user) => call('post', `${BASE}/start`, { body, user }),
  frame: (id, body, user) => call('post', `${BASE}/:id/frames`, { params: { id }, body, user }),
  finish: (id, user) => call('post', `${BASE}/:id/finish`, { params: { id }, user }),
  read: (id, user) => call('post', `${BASE}/:id/read`, { params: { id }, user }),
  get: (id, user) => call('get', `${BASE}/:id`, { params: { id }, user }),
  photo: (id, user, query) => call('get', `${BASE}/:id/photo`, { params: { id }, user, query }),
  reference: (id, user) => call('get', `${BASE}/:id/reference`, { params: { id }, user })
};
let ids = 0;
const newId = () => `check-${process.pid}-${++ids}`;
const startBody = (place, extra = {}) => ({ id: newId(), area_id: place.id, type: 'planned', media: 'photo', ...extra });

// A small baseline JPEG writer. value(x, y) gives the grey level 0..255.
const DC_COUNTS = [0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const AC_SYMBOLS = [0x00, 0xf0];
for (let r = 0; r < 16; r++) for (let s = 1; s <= 10; s++) AC_SYMBOLS.push(r * 16 + s);
const ZIGZAG = (() => {
  const out = [];
  for (let d = 0; d < 15; d++) {
    const cells = [];
    for (let y = 0; y < 8; y++) { const x = d - y; if (x >= 0 && x < 8) cells.push(y * 8 + x); }
    out.push(...(d % 2 ? cells : cells.reverse()));
  }
  return out;
})();

function jpeg(value, width = 64, height = 64, { comment } = {}) {
  const bytes = [];
  let acc = 0, used = 0;
  const put = (code, len) => {
    for (let i = len - 1; i >= 0; i--) {
      acc = (acc << 1) | ((code >> i) & 1);
      if (++used === 8) { bytes.push(acc); if (acc === 0xff) bytes.push(0); acc = 0; used = 0; }
    }
  };
  const size = v => (v ? Math.abs(v).toString(2).length : 0);
  const extra = (v, n) => (v < 0 ? v + (1 << n) - 1 : v);
  let pred = 0;
  for (let by = 0; by < Math.ceil(height / 8); by++) for (let bx = 0; bx < Math.ceil(width / 8); bx++) {
    const px = [];
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) px.push(value(Math.min(bx * 8 + x, width - 1), Math.min(by * 8 + y, height - 1)) - 128);
    const coef = ZIGZAG.map(i => {
      const u = i % 8, v = Math.floor(i / 8);
      let s = 0;
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) s += px[y * 8 + x] * Math.cos((2 * x + 1) * u * Math.PI / 16) * Math.cos((2 * y + 1) * v * Math.PI / 16);
      return Math.max(-1023, Math.min(1023, Math.round(s * (u ? 0.5 : Math.SQRT1_2 / 2) * (v ? 0.5 : Math.SQRT1_2 / 2))));
    });
    const diff = coef[0] - pred; pred = coef[0];
    const n = size(diff);
    put(n, 4); put(extra(diff, n), n);
    let run = 0;
    for (let k = 1; k < 64; k++) {
      if (!coef[k]) { run++; continue; }
      while (run > 15) { put(AC_SYMBOLS.indexOf(0xf0), 8); run -= 16; }
      const s = size(coef[k]);
      put(AC_SYMBOLS.indexOf(run * 16 + s), 8); put(extra(coef[k], s), s);
      run = 0;
    }
    if (run) put(0, 8);
  }
  while (used) put(1, 1);
  const segment = (marker, data) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data];
  return Buffer.from([
    0xff, 0xd8,
    ...(comment ? segment(0xfe, [...Buffer.from(comment)]) : []),
    ...segment(0xdb, [0, ...Array(64).fill(1)]),
    ...segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]),
    ...segment(0xc4, [0x00, ...DC_COUNTS, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    ...segment(0xc4, [0x10, 0, 0, 0, 0, 0, 0, 0, AC_SYMBOLS.length, 0, 0, 0, 0, 0, 0, 0, 0, ...AC_SYMBOLS]),
    ...segment(0xda, [1, 1, 0x00, 0, 63, 0]),
    ...bytes, 0xff, 0xd9
  ]);
}
const dataUrl = (bytes, mime = 'image/jpeg') => `data:${mime};base64,${bytes.toString('base64')}`;
let pictures = 0;
// A picture unlike the ones made before (random coarse squares from a seed).
function picture(seed = ++pictures, options) {
  const level = (x, y) => (((seed * 7919 + Math.floor(x / 8) * 131 + Math.floor(y / 8) * 523) ** 2) % 997) % 200 + 20;
  return dataUrl(jpeg(level, 64, 64, options));
}
const frameBody = (extra = {}) => ({ frame_no: 1, photo: picture(), live: true, ...extra });

// start, one photo, finish
async function taken(place, user = 'op', extra = {}) {
  const body = startBody(place, extra);
  await api.start(body, user);
  await api.frame(body.id, frameBody(), user);
  await api.finish(body.id, user);
  return body.id;
}

module.exports = { db, claims, refs, reading, photoStore, comments, checks, clock, NOW, at, audits, routes, app, userOf, insert, seedUsers, area, due, dueRow, row, call, api, newId, startBody, frameBody, jpeg, dataUrl, picture, taken };

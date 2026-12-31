// Taking a check (W16): routes, linked SOP confirm and relink. Every other package is its stub.
const test = require('node:test');
const assert = require('node:assert');
const db = require('../server/db');
const createCow = require('../server/sandboxCow');
const { requireAuth } = require('../server/auth');
const { forbidSystemAdmin } = require('../server/platform/guards');
const { logAudit } = require('../server/platform/audit');
const claims = require('../features/five-s/server/claims');
const refs = require('../features/five-s/server/refs');
const reading = require('../features/five-s/server/reading');
const photoStore = require('../server/photoStore');
const comments = require('../features/comments/server/comments');
const checks = require('../features/five-s/server/checks');

const routes = {};
const app = { get: (p, ...h) => { routes['GET ' + p] = h; }, post: (p, ...h) => { routes['POST ' + p] = h; } };
checks.register(app, { db, masterDb: db.masterDb, requireAuth, requireRole: () => null, forbidSystemAdmin, logAudit });

const insert = (table, row) => {
  const k = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${k.map(x => `"${x}"`).join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...k.map(x => row[x]));
};
const user = (username, role, lines = ['Line 1'], site = 'North', active = 1) =>
  insert('users', { username, password_hash: 'x', role, name: username, site, lines: JSON.stringify(lines), plants: JSON.stringify([site]), products: '["All"]', active });
const op = { username: 'op', role: 'Machine Operator' }, op2 = { username: 'op2', role: 'Machine Operator' }, far = { username: 'far', role: 'Machine Operator' };
const lead = { username: 'lead', role: 'Continuous Improvement Lead' }, boss = { username: 'boss', role: 'Admin' }, gone = { username: 'gone', role: 'Supervisor' };
user('op', op.role); user('op2', op2.role); user('far', far.role, ['Line 9']); user('lead', lead.role); user('boss', boss.role); user('gone', gone.role, ['Line 1'], 'North', 0);

let areaNo = 0;
function area(extra = {}) {
  areaNo++;
  const r = insert('five_s_places', { place_id: 'PL-' + areaNo, name: 'Area ' + areaNo, site: 'North', line: 'Line 1', active: 1, mode: 'trial', code: 'A-' + areaNo, ...extra });
  return db.prepare('SELECT * FROM five_s_places WHERE id = ?').get(r.lastInsertRowid);
}
refs.state.version = { id: 'v1', version_no: 1, main_photo_id: 'ph1', photos: [], components: [], zones: [] };

// A tiny grey baseline JPEG: one value for each 8x8 block.
function jpeg(blocksWide, blocksHigh, value, note = '') {
  const seg = (m, body) => Buffer.concat([Buffer.from([0xff, m, (body.length + 2) >> 8, (body.length + 2) & 255]), Buffer.from(body)]);
  let bits = '', prev = 0;
  for (let y = 0; y < blocksHigh; y++) {
    for (let x = 0; x < blocksWide; x++) {
      const dc = (value(x, y) - 128) * 8, d = dc - prev; prev = dc;
      const n = d === 0 ? 0 : Math.abs(d).toString(2).length;
      bits += n.toString(2).padStart(4, '0');
      if (n) bits += (d > 0 ? d : d + (1 << n) - 1).toString(2).padStart(n, '0');
      bits += '0';
    }
  }
  while (bits.length % 8) bits += '1';
  const data = [];
  for (let i = 0; i < bits.length; i += 8) { const b = parseInt(bits.slice(i, i + 8), 2); data.push(b); if (b === 0xff) data.push(0); }
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xfe, [...Buffer.from(note)]), seg(0xdb, [0, ...Array(64).fill(1)]),
    seg(0xc0, [8, 0, blocksHigh * 8, 0, blocksWide * 8, 1, 1, 0x11, 0]),
    seg(0xc4, [0, 0, 0, 0, 12, ...Array(12).fill(0), ...Array.from({ length: 12 }, (_, i) => i)]),
    seg(0xc4, [0x10, 1, ...Array(15).fill(0), 0]),
    seg(0xda, [1, 1, 0, 0, 63, 0]), Buffer.from(data), Buffer.from([0xff, 0xd9])]);
  return 'data:image/jpeg;base64,' + bytes.toString('base64');
}
let seed = 1;
const picture = () => { let s = seed++ * 7919; const v = Array.from({ length: 256 }, () => (s = (s * 48271) % 2147483647) % 256); return jpeg(16, 16, (x, y) => v[y * 16 + x]); };

async function call(route, who, { params = {}, body = {}, query = {} } = {}) {
  const req = { user: who && { ...who }, params, body, query, headers: {} };
  const res = { code: 200, headers: {}, status(c) { this.code = c; return this; }, json(o) { this.body = o; this.done(); }, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.bytes = b; this.done(); } };
  const finished = new Promise(r => { res.done = r; });
  const chain = routes[route];
  const step = i => chain[i](req, res, () => step(i + 1));
  step(0);
  await finished;
  return res;
}
let n = 0;
const newId = () => 'check-id-' + String(++n).padStart(4, '0');
const start = (who, a, extra = {}) => call('POST /api/5s/checks/start', who, { body: { id: newId(), area_id: a.id, type: 'any_time', media: 'photo', ...extra } });
const frame = (who, id, photo = picture(), extra = {}) => call('POST /api/5s/checks/:id/frames', who, { params: { id }, body: { frame_no: 1, photo, live: true, ...extra } });
const finish = (who, id) => call('POST /api/5s/checks/:id/finish', who, { params: { id } });
const get = (who, id) => call('GET /api/5s/checks/:id', who, { params: { id } });
const row = id => db.prepare('SELECT * FROM five_s_checks WHERE check_id = ?').get(id);
const at = min => new Date(Date.now() + min * 60000).toISOString();
function due(a, rule = {}, extra = {}) {
  const id = 'due-' + newId();
  insert('five_s_schedule_rules', { id: 'r-' + id, place_id: String(a.id), trigger: 'time', media: 'either', source: 'any', ...rule });
  insert('five_s_due', { id, place_id: String(a.id), rule_id: 'r-' + id, product: '', reason: 'schedule', opens_at: at(-10), due_at: at(5), grace_until: at(20), state: 'open', slot_key: id, ...extra });
  return () => db.prepare('SELECT * FROM five_s_due WHERE id = ?').get(id);
}

test('start: input, area, label code with Arabic digits, rights and layout', async () => {
  const a = area(), classic = area({ mode: 'setup' });
  for (const [extra, field] of [[{ id: 'short' }, 'id'], [{ type: 'final' }, 'type'], [{ media: 'audio' }, 'media']]) {
    const r = await start(op, a, extra);
    assert.deepStrictEqual([r.code, r.body.field], [400, field]);
  }
  assert.strictEqual((await start(op, { id: 999999 })).code, 404);
  for (const who of [boss, far, gone]) assert.strictEqual((await start(who, a)).code, 403);
  assert.strictEqual((await start(op, classic)).code, 409);
  const code = 'a-' + String(a.id).replace(/\d/g, d => String.fromCharCode(0x660 + +d));
  db.prepare("UPDATE five_s_places SET code = ?, safety_note = 'gloves' WHERE id = ?").run('A-' + a.id, a.id);
  const r = await start(op, a, { area_id: undefined, code });
  assert.strictEqual(r.code, 200);
  assert.strictEqual(r.body.safety_note, 'gloves');
  assert.deepStrictEqual([r.body.check.area_id, r.body.check.status, r.body.check.live], [a.id, 'started', false]);
  assert.strictEqual(r.body.reference_url, `/api/5s/checks/${r.body.check.id}/reference`);
  const version = refs.state.version;
  refs.state.version = null;
  assert.strictEqual((await start(op, a)).code, 409);
  insert('five_s_area_products', { id: 'ap-' + a.id, place_id: String(a.id), product: 'P1', active: 1 });
  assert.strictEqual((await start(op, a)).body.field, 'product');
  refs.state.version = version;
  assert.strictEqual((await start(op, a, { product: 'P2' })).body.field, 'product');
  insert('changeover_runs', { co_id: 'co-' + a.id, site: 'North', line: 'Line 1', to_product: 'P1', ended_at: at(-1) });
  assert.strictEqual((await start(op, a)).body.check.product, 'P1');
});

test('start: the same id is the same check; another id cancels the unfinished one', async () => {
  const a = area();
  const first = await start(op, a), id = first.body.check.id;
  assert.deepStrictEqual((await start(op, a, { id })).body.check, first.body.check);
  assert.strictEqual((await start(op2, a, { id })).code, 403);
  assert.strictEqual((await start(op, area(), { id })).code, 403);
  const second = await start(op, a);
  assert.strictEqual(row(id).status, 'cancelled');
  assert.strictEqual(row(second.body.check.id).status, 'started');
  assert.strictEqual((await frame(op, id)).body.code, 'cancelled');
  assert.strictEqual((await finish(op, id)).body.code, 'cancelled');
  assert.strictEqual(comments.readers.five_s_check({ user: op }, id), null);
  assert.strictEqual(comments.readers.five_s_check({ user: op }, second.body.check.id).line, 'Line 1');
  assert.strictEqual(comments.readers.five_s_check({ user: far }, second.body.check.id), null);
});

test('two different starts at once leave one unfinished check; a lost claim is retried', async () => {
  const a = area(), run = claims.run;
  let other = null;
  claims.run = async (target, batch) => {
    claims.run = run;
    other = (await start(op, a)).body.check.id; // the other server wins while this batch is on its way
    return run(target, batch);
  };
  const mine = await start(op, a);
  assert.strictEqual(mine.code, 200);
  assert.strictEqual(row(other).status, 'cancelled');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM five_s_checks WHERE place_id = ? AND status = 'started'").get(a.place_id).c, 1);
});

test('frames: numbers, repeats, copied and bad files, rights', async () => {
  const a = area(), id = (await start(op, a)).body.check.id, photo = picture();
  assert.strictEqual((await frame(op, id, photo, { frame_no: 2 })).code, 400);
  assert.strictEqual((await frame(op, id, 'data:image/png;base64,AAAA')).body.field, 'photo');
  assert.strictEqual((await frame(op2, id)).code, 403);
  assert.deepStrictEqual((await frame(op, id, photo)).body, { ok: true, near_duplicate: false });
  assert.strictEqual((await frame(op, id, photo)).code, 200);
  assert.strictEqual((await frame(op, id)).code, 409);
  const other = (await start(op2, a)).body.check.id;
  assert.strictEqual((await frame(op2, other, photo)).body.code, 'copied');
  const ref = picture();
  insert('five_s_ref_photos', { id: 'ref-1', sha256: require('crypto').createHash('sha256').update(Buffer.from(ref.split(',')[1], 'base64')).digest('hex') });
  assert.strictEqual((await frame(op2, other, ref)).body.code, 'copied');
  assert.strictEqual(row(id).live, 1);
});

test('frames: near-identical pictures are marked, clearly different ones are not', async () => {
  const a = area(), base = (x, y) => (x * 13 + y * 29) % 200 + 20;
  const send = async (who, photo) => { const id = (await start(who, a)).body.check.id; const r = await frame(who, id, photo); return { id, near: r.body.near_duplicate }; };
  assert.strictEqual((await send(op, jpeg(16, 16, base))).near, false);
  const same = await send(op2, jpeg(16, 16, base, 'other metadata'));
  assert.strictEqual(same.near, true);
  assert.strictEqual((await send(op2, jpeg(16, 16, (x, y) => base(x, y) + 2))).near, true);
  assert.strictEqual((await send(op2, jpeg(16, 16, (x, y) => 255 - base(x, y)))).near, false);
  assert.strictEqual((await send(op2, jpeg(16, 16, () => 30))).near, false);
  assert.strictEqual((await send(op2, jpeg(16, 16, () => 220))).near, false);
  assert.strictEqual((await finish(op2, same.id)).code, 409);
});

test('frames: a crafted JPEG cannot hold the server', async () => {
  const seg = (m, body) => Buffer.concat([Buffer.from([0xff, m, (body.length + 2) >> 8, (body.length + 2) & 255]), Buffer.from(body)]);
  const file = part => Buffer.concat([Buffer.from([0xff, 0xd8]), ...Array(Math.floor((1024 * 1024) / part.length)).fill(part)]);
  const crafted = [
    file(seg(0xc4, [0, ...Array(16).fill(255)])), // 4080 codes claimed by a segment that holds none
    file(seg(0xc4, [0, ...Array(15).fill(0), 255, ...Array(255).fill(1)])), // table after table, each within its segment
    file(seg(0xc4, Array(65000).fill(0))), // thousands of empty tables in one segment
    file(seg(0xfe, [])), // endless segments
  ];
  const a = area();
  for (const bytes of crafted) {
    const id = (await start(op, a)).body.check.id, began = Date.now();
    const r = await frame(op, id, 'data:image/jpeg;base64,' + bytes.toString('base64'));
    assert.deepStrictEqual(r.body, { ok: true, near_duplicate: false });
    assert.strictEqual(db.prepare('SELECT phash FROM five_s_check_frames WHERE check_id = ?').get(id).phash, null);
    assert.ok(Date.now() - began < 2000, `took ${Date.now() - began} ms`);
  }
});

// Runs `change` after the request has read and before its first batch.
function between(change) {
  const run = claims.run;
  claims.run = async (target, batch) => {
    claims.run = run;
    await change();
    return run(target, batch);
  };
}
const switchOff = (a, set) => () => db.prepare(`UPDATE five_s_places SET ${set} WHERE id = ?`).run(a.id);

test('an area switched off between the read and the batch keeps its due check open', async () => {
  for (const set of ["mode = 'setup'", 'active = 0']) {
    const a = area(), read = due(a), id = (await start(op, a)).body.check.id;
    await frame(op, id);
    between(switchOff(a, set));
    const done = await finish(op, id);
    assert.deepStrictEqual([done.code, done.body.check.status], [200, 'pending']);
    assert.deepStrictEqual([read().state, row(id).due_id], ['open', null]);

    const b = area(), readB = due(b), files = photoStore.files.size;
    between(switchOff(b, set));
    await assert.rejects(confirm(b, picture(), 'X' + b.id), { status: 409 });
    assert.strictEqual(readB().state, 'open');
    assert.strictEqual(photoStore.files.size, files);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM five_s_checks WHERE place_id = ?').get(b.place_id).c, 0);
  }
});

test('a file frame that arrives while finishing does not end a live-only due check', async () => {
  const a = area(), read = due(a, { source: 'live' }), id = (await start(op, a, { media: 'video' })).body.check.id;
  for (const no of [1, 2, 3]) await frame(op, id, picture(), { frame_no: no });
  const rule = source => db.prepare('UPDATE five_s_schedule_rules SET source = ? WHERE id = ?').run(source, read().rule_id);
  between(async () => {
    rule('any'); // the frame is accepted as a file and marks the check file_unblocked
    assert.strictEqual((await frame(op, id, picture(), { frame_no: 4, live: false })).code, 200);
    rule('live');
  });
  assert.strictEqual((await finish(op, id)).body.check.status, 'pending');
  assert.deepStrictEqual([read().state, row(id).due_id], ['open', null]);
});

test('live only: a file is refused unless the camera is blocked, and then does not end a live-only due check', async () => {
  const a = area(), read = due(a, { source: 'live' });
  const id = (await start(op, a)).body.check.id;
  assert.strictEqual((await frame(op, id, picture(), { live: false })).body.code, 'live_only');
  assert.strictEqual((await frame(op, id, picture(), { live: false, camera_blocked: true })).code, 200);
  assert.strictEqual(row(id).live, 0);
  assert.strictEqual((await finish(op, id)).body.check.status, 'pending');
  assert.strictEqual(read().state, 'done');
  const read2 = due(a, { source: 'live' }), id2 = (await start(op, a)).body.check.id;
  db.prepare("UPDATE five_s_schedule_rules SET source = 'any' WHERE id = ?").run(read2().rule_id);
  await frame(op, id2, picture(), { live: false });
  db.prepare("UPDATE five_s_schedule_rules SET source = 'live' WHERE id = ?").run(read2().rule_id);
  await finish(op, id2);
  assert.strictEqual(read2().state, 'open');
  assert.strictEqual(row(id2).due_id, null);
});

test('finish ends the due check once; shift end window; video needs three frames', async () => {
  const a = area(), read = due(a, { trigger: 'shift_end', media: 'video' });
  assert.strictEqual((await start(op, a)).body.field, 'media');
  const s = await start(op, a, { media: 'video' }), id = s.body.check.id;
  assert.strictEqual(s.body.check.type, 'end_of_shift');
  assert.strictEqual(read().state, 'open');
  await frame(op, id, picture()); await frame(op, id, picture(), { frame_no: 2 });
  assert.strictEqual((await finish(op, id)).code, 409);
  await frame(op, id, picture(), { frame_no: 3 });
  const done = await finish(op, id);
  assert.deepStrictEqual([done.body.check.status, done.body.check.type], ['pending', 'end_of_shift']);
  assert.deepStrictEqual([read().state, read().check_id], ['done', id]);
  assert.strictEqual(row(id).due_id, read().id);
  assert.deepStrictEqual((await finish(op, id)).body, done.body);
  const trail = db.prepare("SELECT * FROM audit_trail WHERE record_id = ? AND table_name = 'five_s_checks'").all(id);
  assert.ok(trail.length >= 2);
  for (const t of trail) assert.ok(t.changed_by === op.role && !/"op"/.test(t.previous_state + t.new_state));
});

test('failed claim or storage saves nothing and answers 503', async () => {
  const a = area();
  claims.state.down = true;
  const id = newId();
  assert.strictEqual((await start(op, a, { id })).code, 503);
  assert.strictEqual(row(id), undefined);
  claims.state.down = false;
  await start(op, a, { id });
  const files = photoStore.files.size;
  claims.state.down = true;
  assert.strictEqual((await frame(op, id)).code, 503);
  assert.strictEqual(photoStore.files.size, files);
  claims.state.down = false;
  const save = photoStore.save;
  photoStore.save = async () => { throw new Error('down'); };
  assert.strictEqual((await frame(op, id)).code, 503);
  photoStore.save = save;
  await frame(op, id);
  claims.state.down = true;
  assert.strictEqual((await finish(op, id)).code, 503);
  claims.state.down = false;
  assert.strictEqual(row(id).status, 'started');
  assert.strictEqual((await finish(op, id)).code, 200);
});

test('read and GET: result, findings, photo and reference bytes, scope', async () => {
  const a = area(), id = (await start(op, a)).body.check.id, photo = picture();
  const read = who => call('POST /api/5s/checks/:id/read', who, { params: { id } });
  assert.strictEqual((await read(lead)).code, 409);
  await frame(op, id, photo); await finish(op, id);
  assert.strictEqual((await read(lead)).code, 200);
  assert.strictEqual(reading.calls.at(-1).checkId, id);
  insert('five_s_components', { id: 'c1', version_id: 'v1', comp_key: 'k1', place_no: 1, name_en: 'Broom', name_ar: 'B', x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
  db.prepare("UPDATE five_s_checks SET quality_json = ?, result = 'fail', case_id = 'case-1' WHERE check_id = ?")
    .run(JSON.stringify({ findings: [{ comp_key: 'k1', kind: 'missing' }, { comp_key: 'z', kind: 'extra', near: 1 }], extras: [{ description: 'a cup' }], quality: { ok: true }, near_duplicate: true }), id);
  const r = await get(lead, id);
  assert.deepStrictEqual(r.body.check.quality, { ok: true, near_duplicate: true });
  assert.deepStrictEqual(r.body.findings.map(f => [f.place_no, f.name_en, f.name_ar, f.x]), [[1, 'Broom', 'B', 0.1], [1, 'a cup', '', 0.1]]);
  assert.deepStrictEqual([r.body.case_id, r.body.photo, r.body.check.result], ['case-1', `/api/5s/checks/${id}/photo`, 'fail']);
  const bytes = await call('GET /api/5s/checks/:id/photo', op, { params: { id }, query: { frame: '1' } });
  assert.strictEqual(bytes.headers['Content-Type'], 'image/jpeg');
  assert.strictEqual(bytes.bytes.toString('base64'), photo.split(',')[1]);
  insert('five_s_ref_versions', { id: 'v1', place_id: String(a.id), main_photo_id: 'ph1' });
  insert('five_s_ref_photos', { id: 'ph1', version_id: 'v1', ref: 'main', mime: 'image/jpeg', sha256: 'none' });
  photoStore.files.set('main', photo);
  const main = await call('GET /api/5s/checks/:id/reference', op, { params: { id } });
  assert.strictEqual(main.bytes.toString('base64'), photo.split(',')[1]);
  for (const who of [far, boss, gone]) assert.strictEqual((await get(who, id)).code, 404);
  assert.strictEqual((await get(op, 'no-such-check')).code, 404);
});

const confirm = (a, photo, logId, sop = {}, who = op, body = { live: true }) =>
  checks.placeCheck({ user: who, body }, { area: a, sop: { sop_id: 'S1', title: 'Clean', ...sop }, logId, user: who, photo });
const sopRow = logId => insert('sop_compliance_logs', { log_id: logId, sop_id: 'S1', line: 'Line 1', process_type: 'x', title: 'Clean', assigned_role: 'x', operator_id: 'op', status: 'Completed' });

test('linked confirm: finished check, due ended, lost answer, another area, copied', async () => {
  const a = area(), b = area(), read = due(a, {}, { reason: 'product_change' }), photo = picture(), win = { window_start: at(-5) };
  const { check_id } = await confirm(a, photo, 'L1', win);
  const c = row(check_id);
  assert.deepStrictEqual([c.status, c.engine, c.check_type, c.log_id, c.sop_title, c.live], ['pending', 'places', 'product_change', 'L1', 'Clean', 1]);
  assert.strictEqual(read().check_id, check_id);
  assert.strictEqual((await confirm(a, photo, 'L2', win)).check_id, check_id);
  assert.notStrictEqual((await confirm(b, photo, 'L1', win)).check_id, check_id);
  await assert.rejects(confirm(a, photo, 'L3', { window_start: at(60) }), { status: 409 });
  await assert.rejects(confirm(a, photo, 'L3', win, op2), { status: 409 });
  await assert.rejects(confirm(area({ mode: 'classic' }), picture(), 'L4'), { status: 409 });
  claims.state.down = true;
  await assert.rejects(confirm(a, picture(), 'L5'), { status: 503 });
  claims.state.down = false;
  const plain = row((await confirm(area(), picture(), 'L6', {}, op, {})).check_id);
  assert.deepStrictEqual([plain.check_type, plain.live], ['any_time', 0]);
});

test('relink: the number really written, superseded checks, a repeat', async () => {
  const a = area(), win = { window_start: at(-5) }, req = { user: op };
  const lostWrite = (await confirm(a, picture(), 'W1', win)).check_id;
  const otherNumber = (await confirm(a, picture(), 'W2', {}, op2)).check_id;
  const next = (await confirm(a, picture(), 'W2', win)).check_id;
  sopRow('W3');
  claims.state.down = true;
  await assert.rejects(checks.relinkCheck(req, next, 'W3'), { status: 503 });
  claims.state.down = false;
  await checks.relinkCheck(req, next, 'W3');
  await checks.relinkCheck(req, next, 'W3');
  assert.strictEqual(row(next).log_id, 'W3');
  assert.strictEqual(row(lostWrite).superseded_by, next);
  assert.strictEqual(row(otherNumber).superseded_by, null);
  await checks.relinkCheck(req, lostWrite, 'W9');
  assert.strictEqual(row(lostWrite).log_id, 'W1');
  const same = (await confirm(a, picture(), 'W3', { window_start: at(-4) })).check_id;
  await checks.relinkCheck(req, same, 'W3');
  assert.strictEqual(row(next).superseded_by, same);
});

test('every input has a limit and is refused before any work', async () => {
  const a = area(), big = String.fromCharCode(0x661).repeat(4 * 1024 * 1024), list = Array(100000).fill(1);
  const quick = async (what, ask) => {
    const began = Date.now(), r = await ask();
    assert.ok(Date.now() - began < 500, `${what} took ${Date.now() - began} ms`);
    return r;
  };
  const refused = async (extra, field, code = 400) => {
    const r = await quick(field, () => start(op, a, extra));
    assert.deepStrictEqual([r.code, r.body.field], [code, field]);
    assert.ok(JSON.stringify(r.body).length < 300);
  };
  await refused({ area_id: undefined, code: big }, 'code');
  await refused({ area_id: undefined, code: 'x'.repeat(65) }, 'code');
  await refused({ area_id: undefined, code: ' '.repeat(64) }, 'area_id');
  await refused({ area_id: undefined, code: ['A-1'] }, 'area_id');
  for (const v of [big, list, { a: 1 }, true]) await refused({ area_id: v }, 'area_id');
  for (const v of [big, list]) { await refused({ id: v }, 'id'); await refused({ type: v }, 'type'); await refused({ media: v }, 'media'); await refused({ product: v }, 'product'); }
  await refused({ product: 'p'.repeat(201) }, 'product');

  // A code of exactly the limit still finds its area.
  const longCode = area({ code: 'C'.repeat(64) });
  assert.strictEqual((await start(op, a, { area_id: undefined, code: 'c'.repeat(64) })).body.check.area_id, longCode.id);

  const id = (await start(op, a)).body.check.id;
  for (const v of [big, list, [1], true, null, '']) {
    const r = await quick('frame_no', () => frame(op, id, picture(), { frame_no: v }));
    assert.deepStrictEqual([r.code, r.body.field], [400, 'frame_no']);
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8 * 1024 * 1024 - 7)]);
  const url = bytes => 'data:image/png;base64,' + bytes.toString('base64');
  for (const v of [big, list, null, url(png), url(png.subarray(0, 30)) + '=AAA', 'data:image/png;base64,' + 'A'.repeat(20 * 1024 * 1024)]) {
    const r = await quick('photo', () => frame(op, id, v));
    assert.deepStrictEqual([r.code, r.body.field], [400, 'photo']);
  }
  assert.strictEqual((await frame(op, id, url(png.subarray(0, 8 * 1024 * 1024)))).code, 200); // exactly 8 MB

  const long = 'i'.repeat(101);
  assert.strictEqual((await frame(op, long)).code, 404);
  assert.strictEqual((await finish(op, long)).code, 404);
  assert.strictEqual((await get(op, long)).code, 404);
  assert.strictEqual(comments.readers.five_s_check({ user: op }, long), null);
  assert.strictEqual(comments.readers.five_s_check({ user: op }, [id]), null);
  for (const v of [big, list, ['1']]) assert.strictEqual((await call('GET /api/5s/checks/:id/photo', op, { params: { id }, query: { frame: v } })).code, 404);
});

test('linked confirm and relink: limits', async () => {
  const a = area(), long = 'w'.repeat(1024 * 1024);
  for (const [sop, log, field] of [[{ sop_id: long }, 'M1', 'sop_id'], [{ window_start: long }, 'M1', 'window_start'], [{}, long, 'log_id'], [{}, { a: 1 }, 'log_id']]) {
    await assert.rejects(confirm(a, picture(), log, sop), e => e.status === 400 && e.extra.field === field);
  }
  const { check_id } = await confirm(a, picture(), 'M1', { title: long, frequency_value: 1e300, product: long });
  const c = row(check_id);
  assert.deepStrictEqual([c.sop_title.length, c.product, JSON.parse(c.quality_json).window_min], [500, '', 527040]);
  await assert.rejects(checks.relinkCheck({ user: op }, check_id, long), { status: 400 });
  await assert.rejects(checks.relinkCheck({ user: op }, long, 'M2'), { status: 400 });
  assert.strictEqual(row(check_id).log_id, 'M1');
});

test('relink: thousands of earlier checks are all superseded in one batch, and other requests run meanwhile', async () => {
  const a = area(), { check_id } = await confirm(a, picture(), 'T1', { frequency_value: 60000 }), count = 3000;
  const old = (id, extra) => insert('five_s_checks', { check_id: id, place_id: a.place_id, submitted_by: 'op', sop_id: 'S1', submitted_at: at(-1), log_id: 'lost', ...extra });
  db.transaction(() => {
    for (let i = 0; i < count; i++) old('many' + i, i % 2 ? { log_id: 'lost' + i } : { log_id: 'T2', submitted_by: 'op2' }); // failed writes, and the same number
    old('many-early', { submitted_at: at(-60001) }); old('many-other', { sop_id: 'S2' });
  })();
  const run = claims.run;
  let batches = 0, ticks = 0, on = true;
  claims.run = (target, batch) => { batches++; return run(target, batch); };
  const tick = () => { ticks++; if (on) setImmediate(tick); };
  setImmediate(tick);
  await checks.relinkCheck({ user: op }, check_id, 'T2');
  on = false;
  claims.run = run;
  assert.ok(ticks > 10, `other requests ran ${ticks} times`);
  assert.strictEqual(batches, 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM five_s_checks WHERE superseded_by = ?').get(check_id).c, count);
  assert.deepStrictEqual([row(check_id).log_id, row(check_id).superseded_by, row('many-early').superseded_by, row('many-other').superseded_by], ['T2', null, null, null]);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM audit_trail WHERE record_id LIKE 'many%' AND new_state LIKE ?").get(`%"superseded_by":"${check_id}"%`).c, count);
});

test('findings: thousands of findings and components are answered at once', async () => {
  const a = area(), id = (await start(op, a)).body.check.id, count = 5000;
  await frame(op, id); await finish(op, id);
  db.transaction(() => { for (let i = 0; i < count; i++) insert('five_s_components', { id: 'big' + i, version_id: 'v-big', comp_key: 'k' + i, place_no: i, name_en: 'N' + i }); })();
  const findings = Array.from({ length: count }, (_, i) => (i % 2 ? { comp_key: 'k' + i, kind: 'missing' } : { comp_key: 'x', kind: 'extra', near: i }));
  db.prepare('UPDATE five_s_checks SET version_id = ?, quality_json = ? WHERE check_id = ?').run('v-big', JSON.stringify({ findings: [null, ...findings], extras: [{ description: 'd'.repeat(5000) }] }), id);
  const began = Date.now(), r = await get(op, id);
  assert.ok(Date.now() - began < 1000, `took ${Date.now() - began} ms`);
  assert.strictEqual(r.body.findings.length, count);
  assert.deepStrictEqual([r.body.findings[0].name_en.length, r.body.findings[4998].place_no, r.body.findings[4999].name_en], [500, 4998, 'N4999']);
});

test('the scan of a large JPEG lets other requests run and is read once for a retry', async () => {
  const a = area(), id = (await start(op, a)).body.check.id;
  // 9984 x 9984 pixels of flat blocks: the header is that of a small picture with another size.
  const small = Buffer.from(jpeg(16, 16, () => 128).split(',')[1], 'base64'), size = small.indexOf(Buffer.from([0xff, 0xc0])) + 5;
  small.writeUInt16BE(9984, size); small.writeUInt16BE(9984, size + 2);
  const scan = small.indexOf(Buffer.from([0xff, 0xda])) + 10;
  const bytes = Buffer.concat([small.subarray(0, scan), Buffer.alloc(1248 * 1248)]);
  let ticks = 0, on = true;
  const tick = () => { ticks++; if (on) setImmediate(tick); };
  setImmediate(tick);
  let seen = 0;
  between(() => { seen = ticks; db.prepare("UPDATE five_s_checks SET quality_json = '{\"started_at\":\"x\"}' WHERE check_id = ?").run(id); });
  const r = await frame(op, id, 'data:image/jpeg;base64,' + bytes.toString('base64'));
  on = false;
  assert.deepStrictEqual(r.body, { ok: true, near_duplicate: false });
  assert.ok(seen > 1, 'nothing else ran during the scan');
  assert.strictEqual(db.prepare('SELECT phash FROM five_s_check_frames WHERE check_id = ?').get(id).phash, '80'.repeat(256));
});

const trailOf = id => db.prepare("SELECT * FROM audit_trail WHERE record_id = ? AND table_name = 'five_s_checks' ORDER BY id").all(id).map(t => [JSON.parse(t.previous_state), JSON.parse(t.new_state)]);
test('audit: a frame that only marks the check shows the mark; one that changes nothing adds no line', async () => {
  const a = area(), id = (await start(op, a, { media: 'video' })).body.check.id;
  await frame(op, id, picture(), { live: false, camera_blocked: true });
  await frame(op, id, picture(), { frame_no: 2, live: false });
  let [before, after] = trailOf(id).at(-1);
  assert.deepStrictEqual([before.live, after.live, before.file_unblocked, after.file_unblocked], [0, 0, false, true]);
  const lines = trailOf(id).length;
  await frame(op, id, picture(), { frame_no: 3, live: false });
  assert.strictEqual(trailOf(id).length, lines);

  const twin = jpeg(16, 16, (x, y) => (x * 7 + y * 11) % 200 + 20), again = jpeg(16, 16, (x, y) => (x * 7 + y * 11) % 200 + 20, 'again');
  await frame(op, id, twin, { frame_no: 4 });
  const other = (await start(op2, a, { media: 'video' })).body.check.id;
  await frame(op2, other, picture());
  assert.strictEqual((await frame(op2, other, again, { frame_no: 2 })).body.near_duplicate, true);
  [before, after] = trailOf(other).at(-1);
  assert.deepStrictEqual([before.live, after.live, before.near_duplicate, after.near_duplicate], [1, 1, false, true]);
});

test('finish: a final check stays final in a shift end window', async () => {
  const a = area(), read = due(a, { trigger: 'shift_end' }), id = (await start(op, a)).body.check.id;
  db.prepare("UPDATE five_s_checks SET check_type = 'final' WHERE check_id = ?").run(id);
  await frame(op, id);
  assert.strictEqual((await finish(op, id)).body.check.type, 'final');
  assert.deepStrictEqual([read().state, read().check_id, row(id).due_id], ['done', id, read().id]);
});

test('linked confirm works when register has not run', async () => {
  const file = require.resolve('../features/five-s/server/checks'), registered = require.cache[file];
  delete require.cache[file];
  const fresh = require(file);
  require.cache[file] = registered;
  assert.notStrictEqual(fresh, checks);
  const a = area(), read = due(a);
  const { check_id } = await fresh.placeCheck({ user: op, body: { live: true } }, { area: a, sop: { sop_id: 'S1', title: 'Clean' }, logId: 'N1', user: op, photo: picture() });
  assert.deepStrictEqual([row(check_id).status, row(check_id).check_type, read().check_id], ['pending', 'planned', check_id]);
  assert.strictEqual(trailOf(check_id).length, 1);
  await fresh.relinkCheck({ user: op }, check_id, 'N2');
  assert.strictEqual(row(check_id).log_id, 'N2');
});

test('the current product is that of the newest ended changeover of the line and plant', async () => {
  const a = area({ line: 'Line 7 - Packing' }), who = { username: 'op7', role: 'Machine Operator' };
  user('op7', who.role, ['Line 7']);
  for (const p of ['P1', 'P2', 'P3']) insert('five_s_area_products', { id: `ap-${p}-${a.id}`, place_id: String(a.id), product: p, active: 1 });
  const run = (id, site, line, product, ended) => insert('changeover_runs', { co_id: `co7-${id}`, site, line, to_product: product, ended_at: ended });
  const same = at(-2);
  run(1, 'North', 'line 7', 'P1', at(-3)); run(2, 'South', 'Line 7', 'P3', at(-1)); run(3, 'North', 'Line 70', 'P3', at(-1)); run(4, 'North', 'Line 7', 'P3', '');
  assert.strictEqual((await start(who, a)).body.check.product, 'P1');
  run(5, '', 'Line 7', 'P3', same); run(6, 'North', 'LINE 7 - x', 'P2', same);
  assert.strictEqual((await start(who, a)).body.check.product, 'P2');
});

test('a sandbox keeps its checks and claims to itself', async () => {
  const a = area(), cow = createCow(db.masterDb);
  cow.useLive('t1');
  await db.asyncLocalStorage.run({ db: cow.get('t1') }, async () => {
    const id = (await start(op, a)).body.check.id;
    assert.strictEqual((await frame(op, id)).code, 200);
    assert.strictEqual((await finish(op, id)).body.check.status, 'pending');
    assert.strictEqual(row(id).status, 'pending');
    const linked = await confirm(a, picture(), 'SB1');
    await checks.relinkCheck({ user: op }, linked.check_id, 'SB2');
    assert.strictEqual(row(linked.check_id).log_id, 'SB2');
  });
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM five_s_checks WHERE place_id = ?').get(a.place_id).c, 0);
});

const test = require('node:test');
const assert = require('node:assert');
const t = require('./taking-helpers');
const { area, due, dueRow, row, picture, claims, checks, db, at } = t;
t.seedUsers();

const req = (body = {}) => ({ user: t.userOf('op'), body, headers: {}, params: {}, query: {} });
const place = (a, photo, { sop = {}, user = 'op', logId = 'LOG-1', body = { live: true } } = {}) =>
  checks.placeCheck(req(body), { area: a, sop: { sop_id: 'SOP-1', title: 'Tidy', window_start: at(-20), ...sop }, logId, user: t.userOf(user), photo });
const status = code => e => e.status === code;
const sopLog = (logId, extra = {}) => t.insert('sop_compliance_logs', { log_id: logId, sop_id: 'SOP-1', line: 'Line 1', process_type: 'x', title: 'Tidy', assigned_role: 'Machine Operator', operator_id: 'op', status: 'COMMITTED_ON_TIME', window_start: at(-20), ...extra });
const total = () => db.prepare('SELECT COUNT(*) n FROM five_s_checks').get().n;

test('a confirm stores a finished check with its frame and ends the due check', async () => {
  const a = area();
  const d = due(a);
  const { check_id } = await place(a, picture());
  const c = row(check_id);
  assert.deepStrictEqual([c.engine, c.status, c.media, c.sop_id, c.sop_title, c.log_id, c.live, c.check_type, c.due_id, c.submitted_by], ['places', 'pending', 'photo', 'SOP-1', 'Tidy', 'LOG-1', 1, 'planned', d, 'op']);
  assert.deepStrictEqual([dueRow(d).state, dueRow(d).check_id], ['done', check_id]);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM five_s_check_frames WHERE check_id = ?').get(check_id).n, 1);
});

test('the type follows the due check', async () => {
  const types = [];
  for (const make of [() => null, a => due(a, { reason: 'product_change' }), a => due(a, {}, { trigger: 'shift_end' }), a => due(a)]) {
    const a = area();
    make(a);
    types.push(row((await place(a, picture(), { body: {} })).check_id).check_type);
  }
  assert.deepStrictEqual(types, ['any_time', 'product_change', 'end_of_shift', 'planned']);
});

test('refused: not live, no layout, storage down; nothing is saved', async () => {
  const before = total();
  await assert.rejects(place(area({ mode: 'classic' }), picture()), status(409));
  await assert.rejects(place(area({ mode: 'setup' }), picture()), status(409));
  const keep = t.refs.state.version;
  t.refs.state.version = null;
  await assert.rejects(place(area(), picture()), status(409));
  t.refs.state.version = keep;
  const a = area({ mode: 'trial' });
  const d = due(a);
  const files = t.photoStore.files.size;
  claims.state.down = true;
  await assert.rejects(place(a, picture()), status(503));
  claims.state.down = false;
  const save = t.photoStore.save;
  t.photoStore.save = async () => { throw new Error('down'); };
  await assert.rejects(place(a, picture()), status(503));
  t.photoStore.save = save;
  assert.strictEqual(total(), before);
  assert.strictEqual(t.photoStore.files.size, files);
  assert.strictEqual(dueRow(d).state, 'open');
});

test('refused: an area switched off between the read and the claim; nothing is saved, the due row stays open', async () => {
  const run = claims.run;
  for (const change of [`mode = 'classic'`, 'active = 0']) {
    const a = area();
    const d = due(a);
    const before = total();
    const files = t.photoStore.files.size;
    let claimed = 0;
    claims.run = async (...args) => {
      if (++claimed === 1) db.prepare(`UPDATE five_s_places SET ${change} WHERE id = ?`).run(a.id);
      return run(...args);
    };
    try { await assert.rejects(place(a, picture()), status(409)); } finally { claims.run = run; }
    assert.strictEqual(claimed, 1);
    assert.strictEqual(total(), before);
    assert.strictEqual(t.photoStore.files.size, files);
    assert.deepStrictEqual([dueRow(d).state, dueRow(d).check_id], ['open', null]);
  }
});

test('the same confirm again returns the stored check, also from two servers; other reuse is refused', async () => {
  const a = area(), b = area();
  const photo = picture();
  const before = total();
  const [x, y] = await Promise.all([place(a, photo), place(a, photo)]);
  assert.strictEqual(x.check_id, y.check_id);
  assert.strictEqual(total(), before + 1);
  assert.strictEqual((await place(a, photo, { logId: 'LOG-2' })).check_id, x.check_id);
  const other = await place(b, photo);
  assert.notStrictEqual(other.check_id, x.check_id, 'another area in the same confirm');
  await assert.rejects(place(a, photo, { user: 'op2' }), status(409));
  await assert.rejects(place(a, photo, { sop: { sop_id: 'SOP-2' } }), status(409));
  await assert.rejects(place(a, photo, { sop: { window_start: at(-5) } }), e => e.status === 409 && e.extra.code === 'copied');
});

test('without window_start the window is frequency_value minutes, default 30', async () => {
  const a = area();
  const photo = picture();
  const first = await place(a, photo, { sop: { window_start: undefined } });
  t.clock.now += 29 * 60000;
  assert.strictEqual((await place(a, photo, { sop: { window_start: undefined } })).check_id, first.check_id);
  t.clock.now += 2 * 60000;
  await assert.rejects(place(a, photo, { sop: { window_start: undefined } }), status(409));
  assert.strictEqual((await place(a, photo, { sop: { window_start: undefined, frequency_value: 60 } })).check_id, first.check_id);
  t.clock.now = t.NOW;
});

test('a superseded check is not returned; a camera frame or a reference photo cannot be reused', async () => {
  const a = area();
  const photo = picture();
  const first = await place(a, photo);
  db.prepare(`UPDATE five_s_checks SET superseded_by = 'x' WHERE check_id = ?`).run(first.check_id);
  await assert.rejects(place(a, photo), status(409));
  const b = area();
  const body = t.startBody(b);
  await t.api.start(body);
  const frame = t.frameBody();
  await t.api.frame(body.id, frame);
  await assert.rejects(place(b, frame.photo), status(409));
  const ref = picture();
  t.insert('five_s_ref_photos', { id: 'sop-ref', sha256: require('crypto').createHash('sha256').update(Buffer.from(ref.split(',')[1], 'base64')).digest('hex') });
  await assert.rejects(place(b, ref), status(409));
});

test('a file that is not live does not end a live only due check', async () => {
  const a = area();
  const d = due(a, {}, { source: 'live' });
  const c = row((await place(a, picture(), { body: {} })).check_id);
  assert.deepStrictEqual([c.live, c.due_id], [0, null]);
  assert.strictEqual(dueRow(d).state, 'open');
  await place(a, picture(), { body: { live: true } });
  assert.strictEqual(dueRow(d).state, 'done');
});

test('relink gives the check the SOP number really written; a second time changes nothing', async () => {
  const a = area();
  const { check_id } = await place(a, picture(), { logId: 'L-planned' });
  sopLog('L-real');
  await checks.relinkCheck(req(), check_id, 'L-real');
  assert.strictEqual(row(check_id).log_id, 'L-real');
  t.audits.length = 0;
  await checks.relinkCheck(req(), check_id, 'L-real');
  await checks.relinkCheck(req(), 'no-such-check', 'L-real');
  assert.strictEqual(t.audits.length, 0);
});

test('relink supersedes others with the number and failed tries of the same window', async () => {
  const a = area(), b = area();
  sopLog('L-old-ok');
  const ok = await place(a, picture(), { logId: 'L-old-ok' });
  const failed = await place(a, picture(), { logId: 'L-failed' });
  const elsewhere = await place(b, picture(), { logId: 'L-new' });
  const otherPerson = await place(a, picture(), { logId: 'L-gone', user: 'op2' });
  const otherWindow = await place(a, picture(), { logId: 'L-gone2', sop: { window_start: at(-500) } });
  const same = await place(a, picture(), { logId: 'L-new', user: 'op2' });
  t.clock.now += 60000;
  const now = await place(a, picture(), { logId: 'L-new' });
  sopLog('L-new');
  claims.state.down = true;
  await assert.rejects(checks.relinkCheck(req(), now.check_id, 'L-new'), status(503));
  claims.state.down = false;
  await checks.relinkCheck(req(), now.check_id, 'L-new');
  t.clock.now = t.NOW;
  assert.strictEqual(row(failed.check_id).superseded_by, now.check_id);
  assert.strictEqual(row(same.check_id).superseded_by, now.check_id);
  for (const c of [ok, elsewhere, otherPerson, otherWindow, now]) assert.strictEqual(row(c.check_id).superseded_by, null);
  await checks.relinkCheck(req(), failed.check_id, 'L-other');
  assert.strictEqual(row(failed.check_id).log_id, 'L-failed', 'a superseded check is left alone');
});

test('relink also numbers a classic check', async () => {
  t.insert('five_s_checks', { check_id: 'classic-1', sop_id: 'SOP-1', log_id: 'C-planned', place_id: 'PL-classic', submitted_by: 'op', submitted_at: at(0), status: 'pending' });
  await checks.relinkCheck(req(), 'classic-1', 'C-real');
  assert.strictEqual(row('classic-1').log_id, 'C-real');
});

test('placeCheck works before register, with the shared database and audit', async () => {
  const path = require.resolve('../features/five-s/server/checks');
  const keep = require.cache[path];
  delete require.cache[path];
  const fresh = require(path);
  require.cache[path] = keep;
  const a = area();
  const { check_id } = await fresh.placeCheck(req({ live: true }), { area: a, sop: { sop_id: 'SOP-9', title: 'T' }, logId: 'N-1', user: t.userOf('op'), photo: picture() });
  assert.strictEqual(row(check_id).status, 'pending');
  assert.strictEqual(db.prepare('SELECT changed_by FROM audit_trail WHERE record_id = ?').get(check_id).changed_by, 'Machine Operator');
});

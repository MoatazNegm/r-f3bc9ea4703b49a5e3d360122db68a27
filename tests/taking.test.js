const test = require('node:test');
const assert = require('node:assert');
const t = require('./taking-helpers');
const { api, area, due, dueRow, row, startBody, frameBody, picture, claims, db, at } = t;
t.seedUsers();

const count = (sql, ...p) => db.prepare(sql).get(...p).n;
const checksOf = place => count('SELECT COUNT(*) n FROM five_s_checks WHERE place_id = ?', place.place_id);

test('routes are the seven of the contract, each behind both guards', () => {
  assert.deepStrictEqual(t.routes.map(r => `${r.method} ${r.path}`).sort(), [
    'get /api/5s/checks/:id', 'get /api/5s/checks/:id/photo', 'get /api/5s/checks/:id/reference',
    'post /api/5s/checks/:id/finish', 'post /api/5s/checks/:id/frames', 'post /api/5s/checks/:id/read', 'post /api/5s/checks/start']);
  assert.ok(t.routes.every(r => r.handlers.length === 3));
  assert.ok(t.comments.readers.five_s_check);
});

test('start: bad values, unknown area, code with Arabic digits', async () => {
  const a = area({ code: 'Bay-12', safety_note: 'Wear gloves' });
  for (const [body, field] of [[{ id: 'short' }, 'id'], [{ id: 'x'.repeat(65) }, 'id'], [{ id: 'bad id 123' }, 'id'], [{ type: 'final' }, 'type'], [{ media: 'audio' }, 'media']]) {
    const r = await api.start(startBody(a, body));
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.field, field);
  }
  assert.strictEqual((await api.start(startBody(a, { area_id: 999999 }))).status, 404);
  assert.strictEqual((await api.start(startBody(a, { area_id: undefined, code: 'nothing' }))).status, 404);
  const ok = await api.start(startBody(a, { area_id: undefined, code: 'bAY-\u0661\u0662' }));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.check.area_id, a.id);
  assert.strictEqual(ok.body.check.status, 'started');
  assert.strictEqual(ok.body.check.created_at, at(0));
  assert.strictEqual(ok.body.safety_note, 'Wear gloves');
  assert.strictEqual(ok.body.reference_url, `/api/5s/checks/${ok.body.check.id}/reference`);
  const stored = row(ok.body.check.id);
  assert.deepStrictEqual([stored.engine, stored.place_id, stored.site, stored.line, stored.submitted_by, stored.submitted_role], ['places', a.place_id, 'Plant A', 'Line 1', 'op', 'Machine Operator']);
});

test('rights: roles, scope, inactive user; GET answers 404 where a write answers 403', async () => {
  const a = area();
  for (const user of ['far', 'mgr', 'boss', 'gone']) assert.strictEqual((await api.start(startBody(a), user)).status, 403, user);
  assert.strictEqual((await api.start(startBody(a), null)).status, 401);
  for (const user of ['sup', 'ci', 'tech']) assert.strictEqual((await api.start(startBody(a), user)).status, 200, user);
  const body = startBody(a);
  await api.start(body);
  assert.strictEqual((await api.frame(body.id, frameBody(), 'sup')).status, 403);
  assert.strictEqual((await api.finish(body.id, 'sup')).status, 403);
  assert.strictEqual((await api.frame(body.id, frameBody(), 'far')).status, 403);
  for (const user of ['far', 'boss', 'mgr']) {
    assert.strictEqual((await api.get(body.id, user)).status, 404);
    assert.strictEqual((await api.photo(body.id, user)).status, 404);
    assert.strictEqual((await api.reference(body.id, user)).status, 404);
    assert.strictEqual((await api.read(body.id, user)).status, 403);
  }
  assert.strictEqual((await api.get(body.id, 'sup')).status, 200);
  assert.strictEqual((await api.get('no-such-check', 'op')).status, 404);
});

test('start: same id again, two servers at once, id of another person or area', async () => {
  const a = area(), b = area();
  const body = startBody(a);
  const [x, y] = await Promise.all([api.start(body), api.start(body)]);
  assert.deepStrictEqual([x.status, y.status], [200, 200]);
  assert.strictEqual(x.body.check.id, y.body.check.id);
  assert.strictEqual(checksOf(a), 1);
  t.clock.now += 60000;
  assert.strictEqual((await api.start(body)).body.check.created_at, at(0));
  t.clock.now = t.NOW;
  assert.strictEqual((await api.start(body, 'op2')).status, 403);
  assert.strictEqual((await api.start({ ...body, area_id: b.id })).status, 403);
});

test('start: a new id cancels the unfinished one; two at once leave one unfinished', async () => {
  const a = area();
  const first = startBody(a), other = startBody(a);
  await api.start(first);
  await api.start(other, 'op2');
  await api.frame(first.id, frameBody());
  const second = startBody(a);
  assert.strictEqual((await api.start(second)).status, 200);
  assert.strictEqual(row(first.id).status, 'cancelled');
  assert.strictEqual(row(other.id).status, 'started');
  assert.strictEqual((await api.frame(first.id, frameBody())).body.code, 'cancelled');
  const fin = await api.finish(first.id);
  assert.deepStrictEqual([fin.status, fin.body.code], [409, 'cancelled']);
  assert.strictEqual((await api.read(first.id)).body.code, 'cancelled');
  assert.strictEqual((await api.get(first.id)).body.check.status, 'cancelled');
  assert.strictEqual(t.comments.readers.five_s_check({ user: t.userOf('op') }, first.id), null);
  const both = [startBody(a), startBody(a)];
  await Promise.all(both.map(x => api.start(x)));
  assert.strictEqual(count(`SELECT COUNT(*) n FROM five_s_checks WHERE place_id = ? AND submitted_by = 'op' AND status = 'started'`, a.place_id), 1);
});

test('start: two different starts that both read before either is stored leave one unfinished', async () => {
  const run = claims.run;
  for (const before of [0, 1]) {
    const a = area();
    if (before) await api.start(startBody(a));
    const both = [startBody(a), startBody(a)];
    // the first two claims wait here until both have arrived; later ones (the retry) go straight on
    let arrived = 0, open;
    const gate = new Promise(resolve => { open = resolve; });
    claims.run = async (...args) => {
      if (++arrived === 2) open();
      await gate;
      return run(...args);
    };
    let out;
    try { out = await Promise.all(both.map(x => api.start(x))); } finally { claims.run = run; }
    assert.deepStrictEqual(out.map(r => r.status), [200, 200]);
    assert.strictEqual(arrived, 3, 'one start lost its claim and decided again');
    assert.deepStrictEqual(both.map(x => row(x.id).status).sort(), ['cancelled', 'started']);
    assert.strictEqual(count(`SELECT COUNT(*) n FROM five_s_checks WHERE place_id = ? AND status = 'started'`, a.place_id), 1);
    const lost = both.find(x => row(x.id).status === 'cancelled');
    assert.strictEqual((await api.frame(lost.id, frameBody())).body.code, 'cancelled');
  }
});

test('start: area not live, layout and product rules', async () => {
  for (const extra of [{ mode: 'classic' }, { mode: 'setup' }, { active: 0 }]) assert.strictEqual((await api.start(startBody(area(extra)))).status, 409);
  const trial = area({ mode: 'trial' });
  assert.strictEqual((await api.start(startBody(trial))).status, 200);
  const a = area();
  t.insert('five_s_area_products', { id: `p1-${a.id}`, place_id: a.place_id, product: 'SKU-A', active: 1 });
  t.insert('five_s_area_products', { id: `p2-${a.id}`, place_id: a.place_id, product: 'SKU-OLD', active: 0 });
  for (const product of ['SKU-X', 'SKU-OLD']) {
    const r = await api.start(startBody(a, { product }));
    assert.deepStrictEqual([r.status, r.body.field], [400, 'product']);
  }
  const keep = t.refs.state.version;
  t.refs.state.version = () => null;
  const none = await api.start(startBody(a));
  assert.deepStrictEqual([none.status, none.body.field], [400, 'product']);
  assert.strictEqual((await api.start(startBody(a, { product: 'SKU-A' }))).status, 409);
  assert.strictEqual((await api.start(startBody(area()))).status, 409);
  t.refs.state.version = keep;
  t.insert('changeover_runs', { co_id: `co1-${a.id}`, site: 'Plant A', line: 'Line 1', to_product: 'SKU-OTHER', ended_at: at(-600) });
  t.insert('changeover_runs', { co_id: `co2-${a.id}`, site: 'Plant A', line: 'Line 1', to_product: 'SKU-A', ended_at: at(-60) });
  const current = await api.start(startBody(a));
  assert.strictEqual(current.body.check.product, 'SKU-A');
  db.prepare(`DELETE FROM changeover_runs`).run();
});

test('start: due check chosen, media rule, shift end type, nothing changed on the due row', async () => {
  const a = area();
  const later = due(a, { due_at: at(20) }, {});
  const first = due(a, { due_at: at(5) }, { trigger: 'shift_end', media: 'video' });
  const wrong = await api.start(startBody(a));
  assert.deepStrictEqual([wrong.status, wrong.body.field], [409, 'media']);
  const r = await api.start(startBody(a, { media: 'video', type: 'any_time' }));
  assert.strictEqual(r.body.check.type, 'end_of_shift');
  assert.strictEqual(row(r.body.check.id).due_id, first);
  assert.strictEqual(dueRow(first).state, 'open');
  assert.strictEqual(dueRow(later).state, 'open');
});

test('frames: numbers and photo format', async () => {
  const a = area();
  const body = startBody(a);
  await api.start(body);
  for (const frame_no of [0, 2, 1.5, '1', undefined]) assert.strictEqual((await api.frame(body.id, frameBody({ frame_no }))).status, 400);
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
  for (const photo of [undefined, 'x', 'data:image/gif;base64,R0lGOD', t.dataUrl(png), t.dataUrl(Buffer.from('hello'), 'image/webp'),
    t.dataUrl(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8 * 1024 * 1024)]))]) {
    const r = await api.frame(body.id, frameBody({ photo }));
    assert.deepStrictEqual([r.status, r.body.field], [400, 'photo']);
  }
  const ok = await api.frame(body.id, frameBody({ photo: t.dataUrl(png, 'image/png') }));
  assert.deepStrictEqual(ok.body, { ok: true, near_duplicate: false });
  const video = startBody(a, { media: 'video' });
  await api.start(video);
  assert.strictEqual((await api.frame(video.id, frameBody({ frame_no: 5 }))).status, 200);
  assert.strictEqual((await api.frame(video.id, frameBody({ frame_no: 6 }))).status, 400);
});

test('frames: repeat, other file, after finish, two servers, copies and reference photos', async () => {
  const a = area(), b = area();
  const body = startBody(a);
  await api.start(body);
  const frame = frameBody();
  const [x, y] = await Promise.all([api.frame(body.id, frame), api.frame(body.id, frame)]);
  assert.deepStrictEqual([x.status, y.status], [200, 200]);
  assert.strictEqual(count('SELECT COUNT(*) n FROM five_s_check_frames WHERE check_id = ?', body.id), 1);
  const stored = db.prepare('SELECT ref FROM five_s_check_frames WHERE check_id = ?').get(body.id);
  assert.ok(t.photoStore.files.has(stored.ref), 'the stored file stays');
  assert.strictEqual([...t.photoStore.files.keys()].filter(k => k.includes(body.id)).length, 1, 'the other file is removed');
  assert.strictEqual((await api.frame(body.id, frameBody())).status, 409);
  await api.finish(body.id);
  assert.strictEqual((await api.frame(body.id, frame)).status, 200);
  assert.strictEqual((await api.frame(body.id, frameBody())).status, 409);
  const other = startBody(b);
  await api.start(other);
  const dup = await api.frame(other.id, { ...frame });
  assert.deepStrictEqual([dup.status, dup.body.code], [409, 'copied']);
  const ref = picture();
  t.insert('five_s_ref_photos', { id: 'ref-copy', sha256: require('crypto').createHash('sha256').update(Buffer.from(ref.split(',')[1], 'base64')).digest('hex') });
  assert.strictEqual((await api.frame(other.id, frameBody({ photo: ref }))).body.code, 'copied');
  assert.strictEqual(count('SELECT COUNT(*) n FROM five_s_check_frames WHERE check_id = ?', other.id), 0);
});

test('frames: live only rule, blocked camera, live mark', async () => {
  const a = area();
  const d = due(a, {}, { source: 'live' });
  const body = startBody(a);
  await api.start(body);
  const refused = await api.frame(body.id, frameBody({ live: false }));
  assert.deepStrictEqual([refused.status, refused.body.code], [409, 'live_only']);
  assert.strictEqual((await api.frame(body.id, frameBody({ live: false, camera_blocked: true }))).status, 200);
  assert.strictEqual(row(body.id).live, 0);
  assert.strictEqual(JSON.parse(row(body.id).quality_json).file_unblocked, undefined);
  await api.finish(body.id);
  assert.strictEqual(dueRow(d).state, 'done', 'a blocked camera still meets the live only check');

  const b = area();
  const video = startBody(b, { media: 'video' });
  await api.start(video);
  await api.frame(video.id, frameBody({ frame_no: 1 }));
  assert.strictEqual(row(video.id).live, 1);
  await api.frame(video.id, frameBody({ frame_no: 2, live: false }));
  await api.frame(video.id, frameBody({ frame_no: 3 }));
  assert.strictEqual(row(video.id).live, 0);
  const q = JSON.parse(row(video.id).quality_json);
  assert.strictEqual(q.file_unblocked, true);
  assert.strictEqual(q.started_at, at(0));
  const late = due(b, {}, { source: 'live' });
  await api.finish(video.id);
  assert.strictEqual(dueRow(late).state, 'open', 'a file does not meet a live only check');
  assert.strictEqual(row(video.id).due_id, null);
});

test('finish: frame count, repeat, due done in the same batch, preferred due', async () => {
  const a = area();
  const chosen = due(a, { due_at: at(15) }, {});
  const video = startBody(a, { media: 'video' });
  await api.start(video);
  const earlier = due(a, { due_at: at(1) }, {});
  await api.frame(video.id, frameBody({ frame_no: 1 }));
  await api.frame(video.id, frameBody({ frame_no: 2 }));
  assert.strictEqual((await api.finish(video.id)).status, 409);
  assert.strictEqual(dueRow(chosen).state, 'open');
  await api.frame(video.id, frameBody({ frame_no: 3 }));
  const [x, y] = await Promise.all([api.finish(video.id), api.finish(video.id)]);
  assert.deepStrictEqual([x.status, y.status], [200, 200]);
  assert.strictEqual(x.body.check.status, 'pending');
  assert.deepStrictEqual([dueRow(chosen).state, dueRow(chosen).check_id], ['done', video.id]);
  assert.strictEqual(dueRow(earlier).state, 'open');
  assert.strictEqual(row(video.id).submitted_at, at(0));
  assert.strictEqual(count('SELECT COUNT(*) n FROM five_s_claims WHERE claim_key IN (?, ?)', `finish:${video.id}`, `due:${chosen}`), 2);
  assert.strictEqual((await api.finish(video.id)).body.check.status, 'pending');
  const empty = startBody(area());
  await api.start(empty);
  assert.strictEqual((await api.finish(empty.id)).status, 409);
});

test('finish: window, product, mode and shift end decide the due row', async () => {
  const a = area();
  due(a, { opens_at: at(1) });
  due(a, { grace_until: at(-1) });
  due(a, { state: 'missed' });
  due(a, { product: 'SKU-Z', reason: 'product_change' });
  const id = await t.taken(a);
  assert.strictEqual(row(id).due_id, null);
  assert.strictEqual(row(id).check_type, 'planned');

  const b = area();
  const body = startBody(b);
  await api.start(body);
  await api.frame(body.id, frameBody());
  const end = due(b, {}, { trigger: 'shift_end' });
  assert.strictEqual((await api.finish(body.id)).body.check.type, 'end_of_shift');
  assert.strictEqual(dueRow(end).state, 'done');

  const c = area();
  const last = startBody(c);
  await api.start(last);
  await api.frame(last.id, frameBody());
  db.prepare(`UPDATE five_s_checks SET check_type = 'final', case_id = 'K1' WHERE check_id = ?`).run(last.id);
  due(c, {}, { trigger: 'shift_end' });
  assert.strictEqual((await api.finish(last.id)).body.check.type, 'final');
  assert.strictEqual((await api.get(last.id)).body.case_id, 'K1');

  const e = area();
  const off = startBody(e);
  await api.start(off);
  await api.frame(off.id, frameBody());
  const d = due(e);
  db.prepare(`UPDATE five_s_places SET mode = 'setup' WHERE id = ?`).run(e.id);
  assert.strictEqual((await api.finish(off.id)).status, 200);
  assert.strictEqual(dueRow(d).state, 'open');
});

test('finish: an area switched off between the read and the claim keeps its due row open', async () => {
  const run = claims.run;
  for (const change of [`mode = 'classic'`, 'active = 0']) {
    const a = area();
    const d = due(a);
    const body = startBody(a);
    await api.start(body);
    await api.frame(body.id, frameBody());
    let claimed = 0;
    claims.run = async (...args) => {
      if (++claimed === 1) db.prepare(`UPDATE five_s_places SET ${change} WHERE id = ?`).run(a.id);
      return run(...args);
    };
    let out;
    try { out = await api.finish(body.id); } finally { claims.run = run; }
    assert.strictEqual(out.status, 200);
    assert.strictEqual(claimed, 2, 'the first claim is lost, the second leaves the due row out');
    assert.deepStrictEqual([row(body.id).status, row(body.id).due_id], ['pending', null]);
    assert.deepStrictEqual([dueRow(d).state, dueRow(d).check_id], ['open', null]);
  }
});

test('finish and a new start at the same moment: finished or cancelled, never both', async () => {
  for (const order of [0, 1]) {
    const a = area();
    const d = due(a);
    const old = startBody(a);
    await api.start(old);
    await api.frame(old.id, frameBody());
    const calls = [() => api.finish(old.id), () => api.start(startBody(a))];
    const out = await Promise.all((order ? calls.reverse() : calls).map(f => f()));
    const fin = out[order ? 1 : 0];
    const status = row(old.id).status;
    assert.strictEqual(fin.status, status === 'cancelled' ? 409 : 200);
    assert.strictEqual(dueRow(d).state, status === 'cancelled' ? 'open' : 'done');
  }
});

test('storage or database failure: 503 and nothing saved; the repeat works', async () => {
  const a = area();
  const d = due(a);
  const body = startBody(a);
  claims.state.down = true;
  assert.strictEqual((await api.start(body)).status, 503);
  assert.strictEqual(checksOf(a), 0);
  claims.state.down = false;
  assert.strictEqual((await api.start(body)).status, 200);

  const frame = frameBody();
  const files = t.photoStore.files.size;
  claims.state.down = true;
  assert.strictEqual((await api.frame(body.id, frame)).status, 503);
  claims.state.down = false;
  assert.strictEqual(t.photoStore.files.size, files);
  const save = t.photoStore.save;
  t.photoStore.save = async () => { throw new Error('down'); };
  assert.strictEqual((await api.frame(body.id, frame)).status, 503);
  t.photoStore.save = save;
  assert.strictEqual(count('SELECT COUNT(*) n FROM five_s_check_frames WHERE check_id = ?', body.id), 0);
  assert.strictEqual((await api.frame(body.id, frame)).status, 200);

  claims.state.down = true;
  assert.strictEqual((await api.finish(body.id)).status, 503);
  assert.strictEqual(row(body.id).status, 'started');
  assert.strictEqual(dueRow(d).state, 'open');
  claims.state.down = false;
  assert.strictEqual((await api.finish(body.id)).status, 200);
  assert.strictEqual(dueRow(d).state, 'done');
});

test('read: only a finished check goes to the reading package', async () => {
  const a = area();
  const body = startBody(a);
  await api.start(body);
  assert.strictEqual((await api.read(body.id)).status, 409);
  await api.frame(body.id, frameBody());
  await api.finish(body.id);
  const before = t.reading.calls.length;
  const r = await api.read(body.id, 'sup');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.check.id, body.id);
  assert.strictEqual(t.reading.calls.length, before + 1);
  assert.strictEqual(t.reading.calls.at(-1).checkId, body.id);
});

test('GET: check, quality, findings, photos and the comment reader', async () => {
  const a = area();
  const body = startBody(a);
  await api.start(body);
  const none = await api.get(body.id);
  assert.strictEqual(none.body.photo, null);
  assert.strictEqual(none.body.case_id, undefined);
  assert.deepStrictEqual(none.body.findings, []);
  assert.strictEqual((await api.photo(body.id)).status, 404);
  const frame = frameBody();
  await api.frame(body.id, frame);
  await api.finish(body.id);
  const version = `V-${a.id}`;
  t.insert('five_s_components', { id: `c1-${a.id}`, version_id: version, comp_key: 'hammer', place_no: 1, name_en: 'Hammer', name_ar: 'H-ar', x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
  const q = JSON.parse(row(body.id).quality_json);
  Object.assign(q, { quality: { light: 'ok' }, near_duplicate: true, findings: [{ comp_key: 'hammer', kind: 'missing' }, { comp_key: 'x1', kind: 'extra', near: 1 }], extras: [{ description: 'A rag' }] });
  db.prepare(`UPDATE five_s_checks SET quality_json = ?, result = 'fail' WHERE check_id = ?`).run(JSON.stringify(q), body.id);
  const r = await api.get(body.id);
  assert.deepStrictEqual(r.body.check, { id: body.id, area_id: a.id, type: 'planned', product: '', media: 'photo', live: true, status: 'pending', created_at: at(0), result: 'fail', quality: { light: 'ok', near_duplicate: true } });
  assert.deepStrictEqual(r.body.findings, [
    { comp_key: 'hammer', kind: 'missing', place_no: 1, name_en: 'Hammer', name_ar: 'H-ar', x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
    { comp_key: 'x1', kind: 'extra', place_no: 1, name_en: 'A rag', name_ar: '', x: 0.1, y: 0.2, w: 0.3, h: 0.4 }]);
  assert.strictEqual(r.body.photo, `/api/5s/checks/${body.id}/photo`);
  const photo = await api.photo(body.id, 'sup');
  assert.strictEqual(photo.headers['Content-Type'], 'image/jpeg');
  assert.strictEqual(photo.bytes.toString('base64'), frame.photo.split(',')[1]);
  assert.strictEqual((await api.photo(body.id, 'op', { frame: '1' })).status, 200);
  assert.strictEqual((await api.photo(body.id, 'op', { frame: '2' })).status, 404);
  assert.strictEqual((await api.reference(body.id)).status, 404);
  const main = picture();
  t.photoStore.files.set('main-ref', main);
  t.insert('five_s_ref_photos', { id: `M-${a.id}`, version_id: version, ref: 'main-ref', mime: 'image/jpeg' });
  const viaActive = await api.reference(body.id);
  assert.strictEqual(viaActive.bytes.toString('base64'), main.split(',')[1]);
  t.insert('five_s_ref_versions', { id: version, place_id: a.place_id, main_photo_id: `M-${a.id}` });
  assert.strictEqual((await api.reference(body.id)).status, 200);
  const reader = t.comments.readers.five_s_check;
  assert.deepStrictEqual(reader({ user: t.userOf('sup') }, body.id), { type: 'five_s_check', id: body.id, cycle: 0, site: 'Plant A', line: 'Line 1' });
  assert.strictEqual(reader({ user: t.userOf('far') }, body.id), null);
  assert.strictEqual(reader({ user: t.userOf('op') }, 'nothing-here'), null);
});

test('audit: floor staff by role without user names, links never bytes', async () => {
  t.audits.length = 0;
  const a = area();
  due(a);
  await t.taken(a);
  assert.ok(t.audits.length >= 4);
  assert.ok(t.audits.every(x => x.user === 'Machine Operator'));
  const text = JSON.stringify(t.audits);
  assert.ok(!text.includes('"op"'));
  assert.ok(!text.includes('base64'));
  t.audits.length = 0;
  await t.taken(area(), 'ci');
  assert.ok(t.audits.every(x => x.user === 'ci'));
});

test('a sandbox keeps its checks and claims to itself', async () => {
  const a = area();
  const d = due(a);
  db.cow.useLive('t1');
  const sandbox = db.cow.get('t1');
  await db.asyncLocalStorage.run({ db: sandbox }, async () => {
    const id = await t.taken(a);
    assert.strictEqual(row(id).status, 'pending');
    assert.strictEqual(dueRow(d).state, 'done');
    assert.strictEqual((await api.get(id)).status, 200);
  });
  assert.strictEqual(checksOf(a), 0);
  assert.strictEqual(dueRow(d).state, 'open');
});

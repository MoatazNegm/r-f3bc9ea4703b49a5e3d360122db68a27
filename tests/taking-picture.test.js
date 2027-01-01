const test = require('node:test');
const assert = require('node:assert');
const t = require('./taking-helpers');
const { api, area, dataUrl, startBody, frameBody } = t;
t.seedUsers();

// A smooth "workplace": a gradient with a dark tool shape on it.
const scene = (x, y) => (x > 20 && x < 44 && y > 24 && y < 36 ? 30 : 90 + x + Math.floor(y / 2));
const noToolThere = (x, y) => 90 + x + Math.floor(y / 2);

// every shot is its own file, as from a camera
let shots = 0;
const jpeg = (value, width = 64, height = 64) => t.jpeg(value, width, height, { comment: `shot ${++shots}` });

async function send(place, bytes, mime) {
  const body = startBody(place);
  await api.start(body);
  const r = await api.frame(body.id, frameBody({ photo: dataUrl(bytes, mime) }));
  assert.strictEqual(r.status, 200);
  await api.finish(body.id);
  return { id: body.id, near: r.body.near_duplicate };
}

test('same pixels in another file is marked, in the answer and on the check', async () => {
  const a = area();
  assert.strictEqual((await send(a, jpeg(scene))).near, false);
  const second = await send(a, jpeg(scene));
  assert.strictEqual(second.near, true);
  assert.deepStrictEqual((await api.get(second.id)).body.check.quality, { near_duplicate: true });
});

test('almost the same picture is marked; a clearly different one is not', async () => {
  const a = area();
  await send(a, jpeg(scene));
  assert.strictEqual((await send(a, jpeg((x, y) => scene(x, y) + ((x + y) % 7 === 0 ? 2 : 0)))).near, true);
  assert.strictEqual((await send(a, jpeg(noToolThere))).near, false, 'a tool is gone');
  assert.strictEqual((await send(a, jpeg((x, y) => 255 - scene(x, y)))).near, false);
});

test('a small picture that differs only inside the blocks is not marked', async () => {
  const a = area();
  await send(a, jpeg(x => (x % 8 < 4 ? 40 : 200), 32, 32));
  assert.strictEqual((await send(a, jpeg(x => (x % 8 < 4 ? 200 : 40), 32, 32))).near, false);
});

test('a large picture is compared by its block averages', async () => {
  const a = area();
  const big = (x, y) => scene(Math.floor(x / 6), Math.floor(y / 6));
  await send(a, jpeg(big, 384, 288));
  assert.strictEqual((await send(a, jpeg(big, 384, 288))).near, true);
  assert.strictEqual((await send(a, jpeg((x, y) => 255 - big(x, y), 384, 288))).near, false);
});

test('another area, other types and unreadable files are never marked', async () => {
  await send(area(), jpeg(scene));
  assert.strictEqual((await send(area(), jpeg(scene))).near, false);
  const a = area();
  const broken = Buffer.concat([jpeg(scene).subarray(0, 120), Buffer.from('one')]);
  assert.strictEqual((await send(a, broken)).near, false);
  assert.strictEqual((await send(a, Buffer.concat([broken, Buffer.from('two')]))).near, false);
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await send(a, Buffer.concat([png, Buffer.from('1')]), 'image/png');
  assert.strictEqual((await send(a, Buffer.concat([png, Buffer.from('2')]), 'image/png')).near, false);
});

// Hand-made files of three components, 64 x 64, in flat 8 x 8 blocks, to put scans in any order.
const segment = (marker, data) => Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data]);
function scanData(level, components, baseline) {
  let bits = '';
  const pred = [0, 0, 0];
  for (let block = 0; block < 64; block++) for (let c = 0; c < components.length; c++) {
    const dc = (level(block % 8, Math.floor(block / 8), components[c]) - 128) * 8;
    const diff = dc - pred[c]; pred[c] = dc;
    const size = diff ? Math.abs(diff).toString(2).length : 0;
    bits += size.toString(2).padStart(4, '0');
    if (size) bits += (diff < 0 ? diff + (1 << size) - 1 : diff).toString(2).padStart(size, '0');
    if (baseline) bits += '0'; // end of block
  }
  while (bits.length % 8) bits += '1';
  return Buffer.from(bits.match(/.{8}/g).flatMap(b => (b === '11111111' ? [255, 0] : [parseInt(b, 2)])));
}
const levelA = (x, y) => 60 + x * 20 + y * 3;
const levelB = (x, y) => 250 - x * 3 - y * 20;
const grey = () => 128;
function crafted(scans, { progressive = false, before = [] } = {}) {
  const baseline = !progressive;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xfe, [...Buffer.from(`made ${++shots}`)]),
    segment(0xdb, [0, ...Array(64).fill(1)]),
    segment(progressive ? 0xc2 : 0xc0, [8, 0, 64, 0, 64, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
    segment(0xc4, [0x00, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    segment(0xc4, [0x10, 1, ...Array(15).fill(0), 0]),
    ...before,
    ...scans.flatMap(([components, level]) => [
      segment(0xda, [components.length, ...components.flatMap(c => [c, 0]), 0, baseline ? 63 : 0, 0]),
      scanData(level, components, baseline)
    ]),
    Buffer.from([0xff, 0xd9])
  ]);
}

async function hashOf(bytes) {
  const { id } = await send(area(), bytes);
  return t.db.prepare('SELECT phash FROM five_s_check_frames WHERE check_id = ?').get(id).phash;
}

for (const progressive of [false, true]) {
  const kind = progressive ? 'progressive' : 'baseline';
  const options = { progressive };
  const rest = [[[2], grey], [[3], grey]];

  test(`${kind}: only the first scan of a component is read, however often it is repeated`, async () => {
    const plain = await hashOf(crafted([[[1], levelA], ...rest], options));
    assert.match(plain, /^[0-9a-f]{512}:128,128$/);
    assert.notStrictEqual(await hashOf(crafted([[[1], levelB], ...rest], options)), plain);

    const again = Array(300).fill([[1], levelB]);
    assert.strictEqual(await hashOf(crafted([[[1], levelA], ...again, ...rest], options)), plain);
    // the other components never come: no colour, brightness from the first scan
    assert.strictEqual(await hashOf(crafted([[[1], levelA], ...again], options)), plain.split(':')[0]);
    assert.strictEqual(await hashOf(crafted([[[1], levelA], [[1, 2, 3], levelB]], options)), plain.split(':')[0]);
  });

  test(`${kind}: a scan that names a component twice leaves the picture unmarked`, async () => {
    assert.strictEqual(await hashOf(crafted([[[1, 1], levelA], ...rest], options)), null);
    assert.strictEqual(await hashOf(crafted([[[1], levelA], [[2, 2], grey], ...rest], options)), null);
  });
}

test('tables that leave their segment, or far too many of them, leave the picture unmarked', async () => {
  const scans = [[[1, 2, 3], levelA]];
  assert.ok(await hashOf(crafted(scans)));
  const withTables = (...before) => hashOf(crafted(scans, { before }));
  assert.strictEqual(await withTables(segment(0xc4, [0x01, ...Array(16).fill(255)])), null);
  assert.strictEqual(await withTables(segment(0xc4, [0x01])), null);
  assert.strictEqual(await withTables(segment(0xdb, [1])), null);
  assert.strictEqual(await withTables(...Array(1001).fill(segment(0xdb, [1, ...Array(64).fill(1)]))), null);
});

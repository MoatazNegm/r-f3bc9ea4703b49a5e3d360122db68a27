'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { register } = require('../features/five-s/server/checks');

function setup() {
  const routes = new Map();
  const app = { get: (p, ...h) => routes.set(`GET ${p}`, h.at(-1)), post: (p, ...h) => routes.set(`POST ${p}`, h.at(-1)) };
  const db = { prepare: () => ({ get: () => null, all: () => [] }) };
  register(app, { db, requireAuth: (_q,_s,n)=>n(), forbidSystemAdmin: (_q,_s,n)=>n() });
  return routes;
}
function invoke(fn, req) {
  const res = { code: 200, body: null, status(n) { this.code=n; return this; }, json(v) { this.body=v; return this; }, setHeader() {}, end(v) { this.body=v; return this; } };
  return Promise.resolve(fn(req,res)).then(() => res);
}
const user = { username: 'operator', role: 'Machine Operator' };
const base = { params: {}, query: {}, headers: {}, user, body: {} };

test('taking registers all check endpoints', () => {
  const r = setup();
  assert.equal(r.size, 7);
  for (const p of ['/api/5s/checks/start','/api/5s/checks/:id/frames','/api/5s/checks/:id/finish','/api/5s/checks/:id/read','/api/5s/checks/:id','/api/5s/checks/:id/photo','/api/5s/checks/:id/reference']) assert.ok([...r.keys()].some(k => k.endsWith(p)));
});
test('taking rejects malformed check id with its field', async () => {
  const r=setup(); const out=await invoke(r.get('POST /api/5s/checks/start'), {...base,body:{id:'bad',type:'planned',media:'photo'}});
  assert.equal(out.code,400); assert.equal(out.body.field,'id');
});
test('taking rejects an unsupported type', async () => {
  const r=setup(); const out=await invoke(r.get('POST /api/5s/checks/start'), {...base,body:{id:'attempt_0001',type:'instant',media:'photo'}});
  assert.equal(out.code,400); assert.equal(out.body.field,'type');
});
test('taking rejects unsupported media', async () => {
  const r=setup(); const out=await invoke(r.get('POST /api/5s/checks/start'), {...base,body:{id:'attempt_0001',type:'planned',media:'gif'}});
  assert.equal(out.code,400); assert.equal(out.body.field,'media');
});
test('taking returns 404 when the requested area is absent', async () => {
  const r=setup(); const out=await invoke(r.get('POST /api/5s/checks/start'), {...base,body:{id:'attempt_0001',type:'planned',media:'photo',area_id:'missing'}});
  assert.equal(out.code,404); assert.match(out.body.error,/Area not found/);
});

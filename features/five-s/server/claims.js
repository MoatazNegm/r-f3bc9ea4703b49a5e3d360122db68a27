// STUB (do not edit, do not return): stands in for a module of another package. See CONTRACT.md.
const crypto = require('crypto');
const state = { down: false };
const newId = () => crypto.randomUUID();
const newNumId = () => crypto.randomInt(1, 2 ** 47);
const insertIfMine = (table, row) => { const c = Object.keys(row); return { sql: `INSERT INTO ${table} (${c.map(k => `"${k}"`).join(', ')}) SELECT ${c.map(() => '?').join(', ')} WHERE {{mine}}`, params: c.map(k => row[k]) }; };
const updateIfMine = (table, set, where) => { const c = Object.keys(set), w = Object.keys(where); return { sql: `UPDATE ${table} SET ${c.map(k => `"${k}" = ?`).join(', ')} WHERE ${w.map(k => `"${k}" = ?`).join(' AND ')} AND {{mine}}`, params: [...c.map(k => set[k]), ...w.map(k => where[k])] }; };
async function run(target, { keys = [], guards = [], writes = [], last = [] }) {
  if (state.down) return { result: 'unavailable', id: null };
  const db = require('../../../server/db'), id = newId();
  let result = 'won';
  db.transaction(() => {
    if (guards.some(g => !db.prepare(g.sql).get(...(g.params || []))) || keys.some(k => db.prepare('SELECT 1 FROM five_s_claims WHERE claim_key = ?').get(k))) { result = 'lost'; return; }
    for (const k of keys) db.prepare('INSERT INTO five_s_claims (claim_key, id, at) VALUES (?, ?, ?)').run(k, id, new Date().toISOString());
    for (const s of [...writes, ...last]) {
      if (!s.sql.includes('{{mine}}')) throw new Error('statement without {{mine}}');
      db.prepare(s.sql.split('{{mine}}').join('1')).run(...(s.params || []));
    }
  })();
  return { result, id };
}
module.exports = { state, run, newId, newNumId, insertIfMine, updateIfMine };

// STUB (do not edit, do not return): stands in for a module of another package. See CONTRACT.md.
const crypto = require('crypto');
const readers = {};
const fromBody = (body, legacy) => (body && body.comment_data) || (legacy && body && body[legacy] ? { text: body[legacy], source: 'typed' } : null);
function attach(req, record, stage, data, opts = {}) {
  const c = typeof data === 'string' ? { text: data } : data;
  if (!c || !c.text) return null;
  const row = { id: crypto.createHash('sha256').update([c.client_id || crypto.randomUUID(), record.type, record.id, stage].join('|')).digest('hex').slice(0, 32),
    client_id: c.client_id || null, entity_type: record.type, entity_id: String(record.id), stage, cycle: record.cycle || 0, body: c.text, lang: c.lang || 'en',
    source: c.source || 'typed', author: opts.author || (req.user && req.user.username), author_role: opts.role || (req.user && req.user.role),
    site: record.site || '', line: record.line || '', created_at: new Date().toISOString() };
  if (opts.returnRow) return row;
  const db = require('../../../server/db'), k = Object.keys(row);
  if (!db.prepare('SELECT 1 FROM app_comments WHERE id = ?').get(row.id)) db.prepare(`INSERT INTO app_comments (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...k.map(x => row[x]));
  return row;
}
const registerReader = (type, fn) => { readers[type] = fn; };
module.exports = { readers, fromBody, attach, registerReader, list: () => [], register: () => {} };

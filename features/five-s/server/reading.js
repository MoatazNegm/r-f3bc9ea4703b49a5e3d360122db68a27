// STUB (do not edit, do not return): stands in for a module of another package. See CONTRACT.md.
const calls = [];
async function runReading(ctx, checkId, req) { calls.push({ checkId, req }); }
module.exports = { calls, runReading };

// STUB (do not edit, do not return): stands in for a module of another package. See CONTRACT.md.
const state = { version: null };            // tests set state.version
const activeVersion = (db, areaId, product) => (typeof state.version === 'function' ? state.version(areaId, product) : state.version);
module.exports = { state, activeVersion };

// STUB (do not edit, do not return): stands in for a module of another package. See CONTRACT.md.
const files = new Map();
const save = async (dataUrl, baseName) => { files.set(baseName, dataUrl); return { ref: baseName, path: null }; };
const read = async (ref, mime) => files.get(ref);
const remove = async ref => files.delete(ref);
module.exports = { files, save, read, remove };

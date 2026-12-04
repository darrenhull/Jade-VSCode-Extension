'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { identifier, readClass } = require('./selected-jox-class');

const MAX_TYPES = 40000;
const MAX_SOURCE_CHARACTERS = 64 * 1024 * 1024;
const MAX_DURATION_MS = 8000;

function savedPosition(text, offset) {
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  return { line: lines.length - 1, character: lines.at(-1).length };
}

function savedJoxLocation({ file, schema, name, text }, start, end) {
  return { origin: { file, schema, name }, start, end,
    range: { start: savedPosition(text, start), end: savedPosition(text, end) } };
}

// An explicit workspace search streams exact saved type files, with no persistent
// catalogue or compile. The visitor must stop scheduling work when stopped().
async function scanSavedJoxTypes(directory, { stop = () => false, visit }) {
  const deadline = Date.now() + MAX_DURATION_MS;
  let types = 0, characters = 0, incomplete = false;
  const stopped = () => stop() || Date.now() >= deadline || types >= MAX_TYPES || characters >= MAX_SOURCE_CHARACTERS;

  try {
    scan: for await (const entry of await fs.opendir(directory)) {
      if (stopped()) break;
      if (entry.isSymbolicLink()) { incomplete = true; continue; }
      const schema = entry.name;
      if (!entry.isDirectory() || !identifier(schema)) continue;
      const folder = path.join(directory, schema, 'types');
      try {
        if (path.relative(folder, await fs.realpath(folder)) !== '') { incomplete = true; continue; }
        for await (const file of await fs.opendir(folder)) {
          if (stopped()) break scan;
          if (!/\.jox$/i.test(file.name)) continue;
          const name = file.name.slice(0, -4);
          if (!file.isFile() || !identifier(name) || !file.name.endsWith('.jox')) { incomplete = true; continue; }
          try {
            const snapshot = await readClass(directory, { schema, name });
            if (!snapshot) { incomplete = true; continue; }
            characters += snapshot.text.length;
            if (stopped()) break scan;
            await visit(snapshot, stopped);
          } catch {
            incomplete = true;
          } finally {
            ++types;
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') incomplete = true;
      }
    }
  } catch {
    incomplete = true;
  }
  return { incomplete: incomplete || stopped() };
}

module.exports = { scanSavedJoxTypes, savedJoxLocation };

import { readFileSync } from 'node:fs';
import jsonc from 'jsonc-parser';

export class DuplicateJsonMemberError extends Error {
  constructor(key, label) {
    super(`Duplicate JSON property in ${label}`);
    this.key = key;
  }
}

export function parseUniqueJson(text, label = 'JSON input') {
  // Use the strict JSON grammar and return the native parsed value, not a
  // reconstructed object. The visitor checks decoded names, one set per object.
  const parsed = JSON.parse(text);
  const objects = [];
  jsonc.visit(text, {
    onObjectBegin: () => { objects.push(new Set()); },
    onObjectProperty: (key) => {
      const keys = objects.at(-1);
      if (keys.has(key)) throw new DuplicateJsonMemberError(key, label);
      keys.add(key);
    },
    onObjectEnd: () => { objects.pop(); },
    onError: () => { throw new SyntaxError(`Malformed JSON in ${label}`); },
  });
  return parsed;
}

export function readUniqueJson(file, label) {
  return parseUniqueJson(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''), label);
}

import { lstatSync, opendirSync, readFileSync } from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';
import { parseUniqueJson } from './unique-json.mjs';
import { loadProfiles } from './profile.mjs';

export function guardCatalog(repo, { requireManifest = false, full = false } = {}) {
  const root = resolve(repo);
  let current = parse(root).root;
  for (const part of root.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Not a physical directory: ${current}`);
  }
  function physical(path, kind, optional = false) {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!stat && optional) return false;
    if (!stat || stat.isSymbolicLink() || !(kind === 'directory' ? stat.isDirectory() : stat.isFile()))
      throw new Error(`Not a physical ${kind}: ${path}`);
    return true;
  }
  physical('skills-lock.json', 'file');
  for (const path of ['.runtime', 'external-skills', 'skills']) physical(path, 'directory', true);
  for (const path of ['.runtime/installed-skills.json', '.runtime/skill-inventory.json']) physical(path, 'file', true);
  const hasProfiles = physical('profiles', 'directory', true);
  const hasSkillsets = physical('skillsets', 'directory', true);
  if (full) {
    let count = 0, bytes = 0;
    function walk(path, depth = 1) {
      if (++count > 20000 || depth > 32) throw new Error('Catalog tree limit exceeded.');
      const stat = lstatSync(join(root, path));
      if (stat.isSymbolicLink()) throw new Error(`Unsafe link: ${path}`);
      if (stat.isDirectory()) {
        const directory = opendirSync(join(root, path));
        try { let entry; while ((entry = directory.readSync()) !== null) walk(`${path}/${entry.name}`, depth + 1); }
        finally { directory.closeSync(); }
      } else if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || (bytes += stat.size) > 128 * 1024 * 1024)
        throw new Error(`Invalid catalog input: ${path}`);
    }
    if (hasProfiles) walk('profiles');
    if (hasSkillsets) walk('skillsets');
  }
  if (physical('ai-toolkit.catalog.json', 'file', !requireManifest)) {
    const bytes = readFileSync(join(root, 'ai-toolkit.catalog.json'));
    if (bytes.length > 65536 || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf))
      throw new Error('Manifest must be UTF-8 without BOM and at most 65536 bytes.');
    const m = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), 'manifest');
    if (!m || m.version !== 1 || typeof m.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(m.id)
      || Object.keys(m).some(k => !['version', 'id', 'defaultProfile'].includes(k))
      || (m.defaultProfile !== undefined && (typeof m.defaultProfile !== 'string'
        || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(m.defaultProfile)
        || (m.defaultProfile !== 'all' && (!hasProfiles || !loadProfiles(root).has(m.defaultProfile))))))
      throw new Error('Invalid catalog manifest.');
  }
  return root;
}

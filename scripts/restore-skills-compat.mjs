import { chmodSync, constants, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isPortableSegment } from './skill-inventory.mjs';

export const fold = (name) => name.normalize('NFC').toLowerCase();
export const portableSegment = (name) => isPortableSegment(name) && name !== '.' && name !== '..';

export function directory(path, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: !optional });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error(`Not a physical directory: ${path}`);
  return stat;
}

export function indexGitTree(tree) {
  const children = new Map();
  for (const [path, mode] of tree) {
    const split = path.lastIndexOf('/');
    const parent = split === -1 ? '' : path.slice(0, split);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ name: path.slice(split + 1), mode });
  }
  return children;
}

export function stageSkill({ checkout, children, skillPath, staged, copyFile }) {
  const segments = skillPath.split('/').slice(0, -1);
  let prefix = '';
  let source = checkout;
  for (const name of segments) {
    const entry = (children.get(prefix) ?? []).find((item) => item.name === name);
    if (!entry || entry.mode !== '040000') throw new Error(`Missing locked skill directory: ${skillPath}`);
    prefix = prefix ? `${prefix}/${name}` : name;
    source = join(source, name);
    directory(source);
  }
  if (!(children.get(prefix) ?? []).some(({ name, mode }) => name === 'SKILL.md' && /^100(?:644|755)$/u.test(mode))) {
    throw new Error(`Missing locked SKILL.md: ${skillPath}`);
  }
  function copyTree(relative, src, dest) {
    mkdirSync(dest);
    const seen = new Set();
    for (const { name, mode } of children.get(relative) ?? []) {
      if (!portableSegment(name) || seen.has(fold(name))) throw new Error(`Invalid resource name: ${name}`);
      seen.add(fold(name));
      const from = join(src, name);
      const to = join(dest, name);
      if (mode === '040000') {
        directory(from);
        copyTree(relative ? `${relative}/${name}` : name, from, to);
      } else {
        if (!/^100(?:644|755)$/u.test(mode)) throw new Error(`Unsupported Git resource mode ${mode}: ${name}`);
        const stat = lstatSync(from);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid resource: ${from}`);
        copyFile(from, to, constants.COPYFILE_EXCL);
        chmodSync(to, stat.mode & 0o777);
      }
    }
  }
  copyTree(prefix, source, staged);
}

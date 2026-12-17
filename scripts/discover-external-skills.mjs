import { rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSource } from 'skills';
import { checkGitHubProvenance } from './skill-lock-identity.mjs';
import { portableSegment, fold } from './restore-skills-compat.mjs';
import { createGitSession, listRemoteRefs, resolveRemoteRef, parseGitTree } from './restore-skills-git.mjs';

function validRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && !ref.startsWith('-')
    && !/[\x00-\x20\x7f~^:?*\\[]/u.test(ref) && !ref.includes('..')
    && !ref.includes('@{') && !ref.endsWith('.') && !ref.endsWith('/')
    && ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

function validPath(path) {
  return typeof path === 'string' && path.split('/').every((part) => portableSegment(part) && fold(part) !== '.git');
}

function decodeTreePart(value) {
  if (value.length > 8192) throw new Error('Invalid encoded tree path');
  let decoded;
  try { decoded = decodeURIComponent(value); } catch { throw new Error('Invalid encoded tree path'); }
  if (decoded.length > 8192 || /%[0-9a-f]{2}/iu.test(decoded)) throw new Error('Invalid encoded tree path');
  return decoded;
}

export function parseExternalSource(input) {
  if (typeof input !== 'string' || !input || /[\x00-\x1f\x7f\\?]/u.test(input)) throw new Error('Invalid source');
  let value = input;
  let ref;
  let skill;
  const hash = value.indexOf('#');
  if (hash !== -1) {
    ref = value.slice(hash + 1);
    value = value.slice(0, hash);
    if (!validRef(ref)) throw new Error('Invalid ref');
  }
  const at = value.lastIndexOf('@');
  if (at !== -1) {
    const suffix = value.slice(at + 1);
    value = value.slice(0, at);
    if (!suffix || !portableSegment(suffix)) throw new Error('Invalid selector');
    if (/^(?:v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|[a-fA-F0-9]{40})$/u.test(suffix)) {
      if (ref !== undefined) throw new Error('Conflicting refs');
      ref = suffix;
    } else skill = suffix;
  }
  if (/\s/u.test(value)) throw new Error('Invalid source');
  if (value.endsWith('/')) value = value.slice(0, -1);
  if (value.startsWith('github:')) value = value.slice(7);
  else if (/^https:\/\//i.test(value)) {
    if (!/^https:\/\/github\.com\//i.test(value)) throw new Error('Unsupported source');
    value = value.slice('https://github.com/'.length);
  } else if (value.includes(':')) throw new Error('Unsupported source');
  const parts = value.split('/');
  const source = checkGitHubProvenance({ source: parts.slice(0, 2).join('/') }).repository;
  if (!source) throw new Error('Invalid GitHub source');
  let subpath;
  let treeRef;
  if (parts.length > 2) {
    if (parts[2] !== 'tree' || parts.length < 4 || ref !== undefined) throw new Error('Invalid GitHub tree URL');
    ref = decodeTreePart(parts[3]);
    if (!validRef(ref)) throw new Error('Invalid ref');
    if (parts.length > 4) {
      const segments = parts.slice(4).map(decodeTreePart);
      if (segments.some((segment) => segment.includes('/') || segment.includes('\\'))) throw new Error('Invalid subpath');
      subpath = segments.join('/');
      if (!validPath(subpath)) throw new Error('Invalid subpath');
      if (!ref.includes('/')) treeRef = true;
    }
  }
  return { source, ...(ref !== undefined && { ref }), ...(subpath && { subpath }),
    ...(skill && { skill }), ...(treeRef && { treeRef }) };
}

export async function discoverExternalSkills({ source, ref = 'HEAD', subpath, treeRef, localRepository, tempRoot = tmpdir() }) {
  const parsed = parseExternalSource(source);
  if (parsed.ref || parsed.subpath || parsed.skill || !validRef(ref)) throw new Error('Invalid source or ref');
  if (subpath !== undefined && !validPath(subpath)) throw new Error('Invalid subpath');
  const session = await createGitSession({ workspace: tempRoot, localRepository });
  let resolved;
  try {
    const remote = localRepository ?? `https://github.com/${parsed.source}.git`;
    let target;
    if (treeRef && subpath && !/^[0-9a-f]{40}$/i.test(ref)) {
      const refs = await listRemoteRefs(session.git, remote);
      const segments = [ref, ...subpath.split('/')];
      for (let length = segments.length; length > 0; length--) {
        const candidate = segments.slice(0, length).join('/');
        if (!validRef(candidate)) continue;
        const oid = resolveRemoteRef(refs, candidate);
        if (oid) {
          ref = candidate;
          subpath = segments.slice(length).join('/') || undefined;
          target = oid;
          break;
        }
      }
    } else {
      target = ref === 'HEAD' || /^[0-9a-f]{40}$/i.test(ref)
        ? ref : resolveRemoteRef(await listRemoteRefs(session.git, remote), ref);
    }
    if (!target) throw new Error('Target ref is unavailable');
    await session.git(['fetch', '--no-tags', '--depth=1', '--no-recurse-submodules', '--',
      remote, target]);
    const commit = (await session.git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).toString('ascii').trim();
    if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error('Invalid fetched commit');
    const tree = parseGitTree(await session.git(['ls-tree', '-r', '-t', '-z', commit]));
    const counts = new Map();
    for (const path of tree.keys()) {
      const key = fold(path);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const collisionParents = new Set();
    for (const path of tree.keys()) {
      if (counts.get(fold(path)) > 1) {
        const split = path.lastIndexOf('/');
        collisionParents.add(fold(split < 0 ? '' : path.slice(0, split)));
      }
    }
    const scope = subpath ? subpath.split('/') : [];
    for (let i = 1; i <= scope.length; i++) {
      if (counts.get(fold(scope.slice(0, i).join('/'))) !== 1) throw new Error('Invalid or ambiguous scope directory');
    }
    await session.git(['checkout', '--quiet', '--detach', '--force', commit]);
    async function physicalDirectory(parts) {
      let current = session.checkout;
      let prefix = '';
      for (const part of parts) {
        prefix = prefix ? `${prefix}/${part}` : part;
        const entry = tree.get(prefix);
        if (entry?.mode !== '040000' || entry.type !== 'tree' || counts.get(fold(prefix)) !== 1) return false;
        current = join(current, part);
        const stat = await lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      }
      return true;
    }
    if (!await physicalDirectory(scope)) throw new Error('Invalid or missing scope directory');
    resolved = await resolveSource(`./checkout${subpath ? `/${subpath}` : ''}`, { cwd: session.root, fullDepth: true,
      includeInternal: true, config: { telemetry: false } });
    if (resolved.source.type !== 'local') throw new Error('Resolved source is not local');
    async function skillPath(path) {
      if (path !== '.' && !validPath(path)) return null;
      const parts = [...scope, ...(path === '.' ? [] : path.split('/'))];
      const result = [...parts, 'SKILL.md'].join('/');
      const entry = tree.get(result);
      if (entry?.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) return null;
      if (counts.get(fold(result)) !== 1 || collisionParents.has(fold(parts.join('/')))) return null;
      if (!await physicalDirectory(parts)) return null;
      const current = join(session.checkout, ...parts);
      const stat = await lstat(join(current, 'SKILL.md'));
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      return result;
    }
    const skills = [];
    for (const skill of resolved.skills) {
      const paths = await Promise.all([skill.path, ...(skill.duplicates ?? [])].map(skillPath));
      const scoped = paths.filter(Boolean);
      if (!scoped.length) continue;
      scoped.sort();
      skills.push({ id: skill.name, skillPath: scoped[0], ...(scoped.length > 1 && { duplicates: scoped.slice(1) }) });
    }
    skills.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.skillPath < b.skillPath ? -1 : 1);
    return { commit, skills, ...(treeRef && { ref }) };
  } finally {
    try { await resolved?.dispose(); } finally {
      await rm(session.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

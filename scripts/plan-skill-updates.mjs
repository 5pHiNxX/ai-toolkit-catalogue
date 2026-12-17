import { readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { parseUniqueJson } from './unique-json.mjs';
import { checkGitHubProvenance } from './skill-lock-identity.mjs';
import { portableSegment, fold } from './restore-skills-compat.mjs';
import { createGitSession, listRemoteRefs, resolveRemoteRef, parseGitTree } from './restore-skills-git.mjs';
import { guardCatalog } from './catalog-guard.mjs';

const regular = (item) => item?.type === 'blob' && (item.mode === '100644' || item.mode === '100755');
const portablePath = (path) => path.split('/').every((part) => portableSegment(part) && fold(part) !== '.git');

export async function planSkillUpdates({ repo = process.cwd(), skills = [], sources = [], ref,
  localRepositories, tempRoot = tmpdir(), signal, onFetch } = {}) {
  guardCatalog(repo, { full: true });
  const lock = parseUniqueJson(await readFile(join(repo, 'skills-lock.json'), 'utf8'), 'skills-lock.json');
  if (lock?.version !== 2 || !lock.skills || typeof lock.skills !== 'object' || Array.isArray(lock.skills)) {
    throw new Error('Expected a version 2 Skills CLI lockfile');
  }
  if (!Array.isArray(skills) || !Array.isArray(sources)) throw new Error('Selectors must be arrays');
  for (const id of skills) if (!Object.hasOwn(lock.skills, id)) throw new Error(`Unknown skill: ${id}`);
  const normalizedSources = sources.map((source) => {
    const value = checkGitHubProvenance({ source }).repository;
    if (!value) throw new Error(`Invalid source selector: ${source}`);
    return value;
  });
  const knownSources = new Set(Object.values(lock.skills).map((entry) => checkGitHubProvenance(entry ?? {}).repository).filter(Boolean));
  for (const source of normalizedSources) if (!knownSources.has(source)) throw new Error(`Unknown source: ${source}`);
  const entries = [];
  for (const id of Object.keys(lock.skills).sort()) {
    const current = lock.skills[id];
    const provenance = checkGitHubProvenance(current ?? {});
    const source = provenance.repository ?? current?.source ?? '';
    if (skills.length && !skills.includes(id)) continue;
    if (normalizedSources.length && !normalizedSources.includes(source)) continue;
    const selectedRef = ref ?? current?.ref ?? 'HEAD';
    const entry = { id, source, ref: selectedRef, status: 'unresolved', current };
    const parts = typeof current?.skillPath === 'string' ? current.skillPath.split('/') : [];
    if (current?.sourceType !== 'github' || provenance.reason || !/^[0-9a-f]{40}$/i.test(current?.commit ?? '')
      || parts.at(-1) !== 'SKILL.md' || !parts.every((part) => portableSegment(part) && fold(part) !== '.git')
      || typeof selectedRef !== 'string' || !selectedRef || /[\x00-\x20\\~^:?*[]/.test(selectedRef) || selectedRef.startsWith('-')) {
      entry.reason = provenance.reason ?? 'Invalid lock entry or ref';
    }
    entries.push(entry);
  }
  const groups = Map.groupBy(entries.filter((entry) => !entry.reason), (entry) => entry.source);
  for (const [source, group] of groups) {
    signal?.throwIfAborted();
    let s;
    try {
      const local = localRepositories?.get(source);
      if (localRepositories !== undefined && local === undefined) throw new Error(`No local fixture repository mapped for ${source}`);
      if (local !== undefined && (typeof local !== 'string' || !isAbsolute(local))) throw new Error('Local test repository must be absolute');
      s = await createGitSession({ workspace: await realpath(tempRoot), localRepository: local, signal });
      const remote = local ?? `https://github.com/${source}.git`;
      const fetch = async (commits) => s.git(['fetch', '--no-tags', '--depth=1', '--no-recurse-submodules', '--',
        remote, ...commits], () => onFetch?.({ source, commits }));
      const refs = await listRemoteRefs(s.git, remote);
      const targets = new Map(group.map((entry) => [entry, resolveRemoteRef(refs, entry.ref)]));
      const hashes = [...new Set([...targets.values(), ...group.map(({ current }) => current.commit.toLowerCase())].filter(Boolean))];
      if (hashes.length) {
        try { await fetch(hashes); } catch (error) {
          signal?.throwIfAborted();
          for (const hash of hashes) {
            try { await fetch([hash]); } catch { signal?.throwIfAborted(); }
          }
        }
      }
      const trees = new Map();
      const tree = async (hash) => {
        if (!hash) return null;
        if (!trees.has(hash)) {
          try {
            const root = (await s.git(['rev-parse', '--verify', `${hash}^{tree}`])).toString('ascii').trim();
            const entries = parseGitTree(await s.git(['ls-tree', '-r', '-t', '-z', `${hash}^{commit}`]));
            trees.set(hash, { root, entries });
          }
          catch { signal?.throwIfAborted(); trees.set(hash, null); }
        }
        return trees.get(hash);
      };
      for (const entry of group) {
        const targetCommit = targets.get(entry), old = await tree(entry.current.commit.toLowerCase()), next = await tree(targetCommit);
        if (!next) { entry.reason = 'Target ref is unavailable'; continue; }
        if (!old || !regular(old.entries.get(entry.current.skillPath))) { entry.reason = 'Pinned skill is unavailable'; continue; }
        const path = entry.current.skillPath;
        if (regular(next.entries.get(path))) {
          const dir = posix.dirname(path);
          const oldOid = dir === '.' ? old.root : old.entries.get(dir)?.oid;
          const nextOid = dir === '.' ? next.root : next.entries.get(dir)?.oid;
          entry.status = oldOid === nextOid
            ? (entry.current.commit.toLowerCase() === targetCommit ? 'unchanged' : 'repository-advanced') : 'update';
          entry.target = { commit: targetCommit, skillPath: path };
          continue;
        }
        const oid = old.entries.get(path).oid;
        const candidates = [...next.entries].filter(([candidate, value]) => posix.basename(candidate) === 'SKILL.md'
          && regular(value) && value.oid === oid && portablePath(candidate)).map(([candidate]) => candidate).sort();
        const newCandidates = candidates.filter((candidate) => !old.entries.has(candidate));
        const competingOrigin = newCandidates.length === 1 && [...old.entries].some(([candidate, value]) =>
          candidate !== path && posix.basename(candidate) === 'SKILL.md' && regular(value)
          && value.oid === oid && !regular(next.entries.get(candidate)));
        if (newCandidates.length === 1 && !competingOrigin) {
          entry.status = 'moved'; entry.target = { commit: targetCommit, skillPath: newCandidates[0] };
        } else if (candidates.length) {
          entry.status = 'ambiguous'; entry.candidates = candidates;
        } else entry.status = 'missing';
      }
    } catch (error) {
      signal?.throwIfAborted();
      for (const entry of group) if (entry.status === 'unresolved' && !entry.reason) entry.reason = error.message;
    } finally {
      if (s) await rm(s.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  return { version: 1, entries };
}

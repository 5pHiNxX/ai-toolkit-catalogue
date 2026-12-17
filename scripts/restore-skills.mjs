import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUniqueJson } from './unique-json.mjs';
import { checkoutLockedGroup } from './restore-skills-git.mjs';
import { externalSkillsDir } from './skill-inventory.mjs';
import { checkGitHubProvenance, skillFolder } from './skill-lock-identity.mjs';
import { directory, fold, indexGitTree, portableSegment, stageSkill } from './restore-skills-compat.mjs';
import { guardCatalog } from './catalog-guard.mjs';

function record(id, entry) {
  const folder = skillFolder(id);
  if (!id.trim() || !portableSegment(folder)) throw new Error(`Invalid destination: ${id}`);
  if (!entry || entry.sourceType !== 'github') throw new Error(`Unsupported source: ${id}`);
  const { repository: source, reason } = checkGitHubProvenance(entry);
  if (reason) throw new Error(`${id}: ${reason}`);
  const commit = typeof entry.commit === 'string' ? entry.commit.toLowerCase() : '';
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error(`Invalid commit: ${id}`);
  const parts = typeof entry.skillPath === 'string' ? entry.skillPath.split('/') : [];
  if (parts.at(-1) !== 'SKILL.md' || !parts.every((part) => portableSegment(part) && fold(part) !== '.git')) {
    throw new Error(`Invalid skillPath: ${id}`);
  }
  return { id, folder, source, commit, skillPath: entry.skillPath };
}

function findSkill(root, folder, managed = false) {
  if (!directory(root, true)) return 'missing';
  const matches = readdirSync(root).filter((name) => fold(name) === fold(folder));
  if (!matches.length) return 'missing';
  if (matches.length !== 1 || matches[0] !== folder) throw new Error(`Conflicting destination: ${join(root, folder)}`);
  const path = join(root, folder);
  directory(path);
  const definitions = readdirSync(path).filter((name) => fold(name) === fold('SKILL.md'));
  if (!definitions.length && managed) return 'incomplete';
  if (definitions.length !== 1) throw new Error(`Existing skill has no regular SKILL.md: ${path}`);
  const definition = lstatSync(join(path, definitions[0]));
  if (!definition || definition.isSymbolicLink() || !definition.isFile()) throw new Error(`Existing skill has no regular SKILL.md: ${path}`);
  if (definitions[0] !== 'SKILL.md') {
    if (managed) return 'incomplete';
    throw new Error(`Existing skill has no regular SKILL.md: ${path}`);
  }
  return 'present';
}

function contentDigest(root) {
  const hash = createHash('sha256');
  let count = 0, bytes = 0;
  function walk(dir, relative, depth) {
    if (depth > 32) throw new Error('Skill resource depth limit exceeded');
    const names = readdirSync(dir).sort();
    const seen = new Set();
    for (const name of names) {
      if (++count > 10000 || !portableSegment(name) || seen.has(fold(name))) throw new Error(`Unsafe skill resource: ${name}`);
      seen.add(fold(name));
      const path = relative ? `${relative}/${name}` : name;
      if (path.length > 1024 || name.length > 255) throw new Error(`Unsafe skill resource: ${path}`);
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`Unsafe skill resource link: ${path}`);
      if (stat.isDirectory()) {
        hash.update(`D${JSON.stringify(path)}\n`);
        walk(full, path, depth + 1);
      } else if (stat.isFile()) {
        if (stat.size > 16 * 1024 * 1024 || (bytes += stat.size) > 128 * 1024 * 1024) throw new Error('Skill resource size limit exceeded');
        const content = readFileSync(full);
        hash.update(`F${JSON.stringify(path)}:${content.length}:`);
        hash.update(content);
      } else throw new Error(`Unsafe skill resource: ${path}`);
    }
  }
  walk(root, '', 0);
  return hash.digest('hex');
}

function loadState(repo) {
  const runtime = join(repo, '.runtime');
  if (!directory(runtime, true)) return {};
  const path = join(runtime, 'installed-skills.json');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return {};
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Invalid installed skills state: ${path}`);
  const state = parseUniqueJson(readFileSync(path, 'utf8'), 'installed-skills.json');
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Invalid installed skills state');
  const folders = new Set();
  for (const [id, value] of Object.entries(state)) {
    const folder = skillFolder(id);
    if (!id.trim() || !portableSegment(folder) || folders.has(fold(folder))) throw new Error(`Invalid installed skills state: ${id}`);
    if (value !== null && (typeof value !== 'object' || Array.isArray(value)
      || !['commit,skillPath,source', 'commit,contentHash,skillPath,source'].includes(Object.keys(value).sort().join(','))
      || (value.contentHash !== undefined && !/^[a-f0-9]{64}$/.test(value.contentHash)))) throw new Error(`Invalid installed skills state: ${id}`);
    const item = value === null ? null : record(id, { ...value, sourceType: 'github' });
    if (item && (item.source !== value.source || item.commit !== value.commit)) {
      throw new Error(`Invalid installed skills state: ${id}`);
    }
    folders.add(fold(folder));
  }
  return state;
}

function saveState(repo, state) {
  const runtime = join(repo, '.runtime');
  if (!directory(runtime, true)) mkdirSync(runtime);
  const temp = join(runtime, `.installed-${randomUUID()}.json`);
  let created = false;
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx' });
    created = true;
    renameSync(temp, join(runtime, 'installed-skills.json'));
  } catch (error) {
    if (created || error.code !== 'EEXIST') {
      try { rmSync(temp, { force: true }); } catch { /* Preserve the primary failure. */ }
    }
    throw error;
  }
}

function backupPath(repo) {
  const runtime = join(repo, '.runtime');
  if (!directory(runtime, true)) mkdirSync(runtime);
  const path = mkdtempSync(join(runtime, 'skill-backup-'));
  rmSync(path, { recursive: true });
  return path;
}

export async function planRestore({ repo = process.cwd() } = {}) {
  guardCatalog(repo, { full: true });
  repo = realpathSync.native(repo);
  const lock = parseUniqueJson(readFileSync(join(repo, 'skills-lock.json'), 'utf8'), 'skills-lock.json');
  if (lock?.version !== 2 || !lock.skills || typeof lock.skills !== 'object' || Array.isArray(lock.skills)) {
    throw new Error('Expected a version 2 Skills CLI lockfile');
  }
  const destination = join(repo, externalSkillsDir);
  const state = loadState(repo);
  const managed = new Map(Object.entries(state).map(([id, value]) => [fold(skillFolder(id)), { id, value }]));
  const errors = [];
  const entries = [];
  for (const id of Object.keys(lock.skills).sort()) {
    try { entries.push(record(id, lock.skills[id])); }
    catch (error) { errors.push(error.message); entries.push({ id, status: 'unverifiable', reason: error.message }); }
  }
  const folders = Map.groupBy(entries.filter((item) => item.folder), (item) => fold(item.folder));
  const groups = new Map();
  const skills = entries.map((item) => {
    if (item.status) return item;
    try {
      if (folders.get(fold(item.folder)).length > 1) throw new Error(`Duplicate destination: ${item.folder}`);
      const previous = managed.get(fold(item.folder));
      const current = findSkill(destination, item.folder, !!previous);
      const samePin = previous?.value && previous.value.source === item.source
        && previous.value.commit === item.commit && previous.value.skillPath === item.skillPath;
      const verified = current === 'present' && samePin && previous.value.contentHash
        && contentDigest(join(destination, item.folder)) === previous.value.contentHash;
      const status = current === 'missing' ? 'missing' : current === 'incomplete' ? 'incomplete' : !previous?.value ? 'unknown-state'
        : verified ? 'unchanged' : 'changed';
      if (status !== 'unchanged') {
        const key = `${item.source}@${item.commit}`;
        if (!groups.has(key)) groups.set(key, { source: item.source, commit: item.commit, skills: [] });
        groups.get(key).skills.push(item);
      }
      return { id: item.id, folder: item.folder, status };
    } catch (error) {
      errors.push(error.message);
      return { id: item.id, folder: item.folder, status: 'unverifiable', reason: error.message };
    }
  });
  const desired = new Set(entries.filter((item) => item.folder).map((item) => fold(item.folder)));
  for (const [folder, previous] of managed) {
    if (desired.has(folder)) continue;
    try {
      const actual = skillFolder(previous.id);
      findSkill(destination, actual, true);
      skills.push({ id: previous.id, folder: actual, status: 'removed' });
    } catch (error) {
      errors.push(error.message);
      skills.push({ id: previous.id, folder: skillFolder(previous.id), status: 'unverifiable', reason: error.message });
    }
  }
  if (directory(destination, true)) {
    for (const folder of readdirSync(destination)) {
      if (desired.has(fold(folder)) || managed.has(fold(folder))) continue;
      const stat = lstatSync(join(destination, folder));
      if (stat.isDirectory() || stat.isSymbolicLink()) skills.push({ folder, status: 'unknown-state', orphan: true });
    }
  }
  const count = (status) => skills.filter((item) => item.status === status).length;
  return {
    totalLocked: entries.length, validInstalled: count('unchanged'),
    missing: count('missing'), changed: count('changed'), incomplete: count('incomplete'), unchanged: count('unchanged'),
    removed: count('removed'), unknownState: count('unknown-state'),
    requiredGroups: groups.size, expectedRestoreOperations: [...groups.values()].reduce((n, group) => n + group.skills.length, 0),
    blocked: errors.length > 0, errors, skills, groups: [...groups.values()],
  };
}

export async function restoreSkills({ repo = process.cwd(), tempRoot = tmpdir(), localRepositories, signal, copyFile = copyFileSync, onPlan } = {}) {
  const report = { plan: null, metrics: { fetchCount: 0 }, restored: [], errors: [] };
  let staging;
  try {
    guardCatalog(repo, { full: true });
    repo = realpathSync.native(repo);
    const plan = await planRestore({ repo });
    report.plan = plan;
    onPlan?.(plan);
    if (plan.blocked) throw new Error(`Restore blocked: ${plan.errors.join('; ')}`);
    const root = join(repo, externalSkillsDir);
    let state = loadState(repo);
    if (plan.groups.length && !directory(root, true)) mkdirSync(root);
    if (plan.groups.length) {
      const runtime = join(repo, '.runtime');
      if (!directory(runtime, true)) mkdirSync(runtime);
      staging = mkdtempSync(join(runtime, '.restore-'));
    }
    for (const group of plan.groups) {
      signal?.throwIfAborted();
      const clone = mkdtempSync(join(realpathSync.native(tempRoot), 'toolkit-skill-source-'));
      try {
        const localRepository = localRepositories?.get(group.source);
        if (localRepositories !== undefined && localRepository === undefined) throw new Error(`No local fixture repository mapped for ${group.source}`);
        const { checkout, tree } = await checkoutLockedGroup({
          workspace: clone, group, signal, localRepository, onFetch: () => { report.metrics.fetchCount++; },
        });
        const children = indexGitTree(tree);
        for (const item of group.skills) {
          signal?.throwIfAborted();
          const staged = join(staging, item.folder);
          stageSkill({ checkout, children, skillPath: item.skillPath, staged, copyFile });
          const contentHash = contentDigest(staged);
          signal?.throwIfAborted();
          const expected = plan.skills.find((skill) => skill.id === item.id);
          const previousId = Object.keys(state).find((id) => fold(skillFolder(id)) === fold(item.folder));
          const current = findSkill(root, item.folder, previousId !== undefined);
          if ((expected.status === 'missing') !== (current === 'missing')) throw new Error(`Destination changed: ${item.folder}`);
          const destination = join(root, item.folder);
          let backup;
          let moved = false;
          let promoted = false;
          let invalidated = false;
          const previousState = state;
          try {
            if (previousId !== undefined) {
              const next = { ...state };
              Object.defineProperty(next, previousId, { value: null, enumerable: true, configurable: true, writable: true });
              saveState(repo, next);
              state = next;
              invalidated = true;
            }
            if (current !== 'missing') {
              backup = backupPath(repo);
              renameSync(destination, backup);
              moved = true;
            }
            if (previousId === undefined) {
              const next = { ...state };
              Object.defineProperty(next, item.id, { value: null, enumerable: true, configurable: true, writable: true });
              saveState(repo, next);
              state = next;
              invalidated = true;
            }
            renameSync(staged, destination);
            promoted = true;
            const next = { ...state };
            for (const id of Object.keys(next)) if (fold(skillFolder(id)) === fold(item.folder)) delete next[id];
            Object.defineProperty(next, item.id, { value: { source: item.source, commit: item.commit, skillPath: item.skillPath, contentHash }, enumerable: true, configurable: true, writable: true });
            saveState(repo, next);
            state = next;
          } catch (error) {
            let restored = !moved;
            try {
              if (promoted) rmSync(destination, { recursive: true, force: true });
            } catch (rollbackError) {
              throw new Error(`${error.message}; rollback failed: ${rollbackError.message}; backup retained at ${backup}`, { cause: error });
            }
            if (moved && previousId === undefined && invalidated) {
              try {
                saveState(repo, previousState);
                state = previousState;
                invalidated = false;
              } catch (stateError) {
                throw new Error(`${error.message}; failed to restore previous ownership: ${stateError.message}; backup retained at ${backup}`, { cause: error });
              }
            }
            if (moved) {
              try {
                renameSync(backup, destination);
                restored = true;
              } catch (rollbackError) {
                throw new Error(`${error.message}; rollback failed: ${rollbackError.message}; backup retained at ${backup}`, { cause: error });
              }
            }
            if (invalidated && restored) {
              try {
                saveState(repo, previousState);
                state = previousState;
              } catch (stateError) {
                throw new Error(`${error.message}; restored copy remains unknown-state: ${stateError.message}`, { cause: error });
              }
            }
            throw error;
          }
          if (backup && previousId !== undefined) rmSync(backup, { recursive: true, force: true });
          report.restored.push(item.id);
        }
      } finally {
        rmSync(clone, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
    for (const item of plan.skills.filter(({ status }) => status === 'removed')) {
      signal?.throwIfAborted();
      const destination = join(root, item.folder);
      const present = findSkill(root, item.folder, true) !== 'missing';
      const backup = present ? backupPath(repo) : undefined;
      if (backup) renameSync(destination, backup);
      try {
        const next = { ...state };
        delete next[item.id];
        saveState(repo, next);
        delete state[item.id];
      } catch (error) {
        if (backup) renameSync(backup, destination);
        throw error;
      }
      if (backup) rmSync(backup, { recursive: true, force: true });
    }
    for (const item of plan.skills.filter(({ status }) => status === 'unchanged')) {
      const oldId = Object.keys(state).find((id) => fold(skillFolder(id)) === fold(item.folder));
      if (oldId !== item.id) {
        const next = { ...state };
        Object.defineProperty(next, item.id, { value: next[oldId], enumerable: true, configurable: true, writable: true });
        delete next[oldId];
        saveState(repo, next);
        delete state[oldId];
        Object.defineProperty(state, item.id, { value: next[item.id], enumerable: true, configurable: true, writable: true });
      }
    }
  } catch (error) {
    report.errors.push({ message: error.message });
  } finally {
    if (staging) {
      try { rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (error) { report.errors.push({ message: error.message }); }
    }
  }
  if (report.errors.length) throw Object.assign(new Error(report.errors.at(-1).message), { report });
  return report;
}

async function main(args) {
  if (args.some((arg) => !['--plan', '--json'].includes(arg))) {
    console.error('Usage: node scripts/restore-skills.mjs [--plan] [--json]');
    return 1;
  }
  try {
    guardCatalog(process.cwd(), { requireManifest: true, full: true });
    const result = args.includes('--plan') ? await planRestore() : await restoreSkills();
    if (args.includes('--json')) console.log(JSON.stringify(result));
    else {
      const plan = result.plan ?? result;
      console.log(`Locked: ${plan.totalLocked}; unchanged: ${plan.unchanged}; missing: ${plan.missing}; changed: ${plan.changed}; incomplete: ${plan.incomplete}; removed: ${plan.removed}; unknown-state: ${plan.unknownState}; groups: ${plan.requiredGroups}`);
      for (const error of plan.errors) console.error(error);
      for (const skill of plan.skills.filter(({ status }) => status !== 'unchanged')) console.log(`  ${skill.status}: ${skill.id ?? skill.folder}${skill.orphan ? ' (orphan)' : ''}`);
    }
    return (result.plan ?? result).blocked ? 1 : 0;
  } catch (error) {
    if (args.includes('--json')) console.log(JSON.stringify(error.report ?? { errors: [{ message: error.message }] }));
    else console.error(error.message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

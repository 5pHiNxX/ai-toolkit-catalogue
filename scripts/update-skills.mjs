import { closeSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { parseUniqueJson } from './unique-json.mjs';
import { checkGitHubProvenance } from './skill-lock-identity.mjs';
import { fold, portableSegment } from './restore-skills-compat.mjs';
import { restoreSkills, planRestore } from './restore-skills.mjs';
import { writeInventory } from './skill-inventory.mjs';
import { loadState, repoRoot } from './skill-classification.mjs';
import { generate } from './generate-skillsets.mjs';
import { validateInstallation } from './validate-installation.mjs';
import { acquireSkillUpdate } from './acquire-skill-update.mjs';
import { guardCatalog } from './catalog-guard.mjs';

export function parseUpdateArgs(args) {
  const result = { check: false, dryRun: false, json: false, yes: false, skills: [], sources: [] };
  const flags = { '--check': 'check', '--dry-run': 'dryRun', '--json': 'json', '--yes': 'yes' };
  const values = { '--skill': 'skills', '--source': 'sources', '--ref': 'ref', '--plan': 'plan' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (Object.hasOwn(flags, arg)) {
      if (result[flags[arg]]) throw new Error(`Duplicate option: ${arg}`);
      result[flags[arg]] = true;
    } else if (Object.hasOwn(values, arg)) {
      const value = args[++i], key = values[arg];
      if (!value || value.startsWith('--')) throw new Error(`Missing value: ${arg}`);
      if (Array.isArray(result[key])) result[key].push(value);
      else if (result[key] !== undefined) throw new Error(`Duplicate option: ${arg}`);
      else result[key] = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (result.plan && (result.ref || result.skills.length || result.sources.length)) throw new Error('--plan cannot be combined with selectors or --ref');
  return result;
}

export function validateUpdatePlan(plan, lock) {
  if (lock?.version !== 2 || !lock.skills || typeof lock.skills !== 'object' || Array.isArray(lock.skills)) {
    throw new Error('Expected a version 2 Skills CLI lockfile');
  }
  if (plan?.version !== 1 || !Array.isArray(plan.entries)) throw new Error('Malformed update plan');
  const seen = new Set();
  for (const entry of plan.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.id !== 'string' || !entry.id) {
      throw new Error('Malformed update entry');
    }
    if (seen.has(entry.id)) throw new Error(`Duplicate update entry: ${entry.id}`);
    seen.add(entry.id);
    if (!Object.hasOwn(lock.skills, entry.id) || !isDeepStrictEqual(entry.current, lock.skills[entry.id])) {
      throw new Error(`Stale or missing baseline: ${entry.id}`);
    }
    const recordedInvalidRef = entry.status === 'unresolved' && entry.current != null
      && Object.hasOwn(entry.current, 'ref') && isDeepStrictEqual(entry.ref, entry.current.ref);
    if (typeof entry.source !== 'string' || !(entry.ref === null || (typeof entry.ref === 'string' && entry.ref) || recordedInvalidRef)
      || !['update', 'moved', 'unchanged', 'repository-advanced', 'missing', 'ambiguous', 'unresolved'].includes(entry.status)) throw new Error(`Malformed update entry: ${entry.id}`);
    if ((entry.reason !== undefined && typeof entry.reason !== 'string')
      || (entry.candidates !== undefined && (!Array.isArray(entry.candidates)
        || entry.candidates.some((candidate) => typeof candidate !== 'string')))) throw new Error(`Malformed update entry: ${entry.id}`);
    if (entry.status === 'update' || entry.status === 'moved') {
      if (!entry.current || typeof entry.current !== 'object' || Array.isArray(entry.current)) throw new Error(`Malformed update baseline: ${entry.id}`);
      const { repository, reason } = checkGitHubProvenance(entry.current);
      const target = entry.target;
      const parts = typeof target?.skillPath === 'string' ? target.skillPath.split('/') : [];
      const baselineParts = typeof entry.current.skillPath === 'string' ? entry.current.skillPath.split('/') : [];
      if (reason || entry.current.sourceType !== 'github' || repository !== entry.source
        || !/^[a-f0-9]{40}$/iu.test(entry.current.commit ?? '')
        || baselineParts.at(-1) !== 'SKILL.md'
        || !baselineParts.every((part) => portableSegment(part) && fold(part) !== '.git')
        || !/^[a-f0-9]{40}$/u.test(target?.commit ?? '')
        || parts.at(-1) !== 'SKILL.md' || !parts.every((part) => portableSegment(part) && fold(part) !== '.git')) {
        throw new Error(`Malformed update target: ${entry.id}`);
      }
    }
  }
}

function readLock(root) {
  const path = join(root, 'skills-lock.json');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Invalid lock destination');
  const raw = readFileSync(path, 'utf8');
  return { path, raw, lock: parseUniqueJson(raw.replace(/^\uFEFF/u, ''), 'skills-lock.json') };
}

export async function applyUpdatePlan({ repo, plan, acquire = acquireSkillUpdate, restore = restoreSkills,
  preflight = planRestore,
  inventory = writeInventory, generateDefinitions = (root) => generate(root, loadState(root)),
  validate = (root) => validateInstallation(root, { log: (text) => console.error(text) }) } = {}) {
  guardCatalog(repo, { full: true });
  const root = realpathSync.native(repo);
  const original = readLock(root);
  validateUpdatePlan(plan, original.lock);
  const groups = Map.groupBy(plan.entries.filter((entry) => ['update', 'moved'].includes(entry.status)),
    (entry) => `${entry.source}@${entry.target.commit}`);
  const applied = [], skipped = plan.entries.filter((entry) => !['update', 'moved'].includes(entry.status))
    .map(({ id, status, reason }) => ({ id, reason: reason ?? status }));
  const next = structuredClone(original.lock);
  for (const entries of groups.values()) {
    let results;
    try { results = await acquire({ source: entries[0].source, commit: entries[0].target.commit, entries }); }
    catch (error) {
      for (const entry of entries) skipped.push({ id: entry.id, reason: error.message });
      continue;
    }
    for (const entry of entries) {
      const result = results.get(entry.id);
      if (!result || result.commit !== entry.target.commit || result.skillPath !== entry.target.skillPath
        || !/^[a-f0-9]{64}$/u.test(result.computedHash ?? '') || typeof result.skillName !== 'string' || !result.skillName) {
        skipped.push({ id: entry.id, reason: result?.error ?? 'Acquired metadata missing or mismatched' }); continue;
      }
      next.skills[entry.id] = { ...entry.current, commit: entry.target.commit,
        skillPath: entry.target.skillPath, computedHash: result.computedHash };
      if (result.skillName !== entry.id) next.skills[entry.id].skillName = result.skillName;
      else delete next.skills[entry.id].skillName;
      applied.push(entry.id);
    }
  }
  if (!applied.length) return { applied, skipped, acquisitionFailed: groups.size > 0 };
  const restorePlan = await preflight({ repo: root });
  if (restorePlan.blocked) throw new Error(`Unsafe restore destinations: ${restorePlan.errors.join('; ')}`);
  const selected = new Set(applied);
  if (restorePlan.skills.some(({ id, status }) => status === 'removed' || (status !== 'unchanged' && !selected.has(id))))
    throw new Error('Unrelated skills need reconciliation before updating; run npm run catalog:sync.');
  const now = readLock(root);
  if (now.raw !== original.raw) throw new Error('Lock changed during acquisition');
  const staged = join(root, `.skill-update-${randomUUID()}.tmp`);
  let fd;
  let created = false;
  try {
    fd = openSync(staged, 'wx');
    created = true;
    writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`);
    closeSync(fd);
    fd = undefined;
    if (readLock(root).raw !== original.raw) throw new Error('Lock changed during acquisition');
    renameSync(staged, original.path);
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(staged); } catch {} }
    throw error;
  }
  try {
    const result = await restore({ repo: root });
    if (result.errors?.length) throw new Error(result.errors.join('; '));
    await inventory(root);
    await generateDefinitions(root);
    await validate(root);
  } catch (error) {
    throw new Error(`Desired pins saved but synchronization failed: ${error.message}. Retry npm run catalog:sync or revert the desired lock.`, { cause: error });
  }
  return { applied, skipped, acquisitionFailed: false };
}

export async function runUpdateCli(args, { repo = repoRoot, stdout = process.stdout, stderr = process.stderr,
  stdin = process.stdin, planner, apply = applyUpdatePlan, requireManifest = false } = {}) {
  const options = parseUpdateArgs(args);
  guardCatalog(repo, { requireManifest, full: true });
  const root = realpathSync.native(repo);
  let plan;
  if (options.plan) {
    plan = parseUniqueJson(readFileSync(options.plan, 'utf8').replace(/^\uFEFF/u, ''), 'update plan');
  } else {
    const makePlan = planner ?? (await import('./plan-skill-updates.mjs')).planSkillUpdates;
    plan = await makePlan({ repo: root, skills: options.skills, sources: options.sources, ref: options.ref });
  }
  validateUpdatePlan(plan, readLock(root).lock);
  for (const entry of plan.entries.filter(({ status }) => status !== 'unchanged')) {
    if (entry.status === 'update' || entry.status === 'moved') {
      const path = entry.status === 'moved' ? ` ${entry.current.skillPath} -> ${entry.target.skillPath}` : '';
      stderr.write(`${entry.id}: ${entry.status} ${entry.current.commit.slice(0, 8)} -> ${entry.target.commit.slice(0, 8)}${path}\n`);
    } else {
      const details = entry.reason ? ` (${entry.reason})` : entry.candidates?.length ? ` (${entry.candidates.join(', ')})` : '';
      stderr.write(`${entry.id}: ${entry.status}${details}\n`);
    }
  }
  const actionable = plan.entries.filter(({ status }) => status === 'update' || status === 'moved').length;
  const unchanged = plan.entries.filter(({ status }) => status === 'unchanged').length;
  stderr.write(`Skill update plan: ${actionable} actionable, ${unchanged} unchanged, ${plan.entries.length - actionable - unchanged} other.\n`);
  if (options.check || options.dryRun) {
    if (options.json) stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return plan;
  }
  if (actionable && !options.yes) {
    if (!stdin.isTTY) throw new Error('Non-interactive apply requires --yes');
    const prompt = createInterface({ input: stdin, output: stderr });
    let answer;
    try { answer = await prompt.question('Apply these pinned updates? [y/N] '); } finally { prompt.close(); }
    if (!/^y(?:es)?$/iu.test(answer.trim())) throw new Error('Update cancelled');
  }
  const result = await apply({ repo: root, plan });
  const actionableIds = new Set(plan.entries.filter(({ status }) => status === 'update' || status === 'moved').map(({ id }) => id));
  for (const item of result.skipped.filter(({ id }) => actionableIds.has(id))) stderr.write(`${item.id}: acquisition failed (${item.reason})\n`);
  stderr.write(`Applied ${result.applied.length} update(s).\n`);
  if (options.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

if (import.meta.main) {
  try {
    const result = await runUpdateCli(process.argv.slice(2), { requireManifest: true });
    if (result.acquisitionFailed) process.exitCode = 1;
  }
  catch (error) { console.error(`[SKILLS UPDATE] ${error.message}`); process.exitCode = 1; }
}

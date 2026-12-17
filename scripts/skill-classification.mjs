import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describeLockProblem } from './skill-lock-identity.mjs';
import { readUniqueJson } from './unique-json.mjs';

export const repoRoot = fileURLToPath(new URL('../', import.meta.url));
export const workDir = '.runtime/classification';
const registryPath = 'skillsets/assignments.json';
const batchPath = `${workDir}/batch.json`;
const version = 1;
const policies = ['default-candidate', 'opt-in', 'restricted', 'holding'];
const confidences = ['high', 'medium', 'low'];
const categoryId = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const nonempty = (value) => typeof value === 'string' && value.trim() !== '';
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const serialize = (data) => `${JSON.stringify(data, null, 2)}\n`;
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));

export function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function assertList(container, key, label) {
  if (container?.version !== version || !Array.isArray(container[key])) {
    throw new Error(`Invalid ${label} schema; expected version ${version} and ${key} array`);
  }
}

export function classificationState(inventory, taxonomy, registry) {
  assertList(taxonomy, 'categories', 'taxonomy');
  assertList(registry, 'assignments', 'assignment registry');
  const lockProblem = Array.isArray(inventory?.diagnostics) && inventory.diagnostics.find((issue) =>
    issue?.path === 'skills-lock.json' || issue?.code === 'ambiguous-lock');
  if (lockProblem) {
    const description = lockProblem.code === 'invalid-lock' && lockProblem.key === undefined
      ? 'invalid-lock diagnostic for skills-lock.json' : describeLockProblem(lockProblem);
    throw new Error(`Inventory has an ${description}`);
  }
  if (!Array.isArray(inventory?.skills) || !Array.isArray(inventory.diagnostics)
    || inventory.diagnostics.some(({ code }) => !['nested-skill', 'orphan-external'].includes(code))) {
    throw new Error('Inventory is missing or has unresolved diagnostics; run skillset:inventory first');
  }
  const skills = new Map();
  for (const skill of inventory.skills) {
    if (!nonempty(skill?.id) || skills.has(skill.id)
      || typeof skill.description !== 'string' || !nonempty(skill.name)
      || !['custom', 'external'].includes(skill.sourceType)
      || !Number.isSafeInteger(skill.descriptionCharacters) || skill.descriptionCharacters < 0) {
      throw new Error('Invalid or duplicate inventory skill');
    }
    skills.set(skill.id, skill);
  }
  const categories = new Map();
  for (const category of taxonomy.categories) {
    const { id, name, description, dimension, targetSize, activationPolicy } = category ?? {};
    if (typeof id !== 'string' || !categoryId.test(id) || !nonempty(name) || !nonempty(description)
      || !nonempty(dimension) || !Number.isSafeInteger(targetSize) || targetSize < 0
      || !policies.includes(activationPolicy)) {
      throw new Error('Invalid taxonomy category');
    }
    if (categories.has(id)) throw new Error(`Duplicate taxonomy ID: ${id}`);
    categories.set(id, { id, name, description, dimension, targetSize, activationPolicy });
  }
  return { skills, categories, assignments: registry.assignments };
}

export function loadState(repo, inventory) {
  if (inventory === undefined) {
    try {
      inventory = readUniqueJson(join(repo, '.runtime/skill-inventory.json'), 'inventory cache');
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Inventory cache missing; run npm run skillset:inventory first');
      throw error;
    }
  }
  return classificationState(
    inventory,
    readUniqueJson(join(repo, 'skillsets/taxonomy.json'), 'taxonomy'),
    readUniqueJson(join(repo, registryPath), 'assignment registry'),
  );
}

function assignmentIssues(assignment, skill, state) {
  const issues = [];
  const { categories, confidence, reviewRequired, reviewReason } = assignment;
  if (!Array.isArray(categories) || !categories.length) issues.push('missing-categories');
  else {
    if (new Set(categories).size !== categories.length) issues.push('duplicate-category');
    if (categories.some((id) => !state.categories.has(id))) issues.push('unknown-category');
    if (categories.includes('uncategorized') && (categories.length !== 1 || confidence !== 'low')) {
      issues.push('invalid-holding-assignment');
    }
  }
  if (!confidences.includes(confidence)) issues.push('invalid-confidence');
  if (typeof reviewRequired !== 'boolean'
    || (reviewRequired ? !nonempty(reviewReason) || reviewReason.length > 200 : reviewReason !== null)) {
    issues.push('invalid-review');
  }
  return issues;
}

export function assess(state) {
  const issues = [];
  const byId = new Map();
  const invalid = new Set();
  const stale = [];
  for (const assignment of state.assignments) {
    if (!nonempty(assignment?.id)) {
      issues.push({ code: 'invalid-assignment' });
      continue;
    }
    const { id } = assignment;
    if (byId.has(id)) {
      issues.push({ id, code: 'duplicate-assignment' });
      invalid.add(id);
      continue;
    }
    byId.set(id, assignment);
    const skill = state.skills.get(id);
    if (!skill) stale.push(id);
    const entryIssues = assignmentIssues(assignment, skill, state);
    if (entryIssues.length) invalid.add(id);
    for (const code of entryIssues) issues.push({ id, code });
  }

  const pending = [];
  const current = [];
  for (const id of [...state.skills.keys()].sort(compare)) {
    if (!byId.has(id) || invalid.has(id)) pending.push(id);
    else current.push(byId.get(id));
  }
  issues.sort((a, b) => compare(a.id ?? '', b.id ?? '') || compare(a.code, b.code));
  return { byId, issues, pending, current, stale: stale.sort(compare) };
}

function batchIsCurrent(batch, state, byId) {
  return batch?.version === version
    && Array.isArray(batch.skills) && batch.skills.length > 0
    && batch.skills.every((entry) => state.skills.has(entry.id) && Object.hasOwn(entry, 'prior')
      && isDeepStrictEqual(entry.prior, byId.get(entry.id) ?? null));
}

function checkWritableRegistry(issues) {
  if (issues.some(({ code }) => ['duplicate-assignment', 'invalid-assignment'].includes(code))) {
    throw new Error('Resolve malformed or duplicate assignment records before updating the registry');
  }
}

export function prepareBatch(repo, explicitIds = []) {
  const state = loadState(repo);
  const { byId, pending, stale, issues } = assess(state);
  checkWritableRegistry(issues);
  const file = join(repo, batchPath);
  const existing = existsSync(file) ? readUniqueJson(file, 'classification batch') : null;
  if (!explicitIds.length && batchIsCurrent(existing, state, byId)) {
    return { batch: existing, pending: pending.length, stale };
  }
  const ids = [...new Set(explicitIds)].sort(compare);
  for (const id of ids) {
    if (!state.skills.has(id)) throw new Error(`Cannot reclassify unknown skill: ${id}`);
  }
  const skills = [];
  const maxCharacters = 14500;
  let characters = 0;
  for (const id of new Set([...ids, ...pending])) {
    const { name, description, descriptionCharacters, sourceType, manualOnly, path, metadata } = state.skills.get(id);
    const hints = Object.fromEntries(['risk', 'tags', 'category']
      .filter((key) => metadata?.[key] != null).map((key) => [key, metadata[key]]));
    const entry = {
      id, name, description, descriptionCharacters, sourceType, manualOnly: manualOnly ?? false, path,
      metadata: hints, prior: byId.get(id) ?? null,
    };
    const size = JSON.stringify({ id, name, description, metadata: hints }).length;
    if (skills.length && (skills.length >= 40 || characters + size > maxCharacters)) break;
    if (size > maxCharacters) {
      // Keep oversized single entries bounded and explicitly identify the source
      // of the full text so the classifier can retrieve it selectively.
      delete entry.metadata;
      entry.description = [...description].slice(0, 1700).join('');
      entry.truncated = true;
    }
    characters += size;
    skills.push(entry);
  }
  if (ids.some((id) => !skills.some((skill) => skill.id === id))) {
    throw new Error('Explicit reclassifications exceed one batch; request fewer IDs');
  }
  const batch = skills.length ? { version, skills } : null;
  if (batch) writeText(file, serialize(batch));
  else rmSync(file, { force: true });
  return { batch, pending: pending.length, stale };
}

export function applyBatch(repo, decisions) {
  const state = loadState(repo);
  const { byId, issues } = assess(state);
  checkWritableRegistry(issues);
  const file = join(repo, batchPath);
  const batch = existsSync(file) ? readUniqueJson(file, 'classification batch') : null;
  if (!batchIsCurrent(batch, state, byId)) throw new Error('No current batch; prepare a new batch first');
  const expected = new Set(batch.skills.map(({ id }) => id));
  if (!Array.isArray(decisions) || decisions.length !== expected.size
    || expected.size !== batch.skills.length) throw new Error('Batch requires exactly one decision per skill');

  for (const decision of decisions) {
    const { id, categories, confidence, reviewRequired, reviewReason } = decision ?? {};
    if (!expected.delete(id)) throw new Error(`Unexpected or duplicate batch skill: ${id}`);
    const skill = state.skills.get(id);
    const assignment = {
      id,
      categories: Array.isArray(categories) ? [...categories].sort(compare) : categories,
      confidence, reviewRequired, reviewReason,
    };
    const invalid = assignmentIssues(assignment, skill, state);
    if (invalid.length) throw new Error(`Invalid decision for ${id}: ${invalid.join(', ')}`);
    byId.set(id, assignment);
  }

  const assignments = [...byId.values()].sort((a, b) => compare(a.id, b.id));
  writeText(join(repo, registryPath), serialize({ version, assignments }));
  rmSync(file, { force: true });
  return assess({ ...state, assignments });
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        apply: { type: 'string' }, reclassify: { type: 'string', multiple: true }, help: { type: 'boolean' },
      },
    });
    if (values.apply && values.reclassify) throw new Error('Use --apply or --reclassify separately');
    if (values.help) {
      console.log([
        'npm run skillset:classify                             Prepare or resume the next semantic batch.',
        'npm run skillset:classify -- --reclassify ID           Include an already classified skill.',
        'npm run skillset:classify -- --apply FILE              Apply decisions from FILE (or - for stdin).',
        `Read skillsets/taxonomy.json and ${batchPath}; make one decision per batch skill.`,
        'Supply a JSON array with id, categories, confidence, reviewRequired, and reviewReason per decision.',
        'Review reasons should be concise and original. Prepare the next batch after a successful apply.',
      ].join('\n'));
    } else if (values.apply) {
      const input = values.apply === '-' ? 0 : values.apply;
      const result = applyBatch(repoRoot, readUniqueJson(input, 'classification submission'));
      console.log(`Persisted batch: ${result.current.length} current; ${result.pending.length} pending; ${result.stale.length} stale`);
      if (result.stale.length) console.log(`Stale IDs: ${result.stale.join(', ')}`);
    } else {
      const { batch, pending, stale } = prepareBatch(repoRoot, values.reclassify);
      console.log(`${pending} pending; ${stale.length} stale; ${batch?.skills.length ?? 0} in next batch`);
      if (batch) console.log(batchPath);
      if (stale.length) console.log(`Stale IDs: ${stale.join(', ')}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

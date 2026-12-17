import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseUniqueJson } from './unique-json.mjs';
import { guardCatalog } from './catalog-guard.mjs';
import { loadState, prepareBatch, repoRoot, serialize, writeText } from './skill-classification.mjs';
import { skillFolder, checkGitHubProvenance } from './skill-lock-identity.mjs';
import { directory, fold, portableSegment } from './restore-skills-compat.mjs';
import { scanInstalledSkills, writeInventory } from './skill-inventory.mjs';
import { planRestore, restoreSkills } from './restore-skills.mjs';
import { acquireSkillUpdate } from './acquire-skill-update.mjs';
import { generate } from './generate-skillsets.mjs';
import { validateInstallation } from './validate-installation.mjs';
import { parseExternalSource, discoverExternalSkills } from './discover-external-skills.mjs';

const referenceGroups = [
  { folder: 'profiles', label: 'profile', fields: ['include', 'exclude'] },
  { folder: 'skillsets/custom', label: 'custom skillset', fields: ['skills', 'include', 'exclude'] },
];

function readRegular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`Invalid file: ${path}`);
  return readFileSync(path, 'utf8');
}

function parseOptions(args) {
  const [command, ...rest] = args;
  const result = { command, skills: [], all: false, list: false, dryRun: false, yes: false };
  let positionalOnly = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!positionalOnly && arg === '--') { positionalOnly = true; continue; }
    if (positionalOnly) {
      if (result.value !== undefined) throw new Error('Unexpected argument');
      result.value = arg;
    } else if (arg === '--skill') {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value: --skill');
      result.skills.push(value);
    } else if (['--all', '--list', '--dry-run', '--yes'].includes(arg)) {
      const key = { '--all': 'all', '--list': 'list', '--dry-run': 'dryRun', '--yes': 'yes' }[arg];
      if (result[key]) throw new Error(`Duplicate option: ${arg}`);
      result[key] = true;
    } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (result.value !== undefined) throw new Error('Unexpected argument');
    else result.value = arg;
  }
  if (!['list', 'add', 'remove'].includes(command)) throw new Error('Expected add, list, or remove');
  if (new Set(result.skills).size !== result.skills.length) throw new Error('Duplicate skill selector');
  if (command === 'list') {
    if (rest.length) throw new Error('list takes no arguments');
  } else if (!result.value) throw new Error(`Missing ${command === 'add' ? 'source' : 'ID'}`);
  if (command === 'remove' && (result.skills.length || result.all || result.list)) throw new Error('Invalid remove options');
  if (result.all && result.skills.length || result.list && (result.all || result.skills.length)) throw new Error('Conflicting selectors');
  return result;
}

function safePlan(plan, removing) {
  if (plan.blocked) throw new Error(`Unsafe restore destinations: ${plan.errors.join('; ')}`);
  const drift = plan.skills.filter((item) => item.status !== 'unchanged' && !item.orphan && item.id !== removing);
  if (drift.length) throw new Error(`Unrelated restore drift: ${drift.map((item) => `${item.id}: ${item.status}`).join('; ')}`);
}

function assertCollisions(root, lock, source, selected) {
  const known = new Set(Object.keys(lock.skills).map((id) => fold(skillFolder(id))));
  const scanned = scanInstalledSkills(root);
  const bad = scanned.diagnostics.filter(({ code }) => !['nested-skill'].includes(code));
  if (bad.length) throw new Error(`Unsafe inventory: ${bad.map(({ code }) => code).join(', ')}`);
  for (const candidate of scanned.candidates) known.add(fold(skillFolder(candidate.id)));
  const external = join(root, 'external-skills');
  if (directory(external, true)) for (const name of readdirSync(external)) known.add(fold(skillFolder(name)));
  const paths = new Set(Object.values(lock.skills).filter((entry) => entry?.sourceType === 'github'
    && checkGitHubProvenance(entry).repository === source).map((entry) => fold(entry.skillPath ?? '')));
  for (const item of selected) {
    if (typeof item.id !== 'string' || !item.id.trim() || !portableSegment(skillFolder(item.id))) {
      throw new Error(`Invalid destination: ${item.id}`);
    }
    const folder = fold(skillFolder(item.id));
    if (known.has(folder)) throw new Error(`Destination collision: ${item.id}`);
    if (paths.has(fold(item.skillPath))) throw new Error(`Duplicate source/path: ${item.skillPath}`);
    known.add(folder); paths.add(fold(item.skillPath));
  }
}

function referenceSnapshot(root) {
  return Object.fromEntries(referenceGroups.map(({ folder }) => {
    const path = join(root, folder);
    const names = directory(path, true) ? readdirSync(path).filter((name) =>
      name.endsWith('.json') && (folder !== 'profiles' || name !== 'schema.json')).sort() : [];
    return [folder, names];
  }));
}

function cleanupReferences(root, id, snapshot) {
  const files = [];
  const assignment = join(root, 'skillsets', 'assignments.json');
  const raw = readRegular(assignment);
  const registry = parseUniqueJson(raw.replace(/^\uFEFF/u, ''), 'assignment registry');
  if (!Array.isArray(registry.assignments)) throw new Error('Invalid assignment registry');
  const assignments = registry.assignments.filter((entry) => entry?.id !== id);
  files.push({ path: assignment, raw, label: 'skillsets/assignments.json',
    next: assignments.length === registry.assignments.length
    ? raw : serialize({ ...registry, assignments }) });
  for (const { folder, label, fields } of referenceGroups) {
    for (const name of snapshot[folder]) {
      const path = join(root, folder, name);
      const content = readRegular(path);
      const definition = parseUniqueJson(content.replace(/^\uFEFF/u, ''), name);
      const affected = [];
      for (const key of fields) {
        if (definition[key] === undefined) continue;
        if (!Array.isArray(definition[key])) throw new Error(`Invalid ${label} ${key}: ${name}`);
        const filtered = definition[key].filter((value) => value !== id);
        if (filtered.length !== definition[key].length) affected.push(key);
        definition[key] = filtered;
      }
      files.push({ path, raw: content, label: `${folder}/${name}`, affected,
        next: affected.length ? serialize(definition) : content });
    }
  }
  return files;
}

function rejectStaleAssignments(root, selected) {
  const path = join(root, 'skillsets/assignments.json');
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const registry = parseUniqueJson(readRegular(path).replace(/^\uFEFF/u, ''), 'assignment registry');
  if (!Array.isArray(registry.assignments)) throw new Error('Invalid assignment registry');
  for (const { id } of selected) {
    if (registry.assignments.some((entry) => entry?.id === skillFolder(id))) throw new Error(`Stale assignment for new skill: ${id}`);
  }
}

function checkDestinations(root) {
  for (const path of ['skillsets', 'skillsets/definitions', 'skillsets/custom', 'profiles', '.runtime', '.runtime/classification']) {
    directory(join(root, path), true);
  }
  for (const path of ['.runtime/skill-inventory.json', '.runtime/classification/batch.json']) {
    const file = join(root, path);
    if (lstatSync(file, { throwIfNoEntry: false })) readRegular(file);
  }
  const definitions = join(root, 'skillsets/definitions');
  if (directory(definitions, true)) {
    for (const name of readdirSync(definitions).filter((value) => value.endsWith('.json'))) readRegular(join(definitions, name));
  }
}

async function ask(stdin, stderr, prompt) {
  const interface_ = createInterface({ input: stdin, output: stderr });
  try { return await interface_.question(prompt); } finally { interface_.close(); }
}

export async function runManagedSkills(args, { repo = repoRoot, stdout = process.stdout, stderr = process.stderr,
  stdin = process.stdin, localRepositories, tempRoot, requireManifest = false } = {}) {
  const options = parseOptions(args);
  guardCatalog(repo, { requireManifest, full: true });
  const root = realpathSync.native(repo);
  const lockPath = join(root, 'skills-lock.json');
  const raw = readRegular(lockPath);
  const lock = parseUniqueJson(raw.replace(/^\uFEFF/u, ''), 'skills-lock.json');
  if (lock?.version !== 2 || !lock.skills || typeof lock.skills !== 'object' || Array.isArray(lock.skills)) {
    throw new Error('Expected a version 2 Skills CLI lockfile');
  }
  if (options.command === 'list') {
    for (const [id, entry] of Object.entries(lock.skills).sort(([a], [b]) => a.localeCompare(b))) {
      const catalogId = skillFolder(id);
      stdout.write(`${id}\t${entry.source ?? ''}\t${entry.commit ?? ''}\t${entry.skillPath ?? ''}${catalogId !== id ? `\tcatalog: ${catalogId}` : ''}\n`);
    }
    return;
  }
  let selected, parsed, commit, refs = [], referenceFilesSnapshot;
  if (options.command === 'add') {
    parsed = parseExternalSource(options.value);
    if (parsed.skill && (options.skills.length || options.all || options.list)) throw new Error('Conflicting selectors');
    const requested = parsed.skill ? [parsed.skill] : options.skills;
    const localRepository = localRepositories?.get(parsed.source);
    if (localRepositories !== undefined && localRepository === undefined) throw new Error(`No local fixture repository mapped for ${parsed.source}`);
    const found = await discoverExternalSkills({ source: parsed.source, ref: parsed.ref, subpath: parsed.subpath,
      treeRef: parsed.treeRef, localRepository, tempRoot });
    if (found.ref !== undefined) parsed.ref = found.ref;
    commit = found.commit;
    if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error('Invalid discovered commit');
    if (options.list || (!requested.length && !options.all && (stdin.isTTY || options.dryRun))) {
      for (const [index, item] of found.skills.entries()) stdout.write(`${index + 1}. ${item.id}\t${parsed.source}\t${commit}\t${item.skillPath}${item.duplicates?.length ? ' (ambiguous)' : ''}\n`);
    }
    if (options.list || (!requested.length && !options.all && options.dryRun && !stdin.isTTY)) return found;
    checkDestinations(root);
    if (options.all) selected = found.skills;
    else if (requested.length) {
      selected = requested.map((id) => {
        const matches = found.skills.filter((item) => item.id === id);
        if (matches.length !== 1) throw new Error(`Missing or ambiguous skill: ${id}`);
        return matches[0];
      });
    } else {
      if (!stdin.isTTY) throw new Error('Non-interactive apply requires explicit selection and --yes');
      const answer = (await ask(stdin, stderr, 'Select skill numbers (comma-separated; Enter cancels): ')).trim();
      if (!answer) return { cancelled: true };
      const numbers = answer.split(',').map((value) => value.trim());
      if (numbers.some((value) => !/^[1-9]\d*$/u.test(value) || Number(value) > found.skills.length)
        || new Set(numbers).size !== numbers.length) throw new Error('Invalid selection');
      selected = numbers.map((value) => found.skills[Number(value) - 1]);
    }
    if (!selected.length) throw new Error('No skills selected');
    if (selected.some((item) => item.duplicates?.length || found.skills.filter((other) => other.id === item.id).length !== 1)) throw new Error('Ambiguous skill ID');
    assertCollisions(root, lock, parsed.source, selected);
    rejectStaleAssignments(root, selected);
    for (const item of selected) stdout.write(`Add ${item.id}\t${parsed.source}\t${commit}\t${item.skillPath}\n`);
  } else {
    checkDestinations(root);
    if (!Object.hasOwn(lock.skills, options.value)) throw new Error(`Unknown managed skill: ${options.value}`);
    const entry = lock.skills[options.value];
    referenceFilesSnapshot = referenceSnapshot(root);
    refs = cleanupReferences(root, skillFolder(options.value), referenceFilesSnapshot);
    if (JSON.stringify(referenceSnapshot(root)) !== JSON.stringify(referenceFilesSnapshot)) throw new Error('Stale preview: reference files changed');
    stdout.write(`Remove ${options.value}\t${entry.source ?? ''}\t${entry.commit ?? ''}\t${entry.skillPath ?? ''}\n`);
    for (const file of refs.filter(({ raw, next }) => raw !== next)) {
      stdout.write(`  ${file.label}${file.affected?.length ? `: ${file.affected.join(', ')}` : ': assignment'}\n`);
    }
    stdout.write('Rebuild generated definitions and validate installation.\n');
    selected = [{ id: options.value }];
  }
  const removing = options.command === 'remove' ? options.value : undefined;
  await planRestore({ repo: root }).then((plan) => safePlan(plan, removing));
  checkDestinations(root);
  const next = structuredClone(lock);
  if (options.command === 'add') {
    const localRepository = localRepositories?.get(parsed.source);
    const entries = selected.map((item) => ({ id: item.id, target: { skillPath: item.skillPath } }));
    const acquired = await acquireSkillUpdate({ source: parsed.source, commit, entries, localRepository, tempRoot, validateMetadata: true });
    for (const item of selected) {
      const result = acquired.get(item.id);
      if (!result || result.error || result.commit !== commit || result.skillPath !== item.skillPath
        || !/^[a-f0-9]{64}$/u.test(result.computedHash ?? '') || result.skillName !== item.id) {
        throw new Error(`Acquisition failed for ${item.id}: ${result?.error ?? 'metadata mismatch'}`);
      }
      Object.defineProperty(next.skills, item.id, { enumerable: true, configurable: true, writable: true,
        value: { sourceType: 'github', source: parsed.source, commit, skillPath: item.skillPath,
          computedHash: result.computedHash, ...(parsed.ref && !/^[a-f0-9]{40}$/iu.test(parsed.ref) ? { ref: parsed.ref } : {}) } });
    }
  } else delete next.skills[options.value];
  if (options.dryRun) return { selected };
  if (!options.yes) {
    if (!stdin.isTTY) throw new Error('Non-interactive apply requires explicit selection and --yes');
    if (!/^y(?:es)?$/iu.test((await ask(stdin, stderr, `Confirm ${options.command}? [y/N] `)).trim())) return { cancelled: true };
  }
  await planRestore({ repo: root }).then((plan) => safePlan(plan, removing));
  checkDestinations(root);
  if (options.command === 'add') {
    assertCollisions(root, lock, parsed.source, selected);
    rejectStaleAssignments(root, selected);
  }
  if (readRegular(lockPath) !== raw || refs.some((file) => readRegular(file.path) !== file.raw)
    || (referenceFilesSnapshot && JSON.stringify(referenceSnapshot(root)) !== JSON.stringify(referenceFilesSnapshot))) {
    throw new Error('Stale preview: saved state changed');
  }
  const written = [];
  try {
    for (const file of refs) {
      if (file.next !== file.raw) {
        written.push(file);
        writeText(file.path, file.next);
      }
    }
    if (refs.some((file) => readRegular(file.path) !== file.next)
      || (referenceFilesSnapshot && JSON.stringify(referenceSnapshot(root)) !== JSON.stringify(referenceFilesSnapshot))) {
      throw new Error('Stale preview: references changed');
    }
    if (readRegular(lockPath) !== raw) throw new Error('Stale preview: lock changed');
    writeText(lockPath, serialize(next));
  } catch (error) {
    const failures = [];
    for (const file of written.reverse()) {
      try {
        const current = readRegular(file.path);
        if (current === file.raw) continue;
        if (current !== file.next) throw new Error('file changed concurrently');
        writeText(file.path, file.raw);
      } catch (rollback) { failures.push(`${file.label}: ${rollback.message}`); }
    }
    if (failures.length) throw new Error(`${error.message}; reference rollback failed: ${failures.join('; ')}`, { cause: error });
    throw error;
  }
  try {
    await restoreSkills({ repo: root, localRepositories, tempRoot });
    const inventory = writeInventory(root);
    generate(root, loadState(root, inventory));
    validateInstallation(root, { log: (text) => stderr.write(`${text}\n`) });
    if (options.command === 'add') {
      prepareBatch(root);
      stderr.write('New skills need classification. Run npm run skillset:classify and follow README.md.\n');
    }
  } catch (error) {
    throw new Error(`Desired state saved but synchronization failed: ${error.message}. Retry npm run catalog:sync or revert the saved state.`, { cause: error });
  }
  return { applied: selected.map(({ id }) => id) };
}

if (import.meta.main) {
  try { await runManagedSkills(process.argv.slice(2), { requireManifest: true }); }
  catch (error) { console.error(`[SKILLS] ${error.message}`); process.exitCode = 1; }
}

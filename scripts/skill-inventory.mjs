import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, win32 } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { skillFolder, sourceProvenanceProblem } from './skill-lock-identity.mjs';
import { DuplicateJsonMemberError, parseUniqueJson } from './unique-json.mjs';

// Use the pinned Skills CLI's YAML dependency, even if npm does not hoist it.
const { isMap, parseDocument } = createRequire(import.meta.resolve('skills/package.json'))('yaml');
const skillFile = 'SKILL.md';
const lockFile = 'skills-lock.json';
export const externalSkillsDir = 'external-skills';
const outputPath = '.runtime/skill-inventory.json';
const metadataFields = [
  'allowed-tools', 'category', 'compatibility', 'displayName', 'keywords', 'metadata',
  'risk', 'tags', 'user-invocable', 'when_to_use',
];

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const isString = (value) => typeof value === 'string' && value.trim() !== '';
const isMapping = (value) => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

export function isPortableSegment(segment) {
  return segment !== '' && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/u.test(segment)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment);
}

function readPhysical(repo, path, kind, diagnostics, optional = false) {
  try {
    const stat = lstatSync(join(repo, path));
    if (stat.isSymbolicLink()) diagnostics.push({ code: 'unsafe-link', path });
    else if (kind === 'directory' ? stat.isDirectory() : stat.isFile()) return true;
    else diagnostics.push({ code: 'invalid-path', path, reason: `Expected a regular ${kind}` });
  } catch (error) {
    if (!optional || error.code !== 'ENOENT') {
      diagnostics.push({ code: 'invalid-path', path, reason: error.code });
    }
  }
  return false;
}

function discover(repo, segments, sourceType, candidates, diagnostics, includeFlat) {
  for (let depth = 1; depth <= segments.length; depth++) {
    if (!readPhysical(repo, segments.slice(0, depth).join('/'), 'directory', diagnostics, true)) return;
  }

  // Beyond a primary definition, inspect directory entries only to report exclusions.
  // Never read nested SKILL.md contents or follow links, including junctions.
  const root = segments.join('/');
  const pending = [{ path: root, primary: null }];
  while (pending.length) {
    const { path, primary } = pending.pop();
    let entries;
    try {
      entries = readdirSync(join(repo, path), { withFileTypes: true })
        .sort((a, b) => compare(a.name, b.name));
    } catch (error) {
      diagnostics.push({ code: 'invalid-path', path, reason: error.code });
      continue;
    }

    const definition = entries.find((entry) => entry.name === skillFile);
    const definitionPath = `${path}/${skillFile}`;
    if (definition?.isFile()) {
      if (primary) diagnostics.push({ code: 'nested-skill', path: definitionPath, primary });
      else candidates.push({ id: path.split('/').at(-1), sourceType, path: definitionPath });
    }

    for (const entry of entries) {
      const child = `${path}/${entry.name}`;
      if (entry.isSymbolicLink()) diagnostics.push({ code: 'unsafe-link', path: child });
      else if (entry.name === skillFile && !entry.isFile()) {
        diagnostics.push({ code: 'invalid-path', path: child, reason: 'Expected a regular file' });
      } else if (entry.name !== skillFile && entry.name.toLowerCase() === skillFile.toLowerCase()) {
        diagnostics.push({ code: 'invalid-path', path: child, reason: `Expected spelling ${skillFile}` });
      } else if (includeFlat && path === root && !definition && entry.isFile()
        && !entry.name.startsWith('.') && entry.name.endsWith('.md')) {
        candidates.push({ id: entry.name.slice(0, -3), sourceType, path: child });
      } else if (entry.isDirectory()) {
        if (isPortableSegment(entry.name)) {
          pending.push({ path: child, primary: primary ?? (definition ? definitionPath : null) });
        } else {
          diagnostics.push({ code: 'invalid-path', path: child, reason: 'Non-portable directory name' });
        }
      }
    }
  }
}

export function readSkillLock(repo, diagnostics) {
  if (!readPhysical(repo, lockFile, 'file', diagnostics)) return null;
  let lock;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(repo, lockFile)));
    lock = parseUniqueJson(text, lockFile);
  } catch (error) {
    diagnostics.push({ code: 'invalid-lock', path: lockFile, reason: error instanceof DuplicateJsonMemberError
      ? 'Duplicate JSON property in skills-lock.json' : 'Unreadable, malformed or non-UTF-8 skills-lock.json' });
    return null;
  }
  const entries = lock?.skills;
  if (lock?.version !== 2 || !isMapping(entries)) {
    diagnostics.push({ code: 'invalid-lock', path: lockFile, reason: 'Expected a version 2 lock with a skills mapping' });
    return null;
  }

  const keys = Object.keys(entries).sort(compare);
  // Validate every destination before exposing any records to consumers.
  const folders = Map.groupBy(keys, skillFolder);
  const installedPath = (folder) => `${externalSkillsDir}/${folder}/${skillFile}`;
  const previousDiagnostics = diagnostics.length;
  for (const [folder, keys] of folders) {
    if (keys.length > 1) diagnostics.push({ code: 'ambiguous-lock', path: installedPath(folder), keys });
  }
  if (diagnostics.length !== previousDiagnostics) return null;
  const lockRecords = keys.map((key) => {
    const folder = skillFolder(key);
    const path = installedPath(folder);
    const entry = entries[key];
    if (!isString(key) || !isPortableSegment(folder) || !isMapping(entry)) {
      diagnostics.push({ code: 'invalid-lock', path: lockFile, key, reason: 'Invalid lock entry' });
      return null;
    }
    const reason = sourceProvenanceProblem(entry);
    if (reason) {
      diagnostics.push({ code: 'invalid-provenance', path: lockFile, key, reason });
      return null;
    }
    if (entry.skillPath !== undefined && (!isString(entry.skillPath)
      || !entry.skillPath.split('/').every(isPortableSegment))) {
      diagnostics.push({ code: 'invalid-path', path: lockFile, key, reason: 'Invalid upstream skillPath' });
    }
    if ((entry.source !== undefined && !isString(entry.source))
      || (entry.commit !== undefined && !isString(entry.commit))) {
      diagnostics.push({ code: 'invalid-lock', path: lockFile, key, reason: 'Invalid source or revision' });
    }
    // A local source is not a source repository. Omit machine-specific paths.
    let source = entry.sourceType !== 'local' && isString(entry.source) ? entry.source : null;
    if (source && (win32.isAbsolute(source) || /^[a-z]:[^/\\]|^file:/i.test(source))) {
      diagnostics.push({ code: 'invalid-path', path: lockFile, key, reason: 'Non-portable source repository' });
      source = null;
    }
    const commit = isString(entry.commit) ? entry.commit : null;
    return { key, path, source, commit };
  });
  if (diagnostics.length !== previousDiagnostics) return null;
  return { version: lock.version, records: Map.groupBy(lockRecords, (entry) => entry.path) };
}

function canonicalize(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (!Array.isArray(value) && !isMapping(value)) throw new Error('Expected JSON-compatible metadata');
  if (ancestors.has(value)) throw new Error('Circular metadata');
  ancestors.add(value);
  const result = Array.isArray(value)
    ? value.map((item) => canonicalize(item, ancestors))
    : Object.fromEntries(Object.keys(value).sort(compare).map((key) => [key, canonicalize(value[key], ancestors)]));
  ancestors.delete(value);
  return result;
}

function parseFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== 'string') return undefined;
  const flag = value.trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(flag)) return true;
  if (['false', 'no', 'off', '0'].includes(flag)) return false;
  return undefined;
}

export function readSkillMetadata(repo, path, diagnostics, options) {
  if (!readPhysical(repo, path, 'file', diagnostics)) return null;
  let raw;
  try {
    raw = readFileSync(join(repo, path), 'utf8');
  } catch (error) {
    diagnostics.push({ code: 'invalid-path', path, reason: error.code });
    return null;
  }

  return parseSkillMetadata(raw, path, diagnostics, options);
}

export function parseSkillMetadata(raw, path, diagnostics, { allowIncomplete = false } = {}) {
  const opening = /^\uFEFF?---[ \t]*\r?\n/u.exec(raw);
  const afterOpening = opening ? raw.slice(opening[0].length) : '';
  const closing = /^(?:---|\.\.\.)[ \t]*(?=\r?$)/m.exec(afterOpening);
  if (!closing) {
    diagnostics.push({ code: 'invalid-frontmatter', path, reason: 'Missing frontmatter delimiters' });
    return null;
  }

  let data;
  let metadata;
  try {
    const document = parseDocument(afterOpening.slice(0, closing.index), { stringKeys: true });
    const issue = document.errors[0] ?? document.warnings[0];
    if (issue || !isMap(document.contents)) {
      diagnostics.push({
        code: 'invalid-frontmatter', path, reason: issue ? `YAML ${issue.code}` : 'Expected a YAML mapping',
      });
      return null;
    }
    data = document.toJS({ maxAliasCount: 50 });
    if (data.metadata != null && !isMapping(data.metadata)) throw new Error('metadata must be a mapping');
    metadata = canonicalize(Object.fromEntries(metadataFields
      .filter((key) => Object.hasOwn(data, key) && data[key] != null)
      .map((key) => [key, data[key]])));
  } catch {
    diagnostics.push({
      code: 'invalid-frontmatter', path, reason: 'Expected JSON-compatible frontmatter metadata',
    });
    return null;
  }

  const { name, description } = data;
  if (!allowIncomplete) {
    if (!isString(name)) diagnostics.push({ code: 'invalid-frontmatter', path, reason: 'Expected a non-empty name' });
    if (!isString(description)) diagnostics.push({ code: 'missing-description', path });
    if (!isString(name) || !isString(description)) return null;
  }

  // OpenCode's metadata override takes precedence over the top-level flag.
  const autoinvoke = parseFlag(data.metadata?.['opencode/autoinvoke']);
  const manualOnly = autoinvoke === undefined
    ? parseFlag(data['disable-model-invocation']) === true : !autoinvoke;
  return { name: isString(name) ? name : '', description: isString(description) ? description : '', metadata, manualOnly };
}

export function scanInstalledSkills(repo, { includeFlat = false } = {}) {
  const diagnostics = [];
  const candidates = [];
  discover(repo, ['skills'], 'custom', candidates, diagnostics, includeFlat);
  discover(repo, [externalSkillsDir], 'external', candidates, diagnostics, includeFlat);
  candidates.sort((a, b) => compare(a.id, b.id) || compare(a.path, b.path));

  for (const [id, group] of Map.groupBy(candidates, ({ id }) => id)) {
    if (group.length > 1) diagnostics.push({ code: 'duplicate-id', id, paths: group.map(({ path }) => path) });
  }
  for (const [id, group] of Map.groupBy(candidates, ({ id }) => id.toLowerCase())) {
    if (new Set(group.map((item) => item.id)).size > 1) {
      diagnostics.push({ code: 'case-collision', id, paths: group.map(({ path }) => path) });
    }
  }
  return { candidates, diagnostics };
}

export function buildInventory(repo) {
  const { candidates, diagnostics } = scanInstalledSkills(repo);
  const lock = readSkillLock(repo, diagnostics)?.records ?? null;
  const external = candidates.filter(({ sourceType }) => sourceType === 'external');
  const installed = new Set(external.map(({ path }) => path));
  const skills = [];
  for (const { id, sourceType, path } of candidates) {
    const locked = sourceType === 'external' ? lock?.get(path) : undefined;
    if (sourceType === 'external' && lock && !locked) diagnostics.push({ code: 'orphan-external', path });
    const provenance = locked?.length === 1 ? locked[0] : null;
    const fields = readSkillMetadata(repo, path, diagnostics);
    if (!fields) continue;

    skills.push({
      id, name: fields.name, description: fields.description, sourceType,
      source: provenance?.source ?? null, commit: provenance?.commit ?? null, path,
      installed: true, metadata: fields.metadata, manualOnly: fields.manualOnly,
      descriptionCharacters: [...fields.description].length,
    });
  }
  for (const [path, records] of lock ?? []) {
    if (installed.has(path)) continue;
    for (const record of records) {
      const id = skillFolder(record.key);
      skills.push({ id, name: id, description: '', sourceType: 'external',
        source: record.source, commit: record.commit, path, installed: false,
        metadata: {}, manualOnly: false, descriptionCharacters: 0 });
    }
  }
  skills.sort((a, b) => compare(a.id, b.id));
  diagnostics.sort((a, b) => compare(a.code, b.code)
    || compare(a.path ?? a.paths[0], b.path ?? b.paths[0]));
  return {
    summary: {
      discovered: candidates.length,
      custom: candidates.length - external.length,
      external: external.length,
      inventoried: skills.length,
      descriptionCharacters: skills.reduce((total, skill) => total + skill.descriptionCharacters, 0),
    },
    skills,
    diagnostics,
  };
}

export function writeInventory(repo) {
  const inventory = buildInventory(repo);
  const runtime = join(repo, '.runtime');
  try {
    mkdirSync(runtime);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!lstatSync(runtime).isDirectory()) throw new Error('Expected .runtime to be a physical directory');
  const output = join(repo, outputPath);
  try {
    if (!lstatSync(output).isFile()) throw new Error(`Expected ${outputPath} to be a regular file`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Publish a complete file even if inventory generation is interrupted or concurrent.
  const staging = mkdtempSync(join(runtime, '.inventory-'));
  const temporary = join(staging, 'inventory.json');
  try {
    writeFileSync(temporary, `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
    renameSync(temporary, output);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    } finally {
      rmdirSync(staging);
    }
  }
  return inventory;
}

if (import.meta.main) {
  try {
    const start = performance.now();
    const { summary, diagnostics } = writeInventory(fileURLToPath(new URL('../', import.meta.url)));
    const counts = Map.groupBy(diagnostics, ({ code }) => code);
    const issues = [...counts].map(([code, group]) => `${code}: ${group.length}`).join(', ');
    console.log(`Inventory: ${summary.inventoried}/${summary.discovered} skills`
      + ` (${summary.custom} custom, ${summary.external} external), ${Math.round(performance.now() - start)} ms`);
    console.log(`${outputPath}${issues ? ` — ${issues}` : ''}`);
    if (diagnostics.some(({ code }) => !['nested-skill', 'orphan-external'].includes(code))) process.exitCode = 1;
  } catch (error) {
    console.error(`Inventory generation failed: ${error.code ?? error.message}`);
    process.exitCode = 1;
  }
}

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { compare, repoRoot, serialize } from './skill-classification.mjs';
import { readUniqueJson } from './unique-json.mjs';
import { inheritanceIssues } from './generate-skillsets.mjs';
import { loadSkillsets, resolveSkillsets, validateSkillsets } from './skillset.mjs';
import { isSelector, isSourceSelector } from './skill-selectors.mjs';

const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const sortedUnique = (values) => [...new Set(values)].sort(compare);
const inputKeys = ['skillsets', 'include', 'exclude', 'sources'];

export function loadProfiles(repo) {
  const profiles = new Map();
  for (const file of readdirSync(join(repo, 'profiles'), { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    if (!file.name.endsWith('.json') || file.name === 'schema.json') continue;
    const id = file.name.slice(0, -5);
    if (!file.isFile() || !slug.test(id) || id === 'all') throw new Error(`Invalid profile file: ${file.name}`);
    const data = readUniqueJson(join(repo, 'profiles', file.name), 'profile JSON');
    const fields = ['schemaVersion', 'name', 'id', 'description', 'extends', ...inputKeys];
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some((key) => !fields.includes(key))
      || !(data.schemaVersion === 1 && data.name === id && data.id === undefined && Array.isArray(data.skillsets)
        || data.id === id && data.name === undefined && data.schemaVersion === undefined)
      || typeof data.description !== 'string' || !data.description.trim()) throw new Error(`Invalid profile: ${id}`);
    const { id: ignored, ...rest } = data;
    const profile = { ...rest, schemaVersion: 1, name: id };
    for (const key of ['extends', ...inputKeys]) {
      const values = Object.hasOwn(data, key) ? data[key] : [];
      const valid = ['extends', 'skillsets'].includes(key) ? (value) => typeof value === 'string' && slug.test(value)
        : key === 'sources' ? isSourceSelector : isSelector;
      if (!Array.isArray(values) || !values.every(valid) || new Set(values).size !== values.length) throw new Error(`Invalid ${key} in profile: ${id}`);
      profile[key] = [...values].sort(compare);
    }
    profiles.set(id, profile);
  }
  if (!profiles.size) throw new Error('No profiles found');
  const problems = inheritanceIssues(profiles);
  if (problems.length) throw new Error(problems.join('; '));
  return profiles;
}

export function resolveProfiles(catalog, profiles, { names = [], skillsets = [], include = [], exclude = [], sources = [] } = {}) {
  const requested = names.length ? names : ['minimal'];
  const inputs = { skillsets: [...skillsets], include: [...include], exclude: [...exclude], sources: [...sources] };
  const visited = new Set();
  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    if (id === 'all') {
      inputs.include.push(...[...catalog.skills.values()].filter((skill) => skill.installed === true).map(({ id: skillId }) => skillId));
      return;
    }
    const profile = profiles.get(id);
    if (!profile) throw new Error(`Unknown profile: ${id}`);
    for (const parent of profile.extends) visit(parent);
    for (const key of inputKeys) inputs[key].push(...(profile[key] ?? []));
  };
  for (const id of requested) visit(id);
  return resolveSkillsets(catalog, inputs);
}

export function validateProfiles(catalog, profiles) {
  if (!profiles.has('minimal')) throw new Error('Missing default profile: minimal');
  for (const id of profiles.keys()) resolveProfiles(catalog, profiles, { names: [id] });
  return { structurallyValid: true, profiles: [...profiles.keys()] };
}

const usage = `profile list | show PROFILE | search QUERY | compare LEFT RIGHT | validate
profile resolve [PROFILE ...] [--skillset SET] [--include ID_OR_GLOB] [--exclude ID_OR_GLOB] [--source REPOSITORY]`;
export function runProfileCli(args, repo = repoRoot) {
  const [command, ...argv] = args;
  const json = argv.includes('--json');
  try {
    if (command === '--help') return { exitCode: 0, stdout: `${usage}\n`, stderr: '' };
    if (!['list', 'show', 'resolve', 'search', 'compare', 'validate'].includes(command)) throw new Error('Expected list, show, resolve, search, compare, or validate');
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      json: { type: 'boolean' }, help: { type: 'boolean' },
      ...(command === 'resolve' ? Object.fromEntries(['skillset', 'include', 'exclude', 'source'].map((key) => [key, { type: 'string', multiple: true }])) : {}),
    } });
    if (values.help) return { exitCode: 0, stdout: `${usage}\n`, stderr: '' };
    if (['list', 'validate'].includes(command) && positionals.length) throw new Error(`${command} takes no profile arguments`);
    if (command === 'show' && positionals.length !== 1) throw new Error('show requires one profile ID');
    if (command === 'compare' && positionals.length !== 2) throw new Error('compare requires two profile IDs');
    if (command === 'search' && !positionals.length) throw new Error('search requires a query');
    const catalog = loadSkillsets(repo);
    const profiles = loadProfiles(repo);
    const resolve = (names) => resolveProfiles(catalog, profiles, { names });
    let result;
    if (command === 'resolve') result = resolveProfiles(catalog, profiles, { names: positionals, skillsets: values.skillset, include: values.include, exclude: values.exclude, sources: values.source });
    else if (command === 'show') result = { profile: profiles.get(positionals[0]) ?? { name: positionals[0] }, ...resolve(positionals) };
    else if (command === 'compare') {
      const [left, right] = positionals.map((name) => resolve([name]).skills.map(({ id }) => id));
      result = { sharedSkillIds: left.filter((id) => right.includes(id)), leftOnlySkillIds: left.filter ( (id) => !right.includes(id)), rightOnlySkillIds: right.filter((id) => !left.includes(id)) };
    } else if (command === 'validate') {
      validateSkillsets(catalog);
      result = validateProfiles(catalog, profiles);
    } else {
      const query = positionals.join(' ').toLowerCase();
      result = { profiles: [...profiles.values()].filter((profile) => command === 'list' || [profile.name, profile.description, ...profile.skillsets].some((value) => value.toLowerCase().includes(query))) };
    }
    return { exitCode: 0, stdout: json ? serialize(result) : `${JSON.stringify(result, null, 2)}\n`, stderr: '' };
  } catch (error) {
    return json ? { exitCode: 1, stdout: serialize({ error: { message: error.message } }), stderr: '' }
      : { exitCode: 1, stdout: '', stderr: `${error.message}\n` };
  }
}

if (import.meta.main) {
  const { stdout, stderr, exitCode } = runProfileCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = exitCode;
}

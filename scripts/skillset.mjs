import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { assess, compare, loadState, repoRoot, serialize } from './skill-classification.mjs';
import { readUniqueJson } from './unique-json.mjs';
import { catalogBudget, inheritanceIssues } from './generate-skillsets.mjs';
import { isSelector, isSourceSelector, selectIds, selectSources } from './skill-selectors.mjs';

const sortedUnique = (values) => [...new Set(values)].sort(compare);

export function loadSkillsets(repo, state = loadState(repo)) {
  const { byId: assignments, issues } = assess(state);
  if (issues.length) throw new Error(`Invalid classification registry: ${issues.map(({ id, code }) => `${id ?? ''}: ${code}`).join('; ')}`);
  const definitions = new Map();
  for (const file of readdirSync(join(repo, 'skillsets/definitions'), { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    if (!file.name.endsWith('.json')) continue;
    const id = file.name.slice(0, -5);
    if (!file.isFile() || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id)) throw new Error(`Invalid skillset definition file: ${file.name}`);
    const data = readUniqueJson(join(repo, 'skillsets/definitions', file.name), 'skillset definition');
    if (data?.name !== id || typeof data.description !== 'string' || !data.description.trim()
      || Object.keys(data).some((key) => !['name', 'description', 'extends', 'skills'].includes(key))
      || !Array.isArray(data.extends) || !Array.isArray(data.skills) || new Set(data.skills).size !== data.skills.length) {
      throw new Error(`Invalid skillset definition: ${id}`);
    }
    for (const skill of data.skills) if (!state.skills.has(skill)) throw new Error(`Unknown inventory skill ${JSON.stringify(skill)} in skillset: ${id}`);
    definitions.set(id, { id, ...data, extends: [...data.extends].sort(compare), skills: [...data.skills].sort(compare) });
  }
  const generatedProblems = inheritanceIssues(definitions);
  if (generatedProblems.length) throw new Error(generatedProblems.join('; '));
  const customDir = join(repo, 'skillsets/custom');
  if (existsSync(customDir)) for (const file of readdirSync(customDir, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    if (!file.name.endsWith('.json')) continue;
    const id = file.name.slice(0, -5);
    if (!file.isFile() || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id) || definitions.has(id) || state.categories.has(id)) throw new Error(`Invalid or colliding custom skillset file: ${file.name}`);
    const data = readUniqueJson(join(customDir, file.name), 'custom skillset');
    const keys = ['skills', 'include', 'exclude', 'sources', 'extends', 'skillsets'];
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.name !== id || typeof data.description !== 'string' || !data.description.trim()
      || Object.keys(data).some((key) => !['name', 'description', ...keys].includes(key))) throw new Error(`Invalid custom skillset: ${id}`);
    const item = { id, ...data };
    for (const key of keys) {
      const values = Object.hasOwn(data, key) ? data[key] : [];
      const valid = ['extends', 'skillsets'].includes(key) ? (value) => typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value)
        : key === 'sources' ? isSourceSelector : isSelector;
      if (!Array.isArray(values) || !values.every(valid) || new Set(values).size !== values.length) throw new Error(`Invalid ${key} in custom skillset: ${id}`);
      item[key] = [...values].sort(compare);
    }
    for (const skill of item.skills) if (!state.skills.has(skill)) throw new Error(`Unknown inventory skill ${JSON.stringify(skill)} in skillset: ${id}`);
    definitions.set(id, item);
  }
  const graph = new Map([...definitions].map(([id, definition]) => [id, { extends: definition.skillsets
    ? [...new Set([...definition.extends, ...definition.skillsets])] : definition.extends }]));
  const problems = inheritanceIssues(graph);
  if (problems.length) throw new Error(problems.join('; '));
  return { skills: state.skills, categories: state.categories, assignments, definitions };
}

export function skillWarnings(catalog, skill) {
  const warnings = [];
  for (const id of catalog.assignments.get(skill.id)?.categories ?? []) {
    if (catalog.categories.get(id)?.activationPolicy === 'restricted') warnings.push(`restricted: ${id}`);
  }
  const risk = skill.metadata?.risk ?? skill.metadata?.metadata?.risk;
  if (typeof risk === 'string' && ['high', 'critical', 'dangerous'].includes(risk.trim().toLowerCase())) warnings.push(`risk: ${risk}`);
  return warnings;
}

export function resolveSkillsets(catalog, { skillsets = [], include = [], exclude = [], sources = [] } = {}) {
  const selected = selectIds(catalog.skills, include);
  for (const id of selectSources(catalog.skills, sources)) selected.add(id);
  const exclusions = [...exclude];
  const visited = new Set();
  const visit = (id) => {
    if (visited.has(id)) return;
    const definition = catalog.definitions.get(id);
    if (!definition) throw new Error(`Unknown skillset: ${id}`);
    visited.add(id);
    for (const parent of definition.extends) visit(parent);
    for (const parent of definition.skillsets ?? []) visit(parent);
    for (const skill of definition.skills) {
      if (!catalog.skills.has(skill)) throw new Error(`Unknown inventory skill: ${skill}`);
      selected.add(skill);
    }
    for (const skill of selectIds(catalog.skills, definition.include ?? [])) selected.add(skill);
    for (const skill of selectSources(catalog.skills, definition.sources ?? [])) selected.add(skill);
    exclusions.push(...(definition.exclude ?? []));
  };
  for (const id of skillsets) visit(id);
  const excludedCount = [...selectIds(catalog.skills, exclusions)].filter((id) => selected.delete(id)).length;
  const skills = sortedUnique(selected).map((id) => catalog.skills.get(id));
  return { skills, excludedCount, selectedCount: skills.length };
}

export function validateSkillsets(catalog) {
  for (const id of catalog.definitions.keys()) resolveSkillsets(catalog, { skillsets: [id] });
}

const usage = `skillset list [--sort id|members|tokens] | show SET | search QUERY
skillset resolve [SET ...] [--include ID_OR_GLOB] [--exclude ID_OR_GLOB] [--source REPOSITORY]`;
export function runCli(args, repo = repoRoot) {
  const [command, ...argv] = args;
  const json = argv.includes('--json');
  try {
    if (command === '--help') return { exitCode: 0, stdout: `${usage}\n`, stderr: '' };
    if (!['list', 'show', 'resolve', 'search'].includes(command)) throw new Error('Expected list, show, resolve, or search');
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      json: { type: 'boolean' }, help: { type: 'boolean' },
      ...(command === 'resolve' ? Object.fromEntries(['include', 'exclude', 'source'].map((key) => [key, { type: 'string', multiple: true }])) : {}),
      ...(command === 'list' ? { filter: { type: 'string' }, sort: { type: 'string' } } : {}),
    } });
    if (values.help) return { exitCode: 0, stdout: `${usage}\n`, stderr: '' };
    if (command === 'show' && positionals.length !== 1) throw new Error('show requires exactly one skillset ID');
    if (command === 'list' && positionals.length) throw new Error('list takes no skillset IDs');
    if (command === 'list' && values.sort !== undefined && !['id', 'members', 'tokens'].includes(values.sort)) {
      throw new Error('--sort must be id, members, or tokens');
    }
    if (command === 'search' && !positionals.length) throw new Error('search requires a query');
    const catalog = loadSkillsets(repo);
    let result;
    if (command === 'resolve') result = resolveSkillsets(catalog, { skillsets: positionals, include: values.include, exclude: values.exclude, sources: values.source });
    else if (command === 'show') {
      const definition = catalog.definitions.get(positionals[0]);
      if (!definition) throw new Error(`Unknown skillset: ${positionals[0]}`);
      result = { definition, ...resolveSkillsets(catalog, { skillsets: positionals }) };
    } else {
      const query = (command === 'search' ? positionals.join(' ') : values.filter ?? '').toLowerCase();
      const entries = [...catalog.definitions.values()].map((item) => {
        const { skills } = resolveSkillsets(catalog, { skillsets: [item.id] });
        return { item, skills };
      }).filter(({ item, skills }) =>
        [item.id, item.description, ...skills.map(({ id }) => id)].some((text) => text.toLowerCase().includes(query)));
      const sort = values.sort ?? 'id';
      entries.sort((a, b) => {
        if (sort === 'members') return b.skills.length - a.skills.length || compare(a.item.id, b.item.id);
        if (sort === 'tokens') return catalogBudget(b.skills).estimatedCatalogTokens
          - catalogBudget(a.skills).estimatedCatalogTokens || compare(a.item.id, b.item.id);
        return compare(a.item.id, b.item.id);
      });
      result = { skillsets: entries.map(({ item }) => item) };
    }
    return { exitCode: 0, stdout: json ? serialize(result) : `${JSON.stringify(result, null, 2)}\n`, stderr: '' };
  } catch (error) {
    return json ? { exitCode: 1, stdout: serialize({ error: { message: error.message } }), stderr: '' }
      : { exitCode: 1, stdout: '', stderr: `${error.message}\n` };
  }
}

if (import.meta.main) {
  const { exitCode, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = exitCode;
}

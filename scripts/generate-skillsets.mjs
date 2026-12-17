import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assess, compare, loadState, repoRoot, serialize, workDir, writeText } from './skill-classification.mjs';

const definitionsPath = 'skillsets/definitions';

// Ignore only Git checkout newline conversion when comparing generated files.
const matchesDefinition = (raw, canonical) => raw.replaceAll('\r\n', '\n') === canonical;

export function definitionsFrom(state) {
  const { current, issues } = assess(state);
  if (issues.length) throw new Error(`Classification validation failed (${issues.length}): ${
    issues.slice(0, 8).map(({ id, code }) => `${code}${id ? `: ${id}` : ''}`).join('; ')}`);
  const members = new Map();
  for (const { id, categories } of current) {
    for (const category of categories) {
      if (!members.has(category)) members.set(category, new Set());
      members.get(category).add(id);
    }
  }
  return new Map([...members.keys()].sort(compare).map((id) => [id, {
    name: id,
    description: state.categories.get(id).description,
    extends: [],
    skills: [...members.get(id)].sort(compare),
  }]));
}

function definitionFiles(repo) {
  const directory = join(repo, definitionsPath);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(({ name }) => name.endsWith('.json')).sort((a, b) => compare(a.name, b.name));
}

export function generate(repo, state) {
  const expected = definitionsFrom(state);
  const directory = join(repo, definitionsPath);
  for (const file of definitionFiles(repo)) {
    const id = file.name.slice(0, -5);
    const path = join(directory, file.name);
    if (!file.isFile()) throw new Error(`Expected regular definition file: ${file.name}`);
    const old = JSON.parse(readFileSync(path, 'utf8'));
    if (old?.name !== id || !Array.isArray(old.extends) || !Array.isArray(old.skills)) {
      throw new Error(`Unrecognized file in generated definitions: ${file.name}`);
    }
    if (!state.categories.has(id)) throw new Error(`Unexpected definition: ${id}`);
    expected.set(id, { name: id, description: old.description, extends: old.extends,
      skills: expected.get(id)?.skills ?? [] });
  }
  for (const [id, definition] of expected) {
    const file = join(directory, `${id}.json`);
    const contents = serialize(definition);
    if (!existsSync(file) || !matchesDefinition(readFileSync(file, 'utf8'), contents)) writeText(file, contents);
  }
  return expected.size;
}

export function inheritanceIssues(definitions) {
  const issues = [];
  const visited = new Set();
  const active = new Set();
  function visit(id) {
    if (active.has(id)) {
      issues.push(`Inheritance cycle at ${id}`);
      return;
    }
    if (visited.has(id)) return;
    active.add(id);
    const parents = definitions.get(id)?.extends;
    if (!Array.isArray(parents) || new Set(parents).size !== parents.length) {
      issues.push(`Invalid inheritance list: ${id}`);
    } else {
      for (const parent of parents) {
        if (typeof parent !== 'string' || !definitions.has(parent)) issues.push(`Unresolved inheritance reference: ${id}`);
        else visit(parent);
      }
    }
    active.delete(id);
    visited.add(id);
  }
  for (const id of definitions.keys()) visit(id);
  return issues;
}

export function validateDefinitions(repo, state) {
  const expected = definitionsFrom(state);
  const actual = new Map();
  const issues = [];
  for (const file of definitionFiles(repo)) {
    const id = file.name.slice(0, -5);
    if (!file.isFile()) {
      issues.push(`Expected regular definition file: ${file.name}`);
      continue;
    }
    try {
      const raw = readFileSync(join(repo, definitionsPath, file.name), 'utf8');
      const definition = JSON.parse(raw);
      actual.set(id, definition);
      if (!state.categories.has(id)) issues.push(`Unexpected definition: ${id}`);
      else if (definition?.name !== id || typeof definition.description !== 'string' || !definition.description.trim()
        || !Array.isArray(definition.extends) || !Array.isArray(definition.skills)
        || !matchesDefinition(raw, serialize({ name: id, description: definition.description,
          extends: definition.extends, skills: expected.get(id)?.skills ?? [] }))) {
        issues.push(`Definition differs from generated output: ${id}`);
      }
    } catch {
      issues.push(`Invalid JSON definition: ${id}`);
    }
  }
  for (const id of expected.keys()) {
    if (!actual.has(id)) issues.push(`Missing definition: ${id}`);
  }
  return [...issues, ...inheritanceIssues(actual)].sort(compare);
}

const characters = (text) => [...text].length;
const estimate = (count) => Math.ceil(count / 4);

export function catalogBudget(skills) {
  const descriptionCharacters = skills.reduce((sum, skill) => sum + skill.descriptionCharacters, 0);
  const estimatedDescriptionTokens = estimate(descriptionCharacters);
  const estimatedCatalogOverhead = 20 + skills.reduce(
    (sum, { id, name }) => sum + estimate(characters(id) + characters(name) + 32), 0,
  );
  const largestDescriptions = skills.map(({ id, descriptionCharacters: count }) => ({
    id, characters: count, estimatedTokens: estimate(count),
  })).sort((a, b) => b.characters - a.characters || compare(a.id, b.id)).slice(0, 5);
  return {
    skillCount: skills.length, descriptionCharacters, estimatedDescriptionTokens, estimatedCatalogOverhead,
    estimatedCatalogTokens: estimatedDescriptionTokens + estimatedCatalogOverhead, largestDescriptions,
  };
}

export function classificationReport(state) {
  const { current, pending, stale, issues } = assess(state);
  const reviewed = new Set(current.filter(({ reviewRequired }) => reviewRequired).map(({ id }) => id));
  const assignedByCategory = new Map([...state.categories.keys()].sort(compare).map((id) => [id, []]));
  const confidence = { high: 0, medium: 0, low: 0 };
  let totalMemberships = 0;
  for (const assignment of current) {
    totalMemberships += assignment.categories.length;
    confidence[assignment.confidence]++;
    for (const category of assignment.categories) assignedByCategory.get(category).push(assignment.id);
  }
  const restricted = new Set();
  const catalogs = [];
  for (const [id, members] of assignedByCategory) {
    if (!members.length) continue;
    const category = state.categories.get(id);
    if (category.activationPolicy === 'restricted') for (const skill of members) restricted.add(skill);
    const budget = catalogBudget(members.map((skill) => state.skills.get(skill)));
    catalogs.push({
      id, activationPolicy: category.activationPolicy, targetSize: category.targetSize,
      ...budget, reviewRequired: members.filter((skill) => reviewed.has(skill)).length,
      recommendation: category.targetSize && (members.length > category.targetSize || budget.estimatedCatalogTokens > 8000)
        ? 'Compose narrower categories or subdivide this capability into reusable scopes.' : null,
    });
  }
  return {
    version: 1,
    estimation: {
      description: 'Ceiling of combined Unicode description characters divided by four.',
      overhead: '20 estimated header tokens plus, per skill, ceiling of (ID characters + display name characters + 32 assumed wrapper characters) divided by four.',
      total: 'Estimated description tokens plus estimated catalog overhead; excludes base prompt and session tokens.',
      measuredReference: { fullCatalogInputTokensApprox: 78700, twoPermittedSkillsInputTokensApprox: 5450 },
    },
    summary: {
      inventory: state.skills.size, classified: current.length, pending: pending.length, stale: stale.length,
      uncategorized: assignedByCategory.get('uncategorized')?.length ?? 0,
      multiplyClassified: current.filter(({ categories }) => categories.length > 1).length,
      averageCategories: current.length ? totalMemberships / current.length : 0,
      taxonomyCategories: state.categories.size, nonemptySkillsets: catalogs.length,
      coveragePercent: state.skills.size ? 100 * current.length / state.skills.size : 100,
      confidence, reviewRequired: reviewed.size, restrictedSkills: restricted.size,
    },
    core: (assignedByCategory.get('core') ?? []).map((id) => ({
      id, sourceType: state.skills.get(id).sourceType, reviewRequired: reviewed.has(id),
    })),
    restrictedSkillsets: catalogs.filter(({ activationPolicy }) => activationPolicy === 'restricted')
      .map(({ id, skillCount, reviewRequired }) => ({ id, skillCount, reviewRequired })),
    skillsets: catalogs,
    largestSkillsets: [...catalogs].sort((a, b) =>
      b.estimatedCatalogTokens - a.estimatedCatalogTokens || compare(a.id, b.id)).slice(0, 10)
      .map(({ id, skillCount, estimatedCatalogTokens }) => ({ id, skillCount, estimatedCatalogTokens })),
    pending,
    stale,
    issues,
  };
}

if (import.meta.main) {
  try {
    const [command] = process.argv.slice(2);
    const state = loadState(repoRoot);
    if (command === 'generate') console.log(`Generated ${generate(repoRoot, state)} skillsets`);
    else if (command === 'validate') {
      const problems = validateDefinitions(repoRoot, state);
      if (problems.length) throw new Error(problems.join('\n'));
      console.log(`Validated ${state.skills.size} assignments and generated definitions`);
    } else if (command === 'report') {
      const report = classificationReport(state);
      const reportPath = `${workDir}/report.json`;
      writeText(join(repoRoot, reportPath), serialize(report));
      const { classified, inventory, pending } = report.summary;
      console.log(`${classified}/${inventory} classified, ${pending} pending; ${reportPath}`);
    } else throw new Error('Expected generate, validate, or report');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

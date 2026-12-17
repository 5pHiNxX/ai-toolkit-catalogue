import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildInventory, writeInventory } from './skill-inventory.mjs';

const outputPath = '.runtime/skill-inventory.json';

function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'toolkit-skill-inventory-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  lock(repo, {});
  return repo;
}

function write(repo, path, contents) {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, 'utf8');
}

function lock(repo, skills) {
  write(repo, 'skills-lock.json', JSON.stringify({ version: 2, skills }));
}

function skill(repo, dir, frontmatter = 'name: Display name\ndescription: A description') {
  write(repo, `${dir}/SKILL.md`, `---\n${frontmatter}\n---\nSkill body\n`);
}

function directoryLink(target, link) {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('discovers custom skills only in the configured roots and uses the directory ID', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/group/custom-id');
  skill(repo, '.opencode/skills/ignored');
  skill(repo, 'other-copy/skills/ignored');
  const { skills, summary, diagnostics } = buildInventory(repo);
  assert.deepEqual(summary, {
    discovered: 1, custom: 1, external: 0, inventoried: 1, descriptionCharacters: 13,
  });
  assert.deepEqual(diagnostics, []);
  assert.equal(skills[0].id, 'custom-id');
  assert.equal(skills[0].name, 'Display name');
  assert.equal(skills[0].sourceType, 'custom');
  assert.equal(skills[0].path, 'skills/group/custom-id/SKILL.md');
  assert.equal(skills[0].source, null);
  assert.equal(skills[0].commit, null);
  assert.deepEqual(skills[0].metadata, {});
  assert.equal(skills[0].manualOnly, false);
});

test('matches external skills by the installed form of the lock key', (t) => {
  const repo = fixture(t);
  skill(repo, 'external-skills/renamed-skill', 'name: Original Skill\ndescription: Shared skill');
  lock(repo, {
    'Renamed Skill': {
      skillName: 'Original Skill',
      skillPath: 'upstream/skills/another-folder/SKILL.md',
      sourceType: 'github',
      source: 'example-owner/example-repository',
      commit: 'a'.repeat(40),
      computedHash: 'b'.repeat(64),
    },
  });
  const { skills, summary, diagnostics } = buildInventory(repo);
  assert.equal(summary.external, 1);
  assert.deepEqual(diagnostics, []);
  assert.equal(skills[0].id, 'renamed-skill');
  assert.equal(skills[0].name, 'Original Skill');
  assert.equal(skills[0].path, 'external-skills/renamed-skill/SKILL.md');
  assert.equal(skills[0].sourceType, 'external');
  assert.equal(skills[0].source, 'example-owner/example-repository');
  assert.equal(skills[0].commit, 'a'.repeat(40));
  assert.equal(skills[0].installed, true);
  assert.equal(Object.hasOwn(skills[0], 'fingerprint'), false);
});

test('parses YAML quotes, comments, aliases, and structured frontmatter', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/yaml', [
    "name: 'Reader''s guide: #1'",
    'description: "Text with a # sign" # comment',
    'tags: &tags [one, two]',
    'metadata: { tags: *tags, flags: { enabled: true, count: 2 } }',
    'category: docs',
  ].join('\n'));
  const [entry] = buildInventory(repo).skills;
  assert.equal(entry.name, "Reader's guide: #1");
  assert.equal(entry.description, 'Text with a # sign');
  assert.deepEqual(entry.metadata, {
    category: 'docs',
    metadata: { flags: { count: 2, enabled: true }, tags: ['one', 'two'] },
    tags: ['one', 'two'],
  });
});

test('preserves complete multiline descriptions and counts Unicode characters', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/literal', 'name: Literal\ndescription: |\n  First 📚 line\n  Second line');
  skill(repo, 'skills/folded', 'name: Folded\ndescription: >-\n  First\n  line\n\n  Second line');
  const [folded, literal] = buildInventory(repo).skills;
  assert.equal(folded.description, 'First line\nSecond line');
  assert.equal(literal.description, 'First 📚 line\nSecond line\n');
  assert.equal(literal.descriptionCharacters, 25);
});

test('accepts UTF-8 BOM, CRLF, and an end-of-file closing delimiter', (t) => {
  const repo = fixture(t);
  write(repo, 'skills/crlf/SKILL.md', '\uFEFF---\r\nname: Example\r\ndescription: |-\r\n  A\r\n  B\r\n---');
  const { skills, diagnostics } = buildInventory(repo);
  assert.deepEqual(diagnostics, []);
  assert.equal(skills[0].description, 'A\nB');
});

test('matches OpenCode manual-only flag values and override precedence', (t) => {
  const repo = fixture(t);
  const base = 'name: Example\ndescription: Example';
  skill(repo, 'skills/disabled', `${base}\ndisable-model-invocation: " yes "`);
  skill(repo, 'skills/force-automatic', `${base}\ndisable-model-invocation: true\nmetadata: { opencode/autoinvoke: 1 }`);
  skill(repo, 'skills/force-manual', `${base}\ndisable-model-invocation: false\nmetadata: { opencode/autoinvoke: off }`);
  skill(repo, 'skills/ignore-object', `${base}\ndisable-model-invocation: true\nmetadata: { opencode/autoinvoke: { toString: invalid } }`);
  assert.deepEqual(buildInventory(repo).skills.map(({ manualOnly }) => manualOnly), [true, false, true, true]);
});

test('reports duplicate IDs and retains both valid entries', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/shared');
  skill(repo, 'external-skills/shared');
  lock(repo, { shared: {} });
  const { diagnostics, skills } = buildInventory(repo);
  assert.equal(skills.length, 2);
  assert.deepEqual(diagnostics, [{
    code: 'duplicate-id', id: 'shared',
    paths: ['external-skills/shared/SKILL.md', 'skills/shared/SKILL.md'],
  }]);
});

test('reports case-insensitive ID collisions on all file systems', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/group-a/Example');
  skill(repo, 'skills/group-b/example');
  assert.deepEqual(buildInventory(repo).diagnostics, [{
    code: 'case-collision', id: 'example',
    paths: ['skills/group-a/Example/SKILL.md', 'skills/group-b/example/SKILL.md'],
  }]);
});

test('reports nested skill paths without opening their frontmatter', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/primary');
  write(repo, 'skills/primary/examples/one/SKILL.md', 'Not valid frontmatter');
  skill(repo, 'skills/primary/examples/one/deeper/two');
  const { diagnostics, skills } = buildInventory(repo);
  assert.deepEqual(skills.map(({ id }) => id), ['primary']);
  const primary = 'skills/primary/SKILL.md';
  assert.deepEqual(diagnostics, [
    { code: 'nested-skill', path: 'skills/primary/examples/one/SKILL.md', primary },
    { code: 'nested-skill', path: 'skills/primary/examples/one/deeper/two/SKILL.md', primary },
  ]);
});

test('reports missing fields, invalid YAML, and missing frontmatter', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/no-name', 'description: Example');
  skill(repo, 'skills/no-description', 'name: No description');
  skill(repo, 'skills/blank-description', 'name: Example\ndescription: " "');
  skill(repo, 'skills/invalid', 'name: [unclosed');
  skill(repo, 'skills/invalid-metadata', 'name: Example\ndescription: Example\nmetadata: [not, a, mapping]');
  write(repo, 'skills/no-frontmatter/SKILL.md', '# Skill body');
  skill(repo, 'skills/valid', 'name: Example\ndescription: Example\nmetadata: null');
  const { diagnostics, summary, skills } = buildInventory(repo);
  assert.equal(summary.discovered, 7);
  assert.deepEqual(skills.map(({ id }) => id), ['valid']);
  assert.deepEqual(diagnostics.map(({ code, path }) => [code, path]), [
    ['invalid-frontmatter', 'skills/invalid-metadata/SKILL.md'],
    ['invalid-frontmatter', 'skills/invalid/SKILL.md'],
    ['invalid-frontmatter', 'skills/no-frontmatter/SKILL.md'],
    ['invalid-frontmatter', 'skills/no-name/SKILL.md'],
    ['missing-description', 'skills/blank-description/SKILL.md'],
    ['missing-description', 'skills/no-description/SKILL.md'],
  ]);
});

test('rejects custom YAML tags, duplicate keys, and circular metadata', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/custom-tag', 'name: !unexpected Example\ndescription: Example');
  skill(repo, 'skills/duplicate-key', 'name: First\nname: Second\ndescription: Example');
  skill(repo, 'skills/cycle', 'name: Example\ndescription: Example\nmetadata: &loop { cycle: *loop }');
  const { diagnostics, skills } = buildInventory(repo);
  assert.deepEqual(skills, []);
  assert.deepEqual(diagnostics.map(({ code }) => code), Array(3).fill('invalid-frontmatter'));
});

test('inventories missing locked and orphaned external skills', (t) => {
  const repo = fixture(t);
  skill(repo, 'external-skills/orphan');
  lock(repo, { 'not-installed': { source: 'c/three' } });
  const { diagnostics, skills } = buildInventory(repo);
  assert.deepEqual(diagnostics, [
    { code: 'orphan-external', path: 'external-skills/orphan/SKILL.md' },
  ]);
  assert.equal(skills[0].installed, false);
  assert.equal(skills[0].source, 'c/three');
  assert.equal(skills[1].installed, true);
});

test('reports invalid paths and omits machine-specific local sources', (t) => {
  const repo = fixture(t);
  write(repo, 'skills/wrong-case/skill.md', 'Not a valid path');
  skill(repo, 'external-skills/local-skill');
  lock(repo, {
    'local-skill': { sourceType: 'local', source: repo, skillPath: '../SKILL.md' },
  });
  const inventory = buildInventory(repo);
  assert.equal(inventory.skills[0].source, null);
  assert.deepEqual(inventory.diagnostics.map(({ code, path }) => [code, path]), [
    ['invalid-path', 'skills-lock.json'],
    ['invalid-path', 'skills/wrong-case/skill.md'],
  ]);
  assert.ok(!JSON.stringify(inventory).includes(repo));
});

test('validates the pinned project provider relationships without inventing transport aliases', (t) => {
  const repo = fixture(t);
  skill(repo, 'external-skills/example');
  for (const [sourceType, source, sourceUrl, conflictingUrl] of [
    ['git', 'git@example.test:org/repo.git', 'git@example.test:org/repo.git', 'git@example.test:org/other.git'],
    ['git', 'ssh://git@example.test/org/repo.git', 'ssh://git@example.test/org/repo.git', 'ssh://git@example.test/org/other.git'],
    ['git', 'org/repo', 'https://github.com/ORG/repo.git', 'https://other.test/ORG/repo.git'],
    ['gitlab', 'https://gitlab.com/group/subgroup/repo.git', 'https://gitlab.com/group/subgroup/repo.git', 'https://gitlab.com/group/other.git'],
    ['download', 'https://example.test/skill.zip', 'https://example.test/skill.zip', 'https://example.test/other.zip'],
    ['download', 'notion', 'notion://packs/sample', 'notion://packs/%zz'],
    ['well-known', 'example.test', 'https://www.example.test/catalog?version=1', 'https://other.test/catalog'],
  ]) {
    lock(repo, { example: { sourceType, source, sourceUrl } });
    const inventory = buildInventory(repo);
    assert.deepEqual(inventory.diagnostics, [], sourceType);
    assert.equal(inventory.skills[0].source, source);
    lock(repo, { example: { sourceType, source, sourceUrl: conflictingUrl } });
    const rejected = buildInventory(repo);
    assert.deepEqual(rejected.diagnostics, [
      { code: 'invalid-provenance', path: 'skills-lock.json', key: 'example', reason: 'Conflicting or unsupported sourceUrl' },
    ], sourceType);
    assert.equal(rejected.skills[0].source, null);
  }
});

test('does not follow linked roots, linked skill directories, or linked primary definitions', (t) => {
  const repo = fixture(t);
  skill(repo, 'outside/target');
  skill(repo, 'skills/real');
  directoryLink(join(repo, 'outside'), join(repo, 'external-skills'));
  directoryLink(join(repo, 'outside/target'), join(repo, 'skills/linked-directory'));
  const linkedPrimary = join(repo, 'skills/linked-primary/SKILL.md');
  mkdirSync(dirname(linkedPrimary));
  try {
    symlinkSync(join(repo, 'outside/target/SKILL.md'), linkedPrimary, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    directoryLink(join(repo, 'outside/target'), linkedPrimary);
  }
  skill(repo, 'skills/linked-primary/template');
  const { diagnostics, skills } = buildInventory(repo);
  assert.deepEqual(skills.map(({ id }) => id), ['real']);
  assert.deepEqual(diagnostics, [
    { code: 'nested-skill', path: 'skills/linked-primary/template/SKILL.md', primary: 'skills/linked-primary/SKILL.md' },
    { code: 'unsafe-link', path: 'external-skills' },
    { code: 'unsafe-link', path: 'skills/linked-directory' },
    { code: 'unsafe-link', path: 'skills/linked-primary/SKILL.md' },
  ]);
});

test('does not write through a linked runtime directory', (t) => {
  const repo = fixture(t);
  write(repo, 'outside/skill-inventory.json', 'original');
  directoryLink(join(repo, 'outside'), join(repo, '.runtime'));
  assert.throws(() => writeInventory(repo), /physical directory/);
  assert.equal(readFileSync(join(repo, 'outside/skill-inventory.json'), 'utf8'), 'original');
});

test('writes byte-identical JSON and sorts IDs independently of creation order', (t) => {
  const repo = fixture(t);
  skill(repo, 'skills/z-last');
  skill(repo, 'skills/a-first');
  skill(repo, 'skills/M-middle');
  writeInventory(repo);
  const first = readFileSync(join(repo, outputPath));
  const inventory = writeInventory(repo);
  assert.deepEqual(first, readFileSync(join(repo, outputPath)));
  assert.deepEqual(JSON.parse(first), inventory);
  assert.deepEqual(inventory.skills.map(({ id }) => id), ['M-middle', 'a-first', 'z-last']);
});

test('preserves metadata across formatting and lock revisions without fingerprints', (t) => {
  const repo = fixture(t);
  const dir = 'external-skills/stable';
  skill(repo, dir, 'name: Example\ndescription: Description\nmetadata: {a: 1, b: [one, two]}');
  lock(repo, { stable: { source: 'owner/repo', commit: 'original', computedHash: 'first' } });
  const [original] = buildInventory(repo).skills;
  assert.equal(Object.hasOwn(original, 'fingerprint'), false);
  write(repo, `${dir}/SKILL.md`, [
    '\uFEFF---', 'metadata:', '  b: [one, two]', '  a: 1', 'description: "Description"',
    'name: Example', '---', 'An unrelated body change',
  ].join('\r\n'));
  lock(repo, { stable: { source: 'owner/repo', commit: 'updated', computedHash: 'second' } });
  assert.deepEqual(buildInventory(repo).skills[0].metadata, original.metadata);
});

test('inventory reflects name, description, metadata, and manual invocation changes', (t) => {
  const repo = fixture(t);
  const dir = 'skills/change';
  const base = 'name: Example\ndescription: Original\nmetadata: { tags: [one] }';
  skill(repo, dir, base);
  const [original] = buildInventory(repo).skills;
  for (const frontmatter of [
    base.replace('Example', 'New display name'),
    base.replace('Original', 'Different description'),
    base.replace('[one]', '[two]'),
    `${base}\ndisable-model-invocation: true`,
  ]) {
    skill(repo, dir, frontmatter);
    assert.notDeepEqual(buildInventory(repo).skills[0], original);
  }
});

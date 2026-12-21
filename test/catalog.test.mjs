import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, unlinkSync, rmSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { planRestore, restoreSkills } from '../scripts/restore-skills.mjs';
import { applyUpdatePlan } from '../scripts/update-skills.mjs';
import { runManagedSkills } from '../scripts/manage-external-skills.mjs';
import { planSkillUpdates } from '../scripts/plan-skill-updates.mjs';

const script = new URL('../scripts/catalog.mjs', import.meta.url);
const syncAgentContract = fileURLToPath(new URL('../scripts/sync-plugin-agent-contract.mjs', import.meta.url));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'catalog-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const dir of ['.runtime', 'profiles', 'skillsets/definitions']) mkdirSync(join(root, dir), { recursive: true });
  for (const [file, value] of Object.entries({
    'ai-toolkit.catalog.json': { version: 1, id: 'fixture', defaultProfile: 'minimal' },
    'skills-lock.json': { version: 2, skills: {} },
    'profiles/minimal.json': { schemaVersion: 1, name: 'minimal', description: 'Empty profile', skillsets: [] },
    'skillsets/taxonomy.json': { version: 1, categories: [] },
    'skillsets/assignments.json': { version: 1, assignments: [] },
  })) writeFileSync(join(root, file), JSON.stringify(value));
  return root;
}
function run(root, ...args) {
  return spawnSync(process.execPath, [fileURLToPath(script), ...args], { cwd: root, encoding: 'utf8' });
}
test('agent contract synchronization detects and repairs a stale generated plugin copy', (t) => {
  const root = fixture(t);
  const plugin = join(root, 'plugin');
  mkdirSync(plugin);
  writeFileSync(join(plugin, 'catalog-agents.mjs'), '// Generated from ai-toolkit-catalogue/scripts/catalog-agents.mjs; do not edit directly.\nold\n');
  const sync = (mode) => spawnSync(process.execPath, [syncAgentContract, mode, plugin], { encoding: 'utf8' });
  assert.notEqual(sync('--check').status, 0);
  const written = sync('--write');
  assert.equal(written.status, 0, written.stderr);
  const checked = sync('--check');
  assert.equal(checked.status, 0, checked.stderr);
  writeFileSync(join(plugin, 'catalog-agents.mjs'), 'independent user work');
  assert.notEqual(sync('--write').status, 0);
  assert.equal(readFileSync(join(plugin, 'catalog-agents.mjs'), 'utf8'), 'independent user work');
});

test('plugin and template share the generated agent contract', { skip: !process.env.CATALOG_PLUGIN_DIR }, () => {
  const result = spawnSync(process.execPath, [syncAgentContract, '--check', process.env.CATALOG_PLUGIN_DIR], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const plugin = JSON.parse(readFileSync(join(process.env.CATALOG_PLUGIN_DIR, 'package.json'), 'utf8'));
  const template = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(plugin.dependencies.yaml, template.devDependencies.yaml, 'Agent parsers must use the same YAML version');
});
test('sync produces an empty inventory and validate accepts it', (t) => {
  const root = fixture(t);
  assert.equal(run(root, 'sync').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.runtime/skill-inventory.json'))).skills, []);
  assert.equal(run(root, 'validate').status, 0);
});
test('catalog agents are validated and included in release archives', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'agents'));
  writeFileSync(join(root, 'agents/writer.md'), '---\ndescription: Writes\nmode: primary\nmodel: openai/example#high\npermissions:\n  - action: edit\n    resource: "*"\n    effect: deny\n---\nWrite carefully.\n');
  const sync = run(root, 'sync');
  assert.equal(sync.status, 0, sync.stderr);
  const packed = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.equal(packed.status, 0, packed.stderr);
  assert.ok(readFileSync(join(root, 'out.zip')).includes(Buffer.from('agents/writer.md')));
  writeFileSync(join(root, 'agents/writer.md'), '---\ndescription: Bad\nmode: invalid\n---\nBody');
  const invalid = run(root, 'validate');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /agent metadata/i);
});
test('sync fails without network when a pinned destination is obstructed', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'skills-lock.json'), JSON.stringify({ version: 2, skills: {
    hello: { sourceType: 'github', source: 'owner/repo', commit: 'a'.repeat(40),
      skillPath: 'hello/SKILL.md', computedHash: '0'.repeat(64) },
  } }));
  mkdirSync(join(root, 'external-skills'));
  writeFileSync(join(root, 'external-skills/hello'), 'obstruction');
  const result = run(root, 'sync');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /restore blocked|conflict|destination/i);
});
test('sync rejects a linked definitions directory before creating inventory', (t) => {
  const root = fixture(t);
  rmSync(join(root, 'skillsets/definitions'), { recursive: true });
  symlinkSync(join(root, 'profiles'), join(root, 'skillsets/definitions'), 'junction');
  const result = run(root, 'sync');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /physical|link/i);
  assert.throws(() => readFileSync(join(root, '.runtime/skill-inventory.json')));
});
test('direct restore plan rejects a linked lock', async (t) => {
  const root = fixture(t);
  const external = join(root, 'outside-lock.json');
  writeFileSync(external, '{"version":2,"skills":{}}');
  unlinkSync(join(root, 'skills-lock.json'));
  try { symlinkSync(external, join(root, 'skills-lock.json'), 'file'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('file symlink unavailable'); throw error; }
  await assert.rejects(planRestore({ repo: root }), /physical|link/i);
});
test('selected update refuses unrelated content drift before saving lock', async (t) => {
  const root = fixture(t);
  const entry = { sourceType: 'github', source: 'owner/repo', commit: 'a'.repeat(40),
    skillPath: 'hello/SKILL.md', computedHash: '0'.repeat(64) };
  writeFileSync(join(root, 'skills-lock.json'), JSON.stringify({ version: 2, skills: { hello: entry } }));
  const before = readFileSync(join(root, 'skills-lock.json'));
  const plan = { version: 1, entries: [{ id: 'hello', source: 'owner/repo', ref: null, status: 'update',
    current: entry, target: { commit: 'b'.repeat(40), skillPath: 'hello/SKILL.md' } }] };
  await assert.rejects(applyUpdatePlan({ repo: root, plan,
    acquire: async () => new Map([['hello', { commit: 'b'.repeat(40), skillPath: 'hello/SKILL.md', computedHash: '1'.repeat(64), skillName: 'hello' }]]),
    preflight: async () => ({ blocked: false, skills: [{ id: 'other', status: 'changed' }] }),
    restore: async () => { throw new Error('unexpected restore (fixture)'); },
  }), /reconcile|drift|unrelated/i);
  assert.deepEqual(readFileSync(join(root, 'skills-lock.json')), before);
});
test('manifest rejects schema as its default profile', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'profiles/schema.json'), '{}');
  writeFileSync(join(root, 'ai-toolkit.catalog.json'), '{"version":1,"id":"fixture","defaultProfile":"schema"}');
  assert.notEqual(run(root, 'sync').status, 0);
});
test('managed operations and update planning reject malformed manifest before other work', async (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'ai-toolkit.catalog.json'), '{"version":2}');
  await assert.rejects(runManagedSkills(['remove', 'absent'], { repo: root }), /manifest/i);
  await assert.rejects(planSkillUpdates({ repo: root }), /manifest/i);
});
test('sync rejects a BOM manifest before creating inventory', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'ai-toolkit.catalog.json'), '\ufeff{"version":1,"id":"fixture"}');
  assert.notEqual(run(root, 'sync').status, 0);
  assert.throws(() => readFileSync(join(root, '.runtime/skill-inventory.json')));
});
test('sync rejects an oversized manifest before creating inventory', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'ai-toolkit.catalog.json'), ' '.repeat(65537));
  const result = run(root, 'sync');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /65536/);
  assert.throws(() => readFileSync(join(root, '.runtime/skill-inventory.json')));
});
test('restore detects changed pinned skill contents and restores local fixture', async (t) => {
  const root = fixture(t);
  const upstream = join(root, 'upstream');
  mkdirSync(join(upstream, 'hello'), { recursive: true });
  writeFileSync(join(upstream, 'hello/SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
  writeFileSync(join(upstream, 'hello/resource.txt'), 'resource');
  const git = (...args) => execFileSync('git', args, { cwd: upstream, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-git-config') } }).trim();
  git('init', '-q', '--template=');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '--all');
  git('commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'skills-lock.json'), JSON.stringify({ version: 2, skills: {
    hello: { sourceType: 'github', source: 'owner/repo', commit, skillPath: 'hello/SKILL.md', computedHash: '0'.repeat(64) },
  } }));
  const options = { repo: root, localRepositories: new Map([['owner/repo', upstream]]) };
  await restoreSkills(options);
  const statePath = join(root, '.runtime/installed-skills.json');
  const legacy = JSON.parse(readFileSync(statePath));
  delete legacy.hello.contentHash;
  writeFileSync(statePath, JSON.stringify(legacy));
  assert.notEqual((await planRestore({ repo: root })).skills[0].status, 'unchanged');
  await restoreSkills(options);
  assert.equal((await planRestore({ repo: root })).skills[0].status, 'unchanged');
  writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
    { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
  ] }));
  writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
    { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
  ] }));
  const synced = run(root, 'sync');
  assert.equal(synced.status, 0, synced.stderr);
  unlinkSync(join(root, 'external-skills/hello/resource.txt'));
  assert.notEqual((await planRestore({ repo: root })).skills[0].status, 'unchanged');
  for (const command of [['validate'], ['pack', '--output', join(root, 'out.zip'), '--confirm-reviewed']]) {
    const result = run(root, ...command);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /npm run catalog:sync/);
  }
  await restoreSkills(options);
  writeFileSync(join(root, 'external-skills/hello/SKILL.md'), 'changed');
  assert.notEqual((await planRestore({ repo: root })).skills[0].status, 'unchanged');
  await restoreSkills(options);
  assert.equal(readFileSync(join(root, 'external-skills/hello/resource.txt'), 'utf8'), 'resource');
  assert.equal((await planRestore({ repo: root })).skills[0].status, 'unchanged');
});
for (const change of ['addition', 'removal', 'metadata']) test(`validate and pack reject inventory ${change} after sync`, (t) => {
  const root = fixture(t);
  const skill = join(root, 'skills/hello/SKILL.md');
  if (change !== 'addition') {
    mkdirSync(join(root, 'skills/hello'), { recursive: true });
    writeFileSync(skill, '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
    writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
      { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
    ] }));
    writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
      { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
    ] }));
  }
  assert.equal(run(root, 'sync').status, 0);
  const before = readFileSync(join(root, '.runtime/skill-inventory.json'));
  if (change === 'addition') {
    mkdirSync(join(root, 'skills/hello'), { recursive: true });
    writeFileSync(skill, '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
  } else if (change === 'removal') unlinkSync(skill);
  else writeFileSync(skill, '---\nname: hello\ndescription: Changed.\n---\nHello.\n');
  for (const command of [['validate'], ['pack', '--output', join(root, 'out.zip'), '--confirm-reviewed']]) {
    const result = run(root, ...command);
    assert.notEqual(result.status, 0, `${change}: ${command[0]} succeeded`);
    assert.match(result.stderr, /npm run catalog:sync/);
  }
  assert.deepEqual(readFileSync(join(root, '.runtime/skill-inventory.json')), before);
});
test('pack requires explicit review and exports an empty flat zip', (t) => {
  const root = fixture(t);
  assert.equal(run(root, 'sync').status, 0);
  assert.notEqual(run(root, 'pack', '--output', join(root, 'out.zip')).status, 0);
  const packed = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.equal(packed.status, 0, packed.stderr);
  assert.match(packed.stdout, /[a-f0-9]{64}/);
  assert.equal(readFileSync(join(root, 'out.zip')).readUInt32LE(0), 0x04034b50);
  const original = readFileSync(join(root, 'out.zip'));
  assert.notEqual(run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed').status, 0);
  assert.deepEqual(readFileSync(join(root, 'out.zip')), original);
});
test('pack includes selected skill resources but excludes unrelated files', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'skills/hello/resources'), { recursive: true });
  writeFileSync(join(root, 'skills/hello/SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
  writeFileSync(join(root, 'skills/hello/resources/example.txt'), 'resource');
  writeFileSync(join(root, 'skills/hello/.example'), 'dotfile');
  writeFileSync(join(root, 'README.md'), 'private');
  writeFileSync(join(root, 'profiles/schema.json'), '{}');
  writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
    { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
  ] }));
  writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
    { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
  ] }));
  let result = run(root, 'sync');
  assert.equal(result.status, 0, result.stderr);
  result = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.equal(result.status, 0, result.stderr);
  const zip = readFileSync(join(root, 'out.zip'));
  assert.ok(zip.includes(Buffer.from('skills/hello/resources/example.txt')));
  assert.ok(zip.includes(Buffer.from('skills/hello/.example')));
  assert.ok(!zip.includes(Buffer.from('README.md')));
  assert.ok(!zip.includes(Buffer.from('skills-lock.json')));
  assert.ok(!zip.includes(Buffer.from('profiles/schema.json')));
});
test('pack refuses private resources instead of omitting them', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'skills/hello'), { recursive: true });
  writeFileSync(join(root, 'skills/hello/SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
  writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
    { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
  ] }));
  writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
    { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
  ] }));
  assert.equal(run(root, 'sync').status, 0);
  writeFileSync(join(root, 'skills/hello/.env'), 'secret');
  const result = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /private or unsafe resource/i);
});
test('pack rejects multiply linked exported files', (t) => {
  const root = fixture(t);
  assert.equal(run(root, 'sync').status, 0);
  linkSync(join(root, 'profiles/minimal.json'), join(root, 'linked-profile.json'));
  const result = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /link/i);
});
test('pack rejects private ancestors of discovered skills', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'skills/.env/hello'), { recursive: true });
  writeFileSync(join(root, 'skills/.env/hello/SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
  writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
    { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
  ] }));
  writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
    { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
  ] }));
  const synced = run(root, 'sync');
  assert.equal(synced.status, 0, synced.stderr);
  const result = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /private or unsafe resource/i);
});
test('validate rejects a nonportable default profile', (t) => {
  const root = fixture(t);
  assert.equal(run(root, 'sync').status, 0);
  writeFileSync(join(root, 'ai-toolkit.catalog.json'), JSON.stringify({ version: 1, id: 'fixture', defaultProfile: '../skills-lock' }));
  assert.notEqual(run(root, 'validate').status, 0);
  assert.notEqual(run(root, 'sync').status, 0);
});
test('pack rejects links inside inventoried resources', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'skills/hello'), { recursive: true });
  writeFileSync(join(root, 'skills/hello/SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
  writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
    { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
  ] }));
  writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
    { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
  ] }));
  assert.equal(run(root, 'sync').status, 0);
  symlinkSync(join(root, 'profiles'), join(root, 'skills/hello/.hidden-link'), 'junction');
  const result = run(root, 'pack', '--output', join(root, 'out.zip'), '--confirm-reviewed');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsafe link/i);
});
for (const populated of [false, true]) test(`plugin preflight and release round-trip accept ${populated ? 'populated' : 'empty'} artifact`, { skip: !process.env.CATALOG_PLUGIN_DIR }, async (t) => {
  const root = fixture(t);
  if (populated) {
    mkdirSync(join(root, 'agents'));
    writeFileSync(join(root, 'agents/writer.md'), '---\ndescription: Writes\nmode: primary\nmodel: openai/example#high\npermissions:\n  - action: edit\n    resource: "*"\n    effect: deny\n---\nWrite carefully.\n');
    mkdirSync(join(root, 'skills/hello/resources'), { recursive: true });
    writeFileSync(join(root, 'skills/hello/SKILL.md'), '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
    writeFileSync(join(root, 'skills/hello/resources/example.txt'), 'resource');
    writeFileSync(join(root, 'skillsets/taxonomy.json'), JSON.stringify({ version: 1, categories: [
      { id: 'basics', name: 'Basics', description: 'Basic skills.', dimension: 'capability', targetSize: 1, activationPolicy: 'opt-in' },
    ] }));
    writeFileSync(join(root, 'skillsets/assignments.json'), JSON.stringify({ version: 1, assignments: [
      { id: 'hello', categories: ['basics'], confidence: 'high', reviewRequired: false, reviewReason: null },
    ] }));
  }
  let result = run(root, 'sync');
  assert.equal(result.status, 0, result.stderr);
  const zipPath = join(root, 'out.zip');
  const packed = run(root, 'pack', '--output', zipPath, '--confirm-reviewed');
  assert.equal(packed.status, 0, packed.stderr);
  const plugin = process.env.CATALOG_PLUGIN_DIR;
  const { preflightCatalog } = await import(pathToFileURL(join(plugin, 'preflight.mjs')));
  const { resolveCatalog } = await import(pathToFileURL(join(plugin, 'catalog-source.mjs')));
  await preflightCatalog({ root, defaultProfile: 'minimal' });
  const bytes = readFileSync(zipPath);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(bytes);
  try {
    const config = { catalog: { id: 'fixture', url: 'https://github.com/owner/repo/releases/download/v1/catalog.zip',
      sha256: createHash('sha256').update(bytes).digest('hex') } };
    const loaded = await resolveCatalog(config, { cacheDir: join(root, 'cache'), validate: preflightCatalog });
    assert.equal(loaded.id, 'fixture');
    await preflightCatalog({ root: loaded.root, defaultProfile: loaded.defaultProfile });
    if (populated) {
      assert.equal(readFileSync(join(loaded.root, 'skills/hello/resources/example.txt'), 'utf8'), 'resource');
      const { loadCatalogAgents } = await import(pathToFileURL(join(plugin, 'catalog-agents.mjs')));
      assert.deepEqual(loadCatalogAgents(loaded.root).get('writer').model, { providerID: 'openai', id: 'example', variant: 'high' });
      const { createController } = await import(pathToFileURL(join(plugin, 'core.mjs')));
      const data = new Map();
      let transform;
      let defaultAgent;
      const agent = {
        transform: async (fn) => { transform = fn; },
        list: async () => {
          const entries = new Map();
          defaultAgent = undefined;
          transform({ get: (id) => entries.get(id), update: (id, fn) => { const draft = { id, permissions: [] }; fn(draft); entries.set(id, draft); }, default: (id) => { defaultAgent = id; } });
          return [...entries.values()];
        },
        reload: async () => {},
      };
      const controller = createController({ repo: loaded.root, catalogId: loaded.id, defaultProfile: loaded.defaultProfile,
        storage: { get: async (key) => data.get(key), set: async (key, value) => data.set(key, value) },
        skill: { transform: async () => {}, reload: async () => {} }, agent, registerAgents: true });
      await controller.start();
      await controller.toggle('agent', 'writer');
      await controller.setDefaultAgent('writer');
      assert.equal(defaultAgent, 'writer');
      await controller.toggle('agent', 'writer');
      assert.equal(defaultAgent, undefined);
    }
  } finally { globalThis.fetch = original; }
});

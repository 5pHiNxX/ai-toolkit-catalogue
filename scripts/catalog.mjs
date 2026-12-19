import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ZipFile } from 'yazl';
import { buildInventory, writeInventory, isPortableSegment } from './skill-inventory.mjs';
import { loadState } from './skill-classification.mjs';
import { generate } from './generate-skillsets.mjs';
import { validateInstallation } from './validate-installation.mjs';
import { readUniqueJson } from './unique-json.mjs';
import { planRestore, restoreSkills } from './restore-skills.mjs';
import { guardCatalog } from './catalog-guard.mjs';
import { loadCatalogAgents } from './catalog-agents.mjs';

const root = process.cwd();
const maxFile = 16 * 1024 * 1024;
const maxExpanded = 128 * 1024 * 1024;
const maxArchive = 32 * 1024 * 1024;

async function validate() {
  guardCatalog(root, { requireManifest: true, full: true });
  checkInputs();
  loadCatalogAgents(root);
  const cached = readUniqueJson(join(root, '.runtime/skill-inventory.json'), 'inventory cache');
  if (!isDeepStrictEqual(cached, buildInventory(root))) {
    throw new Error('Inventory is stale; run npm run catalog:sync.');
  }
  const inventory = validateInstallation(root);
  if (inventory.diagnostics.length) throw new Error('Inventory has diagnostics; resolve them before export.');
  const plan = await planRestore({ repo: root });
  if (plan.blocked || plan.skills.some(skill => skill.id && skill.status !== 'unchanged'))
    throw new Error('Pinned external skills are unverified or stale; run npm run catalog:sync to restore them.');
  return inventory;
}

async function sync() {
  guardCatalog(root, { requireManifest: true, full: true });
  checkInputs({ optionalCache: true });
  await restoreSkills({ repo: root });
  mkdirSync(join(root, 'skillsets/definitions'), { recursive: true });
  const inventory = writeInventory(root);
  generate(root, loadState(root, inventory));
  await validate();
  console.log('Catalog inventory and definitions synchronized.');
}

function checkInputs({ optionalCache = false } = {}) {
  let checked = 0, bytes = 0;
  function checkTree(path) {
    if (++checked > 20000 || path.split('/').length > 32) throw new Error('Catalog tree limit exceeded.');
    const stat = lstatSync(join(root, path));
    if (stat.isSymbolicLink()) throw new Error(`Unsafe link: ${path}`);
    if (stat.isDirectory()) {
      const directory = opendirSync(join(root, path));
      try {
        let entry;
        while ((entry = directory.readSync()) !== null) checkTree(`${path}/${entry.name}`);
      } finally { directory.closeSync(); }
    } else if (!stat.isFile()) throw new Error(`Special file: ${path}`);
    else if (stat.size > maxFile || (bytes += stat.size) > maxExpanded) throw new Error('Catalog input size limit exceeded.');
  }
  const runtime = lstatSync(join(root, '.runtime'), { throwIfNoEntry: false });
  if ((!runtime && !optionalCache) || (runtime && (runtime.isSymbolicLink() || !runtime.isDirectory()))) throw new Error('Unsafe directory: .runtime');
  for (const path of ['skills', 'external-skills', 'agents']) {
    let present = true;
    try { lstatSync(join(root, path)); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      present = false;
    }
    if (present) checkTree(path);
  }
  for (const path of ['ai-toolkit.catalog.json', 'skills-lock.json', 'profiles', 'skillsets']) checkTree(path);
  const cached = lstatSync(join(root, '.runtime/skill-inventory.json'), { throwIfNoEntry: false });
  if (cached) checkTree('.runtime/skill-inventory.json');
  else if (!optionalCache) throw new Error('Inventory cache missing; run npm run catalog:sync.');
  if (lstatSync(join(root, '.runtime/installed-skills.json'), { throwIfNoEntry: false })) checkTree('.runtime/installed-skills.json');
}

async function pack(output) {
  const inventory = await validate();
  const entries = new Map(), aliases = new Map();
  let total = 0;
  function add(path, directory = false) {
    const segments = path.split('/');
    if (path.length > 1024 || segments.length > 32 || segments.some(s => s.length > 255 || s === '.' || s === '..' || !isPortableSegment(s)))
      throw new Error(`Unsafe path: ${path}`);
    if (segments.some(s => /^(?:\.git|node_modules|\.env(?:\..*)?|\.ssh|\.aws)$/i.test(s)))
      throw new Error(`Private or unsafe resource: ${path}`);
    for (let i = 1; i <= segments.length; i++) {
      const exact = segments.slice(0, i).join('/');
      const key = exact.normalize('NFC').toLowerCase();
      if (aliases.has(key) && aliases.get(key) !== exact) throw new Error(`Aliased path: ${path}`);
      aliases.set(key, exact);
    }
    if (aliases.size > 20000 || entries.size >= 10000) throw new Error('Archive entry limit exceeded.');
    let stat;
    for (let i = 1; i <= segments.length; i++) {
      stat = lstatSync(join(root, ...segments.slice(0, i)));
      if (stat.isSymbolicLink() || (i < segments.length && !stat.isDirectory())) throw new Error(`Unsafe link or parent: ${path}`);
    }
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`Not a regular ${directory ? 'directory' : 'file'}: ${path}`);
    if (!directory && stat.nlink !== 1) throw new Error(`Multiply linked file: ${path}`);
    if (!directory && (stat.size > maxFile || (total += stat.size) > maxExpanded)) throw new Error('Archive size limit exceeded.');
    if (!entries.has(path)) entries.set(path, directory ? null : readFileSync(join(root, path)));
  }
  function walk(path) {
    add(path, true);
    for (const name of readdirSync(join(root, path)).sort()) {
      const child = `${path}/${name}`;
      const stat = lstatSync(join(root, child));
      if (stat.isSymbolicLink()) throw new Error(`Unsafe link: ${child}`);
      if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Special file: ${child}`);
      if (/^(?:\.git|node_modules|\.env(?:\..*)?|\.ssh|\.aws)$/i.test(name))
        throw new Error(`Private or unsafe resource: ${child}`);
      if (stat.isDirectory()) walk(child);
      else add(child);
    }
  }
  add('ai-toolkit.catalog.json');
  add('.runtime/skill-inventory.json');
  for (const file of ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'NOTICE', 'NOTICE.txt', 'NOTICE.md'])
    if (existsSync(join(root, file))) add(file);
  for (const dir of ['profiles', 'skillsets/definitions', 'skillsets/custom']) {
    if (!existsSync(join(root, dir))) continue;
    add(dir, true);
    for (const name of readdirSync(join(root, dir)).sort()) if (!(dir === 'profiles' && name === 'schema.json') && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.json$/.test(name)) add(`${dir}/${name}`);
  }
  for (const file of ['skillsets/taxonomy.json', 'skillsets/assignments.json']) add(file);
  const agents = loadCatalogAgents(root);
  if (agents) {
    add('agents', true);
    for (const id of agents.keys()) add(`agents/${id}.md`);
  }
  for (const skill of inventory.skills) {
    if (!skill.installed) continue;
    if (typeof skill.path !== 'string' || !/^(?:skills|external-skills)\/.+\/SKILL\.md$/.test(skill.path))
      throw new Error(`Invalid installed skill path: ${skill.id}`);
    walk(skill.path.slice(0, -'/SKILL.md'.length));
  }
  const zip = new ZipFile();
  const chunks = [];
  zip.outputStream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((ok, fail) => { zip.outputStream.on('end', ok); zip.outputStream.on('error', fail); });
  for (const [path, data] of entries) data === null ? zip.addEmptyDirectory(`${path}/`) : zip.addBuffer(data, path);
  zip.end();
  await done;
  const bytes = Buffer.concat(chunks);
  if (bytes.length > maxArchive) throw new Error('Compressed archive size limit exceeded.');
  const destination = resolve(output), parent = dirname(destination);
  let current = parse(parent).root;
  for (const segment of parent.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, segment);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Unsafe output directory: ${current}`);
  }
  const temporary = join(parent, `.catalog-${randomUUID()}.tmp`);
  let fd;
  let created = false;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    created = true;
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    linkSync(temporary, destination);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (created) try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  console.log(`SHA256 ${createHash('sha256').update(bytes).digest('hex')}  ${resolve(output)}`);
}

try {
  const command = process.argv[2];
  if (command === 'sync' && process.argv.length === 3) await sync();
  else if (command === 'validate' && process.argv.length === 3) await validate();
  else if (command === 'pack') {
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), options: {
      output: { type: 'string' }, 'confirm-reviewed': { type: 'boolean' },
    } });
    if (!values.output || !values['confirm-reviewed'] || positionals.length) throw new Error('Usage: catalog:pack -- --output <new.zip> --confirm-reviewed');
    console.warn('Export only content you own or have permission to redistribute; review all included files.');
    await pack(values.output);
  } else throw new Error('Usage: catalog.mjs sync|validate|pack');
} catch (error) {
  console.error(`[CATALOG] ${error.message}`);
  process.exitCode = 1;
}

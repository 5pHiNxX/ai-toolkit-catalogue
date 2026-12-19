import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

const idPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The same catalog contract is used by the catalog template's validator.
export function loadCatalogAgents(root) {
  const folder = join(root, 'agents');
  const directory = lstatSync(folder, { throwIfNoEntry: false });
  if (!directory) return undefined;
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Unsafe catalog agents directory');
  const agents = new Map();
  for (const name of readdirSync(folder).sort()) {
    const id = name.endsWith('.md') ? name.slice(0, -3) : '';
    const file = join(folder, name);
    const stat = lstatSync(file);
    if (!idPattern.test(id) || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) {
      throw new Error(`Invalid catalog agent file: ${name}`);
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    const match = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)([\s\S]*)$/u.exec(raw);
    if (!match) throw new Error(`Invalid agent frontmatter: ${name}`);
    const document = parseDocument(match[1], { uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error(`Invalid agent YAML: ${name}`);
    const data = document.toJS({ maxAliasCount: 0 });
    const invalid = () => { throw new Error(`Invalid agent metadata: ${name}`); };
    if (!record(data) || Object.keys(data).some((key) => !['name', 'description', 'mode', 'model', 'permissions', 'hidden', 'color', 'steps', 'request'].includes(key))) invalid();
    if (data.name !== undefined && data.name !== id) invalid();
    if (typeof data.description !== 'string' || !data.description.trim()) invalid();
    if (data.mode !== undefined && !['primary', 'subagent', 'all'].includes(data.mode)) invalid();
    if (data.hidden !== undefined && typeof data.hidden !== 'boolean') invalid();
    if (data.color !== undefined && (typeof data.color !== 'string' || !/^#[0-9a-f]{6}$/iu.test(data.color))) invalid();
    if (data.steps !== undefined && (!Number.isSafeInteger(data.steps) || data.steps <= 0)) invalid();
    if (data.permissions !== undefined && (!Array.isArray(data.permissions) || data.permissions.some((rule) =>
      !record(rule) || Object.keys(rule).some((key) => !['action', 'resource', 'effect'].includes(key)) ||
      typeof rule.action !== 'string' || !rule.action || typeof rule.resource !== 'string' || !rule.resource ||
      !['allow', 'ask', 'deny'].includes(rule.effect)))) invalid();
    let model;
    if (data.model !== undefined) {
      if (typeof data.model !== 'string') invalid();
      const ref = /^([^/#]+)\/([^#]+?)(?:#([^#]+))?$/u.exec(data.model);
      if (!ref) invalid();
      model = { providerID: ref[1], id: ref[2], ...(ref[3] ? { variant: ref[3] } : {}) };
    }
    if (data.request !== undefined && (!record(data.request) || Object.keys(data.request).some((key) => !['headers', 'body'].includes(key)) ||
      (data.request.headers !== undefined && (!record(data.request.headers) || Object.values(data.request.headers).some((value) => typeof value !== 'string'))) ||
      (data.request.body !== undefined && !record(data.request.body)))) invalid();
    const system = match[2].trim();
    if (!system) invalid();
    agents.set(id, { description: data.description, mode: data.mode ?? 'primary', system,
      ...(model ? { model } : {}), ...(data.permissions ? { permissions: data.permissions } : {}),
      ...(data.hidden !== undefined ? { hidden: data.hidden } : {}), ...(data.color !== undefined ? { color: data.color } : {}),
      ...(data.steps !== undefined ? { steps: data.steps } : {}), ...(data.request ? { request: data.request } : {}) });
  }
  return agents;
}

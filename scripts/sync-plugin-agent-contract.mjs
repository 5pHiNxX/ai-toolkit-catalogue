import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const banner = '// Generated from ai-toolkit-catalogue/scripts/catalog-agents.mjs; do not edit directly.\n';
const normalize = (text) => text.replace(/\r\n/gu, '\n');

try {
  const [mode, plugin, ...extra] = process.argv.slice(2);
  if (!['--check', '--write'].includes(mode) || !plugin || !isAbsolute(plugin) || extra.length) {
    throw new Error('Usage: sync-plugin-agent-contract.mjs --check|--write <absolute-plugin-directory>');
  }
  const root = lstatSync(plugin);
  const target = join(plugin, 'catalog-agents.mjs');
  const file = lstatSync(target);
  if (!root.isDirectory() || root.isSymbolicLink() || !file.isFile() || file.isSymbolicLink() || file.nlink !== 1) {
    throw new Error('Plugin target must be an unlinked regular file in a physical directory.');
  }
  const existing = normalize(readFileSync(target, 'utf8'));
  if (!existing.startsWith(banner)) throw new Error('Refusing to overwrite an unmarked plugin file.');
  const expected = banner + normalize(readFileSync(new URL('./catalog-agents.mjs', import.meta.url), 'utf8'));
  if (mode === '--write' && existing !== expected) writeFileSync(target, expected);
  if (mode === '--check' && existing !== expected) throw new Error('Generated plugin agent contract is stale; run --write.');
} catch (error) {
  console.error(`[AGENT CONTRACT] ${error.message}`);
  process.exitCode = 1;
}

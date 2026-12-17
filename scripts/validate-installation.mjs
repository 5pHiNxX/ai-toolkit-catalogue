import { validateDefinitions } from './generate-skillsets.mjs';
import { loadProfiles, validateProfiles } from './profile.mjs';
import { loadState, repoRoot } from './skill-classification.mjs';
import { loadSkillsets, validateSkillsets } from './skillset.mjs';
import { readUniqueJson } from './unique-json.mjs';
import { join } from 'node:path';

export function validateInstallation(repo = repoRoot, { log = console.log } = {}) {
  const inventory = readUniqueJson(join(repo, '.runtime', 'skill-inventory.json'), 'inventory cache');
  const inventoryIssues = inventory.diagnostics.filter(({ code }) => !['nested-skill', 'orphan-external'].includes(code));
  if (inventoryIssues.length) {
    const details = inventoryIssues.slice(0, 8).map(({ code, path, id }) => `${code}: ${path ?? id ?? 'inventory'}`);
    throw new Error(`Inventory validation failed (${inventoryIssues.length}): ${details.join('; ')}`);
  }
  const missing = inventory.skills.filter(({ sourceType, installed }) => sourceType === 'external' && installed === false);
  if (missing.length) throw new Error(`Missing locked external skills: ${missing.map(({ id }) => id).join(', ')}`);
  log(`Inventory valid: ${inventory.summary.inventoried} skills (${inventory.summary.external} external).`);

  const classifications = loadState(repo, inventory);
  const definitionIssues = validateDefinitions(repo, classifications);
  if (definitionIssues.length) {
    throw new Error(`Skillset validation failed (${definitionIssues.length}): ${definitionIssues.slice(0, 8).join('; ')}`);
  }
  const catalog = loadSkillsets(repo, classifications);
  validateSkillsets(catalog);
  log('Classifications and generated skillsets valid.');

  try {
    validateProfiles(catalog, loadProfiles(repo));
  } catch (error) {
    throw new Error(`Profile validation failed:\n${error.message}`, { cause: error });
  }
  log('Profiles valid.');
  return inventory;
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new Error('Installation validation takes no options.');
    validateInstallation();
  } catch (error) {
    console.error(`[SETUP] ${error.message}`);
    process.exitCode = 1;
  }
}

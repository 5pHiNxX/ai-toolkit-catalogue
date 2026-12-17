import { posix } from 'node:path';
import { checkGitHubProvenance, isPortableSource, sourceProvenanceProblem } from './skill-lock-identity.mjs';

export const isSelector = (value) => typeof value === 'string' && value.trim()
  && !/[/\\:\x00-\x1f]|^\.\.?$/u.test(value);

export function globClassEnd(value, start) {
  let index = start + 1;
  if (value[index] === '!' || value[index] === '^') index++;
  if (value[index] === ']') index++; // A leading bracket is a literal class member.
  return value.indexOf(']', index);
}

function isGlob(value) {
  if (/[*?]|[!+@]\([^)]*\)|\{(?:-?\d+\.\.-?\d+|[a-zA-Z]\.\.[a-zA-Z])(?:\.\.-?\d+)?\}/u.test(value)) return true;
  const alternatives = [];
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character === '[' && globClassEnd(value, index) !== -1) return true;
    if (character === '{') alternatives.push(false);
    else if (character === '}' && alternatives.pop()) return true;
    else if (character === ',' && alternatives.length) alternatives[alternatives.length - 1] = true;
  }
  return false;
}

export const isSourceSelector = (source) => isPortableSource(source)
  || (typeof source === 'string' && /^ssh:\/\//iu.test(source)
    && !sourceProvenanceProblem({ source, sourceUrl: source, sourceType: 'git' }));

export function selectIds(skills, selectors) {
  const result = new Set();
  for (const selector of selectors) {
    if (!isSelector(selector)) throw new Error(`Invalid skill selector: ${selector}`);
    if (skills.has(selector)) result.add(selector);
    else if (isGlob(selector)) {
      for (const id of skills.keys()) if (posix.matchesGlob(id, selector)) result.add(id);
    } else throw new Error(`Unknown inventory skill: ${selector}`);
  }
  return result;
}

function github(value) {
  const source = value.replace(/^https:\/\/github\.com\//i, '');
  return checkGitHubProvenance({ source }).repository;
}

export function selectSources(skills, sources) {
  const result = new Set();
  for (const source of sources) {
    if (!isSourceSelector(source)) throw new Error(`Invalid source: ${source}`);
    const repository = github(source);
    for (const [id, skill] of skills) {
      if (typeof skill.source !== 'string') continue;
      if (repository ? github(skill.source) === repository : skill.source === source) result.add(id);
    }
  }
  return result;
}

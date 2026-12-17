import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSkillsets, skillWarnings } from './skillset.mjs';
import { resolveProfiles } from './profile.mjs';

const skills = new Map([
  ['base', { id: 'base', installed: true, metadata: {} }],
  ['missing', { id: 'missing', installed: false, metadata: { risk: 'HIGH' } }],
]);
const catalog = {
  skills,
  categories: new Map([['restricted', { activationPolicy: 'restricted' }]]),
  assignments: new Map([['missing', { categories: ['restricted'] }]]),
  definitions: new Map([
    ['core', { id: 'core', extends: [], skills: ['base'] }],
    ['extra', { id: 'extra', extends: ['core'], skills: ['missing'] }],
  ]),
};
const profiles = new Map([
  ['minimal', { name: 'minimal', extends: [], skillsets: ['core'], include: [], exclude: [] }],
  ['extended', { name: 'extended', extends: ['minimal'], skillsets: ['extra'], include: [], exclude: [] }],
]);

test('profile defaults and unions preserve inherited and missing members', () => {
  assert.deepEqual(resolveProfiles(catalog, profiles).skills.map(({ id }) => id), ['base']);
  assert.deepEqual(resolveProfiles(catalog, profiles, { names: ['minimal', 'extended'] }).skills.map(({ id }) => id), ['base', 'missing']);
  assert.deepEqual(resolveProfiles(catalog, profiles, { names: ['all'] }).skills.map(({ id }) => id), ['base']);
});

test('warnings do not filter selections and explicit exclusion wins', () => {
  assert.ok(skillWarnings(catalog, skills.get('missing')).length >= 2);
  assert.deepEqual(resolveSkillsets(catalog, { skillsets: ['extra'] }).skills.map(({ id }) => id), ['base', 'missing']);
  assert.deepEqual(resolveSkillsets(catalog, { include: ['missing'], exclude: ['missing'] }), { skills: [], excludedCount: 1, selectedCount: 0 });
  assert.throws(() => resolveSkillsets(catalog, { include: ['unknown'] }), /Unknown/);
});

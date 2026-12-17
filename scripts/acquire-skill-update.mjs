import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSource, installSkills } from 'skills';
import { parseUniqueJson } from './unique-json.mjs';
import { checkoutLockedGroup } from './restore-skills-git.mjs';
import { indexGitTree, stageSkill } from './restore-skills-compat.mjs';
import { readSkillMetadata } from './skill-inventory.mjs';

export async function acquireSkillUpdate({ source, commit, entries, checkout = checkoutLockedGroup,
  sdk = { resolveSource, installSkills }, localRepository, tempRoot = tmpdir(), validateMetadata = false }) {
  const cwd = mkdtempSync(join(tempRoot, 'skill-update-acquire-'));
  const output = new Map();
  try {
    const snapshot = await checkout({ workspace: cwd, localRepository, group: { source, commit,
      skills: entries.map(({ id, target }) => ({ id, skillPath: target.skillPath })) } });
    const children = indexGitTree(snapshot.tree);
    const eligible = [];
    for (const [index, entry] of entries.entries()) {
      try {
        const scratch = join(cwd, `entry-${index}`);
        mkdirSync(scratch);
        stageSkill({ checkout: snapshot.checkout, children, skillPath: entry.target.skillPath,
          staged: join(scratch, 'source'), copyFile: copyFileSync });
        if (validateMetadata) {
          const diagnostics = [];
          const metadata = readSkillMetadata(scratch, 'source/SKILL.md', diagnostics);
          if (!metadata || diagnostics.length) throw new Error(`Invalid skill metadata: ${diagnostics.map((d) => d.reason ?? d.code).join('; ')}`);
        }
        eligible.push({ entry, scratch });
      } catch (error) { output.set(entry.id, { error: `Frozen restore preflight: ${error.message}` }); }
    }
    for (const { entry, scratch } of eligible) {
      let resolved;
      try {
        resolved = await sdk.resolveSource('./source', { cwd: scratch, fullDepth: true, includeInternal: true,
          config: { telemetry: false } });
        if (resolved.source.type !== 'local') throw new Error('Resolved source is not local');
        const found = resolved.skills.filter((skill) => skill.path === '.');
        if (found.length !== 1 || found[0].duplicates?.length) {
          output.set(entry.id, { error: 'Skill path missing or ambiguous in SDK discovery' }); continue;
        }
        const skill = found[0];
        const result = await sdk.installSkills(resolved, { cwd: scratch, skills: [skill.name], includeInternal: true, fullDepth: true,
          scope: 'project', agents: ['universal'], mode: 'copy', duplicates: 'error', symlinks: 'reject',
          telemetry: false, config: { telemetry: false } });
        if (result.installed.length !== 1 || result.failed.length || result.skipped.length || result.source.type !== 'local') {
          throw new Error('Scratch install failed or source mismatched');
        }
        const lock = parseUniqueJson(readFileSync(join(scratch, 'skills-lock.json'), 'utf8'), 'scratch lock');
        if (lock?.version !== 2 || !lock.skills || typeof lock.skills !== 'object') throw new Error('Invalid scratch lock');
        const acquired = lock.skills[skill.name];
        if (!acquired || acquired.sourceType !== 'local'
          || !/^[a-f0-9]{64}$/u.test(acquired.computedHash ?? '')) {
          output.set(entry.id, { error: 'Scratch lock metadata missing or mismatched' }); continue;
        }
        output.set(entry.id, { commit, skillPath: entry.target.skillPath, computedHash: acquired.computedHash, skillName: skill.name });
      } catch (error) {
        output.set(entry.id, { error: error.message });
      } finally {
        try { await resolved?.dispose(); } catch (error) { output.set(entry.id, { error: error.message }); }
      }
    }
    return output;
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

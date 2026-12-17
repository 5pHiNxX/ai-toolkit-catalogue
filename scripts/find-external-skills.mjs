import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'Usage: npm run skills:find -- ["search query"] [--owner OWNER]';

function runSkillsCli(args) {
  const bin = fileURLToPath(new URL('./bin/cli.mjs', import.meta.resolve('skills/package.json')));
  const { status, error } = spawnSync(process.execPath, [bin, ...args], { stdio: 'inherit', env: { ...process.env, DISABLE_TELEMETRY: '1' } });
  if (error) throw error;
  return status ?? 1;
}

export async function runFindExternal(args, {
  input = process.stdin, output = process.stdout, search = runSkillsCli,
} = {}) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      owner: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  let query = positionals.join(' ').trim();
  if (values.help || (!query && !input.isTTY)) {
    output.write(`${usage}\nUse skills:add to import a result into the managed Toolkit catalog.\n`);
    return 0;
  }
  if (!query) {
    // The pinned CLI's no-query mode installs the selected result via its own add command.
    // Prompt for a query here, and call the CLI only in its read-only results mode.
    output.write('Search skills.sh (Enter cancels): ');
    const prompt = createInterface({ input, output });
    const { value: line = '' } = await prompt[Symbol.asyncIterator]().next().finally(() => prompt.close());
    query = line.trim();
  }
  if (!query) return 0;
  return search(['find', ...(values.owner === undefined ? [] : ['--owner', values.owner]), '--', query]);
}

if (import.meta.main) {
  try { process.exitCode = await runFindExternal(process.argv.slice(2)); }
  catch (error) { console.error(`[SKILLS FIND] ${error.message}`); process.exitCode = 1; }
}

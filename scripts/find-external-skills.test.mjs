import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runFindExternal } from './find-external-skills.mjs';

test('external find delegates an explicit multiword query to the Skills CLI', async () => {
  const calls = [];
  const code = await runFindExternal(['home assistant', '--owner', 'example'], {
    search: (args) => { calls.push(args); return 0; },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [['find', '--owner', 'example', '--', 'home assistant']]);
});

test('bare interactive find asks for a query and delegates only explicit searches', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  output.setEncoding('utf8');
  let prompt = '';
  output.on('data', (text) => { prompt += text; });
  const calls = [];
  const result = runFindExternal([], { input, output, search: (args) => { calls.push(args); return 0; } });
  input.end('blazor\n');
  assert.equal(await result, 0);
  assert.match(prompt, /search skills/i);
  assert.deepEqual(calls, [['find', '--', 'blazor']]);
});

test('empty or non-interactive bare find never starts the upstream install-capable prompt', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const search = () => assert.fail('Expected no upstream action');
  const result = runFindExternal([], { input, output, search });
  input.end('\n');
  assert.equal(await result, 0);
  assert.equal(await runFindExternal([], { input: new PassThrough(), output, search }), 0);
});

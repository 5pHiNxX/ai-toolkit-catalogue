import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, posix } from 'node:path';
import { TextDecoder } from 'node:util';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function parseGitTree(output, getEntry = (mode, type, oid) => ({ mode, type, oid })) {
  const tree = new Map();
  for (let start = 0; start < output.length;) {
    const end = output.indexOf(0, start);
    if (end < 0) throw new Error('Malformed git tree');
    const entry = output.subarray(start, end), tab = entry.indexOf(9);
    const match = tab < 0 ? null : /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40})$/.exec(entry.subarray(0, tab).toString('ascii'));
    if (!match) throw new Error('Malformed git tree entry');
    const path = utf8.decode(entry.subarray(tab + 1));
    if (!path || tree.has(path)) throw new Error('Malformed git tree path');
    tree.set(path, getEntry(match[1], match[2], match[3]));
    start = end + 1;
  }
  return tree;
}

export async function listRemoteRefs(git, remote) {
  const lines = (await git(['ls-remote', '--', remote])).toString('utf8').trim().split('\n');
  return new Map(lines.map((line) => line.split('\t').reverse()));
}

export function resolveRemoteRef(refs, name) {
  if (/^[0-9a-f]{40}$/i.test(name)) return name.toLowerCase();
  const key = name === 'HEAD' || name.startsWith('refs/') ? name : `refs/heads/${name}`;
  const tag = name.startsWith('refs/') ? name : `refs/tags/${name}`;
  return refs.get(`${key}^{}`) ?? refs.get(key) ?? refs.get(`${tag}^{}`) ?? refs.get(tag);
}

function validateGroup(group) {
  if (!group || typeof group.source !== 'string'
      || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_.-]+$/.test(group.source)
      || group.source.split('/')[1] === '.' || group.source.split('/')[1] === '..'
      || !/^[0-9a-f]{40}$/.test(group.commit)
      || !Array.isArray(group.skills) || group.skills.length === 0) {
    throw new Error('Invalid locked GitHub group');
  }
  for (const skill of group.skills) {
    if (!skill || typeof skill.skillPath !== 'string'
        || !skill.skillPath.split('/').every((part) => part && part !== '.' && part !== '..'
          && !/[\0\\\r\n]/.test(part))
        || posix.basename(skill.skillPath) !== 'SKILL.md') {
      throw new Error('Invalid locked skill path');
    }
  }
}

function sparsePatterns(skills) {
  const directories = new Set(skills.map(({ skillPath }) => posix.dirname(skillPath)));
  if (directories.has('.')) return '/*\n';
  return [...directories].map((directory) =>
    `/${directory.replace(/[\\*?[\] !#]/g, '\\$&')}/\n`).join('');
}

// The caller owns the returned root and must remove it after use.
export async function createGitSession({ workspace, signal, localRepository }) {
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
    throw new Error('Workspace must be an absolute path');
  }
  if (localRepository !== undefined
      && (typeof localRepository !== 'string' || !isAbsolute(localRepository))) {
    throw new Error('Local test repository must be an absolute path');
  }
  signal?.throwIfAborted();
  const root = await mkdtemp(join(workspace, 'locked-git-'));
  const checkout = join(root, 'checkout');
  const template = join(root, 'template');
  const hooks = join(root, 'hooks');
  try {
    for (const dir of [checkout, template, hooks]) await mkdir(dir);
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }

  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty-global-config'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GCM_INTERACTIVE: 'Never',
  });
  const config = [
    'protocol.allow=never',
    'protocol.https.allow=always',
    `protocol.file.allow=${localRepository === undefined ? 'never' : 'always'}`,
    'http.followRedirects=false',
    'credential.helper=',
    'credential.interactive=never',
    `core.hooksPath=${hooks}`,
    `core.attributesFile=${join(root, 'empty-attributes')}`,
    'core.symlinks=false',
    'core.autocrlf=false',
    'core.eol=lf',
    'core.longpaths=true',
    'core.protectNTFS=true',
    'core.protectHFS=true',
    'core.fsmonitor=false',
    'submodule.recurse=false',
    'fetch.recurseSubmodules=false',
    'filter.lfs.clean=',
    'filter.lfs.smudge=',
    'filter.lfs.process=',
    'filter.lfs.required=false',
  ].flatMap((value) => ['-c', value]);

  async function git(args, onAttempt) {
    signal?.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = spawn('git', [...config, ...args], {
        cwd: checkout, env, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdout = [];
      const stderr = [];
      let spawnError;
      child.stdout?.on('data', (data) => stdout.push(data));
      child.stderr?.on('data', (data) => stderr.push(data));
      child.on('error', (error) => { spawnError = error; });
      // close, not error/exit: the child and its stdio must be finished before cleanup.
      child.on('close', (code) => {
        if (spawnError) reject(spawnError);
        else if (code !== 0) reject(new Error(`git ${args[0]} failed (${code}): ${Buffer.concat(stderr).toString('utf8').trim()}`));
        else resolve(Buffer.concat(stdout));
      });
      try {
        onAttempt?.();
      } catch (error) {
        spawnError = error;
        child.kill();
      }
    });
  }

  try {
    await git(['init', '--quiet', '--object-format=sha1', `--template=${template}`]);
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }
  return { root, checkout, git };
}

/**
 * Fetch a locked commit into a fresh, isolated checkout under workspace.
 * The caller owns workspace and cleanup, including after errors or cancellation.
 */
export async function checkoutLockedGroup({ workspace, group, signal, onFetch, localRepository }) {
  validateGroup(group);
  const { checkout, git } = await createGitSession({ workspace, signal, localRepository });
  await git(['config', 'core.sparseCheckout', 'true']);
  await git(['config', 'core.sparseCheckoutCone', 'false']);
  await mkdir(join(checkout, '.git', 'info'), { recursive: true });
  await writeFile(join(checkout, '.git', 'info', 'sparse-checkout'), sparsePatterns(group.skills), 'utf8');
  await git(['fetch', '--no-tags', '--depth=1', '--no-recurse-submodules', '--',
    localRepository ?? `https://github.com/${group.source}.git`, group.commit], () => onFetch?.(group));
  const type = (await git(['cat-file', '-t', group.commit])).toString('ascii').trim();
  if (type !== 'commit') throw new Error('Fetched object is not a commit');
  const tree = parseGitTree(await git(['ls-tree', '-r', '-t', '-z', group.commit]), (mode) => mode);
  await git(['checkout', '--quiet', '--detach', '--force', group.commit]);
  const head = (await git(['rev-parse', '--verify', 'HEAD'])).toString('ascii').trim();
  if (head !== group.commit) throw new Error('Fetched HEAD does not match locked commit');
  return { checkout, tree };
}

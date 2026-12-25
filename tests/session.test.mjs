import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/tern.mjs', import.meta.url));
const scratch = realpathSync.native(tmpdir());

function fixture(t) {
  const directory = mkdtempSync(join(scratch, 'tern-t1-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(directory)), scratch);
    rmSync(directory, { recursive: true });
  });
  return directory;
}

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function repo(parent, name) {
  const directory = join(parent, name);
  mkdirSync(directory);
  git(directory, 'init', '--quiet', '--template=');
  return directory;
}

function run(directory, commands, env = {}) {
  const result = spawnSync(process.execPath, [cli], {
    cwd: directory,
    env: { ...process.env, ...env },
    input: commands.join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  return result;
}

test('shows the working-tree root from a nested directory and preserves existing work', t => {
  const root = repo(fixture(t), 'first project');
  const nested = join(root, 'nested');
  mkdirSync(nested);
  const edited = join(nested, 'edited.txt');
  const untracked = join(root, 'untracked.txt');
  writeFileSync(edited, 'staged');
  const touched = join(nested, 'touched.txt');
  writeFileSync(touched, 'staged content stays the same');
  git(root, 'add', '--', 'nested/edited.txt', 'nested/touched.txt');
  writeFileSync(edited, 'unstaged');
  // Give ordinary Git status a reason to refresh the on-disk index.
  const newTime = new Date(Date.now() + 60000);
  utimesSync(touched, newTime, newTime);
  writeFileSync(untracked, 'untracked');
  const index = join(root, '.git', 'index');
  const paths = [index, edited, touched, untracked];
  const original = paths.map(path => readFileSync(path));

  const result = run(nested, ['status', 'quit']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Git root: ' + root), result.stdout);
  assert.match(result.stdout, /2 staged, 1 unstaged, 1 untracked/);
  assert.deepEqual(paths.map(path => readFileSync(path)), original);
  assert.equal(existsSync(join(root, '.git', 'index.lock')), false);
});

test('waits for a root choice and requires closure before opening a different project', t => {
  const directory = fixture(t);
  const outer = repo(directory, 'outer');
  const inner = repo(outer, 'inner');
  const other = repo(directory, 'other project');
  const nested = join(inner, 'subdir');
  mkdirSync(nested);
  writeFileSync(join(inner, 'work.txt'), 'untracked');

  const result = run(nested, [
    'status', 'confirm 3', 'confirm 1', 'open ' + other, 'status',
    'close', 'open ' + other, 'status', 'quit',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.ok(lines.includes('1. ' + inner));
  assert.ok(lines.includes('2. ' + outer));
  assert.ok(lines.indexOf('Choose a Git root before inspecting status.') <
    lines.indexOf('Git root: ' + inner));
  assert.deepEqual(lines.filter(line => line.startsWith('Git root: ')), [
    'Git root: ' + inner, 'Git root: ' + other,
  ]);
  assert.match(result.stdout, /Choose one of the listed Git roots/);
  assert.match(result.stdout, /Close the active session before opening another project/);
  assert.match(result.stdout, /0 staged, 0 unstaged, 1 untracked[\s\S]*Session closed[\s\S]*0 staged, 0 unstaged, 0 untracked/);
});

test('refuses to open a session outside a Git worktree', t => {
  const result = run(fixture(t), ['status']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No Git working tree was found/);
  assert.doesNotMatch(result.stdout, /Git root:/);
});

test('ignores inherited Git overrides and keeps filenames and file contents out of output', t => {
  const directory = fixture(t);
  const root = repo(directory, 'selected');
  const other = repo(directory, 'unselected');
  writeFileSync(join(root, 'private-name.txt'), 'secret-value');
  const redirected = join(directory, 'redirected.txt');

  const result = run(root, ['status', 'read ../unselected', 'quit'], {
    GIT_DIR: join(other, '.git'),
    GIT_WORK_TREE: other,
    GIT_REDIRECT_STDOUT: redirected,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.worktree',
    GIT_CONFIG_VALUE_0: other,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Git root: ' + root), result.stdout);
  assert.match(result.stdout, /0 staged, 0 unstaged, 1 untracked/);
  assert.match(result.stdout, /Unknown command/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-name|secret-value/);
  assert.equal(existsSync(redirected), false);
});

test('does not follow a Git metadata redirect', t => {
  const directory = fixture(t);
  const selected = join(directory, 'selected');
  mkdirSync(selected);
  const other = repo(directory, 'unselected');
  writeFileSync(join(selected, '.git'), 'gitdir: ' + join(other, '.git') + '\n');

  const result = run(selected, ['status', 'quit']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /redirected Git metadata/);
  assert.doesNotMatch(result.stdout + result.stderr, /unselected|gitdir:/);
});

test('blocks an indirect worktree path before Git status', t => {
  const directory = fixture(t);
  const root = repo(directory, 'selected');
  const other = repo(directory, 'unselected');
  try {
    symlinkSync(other, join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    t.skip('The execution environment denies test link creation.');
    return;
  }

  const result = run(root, ['status', 'quit']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Git root: ' + root), result.stdout);
  assert.match(result.stdout, /Status blocked by a linked or special file/);
  assert.doesNotMatch(result.stdout + result.stderr, /unselected|Existing work:/);
});

test('rejects Git config that could read an external file', t => {
  const directory = fixture(t);
  const root = repo(directory, 'selected');
  const externalConfig = join(directory, 'private-config');
  writeFileSync(externalConfig, 'private-config-value');
  appendFileSync(join(root, '.git', 'config'), '\n[include]\n\tpath = "' +
    externalConfig.replaceAll('\\', '/') + '"\n');

  const result = run(root, ['status', 'quit']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Git configuration can redirect access or run a filter/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-config|private-config-value/);
});

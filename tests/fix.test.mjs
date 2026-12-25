import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runTerminal } from '../src/tern.mjs';

const oldLine = 'export const total = () => 1;\n';
const newLine = 'export const total = () => 2;\n';
const originalCheck = 'node --test total.test.mjs';
const otherCheck = 'node --test other.test.mjs';

function fixture(t) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(parent, 'tern-fix-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), parent);
    rmSync(root, { recursive: true, force: true });
  });
  const read = path => readFileSync(join(root, path), 'utf8');
  const save = (path, contents) => writeFileSync(join(root, path), contents);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  git('init', '--quiet', '--template=');
  git('config', 'core.autocrlf', 'false');
  save('app.mjs', 'export const setting = "original";\n\n\n\n\n' + oldLine);
  save('total.test.mjs', "import assert from 'node:assert/strict';\n" +
    "import { total } from './app.mjs';\nassert.strictEqual(total(), 2);\n");
  save('other.mjs', 'export const marker = "developer";\n');
  save('other.test.mjs', "import assert from 'node:assert/strict';\n" +
    "import { marker } from './other.mjs';\nassert.strictEqual(marker, 'developer');\n");
  git('add', '--all');
  git('-c', 'user.name=TERN Test', '-c', 'user.email=tern@example.invalid',
    'commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture baseline');
  save('app.mjs', read('app.mjs').replace('"original"', '"staged"'));
  git('add', 'app.mjs');
  save('app.mjs', read('app.mjs').replace('"staged"', '"working"'));
  save('notes.txt', 'Untracked developer work\n');
  return { root, read };
}

function startRequest(type, area, outcome, check) {
  return ['request ' + type + ' ' + area, 'answer ' + type, 'answer ' + area, 'answer ' + outcome,
    'answer none', 'answer ' + check, 'answer yes'];
}

function propose(path, before, after) {
  return 'propose-edit ' + JSON.stringify({ path, before, after, routine: true });
}

function runProjectCheck(root, command) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const check = spawnSync(process.execPath, command.split(' ').slice(1),
    { cwd: root, env, encoding: 'utf8' });
  assert.ifError(check.error);
  const counts = {};
  for (const [key, label] of [['passed', 'pass'], ['failed', 'fail'], ['skipped', 'skipped']]) {
    const match = check.stdout.match(new RegExp('^(?:#|ℹ) ' + label + ' (\\d+)$', 'm'));
    assert.ok(match, check.stdout);
    counts[key] = Number(match[1]);
  }
  return { command, exitStatus: check.status, ...counts };
}

async function exercise(root, run) {
  const input = new PassThrough();
  const output = [];
  let onStatus;
  const terminal = runTerminal({ location: root, input,
    editRecoveryDirectory: join(root, 'fixture-recovery'), write(line) {
      output.push(line);
      if (line.startsWith('Existing work: ')) onStatus?.();
    } });
  terminal.catch(() => {});
  try {
    await run(async (...commands) => {
      const start = output.length;
      let timeout;
      const processed = new Promise((resolve, reject) => {
        onStatus = resolve;
        timeout = setTimeout(() => reject(new Error('Terminal did not finish: ' +
          output.slice(start).join('\n'))), 10_000);
      });
      input.write([...commands, 'status'].join('\n') + '\n');
      try {
        await processed;
        return output.slice(start).join('\n');
      } finally {
        clearTimeout(timeout);
        onStatus = undefined;
      }
    });
  } finally {
    input.end('quit\n');
    await terminal;
  }
}

const record = (phase, evidence) => 'record-fix-check ' + JSON.stringify({ phase, ...evidence });

test('a fix reproduces first, preserves developer work, and retains the focused and suite evidence', async t => {
  const { root, read } = fixture(t);
  const worktree = read('app.mjs');
  const index = readFileSync(join(root, '.git', 'index'));
  const baseline = runProjectCheck(root, originalCheck);
  const baselineSuite = runProjectCheck(root, 'node --test');
  assert.deepEqual(baseline, { command: originalCheck, exitStatus: 1, passed: 0, failed: 1, skipped: 0 });
  assert.deepEqual(baselineSuite, { command: 'node --test', exitStatus: 1, passed: 1, failed: 1, skipped: 0 });
  await exercise(root, async step => {
    const edit = propose('app.mjs', oldLine, newLine);
    const refused = await step(...startRequest('fix', 'app.mjs', 'Total returns two', originalCheck), edit);
    assert.match(refused, /No reported failure was reproduced/);
    assert.equal(read('app.mjs'), worktree);
    assert.match(await step(record('baseline', { ...baseline, exitStatus: 0, reproduced: true }), edit),
      /Use record-fix-check[\s\S]*No reported failure was reproduced/);
    assert.equal(read('app.mjs'), worktree);
    const applied = await step(record('baseline', { ...baseline, reproduced: true,
      unrelated: 'A marker rename in other.mjs was reported separately.' }), edit);
    assert.match(applied, /Applied replace to app\.mjs/);
    assert.doesNotMatch(applied, /approve-edit/);
    assert.equal(read('app.mjs'), worktree.replace(oldLine, newLine));

    const focused = runProjectCheck(root, originalCheck);
    const suite = runProjectCheck(root, 'node --test');
    assert.deepEqual(focused, { command: originalCheck, exitStatus: 0, passed: 1, failed: 0, skipped: 0 });
    assert.deepEqual(suite, { command: 'node --test', exitStatus: 0, passed: 2, failed: 0, skipped: 0 });
    assert.match(await step(record('focused', runProjectCheck(root, otherCheck))), /must match the agreed check/);

    const report = await step(record('focused', focused), record('suite', suite), 'fix-report');
    assert.match(report, /Developer-run baseline[\s\S]*node --test total\.test\.mjs[\s\S]*Exit status 1[\s\S]*0 passed, 1 failed, 0 skipped/);
    assert.match(report, /Developer-run focused[\s\S]*Exit status 0[\s\S]*1 passed, 0 failed, 0 skipped/);
    assert.match(report, /Developer-run suite[\s\S]*node --test[\s\S]*Exit status 0[\s\S]*2 passed, 0 failed, 0 skipped/);
    assert.match(report, /Unrelated finding.*other\.mjs/);
    assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
    assert.equal(read('notes.txt'), 'Untracked developer work\n');

    const undone = await step('undo-edit', record('focused', focused), 'fix-report');
    assert.match(undone, /Record the focused rerun and suite after applying the fix/);
    assert.match(undone, /Developer-run focused \(before TERN’s latest edit\)/);
    assert.match(undone, /Full suite unrun or unrecorded after TERN’s latest edit/);
    assert.equal(read('app.mjs'), worktree);
    assert.match(await step(edit), /Applied replace to app\.mjs/);
    assert.equal(runProjectCheck(root, originalCheck).exitStatus, 0);
    assert.equal(runProjectCheck(root, 'node --test').exitStatus, 0);

    const other = read('other.mjs');
    const unconfirmed = await step(...startRequest('fix', 'other.mjs', 'Marker should be developer', otherCheck),
      record('baseline', { ...runProjectCheck(root, otherCheck), reproduced: false }),
      propose('other.mjs', other, 'export const marker = "replacement";\n'), 'fix-report');
    assert.match(unconfirmed, /No reported failure was reproduced.*failure details/);
    assert.match(unconfirmed, /node --test other\.test\.mjs[\s\S]*Exit status 0/);
    assert.match(unconfirmed, /Focused check unrun[\s\S]*Full suite unrun/);
    assert.doesNotMatch(unconfirmed, /total\.test\.mjs/);
    assert.equal(read('other.mjs'), other);
    assert.equal(read('app.mjs'), worktree.replace(oldLine, newLine));
  });
});

for (const baselineBeforeUndo of [false, true]) {
  const timing = baselineBeforeUndo ? 'refreshes' : 'accepts';
  test('a fix ' + timing + ' its baseline after undoing an earlier request', async t => {
    const { root, read } = fixture(t);
    const worktree = read('app.mjs');
    const previous = read('other.mjs');
    const change = propose('other.mjs', previous, 'export const marker = "previous request";\n');
    const fix = propose('app.mjs', oldLine, newLine);

    await exercise(root, async step => {
      const prior = await step(...startRequest('change', 'other.mjs', 'Change its marker', otherCheck), change);
      assert.match(prior, /Applied replace to other\.mjs/);
      await step(...startRequest('fix', 'app.mjs', 'Total returns two', originalCheck));
      if (baselineBeforeUndo) {
        const baseline = runProjectCheck(root, originalCheck);
        assert.equal(baseline.exitStatus, 1);
        await step(record('baseline', { ...baseline, reproduced: true }));
      }

      assert.match(await step('undo-edit'), /Undid TERN’s edit to other\.mjs/);
      assert.equal(read('other.mjs'), previous);
      const baseline = runProjectCheck(root, originalCheck);
      assert.equal(baseline.exitStatus, 1);
      const pending = await step(record('focused', baseline), record('suite', { command: 'node --test', exitStatus: null }),
        fix, 'fix-report');
      assert.match(pending, /Record the focused rerun and suite after applying the fix/);
      assert.doesNotMatch(pending, /Recorded developer-run (?:focused|suite)/);
      assert.match(pending, /No reported failure was reproduced/);
      if (baselineBeforeUndo) assert.match(pending, /Developer-run baseline \(before TERN’s latest edit\)/);
      assert.equal(read('app.mjs'), worktree);

      const applied = await step(record('baseline', { ...baseline, reproduced: true }), fix);
      assert.match(applied, /Recorded developer-run baseline evidence/);
      assert.match(applied, /Applied replace to app\.mjs/);
      assert.equal(runProjectCheck(root, originalCheck).exitStatus, 0);
      assert.equal(read('other.mjs'), previous);
    });
  });
}

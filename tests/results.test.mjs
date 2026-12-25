import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runTerminal } from '../src/tern.mjs';

const file = 'defaults.mjs';
const original = 'export const limit = 3;\n';
const changed = 'export const limit = 5;\n';
const reason = 'Set the agreed default retry limit.';
const focus = 'node --test defaults.test.mjs';
const suite = 'node --test --test-concurrency=1';
const conditions = 'Same local Node runtime, dependencies and intended suite';
const expectedSkips = ['requires a Windows credential'];
const unrelated = 'unrelated cache case: fixture not available';
const result = 'change-report';
const passingFocus = { command: focus, exitStatus: 0, passed: 1, failed: 0, skipped: 0 };
const passingSuite = { command: suite, exitStatus: 0, passed: 2, failed: 0, skipped: 1,
  complete: true, conditions, failures: [], expectedSkips };
const proposal = 'propose-edit ' + JSON.stringify({ path: file, before: original, after: changed,
  reason, routine: true });
const request = type => ['request ' + type + ' the default retry limit', 'answer ' + type,
  'answer ' + file, 'answer The default retry limit is five', 'answer none', 'answer ' + focus, 'answer yes'];
const record = (phase, evidence, type = 'change') =>
  'record-' + type + '-check ' + JSON.stringify({ phase, ...evidence });

function checkout(t) {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, 'tern-results-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), temp);
    rmSync(root, { recursive: true, force: true });
  });
  const write = (path, value) => writeFileSync(join(root, path), value);
  const read = path => readFileSync(join(root, path), 'utf8');
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  const app = label => 'export const label = "' + label + '";\n\n\n\n\n' + original;
  write(file, app('original'));
  write('defaults.test.mjs', "import assert from 'node:assert/strict';\n" +
    "import { limit } from './defaults.mjs';\nassert.equal(limit, 5);\n");
  write('other.test.mjs', "import test from 'node:test';\n" +
    "test('unrelated case', () => {});\n" +
    "test.skip('requires a Windows credential', () => {});\n");
  git('init', '--quiet', '--template=');
  git('config', 'core.autocrlf', 'false');
  git('add', '--all');
  git('-c', 'user.name=TERN Test', '-c', 'user.email=tern@example.invalid',
    'commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture baseline');
  write(file, app('staged developer line'));
  git('add', file);
  const worktree = app('unstaged developer line');
  write(file, worktree);
  write('notes.txt', 'Untracked developer work\n');
  const index = () => readFileSync(join(root, '.git', 'index'));
  const head = () => git('rev-parse', 'HEAD').toString().trim();
  return { root, read, index, head, worktree };
}

function runCheck(root, command) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const check = spawnSync(process.execPath, command.split(' ').slice(1), { cwd: root, env, encoding: 'utf8' });
  assert.ifError(check.error);
  const evidence = { command, exitStatus: check.status };
  for (const [key, summary] of [['passed', 'pass'], ['failed', 'fail'], ['skipped', 'skipped']]) {
    const match = check.stdout.match(new RegExp('^(?:#|ℹ) ' + summary + ' (\\d+)$', 'm'));
    assert.ok(match, check.stdout);
    evidence[key] = Number(match[1]);
  }
  return evidence;
}

async function exercise(root, useTerminal) {
  const input = new PassThrough();
  const output = [];
  let onStatus;
  const terminal = runTerminal({ location: root, input, checkOptions: { image: '' },
    editRecoveryDirectory: join(root, 'fixture-recovery'), write(line) {
      output.push(line);
      if (line.startsWith('Existing work: ')) onStatus?.();
    } });
  terminal.catch(() => {});
  try {
    await useTerminal(async (...commands) => {
      const start = output.length;
      let timeout;
      const processed = new Promise((resolve, reject) => {
        onStatus = resolve;
        timeout = setTimeout(() => reject(new Error('Terminal did not finish:\n' + output.slice(start).join('\n'))), 10_000);
      });
      input.write([...commands, 'status'].join('\n') + '\n');
      try {
        await processed;
        return output.slice(start, -1).join('\n');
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

test('reports the actual local diff, comparable runs, expected skip, and CI discrepancy', async t => {
  const { root, read, worktree } = checkout(t);
  const before = runCheck(root, suite);
  assert.deepEqual(before, { command: suite, exitStatus: 1, passed: 1, failed: 1, skipped: 1 });
  await exercise(root, async step => {
    const applied = await step(...request('change'), record('baseline-suite', {
      ...before, conditions, complete: true, failures: ['default retry limit expected 5, saw 3'], expectedSkips,
    }), proposal);
    assert.match(applied, /Applied replace to defaults\.mjs/);
    assert.equal(read(file), worktree.replace(original, changed));
    const focused = runCheck(root, focus);
    const after = runCheck(root, suite);
    assert.deepEqual(focused, passingFocus);
    assert.deepEqual(after, { command: suite, exitStatus: 0, passed: 2, failed: 0, skipped: 1 });
    const report = await step(record('focused', focused), record('suite', {
      ...passingSuite, ...after, noNewlyDisabled: true, ci: 'CI used Node 22 and failed the retry check.',
    }), result);
    assert.match(report, /Verified locally/);
    assert.match(report, /[-] ?export const limit = 3;[\s\S]*[+] ?export const limit = 5;/);
    assert.ok(report.includes(file) && report.includes(reason), report);
    assert.match(report, /1 staged, 1 unstaged, 1 untracked/);
    assert.doesNotMatch(report, /staged developer line|Untracked developer work/);
    assert.match(report, /node --test --test-concurrency=1\nExit status 1\.\n1 passed, 1 failed, 1 skipped/);
    assert.match(report, /node --test defaults\.test\.mjs\nExit status 0\.\n1 passed, 0 failed, 0 skipped/);
    assert.match(report, /node --test --test-concurrency=1\nExit status 0\.\n2 passed, 0 failed, 1 skipped/);
    assert.match(report, /requires a Windows credential/);
    assert.match(report, /CI used Node 22 and failed the retry check\./);
    assert.match(report, /CI owner/i);
  });
});

test('acceptance alone cannot consent to the unchanged unrelated baseline failures', async t => {
  const { root } = checkout(t);
  const failingSuite = { ...passingSuite, exitStatus: 1, passed: 1, failed: 1, failures: [unrelated] };
  await exercise(root, async step => {
    const pending = await step(...request('change'), record('baseline-suite', failingSuite), proposal,
      record('focused', passingFocus), record('suite', { ...failingSuite, noNewlyDisabled: true,
        unrelatedFailures: true }), result);
    assert.match(pending, /Partially verified/);
    assert.ok(pending.includes(unrelated), pending);
    assert.match(pending, /accept-baseline-exceptions/);
    const approvedWork = await step('accept-result', result);
    assert.match(approvedWork, /Accepted by the developer/i);
    assert.match(approvedWork, /Partially verified/);
    assert.doesNotMatch(approvedWork, /Verified with baseline exceptions/);
    assert.match(await step('accept-baseline-exceptions', result), /Verified with baseline exceptions/);
  });
});

test('a post-edit suite that ran zero tests leaves regressions unverified', async t => {
  const { root } = checkout(t);
  await exercise(root, async step => {
    const report = await step(...request('change'), record('baseline-suite', passingSuite), proposal,
      record('focused', passingFocus), record('suite', { ...passingSuite, passed: 0, skipped: 0,
        expectedSkips: [], noNewlyDisabled: true }), result);
    assert.match(report, /0 passed, 0 failed, 0 skipped/);
    assert.match(report, /Verification: Partially verified\./);
    assert.match(report, /Regression status is unverified\./);
  });
});

test('incomparable, unrun, and invalidated checks remain visible after interruption', async t => {
  const { root, read, worktree } = checkout(t);
  await exercise(root, async step => {
    const interrupted = await step(...request('change'), record('baseline-suite', passingSuite), proposal,
      record('focused', passingFocus), record('suite', { ...passingSuite, conditions: 'Different runtime' }), result);
    assert.match(interrupted, /Partially verified/);
    assert.match(interrupted, /regressions?[^\n]*unverified|regressions?[^\n]*unconfirm/i);
    const cancelled = await step(record('suite', { command: suite, exitStatus: null,
      unrun: ['integration suite'], limitation: 'Service fixture unavailable.' }), 'cancel');
    assert.match(cancelled, /cancel|interrupt/i);
    assert.match(cancelled, /unrun checks: integration suite/i);
    assert.match(cancelled, /Service fixture unavailable\./);
    assert.match(cancelled, /[+] ?export const limit = 5;/);
    assert.equal(read(file), worktree.replace(original, changed));
    const undone = await step('undo-edit', result);
    assert.match(undone, /before TERN’s latest edit/);
    assert.doesNotMatch(undone, /Verified locally|Verified with baseline exceptions/);
    assert.equal(read(file), worktree);
  });
});

test('unstable or newly disabled checks cannot produce a verified outcome', async t => {
  const { root } = checkout(t);
  await exercise(root, async step => {
    const passing = { ...passingSuite, noNewlyDisabled: true };
    const before = await step(...request('change'), record('baseline-suite', passingSuite), proposal,
      record('focused', passingFocus), record('suite', { ...passing, noNewlyDisabled: false }), result);
    assert.match(before, /Blocked or unsuccessful[\s\S]*newly disabled checks/);
    const after = await step(record('suite', { ...passing, exitStatus: 1, failed: 1, failures: [unrelated] }),
      record('suite', passing), result);
    assert.match(after, /Partially verified[\s\S]*Comparable attempts returned different results/);
  });
});

test('result evidence does not verify a file changed since the recorded edit', async t => {
  const { root, read } = checkout(t);
  await exercise(root, async step => {
    const verified = await step(...request('change'), record('baseline-suite', passingSuite), proposal,
      record('focused', passingFocus), record('suite', { ...passingSuite, noNewlyDisabled: true }), result);
    assert.match(verified, /Verified locally/);
    writeFileSync(join(root, file), read(file).replace(changed, 'export const limit = 7;\n'));
    const after = await step(result);
    assert.match(after, /current file state differs[\s\S]*Partially verified/);
    assert.doesNotMatch(after, /Verified locally/);
  });
});

test('a newly failing check blocks verification even when the number of failures is unchanged', async t => {
  const { root } = checkout(t);
  const failingSuite = { ...passingSuite, exitStatus: 1, passed: 1, failed: 1 };
  await exercise(root, async step => {
    const report = await step(...request('change'), record('baseline-suite', { ...failingSuite, failures: [unrelated] }),
      proposal, record('focused', passingFocus), record('suite', { ...failingSuite, failures: ['new regression'],
        noNewlyDisabled: true, unrelatedFailures: true }), result);
    assert.match(report, /Blocked or unsuccessful/);
    assert.ok(report.includes('new regression'), report);
    assert.doesNotMatch(await step('accept-baseline-exceptions', result), /Verified with baseline exceptions/);
  });
});

test('revision and rejection preserve work and a reproduced defect reopens investigation', async t => {
  const { root, read, worktree, head, index } = checkout(t);
  const originalHead = head();
  const originalIndex = index();
  await exercise(root, async step => {
    const baseline = { command: focus, exitStatus: 1, passed: 0, failed: 1, skipped: 0, reproduced: true };
    const failed = await step(...request('fix'), record('baseline', baseline, 'fix'), proposal,
      record('focused', { ...passingFocus, exitStatus: 1, passed: 0, failed: 1 }, 'fix'), 'fix-report');
    assert.match(failed, /Blocked or unsuccessful/);
    const revised = await step('revise-result Check the retry limit at startup.', 'fix-report');
    assert.match(revised, /revis/i);
    assert.match(revised, /Check the retry limit at startup\./);
    const rejected = await step('reject-result', 'fix-report');
    assert.match(rejected, /reject/i);
    assert.equal(read(file), worktree.replace(original, changed));
    assert.equal(read('notes.txt'), 'Untracked developer work\n');
    assert.deepEqual(index(), originalIndex);
    assert.equal(head(), originalHead);
    const reopened = await step('reopen-investigation The agreed check still reports limit 3 at startup.',
      'answer review', 'review-report');
    assert.match(reopened, /reopen/i);
    assert.match(reopened, /The agreed check still reports limit 3 at startup\./);
    assert.match(reopened, /review|investigat/i);
    assert.equal(read(file), worktree.replace(original, changed));
    assert.equal(head(), originalHead);
    await step('undo-edit');
    assert.equal(read(file), worktree);
    assert.deepEqual(index(), originalIndex);
  });
});

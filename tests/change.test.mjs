import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runTerminal } from '../src/tern.mjs';

const original = 'export const retryLimit = 3;\n';
const changed = 'export const retryLimit = 5;\n';
const related = 'export const label = "current";\nexport const detail = "three retries";\n';
const focused = 'node --test defaults.test.mjs';
const outcome = 'The default retry limit is five';
const approve = /Use approve-edit (\d+)/;

function checkout(t) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(parent, 'tern-change-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), parent);
    rmSync(root, { recursive: true, force: true });
  });
  const save = (path, contents) => writeFileSync(join(root, path), contents);
  const read = path => readFileSync(join(root, path), 'utf8');
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  git('init', '--quiet', '--template=');
  git('config', 'core.autocrlf', 'false');
  save('defaults.mjs', 'export const setting = "original";\n\n\n\n\n' + original);
  save('related.mjs', related);
  save('defaults.test.mjs', "import assert from 'node:assert/strict';\n" +
    "import { retryLimit } from './defaults.mjs';\nassert.strictEqual(retryLimit, 5);\n");
  save('related.test.mjs', "import assert from 'node:assert/strict';\n" +
    "import { label } from './related.mjs';\nassert.strictEqual(label, 'current');\n");
  git('add', '--all');
  git('-c', 'user.name=TERN Test', '-c', 'user.email=tern@example.invalid',
    'commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture baseline');
  save('defaults.mjs', read('defaults.mjs').replace('"original"', '"staged"'));
  git('add', 'defaults.mjs');
  save('defaults.mjs', read('defaults.mjs').replace('"staged"', '"working"'));
  save('notes.txt', 'Untracked developer work\n');
  return { root, read, index: () => readFileSync(join(root, '.git', 'index')) };
}

function runProjectCheck(root, command) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, command.split(' ').slice(1), { cwd: root, env, encoding: 'utf8' });
  assert.ifError(result.error);
  const evidence = { command, exitStatus: result.status };
  for (const [key, label] of [['passed', 'pass'], ['failed', 'fail'], ['skipped', 'skipped']]) {
    const count = result.stdout.match(new RegExp('^(?:#|ℹ) ' + label + ' (\\d+)$', 'm'));
    assert.ok(count, result.stdout);
    evidence[key] = Number(count[1]);
  }
  return evidence;
}

async function exercise(root, run) {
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
    await run(async (...commands) => {
      const start = output.length;
      let timer;
      const processed = new Promise((resolve, reject) => {
        onStatus = resolve;
        timer = setTimeout(() => reject(new Error('Terminal did not finish:\n' + output.slice(start).join('\n'))), 10_000);
      });
      input.write([...commands, 'status'].join('\n') + '\n');
      try {
        await processed;
        return output.slice(start).join('\n');
      } finally {
        clearTimeout(timer);
        onStatus = undefined;
      }
    });
  } finally {
    input.end('quit\n');
    await terminal;
  }
}

const agree = ['answer defaults.mjs', 'answer ' + outcome, 'answer none', 'answer ' + focused, 'answer yes'];
const proposal = (path, before, after, details) =>
  'propose-edit ' + JSON.stringify({ path, before, after, routine: true, ...details });
const record = (phase, evidence) => 'record-change-check ' + JSON.stringify({ phase, ...evidence });
const edit = proposal('defaults.mjs', original, changed);

test('a small change retains comparable developer-run evidence and preserves existing work', async t => {
  const { root, read, index } = checkout(t);
  const worktree = read('defaults.mjs');
  const staged = index();
  const baseline = runProjectCheck(root, focused);
  assert.deepEqual(baseline, { command: focused, exitStatus: 1, passed: 0, failed: 1, skipped: 0 });

  await exercise(root, async step => {
    const applied = await step('request change the default retry limit to five', 'answer change', ...agree,
      record('baseline', { ...baseline, unrelated: 'Review related.mjs separately.' }), edit);
    assert.match(applied, /Recorded developer-run baseline evidence/);
    assert.match(applied, /Applied replace to defaults\.mjs/);
    assert.doesNotMatch(applied, approve);
    assert.equal(read('defaults.mjs'), worktree.replace(original, changed));

    const focusResult = runProjectCheck(root, focused);
    const suite = runProjectCheck(root, 'node --test');
    assert.deepEqual(focusResult, { command: focused, exitStatus: 0, passed: 1, failed: 0, skipped: 0 });
    assert.deepEqual(suite, { command: 'node --test', exitStatus: 0, passed: 2, failed: 0, skipped: 0 });
    const report = await step(record('focused', focusResult), record('suite', suite), 'change-report');
    assert.match(report, /Change evidence[\s\S]*Requested outcome: "The default retry limit is five"/);
    assert.match(report, /Developer-run baseline[^\n]*defaults\.test\.mjs\nExit status 1\.\n0 passed, 1 failed, 0 skipped/);
    assert.match(report, /Developer-run focused[^\n]*defaults\.test\.mjs\nExit status 0\.\n1 passed, 0 failed, 0 skipped/);
    assert.match(report, /Developer-run suite[^\n]*node --test\nExit status 0\.\n2 passed, 0 failed, 0 skipped/);
    assert.match(report, /Unrelated finding: Review related\.mjs separately/);
    assert.equal(read('related.mjs'), related);
    assert.equal(read('notes.txt'), 'Untracked developer work\n');
    assert.deepEqual(index(), staged);

    const undone = await step('undo-edit', 'change-report');
    assert.match(undone, /Developer-run focused \(before TERN’s latest edit\)/);
    assert.match(undone, /Focused check unrun or unrecorded[\s\S]*Full suite unrun or unrecorded/);
    assert.equal(read('defaults.mjs'), worktree);
    assert.deepEqual(index(), staged);

    const unrun = await step('run-check', 'change-report');
    assert.match(unrun, /Isolated baseline check attempt\nCheck unrun\./);
    assert.match(unrun, /Baseline unrun or unrecorded/);
  });
});

test('a vague change waits for clarification and scope expansion requires the latest exact approval', async t => {
  const { root, read, index } = checkout(t);
  const worktree = read('defaults.mjs');
  const staged = index();
  const expansion = {
    reason: 'The related label should follow the same local default.',
    impact: 'Only the related label changes.',
    alternative: 'Keep the original label.',
  };
  const originalDetail = 'export const detail = "three retries";\n';
  const revised = 'export const detail = "five retries";\n';

  await exercise(root, async step => {
    const early = await step('request change how the defaults and labels work', 'answer change', 'answer whatever', edit);
    assert.match(early, /Which area of the selected project is affected\?/);
    assert.match(early, /agree on its local check before editing/);
    assert.equal(read('defaults.mjs'), worktree);
    assert.match(await step(...agree, edit), /Applied replace to defaults\.mjs/);
    assert.match(await step('change-report'), /Baseline unrun or unrecorded/);

    const initial = await step(proposal('related.mjs', originalDetail, 'export const detail = "new";\n', expansion));
    assert.match(initial, /related\.mjs \(replace, revised scope\)[\s\S]*Only the related label changes\./);
    const first = initial.match(approve)?.[1];
    assert.ok(first, initial);
    assert.equal(read('related.mjs'), related);
    const revision = await step(proposal('related.mjs', originalDetail, revised, expansion));
    const latest = revision.match(approve)?.[1];
    assert.ok(latest, revision);
    assert.notEqual(first, latest);
    assert.match(await step('approve-edit ' + first), /Approve only the latest protected proposal ID/);
    assert.equal(read('related.mjs'), related);
    assert.match(await step('approve-edit ' + latest), /Applied replace to related\.mjs/);
    assert.equal(read('related.mjs'), related.replace(originalDetail, revised));

    const blocked = await step('request redesign the entire project', edit);
    assert.match(blocked, /The developer owns broad redesigns/);
    assert.equal(read('defaults.mjs'), worktree.replace(original, changed));
    assert.deepEqual(index(), staged);
  });
});

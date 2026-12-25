import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runTerminal } from '../src/tern.mjs';

const secret = 'fixture-private-value';
const imageId = 'sha256:' + 'b'.repeat(64);

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '--no-optional-locks', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
}

function checkout(t, files) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(parent, 'tern-t5-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), parent);
    rmSync(root, { recursive: true, force: true });
  });
  git(root, 'init', '--quiet', '--template=');
  for (const [path, contents] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return root;
}

function snapshot(root, paths) {
  return {
    status: git(root, 'status', '--porcelain=v1', '--untracked-files=all'),
    staged: git(root, 'diff', '--cached'),
    unstaged: git(root, 'diff'),
    bytes: paths.map(path => readFileSync(join(root, path))),
  };
}

function fakeDocker(outcomes, unavailable = false) {
  const started = [];
  let current;
  return {
    started,
    async run(args) {
      switch (args.slice(0, 2).join(' ')) {
        case 'image inspect':
          return unavailable ? { code: 1 } : { code: 0, stdout: imageId + ' linux 0' };
        case 'container create': {
          assert.ok(args.includes('--network=none'));
          assert.ok(args.includes('--read-only'));
          const mount = args[args.indexOf('--mount') + 1];
          assert.match(mount, /,target=\/work,readonly$/);
          current = args.at(-1).slice(2);
          const folder = mount.split(',')[1].slice('source='.length);
          assert.deepEqual(readdirSync(folder), [current]);
          assert.ok(Object.hasOwn(outcomes, current));
          return { code: 0 };
        }
        case 'container start': {
          started.push(current);
          const { exit, failed, skipped = 0, dependency = false, diagnostics = [] } = outcomes[current];
          const stdout = ['TAP version 13', '# ' + secret,
            ...(dependency ? ['# Error [ERR_MODULE_NOT_FOUND]: Cannot find package ' + secret] : []),
            ...diagnostics,
            '# pass ' + Number(exit === 0 && !skipped), '# fail ' + failed, '# cancelled 0',
            '# skipped ' + skipped, '# todo 0', '# duration_ms 1'].join('\n');
          return { code: exit, stdout, stderr: secret };
        }
        case 'container inspect':
          return { code: 0, stdout: JSON.stringify({ Status: 'exited', ExitCode: outcomes[current].exit }) };
        case 'container rm':
          return { code: 0 };
        default:
          assert.fail('Unexpected Docker arguments: ' + args.slice(0, 2).join(' '));
      }
    },
  };
}

function begin(goal) {
  return ['request ' + goal, 'answer review', 'answer tests', 'answer identify the local result',
    'answer none', 'discover-checks'];
}

const agree = file => ['answer node --test ' + file, 'answer yes'];

async function run(root, docker, input, sharing = {}) {
  const output = [];
  await runTerminal({ ...sharing, location: root, checkOptions: { image: 'fixture-node', docker: docker.run },
    input: Readable.from([input.join('\n') + '\nquit\n']), write: line => output.push(line) });
  return output.join('\n');
}

test('review discovers without a test name, retains classified evidence, and revises a selected fix read-only', async t => {
  const files = { 'fail.test.mjs': 'test evidence\n', 'pass.test.mjs': 'pass', 'setup.test.mjs': 'setup',
    'skip.test.mjs': 'skip', 'missing.test.mjs': 'unrun', 'README.md': 'Notes\nlocal fixture\n' + secret,
    'package.json': '{"name":"local-fixture"}', 'private.txt': secret };
  const root = checkout(t, files);
  git(root, 'add', 'README.md');
  writeFileSync(join(root, 'README.md'), files['README.md'] + '\nexisting unstaged work');
  const before = snapshot(root, Object.keys(files));
  const docker = fakeDocker({ 'fail.test.mjs': { exit: 1, failed: 1 },
    'pass.test.mjs': { exit: 0, failed: 0 }, 'setup.test.mjs': { exit: 1, failed: 1, dependency: true },
    'skip.test.mjs': { exit: 0, failed: 0, skipped: 1 } });
  const output = await run(root, docker, [
    ...begin('investigate the inconsistent result'), 'run-check',
    'review-file README.md local fixture', 'review-file package.json local-fixture',
    'review-file fail.test.mjs test evidence',
    ...agree('fail.test.mjs'), 'run-check',
    'answer node --test pass.test.mjs', 'run-check', 'answer yes', 'run-check',
    ...agree('setup.test.mjs'), 'run-check',
    ...agree('skip.test.mjs'), 'run-check',
    'review-report', 'feedback 1 retain the existing behavior', 'feedback 1 compare the default input first',
  ]);
  assert.deepEqual(docker.started, ['fail.test.mjs', 'pass.test.mjs', 'setup.test.mjs', 'skip.test.mjs']);
  assert.match(output, /Candidate checks:[\s\S]*node --test fail\.test\.mjs/);
  assert.match(output, /Check unrun\. Agree on an in-scope check/);
  assert.match(output, /README\.md:2[\s\S]*package\.json:1[\s\S]*fail\.test\.mjs:1/);
  assert.match(output, /1 staged, 1 unstaged,[\s\S]*Tracked diff: staged 1 file changed/);
  assert.match(output, /Command: node --test --test-reporter=tap \.\/fail\.test\.mjs[\s\S]*Exit status: 1[\s\S]*0 passed, 1 failed, 0 skipped/);
  assert.match(output, /Confirmed local test failure, finding 1\. The underlying cause is unverified\./);
  assert.match(output, /Proposed fix:[\s\S]*fail\.test\.mjs/);
  assert.match(output, /Possible environment issue:[\s\S]*Skipped tests were unverified/);
  assert.match(output, /Unrun candidate checks: missing\.test\.mjs/);
  assert.match(output, /Revised plan for finding 1[\s\S]*compare the default input first[\s\S]*Waiting for implementation authorization/);
  assert.doesNotMatch(output, new RegExp(secret));
  assert.deepEqual(snapshot(root, Object.keys(files)), before);
});

test('review reports a CI disparity and missing local prerequisites without claiming a defect', async t => {
  const root = checkout(t, { 'ci.test.mjs': 'fixture' });
  const docker = fakeDocker({}, true);
  const output = await run(root, docker, [
    ...begin('investigate a failure that only happens in CI'), ...agree('ci.test.mjs'), 'run-check', 'review-report',
    'feedback 1 change an assertion',
  ]);
  assert.deepEqual(docker.started, []);
  assert.match(output, /No local defect confirmed/);
  assert.match(output, /developer must provide a running local Docker Desktop Linux engine/);
  assert.match(output, /Unrun candidate checks: ci\.test\.mjs/);
  assert.match(output, /For the CI owner: compare the exact command, Node version, dependencies/);
  assert.doesNotMatch(output, /Confirmed local test failure|Revised plan/);
});

test('discovery and file evidence exclude nested projects and do not dispatch tests', async t => {
  const root = checkout(t, { 'local.test.mjs': 'local fixture', 'nested/.git': 'nested marker',
    'nested/outside.test.mjs': secret, 'node_modules/dependency.test.mjs': secret, '.env': secret });
  const docker = fakeDocker({});
  const output = await run(root, docker, [
    ...begin('find failures'), 'review-file nested/outside.test.mjs private', 'review-file .env private',
    'review-report',
  ]);
  assert.match(output, /node --test local\.test\.mjs/);
  assert.match(output, /File evidence unavailable/);
  assert.match(output, /No checks were run/);
  assert.doesNotMatch(output, /node --test (?:nested|node_modules)|fixture-private-value/);
  assert.deepEqual(docker.started, []);
});

test('discovery finds nonconventional JavaScript checks using local node:test declarations', async t => {
  const files = {
    'checks/rounding.mjs': "import { test } from 'node:test';\ntest('rounding', () => {});",
    'totals.cjs': "const test = require('node:test');\ntest('totals', () => {});",
    'helper.mjs': "// import test from 'node:test';\nexport const total = 1;",
  };
  const root = checkout(t, files);
  const before = snapshot(root, Object.keys(files));
  const docker = fakeDocker({});
  const output = await run(root, docker, [...begin('find failures'), 'review-report']);
  assert.match(output, /node --test checks\/rounding\.mjs/);
  assert.match(output, /node --test totals\.cjs/);
  assert.doesNotMatch(output, /helper\.mjs/);
  assert.deepEqual(docker.started, []);
  assert.deepEqual(snapshot(root, Object.keys(files)), before);
});

test('Windows check aliases use the discovered path in review accounting', { skip: process.platform !== 'win32' }, async t => {
  const root = checkout(t, { 'first.test.mjs': 'fixture', 'MixedCase.test.mjs': 'fixture' });
  const docker = fakeDocker({ 'first.test.mjs': { exit: 0, failed: 0 },
    'mixedcase.test.mjs': { exit: 0, failed: 0 } });
  const output = await run(root, docker, [
    ...begin('find failures'), ...agree('first.test.mjs'), 'run-check',
    'answer node --test mixedcase.test.mjs', 'run-check', 'answer yes', 'run-check', 'review-report',
  ]);
  assert.deepEqual(docker.started, ['first.test.mjs', 'mixedcase.test.mjs']);
  assert.match(output, /Check unrun\. Agree on an in-scope check/);
  assert.doesNotMatch(output, /Unrun candidate checks:.*MixedCase\.test\.mjs/);
});

test('review separates a confirmed mixed-run failure from a missing dependency', async t => {
  const root = checkout(t, { 'mixed.test.mjs': 'fixture' });
  const docker = fakeDocker({ 'mixed.test.mjs': { exit: 1, failed: 2, diagnostics: [
    'not ok 1 - comparison', '  ---', "  failureType: 'testCodeFailure'",
    "  code: 'ERR_ASSERTION'", '  error: ' + secret, '  ...',
    'not ok 2 - prerequisite', '  ---', "  failureType: 'testCodeFailure'",
    "  code: 'ERR_MODULE_NOT_FOUND'", '  ...',
  ] } });
  const output = await run(root, docker, [
    ...begin('find failures'), ...agree('mixed.test.mjs'), 'run-check', 'review-report',
    'feedback 1 inspect the comparison first',
  ]);
  assert.match(output, /Confirmed local test failure, finding 1/);
  assert.match(output, /Possible environment issue: a module or package could not be resolved/);
  assert.match(output, /Revised plan for finding 1[\s\S]*Waiting for implementation authorization/);
  assert.doesNotMatch(output, new RegExp(secret));
});

test('review uses labeled developer-run evidence after an isolated import could not run the test', async t => {
  const source = 'app.mjs';
  const check = 'total.test.mjs';
  const files = { [source]: 'export const total = 1;\n',
    [check]: "import { total } from './app.mjs';\nassert.equal(total, 2);\n" };
  const root = checkout(t, files);
  const before = snapshot(root, Object.keys(files));
  const docker = fakeDocker({ [check]: { exit: 1, failed: 1, dependency: true, diagnostics: [
    'not ok 1 - total.test.mjs', '  ---', "  failureType: 'testCodeFailure'",
    '  exitCode: 1', "  error: 'test failed'", "  code: 'ERR_TEST_FAILURE'", '  ...',
  ] } });
  const command = 'node --test ' + check;
  const evidence = { command, exitStatus: 1, passed: 0, failed: 1, skipped: 0, reproduced: true };
  const record = value => 'record-review-check ' + JSON.stringify(value);
  const payloads = [];
  const output = await run(root, docker, [
    'request Investigate the total', 'answer review', 'answer ' + source, 'answer The total is two',
    'answer none', ...agree(check), 'run-check', 'review-report',
    'prepare-diagnosis 1 app.mjs:1-1 total.test.mjs:1-2',
    record({ ...evidence, command: 'node --test other.test.mjs' }),
    record({ ...evidence, stdout: secret }), record({ ...evidence, exitStatus: 0 }),
    record(evidence), 'review-report', 'prepare-diagnosis 2 app.mjs:1-1 total.test.mjs:1-2',
    'share yes', 'reason diagnosis',
  ], { getProvider: () => ({ provider: 'Fixture Provider', model: 'Fixture Model', allow: ['diagnosis'],
    async send(payload) { payloads.push(payload); return {}; } }) });
  assert.match(output, /No local defect confirmed[\s\S]*Possible environment issue/);
  assert.match(output, /after a confirmed check failure/);
  assert.doesNotMatch(output, /Confirmed local test failure, finding 1/);
  assert.equal(Array.from(output.matchAll(/Use record-review-check with JSON/g)).length, 3);
  assert.match(output, /Developer-run check — node --test total\.test\.mjs[\s\S]*Developer-reported reproduction, finding 2/);
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0].context.diagnosis.check, {
    file: check, exitStatus: 1, failed: 1, passed: 0, skipped: 0, dependencyError: false,
  });
  assert.doesNotMatch(output, new RegExp(secret));
  assert.deepEqual(docker.started, [check]);
  assert.deepEqual(snapshot(root, Object.keys(files)), before);
});

test('review sends only previewed and approved evidence and keeps the model draft read-only', async t => {
  const source = 'src/rounding.mjs';
  const check = 'rounding.test.mjs';
  const before = 'export const total = 2;';
  const after = 'export const total = 3;';
  const files = {
    [source]: before + '\nconst token = "' + secret + '";\n',
    [check]: 'assert.equal(total, 3);\n',
    'unrelated.mjs': secret,
  };
  const root = checkout(t, files);
  const snapshotBefore = snapshot(root, Object.keys(files));
  const docker = fakeDocker({ [check]: { exit: 1, failed: 1 } });
  const edit = { path: source, before, after, reason: 'Match the expected total',
    impact: 'Change the default total', alternative: 'Keep the current default' };
  const payloads = [];
  const output = await run(root, docker, [
    'request Investigate the total', 'answer review', 'answer ' + source,
    'answer The default total is three', 'answer none', ...agree(check), 'run-check',
    'reason diagnosis', 'prepare-diagnosis 1 ' + source + ':1-2 ' + check + ':1-1',
    'prepare-diagnosis 1 ' + source + ':1-1 ' + check + ':1-1', 'reason diagnosis',
    'share no', 'reason diagnosis', 'share yes', 'reason diagnosis', 'reason diagnosis',
    'propose-edit ' + JSON.stringify({ ...edit, routine: true }),
    ...begin('Investigate a different task'), ...agree(check), 'reason diagnosis',
  ], {
    getProvider: () => ({ provider: 'Fixture Provider', model: 'Fixture Model', allow: ['diagnosis'],
      async send(payload) {
        payloads.push(payload);
        return { diagnosis: 'The exported default disagrees with the assertion.', citations: [source + ':1', check + ':1'],
          edit: payloads.length === 1 ? { ...edit, path: 'unrelated.mjs' } : { ...edit, routine: true } };
      } }),
  });
  assert.match(output, /Prepare and preview diagnosis evidence/);
  assert.match(output, /Use short evidence without credentials/);
  assert.match(output, /Diagnosis evidence preview[\s\S]*Project sharing approved/);
  assert.doesNotMatch(output.slice(0, output.indexOf('Project sharing approved')), /Contacting the configured hosted provider/);
  assert.match(output, /Project sharing refused/);
  assert.match(output, /did not return a valid diagnosis/);
  assert.match(output, /Model diagnosis for review/);
  assert.ok(output.includes(JSON.stringify(edit)), output);
  assert.doesNotMatch(output, /"routine":true/);
  assert.match(output, /Start a scoped fix or change/);
  assert.match(output.slice(output.lastIndexOf('Candidate checks:')), /Prepare and preview diagnosis evidence/);
  assert.doesNotMatch(output, new RegExp(secret));
  const evidence = { model: 'Fixture Model', context: { diagnosis: {
    summary: 'Investigate the total', expected: 'The default total is three',
    check: { file: check, exitStatus: 1, failed: 1, passed: 0, skipped: 0, dependencyError: false },
    excerpts: [{ file: source, start: 1, end: 1, text: before + '\n' },
      { file: check, start: 1, end: 1, text: files[check] }],
  } } };
  assert.deepEqual(payloads, [evidence, evidence]);
  assert.deepEqual(snapshot(root, Object.keys(files)), snapshotBefore);
});

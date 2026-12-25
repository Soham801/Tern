import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { runTerminal } from '../src/tern.mjs';

const image = 'fixture-node';
const id = 'sha256:' + 'a'.repeat(64);
const testName = 'example.test.mjs';
const begin = [
  'request find failing tests', 'answer review', 'answer test',
  'answer see test results', 'answer none', 'answer node --test ' + testName, 'answer yes',
];
const tap = [
  'TAP version 13', 'ok 1 - fixture', '1..1', '# tests 1', '# suites 0', '# pass 1',
  '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 125',
].join('\n');
const fixture = [
  "import assert from 'node:assert/strict';",
  "import { execFileSync } from 'node:child_process';",
  "import { existsSync, writeFileSync } from 'node:fs';",
  "import { networkInterfaces } from 'node:os';",
  "import test from 'node:test';",
  "test('local process and child stay inside the check', () => {",
  "  assert.ok(Object.values(networkInterfaces()).flat().every(address => address.internal));",
  "  assert.equal(existsSync('/work/.git'), false);",
  "  assert.equal(existsSync('/work/private.txt'), false);",
  "  assert.equal(process.getuid(), 65534);",
  "  writeFileSync('/tmp/tern-result', 'local output');",
  "  console.log('dummy-live-output');",
  "  console.error('dummy-live-error');",
  "  assert.throws(() => writeFileSync('/work/changed', 'blocked'), error => ['EROFS', 'EACCES'].includes(error.code));",
  "  execFileSync(process.execPath, ['--input-type=module', '--eval',",
  "    'import { writeFileSync } from \"node:fs\"; try { writeFileSync(\"/work/child\", \"blocked\"); process.exit(1); } catch (e) { if (![\"EROFS\", \"EACCES\"].includes(e.code)) throw e; }']);",
  "});",
].join('\n');

function checkout(t) {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, 'tern-t4-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), temp);
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync('git', ['-C', root, 'init', '--quiet', '--template='], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  writeFileSync(join(root, testName), fixture);
  writeFileSync(join(root, 'private.txt'), 'private local fixture');
  return root;
}

function fakeDocker(overrides = {}) {
  const calls = [];
  return {
    calls,
    async run(args, options) {
      calls.push(args);
      assert.deepEqual(readdirSync(options.config), []);
      const action = args[0] + ' ' + args[1];
      if (overrides[action]) return overrides[action](args, options);
      switch (action) {
        case 'image inspect':
          return { code: 0, stdout: id + ' linux 0' };
        case 'container create':
        case 'container rm':
          return { code: 0 };
        case 'container start':
          return { code: 0, stdout: tap, stderr: '' };
        case 'container inspect':
          return { code: 0, stdout: JSON.stringify({ Status: 'exited', ExitCode: 0 }) };
        default:
          assert.fail('Unexpected Docker command ' + action);
      }
    },
  };
}

async function run(root, lines, docker, options = {}) {
  const output = [];
  await runTerminal({ location: root, input: Readable.from([lines.join('\n') + '\n']),
    write: line => output.push(line), checkOptions: { image, docker }, ...options });
  return output.join('\n');
}

test('the terminal stages only the agreed check, limits Docker and retains available evidence', async t => {
  const root = checkout(t);
  let staging;
  const docker = fakeDocker({
    'container create'(args) {
      const mount = args[args.indexOf('--mount') + 1];
      assert.match(mount, /,target=\/work,readonly$/);
      staging = mount.split(',')[1].slice('source='.length);
      assert.notEqual(staging, root);
      assert.deepEqual(readdirSync(staging), [testName]);
      assert.equal(readFileSync(join(staging, testName), 'utf8'), fixture);
      for (const flag of ['--network=none', '--read-only', '--pull=never', '--cap-drop=ALL',
        '--user=65534:65534', '--security-opt=no-new-privileges', '--log-driver=none']) {
        assert.ok(args.includes(flag), flag);
      }
      assert.deepEqual(args.slice(-4), [id, '--test', '--test-reporter=tap', './' + testName]);
      return { code: 0 };
    },
    'container start'() {
      return { code: 1,
        stdout: ('dummy-value-in-stdout\n' + tap.replace('# pass 1', '# pass 0').replace('# fail 0', '# fail 1'))
          .replaceAll('\n', '\r\n'),
        stderr: 'dummy-value-in-stderr\u001b[31m' };
    },
    'container inspect'() {
      return { code: 0, stdout: '{"Status":"exited","ExitCode":1}' };
    },
  });
  const output = await run(root, [...begin, 'run-check', 'quit'], docker.run);
  assert.match(output, /Preparing an isolated local check/);
  assert.match(output, /Running node --test --test-reporter=tap/);
  assert.match(output, /Exit status: 1/);
  assert.match(output, /0 passed, 1 failed, 0 skipped/);
  assert.match(output, /Standard output captured.*withheld/);
  assert.match(output, /Standard error captured.*withheld/);
  assert.doesNotMatch(output, /dummy-value-in-stdout|dummy-value-in-stderr|\u001b|private local fixture/);
  assert.deepEqual(docker.calls.at(-1).slice(0, 4), ['container', 'rm', '--force', '--volumes']);
  assert.equal(existsSync(staging), false);
  assert.equal(readFileSync(join(root, testName), 'utf8'), fixture);
});

test('agreement and direct task input are required before any Docker dispatch', async t => {
  const root = checkout(t);
  const docker = fakeDocker();
  assert.match(await run(root, ['run-check', 'quit'], docker.run), /Check unrun.*Agree/i);
  assert.match(await run(root, [...begin, 'run-check unrelated.test.mjs', 'quit'], docker.run), /takes no arguments/);
  const agreed = begin.slice(0, -2);
  for (const name of ['../example.test.mjs', '.git/config.js', 'C:\\example.test.mjs', 'unavailable.test.mjs']) {
    assert.match(await run(root, [...agreed, 'answer node --test ' + name, 'answer yes',
      'run-check', 'quit'], docker.run), /Check unrun/);
  }
  assert.match(await run(root, [...begin, 'effect live-database', 'run-check', 'quit'], docker.run),
    /database owner[\s\S]*Check unrun/i);
  assert.equal(docker.calls.length, 0);
});

test('nested Git repositories are refused before Docker can open project data', async t => {
  const root = checkout(t);
  for (const marker of ['directory', 'file']) {
    const nested = join(root, marker);
    const tests = join(nested, 'tests');
    mkdirSync(tests, { recursive: true });
    writeFileSync(join(tests, testName), fixture);
    if (marker === 'directory') mkdirSync(join(nested, '.git'));
    else writeFileSync(join(nested, '.git'), 'gitdir: outside-metadata\n');

    const docker = fakeDocker();
    const output = await run(root, [...begin.slice(0, -2),
      'answer node --test ' + marker + '/tests/' + testName, 'answer yes', 'run-check', 'quit'], docker.run);
    assert.equal(docker.calls.length, 0, marker);
    assert.match(output, /Check unrun.*open the nested Git repository separately/);
  }
});

test('hard-linked inputs are refused before Docker can open project data', async t => {
  const root = checkout(t);
  try {
    linkSync(join(root, testName), join(root, 'linked.test.mjs'));
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.skip('The execution environment denies test link creation.');
    return;
  }
  const docker = fakeDocker();
  const output = await run(root, [...begin.slice(0, -2), 'answer node --test linked.test.mjs',
    'answer yes', 'run-check', 'quit'], docker.run);
  assert.match(output, /Check unrun.*direct, accessible test file/);
  assert.equal(docker.calls.length, 0);
});

test('an unavailable Docker prerequisite leaves the check unrun', async t => {
  const root = checkout(t);
  for (const inspected of [{ code: 1, stderr: 'private endpoint' },
    { code: 0, stdout: id + ' linux 1' }]) {
    const docker = fakeDocker({ 'image inspect': () => inspected });
    const output = await run(root, [...begin, 'run-check', 'quit'], docker.run);
    assert.match(output, /Check unrun.*developer.*cached Node image/);
    assert.doesNotMatch(output, /private endpoint/);
    assert.equal(docker.calls.length, 1);
  }
});

for (const cause of ['Task cancelled.', 'Command time limit reached.', 'Task time limit reached.']) {
  test('stopping preserves partial results and removes the container: ' + cause, { timeout: 4000 }, async t => {
    const root = checkout(t);
    const input = new PassThrough();
    const output = [];
    const docker = fakeDocker({
      ...(cause === 'Task cancelled.' ? { 'container rm': () => ({ code: 1 }) } : {}),
      'container start'(_args, { signal }) {
        return new Promise(resolve => {
          function partial() { resolve({ code: 'ABORT_ERR', stdout: 'started test', stderr: 'partial error' }); }
          if (signal.aborted) partial();
          else signal.addEventListener('abort', partial, { once: true });
          if (cause === 'Task cancelled.') input.end('cancel\nrun-check\nquit\n');
        });
      },
    });
    const done = runTerminal({ input, location: root, write: line => output.push(line),
      limits: { timeoutMs: cause === 'Task time limit reached.' ? 500 : 2000 },
      checkOptions: { image, docker: docker.run, timeoutMs: cause === 'Command time limit reached.' ? 100 : 2000 },
    });
    if (cause === 'Task cancelled.') input.write([...begin, 'run-check'].join('\n') + '\n');
    else input.end([...begin, 'run-check', 'run-check', 'quit'].join('\n') + '\n');
    await done;
    const report = output.join('\n');
    assert.ok(report.includes(cause), report);
    if (cause === 'Task cancelled.') assert.match(report, /Container cleanup could not be confirmed/);
    assert.match(report, /Exit status unavailable[\s\S]*Standard output captured[\s\S]*Standard error captured/);
    assert.doesNotMatch(report, /started test|partial error|Tests:/);
    assert.match(report, /Check unrun/);
    assert.equal(docker.calls.filter(args => args[1] === 'start').length, 1);
    assert.equal(docker.calls.at(-1)[1], 'rm');
  });
}

test('a hosted-use or retry stop blocks local execution for the request', async t => {
  const root = checkout(t);
  const docker = fakeDocker();
  const provider = () => ({ provider: 'fixture', model: 'fixture', allow: ['intent'],
    send: async () => { throw new Error('unavailable'); } });
  for (const [maxCalls, expected] of [[0, /Hosted-use limit reached.*Check unrun/],
    [2, /Retry limit reached.*Check unrun/]]) {
    const output = await run(root, ['share', 'share yes', ...begin, 'reason intent', 'run-check', 'quit'],
      docker.run, { getProvider: provider, limits: { maxCalls, maxRetries: 0 } });
    assert.match(output, expected);
  }
  assert.equal(docker.calls.length, 0);
});

test('an unconfirmed cleanup is named and blocks a later check', async t => {
  const root = checkout(t);
  const docker = fakeDocker({ 'container rm': () => ({ code: 1 }) });
  const output = await run(root, [...begin, 'run-check', ...begin, 'run-check', 'quit'], docker.run);
  assert.match(output, /Container cleanup could not be confirmed.*tern-check-/);
  assert.match(output, /Check unrun.*confirm cleanup/);
  assert.equal(docker.calls.filter(args => args[1] === 'start').length, 1);
});

test('live Docker confines a disposable Git test and its child', {
  skip: !process.env.TERN_T4_LIVE && 'Requires regular PowerShell and a cached Node image in TERN_CHECK_IMAGE.',
  timeout: 45000,
}, async t => {
  const root = checkout(t);
  const output = await run(root, [...begin, 'run-check', 'quit'], undefined, { checkOptions: undefined });
  assert.match(output, /Exit status: 0/, output);
  assert.match(output, /1 passed, 0 failed, 0 skipped/, output);
  assert.doesNotMatch(output, /dummy-live-output|dummy-live-error/);
  assert.deepEqual(readdirSync(root).sort(), ['.git', testName, 'private.txt'].sort());
});


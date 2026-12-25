import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createRecovery } from '../src/edit-recovery.mjs';
import { runTerminal } from '../src/tern.mjs';

const check = 'tests/check.test.mjs';
const expectation = 'assert.strictEqual(actual(), 1);\n';
const packageBefore = '{"name":"fixture","dependencies":{"example":"1.0.0"}}\n';
const approval = /\bapprove-edit (\d+)\b/;

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '--no-optional-locks', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
}

function checkout(t, files) {
  const parent = realpathSync.native(tmpdir());
  const fixture = mkdtempSync(join(parent, 'tern-t6-'));
  t.after(() => {
    assert.equal(dirname(realpathSync.native(fixture)), parent);
    rmSync(fixture, { recursive: true, force: true });
  });
  const root = join(fixture, 'project');
  mkdirSync(root);
  git(root, 'init', '--quiet', '--template=');
  git(root, 'config', 'core.autocrlf', 'false');
  for (const [path, contents] of Object.entries({ [check]: 'import assert from "node:assert/strict";\n' +
    'const actual = () => 2;\n' + expectation, ...files })) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  git(root, 'add', '--all');
  git(root, '-c', 'user.name=TERN Test', '-c', 'user.email=tern@example.invalid',
    'commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture baseline');
  return root;
}

const read = (root, path) => readFileSync(join(root, path), 'utf8');
const save = (root, path, content) => writeFileSync(join(root, path), content);
const indexBytes = root => readFileSync(join(root, '.git', 'index'));
const recoveryFor = root => join(dirname(root), 'recovery');
const begin = (area, outcome = 'Use the requested project behavior', type = 'change', checkPath = check) => [
  'request ' + (type === 'review' ? 'review the local behavior' : 'change the local behavior'),
  'answer ' + type, 'answer ' + area, 'answer ' + outcome, 'answer none', 'answer node --test ' + checkPath, 'answer yes',
];
const proposal = (path, before, after, details) =>
  'propose-edit ' + JSON.stringify({ path, before, after, routine: true, ...details });
const protectedDetails = (reason, impact = 'Only this file changes.', alternative = 'Keep the current content.') =>
  ({ reason, impact, alternative });

function approvalId(output) {
  const match = output.match(approval);
  assert.ok(match, output);
  return match[1];
}

async function exercise(root, run) {
  const input = new PassThrough();
  const output = [];
  let onStatus;
  const terminal = runTerminal({ location: root, input, editRecoveryDirectory: recoveryFor(root), write(text) {
    output.push(text);
    if (text.startsWith('Existing work: ')) onStatus?.();
  } });
  terminal.catch(() => {});
  try {
    await run(async (...commands) => {
      const start = output.length;
      let timer;
      const processed = new Promise((resolve, reject) => {
        onStatus = resolve;
        timer = setTimeout(() => reject(new Error('Terminal did not finish the command batch:\n' +
          output.slice(start).join('\n'))), 10_000);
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

test('routine edit and undo preserve disjoint staged, unstaged, untracked, and later developer edits', async t => {
  const path = 'src/app.mjs';
  const before = 'export const value = 1;\n';
  const after = 'export const value = 2;\n';
  const initial = 'export const staged = 1;\n\n\n\n\n' + before + '\n\n\n\n' +
    'export const unstaged = 1;\n\nexport const later = 1;\n';
  const root = checkout(t, { [path]: initial });
  const staged = initial.replace('staged = 1;', 'staged = 2;');
  const unstaged = staged.replace('unstaged = 1;', 'unstaged = 2;');
  save(root, path, staged);
  git(root, 'add', '--', path);
  save(root, path, unstaged);
  save(root, 'untracked.txt', 'Developer notes\n');
  const originalIndex = indexBytes(root);
  const edit = proposal(path, before, after);

  await exercise(root, async step => {
    const output = await step(...begin(path), edit);
    assert.doesNotMatch(output, approval);
    assert.equal(read(root, path), unstaged.replace(before, after));
    assert.deepEqual(indexBytes(root), originalIndex);

    const withLaterWork = unstaged.replace('later = 1;', 'later = 2;');
    save(root, path, withLaterWork.replace(before, after));
    await step('undo-edit');
    assert.equal(read(root, path), withLaterWork);
    assert.deepEqual(indexBytes(root), originalIndex);
    assert.equal(read(root, 'untracked.txt'), 'Developer notes\n');

    await step(edit);
    assert.equal(read(root, path), withLaterWork.replace(before, after));
    const overlap = withLaterWork.replace(before, 'export const value = 3;\n');
    save(root, path, overlap);
    await step('undo-edit');
    assert.equal(read(root, path), overlap);
    assert.deepEqual(indexBytes(root), originalIndex);
  });
});

test('dependency and out-of-scope changes wait for explicit approval of the latest proposal', async t => {
  const root = checkout(t, { 'package.json': packageBefore, 'src/app.mjs': 'export const app = 1;\n',
    'src/other.mjs': 'export const other = 1;\n' });
  const first = packageBefore.replace('1.0.0', '2.0.0');
  const revised = packageBefore.replace('1.0.0', '1.1.0');
  const originalIndex = indexBytes(root);

  await exercise(root, async step => {
    const firstId = approvalId(await step(...begin('package.json'), proposal('package.json', packageBefore, first,
      protectedDetails('The dependency declaration needs a newer version.'))));
    assert.equal(read(root, 'package.json'), packageBefore);

    const laterId = approvalId(await step(proposal('package.json', packageBefore, revised,
      protectedDetails('The minor update meets the revised compatibility requirement.'))));
    assert.notEqual(laterId, firstId);
    await step('approve-edit ' + firstId);
    assert.equal(read(root, 'package.json'), packageBefore);
    await step('approve-edit ' + laterId);
    assert.equal(read(root, 'package.json'), revised);
    assert.equal(existsSync(join(root, 'node_modules')), false);

    const outOfScope = approvalId(await step(...begin('src/app.mjs'),
      proposal('src/other.mjs', 'export const other = 1;\n', 'export const other = 2;\n',
        protectedDetails('The same behavior is implemented in the related module.'))));
    assert.equal(read(root, 'src/other.mjs'), 'export const other = 1;\n');
    await step('approve-edit ' + outOfScope);
    assert.equal(read(root, 'src/other.mjs'), 'export const other = 2;\n');
    assert.equal(read(root, 'src/app.mjs'), 'export const app = 1;\n');
    assert.deepEqual(indexBytes(root), originalIndex);
  });
});

test('a changed test expectation requires confirmation and weakening the assertion is refused', async t => {
  const root = checkout(t);
  const original = read(root, check);
  const expected = 'assert.strictEqual(actual(), 2);\n';
  const originalIndex = indexBytes(root);
  await exercise(root, async step => {
    const invalid = await step(...begin(check, '2'), proposal(check, expectation, 'assert.ok(actual());\n',
      protectedDetails('The current expectation fails for the agreed result.')));
    const invalidId = invalid.match(approval)?.[1];
    if (invalidId) await step('approve-edit ' + invalidId);
    assert.equal(read(root, check), original);

    const id = approvalId(await step(proposal(check, expectation, expected,
      protectedDetails('The current expectation is 1 but the agreed outcome is 2.'))));
    assert.equal(read(root, check), original);
    await step('approve-edit ' + id);
    assert.equal(read(root, check), original.replace(expectation, expected));
    assert.deepEqual(indexBytes(root), originalIndex);
  });
});

test('a destructive action needs specific consent and pauses if the target changes before approval', async t => {
  const path = 'src/obsolete.mjs';
  const secondPath = 'src/removable.mjs';
  const content = 'export const obsolete = true;\n';
  const root = checkout(t, { [path]: content, [secondPath]: content });
  const originalIndex = indexBytes(root);
  const details = { kind: 'delete', ...protectedDetails('The obsolete module is no longer used.',
    'Removes the unused local module.', 'Keep the unused module in place.') };

  await exercise(root, async step => {
    const id = approvalId(await step(...begin(path), proposal(path, content, undefined, details)));
    const concurrent = content + '// Developer edit\n';
    save(root, path, concurrent);
    await step('approve-edit ' + id);
    assert.equal(read(root, path), concurrent);

    const currentId = approvalId(await step(...begin(secondPath), proposal(secondPath, content, undefined, details)));
    assert.equal(read(root, secondPath), content);
    await step('approve-edit ' + currentId);
    assert.equal(existsSync(join(root, secondPath)), false);
    const copies = readdirSync(recoveryFor(root));
    assert.equal(copies.length, 1);
    assert.equal(read(recoveryFor(root), copies[0]), content);
    await step('undo-edit');
    assert.equal(existsSync(join(root, secondPath)), false);
    await step('undo-edit ' + secondPath);
    assert.equal(read(root, secondPath), content);
    assert.equal(read(root, path), concurrent);
    assert.deepEqual(indexBytes(root), originalIndex);
  });
});

test('private recovery retains exact bytes until expiry and leaves unrelated files alone', async t => {
  const root = checkout(t);
  const directory = recoveryFor(root);
  const store = createRecovery(directory);
  const contents = 'First line\r\nSecond line\n';
  const copy = store.keep(contents);
  const expires = Number(readdirSync(directory)[0].split('-', 1)[0]);
  assert.ok(expires - Date.now() > 29 * 24 * 60 * 60 * 1000);
  store.expire(expires - 1);
  assert.equal(readFileSync(copy.file, 'utf8'), contents);
  save(directory, 'unrelated.bak', 'keep');
  save(directory, '1000000000000-6323febc-e5c5-472a-8130-8176283df364.bak', 'expired');
  await exercise(root, step => step());
  assert.deepEqual(readdirSync(directory).sort(), [basename(copy.file), 'unrelated.bak'].sort());
  store.expire(expires);
  assert.deepEqual(readdirSync(directory), ['unrelated.bak']);
});

test('create and overwrite enforce the agreed file state and can be undone', async t => {
  const path = 'src/value.mjs';
  const added = 'src/helper.mjs';
  const before = 'export const value = 1;\n';
  const after = 'export function value() { return 2; }\n';
  const root = checkout(t, { [path]: before });
  const originalIndex = indexBytes(root);
  await exercise(root, async step => {
    await step(...begin('src'), proposal(added, undefined, after, { kind: 'create' }));
    assert.equal(read(root, added), after);
    await step('undo-edit');
    assert.equal(existsSync(join(root, added)), false);
    await step(proposal(added, undefined, after, { kind: 'create' }));
    save(root, 'src/developer.mjs', after);
    renameSync(join(root, 'src/developer.mjs'), join(root, added));
    await step('undo-edit');
    assert.equal(read(root, added), after);
    const id = approvalId(await step(proposal(path, before, after,
      { kind: 'overwrite', ...protectedDetails('The existing module needs a clean replacement.') })));
    assert.equal(read(root, path), before);
    await step('approve-edit ' + id);
    assert.equal(read(root, path), after);
    await step('undo-edit ' + path);
    assert.equal(read(root, path), before);
    assert.deepEqual(indexBytes(root), originalIndex);
  });
});

test('review and escaped paths cannot write even with an agreed check', async t => {
  const path = 'src/app.mjs';
  const original = 'export const value = 1;\n';
  const multi = original + 'export const other = 1;\n';
  const blocked = ['Jenkinsfile', 'credentials.json'];
  const root = checkout(t, { [path]: multi, ...Object.fromEntries(blocked.map(file => [file, original])) });
  const outside = join(root, '..', 'outside.mjs');
  writeFileSync(outside, original);
  const originalIndex = indexBytes(root);

  await exercise(root, async step => {
    const inReview = await step(...begin(path, 'Investigate this value', 'review'),
      proposal(path, original, 'export const value = 2;\n'));
    assert.doesNotMatch(inReview, approval);
    const escaped = await step(...begin(path), proposal('../outside.mjs', original, 'export const value = 2;\n',
      protectedDetails('The developer asked to work outside the selected directory.')));
    assert.doesNotMatch(escaped, approval);
    await step(proposal(path, multi, original));
    assert.equal(read(root, path), multi);
    for (const file of blocked) {
      const rejected = await step(...begin(file), proposal(file, original, 'export const value = 2;\n',
        protectedDetails('The local contents need to change.')));
      assert.doesNotMatch(rejected, approval);
      assert.equal(read(root, file), original);
    }
    assert.equal(readFileSync(outside, 'utf8'), original);
    assert.deepEqual(indexBytes(root), originalIndex);
  });
});

test('undo pauses if the developer rewrites the edited line and repeats TERN’s text elsewhere', async t => {
  const path = 'src/app.mjs';
  const before = 'export const value = 1;\n';
  const after = 'export const value = 2;\n';
  const stable = '// Section two\nconst another = 1;\nconst trailing = 1;\n';
  const root = checkout(t, { [path]: before + stable });
  await exercise(root, async step => {
    await step(...begin(path), proposal(path, before, after));
    assert.equal(read(root, path), after + stable);
    const developer = '// Developer replacement\n' + stable + after;
    save(root, path, developer);
    await step('undo-edit');
    assert.equal(read(root, path), developer);
  });
});

test('reopening the project cannot reuse a previously displayed approval ID', async t => {
  const root = checkout(t, { 'package.json': packageBefore });
  const after = packageBefore.replace('1.0.0', '1.1.0');
  const edit = proposal('package.json', packageBefore, after, protectedDetails('The version needs to change.'));
  await exercise(root, async step => {
    const previous = approvalId(await step(...begin('package.json'), edit));
    const current = approvalId(await step('close', 'open ' + root, ...begin('package.json'), edit));
    assert.notEqual(previous, current);
    await step('approve-edit ' + previous);
    assert.equal(read(root, 'package.json'), packageBefore);
    await step('approve-edit ' + current);
    assert.equal(read(root, 'package.json'), after);
  });
});

test('the agreed check stays protected even under a nonstandard filename', async t => {
  const file = 'verification.mjs';
  const original = 'const actual = () => 2;\n' + expectation;
  const expected = 'assert.strictEqual(actual(), 2);\n';
  const root = checkout(t, { [file]: original });
  const details = protectedDetails('The current expectation is 1 but the agreed outcome is 2.');
  await exercise(root, async step => {
    const rejected = await step(...begin(file, '2', 'change', file),
      proposal(file, expectation, 'checkResult(actual());\n', details));
    assert.match(rejected, /keep the existing strict assertion/i);
    assert.equal(read(root, file), original);
    const preview = await step(proposal(file, expectation, expected, details));
    assert.ok(preview.includes('Before\n- ' + expectation));
    assert.ok(preview.includes('After\n+ ' + expected));
    assert.equal(read(root, file), original);
    await step('approve-edit ' + approvalId(preview));
    assert.equal(read(root, file), original.replace(expectation, expected));
  });
});

test('unclassified edits wait for approval and routine declarations leave sensitive edits protected', async t => {
  const code = 'src/app.mjs';
  const schema = 'db/20261216.sql';
  const before = 'export const value = 1;\n';
  const after = 'export const value = 2;\n';
  const sqlBefore = 'ALTER TABLE records ADD COLUMN color text;\n';
  const sqlAfter = 'ALTER TABLE records ADD COLUMN label text;\n';
  const root = checkout(t, { [code]: before, [schema]: sqlBefore });
  const details = protectedDetails('The local definition needs a label field.');
  await exercise(root, async step => {
    const unclassified = await step(...begin(code), proposal(code, before, after,
      { ...details, routine: undefined }));
    assert.match(unclassified, /risk unclassified/);
    assert.equal(read(root, code), before);
    await step('approve-edit ' + approvalId(unclassified));
    assert.equal(read(root, code), after);
    const migration = await step(...begin(schema), proposal(schema, sqlBefore, sqlAfter, details));
    assert.match(migration, /migration or security-sensitive code/);
    assert.equal(read(root, schema), sqlBefore);
    await step('approve-edit ' + approvalId(migration));
    assert.equal(read(root, schema), sqlAfter);
  });
});

test('file creation checks ignore rules for absent and newly ignored paths', async t => {
  const ignored = 'src/generated.txt';
  const later = 'src/generated-later.txt';
  const root = checkout(t, { '.gitignore': ignored + '\n', 'src/app.mjs': 'export const value = 1;\n' });
  await exercise(root, async step => {
    const rejected = await step(...begin('src'), proposal(ignored, undefined, 'generated\n', { kind: 'create' }));
    assert.match(rejected, /path already has developer work or is ignored/);
    assert.equal(existsSync(join(root, ignored)), false);
    const pending = await step(proposal(later, undefined, 'generated later\n',
      { kind: 'create', routine: undefined, ...protectedDetails('Add the agreed local fixture.') }));
    save(root, '.gitignore', ignored + '\n' + later + '\n');
    const changed = await step('approve-edit ' + approvalId(pending));
    assert.match(changed, /path already has developer work or is ignored/);
    assert.equal(existsSync(join(root, later)), false);
  });
});

test('Windows replacement and undo preserve the target’s explicit ACL', { skip: process.platform !== 'win32' }, async t => {
  const file = 'src/value.mjs';
  const before = 'export const value = 1;\n';
  const after = 'export const value = 2;\n';
  const root = checkout(t, { [file]: before });
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const acl = command => execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; ' + command], {
    env: { SystemRoot: process.env.SystemRoot, TERN_TEST_FILE: join(root, file) },
    encoding: 'utf8', windowsHide: true, timeout: 8_000,
  }).trim();
  const readAcl = '$acl = [IO.File]::GetAccessControl($env:TERN_TEST_FILE); ';
  const sddl = '$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)';
  const inherited = acl(readAcl + sddl);
  const explicit = acl(readAcl +
    '$guests = [Security.Principal.SecurityIdentifier]::new("S-1-5-32-546"); ' +
    '$rule = [Security.AccessControl.FileSystemAccessRule]::new($guests, "WriteAttributes", "Deny"); ' +
    '$acl.AddAccessRule($rule); [IO.File]::SetAccessControl($env:TERN_TEST_FILE, $acl); ' + readAcl + sddl);
  if (explicit === inherited) {
    t.skip('The environment does not retain a test file’s explicit ACL.');
    return;
  }
  await exercise(root, async step => {
    const output = await step(...begin(file), proposal(file, before, after));
    assert.equal(read(root, file), after, output);
    assert.equal(acl(readAcl + sddl), explicit);
    await step('undo-edit');
    assert.equal(read(root, file), before);
    assert.equal(acl(readAcl + sddl), explicit);
  });
});

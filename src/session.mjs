import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const windows = process.platform === 'win32';
const nullDevice = windows ? 'NUL' : '/dev/null';
const gitEnvironment = {
  ...(windows && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: nullDevice,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
};

export class SessionError extends Error {}

export function findRoots(location) {
  const requested = resolve(location);
  const start = realpathSync.native(requested);
  if (relative(requested, start) !== '' || (windows && start.startsWith('\\\\'))) {
    throw new SessionError('Choose a direct local path to the project.');
  }
  if (!lstatSync(start).isDirectory()) {
    throw new SessionError('Choose a project directory.');
  }

  const roots = [];
  for (let directory = start; ; directory = dirname(directory)) {
    if (lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) {
      roots.push(directory);
    }
    if (directory === dirname(directory)) break;
  }
  if (roots.length === 0) throw new SessionError('No Git working tree was found.');
  return roots;
}

function inside(root, candidate) {
  const fromRoot = relative(root, candidate);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep);
}

function findGit(roots) {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(entry) || (windows && entry.startsWith('\\\\'))) continue;
    const candidate = join(entry, windows ? 'git.exe' : 'git');
    if (!lstatSync(candidate, { throwIfNoEntry: false })) continue;
    const executable = realpathSync.native(candidate);
    if (roots.some(root => inside(root, executable) || inside(root, candidate))) continue;
    if (lstatSync(executable).isFile()) return executable;
  }
  throw new SessionError('An installed Git executable is required on PATH.');
}

const execGit = promisify(execFile);
const optionsFor = executable => ({ cwd: dirname(executable), env: gitEnvironment, encoding: 'utf8',
  timeout: 10000, windowsHide: true });
const gitFailure = 'Git could not complete the read-only repository check.';

function git(executable, args, acceptsStatusOne = false) {
  try {
    return execFileSync(executable, args, {
      ...optionsFor(executable), stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (acceptsStatusOne && error.status === 1 && typeof error.stdout === 'string') return error.stdout;
    throw new SessionError(gitFailure);
  }
}

async function reviewGit(executable, args, signal) {
  try {
    const execution = execGit(executable, args, { ...optionsFor(executable), signal });
    execution.child.stdin?.end();
    return (await execution).stdout;
  } catch {
    throw new SessionError(signal.aborted ? signal.reason : gitFailure);
  }
}

function assertDirectTree(root, includeWorktree, remaining = Infinity) {
  const directories = [root];
  while (directories.length > 0) {
    const directory = directories.pop();
    for (const name of readdirSync(directory)) {
      if (--remaining < 0) throw new SessionError('Worktree evidence exceeds the review scan limit.');
      if (includeWorktree && name.toLowerCase() === '.git') {
        if (directory === root) continue;
        throw new SessionError('Status blocked by a nested repository. Open it separately to inspect it.');
      }
      const path = join(directory, name);
      const entry = lstatSync(path);
      if (entry.isDirectory()) {
        directories.push(path);
      } else if (!entry.isFile() || entry.nlink > 1) {
        throw new SessionError('Status blocked by a linked or special file in the selected repository.');
      }
    }
  }
}

function checkoutIdentity(root) {
  const metadata = join(root, '.git');
  const directory = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (!directory?.isDirectory() || relative(root, realpathSync.native(root)) !== '') {
    throw new SessionError('The selected working tree moved. Close the session and open it again.');
  }

  const gitDirectory = lstatSync(metadata, { bigint: true, throwIfNoEntry: false });
  if (!gitDirectory?.isDirectory()) {
    throw new SessionError('This working tree has missing or redirected Git metadata.');
  }
  return [directory.dev, directory.ino, gitDirectory.dev, gitDirectory.ino];
}

function metadataConfigArgs(root, limit) {
  const metadata = join(root, '.git');
  assertDirectTree(metadata, false, limit);
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (lstatSync(join(metadata, name), { throwIfNoEntry: false })) {
      throw new SessionError('This working tree has redirected Git metadata.');
    }
  }

  // Let Git parse its config syntax, with includes disabled and no working tree selected.
  return ['config', '--file', join(metadata, 'config'), '--no-includes', '--name-only', '--null', '--list'];
}

function checkMetadataConfig(output) {
  const keys = output.split('\0');
  const unsafe = /^(?:include(?:if)?\.|filter\.|core\.(?:worktree|attributesfile|excludesfile)$|extensions\.(?:worktreeconfig|partialclone)$)/i;
  if (keys.some(key => unsafe.test(key))) {
    throw new SessionError('Git configuration can redirect access or run a filter. Status is unavailable.');
  }
}

export function openSession(root, roots) {
  const identity = checkoutIdentity(root);
  const executable = findGit(roots);
  checkMetadataConfig(git(executable, metadataConfigArgs(root)));
  const actual = git(executable, [
    '-C', root, '--git-dir', join(root, '.git'), 'rev-parse', '--show-toplevel',
  ]).replace(/\r?\n$/, '');
  if (!isAbsolute(actual) || relative(root, actual) !== '') {
    throw new SessionError('Git reported a different working-tree root.');
  }

  return { root, identity, executable };
}

export function assertCurrentCheckout({ root, identity }) {
  const current = checkoutIdentity(root);
  if (!identity.every((value, index) => value === current[index])) {
    throw new SessionError('The selected working tree changed. Close the session and open it again.');
  }
}

function statusArgs(root) {
  return [
    '-C', root, '--git-dir', join(root, '.git'), '--no-optional-locks',
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', 'status.submoduleSummary=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=all',
    '--ignore-submodules=all', '--no-renames',
  ];
}

function countStatus(output) {
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 };
  for (const item of output.split('\0')) {
    if (!item) continue;
    const code = item.slice(0, 2);
    if (code === '??') {
      counts.untracked++;
    } else if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(code)) {
      counts.conflicts++;
    } else {
      if (code[0] !== ' ') counts.staged++;
      if (code[1] !== ' ') counts.unstaged++;
    }
  }
  return counts;
}

export function inspectStatus(session) {
  const { root, executable } = session;
  assertCurrentCheckout(session);
  checkMetadataConfig(git(executable, metadataConfigArgs(root)));
  assertDirectTree(root, true);
  return countStatus(git(executable, statusArgs(root)));
}

export async function inspectReviewStatus(session, signal) {
  const { root, executable } = session;
  assertCurrentCheckout(session);
  checkMetadataConfig(await reviewGit(executable, metadataConfigArgs(root, 10_000), signal));
  assertDirectTree(root, true, 10_000);
  const counts = countStatus(await reviewGit(executable, statusArgs(root), signal));
  const diff = ['-C', root, '--git-dir', join(root, '.git'), '--no-optional-locks',
    '-c', 'core.fsmonitor=false', 'diff', '--shortstat', '--no-ext-diff', '--no-textconv',
    '--no-renames', '--ignore-submodules=all', '-O/dev/null'];
  counts.stagedDiff = (await reviewGit(executable, [...diff, '--cached'], signal)).trim();
  counts.unstagedDiff = (await reviewGit(executable, diff, signal)).trim();
  return counts;
}

const editDiffFlags = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
  '--text', '--unified=0', '--inter-hunk-context=0', '--diff-algorithm=myers', '--no-indent-heuristic',
  '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= '];

function editHunks(output) {
  return Array.from(output.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), hunk =>
    [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3]), Number(hunk[4] ?? 1)]);
}

export function inspectEditState(session, file, { changes = false, readIndex = false, checkIgnored = false } = {}) {
  const { root, executable } = session;
  assertCurrentCheckout(session);
  checkMetadataConfig(git(executable, metadataConfigArgs(root, 10_000)));
  assertDirectTree(root, true, 10_000);

  const prefix = ['-C', root, '--git-dir', join(root, '.git'), '--no-optional-locks',
    '--no-replace-objects', '-c', 'core.fsmonitor=false'];
  const pathspec = ['--', ':(top,literal)' + file];
  const entries = output => output.split('\0').filter(Boolean);
  const statusRows = entries(git(executable, [...statusArgs(root), '--ignored=matching', ...pathspec]));
  const statusRow = statusRows[0];
  const status = statusRow?.slice(0, 2) ?? '';
  const conflicts = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'];
  if (statusRows.length > 1 || (statusRow && (statusRow.slice(2) !== ' ' + file ||
      !/^(?:[ AMDT]{2}|\?\?|!!)$/.test(status) || conflicts.includes(status)))) {
    throw new SessionError('The target has conflicting or ambiguous Git status.');
  }

  const indexRows = entries(git(executable, [...prefix, 'ls-files', '-v', '--stage', '-z', ...pathspec]));
  const index = indexRows[0] ?? '';
  const [stage, trackedPath] = index.split('\t');
  const oid = /^H 100(?:644|755) ((?:[a-f\d]{40}|[a-f\d]{64})) 0$/.exec(stage)?.[1];
  if (indexRows.length > 1 || (index && (!oid || trackedPath !== file || index !== stage + '\t' + file))) {
    throw new SessionError('The target has an unsupported, hidden or conflicting Git index entry.');
  }

  const ranges = [];
  if (changes && oid) {
    const diff = [...prefix, 'diff', ...editDiffFlags, '--no-relative', '--ignore-submodules=all', '-O/dev/null'];
    // Both comparisons point into the working file, including the anchors for deleted lines.
    for (const before of [['HEAD'], []]) {
      const output = git(executable, [...diff, ...before, ...pathspec]);
      for (const [, , start, count] of editHunks(output)) ranges.push([start, count]);
    }
  }

  const indexText = readIndex && oid ? git(executable, [...prefix, 'cat-file', 'blob', oid]) : undefined;
  if (indexText?.includes('\0') || indexText?.includes('\ufffd')) {
    throw new SessionError('The Git index version is not unambiguous UTF-8 text.');
  }
  // Porcelain status omits ignored paths that do not exist yet.
  const ignored = checkIgnored && !index && !!git(executable, [...prefix, 'check-ignore', '--', file], true);
  return { status, index, ranges, indexText, ignored };
}

export function compareEditSnapshots(session, before, after) {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'tern-edit-diff-'));
  const left = join(directory, 'before');
  const right = join(directory, 'after');
  try {
    writeFileSync(left, before, { flag: 'wx', mode: 0o600 });
    writeFileSync(right, after, { flag: 'wx', mode: 0o600 });
    const diff = git(session.executable, ['--no-optional-locks', 'diff', '--no-index',
      ...editDiffFlags, '--', left, right], true);
    const hunks = editHunks(diff);
    if (!hunks.length && before !== after) throw new SessionError('The modified lines could not be verified for undo.');
    return hunks;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

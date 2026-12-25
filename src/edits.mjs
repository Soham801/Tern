import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, fsyncSync, fchmodSync, fstatSync, lstatSync, openSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { checkFile, directPath, readDirectFile } from './checks.mjs';
import { classifyEffect, judgeEffect } from './intent-effects.mjs';
import { assertCurrentCheckout, compareEditSnapshots, inspectEditState, SessionError } from './session.mjs';

const maxBytes = 1024 * 1024;
const fields = new Set(['path', 'kind', 'before', 'after', 'reason', 'impact', 'alternative', 'important', 'routine']);
const kinds = new Set(['create', 'replace', 'overwrite', 'delete']);
const dependency = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(?:lock\.yaml|workspace\.yaml)|bun\.lockb?|deno\.jsonc?|deno\.lock|(?:pyproject|Cargo)\.toml|requirements[^/]*\.txt|go\.(?:mod|sum)|Gemfile(?:\.lock)?)$/i;
const protectedCode = /(?:^|[\/._-])(?:migrations?|schema|prisma|auth(?:entication|orization)?|login|oauth|acl|permissions?|security|crypt(?:ography|o)?|credentials?|secrets?|access[-_]control|passwords?)(?:[\/._-]|$)|\.sql$/i;
const protectedText = /\b(?:authenticate|authorize|accessToken|passwordHash|verifySignature|requireRole|(?:alter|create|drop)\s+(?:table|schema))\b/i;
const testPath = /(?:^|\/)(?:tests?|specs?)\/|(?:^|\/)(?:test|spec)[._-]|[._-](?:test|spec)\.[^/]+$/i;
const privatePath = /(?:^|\/)(?:id_(?:rsa|ed25519|ecdsa)|credentials?|secrets?)(?:\.(?:json|txt|ya?ml|ini|toml))?$|\.(?:key|pem|pfx|p12|tfstate)$/i;
const ciPath = /(?:^|\/)(?:Jenkinsfile|(?:azure-pipelines|bitbucket-pipelines|appveyor)\.ya?ml)$/i;
const scopeKey = file => process.platform === 'win32' ? file?.toLowerCase() : file;

function fail(reason) {
  throw new SessionError(reason);
}

function shortText(value) {
  return typeof value === 'string' && value.trim() && value.length <= 400 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function proposal(argument) {
  let edit;
  try { edit = JSON.parse(argument); } catch { /* Report the same format error. */ }
  if (!edit || typeof edit !== 'object' || !Object.keys(edit).every(key => fields.has(key)) ||
      typeof edit.path !== 'string' || !directPath(edit.path) ||
      (edit.important !== undefined && typeof edit.important !== 'boolean') ||
      (edit.routine !== undefined && typeof edit.routine !== 'boolean')) {
    fail('Use propose-edit with a JSON object and a direct project-relative path.');
  }
  const { kind = 'replace', before, after } = edit;
  const validText = text => typeof text === 'string' && text.length > 0 &&
    !text.includes('\0') && Buffer.byteLength(text) <= maxBytes && Buffer.from(text).toString() === text;
  if (!kinds.has(kind) || (kind === 'create' ? before !== undefined : !validText(before)) ||
      (kind === 'delete' ? after !== undefined : !validText(after)) || before === after) {
    fail('Provide the exact before and after text for one change. Use kind create, replace, overwrite, or delete.');
  }
  return { ...edit, kind, path: directPath(edit.path) };
}

function target(session, file) {
  assertCurrentCheckout(session);
  const destination = join(session.root, file);
  let path = session.root;
  const parents = [];
  for (const part of file.split('/')) {
    const parent = lstatSync(path, { bigint: true });
    parents.push(parent.dev, parent.ino);
    path = join(path, part);
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!entry && path === destination) return { path, parents };
    if (!entry || entry.isSymbolicLink() || relative(path, realpathSync.native(path)) ||
        (path !== destination && (!entry.isDirectory() ||
          lstatSync(join(path, '.git'), { throwIfNoEntry: false })))) {
      fail('Edit paused. Choose an existing direct parent in the selected repository.');
    }
  }
  const info = lstatSync(destination, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n)) {
    fail('Edit paused. The target is linked, special, or has special permissions.');
  }
  let bytes;
  try { bytes = readDirectFile(session, file); } catch { /* Fail closed on an unsafe read. */ }
  const finalInfo = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
  if (!bytes || ['dev', 'ino', 'mode', 'nlink', 'ctimeNs', 'mtimeNs'].some(key => info[key] !== finalInfo?.[key])) {
    fail('Edit paused. The target changed or could not be read safely.');
  }
  const text = bytes.toString('utf8');
  if (text.includes('\0') || !bytes.equals(Buffer.from(text))) fail('Only UTF-8 text files can be edited.');
  return { path: destination, parents, text, info };
}

function unchanged(a, b) {
  return a.text === b.text && a.parents.every((value, i) => value === b.parents[i]) &&
    ['dev', 'ino', 'mode', 'ctimeNs', 'mtimeNs'].every(key => a.info?.[key] === b.info?.[key]);
}

function span(text, needle) {
  const at = text?.indexOf(needle) ?? -1;
  if (at < 0 || text.indexOf(needle, at + 1) !== -1 || (at > 0 && text[at - 1] !== '\n') ||
      (!needle.endsWith('\n') && at + needle.length !== text.length)) {
    fail('Edit paused. The exact complete lines are missing, ambiguous, or changed.');
  }
  return at;
}

function replace(text, before, after, at) {
  const result = text.slice(0, at) + after + text.slice(at + before.length);
  if (Buffer.byteLength(result) > maxBytes) fail('The edited file would exceed the size limit.');
  span(result, after);
  return result;
}

function overlaps(text, before, at, ranges) {
  const line = text.slice(0, at).split('\n').length;
  const count = before.replace(/\n$/, '').split('\n').length;
  return ranges.some(([start, length]) => length === 0
    ? start >= line && start < line + count - 1
    : start < line + count && line < start + length);
}

function verifyUndoSpan(session, applied, current, lineText, at) {
  const before = span(applied, lineText);
  const hunks = compareEditSnapshots(session, applied, current);
  if (overlaps(applied, lineText, before, hunks.map(([start, count]) => [start, count]))) {
    fail('Undo paused. The developer changed the edited lines.');
  }
  const firstLine = applied.slice(0, before).split('\n').length;
  let expected = firstLine;
  for (const [start, count, , newCount] of hunks) {
    if (start < firstLine) expected += newCount - count;
  }
  if (current.slice(0, at).split('\n').length !== expected) fail('Undo paused. The edited lines moved.');
}

function checkExpectation(edit, outcome) {
  const assertion = /^(\s*assert\.strictEqual\([A-Za-z_$][\w$.]*(?:\(\))?,[ \t]*)("(?:[^"\\\r\n]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)(\);[ \t]*(?:\r?\n)?)$/;
  const before = assertion.exec(edit.before);
  const after = assertion.exec(edit.after);
  let approved;
  let proposed;
  try {
    approved = JSON.parse(outcome);
    proposed = JSON.parse(after?.[2]);
  } catch { /* Ask for a specific JSON literal outcome. */ }
  if (edit.kind !== 'replace' || !before || !after || before[1] !== after[1] || before[3] !== after[3] ||
      proposed === undefined || !Object.is(proposed, approved)) {
    fail('Test edit paused. Keep the existing strict assertion and agree on the exact new expected literal before proposing it.');
  }
}

function protection(edit, intake) {
  const flags = [];
  const focus = scopeKey(directPath(intake.area));
  const file = scopeKey(edit.path);
  if (privatePath.test(file)) fail(judgeEffect('private-access').message);
  if (ciPath.test(file)) fail(judgeEffect('ci-change').message);
  const effect = classifyEffect(edit.reason);
  if (effect) fail(judgeEffect(effect).message);
  if (!focus || (file !== focus && !file.startsWith(focus + '/'))) flags.push('revised scope');
  if (dependency.test(file)) flags.push('dependency declaration');
  if (protectedCode.test(file) || protectedText.test((edit.before ?? '') + '\n' + (edit.after ?? ''))) {
    flags.push('migration or security-sensitive code');
  }
  if (edit.important) flags.push('file marked important');
  if (edit.kind === 'delete' || edit.kind === 'overwrite') flags.push('destructive change');
  if (edit.kind !== 'create' && (file === scopeKey(checkFile(intake.check)) || testPath.test(file) ||
      /\b(?:assert\.|expect\()/.test(edit.before))) {
    checkExpectation(edit, intake.outcome);
    flags.push('test expectation');
  }
  if ((/\.(?:md|ya?ml|toml|ini|jsonc?)$/i.test(file) || /(?:^|\/)(?:docs?|config)(?:[./_-]|$)/i.test(file)) &&
      !shortText(edit.reason)) fail('Explain why the agreed task needs this documentation or configuration edit.');
  if (!flags.length && edit.routine !== true) flags.push('risk unclassified');
  if (flags.length && ![edit.reason, edit.impact, edit.alternative].every(shortText)) {
    fail('Protected or unclassified edit requires reason, impact, and alternative. For an in-scope routine edit, declare routine: true.');
  }
  return flags;
}

function draft(session, edit) {
  const current = target(session, edit.path);
  const git = inspectEditState(session, edit.path, { changes: edit.kind === 'replace', checkIgnored: edit.kind === 'create' });
  if (edit.kind === 'create') {
    if (current.info || git.index || git.status || git.ignored) fail('Edit paused. The path already has developer work or is ignored.');
    return { current, git, next: edit.after };
  }
  if (!git.index || !current.info) {
    fail('Edit paused. There is no tracked baseline for this file, or the developer removed it.');
  }
  if (edit.kind !== 'replace') {
    if (git.status || current.text !== edit.before) fail('Destructive edit paused. The exact tracked file must be clean.');
    return { current, git, next: edit.after };
  }
  if (current.text === edit.before && edit.before.replace(/\r?\n$/, '').includes('\n')) {
    fail('Use kind overwrite and request explicit approval to replace the entire file.');
  }
  const at = span(current.text, edit.before);
  if (overlaps(current.text, edit.before, at, git.ranges)) {
    fail('Edit paused. The proposed lines overlap staged or unstaged developer work.');
  }
  return { current, git, next: replace(current.text, edit.before, edit.after, at) };
}

function replaceExisting(session, source, destination) {
  if (process.platform !== 'win32') return renameSync(source, destination);
  const systemRoot = process.env.SystemRoot;
  try {
    if (!systemRoot || !isAbsolute(systemRoot) || systemRoot.startsWith('\\\\')) throw new Error();
    const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const actual = realpathSync.native(executable);
    const fromCheckout = relative(session.root, actual);
    if (relative(executable, actual) || (!isAbsolute(fromCheckout) &&
        fromCheckout !== '..' && !fromCheckout.startsWith('..' + sep))) throw new Error();
    // File.Replace merges the destination ACL and other metadata. Fail if Windows cannot preserve them.
    execFileSync(actual, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference = "Stop"; [IO.File]::Replace($env:TERN_EDIT_STAGE, $env:TERN_EDIT_TARGET, [NullString]::Value, $false)'], {
      cwd: dirname(actual), env: { SystemRoot: systemRoot, TERN_EDIT_STAGE: source, TERN_EDIT_TARGET: destination },
      timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    fail('Edit paused. Windows could not confirm replacement with the file’s access permissions preserved.');
  }
}

function writeChange(session, file, current, git, next, mode) {
  const check = () => {
    const latest = inspectEditState(session, file, { checkIgnored: next !== undefined && !current.info && !git.index });
    if (latest.index !== git.index || latest.status !== git.status || latest.ignored) {
      fail('Edit paused. The target’s Git state changed or the path is ignored.');
    }
    if (!unchanged(current, target(session, file))) fail('Edit paused. The file or its parent changed before writing.');
  };
  check();
  if (next === undefined) {
    unlinkSync(current.path);
    return { ...current, text: undefined, info: undefined };
  }
  // A final recheck detects ordinary concurrent saves. Node has no conditional rename for the final syscall.
  const parent = dirname(current.path);
  const temp = join(parent, 'tern-edit-' + randomUUID() + '.tmp');
  const fd = openSync(temp, 'wx', 0o600);
  let staged;
  let result;
  function ownTemp() {
    const directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    if (!directory?.isDirectory() || directory.dev !== current.parents.at(-2) ||
        directory.ino !== current.parents.at(-1) || relative(parent, realpathSync.native(parent))) return false;
    const file = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    return file?.isFile() && file.nlink === 1n && staged?.dev === file.dev && staged.ino === file.ino;
  }
  try {
    try {
      staged = fstatSync(fd, { bigint: true });
      if (process.platform !== 'win32') fchmodSync(fd, mode);
      writeFileSync(fd, next, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    check();
    if (!ownTemp()) fail('Edit paused. The staged edit changed before publication.');
    if (current.info) replaceExisting(session, temp, current.path);
    else copyFileSync(temp, current.path, constants.COPYFILE_EXCL);
    result = { ...current, text: next, info: lstatSync(current.path, { bigint: true, throwIfNoEntry: false }) };
  } finally {
    try {
      if (ownTemp()) unlinkSync(temp);
    } catch {
      if (result) result.leftover = temp;
    }
  }
  return result;
}

function active(intake) {
  if (!intake?.agreed || intake.held || !['change', 'fix'].includes(intake.type)) {
    fail('Start a scoped fix or change and agree on its local check before editing. Reviews are read-only.');
  }
}

function displayText(text) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
    char === '\t' ? '\\t' : '\\u{' + char.codePointAt(0).toString(16) + '}');
}

function preview(label, text) {
  if (text === undefined) return label + ' (file absent)';
  const marker = label === 'Before' ? '- ' : '+ ';
  const lines = text.replace(/\n$/, '').split('\n').map(line => marker + displayText(line));
  return label + '\n' + lines.join('\n') + (text.endsWith('\n') ? '' : '\n(no final newline)');
}

export function createEdits(session, recovery, nextProposalId, onChange) {
  let pending;
  const history = [];

  function apply(edit, state, intake) {
    const { current, next, git } = state;
    const { type, outcome } = intake;
    const backup = edit.flags.length && current.info ? recovery.keep(current.text) : undefined;
    const mode = current.info ? Number(current.info.mode & 0o777n) : 0o666 & ~process.umask();
    const applied = writeChange(session, edit.path, current, git, next, mode);
    history.push({ edit, git, mode, before: current, applied, intake, outcome });
    onChange?.('apply');
    const nextCheck = ' ' + (type === 'fix' ? 'Rerun' : 'Run') +
      ' the agreed check and full suite, then use record-' + type + '-check.';
    return 'Applied ' + edit.kind + ' to ' + edit.path + '.' + (backup
      ? ' Recovery copy through ' + backup.until + ' at ' + JSON.stringify(backup.file) + '.' : '') +
      nextCheck + (applied.leftover ? ' A staging file remains at ' +
        JSON.stringify(applied.leftover) + '.' : '');
  }

  return {
    clear() { pending = undefined; },
    describeChanges(intake) {
      const changes = history.filter(entry => entry.intake === intake);
      if (!changes.length) return { current: true, text: 'Local diff has no applied TERN edits for this request.' };
      const lines = ['Local diff from TERN’s edits at the time they were applied'];
      const latest = new Map();
      let current = true;
      for (const { edit, applied, outcome } of changes) {
        const reason = shortText(edit.reason) ? 'Reason — ' + displayText(edit.reason) :
          'Agreed outcome — ' + displayText(outcome ?? 'unavailable');
        lines.push(edit.path + ' (' + edit.kind + ')',
          reason, preview('Before', edit.before), preview('After', edit.after));
        latest.set(scopeKey(edit.path), { path: edit.path, applied });
      }
      for (const { path, applied } of latest.values()) {
        try {
          if (!unchanged(applied, target(session, path))) {
            current = false;
            lines.push('The current file state differs from the recorded edit for ' + path + '.');
          }
        } catch {
          current = false;
          lines.push('Could not verify the current file state for ' + path + '.');
        }
      }
      return { current, text: lines.join('\n') };
    },
    propose(intake, argument) {
      pending = undefined;
      active(intake);
      const edit = proposal(argument);
      edit.flags = protection(edit, intake);
      const state = draft(session, edit);
      if (!edit.flags.length) return apply(edit, state, intake);
      const id = nextProposalId();
      pending = { id, edit, state };
      const digest = createHash('sha256').update(JSON.stringify([edit.path, edit.kind, edit.before, edit.after])).digest('hex');
      return 'Proposal ' + id + ' for ' + edit.path + ' (' + edit.kind + ', ' + edit.flags.join(', ') + ').\n' +
        'Exact edit SHA-256 ' + digest + '\nAgreed outcome ' + JSON.stringify(intake.outcome) +
        '\nEvidence ' + edit.reason + '\nImpact ' + edit.impact +
        '\nAlternative ' + edit.alternative + '\n' + preview('Before', edit.before) + '\n' + preview('After', edit.after) +
        '\nUse approve-edit ' + id + ' to apply this exact proposal.';
    },
    approve(intake, argument) {
      active(intake);
      if (!pending || String(pending.id) !== argument) fail('Approve only the latest protected proposal ID.');
      const { edit, state } = pending;
      pending = undefined;
      const current = draft(session, edit);
      if (!unchanged(state.current, current.current) || state.git.index !== current.git.index ||
          state.git.status !== current.git.status) {
        fail('Edit paused. The file or Git state changed after the proposal. Review and propose it again.');
      }
      return apply(edit, current, intake);
    },
    undo(argument) {
      pending = undefined;
      const last = history.at(-1);
      if (!last) fail('There is no edit to undo in this session.');
      const { edit, git, before, applied, mode } = last;
      if ((edit.flags.length || argument) && argument !== edit.path) {
        return 'Confirm exactly what to restore. Use undo-edit ' + edit.path + ' to restore the prior ' +
          (edit.kind === 'replace' ? 'lines' : 'file state') + ' for that file.';
      }
      const current = target(session, edit.path);
      const state = inspectEditState(session, edit.path, { readIndex: edit.kind === 'replace' });
      let restored = before.text;
      if (edit.kind === 'replace') {
        if (!state.index) fail('Undo paused. The developer changed the tracked state of the file.');
        if (state.index !== git.index) {
          const indexed = state.indexText?.replaceAll('\r\n', '\n');
          const oldLines = edit.before.replaceAll('\r\n', '\n');
          const newLines = edit.after.replaceAll('\r\n', '\n');
          if (!indexed || indexed.includes(newLines)) fail('Undo paused. The index may contain TERN’s edit.');
          span(indexed, oldLines);
        }
        const at = span(current.text, edit.after);
        if (current.text !== applied.text) verifyUndoSpan(session, applied.text, current.text, edit.after, at);
        else if (!unchanged(applied, current)) fail('Undo paused. The developer replaced the edited file.');
        if (Number(current.info.mode & 0o777n) !== mode) fail('Undo paused. The file permissions changed.');
        restored = replace(current.text, edit.after, edit.before, at);
      } else if (state.index !== git.index || !unchanged(applied, current)) {
        fail('Undo paused. The file or its Git state changed after TERN edited it.');
      }
      const result = writeChange(session, edit.path, current, state, restored, mode);
      history.pop();
      onChange?.('undo', last.intake);
      const preceding = history.findLast(entry => scopeKey(entry.edit.path) === scopeKey(edit.path));
      if (preceding && unchanged(preceding.applied, before)) {
        preceding.applied = { ...result, text: preceding.applied.text };
      }
      return 'Undid TERN’s edit to ' + edit.path + '.' + (result.leftover ? ' A staging file remains at ' +
        JSON.stringify(result.leftover) + '.' : '');
    },
  };
}

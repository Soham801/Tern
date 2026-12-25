import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { classifyEffect, judgeEffect } from './intent-effects.mjs';

const dockerPath = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine';
const maxInputBytes = 1024 * 1024;
const maxOutputBytes = 64 * 1024;
const commandTimeout = 30_000;
const localPath = /^(?:[a-z\d][a-z\d_.-]*\/)*[a-z\d][a-z\d_.-]*$/i;
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function directPath(input) {
  const file = input?.replaceAll('\\', '/');
  return file && localPath.test(file) && file.split('/').every(part => !reserved.test(part) &&
    !part.endsWith('.')) ? file : undefined;
}

export function checkFile(command) {
  const file = directPath(/^node\s+--test\s+([^\s]+)$/.exec(command ?? '')?.[1]);
  return /\.(?:cjs|mjs|js)$/i.test(file) ? file : undefined;
}

export function readDirectFile({ root, identity }, file) {
  if (directPath(file) !== file) throw new Error('invalid input');
  const selected = lstatSync(root, { bigint: true });
  if (!selected.isDirectory() || selected.dev !== identity[0] || selected.ino !== identity[1] ||
      relative(root, realpathSync.native(root))) throw new Error('root changed');
  const sourceFile = join(root, file);
  let source = root;
  for (const part of file.split('/')) {
    source = join(source, part);
    const entry = lstatSync(source);
    if (entry.isSymbolicLink() || relative(source, realpathSync.native(source)) ||
        (source !== sourceFile && !entry.isDirectory())) throw new Error('indirect path');
    if (source !== sourceFile && lstatSync(join(source, '.git'), { throwIfNoEntry: false })) return false;
  }
  const before = lstatSync(source, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > maxInputBytes) throw new Error('unsafe input');
  const fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let contents;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1n ||
        opened.size > maxInputBytes || relative(source, realpathSync.native(source))) {
      throw new Error('input changed');
    }
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    contents = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
    const after = fstatSync(fd, { bigint: true });
    if (contents.length !== Number(opened.size) || after.mtimeNs !== opened.mtimeNs ||
        after.ctimeNs !== opened.ctimeNs) throw new Error('input changed');
  } finally {
    closeSync(fd);
  }
  return contents;
}

function copyCheck(session, file, destination) {
  const contents = readDirectFile(session, file);
  if (contents === false) return false;
  const target = join(destination, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, { flag: 'wx' });
  return true;
}

function executeDocker(args, { config, signal }) {
  return new Promise(resolve => {
    const options = { windowsHide: true, timeout: args[1] === 'start' ? 0 : 5000,
      maxBuffer: maxOutputBytes, signal,
      env: { SystemRoot: process.env.SystemRoot } };
    const child = execFile(dockerPath, ['--config', config, '--host', endpoint, ...args], options,
      (error, stdout, stderr) => resolve({
        code: error ? error.code : 0, stdout, stderr,
      }));
    child.stdin?.end();
  });
}

function inspectJson(result) {
  if (result.code !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

function report({ file, command, reason, state, attached }) {
  let output = command ? 'Command: ' + command + '\n' : '';
  if (reason) output += reason + '\n';
  if (!command) return { file, text: output.trimEnd() };
  output += state ? 'Exit status: ' + state.ExitCode + '.' : 'Exit status unavailable.';
  // Report stream presence and structured counts without displaying free-form text.
  const stdout = (attached?.stdout ?? '').replaceAll('\r\n', '\n').trimEnd();
  if (stdout) output += '\nStandard output captured. Free-form text withheld.';
  if (attached?.stderr?.trim()) output += '\nStandard error captured. Free-form text withheld.';
  const counts = /(?:^|\n)# pass (\d+)\n# fail (\d+)\n# cancelled \d+\n# skipped (\d+)\n# todo \d+\n# duration_ms [\d.]+$/.exec(stdout);
  if (state && counts) output += '\nTests: ' + counts[1] + ' passed, ' + counts[2] + ' failed, ' + counts[3] + ' skipped.';
  let dependencyError = /^# (?:Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package)\b|\s+code: '(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)')/m.test(stdout);
  let testFailure = false;
  for (const [, indent, detail] of stdout.matchAll(/^( *)not ok \d+[^\n]*\n\1  ---\n([\s\S]*?)^\1  \.\.\.$/gm)) {
    const prefix = indent + '  ';
    const fields = detail.split('\n').filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
    const processFailure = fields.some(line => /^exitCode: \d+$/.test(line)) &&
      fields.some(line => /^code: ['"]?ERR_TEST_FAILURE['"]?$/.test(line));
    if (fields.some(line => /^code: ['"]?(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)['"]?$/.test(line))) {
      dependencyError = true;
    } else if (fields.includes("failureType: 'testCodeFailure'") && !processFailure) {
      testFailure = true;
    }
  }
  return { file, command, text: output, exitStatus: state?.ExitCode,
    passed: state && counts ? Number(counts[1]) : undefined,
    failed: state && counts ? Number(counts[2]) : undefined,
    skipped: state && counts ? Number(counts[3]) : undefined,
    dependencyError, testFailure };
}

export function createCheckRunner({
  image = process.env.TERN_CHECK_IMAGE, docker = executeDocker, timeoutMs = commandTimeout,
} = {}) {
  let cleanupFailed = false;
  return async function runCheck(session, agreed, taskSignal, stop, progress) {
    const file = checkFile(agreed);
    const unrun = reason => report({ file, reason });
    const excluded = classifyEffect(agreed);
    if (excluded) return unrun(judgeEffect(excluded).message + ' Check unrun.');
    if (!file) return unrun('Check unrun. Agree on node --test followed by one project-relative JavaScript test file.');
    if (cleanupFailed) return unrun('Check unrun. The developer must confirm cleanup of the prior Docker container.');
    if (!image || !/^[a-z\d][a-z\d./:_-]{0,254}$/i.test(image)) {
      return unrun('Check unrun. The developer must configure an existing local Node image with TERN_CHECK_IMAGE.');
    }
    if (taskSignal.aborted) return unrun(taskSignal.reason + ' Check unrun.');

    const temp = realpathSync.native(tmpdir());
    if (/[\r\n,"]/.test(temp)) return unrun('Check unrun. The developer must provide a compatible task temporary directory.');
    const scratch = mkdtempSync(join(temp, 'tern-check-'));
    const config = join(scratch, 'docker');
    const input = join(scratch, 'input');
    const name = 'tern-check-' + randomUUID();
    const commandLimit = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([taskSignal, commandLimit]);
    const run = (args, activeSignal) => docker(args, { config, signal: activeSignal });
    const stopped = () => taskSignal.aborted ? taskSignal.reason :
      commandLimit.aborted ? stop('Command time limit reached.') : undefined;
    let created = false;
    let command;
    let reason;
    let attached;
    let state;
    try {
      // Only the named, nonsecret test input is staged, away from the worktree and Git metadata.
      mkdirSync(config);
      try {
        if (!copyCheck(session, file, input)) {
          return unrun('Check unrun. The developer must open the nested Git repository separately.');
        }
      } catch {
        return unrun('Check unrun. The developer must provide a direct, accessible test file in the selected repository.');
      }
      progress('Preparing an isolated local check.');
      const inspection = await run(['image', 'inspect', '--format',
        '{{.Id}} {{.Os}} {{with index .Config "Volumes"}}{{len .}}{{else}}0{{end}}', image], signal);
      if (stopped()) return unrun(stopped() + ' Check unrun.');
      const imageId = /^(sha256:[a-f\d]{64}) linux 0$/.exec(inspection.stdout?.trim())?.[1];
      if (inspection.code !== 0 || !imageId) {
        return unrun('Check unrun. The developer must provide a running local Docker Desktop Linux engine and a cached Node image without writable volumes.');
      }
      const argv = ['--test', '--test-reporter=tap', './' + file];
      const create = await run(['container', 'create', '--name', name, '--pull=never',
        '--network=none', '--read-only', '--ipc=none', '--user=65534:65534', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--no-healthcheck', '--pids-limit=64', '--log-driver=none',
        '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777',
        '--mount', 'type=bind,source=' + input + ',target=/work,readonly',
        '--workdir', '/work', '--env', 'HOME=/tmp', '--env', 'NODE_OPTIONS=',
        '--entrypoint', 'node', imageId, ...argv]);
      created = create.code === 0 || typeof create.code !== 'number';
      reason = stopped();
      if (!reason && create.code === 0) {
        command = 'node ' + argv.join(' ');
        progress('Running ' + command + ' in the isolated terminal.');
        if (!signal.aborted) {
          attached = await run(['container', 'start', '--attach', name], signal);
          reason = stopped();
          if (!reason && attached.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reason = stop('Check output limit reached.');
          }
          if (!reason) {
            const observed = inspectJson(await run(['container', 'inspect', '--format', '{{json .State}}', name]));
            if (observed?.Status === 'exited' && Number.isInteger(observed.ExitCode)) state = observed;
            else reason = 'Check status unavailable. The developer should check the local Docker engine.';
          }
        } else {
          command = undefined;
          reason = stopped();
        }
      } else if (!reason) {
        reason = 'The developer must check the local Docker runtime and mount access.';
      }
    } finally {
      if (created) {
        const removed = await run(['container', 'rm', '--force', '--volumes', name]);
        cleanupFailed = removed.code !== 0;
      }
      try {
        if (dirname(realpathSync.native(scratch)) !== temp) throw new Error('scratch moved');
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        progress('Temporary test input cleanup could not be confirmed.');
      }
    }
    reason ??= stopped();
    if (cleanupFailed) {
      reason = (reason ? reason + ' ' : '') +
        'Container cleanup could not be confirmed. The developer should check ' + name + '.';
      stop(reason);
    }
    if (!command) reason = (reason ? reason + ' ' : '') + 'Check unrun.';
    return report({ file, command, reason, state, attached });
  };
}


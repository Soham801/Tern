import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { checkFile, directPath, readDirectFile } from './checks.mjs';
import { assertCurrentCheckout, inspectReviewStatus, SessionError } from './session.mjs';

const ignored = new Set(['node_modules', 'build', 'dist', 'coverage', 'vendor']);
const testName = /^(?:test[-.])|[._-](?:test|spec)\.[^.]+$/i;
const testDeclaration = /^[ \t]*(?:import\s*(?:[\w$*{},\s]+?\bfrom\s+)?|(?:(?:const|let|var)[ \t]+[^=\r\n]+=[ \t]*)?require[ \t]*\(\s*)['"]node:test['"]/m;
const maxEntries = 10_000;
const maxChecks = 50;
const oneLine = value => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

export function discoverChecks(session) {
  assertCurrentCheckout(session);
  const { root } = session;
  const candidates = [];
  const directories = [''];
  let remaining = maxEntries;
  let sourceReads = 0;
  let sourceLimitReached = false;
  let skipped = 0;
  let limited = false;
  while (directories.length && !limited) {
    const directory = directories.pop();
    const absolute = join(root, directory);
    try {
      if (relative(absolute, realpathSync.native(absolute)) ||
          (directory && lstatSync(join(absolute, '.git'), { throwIfNoEntry: false }))) {
        skipped++;
        continue;
      }
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (--remaining < 0 || candidates.length === maxChecks) {
          limited = true;
          break;
        }
        if (entry.name.startsWith('.') || ignored.has(entry.name.toLowerCase())) continue;
        const path = directory ? directory + '/' + entry.name : entry.name;
        if (entry.isDirectory()) {
          directories.push(path);
        } else if (entry.isFile() && checkFile('node --test ' + path)) {
          const info = lstatSync(join(root, path), { throwIfNoEntry: false });
          if (!info?.isFile() || info.nlink !== 1) continue;
          if (testName.test(entry.name)) {
            candidates.push(path);
          } else if (sourceReads === maxChecks) {
            sourceLimitReached = true;
          } else {
            sourceReads++;
            try {
              const source = readDirectFile(session, path);
              if (source && testDeclaration.test(source.toString('utf8'))) candidates.push(path);
            } catch {
              skipped++;
            }
          }
        }
      }
    } catch {
      skipped++;
    }
  }
  return { candidates: candidates.sort(), limited: limited || sourceLimitReached, skipped };
}

export function reviewCandidate(session, discovery, file) {
  const candidates = discovery?.candidates;
  if (!candidates || !file) return undefined;
  if (candidates.includes(file)) return file;
  if (process.platform !== 'win32' ||
      !candidates.some(candidate => candidate.toLowerCase() === file.toLowerCase())) return undefined;
  try {
    const resolved = realpathSync.native(join(session.root, file));
    return candidates.find(candidate => join(session.root, candidate) === resolved);
  } catch {
    return undefined;
  }
}

export function describeDiscovery({ candidates, limited, skipped }) {
  return [
    candidates.length ? 'Candidate checks:' : 'No project-relative JavaScript test files matched discovery.',
    ...candidates.map((path, index) => (index + 1) + '. node --test ' + path),
    skipped ? 'Some inaccessible, indirect or nested directories were omitted.' : '',
    limited ? 'Discovery reached its entry, source inspection or candidate limit.' : '',
    'To run a candidate, enter its command with answer, then answer yes and run-check.',
  ].filter(Boolean).join('\n');
}

export function inspectReviewFile(session, argument) {
  const [, input, term] = /^(\S+)\s+(.{1,160})$/.exec(argument) ?? [];
  const file = directPath(input);
  if (!file || !/\.(?:cjs|mjs|js|cts|mts|ts|md)$|(?:^|\/)(?:package|tsconfig|jsconfig)\.json$/i.test(file)) {
    throw new SessionError('Use review-file <source, Markdown, or nonsecret project config path> <text to find>.');
  }
  assertCurrentCheckout(session);
  let contents;
  try { contents = readDirectFile(session, file); } catch { /* Use the same access limits as the check runner. */ }
  if (!contents) throw new SessionError('File evidence unavailable. Choose a direct file in this repository.');
  const lines = [];
  const search = term.toLowerCase();
  const text = contents.toString('utf8').split(/\r?\n/);
  for (let index = 0; index < text.length && lines.length < 10; index++) {
    if (text[index].toLowerCase().includes(search)) lines.push(index + 1);
  }
  return lines.length ? 'Local file evidence: ' + lines.map(line => file + ':' + line).join(', ') +
    '. Matching locations do not establish a defect.' : 'No matching lines in ' + file + '.';
}

export async function inspectReview(session, signal) {
  try {
    const status = await inspectReviewStatus(session, signal);
    return 'Local host Node: ' + process.version + '. Existing work: ' + status.staged + ' staged, ' +
      status.unstaged + ' unstaged, ' + status.untracked + ' untracked, ' + status.conflicts + ' conflicting.\n' +
      'Tracked diff: staged ' + (status.stagedDiff || 'none') + '; unstaged ' + (status.unstagedDiff || 'none') + '.';
  } catch (error) {
    if (!(error instanceof SessionError)) throw error;
    return 'Local host Node: ' + process.version + '. Worktree evidence unavailable. ' + error.message;
  }
}

function finding({ exitStatus, failed, dependencyError, testFailure, developerRun, reproduced }) {
  if (developerRun) return reproduced;
  return exitStatus > 0 && failed > 0 && (!dependencyError || testFailure);
}

export function developerReviewCheck(agreed, argument) {
  let result;
  try { result = JSON.parse(argument); } catch { /* Report the expected command format. */ }
  const file = checkFile(agreed);
  const counts = ['passed', 'failed', 'skipped'];
  const fields = ['command', 'exitStatus', 'reproduced', ...counts];
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!file || !result || result.command !== agreed || !count(result.exitStatus) ||
      typeof result.reproduced !== 'boolean' || Object.keys(result).some(key => !fields.includes(key)) ||
      counts.some(key => result[key] !== undefined && !count(result[key])) ||
      (result.exitStatus === 0 && result.failed > 0) ||
      (result.reproduced && (result.exitStatus === 0 || !(result.failed > 0)))) {
    throw new SessionError('Use record-review-check with JSON containing the agreed command, exitStatus, reproduced, ' +
      'and available passed, failed and skipped counts. A reported reproduction requires a failing exit and failed test count.');
  }
  const totals = counts.filter(key => result[key] !== undefined).map(key => result[key] + ' ' + key);
  const text = ['Developer-run check — ' + agreed, 'Exit status: ' + result.exitStatus + '.',
    ...(totals.length ? ['Tests: ' + totals.join(', ') + '.'] : [])].join('\n');
  return { ...result, file, text, developerRun: true };
}

const sourcePath = file => typeof file === 'string' && directPath(file) === file &&
  /\.(?:[cm]?js|[cm]?ts)$/i.test(file) &&
  !file.split('/').some(part => /^(?:credentials?|secrets?|tokens?)(?:[._-]|$)/i.test(part));
const sensitive = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:Bearer\s+\S+|(?:api[_ -]?key|password|secret|token)["']?\s*[:=]|(?:sk-|gh[pousr]_)[\w-]{12,})/i;
const absolutePath = /(?:^|[\s"'`(=,:])(?:[a-z]:[\\/]|\\\\|\/(?![/*\s])[^\s])/i;
const shareable = (text, limit) => typeof text === 'string' && text.length <= limit && Boolean(text.trim()) &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/u.test(text) &&
  !sensitive.test(text) && !absolutePath.test(text);

export function diagnosisContext(candidate) {
  const { summary, expected, check, excerpts } = candidate ?? {};
  if (!shareable(summary, 320) || !shareable(expected, 320) || !sourcePath(check?.file) ||
      !Number.isSafeInteger(check.exitStatus) || check.exitStatus < 1 ||
      !Number.isSafeInteger(check.failed) || check.failed < 1 ||
      !Array.isArray(excerpts) || excerpts.length !== 2) return undefined;
  const [source, test] = excerpts;
  if (source?.file === test?.file || test?.file !== check.file || excerpts.some(excerpt =>
    !sourcePath(excerpt?.file) || !Number.isSafeInteger(excerpt.start) || !Number.isSafeInteger(excerpt.end) ||
    excerpt.start < 1 || excerpt.end < excerpt.start || excerpt.end - excerpt.start >= 12 ||
    !shareable(excerpt.text, 1200))) return undefined;
  const { file, exitStatus, passed, failed, skipped, dependencyError } = check;
  return { summary, expected, check: { file, exitStatus, failed,
    ...(Number.isSafeInteger(passed) && passed >= 0 ? { passed } : {}),
    ...(Number.isSafeInteger(skipped) && skipped >= 0 ? { skipped } : {}),
    dependencyError: dependencyError === true,
  }, excerpts: excerpts.map(({ file, start, end, text }) => ({ file, start, end, text })) };
}

function selectedExcerpt(session, selection) {
  const [, path, first, last] = /^(\S+):([1-9]\d*)-([1-9]\d*)$/.exec(selection) ?? [];
  const file = directPath(path);
  const start = Number(first);
  const end = Number(last);
  if (!sourcePath(file) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      end < start || end - start >= 12) {
    throw new SessionError('Select a project-relative source or test file and a range of up to 12 lines.');
  }
  let contents;
  try { contents = readDirectFile(session, file); } catch { /* Report the unavailable selection. */ }
  const lines = contents && contents.toString('utf8').match(/[^\n]*\n|[^\n]+$/g);
  if (!lines || end > lines.length) throw new SessionError('The selected excerpt is unavailable.');
  return { file, start, end, text: lines.slice(start - 1, end).join('') };
}

export function prepareDiagnosis(session, intake, review, argument) {
  const [, index, sourceSelection, testSelection] = /^([1-9]\d*)\s+(\S+)\s+(\S+)$/.exec(argument) ?? [];
  const check = review.attempts[Number(index) - 1];
  if (!check || !finding(check)) {
    throw new SessionError('Use prepare-diagnosis <finding number> <source:start-end> <test:start-end> ' +
      'after a confirmed check failure or recorded developer-run reproduction.');
  }
  const source = selectedExcerpt(session, sourceSelection);
  const test = selectedExcerpt(session, testSelection);
  const area = directPath(intake.area);
  if (!area || (source.file !== area && !source.file.startsWith(area + '/')) ||
      reviewCandidate(session, { candidates: [test.file] }, check.file) !== test.file) {
    throw new SessionError('Select source inside the agreed area and the test from the selected finding.');
  }
  const evidence = diagnosisContext({ summary: intake.goal, expected: intake.outcome,
    check: { ...check, file: test.file }, excerpts: [source, test] });
  if (!evidence) throw new SessionError('Use short evidence without credentials, absolute paths or terminal control characters.');
  return evidence;
}

export function describeDiagnosisDraft(evidence, response) {
  const { diagnosis, citations, edit } = response ?? {};
  const source = evidence.excerpts[0];
  if (!shareable(diagnosis, 500) || /[\r\n\t]/.test(diagnosis) ||
      !Array.isArray(citations) || !citations.length || citations.length > 4 ||
      !citations.every(citation => {
        if (typeof citation !== 'string') return false;
        const [, file, line] = /^(.*):([1-9]\d*)$/.exec(citation) ?? [];
        return evidence.excerpts.some(excerpt => excerpt.file === file && Number(line) >= excerpt.start && Number(line) <= excerpt.end);
      }) || edit?.path !== source.file || !shareable(edit.before, 1200) || !shareable(edit.after, 1200) ||
      edit.before === edit.after || !source.text.includes(edit.before) ||
      ![edit.reason, edit.impact, edit.alternative].every(text => shareable(text, 320))) {
    return 'The model did not return a valid diagnosis and single-file draft grounded in the selected evidence.';
  }
  const { path, before, after, reason, impact, alternative } = edit;
  return 'Model diagnosis for review: ' + diagnosis + '\nEvidence: ' + citations.join(', ') +
    '\nDraft fix for review. To consider it, start a scoped fix request and use the normal proposal and approval flow.\n' +
    JSON.stringify({ path, before, after, reason, impact, alternative });
}

export function reviseReview(attempts, argument) {
  const [, index, feedback] = /^([1-9]\d*)\s+(.+)$/.exec(argument) ?? [];
  const result = attempts[Number(index) - 1];
  if (!result || !finding(result)) throw new SessionError('Use feedback <finding number> <revision> from the review report.');
  return { index, result, feedback: oneLine(feedback) };
}

export function describeRevision({ index, result, feedback }) {
  return 'Revised plan for finding ' + index + ' (' + result.file + ')\n' +
    'Developer feedback: ' + feedback + '\n' +
    'Use the selected check to confirm the cause and validate the revised fix. Waiting for implementation authorization.';
}

export function describeReview({ discovery, attempts, revision, ci, worktree, fileEvidence }, session) {
  const lines = ['Investigation report', worktree ?? ('Local host Node: ' + process.version +
    '. Worktree evidence unavailable. Use discover-checks to inspect the worktree.'), ...fileEvidence];
  if (!attempts.some(finding)) lines.push('No local defect confirmed by the checks run.');
  attempts.forEach((result, index) => {
    const { file, command, text, exitStatus, failed, skipped, dependencyError, developerRun } = result;
    lines.push('Check ' + (index + 1) + (file ? ' (' + file + ')' : ''), text);
    const confirmed = finding(result);
    if (confirmed) {
      const label = developerRun ? 'Developer-reported reproduction' : 'Confirmed local test failure';
      lines.push(label + ', finding ' + (index + 1) + '. The underlying cause is unverified.',
        'Proposed fix: inspect the reported failure in ' + file +
        ', trace the behavior it exercises, and correct the cause once reproduced.');
    }
    if (dependencyError) {
      lines.push('Possible environment issue: a module or package could not be resolved. ' +
        'Check the project dependencies or imports. The isolated runner stages one self-contained test file.');
    } else if (developerRun) {
      if (!confirmed) lines.push('The developer did not report reproducing the target failure.');
    } else if (command && exitStatus === undefined) {
      lines.push('Check incomplete. Its outcome is unavailable.');
    } else if (!confirmed && (exitStatus > 0 || (command && failed === undefined))) {
      lines.push('Check outcome is inconclusive without a complete test count.');
    }
    if (skipped > 0) lines.push('Skipped tests were unverified. Check their prerequisites or skip conditions.');
  });
  if (discovery) {
    const started = new Set(attempts.filter(result => result.command)
      .map(result => reviewCandidate(session, discovery, result.file)));
    const unrun = discovery.candidates.filter(path => !started.has(path));
    if (unrun.length) lines.push('Unrun candidate checks: ' + unrun.join(', ') + '.');
    if (discovery.limited || discovery.skipped) lines.push('Discovery covered only accessible paths within its scan limit.');
  } else {
    lines.push('Candidate discovery was not performed. Use discover-checks to look for other checks.');
  }
  if (!attempts.length) lines.push('No checks were run.');
  if (ci) lines.push('For the CI owner: compare the exact command, Node version, dependencies and skip conditions ' +
    'against the local results above, and provide the first failing check and its exit status.');
  if (revision) lines.push(describeRevision(revision));
  else if (attempts.some(finding)) lines.push('Use feedback <finding number> <revision> to select a fix for review.');
  return lines.join('\n');
}

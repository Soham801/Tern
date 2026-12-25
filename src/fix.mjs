import { SessionError } from './session.mjs';

const phases = ['baseline', 'baseline-suite', 'focused', 'suite'];
const counts = ['passed', 'failed', 'skipped'];
const lists = ['failures', 'expectedSkips'];
const notes = ['blocker', 'limitation', 'ci'];
const fields = new Set(['phase', 'command', 'exitStatus', 'reproduced', 'unrelated', 'unrun',
  'conditions', 'complete', 'noNewlyDisabled', 'unrelatedFailures', ...counts, ...lists, ...notes]);
const missing = 'No reported failure was reproduced. Provide the exact failing check and failure details ' +
  'before editing, then record the developer-run baseline.';
const stale = ' (before TERN’s latest edit)';
const fullSuite = phase => phase === 'baseline-suite' || phase === 'suite';
const beforeEdit = phase => phase === 'baseline' || phase === 'baseline-suite';

function shortLine(value) {
  return typeof value === 'string' && value.trim() && value.length <= 400 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function namedList(value) {
  return Array.isArray(value) && value.every(shortLine) && new Set(value).size === value.length;
}

function parse(argument, type) {
  let result;
  try { result = JSON.parse(argument); } catch { /* Show the command format below. */ }
  if (!result || !phases.includes(result.phase) || !shortLine(result.command) ||
      !Object.keys(result).every(key => fields.has(key)) ||
      (result.exitStatus !== null && !count(result.exitStatus)) ||
      counts.some(key => result[key] !== undefined && (!count(result[key]) || result.exitStatus === null)) ||
      (result.reproduced !== undefined &&
        (type !== 'fix' || result.phase !== 'baseline' || typeof result.reproduced !== 'boolean')) ||
      (result.reproduced && !(result.exitStatus > 0)) ||
      (result.unrelated !== undefined && !shortLine(result.unrelated)) ||
      (result.unrun !== undefined && (!Array.isArray(result.unrun) || !result.unrun.every(shortLine))) ||
      notes.some(key => result[key] !== undefined && !shortLine(result[key])) ||
      (result.conditions !== undefined && (!fullSuite(result.phase) || !shortLine(result.conditions))) ||
      (result.complete !== undefined && (!fullSuite(result.phase) || typeof result.complete !== 'boolean')) ||
      lists.some(key => result[key] !== undefined && (!fullSuite(result.phase) || !namedList(result[key]))) ||
      ['noNewlyDisabled', 'unrelatedFailures'].some(key => result[key] !== undefined &&
        (result.phase !== 'suite' || typeof result[key] !== 'boolean'))) {
    const reproduction = type === 'fix'
      ? ' For a baseline, set reproduced to true only when the reported failure occurred.' : '';
    throw new SessionError('Use record-' + type + '-check with JSON containing phase (baseline, baseline-suite, focused, or suite), command, ' +
      'and exitStatus (null if unrun). Include available passed, failed and skipped counts.' +
      reproduction + ' Optional fields include unrelated, unrun (check names), blocker, limitation, and ci. ' +
      'For suite evidence provide complete, conditions, failures and expectedSkips. ' +
      'For the post-edit suite also report noNewlyDisabled and whether remaining failures are unrelated.');
  }
  return result;
}

function failures(run) {
  if (run.exitStatus === 0 && !run.failed && !run.failures?.length) return [];
  if (run.exitStatus > 0 && run.failures?.length &&
      (run.failed === undefined || run.failed === run.failures.length)) return run.failures;
  return undefined;
}

function sameAttempt(a, b) {
  return a.command === b.command && a.conditions === b.conditions;
}

function inconsistent(a, b) {
  return ['exitStatus', ...counts].some(key => a[key] !== undefined && b[key] !== undefined && a[key] !== b[key]) ||
    lists.some(key => a[key] && b[key] &&
      (a[key].length !== b[key].length || a[key].some(name => !b[key].includes(name))));
}

function completed(run) {
  return run?.complete === true && run.exitStatus !== null && !run.blocker && !run.unrun?.length &&
    (run.exitStatus === 0
      ? run.passed !== 0 && !run.failed && !run.failures?.length
      : run.failed > 0 || failures(run)?.length);
}

function skipsDisclosed(run) {
  return run.expectedSkips === undefined ? run.skipped === 0 :
    run.skipped === undefined || run.skipped === run.expectedSkips.length;
}

function focusedPass(run) {
  return run?.exitStatus === 0 && run.passed !== 0 && !run.failed && !run.skipped && !run.blocker && !run.unrun?.length;
}

export function createEditEvidence(type) {
  const isFix = type === 'fix';
  let revision = 0;
  let baselineRevision = revision;
  let appliedEdits = 0;
  let interrupted;
  let consented;
  let choice;
  let choiceDetail;
  let presented = false;
  let everPresented = false;
  const attempts = [];
  const isolated = [];
  const superseded = result => result.revision !== (beforeEdit(result.phase) ? baselineRevision : revision);
  const latest = phase => attempts.findLast(result => result.phase === phase && !superseded(result));
  const isolatedLatest = phase => isolated.findLast(result => result.phase === phase && !superseded(result));
  const reproduced = () => latest('baseline')?.reproduced === true;
  const recorded = phase => {
    const result = latest(phase);
    return result ? result.exitStatus !== null : !isFix && isolatedLatest(phase)?.exitStatus !== undefined;
  };

  function refresh() {
    consented = undefined;
    presented = false;
  }

  function unstable(run, history = attempts) {
    return run?.exitStatus != null && history.some(other =>
      other !== run && other.phase === run.phase && !superseded(other) && other.exitStatus != null &&
      !other.blocker && !other.unrun?.length && sameAttempt(run, other) && inconsistent(run, other));
  }

  function verification(current) {
    const baseline = latest('baseline-suite');
    const suite = latest('suite');
    const focused = latest('focused');
    const isolatedFocus = isFix || focused ? undefined : isolatedLatest('focused');
    const pass = focused ? focusedPass(focused) :
      isolatedFocus?.passed > 0 && focusedPass(isolatedFocus);
    const somePass = pass || [latest('baseline'), baseline, focused, suite].some(run =>
      run?.exitStatus === 0 || run?.passed > 0);
    const blocked = message => ({ label: 'Blocked or unsuccessful', message });
    const limited = message => ({ label: somePass ? 'Partially verified' : 'Blocked or unsuccessful', message });
    const prerequisite = [focused, suite, latest('baseline'), baseline].find(run => run?.blocker)?.blocker;
    const comparable = completed(baseline) && completed(suite) && baseline.conditions && sameAttempt(baseline, suite);
    if (prerequisite) return blocked(prerequisite);
    if (isolatedFocus?.dependencyError) return blocked('The isolated focused check could not load a dependency.');
    if (focused?.exitStatus > 0 || (isolatedFocus?.exitStatus > 0 && isolatedFocus.failed > 0)) {
      return blocked('The agreed focused check failed.');
    }
    if (suite?.noNewlyDisabled === false) return blocked('The developer-run suite reports newly disabled checks.');
    if (unstable(focused) || unstable(isolatedFocus, isolated) || unstable(baseline) || unstable(suite)) {
      return limited('Comparable attempts returned different results. Regression status is unverified.');
    }
    if (!appliedEdits) return limited('There is no current edit to verify.');
    if (!current) return limited('The recorded checks cannot verify the current edited files. Regression status is unverified.');
    if (!comparable) return limited('A comparable complete baseline and post-edit suite are required. Regression status is unverified.');
    const earlierFailures = failures(baseline);
    const currentFailures = failures(suite);
    if ((earlierFailures && currentFailures?.some(failure => !earlierFailures.includes(failure))) ||
        (baseline.failed !== undefined && suite.failed > baseline.failed) ||
        (baseline.exitStatus === 0 && suite.exitStatus > 0)) {
      return blocked('The comparable post-edit suite exposes a new failure.');
    }
    if (interrupted) return limited('Current verification is incomplete after the interruption.');
    if (!pass || suite.noNewlyDisabled !== true || !skipsDisclosed(suite)) {
      return limited('Verification needs a passing focused check, no newly disabled checks and disclosure of expected skips.');
    }
    if (suite.exitStatus === 0) return { label: 'Verified locally' };
    if (earlierFailures && currentFailures?.length && suite.unrelatedFailures === true) {
      if (consented === suite) return { label: 'Verified with baseline exceptions' };
      return { label: 'Partially verified', exceptions: currentFailures,
        message: 'The unchanged unrelated failures require separate explicit baseline exception consent.' };
    }
    return limited('The suite still fails. Unchanged unrelated baseline failures could not be confirmed.');
  }

  return {
    record(agreed, argument) {
      const result = parse(argument, type);
      if (!fullSuite(result.phase) && result.command !== agreed) {
        throw new SessionError('The baseline and focused command must match the agreed check.');
      }
      if (beforeEdit(result.phase) && appliedEdits) {
        throw new SessionError('Record the baseline before applying a ' + type + '.');
      }
      if (!beforeEdit(result.phase) && !appliedEdits) {
        throw new SessionError('Record the focused rerun and suite after applying the ' + type + '.');
      }
      if (beforeEdit(result.phase)) baselineRevision = revision;
      attempts.push({ ...result, revision });
      refresh();
      return 'Recorded developer-run ' + result.phase + ' evidence.';
    },
    requireReproduction() {
      if (!reproduced()) throw new SessionError(missing);
    },
    changed(action, ownEdit) {
      revision++;
      if (action === 'apply') appliedEdits++;
      else if (ownEdit) appliedEdits--;
      else baselineRevision = revision; // Undo reached an earlier request and changed the baseline worktree.
      choice = choiceDetail = undefined;
      refresh();
    },
    observe(evidence) {
      const phase = appliedEdits ? 'focused' : 'baseline';
      if (!isFix && phase === 'baseline') baselineRevision = revision;
      isolated.push({ ...evidence, phase, revision });
      refresh();
    },
    stop(reason, { unreportedEditsOnly = false } = {}) {
      if (interrupted || (unreportedEditsOnly && (presented || !appliedEdits))) return false;
      interrupted = shortLine(reason) ? reason : 'Task interrupted.';
      refresh();
      return true;
    },
    consent(current) {
      const { exceptions } = verification(current);
      if (!presented || !exceptions) {
        throw new SessionError('Review the current result and its eligible baseline exceptions before consenting.');
      }
      consented = latest('suite');
      return 'Baseline exception consent recorded for this suite. Developer acceptance is a separate decision.';
    },
    requireOpen() {
      if (interrupted || choice === 'accept' || choice === 'reject') {
        throw new SessionError('Start a new request or request a revision before continuing edits.');
      }
    },
    decision(action, detail) {
      if (action === 'reopen') {
        if (!everPresented || !shortLine(detail)) {
          throw new SessionError('Review a result first and describe how you reproduced the defect.');
        }
        return 'Investigation reopened after developer reproduction: ' + detail;
      }
      if (!['accept', 'revise', 'reject'].includes(action) || (detail && !shortLine(detail))) {
        throw new SessionError('Choose accept, revise, or reject, with optional review details.');
      }
      if (!presented) throw new SessionError('Review the current result before recording a decision.');
      choice = action;
      choiceDetail = detail;
      if (action === 'revise') {
        interrupted = undefined;
        refresh();
      }
      return { accept: 'Accepted by the developer.', revise: 'Revision requested by developer.',
        reject: 'Rejected by developer. Local changes remain available.' }[action];
    },
    report(outcome, current) {
      const lines = isFix ? ['Fix evidence'] :
        ['Change evidence', 'Requested outcome: ' + (outcome ? JSON.stringify(outcome) : 'Not agreed.')];
      for (const result of isolated) {
        const label = isFix ? 'Isolated check attempt' :
          'Isolated ' + result.phase + ' check attempt' + (superseded(result) ? stale : '');
        lines.push(label + '\n' + result.text);
      }
      for (const result of attempts) {
        const earlier = latest(result.phase) !== result ? ' (earlier attempt)' : '';
        lines.push('Developer-run ' + result.phase + (superseded(result) ? stale : earlier) + ' — ' + result.command,
          result.exitStatus === null ? 'Check unrun.' : 'Exit status ' + result.exitStatus + '.');
        const available = counts.filter(key => result[key] !== undefined).map(key => result[key] + ' ' + key);
        if (available.length) lines.push(available.join(', ') + '.');
        if (result.unrelated) lines.push('Unrelated finding: ' + result.unrelated);
        if (result.unrun?.length) lines.push('Unrun checks: ' + result.unrun.join(', ') + '.');
        if (result.conditions) lines.push('Reported run conditions: ' + result.conditions);
        if (result.complete !== undefined) lines.push('Complete intended suite: ' + (result.complete ? 'yes.' : 'no.'));
        if (result.failures?.length) lines.push('Reported failures: ' + result.failures.join(', '));
        if (result.expectedSkips?.length) lines.push('Expected skips: ' + result.expectedSkips.join(', '));
        if (result.blocker) lines.push('Blocking prerequisite: ' + result.blocker);
        if (result.limitation) lines.push('Limitation: ' + result.limitation);
        if (result.ci) lines.push('Reported local versus CI discrepancy: ' + result.ci);
      }
      if (attempts.some(result => result.ci)) lines.push('For the CI owner: compare the command, runtime, dependencies and skip conditions with the local evidence.');
      if (isFix && !reproduced()) lines.push(missing);
      if (!isFix && !recorded('baseline')) lines.push('Baseline unrun or unrecorded.');
      if (!recorded('baseline-suite')) lines.push('Pre-edit suite unrun or unrecorded.');
      for (const [phase, name] of [['focused', 'Focused check'], ['suite', 'Full suite']]) {
        if (!recorded(phase)) {
          lines.push(name + ' unrun or unrecorded' + (revision ? ' after TERN’s latest edit.' : '.'));
        }
      }
      if (interrupted) lines.push('Interruption: ' + interrupted);
      const result = verification(current);
      lines.push('Verification: ' + result.label + '.');
      if (result.message) lines.push(result.message);
      if (result.exceptions) lines.push('Eligible baseline exceptions: ' + result.exceptions.join(', ') + '.',
        'Use accept-baseline-exceptions to consent to these failures for this suite.');
      const decisions = { accept: 'Accepted by the developer.', revise: 'Revision requested by developer.',
        reject: 'Rejected by developer.' };
      if (choice) lines.push(decisions[choice] + (choiceDetail ? ' ' + choiceDetail : ''));
      lines.push('Developer decision: use accept-result, revise-result [feedback], or reject-result.');
      presented = everPresented = true;
      return lines.join('\n');
    },
  };
}

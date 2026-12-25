import { existsSync, realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { answerIntake, reportEffect, startIntake } from './intent.mjs';
import { findRoots, inspectStatus, openSession, SessionError } from './session.mjs';
import { createSharingSession } from './sharing.mjs';
import { checkFile, createCheckRunner } from './checks.mjs';
import { describeDiscovery, describeReview, describeRevision, developerReviewCheck, discoverChecks, inspectReview,
  inspectReviewFile, prepareDiagnosis, reviewCandidate, reviseReview } from './investigation.mjs';
import { classifyEffect, judgeEffect } from './intent-effects.mjs';
import { createEdits } from './edits.mjs';
import { createRecovery } from './edit-recovery.mjs';
import { createEditEvidence } from './fix.mjs';
import { configuredHostedProvider } from './hosted.mjs';

const showPath = path => path.replace(/[\u0000-\u001f\u007f-\u009f]/g, char =>
  '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
const message = error => error instanceof SessionError
  ? error.message
  : 'Could not access the selected directory or repository.';
const taskStop = /\b(?:Task cancelled|Task time limit reached|Command time limit reached|Check output limit reached|Hosted-use limit reached|Retry limit reached)\./;

export async function runTerminal({
  location = process.cwd(),
  input = process.stdin,
  write = console.log,
  checkOptions,
  editRecoveryDirectory,
  ...sharingOptions
} = {}) {
  let candidates = [];
  let session;
  let intake;
  let review;
  let editEvidence;
  let existingWork;
  let sharing;
  let activeStep;
  let edits;
  let proposalSerial = 0;
  const recovery = createRecovery(editRecoveryDirectory);
  const runCheck = createCheckRunner(checkOptions);

  async function runStep(run, hosted = true) {
    const step = { hosted };
    activeStep = step;
    try {
      const result = await run();
      const outcome = step.cancellation ?? result;
      const stop = (typeof outcome === 'string' ? outcome : outcome?.text)?.match(taskStop);
      if (stop) editEvidence?.stop(stop[0]);
      return outcome;
    } finally {
      activeStep = undefined;
    }
  }

  function captureExistingWork() {
    try {
      const { staged, unstaged, untracked, conflicts } = inspectStatus(session);
      return 'Existing work before this request: ' + staged + ' staged, ' + unstaged + ' unstaged, ' +
        untracked + ' untracked, ' + conflicts + ' conflicting.';
    } catch (error) {
      return 'Existing work before this request could not be summarized. ' + message(error);
    }
  }

  function reportResult() {
    const changes = edits.describeChanges(intake);
    write([existingWork, changes.text, editEvidence.report(intake.outcome, changes.current)].join('\n'));
  }

  function writeStepResult(result) {
    write(result);
    if (editEvidence && taskStop.test(result)) reportResult();
  }

  function reportOnExit() {
    if (editEvidence?.stop('Terminal session ended.', { unreportedEditsOnly: true })) reportResult();
  }

  function cancelTask() {
    edits?.clear();
    const stopped = editEvidence?.stop('Task cancelled.');
    if (activeStep?.hosted) {
      activeStep.cancellation ??= sharing.cancel();
    } else if (activeStep) {
      sharing.cancel();
    } else {
      write(sharing.cancel());
      if (stopped) reportResult();
    }
  }

  function select(index) {
    session = openSession(candidates[index], candidates);
    edits = createEdits(session, recovery, () => ++proposalSerial, (action, owner = intake) => {
      editEvidence?.changed(action, owner === intake);
    });
    candidates = [];
    sharing = createSharingSession({ ...sharingOptions, progress: write });
    write('Git root: ' + showPath(session.root));
    if (sharingOptions.getProvider) write(sharing.sharingPrompt());
  }

  function open(location) {
    candidates = findRoots(location);
    if (candidates.length === 1) {
      select(0);
      return;
    }
    write('More than one Git root was found. Use confirm <number>.');
    candidates.forEach((root, index) => write((index + 1) + '. ' + showPath(root)));
  }

  open(location);
  try {
    recovery.expire();
  } catch {
    write('Could not clean up expired TERN recovery copies. Check the private recovery directory.');
  }
  write('Commands: status, confirm <number>, request <goal>, answer <text>, effect <kind>, ' +
    'discover-checks, run-check, review-file <path> <text>, review-report, feedback <finding> <text>, share [yes|no],\n' +
    'propose-edit <JSON>, approve-edit <id>, undo-edit [path], record-fix-check <JSON>, fix-report, ' +
    'record-change-check <JSON>, change-report, record-review-check <JSON>, ' +
    'accept-baseline-exceptions, accept-result, revise-result [feedback], reject-result, reopen-investigation <reproduction>, ' +
    'prepare-diagnosis <finding> <source:start-end> <test:start-end>, reason <intent|worktree|diagnosis>, ' +
    'lookup <source>, allow-source <source>, cancel, close, open <directory>, quit');
  const terminal = createInterface({ input, output: input.isTTY ? process.stdout : undefined, crlfDelay: Infinity });
  if (input.isTTY) write('Press Ctrl+C to cancel an active step.');
  terminal.on('SIGINT', () => {
    if (sharing) cancelTask();
    else terminal.close();
  });
  let receivedLines = 0;
  let handledLines = 0;
  const immediateCancels = new Set();
  // Handle cancellation while the ordered command loop awaits a hosted step.
  terminal.on('line', line => {
    receivedLines++;
    if (activeStep && /^\s*cancel(?:\s|$)/.test(line)) {
      immediateCancels.add(receivedLines);
      cancelTask();
    }
  });
  for await (const line of terminal) {
    if (immediateCancels.delete(++handledLines)) continue;
    const [command, ...words] = line.trim().split(/\s+/);
    const argument = line.trim().slice(command.length).trim();
    try {
      switch (command) {
        case 'quit':
          reportOnExit();
          return;
        case 'close':
          reportOnExit();
          session = undefined;
          intake = undefined;
          review = undefined;
          editEvidence = undefined;
          existingWork = undefined;
          edits = undefined;
          sharing = undefined;
          candidates = [];
          write('Session closed.');
          break;
        case 'open':
          if (session) throw new SessionError('Close the active session before opening another project.');
          if (!argument) throw new SessionError('Provide a directory to open.');
          open(argument);
          break;
        case 'confirm': {
          const index = Number(argument) - 1;
          if (session || words.length !== 1 || !/^[1-9]\d*$/.test(argument) || !candidates[index]) {
            throw new SessionError('Choose one of the listed Git roots.');
          }
          select(index);
          break;
        }
        case 'request': {
          if (!session) throw new SessionError('Choose a Git root before starting a request.');
          edits.clear();
          const result = startIntake(argument);
          intake = result.intake;
          review = { attempts: [], fileEvidence: [], ci: /\b(?:ci|continuous integration)\b/i.test(argument) };
          editEvidence = undefined;
          existingWork = undefined;
          sharing.beginTask();
          write(result.feedback);
          break;
        }
        case 'answer': {
          const previousType = intake?.type;
          const previouslyAgreed = intake?.agreed;
          if (intake?.type === 'review' && intake.agreed && !intake.held &&
              reviewCandidate(session, review.discovery, checkFile(argument))) {
            intake.agreed = false;
            review.diagnosis = undefined;
          }
          write(answerIntake(intake, argument));
          if (!previousType && (intake?.type === 'fix' || intake?.type === 'change')) {
            editEvidence = createEditEvidence(intake.type);
            existingWork = captureExistingWork();
          }
          if (!previouslyAgreed && intake?.type === 'change' && intake.agreed) {
            write('Capture a baseline before editing when possible. Use run-check or record-change-check.');
          }
          if (!previouslyAgreed && editEvidence && intake.agreed) {
            write('Record the developer-run full suite with phase baseline-suite before editing when possible.');
          }
          break;
        }
        case 'effect':
          write(reportEffect(intake, argument));
          break;
        case 'discover-checks': {
          if (argument) throw new SessionError('Discover-checks takes no arguments.');
          if (intake?.type !== 'review' || intake.held) {
            throw new SessionError('Choose an in-scope review request before discovering checks.');
          }
          const result = await sharing.runLocalStep(signal => {
            review.discovery = discoverChecks(session);
            if (signal.aborted) return signal.reason;
            return describeDiscovery(review.discovery);
          });
          write(result);
          if (review.discovery) {
            review.worktree = await runStep(() => sharing.runLocalStep(signal => inspectReview(session, signal)), false);
          }
          break;
        }
        case 'run-check': {
          if (argument) throw new SessionError('Run-check uses the agreed check and takes no arguments.');
          if (!intake?.agreed || intake.held) {
            throw new SessionError('Check unrun. Agree on an in-scope check for the current request first.');
          }
          const result = await runStep(() => sharing.runLocalStep((signal, stop) =>
            runCheck(session, intake.check, signal, stop, write)), false);
          const evidence = typeof result === 'string' ? { file: checkFile(intake.check), text: result } : result;
          if (intake.type === 'review') {
            review.attempts.push(evidence);
            review.diagnosis = undefined;
          }
          editEvidence?.observe(evidence);
          writeStepResult(evidence.text);
          break;
        }
        case 'review-file': {
          if (intake?.type !== 'review' || intake.held) throw new SessionError('Start an in-scope review first.');
          const evidence = await sharing.runLocalStep(() => inspectReviewFile(session, argument));
          review.fileEvidence.push(evidence);
          write(evidence);
          break;
        }
        case 'review-report': {
          if (argument) throw new SessionError('Review-report takes no arguments.');
          if (intake?.type !== 'review') throw new SessionError('Start a review request first.');
          if (review.reproduction) write('Developer-reported reproduction: ' + review.reproduction);
          write(describeReview(review, session));
          break;
        }
        case 'record-review-check': {
          if (intake?.type !== 'review' || !intake.agreed || intake.held) {
            throw new SessionError('Start an in-scope review and agree on its local check first.');
          }
          const evidence = developerReviewCheck(intake.check, argument);
          review.attempts.push(evidence);
          review.diagnosis = undefined;
          write('Recorded developer-run review evidence.');
          break;
        }
        case 'feedback': {
          if (intake?.type !== 'review' || intake.held) throw new SessionError('Start an in-scope review first.');
          const effect = classifyEffect(argument);
          if (effect) throw new SessionError(judgeEffect(effect).message);
          review.revision = reviseReview(review.attempts, argument);
          write(describeRevision(review.revision));
          break;
        }
        case 'record-fix-check':
        case 'record-change-check': {
          const type = command === 'record-fix-check' ? 'fix' : 'change';
          if (intake?.type !== type || !intake.agreed || intake.held) {
            throw new SessionError('Start an in-scope ' + type + ' and agree on its local check before recording evidence.');
          }
          write(editEvidence.record(intake.check, argument));
          break;
        }
        case 'fix-report':
        case 'change-report': {
          const type = command === 'fix-report' ? 'fix' : 'change';
          if (argument) throw new SessionError((type === 'fix' ? 'Fix' : 'Change') + '-report takes no arguments.');
          if (intake?.type !== type) throw new SessionError('Start a ' + type + ' request first.');
          reportResult();
          break;
        }
        case 'accept-baseline-exceptions':
          if (!editEvidence || argument) throw new SessionError('Use accept-baseline-exceptions after reviewing eligible exceptions.');
          write(editEvidence.consent(edits.describeChanges(intake).current));
          break;
        case 'accept-result':
        case 'revise-result':
        case 'reject-result': {
          if (!editEvidence) throw new SessionError('Start a fix or change and review its result first.');
          const action = command.slice(0, -'-result'.length);
          write(editEvidence.decision(action, argument));
          edits.clear();
          if (action === 'revise') sharing.beginTask();
          break;
        }
        case 'reopen-investigation': {
          if (!editEvidence) throw new SessionError('Review a fix or change result before reopening investigation.');
          write(editEvidence.decision('reopen', argument));
          edits.clear();
          intake = startIntake('Investigate the reproduced defect').intake;
          review = { attempts: [], fileEvidence: [], reproduction: argument };
          editEvidence = undefined;
          existingWork = undefined;
          sharing.beginTask();
          write('Use answer review to continue the read-only investigation.');
          break;
        }
        case 'propose-edit':
        case 'approve-edit': {
          if (!edits || !intake) throw new SessionError('Start a scoped request before editing.');
          editEvidence?.requireOpen();
          if (intake.type === 'fix' && intake.agreed && !intake.held) editEvidence.requireReproduction();
          const action = command === 'propose-edit' ? edits.propose : edits.approve;
          writeStepResult(await runStep(() => sharing.runLocalStep(() => action(intake, argument)), false));
          break;
        }
        case 'undo-edit':
          if (!edits) throw new SessionError('Choose a Git root before undoing an edit.');
          write(edits.undo(argument));
          break;
        case 'share':
          if (!sharing) throw new SessionError('Choose a Git root before setting project sharing.');
          write(argument ? sharing.decideSharing(argument) : sharing.sharingPrompt());
          break;
        case 'prepare-diagnosis': {
          if (intake?.type !== 'review' || !intake.agreed || intake.held) {
            throw new SessionError('Start a read-only review and agree on its local check first.');
          }
          review.diagnosis = undefined;
          const result = await sharing.runLocalStep(() => {
            review.diagnosis = prepareDiagnosis(session, intake, review, argument);
            return 'Diagnosis evidence preview:\n' + JSON.stringify(review.diagnosis, null, 2) +
              '\nReview the exact evidence and share only nonsecret material. Use reason diagnosis to send it under project sharing consent.';
          });
          writeStepResult(result);
          break;
        }
        case 'reason': {
          if (!intake?.agreed || intake.held) throw new SessionError('Agree on a check for the current request first.');
          if (argument === 'diagnosis' && (intake.type !== 'review' || !review.diagnosis)) {
            throw new SessionError('Prepare and preview diagnosis evidence before requesting a model draft.');
          }
          let data = intake.type;
          if (argument === 'worktree') data = inspectStatus(session);
          if (argument === 'diagnosis') data = review.diagnosis;
          writeStepResult(await runStep(() => sharing.runProvider(argument, data)));
          break;
        }
        case 'lookup':
          if (!intake || intake.held) throw new SessionError('Start a request before looking for a source.');
          if (!argument) {
            const sources = (sharingOptions.sources ?? []).map(source => source.id).join(', ');
            write(sources ? 'When local evidence falls short, use lookup <source>. Sources: ' + sources
              : 'Documentation lookup is unavailable. Configure a public source first.');
            break;
          }
          // This command is the developer's request to look beyond the available local evidence.
          writeStepResult(await runStep(() => sharing.lookupSource(argument, true)));
          break;
        case 'allow-source':
          if (!sharing) throw new SessionError('Choose a Git root before allowing a source.');
          write(sharing.approveSource(argument));
          break;
        case 'cancel':
          if (!sharing) throw new SessionError('Choose a Git root before starting a request.');
          cancelTask();
          break;
        case 'status': {
          if (!session) throw new SessionError('Choose a Git root before inspecting status.');
          if (argument) throw new SessionError('Status takes no path or options.');
          const { staged, unstaged, untracked, conflicts } = inspectStatus(session);
          let summary = staged + ' staged, ' + unstaged + ' unstaged, ' + untracked + ' untracked';
          if (conflicts) summary += ', ' + conflicts + ' conflicting';
          write('Existing work: ' + summary);
          break;
        }
        case '':
          break;
        default:
          write('Unknown command. Use one of the displayed commands.');
      }
    } catch (error) {
      write(message(error));
    }
  }
  reportOnExit();
}

const entry = process.argv[1];
if (entry && existsSync(entry) && !relative(fileURLToPath(import.meta.url), realpathSync(entry))) {
  try {
    const provider = configuredHostedProvider();
    await runTerminal(provider ? { getProvider: () => provider } : undefined);
  } catch (error) {
    console.error(message(error));
    process.exitCode = 1;
  }
}

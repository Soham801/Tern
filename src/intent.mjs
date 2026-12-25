import { classifyEffect, judgeEffect } from './intent-effects.mjs';

const types = {
  review: { label: 'a review', clues: /\b(?:review|inspect|investigate|diagnose|find|look for|look into|why)\b/i },
  fix: { label: 'a fix', clues: /\b(?:fix|repair|correct|resolve|patch)\b/i },
  change: { label: 'a small change', clues: /\b(?:change|adjust|update|add|rename|remove)\b/i },
};

const chooseType = 'Use answer review, answer fix, or answer change.';
const fields = {
  area: 'Which area of the selected project is affected?',
  outcome: 'What outcome should this request achieve?',
  constraints: 'What constraints should TERN respect? Use answer none if there are no additional constraints.',
  check: 'What local check would show that the request succeeded?',
};
const reply = ' Reply with answer <text>.';
const agree = 'Agree to this local check? Use answer yes or propose a revised check with answer <check>.';
const restart = ' Start a new request to revise its scope.';

function refusalFor(text) {
  const effect = classifyEffect(text);
  return effect ? judgeEffect(effect).message : undefined;
}

export function startIntake(goal) {
  if (!goal) return { feedback: 'Provide a plain-language goal with request <goal>.' };
  const refusal = refusalFor(goal);
  if (refusal) return { feedback: refusal };

  const inferred = Object.values(types).filter(type => type.clues.test(goal)).map(type => type.label);
  let suggestion = 'Which request type did you mean?';
  if (inferred.length === 1) suggestion = 'Your wording suggests ' + inferred[0] + '.';
  if (inferred.length > 1) {
    suggestion = 'Your wording suggests ' + inferred.join(' or ') + '. Which request type did you mean?';
  }
  return { intake: { goal }, feedback: suggestion + ' ' + chooseType };
}

export function answerIntake(intake, answer) {
  if (!intake) return 'Start with request <goal>.';
  if (intake.held) return 'This request is on hold.' + restart;
  if (intake.agreed) return 'This request already has an agreed check.' + restart;
  if (!answer) return 'Provide an answer to the current question.';

  if (!intake.type) {
    const type = answer.toLowerCase();
    if (!Object.hasOwn(types, type)) return chooseType;
    intake.type = type;
    return fields.area + reply;
  }

  const firstMissing = Object.keys(fields).find(field => !intake[field]);
  if (!firstMissing && /^yes$/i.test(answer)) {
    intake.agreed = true;
    return 'Local success check agreed. This is ' + types[intake.type].label +
      ' request. Check execution stays on hold until its effects are verified.';
  }
  if (!firstMissing && /^no$/i.test(answer)) {
    delete intake.check;
    return fields.check + reply;
  }

  const field = firstMissing || 'check';
  const refusal = field === 'constraints' ? undefined : refusalFor(answer);
  if (refusal) {
    if (field === 'check') delete intake.check;
    return refusal;
  }
  if (/^(?:yes|no|not sure|i don't know|whatever|anything|stuff|tbd)[.!?]?$/i.test(answer)) {
    return fields[field] + reply;
  }
  intake[field] = answer;
  const next = Object.keys(fields).find(field => !intake[field]);
  return next ? fields[next] + reply : agree;
}

export function reportEffect(intake, kind) {
  if (!intake) return 'Start with request <goal>.';
  if (intake.held) return 'This request is on hold.' + restart;
  if (!kind) return 'Use effect <description or kind> to report what the request or check would do.';

  const effect = classifyEffect(kind) || kind.toLowerCase();
  const decision = judgeEffect(effect);
  if (decision.status !== 'allowed') {
    intake.held = true;
    return decision.message + restart;
  }
  if (effect === 'local-edit') {
    if (!intake.type) return 'Choose a request type before proposing a local edit. ' + chooseType;
    if (intake.type === 'review') {
      intake.held = true;
      return 'Refused. Reviews are read-only. The developer can request a separate, scoped fix or change.' + restart;
    }
  }
  return decision.message;
}

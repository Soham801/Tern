import { describeDiagnosisDraft, diagnosisContext } from './investigation.mjs';

const contextKinds = ['intent', 'worktree', 'diagnosis'];
const worktreeFields = ['staged', 'unstaged', 'untracked', 'conflicts'];
const maxReferenceBytes = 16 * 1024;
const safeLabel = value => typeof value === 'string' && value.trim() &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ? value.trim() : undefined;

function providerSettings(value) {
  const provider = safeLabel(value?.provider);
  const model = safeLabel(value?.model);
  const endpoint = safeLabel(value?.endpoint);
  if (!provider || !model || (value.endpoint !== undefined && !endpoint) || !Array.isArray(value.allow) ||
      !value.allow.every(kind => contextKinds.includes(kind))) return undefined;
  const allow = contextKinds.filter(kind => value.allow.includes(kind));
  return {
    model, allow, key: JSON.stringify([provider, model, allow, endpoint]),
    recipient: provider + ' / ' + model + (endpoint ? ' at ' + endpoint : ''),
    send: typeof value.send === 'function' ? value.send.bind(value) : undefined,
  };
}

function sourceSettings(value) {
  const id = safeLabel(value?.id);
  const address = safeLabel(value?.url);
  const purpose = safeLabel(value?.purpose);
  if (!id || !purpose || !address || typeof value.official !== 'boolean' ||
      !/^https:\/\/[^/@\\]+(?:\/|$)/i.test(address) || /[?#\\\s]/u.test(address)) {
    return undefined;
  }
  try {
    const url = new URL(address);
    if (!url.hostname || url.username || url.password) return undefined;
    return { id, url: url.href, purpose, official: value.official };
  } catch {
    return undefined;
  }
}

function safeContext(kind, data) {
  if (kind === 'intent' && ['review', 'fix', 'change'].includes(data)) return data;
  if (kind === 'diagnosis') return diagnosisContext(data);
  if (kind !== 'worktree' || !data || typeof data !== 'object') return undefined;
  const counts = {};
  for (const field of worktreeFields) {
    const count = Object.getOwnPropertyDescriptor(data, field)?.value;
    if (!Number.isSafeInteger(count) || count < 0) return undefined;
    counts[field] = count;
  }
  return counts;
}

function limit(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : 0;
}

function stopTask(task, reason) {
  if (!task.controller.signal.aborted) task.controller.abort(reason);
  return task.controller.signal.reason;
}

function stopReason(task) {
  if (task.controller.signal.aborted) return task.controller.signal.reason;
  if (performance.now() >= task.deadline) return stopTask(task, 'Task time limit reached.');
  return undefined;
}

async function withinTask(task, send) {
  const { signal } = task.controller;
  let onAbort;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => stopTask(task, 'Task time limit reached.'),
        Math.max(0, Math.ceil(task.deadline - performance.now())));
      try {
        Promise.resolve(send(signal)).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
  }
}

async function readReference(response, url, signal) {
  if (signal.aborted || !response?.ok || !response.body || response.redirected ||
      (response.url && response.url !== url)) {
    void response?.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    throw new Error('Documentation transport failed.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const cancelRead = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancelRead, { once: true });
  let remaining = maxReferenceBytes;
  let text = '';
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const chunk = value.subarray(0, remaining);
      text += decoder.decode(chunk, { stream: true });
      remaining -= chunk.byteLength;
      if (chunk.byteLength !== value.byteLength) {
        truncated = true;
        break;
      }
    }
    if (!truncated) text += decoder.decode();
    if (!text.trim()) throw new Error('Documentation response had no text.');
    return { url, text, truncated };
  } finally {
    signal.removeEventListener('abort', cancelRead);
    if (truncated) cancelRead();
    reader.releaseLock();
  }
}

function result(task, message) {
  if (task.completedProviderSteps) message += '\nCompleted provider steps: ' + task.completedProviderSteps + '.';
  if (task.references.size) message += '\nCitations so far:\n' + Array.from(task.references.keys()).join('\n');
  return message;
}

export function createSharingSession({
  getProvider = () => undefined, sources = [], fetchSource, limits = {}, progress = () => {},
} = {}) {
  const maxCalls = limit(limits.maxCalls, 5);
  const maxRetries = limit(limits.maxRetries, 0);
  const timeoutMs = limit(limits.timeoutMs, 120_000, 2_147_483_647);
  const directory = new Map();
  const duplicateIds = new Set();
  for (const value of sources) {
    const source = sourceSettings(value);
    if (!source || duplicateIds.has(source.id)) continue;
    if (directory.has(source.id)) {
      directory.delete(source.id);
      duplicateIds.add(source.id);
    } else {
      directory.set(source.id, source);
    }
  }

  function newTask() {
    return {
      controller: new AbortController(), deadline: performance.now() + timeoutMs,
      calls: 0, retries: 0, completedProviderSteps: 0, references: new Map(),
      proposed: new Set(), approved: new Set(),
    };
  }

  let task = newTask();
  let providerKey;
  let proposedKey;
  let approvedKey;
  const providerPrerequisite = 'Hosted provider unavailable. Configure one provider and model with a transport.';

  function configuredProvider() {
    let provider;
    try {
      provider = providerSettings(getProvider());
    } catch {
      // Configuration failures can contain credentials. Report only the missing prerequisite.
    }
    if (provider?.key !== providerKey) {
      providerKey = provider?.key;
      proposedKey = undefined;
      approvedKey = undefined;
    }
    return provider;
  }

  function showProposal(provider) {
    const labels = provider.allow.map(kind => kind === 'diagnosis'
      ? 'diagnosis (a task summary, expected behavior, a structured check result, and selected source and test excerpts)' : kind);
    const scope = provider.recipient + ' may receive necessary context from: ' +
      (labels.join(', ') || 'no project context') + '.';
    if (approvedKey === provider.key) return 'Project sharing is approved. ' + scope + ' Use share no to refuse.';
    proposedKey = provider.key;
    return 'Approve project sharing? ' + scope + ' Use share yes or share no.';
  }

  function sharingPrompt() {
    const provider = configuredProvider();
    return provider ? showProposal(provider) : providerPrerequisite;
  }

  function decideSharing(answer) {
    const provider = configuredProvider();
    if (answer === 'no') {
      proposedKey = undefined;
      approvedKey = undefined;
      return 'Project sharing refused.';
    }
    if (answer !== 'yes') return 'Use share yes or share no.';
    if (!provider) return providerPrerequisite;
    if (proposedKey !== provider.key) return showProposal(provider);
    approvedKey = provider.key;
    proposedKey = undefined;
    return 'Project sharing approved for ' + provider.recipient + '.';
  }

  function beginTask() {
    stopTask(task, 'Task replaced by a new request.');
    task = newTask();
  }

  function blockedAttempt(current, retry, unavailable) {
    const stopped = stopReason(current);
    if (stopped) return stopped;
    if (current.budgetStop) return current.budgetStop;
    if (current.calls >= maxCalls) {
      current.budgetStop = 'Hosted-use limit reached.';
      return (retry ? unavailable + ' ' : '') + current.budgetStop;
    }
    if (retry && current.retries >= maxRetries) {
      current.budgetStop = 'Retry limit reached.';
      return unavailable + ' ' + current.budgetStop;
    }
  }

  async function execute(current, { prepare, activity, unavailable, complete }) {
    let retry = false;
    for (;;) {
      const blocked = blockedAttempt(current, retry, unavailable);
      if (blocked) return result(current, blocked);
      let send = prepare();
      if (typeof send !== 'function') return result(current, send);

      try {
        progress(activity);
      } catch {
        return result(current, 'Progress output unavailable. The hosted step was stopped.');
      }
      // Progress handlers can change consent, cancel or start another call before dispatch.
      send = prepare();
      if (typeof send !== 'function') return result(current, send);
      const blockedBeforeDispatch = blockedAttempt(current, retry, unavailable);
      if (blockedBeforeDispatch) return result(current, blockedBeforeDispatch);
      current.calls++;
      if (retry) current.retries++;
      let response;
      try {
        response = await withinTask(current, send);
      } catch {
        const stoppedDuringDispatch = stopReason(current);
        if (stoppedDuringDispatch) return result(current, stoppedDuringDispatch);
        retry = true;
        continue;
      }
      const stoppedAfterDispatch = stopReason(current);
      return stoppedAfterDispatch ? result(current, stoppedAfterDispatch) : complete(response);
    }
  }

  async function runProvider(kind, data) {
    const current = task;
    const value = safeContext(kind, data);
    return execute(current, {
      prepare() {
        const provider = configuredProvider();
        if (!provider?.send) return providerPrerequisite;
        if (approvedKey !== provider.key) return showProposal(provider);
        if (!provider.allow.includes(kind)) return 'Project sharing limits exclude this context.';
        if (value === undefined) return 'No necessary permitted context is available for this step.';
        const context = { [kind]: kind === 'worktree' ? { ...value } : value };
        return signal => provider.send({ model: provider.model, context }, { signal });
      },
      activity: 'Contacting the configured hosted provider.',
      unavailable: 'Hosted provider unavailable. Check the configured provider and model.',
      complete(response) {
        current.completedProviderSteps++;
        if (kind === 'diagnosis') return describeDiagnosisDraft(value, response);
        return 'Hosted provider completed the step.';
      },
    });
  }

  async function lookupSource(id, localEvidenceInsufficient) {
    const current = task;
    const source = directory.get(id);
    let hasApproval = false;
    return execute(current, {
      prepare() {
        if (localEvidenceInsufficient !== true) return 'Local evidence is sufficient. External lookup skipped.';
        if (!source || typeof fetchSource !== 'function') {
          return 'Documentation lookup unavailable. Configure a trusted source and lookup transport.';
        }
        if (!source.official && !hasApproval) {
          hasApproval = current.approved.delete(id);
          if (!hasApproval) {
            current.proposed.add(id);
            return 'Approve lookup at ' + source.url + ' for ' + source.purpose +
              '. Use allow-source ' + source.id + '.';
          }
        }
        return async signal => {
          const response = await fetchSource(source.url, { signal, redirect: 'error' });
          return readReference(response, source.url, signal);
        };
      },
      activity: 'Consulting a configured external reference.',
      unavailable: 'Documentation source unavailable. Check the reference connection.',
      complete(reference) {
        current.references.set(reference.url, reference);
        const summary = reference.truncated ? 'Documentation lookup completed with a size-limited excerpt.'
          : 'Documentation lookup completed.';
        return summary + ' Citation: ' + reference.url;
      },
    });
  }

  function approveSource(id) {
    const stopped = stopReason(task);
    if (stopped) return result(task, stopped);
    if (!task.proposed.delete(id)) return 'Request a lookup and review its destination and purpose first.';
    task.approved.add(id);
    return 'Source lookup approved for one use.';
  }

  async function runLocalStep(run) {
    const current = task;
    const reason = stopReason(current) ?? current.budgetStop;
    if (reason) return result(current, reason + ' Check unrun.');
    const abort = reason => stopTask(current, reason);
    const timer = setTimeout(() => abort('Task time limit reached.'),
      Math.max(0, Math.ceil(current.deadline - performance.now())));
    try {
      return await run(current.controller.signal, abort);
    } finally {
      clearTimeout(timer);
    }
  }

  function cancel() {
    return result(task, stopTask(task, 'Task cancelled.'));
  }

  function report() {
    const stopped = stopReason(task);
    const usage = 'Hosted calls: ' + task.calls + '. Retries: ' + task.retries + '.';
    return result(task, stopped ? stopped + ' ' + usage : usage);
  }

  // Reference text is untrusted local evidence. Terminal reports and hosted payloads omit it.
  function referenceEvidence() {
    return Array.from(task.references.values(), reference => ({ ...reference }));
  }

  return { sharingPrompt, decideSharing, beginTask, runProvider, lookupSource, approveSource,
    cancel, report, referenceEvidence, runLocalStep };
}

import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export class CancelledError extends Error {
  constructor(message = '操作已取消。') {
    super(message);
    this.name = 'CancelledError';
    this.category = 'cancelled';
    this.retryable = false;
  }
}

export class BudgetExceededError extends Error {
  constructor(message = '当前条目超过时间预算。') {
    super(message);
    this.name = 'TimeoutError';
    this.category = 'timeout';
    this.retryable = false;
  }
}

export function runWithRequestContext(context, operation) {
  return storage.run(context || {}, operation);
}

export function currentRequestContext() {
  return storage.getStore() || null;
}

export function currentSignal() {
  return storage.getStore()?.signal || null;
}

export function currentSingleAttempt() {
  return storage.getStore()?.singleAttempt === true;
}

export function currentDeadline() {
  return Number(storage.getStore()?.itemDeadline) || null;
}

export function withItemBudget(timeoutMs, operation) {
  const parent = currentRequestContext() || {};
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 1);
  const itemDeadline = parent.itemDeadline ? Math.min(parent.itemDeadline, deadline) : deadline;
  return storage.run({ ...parent, singleAttempt: true, itemDeadline }, operation);
}

export function throwIfCancelled(signal = currentSignal()) {
  if (signal?.aborted) throw new CancelledError();
  const deadline = currentDeadline();
  if (deadline && Date.now() >= deadline) throw new BudgetExceededError();
}

export async function abortableDelay(ms, signal = currentSignal()) {
  throwIfCancelled(signal);
  const deadline = currentDeadline();
  let wait = Math.max(0, Number(ms) || 0);
  if (deadline) wait = Math.min(wait, Math.max(0, deadline - Date.now()));
  if (!wait) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, wait);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  throwIfCancelled(signal);
}

export function reportProgress(event) {
  const callback = currentRequestContext()?.onProgress;
  if (typeof callback !== 'function') return;
  try {
    Promise.resolve(callback(event)).catch(() => {});
  } catch {}
}

export function classifyError(error) {
  if (!error) return 'unknown';
  if (error.name === 'CancelledError' || error.category === 'cancelled') return 'cancelled';
  if (error.name === 'AuthenticationError' || error.name === 'MailAuthError' || error.gatewayAuth || error.category === 'auth') return 'auth';
  if (error.name === 'TimeoutError' || error.category === 'timeout' || error.code === 'TIMEOUT') return 'timeout';
  if (error.category) return error.category;
  if (error.name === 'HttpRequestError' || error.retryable === true) return 'network';
  if (error.name === 'DetailParseError' || error.stage === 'load_detail') return 'parse';
  if (error.name === 'GatewayResponseError') return 'unexpected_response';
  return 'unknown';
}

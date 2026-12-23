// Detects provider failures reported by the OpenCode server and turns them
// into real HTTP errors, instead of letting a request hang while OpenCode
// retries a rate limit in the background.

import { switchToWarp, warpEnabled } from './warp-client.js';

const RATE_LIMIT_RE = /rate.?limit|too.?many.?requests|\b429\b|quota|usage (limit|exceeded)|free usage|free-limit|exhaust/i;
const RATE_LIMIT_TYPE_RE = /rate-limit|free-limit|quota/i;

// A retry scheduled further out than this would look like a hang to the client.
const MAX_RETRY_WAIT_SECONDS = 60;

// Non-rate-limit retries (5xx, network blips) get this many OpenCode retries before we give up.
const MAX_OTHER_RETRIES = Number(process.env.UPSTREAM_MAX_RETRIES ?? 3);
// Longest wait for OpenCode to acknowledge the event stream, and to accept an interrupt.
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const ABORT_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 300_000;
const CLIENT_DISCONNECTED = Symbol('client_disconnected');

const ERROR_TAG_STATUS = {
    InvalidRequestError: 400,
    BadRequestError: 400,
    ParseError: 400,
    UnauthorizedError: 401,
    ForbiddenError: 403,
    NotFoundError: 404,
    ConflictError: 409,
    RateLimitError: 429,
    TooManyRequestsError: 429,
    BadGatewayError: 502,
    ServiceUnavailableError: 503
};

// Streaming responses start sending keepalives after this long. From then on the
// HTTP status is already out, so a later failure can only be sent as an SSE event.
export const KEEPALIVE_MS = 15_000;

/**
 * Error representing an upstream OpenCode or LLM provider failure mapped to an HTTP status.
 */
export class UpstreamError extends Error {
    /**
     * @param {{ status: number, message: string, retryAfter?: number, kind: string }} options Error properties
     */
    constructor({ status, message, retryAfter, kind }) {
        super(message);
        this.name = 'UpstreamError';
        this.status = status;
        this.retryAfter = retryAfter;
        this.kind = kind;
    }

    /**
     * Formats the error as an OpenAI-compatible JSON error payload.
     *
     * @returns {{ error: { message: string, type: string, code: string } }} The error body
     */
    toBody() {
        const rateLimited = this.kind === 'rate_limit';
        return {
            error: {
                message: this.message,
                type: rateLimited ? 'rate_limit_error' : 'api_error',
                code: rateLimited ? 'rate_limit_exceeded' : 'upstream_error'
            }
        };
    }
}

/**
 * Builds the internal error used to unwind an abandoned request.
 *
 * @returns {UpstreamError} Client disconnect failure
 */
function clientDisconnectError() {
    return new UpstreamError({ status: 499, kind: 'client_disconnect', message: 'Client disconnected' });
}

/**
 * Builds a gateway timeout for an upstream session that stopped making progress.
 *
 * @param {string} message Timeout detail
 * @returns {UpstreamError} Upstream timeout failure
 */
function upstreamTimeout(message) {
    return new UpstreamError({ status: 504, kind: 'timeout', message });
}

/**
 * Creates per-request retry tracking state to deduplicate retry attempts across events.
 *
 * @returns {{ retries: number, seenAttempts: Set<number> }} Initial failure state
 */
export function createFailureState() {
    return { retries: 0, seenAttempts: new Set() };
}

/**
 * Records a retry attempt while avoiding double counting when multiple v2 events report the same attempt.
 *
 * @param {{ retries: number, seenAttempts: Set<number> }} state Per-request retry state
 * @param {number | undefined} attempt Retry attempt number reported by OpenCode
 * @returns {void}
 */
function recordRetryAttempt(state, attempt) {
    if (typeof attempt === 'number') {
        if (state.seenAttempts.has(attempt)) return;
        state.seenAttempts.add(attempt);
    }
    state.retries += 1;
}

/**
 * Checks whether an upstream status, error type, or message indicates a rate limit or quota exhaustion.
 *
 * @param {number | undefined} status HTTP status code if available
 * @param {string | undefined} errorType Structured error type or tag
 * @param {string | undefined} message Human-readable error message
 * @returns {boolean} True when the failure represents a rate limit
 */
function isRateLimitFailure(status, errorType, message) {
    return status === 429
        || RATE_LIMIT_TYPE_RE.test(errorType || '')
        || RATE_LIMIT_RE.test(message || '');
}

/**
 * Parses an HTTP Retry-After header value (delta seconds or HTTP date) into seconds.
 *
 * @param {Record<string, unknown> | undefined} headers Response headers object
 * @returns {number | undefined} Delay in whole seconds, or undefined when absent/invalid
 */
function retryAfterFromHeaders(headers) {
    const raw = headers && (headers['retry-after'] ?? headers['Retry-After']);
    if (raw === undefined || raw === null) return undefined;
    const value = String(raw).trim();
    // RFC 9110: either a number of seconds or an HTTP date.
    if (/^\d+$/.test(value)) return Number(value);
    if (!/^[A-Za-z]{3}/.test(value)) return undefined;
    // The obsolete asctime form carries no zone, but is always GMT.
    const date = Date.parse(value.endsWith('GMT') ? value : `${value} GMT`);
    return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

/**
 * Resolves a Retry-After delay in seconds from a v2 structured error, headers, or a scheduled timestamp.
 *
 * @param {Record<string, any> | null | undefined} structuredError Structured error or client exception
 * @param {number | undefined} scheduledTimestampMs Epoch timestamp in ms when the next retry is scheduled
 * @returns {number | undefined} Retry delay in seconds
 */
function resolveRetryAfterSeconds(structuredError, scheduledTimestampMs) {
    if (typeof structuredError?.retryAfterMs === 'number' && Number.isFinite(structuredError.retryAfterMs)) {
        return Math.max(0, Math.ceil(structuredError.retryAfterMs / 1000));
    }

    const headerRetryAfter = retryAfterFromHeaders(
        structuredError?.responseHeaders ?? structuredError?.headers ?? structuredError?.cause?.headers
    );
    if (headerRetryAfter !== undefined) {
        return headerRetryAfter;
    }

    if (typeof scheduledTimestampMs === 'number' && Number.isFinite(scheduledTimestampMs)) {
        return Math.max(1, Math.ceil((scheduledTimestampMs - Date.now()) / 1000));
    }

    return undefined;
}

/**
 * Converts an OpenCode v2 SessionStructuredError into a normalized upstream failure descriptor.
 *
 * @param {Record<string, any> | null | undefined} structuredError OpenCode v2 structured error payload
 * @returns {{ kind: string, status: number, message: string, retryAfter?: number } | null} Failure descriptor or null
 */
function fromStructuredError(structuredError) {
    if (!structuredError || structuredError.type === 'aborted' || structuredError.name === 'MessageAbortedError') {
        return null;
    }

    const message = structuredError.message || structuredError.type || 'Upstream provider error';
    const rateLimited = isRateLimitFailure(structuredError.status, structuredError.type, message);
    const status = rateLimited ? 429 : (structuredError.status >= 400 ? structuredError.status : 502);

    return {
        kind: rateLimited ? 'rate_limit' : 'upstream',
        status,
        message,
        retryAfter: resolveRetryAfterSeconds(structuredError)
    };
}

/**
 * Maps an OpenCode v2 client declared error tag to an HTTP status code.
 *
 * @param {string | undefined} errorTag Error `_tag` or `name`
 * @returns {number | undefined} Matching HTTP status code, if known
 */
function statusFromErrorTag(errorTag) {
    if (!errorTag) return undefined;
    return ERROR_TAG_STATUS[errorTag];
}

/**
 * Converts a thrown `@opencode/client` error into an UpstreamError.
 *
 * @param {any} error Exception thrown by the OpenCode v2 client
 * @returns {UpstreamError} Normalized UpstreamError instance
 */
function fromClientException(error) {
    if (error instanceof UpstreamError) {
        return error;
    }

    const errorTag = error?._tag || error?.name;
    const rawStatus = error?.status ?? error?.statusCode ?? error?.cause?.status ?? statusFromErrorTag(errorTag);
    const message = error?.message || error?.detail || 'Upstream provider error';
    const rateLimited = isRateLimitFailure(rawStatus, error?._tag || error?.type, message);
    const status = rateLimited ? 429 : (rawStatus >= 400 ? rawStatus : 502);

    return new UpstreamError({
        kind: rateLimited ? 'rate_limit' : 'upstream',
        status,
        message,
        retryAfter: resolveRetryAfterSeconds(error)
    });
}

/**
 * Inspects one OpenCode v2 event and returns a failure description when the session should fail fast.
 *
 * @param {Record<string, any>} event Event received from `client.event.subscribe`
 * @param {string} sessionId Target OpenCode session ID
 * @param {{ retries: number, seenAttempts: Set<number> }} state Per-request retry tracking state
 * @returns {{ kind: string, status: number, message: string, retryAfter?: number } | null} Failure descriptor or null
 */
export function detectUpstreamFailure(event, sessionId, state) {
    const eventPayload = event?.data;
    if (!eventPayload || eventPayload.sessionID !== sessionId) {
        return null;
    }

    if (event.type === 'session.retry.scheduled') {
        const structuredError = eventPayload.error || {};
        const message = structuredError.message || 'Upstream provider is retrying';
        const retryAfter = resolveRetryAfterSeconds(structuredError, eventPayload.at);
        if (isRateLimitFailure(structuredError.status, structuredError.type, message)) {
            return { kind: 'rate_limit', status: 429, message, retryAfter };
        }
        recordRetryAttempt(state, eventPayload.attempt);
        if (state.retries > MAX_OTHER_RETRIES || retryAfter > MAX_RETRY_WAIT_SECONDS) {
            return { kind: 'upstream', status: 502, message, retryAfter };
        }
        return null;
    }

    if (event.type === 'session.status' && eventPayload.status?.type === 'retry') {
        const message = eventPayload.status.message || 'Upstream provider is retrying';
        const retryAfter = resolveRetryAfterSeconds(null, eventPayload.status.next);
        if (isRateLimitFailure(undefined, eventPayload.status.action?.reason, message)) {
            return { kind: 'rate_limit', status: 429, message, retryAfter };
        }
        recordRetryAttempt(state, eventPayload.status.attempt);
        if (state.retries > MAX_OTHER_RETRIES || retryAfter > MAX_RETRY_WAIT_SECONDS) {
            return { kind: 'upstream', status: 502, message, retryAfter };
        }
        return null;
    }

    if (event.type === 'session.step.failed') {
        const failure = fromStructuredError(eventPayload.error);
        return failure?.kind === 'rate_limit' ? failure : null;
    }

    if (event.type === 'session.execution.failed') {
        return fromStructuredError(eventPayload.error)
            || { kind: 'upstream', status: 502, message: 'Session execution failed' };
    }

    if (event.type === 'session.execution.interrupted') {
        return {
            kind: 'upstream',
            status: 502,
            message: `OpenCode session interrupted (${eventPayload.reason || 'unknown'})`
        };
    }

    return null;
}

let activePrompts = 0;
let switching = null;

/** Stop the server retry loop and return whether interruption was confirmed. */
export function interruptSession(client, sessionId) {
    return client.session
        .interrupt({ sessionID: sessionId }, { signal: AbortSignal.timeout(ABORT_TIMEOUT_MS) })
        .then((result) => result?.interrupted === true)
        .catch((err) => {
            console.warn('Failed to interrupt session:', err.message);
            return false;
        });
}

/**
 * Creates a v2 session with cancellation and interrupts any ID produced after disconnect.
 *
 * @param {object} client OpenCode v2 client
 * @param {object | undefined} input Session creation input
 * @param {AbortSignal} [signal] Client disconnect signal
 * @returns {Promise<string>} New session ID
 */
export async function createSession(client, input, signal) {
    const completion = client.session.create(input, { signal }).then((result) => {
        if (!result?.id) throw new Error('Failed to create session');
        return result.id;
    });
    if (!signal) return completion;

    let onDisconnect;
    const disconnected = new Promise((resolve) => {
        onDisconnect = () => resolve(CLIENT_DISCONNECTED);
        if (signal.aborted) onDisconnect();
        else signal.addEventListener('abort', onDisconnect, { once: true });
    });
    try {
        const result = await Promise.race([completion, disconnected]);
        if (result === CLIENT_DISCONNECTED) {
            completion.then((sessionId) => interruptSession(client, sessionId)).catch(() => {});
            throw clientDisconnectError();
        }
        if (signal.aborted) {
            await interruptSession(client, result);
            throw clientDisconnectError();
        }
        return result;
    } finally {
        signal.removeEventListener('abort', onDisconnect);
    }
}

/**
 * Reads the configured inactivity deadline for v2 event streams.
 *
 * @returns {number} Deadline in milliseconds, or zero when disabled
 */
function configuredIdleTimeout() {
    const requested = Number(process.env.UPSTREAM_IDLE_TIMEOUT_MS ?? DEFAULT_IDLE_TIMEOUT_MS);
    return Number.isFinite(requested) && requested > 0
        ? Math.min(requested, FETCH_TIMEOUT_MS)
        : 0;
}

/**
 * Creates an inactivity watchdog that cancels prompt HTTP and event subscription on expiry.
 *
 * @returns {{ expired: Promise<never>, signal: AbortSignal, start: () => void, touch: () => void, stop: () => void, cancel: () => void }} Watchdog controls
 */
function createIdleWatchdog() {
    const ms = configuredIdleTimeout();
    const controller = new AbortController();
    let timer;
    let stopped = false;
    let rejectExpired;
    const expired = new Promise((_, reject) => { rejectExpired = reject; });
    expired.catch(() => {});
    const expire = () => {
        rejectExpired(upstreamTimeout(`Upstream timed out: no progress for ${ms} ms`));
        controller.abort();
    };
    return {
        expired,
        signal: controller.signal,
        start: () => {
            if (!stopped && ms > 0) timer = setTimeout(expire, ms);
        },
        touch: () => {
            if (!stopped) timer?.refresh();
        },
        stop: () => {
            stopped = true;
            clearTimeout(timer);
        },
        cancel: () => {
            stopped = true;
            clearTimeout(timer);
            controller.abort();
        }
    };
}

/**
 * Starts an interrupt and retains its promise until the continuation queue is released.
 *
 * @param {object} client OpenCode v2 client
 * @param {object} turn Current turn
 * @returns {Promise<void>} Bounded interrupt promise
 */
function interruptTurn(client, turn) {
    turn.interrupting = interruptSession(client, turn.id);
    return turn.interrupting;
}

/** Subscribe before submitting a prompt and yield only events from this attempt. */
async function* readAttempt(client, turn, idle, disconnected) {
    const signals = [turn.signal, idle.signal].filter(Boolean);
    const attemptSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    let events;
    try {
        events = await openEventStream(client, attemptSignal);
    } catch (error) {
        if (turn.signal?.aborted) {
            await interruptTurn(client, turn);
            throw clientDisconnectError();
        }
        throw error;
    }
    turn.close = events.close;
    idle.start();
    const state = createFailureState();
    try {
        if (turn.closed()) return;
        const prompt = sendPrompt(() => turn.fire(idle.signal));
        for await (const event of readEvents(events.iterator, prompt, { idle, disconnected, sessionId: turn.id })) {
            if (event?.data?.sessionID !== turn.id) continue;
            const failure = detectUpstreamFailure(event, turn.id, state);
            if (failure) {
                const error = new UpstreamError(failure);
                error.interrupted = interruptTurn(client, turn);
                idle.cancel();
                throw error;
            }
            yield event;
        }
    } finally {
        events.close();
        turn.close = undefined;
    }
}

/** Run a v2 turn with inactivity timeout, cancellation, and WARP replay. */
export async function* streamPrompt(client, turn, reset) {
    let onDisconnect;
    const disconnected = new Promise((resolve) => {
        onDisconnect = () => resolve(CLIENT_DISCONNECTED);
        if (turn.signal?.aborted) onDisconnect();
        else turn.signal?.addEventListener('abort', onDisconnect, { once: true });
    });
    let idle;
    let completed = false;
    let recoveryStarted = false;
    activePrompts++;
    try {
        for (let attempt = 0; ; attempt++) {
            recoveryStarted = false;
            const route = switching ? await Promise.race([switching, disconnected]) : null;
            if (route === CLIENT_DISCONNECTED || turn.signal?.aborted) {
                recoveryStarted = true;
                await interruptTurn(client, turn);
                throw clientDisconnectError();
            }
            if (turn.closed()) return;
            idle = createIdleWatchdog();
            try {
                yield* readAttempt(client, turn, idle, disconnected);
                if (!turn.closed()) {
                    recoveryStarted = true;
                    interruptTurn(client, turn);
                }
                completed = !turn.closed();
                if (completed) idle.stop();
                return;
            } catch (error) {
                idle.cancel();
                if (error?.kind === 'client_disconnect' || turn.signal?.aborted) {
                    recoveryStarted = true;
                    await interruptTurn(client, turn);
                    throw clientDisconnectError();
                }
                if (error?.kind === 'timeout') {
                    recoveryStarted = true;
                    await interruptTurn(client, turn);
                    throw error;
                }
                if (!(error instanceof UpstreamError)) {
                    recoveryStarted = true;
                    interruptTurn(client, turn);
                    throw error;
                }
                if (error.kind !== 'rate_limit' || attempt || !warpEnabled() || !turn.canRetry() || turn.closed()) throw error;

                recoveryStarted = true;
                await (error.interrupted ?? interruptTurn(client, turn));
                if (activePrompts > 1 || turn.closed()) throw error;
                const currentSwitch = switchToWarp(error.retryAfter);
                switching = currentSwitch;
                const clearSwitch = () => {
                    if (switching === currentSwitch) switching = null;
                };
                currentSwitch.then(clearSwitch, clearSwitch);
                const result = await Promise.race([currentSwitch, disconnected]);
                if (result === CLIENT_DISCONNECTED || turn.signal?.aborted) throw clientDisconnectError();
                if (!result.changed || turn.closed()) throw error;
                await turn.renew();
                reset();
            }
        }
    } finally {
        if (!completed) {
            idle?.cancel();
            if (turn.signal?.aborted && !recoveryStarted) await interruptTurn(client, turn);
        } else {
            idle?.stop();
        }
        turn.signal?.removeEventListener('abort', onDisconnect);
        activePrompts--;
        if (turn.release) {
            Promise.resolve(turn.interrupting)
                .then((confirmed) => {
                    if (confirmed === false) turn.onInterruptFailed?.();
                })
                .finally(turn.release);
        }
    }
}

/**
 * Sends the error as a real HTTP status when headers are unsent, or as an SSE error event mid-stream.
 *
 * @param {import('express').Response} res Express response object
 * @param {UpstreamError} error Upstream error to serialize
 * @param {{ sse?: (error: UpstreamError) => object }} [options] Optional custom SSE error formatter
 * @returns {void}
 */
export function sendUpstreamError(res, error, { sse } = {}) {
    if (res.destroyed) return;
    if (!res.headersSent) {
        if (error.retryAfter !== undefined) res.setHeader('Retry-After', String(error.retryAfter));
        // The streaming endpoints set text/event-stream up front; this is a plain JSON error.
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.removeHeader('Cache-Control');
        res.status(error.status).json(error.toBody());
        return;
    }
    res.write(`data: ${JSON.stringify(sse ? sse(error) : error.toBody())}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

/**
 * Subscribes to OpenCode v2 events and resolves once the server answers with its
 * first event (`server.connected`), so nothing published afterwards is missed.
 * `close()` drops the connection and releases any pending read.
 *
 * @param {object} client OpenCode v2 client instance
 * @returns {Promise<{ iterator: AsyncIterator<any>, close: () => void }>} Connected event stream handle
 */
export async function openEventStream(client, signal) {
    const controller = new AbortController();
    const close = () => controller.abort();
    let timer;
    let resolveAbort;
    const aborted = new Promise((resolve) => { resolveAbort = resolve; });
    const onAbort = () => {
        controller.abort();
        resolveAbort({ done: true });
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    try {
        // The v2 client connects lazily on first read and returns an AsyncIterable directly.
        const stream = client.event.subscribe({ signal: controller.signal });
        const iterator = stream[Symbol.asyncIterator]();
        const timeout = new Promise((resolve) => {
            timer = setTimeout(resolve, SUBSCRIBE_TIMEOUT_MS, { done: true });
        });
        const first = await Promise.race([iterator.next(), timeout, aborted]);
        if (first.done) {
            throw new UpstreamError({ status: 502, kind: 'upstream', message: 'OpenCode event stream is unavailable' });
        }
        return { iterator, close };
    } catch (err) {
        close();
        throw err;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

/**
 * Dispatches the prompt call and converts thrown `@opencode/client` errors into UpstreamError.
 *
 * @param {() => Promise<any>} fire Function that invokes `client.session.prompt`
 * @returns {Promise<any>} Promise resolving to the enqueued prompt item or rejecting with UpstreamError
 */
export function sendPrompt(fire) {
    return Promise.resolve()
        .then(fire)
        .then(
            (result) => {
                if (result?.error) {
                    throw fromClientException(result.error);
                }
                return result;
            },
            (err) => {
                throw fromClientException(err);
            }
        );
}

/**
 * Yields events until the stream ends, throwing immediately if the prompt call rejects.
 *
 * @param {AsyncIterator<any>} iterator OpenCode event stream iterator
 * @param {Promise<any>} prompt Promise returned by `sendPrompt`
 * @returns {AsyncGenerator<any, void, unknown>} Async generator of OpenCode events
 */
export async function* readEvents(iterator, prompt, { idle, disconnected, sessionId } = {}) {
    // Settles only on failure: a successful prompt leaves the events to finish the response.
    const failed = prompt.then(() => new Promise(() => {}));
    failed.catch(() => {});
    for (;;) {
        const result = await Promise.race([
            iterator.next(),
            failed,
            ...(idle ? [idle.expired] : []),
            ...(disconnected ? [disconnected] : [])
        ]);
        if (result === CLIENT_DISCONNECTED) throw clientDisconnectError();
        const { value, done } = result;
        if (done) return;
        if (idle && value?.data?.sessionID === sessionId) idle.touch();
        yield value;
    }
}

/**
 * Builds a stable deduplication key for a streamed text or reasoning block within a turn.
 *
 * @param {{ assistantMessageID?: string, ordinal?: number }} eventPayload Event data payload
 * @returns {string} Composite block identifier
 */
function buildBlockKey(eventPayload) {
    return `${eventPayload.assistantMessageID ?? ''}:${eventPayload.ordinal ?? 0}`;
}

/**
 * Runs a non-streaming prompt turn against OpenCode v2 by watching the session event stream
 * until `session.execution.succeeded`, failing fast on rate limits or upstream errors.
 *
 * @param {object} client OpenCode v2 client instance
 * @param {object} turn Current session and prompt lifecycle
 * @returns {Promise<{ text: string, reasoning: string, tokens: { input: number, output: number, reasoning: number } | null, finish: string }>} Aggregated turn output
 */
export async function promptWithWatch(client, turn) {
    const textBlocks = new Map();
    const endedTextKeys = new Set();
    const reasoningBlocks = new Map();
    const endedReasoningKeys = new Set();
    const tokenTotals = { input: 0, output: 0, reasoning: 0 };
    let hasReportedTokens = false;
    let lastFinish = 'stop';
    let succeeded = false;

    const reset = () => {
        textBlocks.clear();
        endedTextKeys.clear();
        reasoningBlocks.clear();
        endedReasoningKeys.clear();
        Object.assign(tokenTotals, { input: 0, output: 0, reasoning: 0 });
        hasReportedTokens = false;
        lastFinish = 'stop';
    };
    for await (const event of streamPrompt(client, turn, reset)) {
        const eventPayload = event.data;
        if (event.type === 'session.reasoning.delta') {
            const blockKey = buildBlockKey(eventPayload);
            if (!endedReasoningKeys.has(blockKey) && eventPayload.delta) {
                reasoningBlocks.set(blockKey, (reasoningBlocks.get(blockKey) ?? '') + eventPayload.delta);
            }
        } else if (event.type === 'session.reasoning.ended') {
            const blockKey = buildBlockKey(eventPayload);
            endedReasoningKeys.add(blockKey);
            reasoningBlocks.set(blockKey, eventPayload.text ?? '');
        } else if (event.type === 'session.text.delta') {
            const blockKey = buildBlockKey(eventPayload);
            if (!endedTextKeys.has(blockKey) && eventPayload.delta) {
                textBlocks.set(blockKey, (textBlocks.get(blockKey) ?? '') + eventPayload.delta);
            }
        } else if (event.type === 'session.text.ended') {
            const blockKey = buildBlockKey(eventPayload);
            endedTextKeys.add(blockKey);
            textBlocks.set(blockKey, eventPayload.text ?? '');
        } else if (event.type === 'session.step.ended') {
            if (eventPayload.finish && eventPayload.finish !== 'tool-calls') {
                lastFinish = eventPayload.finish;
            }
            if (eventPayload.tokens) {
                tokenTotals.input += eventPayload.tokens.input || 0;
                tokenTotals.output += eventPayload.tokens.output || 0;
                tokenTotals.reasoning += eventPayload.tokens.reasoning || 0;
                hasReportedTokens = true;
            }
        } else if (event.type === 'session.execution.succeeded') {
            succeeded = true;
            break;
        }
    }

    if (!succeeded) {
        throw new UpstreamError({
            status: 502,
            kind: 'upstream',
            message: 'OpenCode event stream closed before completion'
        });
    }

    return {
        text: Array.from(textBlocks.values()).filter(Boolean).join('\n'),
        reasoning: Array.from(reasoningBlocks.values()).filter(Boolean).join('\n'),
        tokens: hasReportedTokens ? tokenTotals : null,
        finish: lastFinish
    };
}

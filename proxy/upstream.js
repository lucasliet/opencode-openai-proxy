// Detects provider failures reported by the OpenCode server and turns them
// into real HTTP errors, instead of letting a request hang while OpenCode
// retries a rate limit in the background.

import { Agent, fetch as undiciFetch } from 'undici';
import { warpEnabled, switchToWarp } from './warp-client.js';

const RATE_LIMIT_RE = /rate.?limit|too.?many.?requests|\b429\b|quota|usage (limit|exceeded)|free usage|exhaust/i;

// A retry scheduled further out than this would look like a hang to the client.
const MAX_RETRY_WAIT_SECONDS = 60;

// Non-rate-limit retries (5xx, network blips) get this many OpenCode retries before we give up.
const MAX_OTHER_RETRIES = Number(process.env.UPSTREAM_MAX_RETRIES ?? 3);
// Longest wait for OpenCode to acknowledge the event stream, and to accept an abort.
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const ABORT_TIMEOUT_MS = 5_000;

// The default client times out after 300s; this is also the fallback after event EOF.
const FETCH_TIMEOUT_MS = 300_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const promptDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
const CLIENT_DISCONNECTED = Symbol('client_disconnected');

// Streaming responses start sending keepalives after this long. From then on the
// HTTP status is already out, so a later failure can only be sent as an SSE event.
export const KEEPALIVE_MS = 15_000;

export class UpstreamError extends Error {
    constructor({ status, message, retryAfter, kind }) {
        super(message);
        this.name = 'UpstreamError';
        this.status = status;
        this.retryAfter = retryAfter;
        this.kind = kind;
    }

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
 * Builds the gateway timeout returned when OpenCode does not answer in time.
 *
 * @param {string} message Human-readable timeout reason
 * @returns {UpstreamError} Timeout failure to send to the client
 */
function upstreamTimeout(message) {
    return new UpstreamError({ status: 504, kind: 'timeout', message });
}

/**
 * Builds the internal error used to unwind an abandoned non-streaming request.
 *
 * @returns {UpstreamError} Client disconnect failure
 */
function clientDisconnectError() {
    return new UpstreamError({ status: 499, kind: 'client_disconnect', message: 'Client disconnected' });
}

/**
 * Returns the session associated with an OpenCode event, if any.
 * Session lifecycle events use info.id; heartbeats have no match.
 *
 * @param {object | undefined} event OpenCode event
 * @returns {string | undefined} Session ID carried by the event
 */
function eventSessionId(event) {
    const props = event?.properties;
    if (event?.type?.startsWith('session.') && props?.info?.id) return props.info.id;
    return props?.sessionID ?? props?.part?.sessionID ?? props?.info?.sessionID;
}

/**
 * Reads the configured inactivity deadline used by non-streaming prompts.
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
 * Sends an SDK prompt request without the default absolute headers/body timeout.
 * The global Request and npm undici Request classes differ, so the body stream is forwarded.
 *
 * @param {Request} request Request created by the OpenCode SDK
 * @returns {Promise<Response>} OpenCode HTTP response
 */
function fetchPromptWithoutTimeout(request) {
    return undiciFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: request.signal,
        dispatcher: promptDispatcher,
        duplex: 'half'
    });
}

/**
 * Returns SDK options for a prompt bounded by session inactivity instead of total time.
 * With the watchdog disabled, no override is applied and the default 300s timeout remains.
 *
 * @returns {{ fetch?: (request: Request) => Promise<Response> }} SDK request options
 */
export function watchedPromptFetchOptions() {
    return configuredIdleTimeout() > 0 ? { fetch: fetchPromptWithoutTimeout } : {};
}

/** Per-request state: how many retries OpenCode reported and whether it already switched to WARP. */
export function createFailureState() {
    return { retries: 0, switched: false };
}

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

function fromApiError(error) {
    if (!error || error.name === 'MessageAbortedError') return null;
    const data = error.data || {};
    const message = data.message || error.name || 'Upstream provider error';
    const rateLimited = data.statusCode === 429 || RATE_LIMIT_RE.test(message);
    return {
        kind: rateLimited ? 'rate_limit' : 'upstream',
        status: rateLimited ? 429 : (data.statusCode >= 400 ? data.statusCode : 502),
        message,
        retryAfter: retryAfterFromHeaders(data.responseHeaders)
    };
}

/**
 * Looks at one OpenCode event. Returns a failure description, or null when the
 * event is not a failure for this session.
 */
export function detectUpstreamFailure(event, sessionId, state) {
    const props = event?.properties || {};

    if (event?.type === 'session.status' && props.sessionID === sessionId && props.status?.type === 'retry') {
        const message = props.status.message || 'Upstream provider is retrying';
        const retryAfter = props.status.next
            ? Math.max(1, Math.ceil((props.status.next - Date.now()) / 1000))
            : undefined;
        if (RATE_LIMIT_RE.test(message)) {
            return { kind: 'rate_limit', status: 429, message, retryAfter };
        }
        state.retries += 1;
        if (state.retries > MAX_OTHER_RETRIES || retryAfter > MAX_RETRY_WAIT_SECONDS) {
            return { kind: 'upstream', status: 502, message, retryAfter };
        }
        return null;
    }

    if (event?.type === 'session.error' && props.sessionID === sessionId) {
        return fromApiError(props.error);
    }

    if (event?.type === 'message.updated' && props.info?.sessionID === sessionId && props.info?.error) {
        return fromApiError(props.info.error);
    }

    return null;
}

// Prompts in flight, and how many of them are waiting on the switch to WARP.
// New prompts wait for the route decision; existing tunnels keep their original route.
let activePrompts = 0;
let recovering = 0;
let switching = null;

/**
 * Aborts an OpenCode session without letting a failed abort delay error handling.
 *
 * @param {object} client OpenCode SDK client
 * @param {string} sessionId Session to abort
 * @returns {Promise<void>} Resolves after the bounded abort attempt
 */
export function abortSession(client, sessionId) {
    return client.session
        .abort({ path: { id: sessionId }, signal: AbortSignal.timeout(ABORT_TIMEOUT_MS) })
        .then((result) => {
            if (result?.error) console.warn('Failed to abort session:', JSON.stringify(result.error));
        })
        .catch((err) => console.warn('Failed to abort session:', err.message));
}

/**
 * Creates a session with cancellation. If a late response still yields a session after
 * the client disconnects, that session is aborted before the error is propagated.
 *
 * @param {object} client OpenCode SDK client
 * @param {AbortSignal} [signal] Client disconnect signal
 * @returns {Promise<string>} New session ID
 */
export async function createSession(client, signal) {
    const completion = client.session.create({ signal }).then((result) => {
        const sessionId = result.data?.id;
        if (!sessionId) throw new Error('Failed to create session');
        return sessionId;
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
            completion.then((sessionId) => abortSession(client, sessionId)).catch(() => {});
            throw clientDisconnectError();
        }
        if (signal.aborted) {
            await abortSession(client, result);
            throw clientDisconnectError();
        }
        return result;
    } finally {
        signal.removeEventListener('abort', onDisconnect);
    }
}

/**
 * Handles a detected failure: either switches egress to WARP and returns (the caller
 * re-sends the prompt) or throws an UpstreamError.
 *
 * `fromEvent` means OpenCode reported it on the event stream and may still be retrying,
 * so the session is aborted. Local timeouts and client disconnects also leave a session
 * running and are aborted. The abort is only awaited before a switch, so it cannot delay
 * an error response.
 */
export async function recoverOrThrow(client, sessionId, failure, state, { canRetry = () => true, fromEvent = true, signal, disconnected } = {}) {
    if (signal?.aborted) {
        abortSession(client, sessionId);
        throw clientDisconnectError();
    }
    const retry = failure.kind === 'rate_limit' && warpEnabled() && !state.switched && canRetry();

    if (!retry) {
        if (fromEvent || failure.kind === 'timeout' || failure.kind === 'client_disconnect') abortSession(client, sessionId);
        throw new UpstreamError(failure);
    }

    state.switched = true;
    recovering += 1;
    try {
        const aborted = await (disconnected
            ? Promise.race([abortSession(client, sessionId), disconnected])
            : abortSession(client, sessionId));
        if (aborted === CLIENT_DISCONNECTED || signal?.aborted) throw clientDisconnectError();
        if (activePrompts > recovering) {
            console.warn('Rate limited; not switching to WARP while other requests are in flight');
        } else {
            const currentSwitch = switchToWarp(failure.retryAfter);
            switching = currentSwitch;
            const clearSwitch = () => {
                if (switching === currentSwitch) switching = null;
            };
            currentSwitch.then(clearSwitch, clearSwitch);
            const result = await (disconnected
                ? Promise.race([currentSwitch, disconnected])
                : currentSwitch);
            if (result === CLIENT_DISCONNECTED || signal?.aborted) throw clientDisconnectError();
            if (result.changed && canRetry()) {
                console.log('Rate limited; retrying through WARP');
                return;
            }
            if (!result.changed) console.warn(`Rate limited; WARP did not help (${result.reason})`);
        }
    } finally {
        recovering -= 1;
    }

    throw new UpstreamError(failure);
}

/** Sends the error as a real HTTP status when possible, or as an SSE error event mid-stream. */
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
 * Subscribes to OpenCode events and resolves once the server has answered with its
 * first event (`server.connected`), so nothing published afterwards is missed.
 * `close()` drops the connection and releases any pending read. An optional external
 * signal also releases the subscription wait.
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
        // The SDK connects lazily: nothing is sent until the first read.
        const { stream } = await client.event.subscribe({ signal: controller.signal });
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
 * Sends the prompt. The SDK resolves HTTP errors instead of throwing, so both those
 * and an error on the returned message are turned into an UpstreamError. Fetch timeouts
 * are mapped to a 504; other network errors keep their existing handling.
 */
export function sendPrompt(fire) {
    return fire().then((result) => {
        const error = result?.error;
        const failure = fromApiError(error
            ? { name: error.name, data: { statusCode: result.response?.status, ...error.data } }
            : result?.data?.info?.error);
        if (failure) throw new UpstreamError(failure);
        return result;
    }, (err) => {
        if (FETCH_TIMEOUT_CODES.has(err?.cause?.code)) {
            throw upstreamTimeout('Upstream timed out before the response was ready');
        }
        throw err;
    });
}

/**
 * Yields events until the stream ends, throwing as soon as the prompt fails.
 * Optional watchdog controls refresh on same-session events and handle EOF/disconnects.
 */
export async function* readEvents(iterator, prompt, { idle, disconnected, sessionId } = {}) {
    // Settles only on failure: a successful prompt leaves the events to finish the response.
    const failed = prompt.then(() => new Promise(() => {}));
    for (;;) {
        // A read left over from a failed attempt is reused, so its event is not lost.
        iterator.pending ??= iterator.next();
        const result = await Promise.race([
            iterator.pending,
            failed,
            ...(idle ? [idle.expired] : []),
            ...(disconnected ? [disconnected] : [])
        ]);
        iterator.pending = null;
        if (result === CLIENT_DISCONNECTED) throw clientDisconnectError();
        const { value, done } = result;
        if (done) {
            if (idle) {
                idle.fallback();
                const settled = await Promise.race([
                    prompt,
                    idle.expired,
                    ...(disconnected ? [disconnected] : [])
                ]);
                if (settled === CLIENT_DISCONNECTED) throw clientDisconnectError();
                yield { type: 'prompt.completed', properties: { result: settled } };
            }
            return;
        }
        if (idle && eventSessionId(value) === sessionId) idle.touch();
        yield value;
    }
}

/**
 * Streaming prompt with progress-based timeouts and cancellation. On a provider failure
 * it re-sends once through WARP, unless `canRetry()` says output already reached the client.
 */
export async function* streamPrompt(client, iterator, session, { fire, renew, canRetry, signal }) {
    const state = createFailureState();
    let onDisconnect;
    const disconnected = new Promise((resolve) => {
        onDisconnect = () => resolve(CLIENT_DISCONNECTED);
        if (signal?.aborted) onDisconnect();
        else signal?.addEventListener('abort', onDisconnect, { once: true });
    });
    let idle;
    let completed = false;
    let recoveryStarted = false;
    activePrompts += 1;
    try {
        for (;;) {
            recoveryStarted = false;
            const route = switching ? await Promise.race([switching, disconnected]) : null;
            if (route === CLIENT_DISCONNECTED || signal?.aborted) {
                recoveryStarted = true;
                await recoverOrThrow(client, session.id, clientDisconnectError(), state, { canRetry, fromEvent: false, signal, disconnected });
            }
            let failure = null;
            let fromEvent = true;
            idle = createIdleWatchdog(true);
            try {
                const prompt = sendPrompt(() => fire(idle.signal));
                for await (const event of readEvents(iterator, prompt, { idle, disconnected, sessionId: session.id })) {
                    failure = detectUpstreamFailure(event, session.id, state);
                    if (failure) {
                        idle.cancel();
                        break;
                    }
                    yield event;
                }
                if (!failure) {
                    idle.stop();
                    completed = true;
                    return;
                }
            } catch (err) {
                idle.cancel();
                if (!(err instanceof UpstreamError)) throw err;
                failure = err;
                fromEvent = false;
            }
            recoveryStarted = true;
            await recoverOrThrow(client, session.id, failure, state, { canRetry, fromEvent, signal, disconnected });
            await renew();
        }
    } finally {
        if (!completed) {
            idle?.cancel();
            if (signal?.aborted && !recoveryStarted) await abortSession(client, session.id);
        } else {
            idle?.stop();
        }
        signal?.removeEventListener('abort', onDisconnect);
        activePrompts -= 1;
    }
}

/**
 * Creates a per-attempt deadline refreshed by events from the same session.
 * Defaults to 60s; zero, negative, and invalid values disable it. Event EOF
 * replaces inactivity tracking with a 300s fallback for the prompt response.
 *
 * @param {boolean} eventsOpen Whether the event stream can still report progress
 * @returns {{ expired: Promise<never>, signal: AbortSignal, touch: () => void, fallback: () => void, stop: () => void, cancel: () => void }} Watchdog controls
 */
function createIdleWatchdog(eventsOpen) {
    const ms = configuredIdleTimeout();
    const controller = new AbortController();
    let timer;
    let stopped = false;
    let rejectExpired;
    const expired = new Promise((_, reject) => { rejectExpired = reject; });
    // Reject first so the client gets the 504 rather than the fetch AbortError.
    const expire = (message) => {
        rejectExpired(upstreamTimeout(message));
        controller.abort();
    };
    if (ms > 0) {
        timer = setTimeout(() => {
            expire(eventsOpen
                ? `Upstream timed out: no progress for ${ms} ms`
                : 'Upstream timed out after the event stream closed');
        }, eventsOpen ? ms : FETCH_TIMEOUT_MS);
    }
    return {
        expired,
        signal: controller.signal,
        touch: () => timer?.refresh(),
        fallback: () => {
            if (stopped) return;
            clearTimeout(timer);
            if (ms > 0) {
                timer = setTimeout(() => expire('Upstream timed out after the event stream closed'), FETCH_TIMEOUT_MS);
            }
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
 * Non-streaming prompt that does not hang: runs the prompt while watching OpenCode
 * events, and fails or switches to WARP as soon as a provider failure shows up.
 *
 * `session.id` may change when `renew()` runs before a retry.
 * `fire(signal)` sends the prompt for `session.id` and returns the SDK promise.
 */
export async function promptWithWatch(client, session, { fire, renew, canRetry, signal }) {
    const state = createFailureState();
    let events;
    try {
        events = await openEventStream(client, signal);
    } catch (err) {
        if (signal?.aborted) {
            await recoverOrThrow(client, session.id, clientDisconnectError(), state, { canRetry, fromEvent: false });
        }
        throw err;
    }
    let onDisconnect;
    const disconnected = new Promise((resolve) => {
        onDisconnect = () => resolve(CLIENT_DISCONNECTED);
        if (signal?.aborted) onDisconnect();
        else signal?.addEventListener('abort', onDisconnect, { once: true });
    });

    // One reader at a time, so a leftover read never swallows events from a retry.
    let pending = null;
    let idle;
    let eventsOpen = true;
    const watch = () => {
        pending ??= (async () => {
            for (;;) {
                const { value, done } = await events.iterator.next();
                if (done) {
                    eventsOpen = false;
                    idle.fallback();
                    return new Promise(() => {}); // stream ended: only the prompt or fallback can finish
                }
                if (eventSessionId(value) === session.id) idle.touch();
                const failure = detectUpstreamFailure(value, session.id, state);
                if (failure) throw Object.assign(new UpstreamError(failure), { fromEvent: true });
            }
        })().finally(() => { pending = null; });
        return pending;
    };

    activePrompts += 1;
    try {
        for (;;) {
            const route = switching ? await Promise.race([switching, disconnected]) : null;
            if (route === CLIENT_DISCONNECTED || signal?.aborted) {
                await recoverOrThrow(client, session.id, clientDisconnectError(), state, { canRetry, fromEvent: false, signal, disconnected });
            }
            try {
                idle = createIdleWatchdog(eventsOpen);
                const prompt = sendPrompt(() => fire(idle.signal));
                const result = await Promise.race([prompt, watch(), idle.expired, disconnected]).finally(idle.stop);
                if (result === CLIENT_DISCONNECTED) throw clientDisconnectError();
                return result;
            } catch (err) {
                idle.cancel();
                if (!(err instanceof UpstreamError)) throw err;
                await recoverOrThrow(client, session.id, err, state, { canRetry, fromEvent: Boolean(err.fromEvent), signal, disconnected });
                await renew();
            }
        }
    } finally {
        idle?.stop();
        signal?.removeEventListener('abort', onDisconnect);
        activePrompts -= 1;
        events.close();
    }
}

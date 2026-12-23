// Detects provider failures reported by the OpenCode server and turns them
// into real HTTP errors, instead of letting a request hang while OpenCode
// retries a rate limit in the background.

import { warpEnabled, switchToWarp } from './warp-client.js';

const RATE_LIMIT_RE = /rate.?limit|too.?many.?requests|\b429\b|quota|usage (limit|exceeded)|free usage|exhaust/i;

// A retry scheduled further out than this would look like a hang to the client.
const MAX_RETRY_WAIT_SECONDS = 60;

// Non-rate-limit retries (5xx, network blips) get this many OpenCode retries before we give up.
const MAX_OTHER_RETRIES = Number(process.env.UPSTREAM_MAX_RETRIES ?? 3);
// Longest wait for OpenCode to acknowledge the event stream, and to accept an abort.
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const ABORT_TIMEOUT_MS = 5_000;

// Node's fetch gives up after 300s (issue #11), so an idle deadline cannot outlive it.
const FETCH_TIMEOUT_MS = 300_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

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
 * Handles a detected failure: either switches egress to WARP and returns (the caller
 * re-sends the prompt) or throws an UpstreamError.
 *
 * `fromEvent` means OpenCode reported it on the event stream and may still be retrying,
 * so the session is aborted. Local timeouts also leave a session running and are aborted.
 * The abort is only awaited before a switch, so it cannot delay an error response.
 */
export async function recoverOrThrow(client, sessionId, failure, state, { canRetry = () => true, fromEvent = true } = {}) {
    const retry = failure.kind === 'rate_limit' && warpEnabled() && !state.switched && canRetry();
    const warn = (reason) => console.warn('Failed to abort session:', reason);
    const abort = () => client.session
        .abort({ path: { id: sessionId }, signal: AbortSignal.timeout(ABORT_TIMEOUT_MS) })
        .then((result) => { if (result?.error) warn(JSON.stringify(result.error)); })
        .catch((err) => warn(err.message));

    if (!retry) {
        if (fromEvent || failure.kind === 'timeout') abort();
        throw new UpstreamError(failure);
    }

    state.switched = true;
    recovering += 1;
    try {
        await abort();
        if (activePrompts > recovering) {
            console.warn('Rate limited; not switching to WARP while other requests are in flight');
        } else {
            switching = switchToWarp();
            const result = await switching.finally(() => { switching = null; });
            // The client may have disconnected during the switch.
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
 * `close()` drops the connection and releases any pending read.
 */
export async function openEventStream(client) {
    const controller = new AbortController();
    const close = () => controller.abort();
    let timer;

    try {
        // The SDK connects lazily: nothing is sent until the first read.
        const { stream } = await client.event.subscribe({ signal: controller.signal });
        const iterator = stream[Symbol.asyncIterator]();
        const timeout = new Promise((resolve) => {
            timer = setTimeout(resolve, SUBSCRIBE_TIMEOUT_MS, { done: true });
        });
        const first = await Promise.race([iterator.next(), timeout]);
        if (first.done) {
            throw new UpstreamError({ status: 502, kind: 'upstream', message: 'OpenCode event stream is unavailable' });
        }
        return { iterator, close };
    } catch (err) {
        close();
        throw err;
    } finally {
        clearTimeout(timer);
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

/** Yields events until the stream ends, throwing as soon as the prompt fails. */
export async function* readEvents(iterator, prompt) {
    // Settles only on failure: a successful prompt leaves the events to finish the response.
    const failed = prompt.then(() => new Promise(() => {}));
    for (;;) {
        // A read left over from a failed attempt is reused, so its event is not lost.
        iterator.pending ??= iterator.next();
        const { value, done } = await Promise.race([iterator.pending, failed]);
        iterator.pending = null;
        if (done) return;
        yield value;
    }
}

/**
 * Streaming prompt: sends it and yields OpenCode events. On a provider failure it
 * re-sends once through WARP, unless `canRetry()` says output already reached the client.
 */
export async function* streamPrompt(client, iterator, session, { fire, renew, canRetry }) {
    const state = createFailureState();
    activePrompts += 1;
    try {
        for (;;) {
            let failure = null;
            let fromEvent = true;
            if (switching) await switching;
            try {
                for await (const event of readEvents(iterator, sendPrompt(fire))) {
                    failure = detectUpstreamFailure(event, session.id, state);
                    if (failure) break;
                    yield event;
                }
                if (!failure) return;
            } catch (err) {
                if (!(err instanceof UpstreamError)) throw err;
                failure = err;
                fromEvent = false;
            }
            await recoverOrThrow(client, session.id, failure, state, { canRetry, fromEvent });
            await renew();
        }
    } finally {
        activePrompts -= 1;
    }
}

/**
 * Creates a per-attempt deadline refreshed by events from the same session.
 * Defaults to 60s; zero, negative, and invalid values disable it.
 *
 * @param {boolean} eventsOpen Whether the event stream can still report progress
 * @returns {{ expired: Promise<never>, touch: () => void, stop: () => void }} Watchdog controls
 */
function createIdleWatchdog(eventsOpen) {
    const requested = Number(process.env.UPSTREAM_IDLE_TIMEOUT_MS ?? DEFAULT_IDLE_TIMEOUT_MS);
    const ms = Number.isFinite(requested) && requested > 0
        ? Math.min(requested, FETCH_TIMEOUT_MS)
        : 0;
    let timer;
    const expired = new Promise((_, reject) => {
        if (eventsOpen && ms > 0) {
            timer = setTimeout(() => {
                reject(upstreamTimeout(`Upstream timed out: no progress for ${ms} ms`));
            }, ms);
        }
    });
    return {
        expired,
        touch: () => timer?.refresh(),
        stop: () => clearTimeout(timer)
    };
}

/**
 * Non-streaming prompt that does not hang: runs the prompt while watching OpenCode
 * events, and fails or switches to WARP as soon as a provider failure shows up.
 *
 * `session.id` may change when `renew()` runs before a retry.
 * `fire()` sends the prompt for `session.id` and returns the SDK promise.
 */
export async function promptWithWatch(client, session, { fire, renew, canRetry }) {
    const state = createFailureState();
    const events = await openEventStream(client);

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
                    idle.stop();
                    return new Promise(() => {}); // stream ended: let the prompt decide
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
            if (switching) await switching;
            try {
                idle = createIdleWatchdog(eventsOpen);
                return await Promise.race([sendPrompt(fire), watch(), idle.expired]).finally(idle.stop);
            } catch (err) {
                if (!(err instanceof UpstreamError)) throw err;
                await recoverOrThrow(client, session.id, err, state, { canRetry, fromEvent: Boolean(err.fromEvent) });
                await renew();
            }
        }
    } finally {
        idle?.stop();
        activePrompts -= 1;
        events.close();
    }
}

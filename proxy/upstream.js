// Detects provider failures reported by the OpenCode server and turns them
// into real HTTP errors, instead of letting a request hang while OpenCode
// retries a rate limit in the background.

const RATE_LIMIT_RE = /rate.?limit|too.?many.?requests|\b429\b|quota|usage (limit|exceeded)|free usage|exhaust/i;

// A retry scheduled further out than this would look like a hang to the client.
const MAX_RETRY_WAIT_SECONDS = 60;

// Non-rate-limit retries (5xx, network blips) get this many OpenCode retries before we give up.
const MAX_OTHER_RETRIES = Number(process.env.UPSTREAM_MAX_RETRIES ?? 3);
// Longest wait for OpenCode to acknowledge the event stream, and to accept an abort.
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const ABORT_TIMEOUT_MS = 5_000;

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

/** Per-request state: how many retries OpenCode reported. */
export function createFailureState() {
    return { retries: 0 };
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

/**
 * Throws an UpstreamError for the client, and stops OpenCode's own retry loop in the
 * background so a slow abort cannot delay the response.
 */
export function failUpstream(client, sessionId, failure) {
    const warn = (reason) => console.warn('Failed to abort session:', reason);
    client.session
        .abort({ path: { id: sessionId }, signal: AbortSignal.timeout(ABORT_TIMEOUT_MS) })
        .then((result) => { if (result?.error) warn(JSON.stringify(result.error)); })
        .catch((err) => warn(err.message));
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
 * and an error on the returned message are turned into an UpstreamError.
 */
export function sendPrompt(fire) {
    return fire().then((result) => {
        const error = result?.error;
        const failure = fromApiError(error
            ? { name: error.name, data: { statusCode: result.response?.status, ...error.data } }
            : result?.data?.info?.error);
        if (failure) throw new UpstreamError(failure);
        return result;
    });
}

/** Yields events until the stream ends, throwing as soon as the prompt fails. */
export async function* readEvents(iterator, prompt) {
    // Settles only on failure: a successful prompt leaves the events to finish the response.
    const failed = prompt.then(() => new Promise(() => {}));
    for (;;) {
        const { value, done } = await Promise.race([iterator.next(), failed]);
        if (done) return;
        yield value;
    }
}

/**
 * Non-streaming prompt that does not hang: runs the prompt while watching OpenCode
 * events, and fails as soon as a provider failure shows up.
 *
 * `fire()` sends the prompt for `sessionId` and returns the SDK promise.
 */
export async function promptWithWatch(client, sessionId, fire) {
    const state = createFailureState();
    const events = await openEventStream(client);

    const watch = async () => {
        for (;;) {
            const { value, done } = await events.iterator.next();
            if (done) return new Promise(() => {}); // stream ended: let the prompt decide
            const failure = detectUpstreamFailure(value, sessionId, state);
            if (failure) failUpstream(client, sessionId, failure);
        }
    };

    try {
        return await Promise.race([sendPrompt(fire), watch()]);
    } finally {
        events.close();
    }
}

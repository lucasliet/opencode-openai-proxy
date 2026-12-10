// Detects provider failures reported by the OpenCode server and turns them
// into real HTTP errors, instead of letting a request hang while OpenCode
// retries a rate limit in the background.

const RATE_LIMIT_RE = /rate.?limit|too.?many.?requests|\b429\b|quota|usage (limit|exceeded)|free usage|exhaust/i;

// A retry scheduled further out than this would look like a hang to the client.
const MAX_RETRY_WAIT_SECONDS = 60;

// Non-rate-limit retries (5xx, network blips) get this many OpenCode retries before we give up.
const MAX_OTHER_RETRIES = Number(process.env.UPSTREAM_MAX_RETRIES ?? 3);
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
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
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

/** Stops OpenCode's own retry loop, then throws an UpstreamError for the client. */
export async function failUpstream(client, sessionId, failure) {
    try {
        await client.session.abort({ path: { id: sessionId } });
    } catch (err) {
        console.warn('Failed to abort session:', err.message);
    }
    throw new UpstreamError(failure);
}

/** Sends the error as a real HTTP status when possible, or as an SSE error event mid-stream. */
export function sendUpstreamError(res, error, { sse } = {}) {
    if (res.destroyed) return;
    if (!res.headersSent) {
        if (error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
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
 * Non-streaming prompt that does not hang: runs the prompt while watching OpenCode
 * events, and fails as soon as a provider failure shows up.
 *
 * `fire()` sends the prompt for `sessionId` and returns the SDK promise.
 */
export async function promptWithWatch(client, sessionId, fire) {
    const state = createFailureState();
    const sub = await client.event.subscribe();
    const iterator = sub.stream[Symbol.asyncIterator]();

    const nextFailure = async () => {
        for (;;) {
            const { value, done } = await iterator.next();
            if (done) return new Promise(() => {}); // stream ended: let the prompt decide
            const failure = detectUpstreamFailure(value, sessionId, state);
            if (failure) return failure;
        }
    };

    try {
        // Start reading events before sending, so an early failure is not missed.
        const failed = nextFailure().then((failure) => ({ failure }));
        failed.catch(() => {}); // may reject after the prompt already won
        const prompt = fire().then((result) => ({ result }));
        const outcome = await Promise.race([prompt, failed]);
        if (outcome.failure) {
            prompt.catch(() => {}); // the aborted prompt may reject; ignore it
            await failUpstream(client, sessionId, outcome.failure);
        }
        const failure = fromApiError(outcome.result.data?.info?.error);
        if (failure) await failUpstream(client, sessionId, failure);
        return outcome.result;
    } finally {
        try { await iterator.return?.(); } catch { /* stream already closed */ }
    }
}

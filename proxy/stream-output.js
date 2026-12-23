/**
 * @typedef {{ kind: 'text' | 'reasoning', text: string } | { kind: 'done', finish?: string }} StreamAction
 */

const CONTINUING_FINISHES = new Set(['tool-calls', 'unknown']);

/**
 * Returns a concise, single-line tool label without exposing raw input or output.
 *
 * @param {unknown} value Tool title or error
 * @returns {string} Sanitized label
 */
function toolLabel(value) {
    if (typeof value !== 'string') return '';
    const label = value.replace(/\s+/g, ' ').trim();
    return label.length > 160 ? `${label.slice(0, 157)}...` : label;
}

/**
 * Converts an OpenCode tool snapshot into a status update for the reasoning stream.
 *
 * @param {object} part OpenCode tool part
 * @returns {string} Formatted tool update
 */
function formatToolUpdate(part) {
    const state = part.state || {};
    const status = state.status === 'error' ? 'failed' : (state.status || 'pending');
    const detail = toolLabel(state.title || state.error);
    return `\n[tool: ${part.tool}] ${status}${detail ? `: ${detail}` : ''}\n`;
}

/**
 * Normalizes legacy and current OpenCode events into incremental output actions.
 * The session object is read dynamically so a WARP renewal resets the tracker.
 *
 * @param {{ id: string }} session Current OpenCode session
 * @returns {{ consume: (event: object) => StreamAction[] }} Event consumer
 */
export function createStreamOutput(session) {
    let sessionId = session.id;
    const roles = new Map();
    const parts = new Map();
    const toolStatuses = new Map();

    /**
     * Clears state belonging to a previous WARP attempt.
     *
     * @returns {void}
     */
    function resetIfRenewed() {
        if (session.id === sessionId) return;
        sessionId = session.id;
        roles.clear();
        parts.clear();
        toolStatuses.clear();
    }

    /**
     * Returns whether a part belongs to the current assistant conversation.
     *
     * @param {object} part OpenCode part
     * @returns {boolean} True when the part should be forwarded
     */
    function shouldForward(part) {
        if (part.sessionID !== sessionId || roles.get(part.messageID) === 'user') return false;
        return !(part.type === 'text' && part.synthetic);
    }

    /**
     * Emits a tool update only when its lifecycle status changes.
     *
     * @param {object} part OpenCode tool part
     * @returns {StreamAction[]} Tool action, if new
     */
    function consumeTool(part) {
        const status = part.state?.status || 'pending';
        if (toolStatuses.get(part.id) === status) return [];
        toolStatuses.set(part.id, status);
        return [{ kind: 'reasoning', text: formatToolUpdate(part) }];
    }

    /**
     * Consumes a cumulative or legacy part update without repeating prior text.
     *
     * @param {object} part OpenCode text or reasoning part
     * @param {string | undefined} delta Legacy inline delta
     * @returns {StreamAction[]} Incremental output action, if any
     */
    function consumePart(part, delta) {
        if (!shouldForward(part) || !['text', 'reasoning'].includes(part.type)) return [];
        if (part.type === 'reasoning' || part.type === 'tool') roles.set(part.messageID, 'assistant');
        const previous = parts.get(part.id)?.text || '';
        let text = '';
        if (delta) {
            text = delta;
            parts.set(part.id, {
                type: part.type,
                text: typeof part.text === 'string'
                    && part.text.startsWith(previous)
                    && part.text.length >= previous.length + delta.length
                    ? part.text
                    : previous + delta
            });
        } else if (typeof part.text === 'string') {
            text = part.text.startsWith(previous) ? part.text.slice(previous.length) : '';
            parts.set(part.id, { type: part.type, text: part.text });
        }
        return text ? [{ kind: part.type, text }] : [];
    }

    /**
     * Consumes a current incremental event using the part type learned from its snapshot.
     *
     * @param {object} properties OpenCode message.part.delta properties
     * @returns {StreamAction[]} Incremental output action, if known
     */
    function consumeDelta(properties) {
        if (properties.sessionID !== sessionId || properties.field !== 'text' || !properties.delta) return [];
        if (roles.get(properties.messageID) === 'user') return [];
        const part = parts.get(properties.partID);
        if (!part || !['text', 'reasoning'].includes(part.type)) return [];
        part.text += properties.delta;
        return [{ kind: part.type, text: properties.delta }];
    }

    /**
     * Completes a response from the fulfilled prompt after the event stream reaches EOF.
     * Already streamed snapshots are reused, so only missing suffixes are emitted.
     *
     * @param {object | undefined} result Fulfilled SDK prompt result
     * @returns {StreamAction[]} Remaining output and terminal action
     */
    function consumePromptCompletion(result) {
        const actions = [];
        for (const part of result?.data?.parts || []) {
            if (part.type === 'tool' && shouldForward(part)) actions.push(...consumeTool(part));
            else actions.push(...consumePart(part, undefined));
        }
        actions.push({ kind: 'done', finish: result?.data?.info?.finish || 'stop' });
        return actions;
    }

    return {
        /**
         * Converts one OpenCode event into zero or more output actions.
         *
         * @param {object} event OpenCode event
         * @returns {StreamAction[]} Actions in emission order
         */
        consume(event) {
            resetIfRenewed();
            const properties = event?.properties || {};
            if (event?.type === 'prompt.completed') return consumePromptCompletion(properties.result);
            if (event?.type === 'message.updated') {
                const info = properties.info;
                if (!info || info.sessionID !== sessionId) return [];
                roles.set(info.id, info.role);
                const finished = info.role !== 'user' && info.finish && !CONTINUING_FINISHES.has(info.finish);
                return finished ? [{ kind: 'done', finish: info.finish }] : [];
            }
            if (event?.type === 'message.part.updated') {
                const part = properties.part;
                if (!part || part.sessionID !== sessionId) return [];
                if (part.type === 'tool' && shouldForward(part)) return consumeTool(part);
                return consumePart(part, properties.delta);
            }
            if (event?.type === 'message.part.delta') return consumeDelta(properties);
            if (event?.type === 'message.part.removed') {
                if (properties.sessionID === sessionId) {
                    parts.delete(properties.partID);
                    toolStatuses.delete(properties.partID);
                }
            }
            return [];
        }
    };
}

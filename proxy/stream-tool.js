const TOOL_STATUS = {
    'session.tool.input.started': 'pending',
    'session.tool.called': 'running',
    'session.tool.success': 'completed',
    'session.tool.failed': 'failed'
};

/**
 * Returns a short single-line label without exposing raw tool input or output bodies.
 *
 * @param {unknown} value Tool error message
 * @returns {string} Sanitized label
 */
function errorLabel(value) {
    if (typeof value !== 'string') return '';
    const label = value.replace(/\s+/g, ' ').trim();
    return label.length > 160 ? `${label.slice(0, 157)}...` : label;
}

/**
 * Tracks v2 tool lifecycle events and emits concise updates for the reasoning stream.
 *
 * @returns {{ consume: (event: object) => string | null, reset: () => void }} Tool event consumer
 */
export function createToolStream() {
    const names = new Map();
    const statuses = new Map();

    return {
        /**
         * Converts a tool event into one new status update, or null when irrelevant/duplicate.
         *
         * @param {object} event OpenCode v2 event
         * @returns {string | null} Formatted tool update
         */
        consume(event) {
            const status = TOOL_STATUS[event?.type];
            if (!status) return null;
            const data = event.data || {};
            if (!data.id) return null;
            if (data.name) names.set(data.id, data.name);
            if (statuses.get(data.id) === status) return null;
            statuses.set(data.id, status);

            const name = names.get(data.id) || data.id;
            const error = status === 'failed' ? errorLabel(data.error?.message) : '';
            return `\n[tool: ${name}] ${status}${error ? `: ${error}` : ''}\n`;
        },

        /**
         * Clears lifecycle state before replaying a turn in a fresh WARP session.
         *
         * @returns {void}
         */
        reset() {
            names.clear();
            statuses.clear();
        }
    };
}

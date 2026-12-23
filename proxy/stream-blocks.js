/**
 * Tracks cumulative text/reasoning blocks and returns only suffixes not already streamed.
 *
 * @returns {{ append: (type: string, payload: object) => string, finish: (type: string, payload: object) => string, reset: () => void }} Snapshot tracker
 */
export function createBlockTracker() {
    const blocks = new Map();

    /**
     * Returns a stable key for one text or reasoning block.
     *
     * @param {string} type Block type
     * @param {object} payload Event payload
     * @returns {string} Block key
     */
    function key(type, payload) {
        return `${type}:${payload.assistantMessageID ?? ''}:${payload.ordinal ?? 0}`;
    }

    return {
        /**
         * Records an incremental delta and returns it for immediate streaming.
         *
         * @param {string} type Block type
         * @param {object} payload Event payload
         * @returns {string} Delta text
         */
        append(type, payload) {
            const blockKey = key(type, payload);
            const delta = payload.delta || '';
            blocks.set(blockKey, (blocks.get(blockKey) || '') + delta);
            return delta;
        },

        /**
         * Returns only the suffix missing from a final snapshot.
         *
         * @param {string} type Block type
         * @param {object} payload Event payload
         * @returns {string} Missing suffix, or empty when already emitted/rewritten
         */
        finish(type, payload) {
            const blockKey = key(type, payload);
            const previous = blocks.get(blockKey) || '';
            const finalText = payload.text || '';
            blocks.set(blockKey, finalText);
            return finalText.startsWith(previous) ? finalText.slice(previous.length) : '';
        },

        /**
         * Clears state before replaying in a new WARP session.
         *
         * @returns {void}
         */
        reset() {
            blocks.clear();
        }
    };
}

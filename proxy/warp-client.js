// Proxy-side client for warpd (see warpd.js). Opt-in: nothing here runs unless WARP_ENABLED=true.
// Only helps with per-IP limits, and may be against your provider's terms.

const CONTROL_URL = () => `http://127.0.0.1:${process.env.WARPD_CONTROL_PORT || 4099}`;

export function warpEnabled() {
    return process.env.WARP_ENABLED === 'true';
}

/**
 * Asks warpd to move egress to WARP. `resetAfter` is the seconds until the rate limit
 * resets, when known. Never throws: returns { changed, oldIp, newIp, reason }.
 */
export async function switchToWarp(resetAfter) {
    try {
        const query = resetAfter ? `?resetAfter=${resetAfter}` : '';
        const res = await fetch(`${CONTROL_URL()}/switch${query}`, {
            method: 'POST',
            signal: AbortSignal.timeout(60_000)
        });
        return await res.json();
    } catch (err) {
        return { changed: false, reason: `warpd unreachable: ${err.message}` };
    }
}

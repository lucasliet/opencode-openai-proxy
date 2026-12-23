// warpd: optional in-container WARP egress. Started by entrypoint.sh when WARP_ENABLED=true.
//
//   OpenCode --HTTPS_PROXY--> forwarder (127.0.0.1:4098) --direct--> provider
//                                                        \--WARP---> wireproxy (127.0.0.1:40000) --> provider
//
// Traffic goes through WARP from the first request, falling back to direct if WARP is
// unavailable. On a rate limit it rotates to a fresh anonymous WARP identity (registered
// with wgcf, no email or login) after checking that the IP really differs.
// Only OpenCode's HTTPS traffic uses this.

import http from 'http';
import net from 'net';
import fs from 'fs';
import path from 'path';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);

const FORWARD_PORT = Number(process.env.WARPD_FORWARD_PORT || 4098);
const CONTROL_PORT = Number(process.env.WARPD_CONTROL_PORT || 4099);
const WIREPROXY_PORT = 40000;
const DIR = process.env.WARP_DIR || '/tmp/warp';
const PID_FILE = path.join(DIR, 'wireproxy.pid');
// A literal address: through a proxy, the proxy would resolve a host name and pick the IP family.
const TRACE_URL = 'https://1.1.1.1/cdn-cgi/trace';
const JUST_SWITCHED_MS = 15_000;
const FAILED_COOLDOWN_MS = 60_000;

let onWarp = false;
let wireproxy = null;
let inflight = null;
let switchedAt = 0;
let failure = { at: 0, result: null };
const directTunnels = new Set();

fs.mkdirSync(DIR, { recursive: true });

// ---------------------------------------------------------------- forwarder

/** Tie both socket lifetimes together, including during the CONNECT handshake. */
function track(client, upstream) {
    client.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
}

function pipeTunnel(client, upstream, head) {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
}

function connectDirect(target, client, head) {
    const [host, port] = splitTarget(target);
    const upstream = net.connect(port, host, () => pipeTunnel(client, upstream, head));
    track(client, upstream);
    directTunnels.add(upstream);
    upstream.once('close', () => directTunnels.delete(upstream));
    upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
}

function connectViaWarp(target, client, head) {
    const upstream = net.connect(WIREPROXY_PORT, '127.0.0.1', () => {
        upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    track(client, upstream);
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        upstream.off('data', onData);
        const statusLine = buf.subarray(0, buf.indexOf('\r\n')).toString();
        if (!/ 200/.test(statusLine)) {
            client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            upstream.destroy();
            return;
        }
        pipeTunnel(client, upstream, head);
        const rest = buf.subarray(end + 4);
        if (rest.length) client.write(rest);
    };
    upstream.on('data', onData);
    upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
}

function splitTarget(target) {
    const i = target.lastIndexOf(':');
    return [target.slice(0, i), Number(target.slice(i + 1)) || 443];
}

const forwarder = http.createServer((req, res) => {
    res.writeHead(501, { 'Content-Type': 'text/plain' });
    res.end('warpd forwards CONNECT (HTTPS) only\n');
});
forwarder.on('connect', async (req, client, head) => {
    const onError = () => client.destroy();
    client.on('error', onError);
    // Hold new tunnels until the current switch finishes so the first request already uses WARP.
    if (inflight) await inflight;
    if (client.destroyed) return;
    if (process.env.WARPD_DEBUG) console.log(`warpd: CONNECT ${req.url} (${onWarp ? 'warp' : 'direct'})`);
    client.off('error', onError);
    (onWarp ? connectViaWarp : connectDirect)(req.url, client, head);
});

// ------------------------------------------------------------- WARP identity

async function egressIp(viaWarp) {
    const args = ['-s', '-m', '10'];
    if (viaWarp) args.push('-x', `http://127.0.0.1:${WIREPROXY_PORT}`);
    args.push(TRACE_URL);
    try {
        const { stdout } = await run('curl', args);
        return /^ip=(.+)$/m.exec(stdout)?.[1] ?? null;
    } catch {
        return null;
    }
}

function waitForPort(port, timeoutMs, proc) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const attempt = () => {
            if (proc.exitCode !== null || proc.signalCode !== null) return reject(new Error('wireproxy exited'));
            const s = net.connect(port, '127.0.0.1');
            s.once('connect', () => { s.destroy(); resolve(); });
            s.once('error', () => {
                s.destroy();
                if (Date.now() > deadline) reject(new Error('wireproxy did not start'));
                else setTimeout(attempt, 250);
            });
        };
        attempt();
    });
}

/** Registers a new identity and starts wireproxy with it. The key files are removed once it is up. */
async function startWireproxy() {
    const dir = fs.mkdtempSync(path.join(DIR, 'id-'));
    try {
        await run('wgcf', ['register', '--accept-tos'], { cwd: dir, timeout: 15_000 });
        await run('wgcf', ['generate'], { cwd: dir, timeout: 10_000 });
        const profile = fs.readFileSync(path.join(dir, 'wgcf-profile.conf'), 'utf8');
        const confPath = path.join(dir, 'wireproxy.conf');
        fs.writeFileSync(confPath, `${profile}\n[http]\nBindAddress = 127.0.0.1:${WIREPROXY_PORT}\n`, { mode: 0o600 });

        const proc = spawn('wireproxy', ['-s', '-c', confPath], { stdio: ['ignore', 'inherit', 'inherit'] });
        wireproxy = proc;
        proc.on('error', (err) => console.warn('wireproxy failed:', err.message));
        proc.on('exit', () => {
            if (wireproxy !== proc) return;
            wireproxy = null;
            if (onWarp) {
                console.warn('wireproxy exited; falling back to direct egress');
                onWarp = false;
            }
        });
        if (proc.pid) fs.writeFileSync(PID_FILE, String(proc.pid));
        await waitForPort(WIREPROXY_PORT, 10_000, proc);
        return proc;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Stops wireproxy and waits until it is gone, so its port is free again. */
function stopWireproxy() {
    const proc = wireproxy;
    wireproxy = null;
    if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
        const force = setTimeout(() => proc.kill('SIGKILL'), 3000);
        proc.once('exit', () => { clearTimeout(force); resolve(); });
        proc.kill();
    });
}

/** A wireproxy left behind by a crashed warpd would still hold the port. */
function killLeftover() {
    try {
        const pid = Number(fs.readFileSync(PID_FILE, 'utf8'));
        if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'wireproxy') process.kill(pid, 'SIGKILL');
    } catch { /* nothing left over */ }
}

async function doSwitch() {
    const wasDirect = !onWarp;
    const oldIp = await egressIp(onWarp);
    if (!oldIp && !onWarp) return { changed: false, reason: 'could not read the current IP' };

    let reason;
    try {
        await stopWireproxy();
        const proc = await startWireproxy();
        const newIp = await egressIp(true);
        // The identity only counts if its process is still the one listening after the probe.
        const alive = wireproxy === proc && proc.exitCode === null && proc.signalCode === null;
        if (alive && newIp && newIp !== oldIp) {
            onWarp = true;
            if (wasDirect) {
                // Idle direct connections in OpenCode's pool would keep bypassing WARP.
                for (const socket of directTunnels) socket.destroy();
                directTunnels.clear();
            }
            console.log(`warpd: egress IP ${oldIp} -> ${newIp}`);
            return { changed: true, oldIp, newIp };
        }
        reason = !alive ? 'wireproxy exited during the switch'
            : newIp ? 'WARP gave the same IP'
            : 'no egress through WARP';
    } catch (err) {
        reason = err.message;
    }
    await stopWireproxy();
    onWarp = false;
    return { changed: false, oldIp, reason };
}

function switchToWarp({ startup = false } = {}) {
    if (inflight) return inflight;
    if (!startup && onWarp && Date.now() - switchedAt < JUST_SWITCHED_MS) {
        // A request sent just before a rate-limit rotation is worth retrying on the new identity.
        return Promise.resolve({ changed: true, reason: 'already on WARP' });
    }
    // Back off after a failure so registrations are not hammered.
    if (failure.result && Date.now() - failure.at < FAILED_COOLDOWN_MS) return Promise.resolve(failure.result);

    inflight = doSwitch()
        .catch((err) => ({ changed: false, reason: err.message }))
        .then((result) => {
            // Only a rate-limit rotation opens the grace window; the startup switch must not.
            if (result.changed && !startup) switchedAt = Date.now();
            failure = { at: Date.now(), result: result.changed ? null : result };
            return result;
        })
        .finally(() => { inflight = null; });
    return inflight;
}

// ------------------------------------------------------------------ control

const control = http.createServer(async (req, res) => {
    const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    const [route] = req.url.split('?');
    if (req.method === 'GET' && route === '/status') {
        return send(200, { mode: onWarp ? 'warp' : 'direct', switching: Boolean(inflight) });
    }
    if (req.method === 'POST' && route === '/switch') {
        return send(200, await switchToWarp());
    }
    send(404, { error: 'not found' });
});

for (const bin of ['wgcf', 'wireproxy', 'curl']) {
    try {
        await run('which', [bin]);
    } catch {
        console.error(`warpd: "${bin}" not found on PATH; WARP unavailable`);
        process.exit(1);
    }
}

killLeftover();
forwarder.listen(FORWARD_PORT, '127.0.0.1', () => console.log(`warpd forwarder on 127.0.0.1:${FORWARD_PORT} (WARP mode)`));
control.listen(CONTROL_PORT, '127.0.0.1', () => console.log(`warpd control on 127.0.0.1:${CONTROL_PORT}`));
switchToWarp({ startup: true }).then((result) => {
    if (!result.changed) console.warn(`warpd: WARP unavailable at startup (${result.reason}); using direct egress`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { wireproxy?.kill(); process.exit(0); });
}

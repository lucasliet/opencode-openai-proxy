import { jest } from '@jest/globals';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const host = '127.0.0.1';
const servers = [];
const clients = [];
const warpSockets = [];
const children = [];

let directIp = '192.0.2.1';
let warpIps = ['192.0.2.2'];
let generatedCount = 0;
let currentWarpIp = '192.0.2.2';
let registerGate = null;
let registerCalls = 0;
let spawnCount = 0;
let currentChild = null;
let killOnNextWarpProbe = false;

/** Create an independent fake wireproxy process whose death closes its own tunnels. */
function makeChild() {
    const proc = Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        pid: 1000 + (++spawnCount)
    });
    proc.kill = jest.fn((signal = 'SIGTERM') => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        proc.signalCode = signal;
        for (const socket of warpSockets.splice(0)) socket.destroy();
        setImmediate(() => {
            proc.exitCode = signal === 'SIGTERM' ? 0 : 1;
            proc.emit('exit', proc.exitCode, signal);
        });
    });
    children.push(proc);
    currentChild = proc;
    return proc;
}

const execFile = jest.fn();
execFile[promisify.custom] = async (bin, args, options) => {
    if (bin === 'wgcf' && args.includes('register')) {
        registerCalls += 1;
        if (registerGate === 'fail') throw new Error('register failed');
        if (registerGate) await registerGate;
    }
    if (bin === 'wgcf' && args.includes('generate')) {
        currentWarpIp = warpIps[Math.min(generatedCount++, warpIps.length - 1)];
        fs.writeFileSync(path.join(options.cwd, 'wgcf-profile.conf'), '');
    }
    if (args.includes('-x')) {
        if (killOnNextWarpProbe) {
            killOnNextWarpProbe = false;
            currentChild?.kill();
        }
        return { stdout: `ip=${currentWarpIp}` };
    }
    return { stdout: `ip=${directIp}` };
};
jest.unstable_mockModule('child_process', () => ({ execFile, spawn: () => makeChild() }));

/** Start a loopback server and return its assigned port. */
async function listen(server) {
    servers.push(server);
    server.listen(0, host);
    await once(server, 'listening');
    return server.address().port;
}

/** Open a client socket and send a CONNECT without waiting for the forwarder response. */
function rawConnect(port, target) {
    const socket = net.connect(port, host);
    socket.on('error', () => {});
    clients.push(socket);
    socket.write(`CONNECT ${host}:${target} HTTP/1.1\r\nHost: ${host}:${target}\r\n\r\n`);
    return socket;
}

/** Open a CONNECT tunnel through the forwarder to the local echo server. */
async function tunnel(port, target) {
    const socket = rawConnect(port, target);
    const [response] = await once(socket, 'data');
    expect(response.toString()).toContain('200 Connection Established');
    return socket;
}

/** Return the response to one message on an existing tunnel. */
async function echo(socket) {
    expect(socket.destroyed).toBe(false);
    socket.write('ping');
    const [reply] = await once(socket, 'data');
    return reply.toString();
}

/** Boot a fresh warpd instance with loopback direct and WARP echo servers. */
async function startWarpd() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warpd-test-'));
    const original = process.env;
    process.env = { ...original, WARP_DIR: directory, WARPD_FORWARD_PORT: '0', WARPD_CONTROL_PORT: '0' };
    const directPort = await listen(net.createServer(socket => socket.pipe(socket)));
    const warp = http.createServer();
    warp.on('connect', (_, socket) => {
        warpSockets.push(socket);
        socket.once('close', () => {
            const i = warpSockets.indexOf(socket);
            if (i >= 0) warpSockets.splice(i, 1);
        });
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.on('data', chunk => socket.write(`warp:${chunk}`));
        socket.on('end', () => socket.end());
    });
    const warpPort = await listen(warp);
    const connect = net.connect;
    jest.spyOn(net, 'connect').mockImplementation((port, ...args) =>
        connect(port === 40000 ? warpPort : port, ...args));
    const createServer = http.createServer;
    jest.spyOn(http, 'createServer').mockImplementation((...args) => {
        const server = createServer(...args);
        servers.push(server);
        return server;
    });
    const listeners = ['SIGTERM', 'SIGINT'].map(signal => [signal, process.listeners(signal)]);
    jest.resetModules();
    await import('../warpd.js');
    const [forwarder, control] = servers.slice(-2);
    await Promise.all([forwarder, control].map(server => server.listening || once(server, 'listening')));
    const base = `http://${host}:${control.address().port}`;
    return {
        forwarder,
        directPort,
        open: () => tunnel(forwarder.address().port, directPort),
        rawOpen: () => rawConnect(forwarder.address().port, directPort),
        status: async () => (await fetch(`${base}/status`)).json(),
        switchWarp: async () => (await fetch(`${base}/switch`, { method: 'POST' })).json(),
        async cleanup() {
            for (const socket of clients.splice(0)) socket.destroy();
            for (const server of servers.splice(0)) server.close();
            for (const [signal, previous] of listeners) {
                for (const fn of process.listeners(signal)) if (!previous.includes(fn)) process.off(signal, fn);
            }
            jest.restoreAllMocks();
            process.env = original;
            fs.rmSync(directory, { recursive: true, force: true });
        }
    };
}

beforeEach(() => {
    directIp = '192.0.2.1';
    warpIps = ['192.0.2.2'];
    generatedCount = 0;
    currentWarpIp = '192.0.2.2';
    registerGate = null;
    registerCalls = 0;
    spawnCount = 0;
    currentChild = null;
    killOnNextWarpProbe = false;
    children.length = 0;
    warpSockets.length = 0;
});

test('starts in WARP mode and holds the first CONNECT until WARP is ready, without a rate limit', async () => {
    let release;
    registerGate = new Promise((resolve) => { release = resolve; });
    const ctx = await startWarpd();
    try {
        expect(await ctx.status()).toEqual({ mode: 'direct', switching: true });

        const received = once(ctx.forwarder, 'connect');
        let connected = false;
        const pending = ctx.open().then((socket) => { connected = true; return socket; });
        await received;
        expect(connected).toBe(false);

        release();
        registerGate = null;
        const first = await pending;
        expect(await echo(first)).toBe('warp:ping');
        expect(await ctx.status()).toEqual({ mode: 'warp', switching: false });
    } finally {
        await ctx.cleanup();
    }
});

test('survives a client disconnect while the first CONNECT waits for WARP', async () => {
    let release;
    registerGate = new Promise((resolve) => { release = resolve; });
    const ctx = await startWarpd();
    try {
        const received = once(ctx.forwarder, 'connect');
        const socket = ctx.rawOpen();
        await received;
        socket.resetAndDestroy();

        release();
        registerGate = null;
        expect(await echo(await ctx.open())).toBe('warp:ping');
        expect(await ctx.status()).toEqual({ mode: 'warp', switching: false });
    } finally {
        await ctx.cleanup();
    }
});

test('rotates on the first rate limit after startup, then applies the grace window', async () => {
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    warpIps = ['192.0.2.2', '192.0.2.3', '192.0.2.4'];
    const ctx = await startWarpd();
    try {
        expect(await echo(await ctx.open())).toBe('warp:ping');

        expect(await ctx.switchWarp()).toEqual({ changed: true, oldIp: '192.0.2.2', newIp: '192.0.2.3' });
        expect(await ctx.switchWarp()).toEqual({ changed: true, reason: 'already on WARP' });

        now += 16_000;
        expect(await ctx.switchWarp()).toEqual({ changed: true, oldIp: '192.0.2.3', newIp: '192.0.2.4' });
        expect(await ctx.status()).toEqual({ mode: 'warp', switching: false });
        expect(await echo(await ctx.open())).toBe('warp:ping');
    } finally {
        await ctx.cleanup();
    }
});

test('shares one registration between concurrent /switch calls', async () => {
    warpIps = ['192.0.2.2', '192.0.2.3'];
    const ctx = await startWarpd();
    try {
        await ctx.open();
        let release;
        registerGate = new Promise((resolve) => { release = resolve; });
        const before = registerCalls;

        const first = ctx.switchWarp();
        const second = ctx.switchWarp();
        release();
        registerGate = null;
        const [a, b] = await Promise.all([first, second]);

        expect(a).toEqual(b);
        expect(a.changed).toBe(true);
        expect(registerCalls - before).toBe(1);
    } finally {
        await ctx.cleanup();
    }
});

test('does not confirm WARP when wireproxy exits during the IP probe', async () => {
    killOnNextWarpProbe = true;
    const ctx = await startWarpd();
    try {
        const first = await ctx.open();
        expect(await echo(first)).toBe('ping');
        expect(await ctx.status()).toEqual({ mode: 'direct', switching: false });
    } finally {
        await ctx.cleanup();
    }
});

test('closes pooled direct tunnels once WARP recovers', async () => {
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    registerGate = 'fail';
    const ctx = await startWarpd();
    try {
        const direct = await ctx.open();
        expect(await echo(direct)).toBe('ping');
        expect(await ctx.status()).toEqual({ mode: 'direct', switching: false });

        now += 61_000;
        registerGate = null;
        const closed = once(direct, 'close');
        expect((await ctx.switchWarp()).changed).toBe(true);
        await closed;
        expect(await echo(await ctx.open())).toBe('warp:ping');
    } finally {
        await ctx.cleanup();
    }
});

test('falls back to direct egress when WARP cannot start', async () => {
    registerGate = 'fail';
    const ctx = await startWarpd();
    try {
        const first = await ctx.open();
        expect(await echo(first)).toBe('ping');
        expect(await ctx.status()).toEqual({ mode: 'direct', switching: false });
    } finally {
        await ctx.cleanup();
    }
});

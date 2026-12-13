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
const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, pid: 1 });
child.kill = jest.fn(() => child.emit('exit'));
const execFile = jest.fn();
execFile[promisify.custom] = async (bin, args, options) => {
    if (bin === 'wgcf' && args.includes('generate')) {
        fs.writeFileSync(path.join(options.cwd, 'wgcf-profile.conf'), '');
    }
    return { stdout: args.includes('-x') ? 'ip=192.0.2.2' : 'ip=192.0.2.1' };
};
jest.unstable_mockModule('child_process', () => ({ execFile, spawn: () => child }));

/** Start a loopback server and return its assigned port. */
async function listen(server) {
    servers.push(server);
    server.listen(0, host);
    await once(server, 'listening');
    return server.address().port;
}

/** Open a CONNECT tunnel through the forwarder to the local echo server. */
async function tunnel(port, target) {
    const socket = net.connect(port, host);
    clients.push(socket);
    socket.write(`CONNECT ${host}:${target} HTTP/1.1\r\nHost: ${host}:${target}\r\n\r\n`);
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

test('keeps direct and WARP tunnels alive across route changes until the last WARP client closes', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warpd-test-'));
    const original = process.env;
    process.env = { ...original, WARP_DIR: directory, WARPD_FORWARD_PORT: '0', WARPD_CONTROL_PORT: '0' };
    const directPort = await listen(net.createServer(socket => socket.pipe(socket)));
    const warp = http.createServer();
    warp.on('connect', (_, socket) => {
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
    const timeout = global.setTimeout;
    let reset;
    jest.spyOn(global, 'setTimeout').mockImplementation((callback, ms, ...args) => {
        if (ms !== 60_000) return timeout(callback, ms, ...args);
        reset = callback;
    });
    const listeners = ['SIGTERM', 'SIGINT'].map(signal => [signal, process.listeners(signal)]);
    try {
        await import('../warpd.js');
        const [forwarder, control] = servers.slice(-2);
        await Promise.all([forwarder, control].map(server => server.listening || once(server, 'listening')));
        const open = () => tunnel(forwarder.address().port, directPort);
        const change = async () => (await fetch(`http://${host}:${control.address().port}/switch?resetAfter=60`, {
            method: 'POST'
        })).json();
        const native = await open();
        expect((await change()).changed).toBe(true);
        const first = await open();
        const second = await open();
        expect(await echo(native)).toBe('ping');
        expect(await echo(first)).toBe('warp:ping');

        reset();
        first.destroy();
        expect(await echo(await open())).toBe('ping');
        expect((await change()).changed).toBe(false);
        expect(child.kill).not.toHaveBeenCalled();
        expect(await echo(second)).toBe('warp:ping');
        const stopped = once(child, 'exit');
        second.destroy();
        await stopped;
        expect(await echo(native)).toBe('ping');
    } finally {
        for (const socket of clients) socket.destroy();
        for (const server of servers) server.close();
        for (const [signal, previous] of listeners) {
            for (const fn of process.listeners(signal)) if (!previous.includes(fn)) process.off(signal, fn);
        }
        jest.restoreAllMocks();
        process.env = original;
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

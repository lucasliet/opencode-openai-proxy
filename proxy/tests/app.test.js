import request from 'supertest';
import { jest } from '@jest/globals';

// Define mock before importing the app
jest.unstable_mockModule('axios', () => ({
    default: {
        get: jest.fn(async () => ({
            data: Buffer.from('fake-image-data'),
            headers: { 'content-type': 'image/png' }
        }))
    }
}));

jest.unstable_mockModule('../warp-client.js', () => ({
    warpEnabled: jest.fn(() => false),
    switchToWarp: jest.fn(async () => ({ changed: false, reason: 'mock' }))
}));

jest.unstable_mockModule('@opencode-ai/sdk', () => {
    const client = {
        config: {
            providers: jest.fn(async () => ({
                data: {
                    providers: [
                        {
                            id: 'opencode',
                            models: {
                                'big-pickle': { id: 'big-pickle' }
                            }
                        }
                    ]
                }
            })),
            update: jest.fn(async () => ({}))
        },
        session: {
            abort: jest.fn(async () => ({})),
            create: jest.fn(async () => ({
                data: { id: 'test-session-id' }
            })),
            prompt: jest.fn(async (args) => {
                const promptText = args.body.prompt || '';
                const parts = [{ type: 'text', text: 'Simulated response' }];

                if (promptText.includes('reasoning')) {
                    parts.unshift({ type: 'reasoning', text: 'Thinking process...' });
                }

                return {
                    data: { parts }
                };
            })
        },
        event: {
            subscribe: jest.fn(async () => {
                const sessionId = 'test-session-id';
                const mockEvents = [
                    { type: 'message.part.updated', properties: { part: { type: 'reasoning', sessionID: sessionId }, delta: 'Thinking...' } },
                    { type: 'message.part.updated', properties: { part: { type: 'text', sessionID: sessionId }, delta: 'Simulated' } },
                    { type: 'message.part.updated', properties: { part: { type: 'text', sessionID: sessionId }, delta: ' response' } },
                    { type: 'message.updated', properties: { info: { sessionID: sessionId, finish: 'stop' } } }
                ];

                return {
                    stream: (async function* () {
                        yield { type: 'server.connected', properties: {} };
                        for (const event of mockEvents) {
                            yield event;
                        }
                    })()
                };
            })
        }
    };
    return { createOpencodeClient: jest.fn(() => client) };
});


const { default: app } = await import('../app.js');
const { createOpencodeClient } = await import('@opencode-ai/sdk');
const { createSession } = await import('../upstream.js');

describe('Proxy OpenAI API', () => {
    const originalEnv = process.env;

    beforeEach(() => {
        process.env = { ...originalEnv, OPENCODE_SERVER_PASSWORD: 'test-password' };
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    test('GET /health should return status ok without auth', async () => {
        const res = await request(app).get('/health');
        expect(res.statusCode).toEqual(200);
        expect(res.body).toEqual({ status: 'ok', proxy: true });
    });

    test('should fail without authentication on v1 endpoints', async () => {
        const res = await request(app).get('/v1/models');
        expect(res.statusCode).toEqual(401);
    });

    test('GET /v1/models should return OpenAI-compatible model list', async () => {
        const res = await request(app)
            .get('/v1/models')
            .set('Authorization', 'Bearer test-password');

        expect(res.statusCode).toEqual(200);
        expect(res.body.object).toEqual('list');
        expect(res.body.data[0].id).toEqual('opencode/big-pickle');
    });

    test('POST /v1/chat/completions should return chat completion', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Hello' }]
            });

        expect(res.statusCode).toEqual(200);
        expect(res.body.object).toEqual('chat.completion');
        expect(res.body.choices[0].message.content).toEqual('Simulated response');
    });

    test('POST /v1/chat/completions should support streaming with <think> tags', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Hello' }],
                stream: true
            });

        expect(res.statusCode).toEqual(200);
        expect(res.header['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('data: {"id"');
        expect(res.text).toContain('data: [DONE]');
        expect(res.text).toContain('Simulated');
    });

    test('POST /v1/chat/completions should support streaming with inline reasoning', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test with reasoning' }],
                stream: true
            });

        expect(res.statusCode).toEqual(200);
        expect(res.header['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('<think>');
        expect(res.text).toContain('</think>');
        expect(res.text).toContain('data: [DONE]');
    });

    test('POST /v1/chat/completions streams current delta and snapshot events without duplicates', async () => {
        const client = createOpencodeClient();
        const sessionId = 'test-session-id';
        const part = { id: 'text-part', messageID: 'assistant-message', sessionID: sessionId, type: 'text', text: '' };
        client.event.subscribe.mockImplementationOnce(async () => ({
            stream: (async function* () {
                yield { type: 'server.connected', properties: {} };
                yield { type: 'message.part.updated', properties: { part } };
                yield { type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'assistant-message', partID: part.id, field: 'text', delta: 'Hello' } };
                yield { type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'assistant-message', partID: part.id, field: 'text', delta: ' world' } };
                yield { type: 'message.part.updated', properties: { part: { ...part, text: 'Hello world' } } };
                yield { type: 'message.updated', properties: { info: { id: 'assistant-message', sessionID: sessionId, role: 'assistant', finish: 'stop' } } };
            })()
        }));

        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', messages: [{ role: 'user', content: 'Hello' }], stream: true });

        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('Hello');
        expect(res.text).toContain(' world');
        expect(res.text).not.toContain('Hello worldHello world');
        expect(res.text).toContain('data: [DONE]');
        expect(res.text).toMatch(/"completion_tokens":[1-9]/);
    });

    test('POST /v1/responses streams reasoning and tool status inside think tags', async () => {
        const client = createOpencodeClient();
        const sessionId = 'test-session-id';
        const reasoning = { id: 'reasoning-part', messageID: 'assistant-message', sessionID: sessionId, type: 'reasoning', text: '' };
        const text = { id: 'text-part', messageID: 'assistant-message', sessionID: sessionId, type: 'text', text: '' };
        const tool = {
            id: 'tool-part',
            messageID: 'assistant-message',
            sessionID: sessionId,
            type: 'tool',
            tool: 'bash',
            state: { status: 'running', input: { command: 'secret-command' }, time: { start: 1 } }
        };
        client.event.subscribe.mockImplementationOnce(async () => ({
            stream: (async function* () {
                yield { type: 'server.connected', properties: {} };
                yield { type: 'message.part.updated', properties: { part: reasoning } };
                yield { type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'assistant-message', partID: reasoning.id, field: 'text', delta: 'Thinking' } };
                yield { type: 'message.part.updated', properties: { part: tool } };
                yield { type: 'message.part.updated', properties: { part: { ...tool, state: { status: 'completed', input: {}, title: 'npm test', output: 'secret-output', metadata: {}, time: { start: 1, end: 2 } } } } };
                yield { type: 'message.part.updated', properties: { part: text } };
                yield { type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'assistant-message', partID: text.id, field: 'text', delta: 'Final answer' } };
                yield { type: 'message.updated', properties: { info: { id: 'assistant-message', sessionID: sessionId, role: 'assistant', finish: 'stop' } } };
            })()
        }));

        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Hello', stream: true });

        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('<think>');
        expect(res.text).toContain('Thinking');
        expect(res.text).toContain('[tool: bash] running');
        expect(res.text).toContain('[tool: bash] completed: npm test');
        expect(res.text).toContain('</think>');
        expect(res.text).toContain('Final answer');
        expect(res.text).not.toContain('secret-command');
        expect(res.text).not.toContain('secret-output');
        expect(res.text).toContain('data: [DONE]');
    });

    test('POST /v1/responses preserves delta order in the final aggregated text', async () => {
        const client = createOpencodeClient();
        const sessionId = 'test-session-id';
        const text = { id: 'ordered-text', messageID: 'assistant-message', sessionID: sessionId, type: 'text', text: '' };
        const tool = {
            id: 'ordered-tool',
            messageID: 'assistant-message',
            sessionID: sessionId,
            type: 'tool',
            tool: 'bash',
            state: { status: 'running', input: {}, time: { start: 1 } }
        };
        client.event.subscribe.mockImplementationOnce(async () => ({
            stream: (async function* () {
                yield { type: 'server.connected', properties: {} };
                yield { type: 'message.part.updated', properties: { part: text } };
                yield { type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'assistant-message', partID: text.id, field: 'text', delta: 'Before' } };
                yield { type: 'message.part.updated', properties: { part: tool } };
                yield { type: 'message.part.delta', properties: { sessionID: sessionId, messageID: 'assistant-message', partID: text.id, field: 'text', delta: 'After' } };
                yield { type: 'message.updated', properties: { info: { id: 'assistant-message', sessionID: sessionId, role: 'assistant', finish: 'stop' } } };
            })()
        }));

        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Hello', stream: true });

        expect(res.statusCode).toEqual(200);
        const completedLine = res.text.split('\n').find((line) => line.includes('"type":"response.completed"'));
        const completed = JSON.parse(completedLine.slice('data: '.length));
        const finalText = completed.response.output[0].content[0].text;
        const before = finalText.indexOf('Before');
        const toolIndex = finalText.indexOf('[tool: bash]');
        const after = finalText.indexOf('After');
        expect(before).toBeGreaterThanOrEqual(0);
        expect(toolIndex).toBeGreaterThan(before);
        expect(after).toBeGreaterThan(toolIndex);
    });

    test('POST /v1/chat/completions should support multimodal content (images)', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ 
                    role: 'user', 
                    content: [
                        { type: 'text', text: 'What is in this image?' },
                        { type: 'image_url', image_url: { url: 'https://example.com/image.png' } }
                    ]
                }]
            });

        expect(res.statusCode).toEqual(200);
        expect(res.body.choices[0].message.content).toEqual('Simulated response');
    });

    test('POST /v1/chat/completions should not generate empty think tags when reasoning has no content (issue #1)', async () => {
        const client = createOpencodeClient();
        const sessionId = 'test-session-id';

        client.event.subscribe.mockImplementationOnce(async () => ({
            stream: (async function* () {
                yield { type: 'server.connected', properties: {} };
                yield { type: 'message.part.updated', properties: { part: { type: 'reasoning', sessionID: sessionId }, delta: 'The user is asking' } };
                yield { type: 'message.part.updated', properties: { part: { type: 'reasoning', sessionID: sessionId }, delta: ' a simple math question' } };
                yield { type: 'message.part.updated', properties: { part: { type: 'reasoning', sessionID: sessionId }, delta: '. The answer is 2.' } };
                yield { type: 'message.part.updated', properties: { part: { type: 'text', sessionID: sessionId }, delta: '1+1' } };
                yield { type: 'message.part.updated', properties: { part: { type: 'text', sessionID: sessionId }, delta: ' = 2' } };
                yield { type: 'message.part.updated', properties: { part: { type: 'reasoning', sessionID: sessionId }, delta: null } };
                yield { type: 'message.part.updated', properties: { part: { type: 'reasoning', sessionID: sessionId }, delta: undefined } };
                yield { type: 'message.updated', properties: { info: { sessionID: sessionId, finish: 'stop' } } };
            })()
        }));

        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: '1+1=?' }],
                stream: true
            });

        expect(res.statusCode).toEqual(200);

        const thinkOpenCount = (res.text.match(/<think>/g) || []).length;
        const thinkCloseCount = (res.text.match(/<\/think>/g) || []).length;
        expect(thinkOpenCount).toEqual(1);
        expect(thinkCloseCount).toEqual(1);
    });


    test('POST /v1/chat/completions should return reasoning tokens when available (non-streaming)', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test with reasoning' }]
            });

        expect(res.statusCode).toEqual(200);
        expect(res.body.choices[0].message.content).toContain('<think>\nThinking process...\n</think>\n\nSimulated response');
        expect(res.body.usage.completion_tokens_details.reasoning_tokens).toBeGreaterThan(0);
        expect(res.body.choices[0].message.reasoning_content).toBeUndefined();
    });

    test('POST /v1/responses should return response format in non-streaming', async () => {
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Hello'
            });

        expect(res.statusCode).toEqual(200);
        expect(res.body.object).toEqual('response');
        expect(res.body.status).toEqual('completed');
        expect(res.body.output[0].type).toEqual('message');
        expect(res.body.output[0].content[0].type).toEqual('output_text');
    });

    test('POST /v1/responses should support streaming in responses format', async () => {
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Hello',
                stream: true
            });

        expect(res.statusCode).toEqual(200);
        expect(res.header['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('"type":"response.created"');
        expect(res.text).toContain('"type":"response.output_text.delta"');
        expect(res.text).toContain('"type":"response.completed"');
        expect(res.text).toContain('data: [DONE]');
    });

    test('POST /v1/responses should support previous_response_id', async () => {
        const first = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'First message'
            });

        expect(first.statusCode).toEqual(200);
        expect(first.body.id).toBeDefined();

        const second = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                previous_response_id: first.body.id,
                input: 'Follow-up'
            });

        expect(second.statusCode).toEqual(200);
        expect(second.body.object).toEqual('response');
    });

    test('POST /v1/responses should reject invalid previous_response_id', async () => {
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                previous_response_id: 'resp_invalid',
                input: 'test'
            });

        expect(res.statusCode).toEqual(400);
        expect(res.body.error.message).toContain('previous_response_id');
    });

    test('POST /v1/responses should ignore tools and return warning in metadata', async () => {
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Test',
                tools: [{ type: 'function', function: { name: 'weather' } }]
            });

        expect(res.statusCode).toEqual(200);
        expect(res.body.metadata.tools_support).toContain('ignored');
    });

    test('POST /v1/responses should not reject if tools is empty or tool_choice is none', async () => {
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Test',
                tools: [],
                tool_choice: 'none'
            });

        expect(res.statusCode).toEqual(200);
    });

    test('POST /v1/chat/completions should ignore tools and return warning in metadata', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test' }],
                tools: [{ type: 'function', function: { name: 'weather' } }]
            });

        expect(res.statusCode).toEqual(200);
        expect(res.body.metadata.tools_support).toContain('ignored');
    });

    test('POST /v1/chat/completions should not reject if tools is empty or tool_choice is none', async () => {
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test' }],
                tools: [],
                tool_choice: 'none'
            });

        expect(res.statusCode).toEqual(200);
    });
});

describe('Upstream failures (rate limits)', () => {
    const originalEnv = process.env;
    const SID = 'test-session-id';
    let client;
    let warp;

    const connected = { type: 'server.connected', properties: {} };
    // `then` runs after the listed events, to model a stream that stays open or is slow.
    const subscription = (events, then) => async () => ({
        stream: (async function* () {
            yield connected;
            for (const event of events) yield event;
            if (then) yield* then();
        })()
    });
    const never = () => new Promise(() => {});
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const apiError = (data) => ({
        type: 'session.error',
        properties: { sessionID: SID, error: { name: 'APIError', data } }
    });
    const fetchFailure = (code) => new TypeError('fetch failed', {
        cause: Object.assign(new Error('Upstream connection failed'), { code })
    });
    // Runs timers of exactly `from` ms after `to` ms instead.
    const shorten = (name, from, to) => {
        const real = global[name];
        return jest.spyOn(global, name).mockImplementation((fn, ms, ...args) => real(fn, ms === from ? to : ms, ...args));
    };
    const endpoints = [
        ['/v1/chat/completions', { messages: [{ role: 'user', content: 'Hello' }] }],
        ['/v1/responses', { input: 'Hello' }]
    ];
    const retryStatus = (message, next) => ({
        type: 'session.status',
        properties: { sessionID: SID, status: { type: 'retry', attempt: 1, message, next } }
    });
    const goodEvents = [
        { type: 'message.part.updated', properties: { part: { type: 'text', sessionID: SID }, delta: 'Recovered' } },
        { type: 'message.updated', properties: { info: { sessionID: SID, finish: 'stop' } } }
    ];
    const post = (path, body) => request(app).post(path).set('Authorization', 'Bearer test-password').send(body);
    const chat = (extra = {}) => post('/v1/chat/completions', {
        model: 'opencode/big-pickle',
        messages: [{ role: 'user', content: 'Hello' }],
        ...extra
    });

    beforeAll(async () => {
        warp = await import('../warp-client.js');
    });

    beforeEach(() => {
        process.env = { ...originalEnv, OPENCODE_SERVER_PASSWORD: 'test-password' };
        client = createOpencodeClient();
        client.session.prompt.mockClear();
        client.session.abort.mockClear();
        client.session.create.mockClear();
        client.event.subscribe.mockClear();
        warp.warpEnabled.mockReset().mockReturnValue(false);
        warp.switchToWarp.mockReset().mockResolvedValue({ changed: false, reason: 'mock' });
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    test('createSession aborts an ID completed as the client disconnects', async () => {
        const controller = new AbortController();
        const fakeClient = {
            session: {
                create: jest.fn(async () => ({ data: { id: 'late-session-id' } })),
                abort: jest.fn(async () => ({}))
            }
        };
        const pending = createSession(fakeClient, controller.signal);
        Promise.resolve().then(() => controller.abort());

        await expect(pending).rejects.toMatchObject({ kind: 'client_disconnect' });
        await new Promise((resolve) => setImmediate(resolve));

        expect(fakeClient.session.abort).toHaveBeenCalledWith(expect.objectContaining({
            path: { id: 'late-session-id' }
        }));
    });

    test('OpenCode free-tier limit message is treated as a rate limit', async () => {
        client.event.subscribe.mockImplementationOnce(subscription([
            retryStatus('Free usage exceeded, subscribe to Go https://opencode.ai/go', Date.now() + 3_600_000)
        ]));

        const res = await chat({ stream: true });

        expect(res.statusCode).toEqual(429);
        expect(res.body.error.code).toEqual('rate_limit_exceeded');
    });

    test('an unrecognised message with a very long retry wait fails instead of hanging', async () => {
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Something new', Date.now() + 3_600_000)])
        );

        const res = await chat({ stream: true });

        expect(res.statusCode).toEqual(502);
        expect(client.session.abort).toHaveBeenCalled();
    });

    test('streaming chat returns a real 429 with Retry-After instead of hanging', async () => {
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Rate Limited', Date.now() + 30_000)])
        );

        const res = await chat({ stream: true });

        expect(res.statusCode).toEqual(429);
        expect(Number(res.header['retry-after'])).toBeGreaterThanOrEqual(29);
        expect(res.body.error.type).toEqual('rate_limit_error');
        expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
    });

    test('non-streaming chat returns 429 while the prompt call is still blocked on retries', async () => {
        client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Too Many Requests', Date.now() + 5_000)])
        );

        const res = await chat();

        expect(res.statusCode).toEqual(429);
        expect(res.body.error.code).toEqual('rate_limit_exceeded');
        expect(client.session.abort).toHaveBeenCalled();
    });

    test('a session.error with a 429 status code uses the provider retry-after header', async () => {
        client.event.subscribe.mockImplementationOnce(subscription([{
            type: 'session.error',
            properties: {
                sessionID: SID,
                error: { name: 'APIError', data: { message: 'Slow down', statusCode: 429, isRetryable: true, responseHeaders: { 'retry-after': '42' } } }
            }
        }]));

        const res = await chat({ stream: true });

        expect(res.statusCode).toEqual(429);
        expect(res.header['retry-after']).toEqual('42');
        expect(res.body.error.message).toEqual('Slow down');
    });

    test('repeated non-rate-limit retries give up with a 502', async () => {
        client.event.subscribe.mockImplementationOnce(subscription(
            Array.from({ length: 4 }, () => retryStatus('Connection reset', Date.now() + 1_000))
        ));

        const res = await chat({ stream: true });

        expect(res.statusCode).toEqual(502);
        expect(res.body.error.type).toEqual('api_error');
    });

    test('a single non-rate-limit retry is tolerated', async () => {
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Connection reset', Date.now() + 1_000), ...goodEvents])
        );

        const res = await chat({ stream: true });

        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('Recovered');
    });

    test('/v1/responses streaming returns a real 429', async () => {
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Rate Limited', Date.now() + 10_000)])
        );

        const res = await post('/v1/responses', { model: 'opencode/big-pickle', input: 'Hi', stream: true });

        expect(res.statusCode).toEqual(429);
        expect(res.body.error.type).toEqual('rate_limit_error');
    });

    test('/v1/responses non-streaming returns a real 429', async () => {
        client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Rate Limited', Date.now() + 10_000)])
        );

        const res = await post('/v1/responses', { model: 'opencode/big-pickle', input: 'Hi' });

        expect(res.statusCode).toEqual(429);
    });

    describe.each(endpoints)('%s', (path, body) => {
        afterEach(() => jest.restoreAllMocks());

        test('a successful prompt answers and closes an idle event stream', async () => {
            let signal;
            client.event.subscribe.mockImplementationOnce((options) => {
                signal = options.signal;
                return subscription([], async function* () { await never(); })();
            });

            const res = await post(path, body);

            expect(res.statusCode).toEqual(200);
            expect(signal.aborted).toBe(true);
        });

        test('the prompt is sent only after the event stream is connected', async () => {
            const order = [];
            client.session.prompt.mockImplementationOnce(() => { order.push('prompt'); return never(); });
            client.event.subscribe.mockImplementationOnce(async () => ({
                stream: (async function* () {
                    await sleep(20);
                    order.push('connected');
                    yield connected;
                    yield retryStatus('Rate Limited', Date.now() + 10_000);
                })()
            }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(429);
            expect(order).toEqual(['connected', 'prompt']);
        });

        test('an event stream that never connects ends in a 502', async () => {
            shorten('setTimeout', 10_000, 20);
            client.event.subscribe.mockImplementationOnce(async () => ({
                stream: (async function* () { await never(); })()
            }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(502);
        });

        test.each([true, false])('a failed prompt call ends the request without an event (stream: %s)', async (stream) => {
            client.session.prompt.mockImplementationOnce(async () => ({
                error: { name: 'UnknownError', data: { message: 'boom' } },
                response: { status: 500 }
            }));
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            const res = await post(path, { ...body, stream });

            expect(res.statusCode).toEqual(500);
            expect(res.body.error.message).toEqual('boom');
        });

        test.each([
            ['UND_ERR_HEADERS_TIMEOUT', false],
            ['UND_ERR_HEADERS_TIMEOUT', true],
            ['UND_ERR_BODY_TIMEOUT', false]
        ])('a %s prompt timeout returns 504 and aborts (stream: %s)', async (code, stream) => {
            client.session.prompt.mockRejectedValueOnce(fetchFailure(code));
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            const res = await post(path, { ...body, stream });

            expect(res.statusCode).toEqual(504);
            expect(res.body.error.message).toEqual('Upstream timed out before the response was ready');
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test('other fetch failures keep the existing 500 without aborting', async () => {
            client.session.prompt.mockRejectedValueOnce(fetchFailure('UND_ERR_SOCKET'));
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(500);
            expect(res.body.error.message).toEqual('Internal Proxy Error');
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('an event failure cancels the pending prompt when the remote abort hangs', async () => {
            client.session.prompt.mockImplementationOnce(never);
            client.session.abort.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(subscription([
                apiError({ message: 'Bad gateway', statusCode: 502 })
            ]));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(502);
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalled();
        });

        test('an event reader exception cancels the pending prompt', async () => {
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(async () => ({
                stream: (async function* () {
                    yield connected;
                    throw new Error('Event reader failed');
                })()
            }));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(500);
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test.each(['session.create', 'event.subscribe'])('a client disconnect during %s prevents a prompt from starting', async (stage) => {
            let eventSignal;
            if (stage === 'session.create') {
                client.session.create.mockImplementationOnce(async () => {
                    await sleep(50);
                    return { data: { id: SID } };
                });
            } else {
                client.event.subscribe.mockImplementationOnce((options) => {
                    eventSignal = options.signal;
                    return { stream: (async function* () { await never(); })() };
                });
            }
            const call = post(path, body);
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20; i++) {
                if (stage === 'event.subscribe' && eventSignal) break;
                if (stage === 'session.create' && client.session.create.mock.calls.length > 0) break;
                await sleep(5);
            }

            call.abort();
            const { error } = await pending;
            expect(error).toBeDefined();
            await new Promise((resolve) => call.app.close(resolve));
            const createOptions = client.session.create.mock.calls.at(-1)[0];
            for (let i = 0; i < 20 && !createOptions.signal.aborted; i++) await sleep(5);
            expect(createOptions.signal.aborted).toBe(true);
            expect(client.session.prompt).not.toHaveBeenCalled();
            await sleep(70);

            expect(client.session.prompt).not.toHaveBeenCalled();
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
            if (stage === 'event.subscribe') expect(eventSignal.aborted).toBe(true);
        });

        test('a client disconnect cancels the prompt despite regular progress', async () => {
            let eventSignal;
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return subscription([], async function* () {
                    for (let i = 0; i < 20; i++) {
                        await sleep(5);
                        yield {
                            type: 'message.part.delta',
                            properties: { sessionID: SID, messageID: 'message-id', partID: 'part-id', field: 'text', delta: 'progress' }
                        };
                    }
                    await never();
                })();
            });
            const call = post(path, body);
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && (!eventSignal || client.session.prompt.mock.calls.length === 0); i++) {
                await sleep(5);
            }
            const promptOptions = client.session.prompt.mock.calls.at(-1)[0];
            expect(promptOptions).toBeDefined();
            expect(eventSignal).toBeDefined();

            call.abort();
            const { error } = await pending;
            expect(error).toBeDefined();
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && !eventSignal.aborted; i++) await sleep(5);

            expect(promptOptions.signal.aborted).toBe(true);
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test('a streaming client disconnect during subscribe aborts the session', async () => {
            let eventSignal;
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return { stream: (async function* () { await never(); })() };
            });
            const call = post(path, { ...body, stream: true });
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && !eventSignal; i++) await sleep(5);

            call.abort();
            const { error } = await pending;
            expect(error).toBeDefined();
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && client.session.abort.mock.calls.length === 0; i++) await sleep(5);

            expect(client.session.prompt).not.toHaveBeenCalled();
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test('a streaming client disconnect after visible output aborts the prompt and session', async () => {
            let eventSignal;
            const part = { id: 'visible-part', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return subscription([{ type: 'message.part.updated', properties: { part } }], async function* () {
                    for (let i = 0; i < 20; i++) {
                        await sleep(5);
                        yield {
                            type: 'message.part.delta',
                            properties: { sessionID: SID, messageID: 'assistant-message', partID: part.id, field: 'text', delta: 'visible ' }
                        };
                    }
                    await never();
                })();
            });
            const call = post(path, { ...body, stream: true });
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && (!eventSignal || client.session.prompt.mock.calls.length === 0); i++) await sleep(5);
            const promptOptions = client.session.prompt.mock.calls.at(-1)[0];
            await sleep(20);

            call.abort();
            const { error } = await pending;
            expect(error).toBeDefined();
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && !eventSignal.aborted; i++) await sleep(5);

            expect(promptOptions.signal.aborted).toBe(true);
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test('a client disconnect during renewal aborts a late session', async () => {
            warp.warpEnabled.mockReturnValue(true);
            warp.switchToWarp.mockResolvedValue({ changed: true, oldIp: '1.1.1.1', newIp: '2.2.2.2' });
            let eventSignal;
            let finishRenewal;
            client.session.create
                .mockImplementationOnce(async () => ({ data: { id: SID } }))
                .mockImplementationOnce(() => new Promise((resolve) => { finishRenewal = resolve; }));
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return subscription([retryStatus('Rate Limited', Date.now() + 30_000)])();
            });
            const call = post(path, body);
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && client.session.create.mock.calls.length < 2; i++) await sleep(5);
            expect(client.session.create.mock.calls.length).toEqual(2);
            const renewalOptions = client.session.create.mock.calls[1][0];

            call.abort();
            const { error } = await pending;
            expect(error).toBeDefined();
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && !eventSignal.aborted; i++) await sleep(5);

            expect(renewalOptions.signal.aborted).toBe(true);
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.prompt).toHaveBeenCalledTimes(1);
            finishRenewal({ data: { id: 'renewed-session-id' } });
            await sleep(20);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: 'renewed-session-id' } }));
        });

        test('server heartbeats and other sessions do not hold a prompt open by default', async () => {
            delete process.env.UPSTREAM_IDLE_TIMEOUT_MS;
            shorten('setTimeout', 60_000, 20);
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(50);
                return { data: { parts: [{ type: 'text', text: 'Should not win the race' }] } };
            });
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                for (let i = 0; i < 12; i++) {
                    await sleep(5);
                    yield { type: 'server.heartbeat', properties: {} };
                    yield { type: 'session.updated', properties: { info: { id: 'another-session-id' } } };
                }
                await never();
            }));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(504);
            expect(res.body.error.message).toEqual('Upstream timed out: no progress for 60000 ms');
            expect(client.session.prompt.mock.calls.at(-1)[0].fetch).toEqual(expect.any(Function));
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test.each(['message.part.delta', 'session.updated'])('%s session progress keeps a slow prompt alive', async (eventType) => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 10_000, 20);
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(65);
                return { data: { parts: [{ type: 'text', text: 'Slow but healthy' }] } };
            });
            const properties = eventType === 'session.updated'
                ? { info: { id: SID } }
                : { sessionID: SID, messageID: 'message-id', partID: 'part-id', field: 'text', delta: 'progress' };
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                for (let i = 0; i < 5; i++) {
                    await sleep(15);
                    yield { type: eventType, properties };
                }
                await never();
            }));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(200);
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(false);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('a closed event stream lets the prompt finish without an idle timeout', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 10_000, 20);
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(40);
                return { data: { parts: [{ type: 'text', text: 'Finished after EOF' }] } };
            });
            client.event.subscribe.mockImplementationOnce(subscription([]));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(200);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('a closed event stream retains a fallback timeout', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 300_000, 20);
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(subscription([]));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(504);
            expect(res.body.error.message).toEqual('Upstream timed out after the event stream closed');
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test.each([false, true])('streaming EOF with prompt success finishes the response (partial: %s)', async (partial) => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            const part = { id: 'eof-text', messageID: 'assistant-message', sessionID: SID, type: 'text', text: 'Hello' };
            const initial = partial
                ? [
                    { type: 'message.part.updated', properties: { part: { ...part, text: '' } } },
                    { type: 'message.part.delta', properties: { sessionID: SID, messageID: 'assistant-message', partID: part.id, field: 'text', delta: 'Hel' } }
                ]
                : [];
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(40);
                return { data: { parts: [part] } };
            });
            client.event.subscribe.mockImplementationOnce(subscription(initial));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain(partial ? 'Hel' : 'Hello');
            if (partial) expect(res.text).toContain('lo');
            expect(res.text).not.toContain('HelHello');
            expect(res.text).toContain('data: [DONE]');
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('streaming EOF preserves a length finish reason', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            client.session.prompt.mockImplementationOnce(async () => ({
                data: {
                    info: { finish: 'length' },
                    parts: [{ id: 'eof-length', messageID: 'assistant-message', sessionID: SID, type: 'text', text: 'Truncated at EOF' }]
                }
            }));
            client.event.subscribe.mockImplementationOnce(subscription([]));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain('Truncated at EOF');
            expect(res.text).toContain('data: [DONE]');
            if (path.endsWith('chat/completions')) expect(res.text).toContain('"finish_reason":"length"');
            else expect(res.text).toContain('response.completed');
        });

        test('a zero idle timeout disables the watchdog', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '0';
            shorten('setTimeout', 60_000, 20);
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(40);
                return { data: { parts: [{ type: 'text', text: 'Finished without a deadline' }] } };
            });
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            const res = await post(path, body);

            expect(res.statusCode).toEqual(200);
            expect(client.session.prompt.mock.calls.at(-1)[0].fetch).toBeUndefined();
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('a terminal SSE event cancels a pending fetch without aborting the completed session', async () => {
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(subscription([
                { type: 'message.updated', properties: { info: { id: 'assistant-message', sessionID: SID, role: 'assistant', finish: 'stop' } } }
            ], async function* () { await never(); }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain('data: [DONE]');
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('streaming uses the progress watchdog fetch by default', async () => {
            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(client.session.prompt.mock.calls.at(-1)[0].fetch).toEqual(expect.any(Function));
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('streaming with a zero idle timeout keeps the default fetch', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '0';

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(client.session.prompt.mock.calls.at(-1)[0].fetch).toBeUndefined();
        });

        test('streaming progress keeps a slow prompt alive', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 10_000, 20);
            const part = { id: 'stream-text', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(65);
                return { data: { parts: [{ type: 'text', text: 'Slow stream' }] } };
            });
            client.event.subscribe.mockImplementationOnce(subscription([{ type: 'message.part.updated', properties: { part } }], async function* () {
                for (let i = 0; i < 4; i++) {
                    await sleep(15);
                    yield {
                        type: 'message.part.delta',
                        properties: { sessionID: SID, messageID: 'assistant-message', partID: part.id, field: 'text', delta: 'progress ' }
                    };
                }
                yield {
                    type: 'message.updated',
                    properties: { info: { id: 'assistant-message', sessionID: SID, role: 'assistant', finish: 'stop' } }
                };
            }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain('progress');
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('streaming inactivity becomes an SSE error after keepalive', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 10_000, 30);
            shorten('setInterval', 15_000, 5);
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                for (let i = 0; i < 20; i++) {
                    await sleep(5);
                    yield { type: 'server.heartbeat', properties: {} };
                }
                await never();
            }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain(': keepalive');
            expect(res.text).toContain('Upstream timed out: no progress for 10000 ms');
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test('finish length completes streaming before the idle watchdog', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 10_000, 20);
            const part = { id: 'length-text', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };
            client.session.prompt.mockImplementationOnce(async () => {
                await sleep(40);
                return { data: { parts: [{ type: 'text', text: 'Truncated answer' }] } };
            });
            client.event.subscribe.mockImplementationOnce(subscription([
                { type: 'message.part.updated', properties: { part } },
                { type: 'message.part.delta', properties: { sessionID: SID, messageID: 'assistant-message', partID: part.id, field: 'text', delta: 'Truncated answer' } },
                { type: 'message.updated', properties: { info: { id: 'assistant-message', sessionID: SID, role: 'assistant', finish: 'length' } } }
            ], async function* () { await never(); }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain('Truncated answer');
            expect(res.text).toContain('data: [DONE]');
            expect(res.text).not.toContain('504');
            if (path.endsWith('chat/completions')) expect(res.text).toContain('"finish_reason":"length"');
            else expect(res.text).toContain('response.completed');
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('streaming EOF retains a fallback timeout', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 300_000, 20);
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(subscription([]));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(504);
            expect(res.body.error.message).toEqual('Upstream timed out after the event stream closed');
            expect(client.session.prompt.mock.calls.at(-1)[0].signal.aborted).toBe(true);
            expect(client.session.abort).toHaveBeenCalledWith(expect.objectContaining({ path: { id: SID } }));
        });

        test('an excessive idle timeout is capped instead of overflowing', async () => {
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '9999999999';
            const timeoutSpy = jest.spyOn(global, 'setTimeout');

            const res = await post(path, body);

            expect(res.statusCode).toEqual(200);
            expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 300_000);
            expect(timeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 9_999_999_999);
        });

        test('an abort that never settles does not delay the error', async () => {
            client.session.abort.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(
                subscription([retryStatus('Rate Limited', Date.now() + 10_000)])
            );

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(429);
        });

        test('a failure after the first keepalive is sent as an SSE event', async () => {
            shorten('setInterval', 15_000, 5);
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                await sleep(40);
                yield retryStatus('Rate Limited', Date.now() + 10_000);
            }));

            const res = await post(path, { ...body, stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain(': keepalive');
            expect(res.text).toContain('rate_limit_exceeded');
        });
    });

    test.each([
        ['0', 0, 0],
        [new Date(Date.now() + 120_000).toUTCString(), 110, 121],
        ['Sun Nov  6 08:49:37 1994', 0, 0]
    ])('Retry-After "%s" is preserved', async (value, min, max) => {
        client.event.subscribe.mockImplementationOnce(subscription([
            apiError({ message: 'Slow down', statusCode: 429, responseHeaders: { 'retry-after': value } })
        ]));

        const res = await chat({ stream: true });

        expect(res.header['retry-after']).toMatch(/^\d+$/);
        expect(Number(res.header['retry-after'])).toBeGreaterThanOrEqual(min);
        expect(Number(res.header['retry-after'])).toBeLessThanOrEqual(max);
    });
    describe('with WARP enabled', () => {
        beforeEach(() => {
            warp.warpEnabled.mockReturnValue(true);
        });

        test('switches to WARP and retries on a rate limit (streaming)', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: true, oldIp: '1.1.1.1', newIp: '2.2.2.2' });
            client.event.subscribe.mockImplementationOnce(
                subscription([retryStatus('Rate Limited', Date.now() + 30_000), ...goodEvents])
            );
            const promptCalls = client.session.prompt.mock.calls.length;

            const res = await chat({ stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain('Recovered');
            expect(warp.switchToWarp).toHaveBeenCalledTimes(1);
            expect(client.session.prompt.mock.calls.length - promptCalls).toEqual(2);
        });

        test('switches to WARP and retries on a rate limit (non-streaming)', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: true, oldIp: '1.1.1.1', newIp: '2.2.2.2' });
            client.session.prompt
                .mockImplementationOnce(() => new Promise(() => {}))
                .mockImplementationOnce(async () => ({ data: { parts: [{ type: 'text', text: 'Recovered' }] } }));
            client.event.subscribe.mockImplementationOnce(
                subscription([retryStatus('Rate Limited', Date.now() + 30_000)])
            );

            const res = await chat();

            expect(res.statusCode).toEqual(200);
            expect(res.body.choices[0].message.content).toEqual('Recovered');
            expect(warp.switchToWarp).toHaveBeenCalledTimes(1);
            const attempts = client.session.prompt.mock.calls.slice(-2);
            expect(attempts[0][0].signal.aborted).toBe(true);
            expect(attempts[1][0].signal.aborted).toBe(false);
        });

        test('returns the 429 when the new identity does not change the IP', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: false, oldIp: '1.1.1.1', reason: 'same IP' });
            client.event.subscribe.mockImplementationOnce(
                subscription([retryStatus('Rate Limited', Date.now() + 30_000)])
            );

            const res = await chat({ stream: true });

            expect(res.statusCode).toEqual(429);
            expect(warp.switchToWarp).toHaveBeenCalledTimes(1);
        });

        test('switches only once per request, then returns 429', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: true });
            client.event.subscribe.mockImplementationOnce(subscription([
                retryStatus('Rate Limited', Date.now() + 30_000),
                retryStatus('Rate Limited', Date.now() + 30_000)
            ]));

            const res = await chat({ stream: true });

            expect(res.statusCode).toEqual(429);
            expect(warp.switchToWarp).toHaveBeenCalledTimes(1);
        });

        test('holds a new prompt until the switch to WARP is done', async () => {
            let done;
            warp.switchToWarp.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
            client.event.subscribe.mockImplementationOnce(subscription([retryStatus('Rate Limited', Date.now() + 30_000)]));
            client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));
            const limited = chat().then((res) => res);
            await sleep(30);
            const sent = client.session.prompt.mock.calls.length;

            const next = chat().then((res) => res);
            await sleep(30);
            expect(client.session.prompt.mock.calls.length).toEqual(sent);
            done({ changed: false, reason: 'mock' });

            expect((await limited).statusCode).toEqual(429);
            expect((await next).statusCode).toEqual(200);
        });

        test('cancels the WARP initiator without releasing prompts before the real switch ends', async () => {
            let done;
            let eventSignal;
            warp.switchToWarp.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
            client.session.prompt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return subscription([retryStatus('Rate Limited', Date.now() + 30_000)])();
            });
            const call = chat();
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && warp.switchToWarp.mock.calls.length === 0; i++) await sleep(5);
            expect(warp.switchToWarp).toHaveBeenCalledTimes(1);
            const promptOptions = client.session.prompt.mock.calls.at(-1)[0];

            call.abort();
            const { error } = await pending;
            expect(error).toBeDefined();
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && !eventSignal.aborted; i++) await sleep(5);

            expect(promptOptions.signal.aborted).toBe(true);
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.prompt).toHaveBeenCalledTimes(1);

            const second = chat().then((res) => res);
            for (let i = 0; i < 20 && client.event.subscribe.mock.calls.length < 2; i++) await sleep(5);
            expect(client.session.prompt).toHaveBeenCalledTimes(1);
            done({ changed: false, reason: 'mock' });

            expect((await second).statusCode).toEqual(200);
            expect(client.session.prompt).toHaveBeenCalledTimes(2);
        });

        test('cancels a prompt waiting for WARP when its client disconnects', async () => {
            let done;
            warp.switchToWarp.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
            client.event.subscribe.mockImplementationOnce(subscription([retryStatus('Rate Limited', Date.now() + 30_000)]));
            client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));
            const limited = chat().then((res) => res);
            await sleep(30);

            const second = chat();
            const abandoned = second.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && client.event.subscribe.mock.calls.length < 2; i++) await sleep(5);
            expect(client.event.subscribe.mock.calls.length).toBeGreaterThanOrEqual(2);
            const promptCalls = client.session.prompt.mock.calls.length;
            second.abort();
            const { error } = await abandoned;
            expect(error).toBeDefined();
            await new Promise((resolve) => second.app.close(resolve));
            expect(client.session.prompt.mock.calls.length).toEqual(promptCalls);
            for (let i = 0; i < 20 && client.session.abort.mock.calls.length < 2; i++) await sleep(5);
            expect(client.session.abort).toHaveBeenCalledTimes(2);

            done({ changed: false, reason: 'mock' });
            expect((await limited).statusCode).toEqual(429);
            expect(client.session.prompt.mock.calls.length).toEqual(promptCalls);
        });

        test('does not switch once output has reached the client', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: true, oldIp: '1.1.1.1', newIp: '2.2.2.2' });
            client.event.subscribe.mockImplementationOnce(
                subscription([goodEvents[0], retryStatus('Rate Limited', Date.now() + 30_000)])
            );

            const res = await chat({ stream: true });

            expect(res.text).toContain('rate_limit_error');
            expect(warp.switchToWarp).not.toHaveBeenCalled();
        });

        test('switches when the prompt call itself is rate limited (streaming)', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: true, oldIp: '1.1.1.1', newIp: '2.2.2.2' });
            client.session.prompt
                .mockImplementationOnce(async () => ({ error: { name: 'APIError', data: { statusCode: 429, message: 'Rate Limited' } } }))
                .mockImplementationOnce(async () => ({ data: {} }));
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                await sleep(20);
                yield* goodEvents;
            }));

            const res = await chat({ stream: true });

            expect(res.statusCode).toEqual(200);
            expect(res.text).toContain('Recovered');
            expect(warp.switchToWarp).toHaveBeenCalledTimes(1);
        });

        const limitedPrompt = async () => ({ error: { name: 'APIError', data: { statusCode: 429, message: 'Rate Limited' } } });

        test('does not abort when the prompt call fails and no retry follows', async () => {
            warp.warpEnabled.mockReturnValue(false);
            client.session.prompt.mockImplementationOnce(limitedPrompt);
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            const res = await chat({ stream: true });

            expect(res.statusCode).toEqual(429);
            expect(client.session.abort).not.toHaveBeenCalled();
        });

        test('does not switch while another request is in flight', async () => {
            let finish;
            client.session.prompt.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
            client.event.subscribe
                .mockImplementationOnce(subscription([], async function* () { await never(); }))
                .mockImplementationOnce(subscription([retryStatus('Rate Limited', Date.now() + 30_000)]));
            const healthy = chat().then((res) => res);
            await sleep(30);
            client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));

            const limited = await chat();
            finish({ data: { parts: [{ type: 'text', text: 'Recovered' }] } });

            expect(limited.statusCode).toEqual(429);
            expect((await healthy).statusCode).toEqual(200);
            expect(warp.switchToWarp).not.toHaveBeenCalled();
        });

        test('does not retry a previous_response_id request', async () => {
            warp.switchToWarp.mockResolvedValue({ changed: true, oldIp: '1.1.1.1', newIp: '2.2.2.2' });
            const first = await post('/v1/responses', { input: 'Hi', stream: true });
            const id = /resp_[0-9a-f-]+/.exec(first.text)?.[0];
            client.session.prompt.mockImplementationOnce(limitedPrompt);
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            const res = await post('/v1/responses', { input: 'Again', previous_response_id: id });

            expect(res.statusCode).toEqual(429);
            expect(warp.switchToWarp).not.toHaveBeenCalled();
        });

        test('does not switch for non-rate-limit failures', async () => {
            client.event.subscribe.mockImplementationOnce(subscription([{
                type: 'session.error',
                properties: { sessionID: SID, error: { name: 'APIError', data: { message: 'Bad gateway', statusCode: 502, isRetryable: true } } }
            }]));

            const res = await chat({ stream: true });

            expect(res.statusCode).toEqual(502);
            expect(warp.switchToWarp).not.toHaveBeenCalled();
        });
    });
});

import request from 'supertest';
import { jest } from '@jest/globals';

let lastPromptText = '';
const switchToWarp = jest.fn();
jest.unstable_mockModule('../warp-client.js', () => ({
    warpEnabled: () => process.env.WARP_ENABLED === 'true',
    switchToWarp
}));

jest.unstable_mockModule('axios', () => ({
    default: {
        get: jest.fn(async () => ({
            data: Buffer.from('fake-image-data'),
            headers: { 'content-type': 'image/png' }
        }))
    }
}));

jest.unstable_mockModule('@opencode/client', () => {
    const defaultSessionId = 'test-session-id';
    const client = {
        model: {
            list: jest.fn(async () => ({
                location: { directory: '/home/node/project' },
                data: [
                    {
                        id: 'big-pickle',
                        modelID: 'big-pickle',
                        providerID: 'opencode',
                        name: 'Big Pickle',
                        time: { released: 1704067200000 },
                        enabled: true,
                        status: 'active'
                    }
                ]
            }))
        },
        session: {
            create: jest.fn(async () => ({ id: defaultSessionId })),
            switchModel: jest.fn(async () => undefined),
            interrupt: jest.fn(async () => ({ interrupted: true })),
            prompt: jest.fn(async (input) => {
                lastPromptText = input?.text || '';
                return {
                    id: 'msg_user_1',
                    sessionID: input?.sessionID || defaultSessionId,
                    type: 'user'
                };
            })
        },
        experimental: {
            session: {
                instructions: {
                    entry: {
                        put: jest.fn(async () => undefined),
                        remove: jest.fn(async () => undefined)
                    }
                }
            }
        },
        event: {
            subscribe: jest.fn((options) => (async function* () {
                yield { type: 'server.connected', data: { stream: 'test-stream' } };
                await new Promise((resolve) => setImmediate(resolve));
                if (options?.signal?.aborted) return;

                const includeReasoning = lastPromptText.includes('reasoning');
                if (includeReasoning) {
                    yield {
                        type: 'session.reasoning.delta',
                        data: {
                            sessionID: defaultSessionId,
                            assistantMessageID: 'msg_assistant_1',
                            ordinal: 0,
                            delta: 'Thinking process...'
                        }
                    };
                }

                yield {
                    type: 'session.text.delta',
                    data: {
                        sessionID: defaultSessionId,
                        assistantMessageID: 'msg_assistant_1',
                        ordinal: 0,
                        delta: 'Simulated'
                    }
                };
                yield {
                    type: 'session.text.delta',
                    data: {
                        sessionID: defaultSessionId,
                        assistantMessageID: 'msg_assistant_1',
                        ordinal: 0,
                        delta: ' response'
                    }
                };
                yield {
                    type: 'session.step.ended',
                    data: {
                        sessionID: defaultSessionId,
                        assistantMessageID: 'msg_assistant_1',
                        finish: 'stop',
                        cost: 0,
                        tokens: {
                            input: 10,
                            output: 8,
                            reasoning: includeReasoning ? 5 : 0,
                            cache: { read: 0, write: 0 }
                        }
                    }
                };
                yield {
                    type: 'session.execution.succeeded',
                    data: { sessionID: defaultSessionId }
                };
            })())
        }
    };

    return { OpenCode: { make: jest.fn(() => client) } };
});

const { default: app } = await import('../app.js');
const { OpenCode } = await import('@opencode/client');
const { createSession } = await import('../upstream.js');

describe('Proxy OpenAI API', () => {
    const originalEnv = process.env;
    let client;

    beforeEach(() => {
        process.env = { ...originalEnv, OPENCODE_SERVER_PASSWORD: 'test-password' };
        delete process.env.OPENCODE_PASSWORD;
        lastPromptText = '';
        client = OpenCode.make();
        client.model.list.mockClear();
        client.session.create.mockClear();
        client.session.switchModel.mockClear();
        client.session.interrupt.mockClear();
        client.session.prompt.mockClear();
        client.experimental.session.instructions.entry.put.mockClear();
        client.experimental.session.instructions.entry.remove.mockClear();
        client.event.subscribe.mockClear();
        OpenCode.make.mockClear();
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    test('GET /health should return status ok without auth', async () => {
        // When
        const res = await request(app).get('/health');

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body).toEqual({ status: 'ok', proxy: true });
    });

    test('should fail without authentication on v1 endpoints', async () => {
        // When
        const res = await request(app).get('/v1/models');

        // Then
        expect(res.statusCode).toEqual(401);
    });

    test('should accept OPENCODE_PASSWORD when OPENCODE_SERVER_PASSWORD is unset', async () => {
        // Given
        delete process.env.OPENCODE_SERVER_PASSWORD;
        process.env.OPENCODE_PASSWORD = 'v2-password';

        // When
        const res = await request(app)
            .get('/v1/models')
            .set('Authorization', 'Bearer v2-password');

        // Then
        expect(res.statusCode).toEqual(200);
        expect(OpenCode.make).toHaveBeenCalledWith(expect.objectContaining({
            headers: expect.objectContaining({
                Authorization: 'Basic ' + Buffer.from('opencode:v2-password').toString('base64')
            })
        }));
    });

    test('should prefer OPENCODE_PASSWORD when both password variables are set', async () => {
        // Given
        process.env.OPENCODE_SERVER_PASSWORD = 'server-password';
        process.env.OPENCODE_PASSWORD = 'other-password';

        // When
        const res = await request(app)
            .get('/v1/models')
            .set('Authorization', 'Bearer other-password');
        const legacy = await request(app)
            .get('/v1/models')
            .set('Authorization', 'Bearer server-password');

        // Then
        expect(res.statusCode).toEqual(200);
        expect(legacy.statusCode).toEqual(401);
    });

    test('GET /v1/models should return OpenAI-compatible model list', async () => {
        // When
        const res = await request(app)
            .get('/v1/models')
            .set('Authorization', 'Bearer test-password');

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.object).toEqual('list');
        expect(res.body.data[0]).toEqual({
            id: 'opencode/big-pickle',
            name: 'Big Pickle',
            object: 'model',
            created: 1704067200,
            owned_by: 'opencode'
        });
        expect(client.model.list).toHaveBeenCalledTimes(1);
    });

    test('GET /v1/models waits for the initial v2 catalog to populate', async () => {
        client.model.list.mockResolvedValueOnce({ data: [] });

        const res = await request(app).get('/v1/models').set('Authorization', 'Bearer test-password');

        expect(res.body.data[0].id).toBe('opencode/big-pickle');
        expect(client.model.list).toHaveBeenCalledTimes(2);
    });

    test('POST /v1/chat/completions should return chat completion', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Hello' }]
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.object).toEqual('chat.completion');
        expect(res.body.choices[0].message.content).toEqual('Simulated response');
        expect(client.session.create).toHaveBeenCalledWith({
            model: { providerID: 'opencode', id: 'big-pickle' }
        }, { signal: expect.any(AbortSignal) });
    });

    test('POST /v1/chat/completions should preserve multi-slash model IDs', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'openrouter/meta/muse-ember-1.1:free',
                messages: [{ role: 'user', content: 'Hello' }]
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(client.session.create).toHaveBeenCalledWith({
            model: { providerID: 'openrouter', id: 'meta/muse-ember-1.1:free' }
        }, { signal: expect.any(AbortSignal) });
        expect(res.body.model).toEqual('openrouter/meta/muse-ember-1.1:free');
    });

    test('POST /v1/chat/completions should register system prompt via instructions entry', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [
                    { role: 'system', content: 'Be concise.' },
                    { role: 'user', content: 'Hello' }
                ]
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(client.experimental.session.instructions.entry.put).toHaveBeenCalledWith({
            sessionID: 'test-session-id',
            key: 'system',
            value: 'Be concise.'
        }, { signal: expect.any(AbortSignal) });
    });

    test('POST /v1/chat/completions should support streaming with <think> tags', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Hello' }],
                stream: true
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.header['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('data: {"id"');
        expect(res.text).toContain('data: [DONE]');
        expect(res.text).toContain('Simulated');
    });

    test('POST /v1/chat/completions should support streaming with inline reasoning', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test with reasoning' }],
                stream: true
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.header['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('<think>');
        expect(res.text).toContain('</think>');
        expect(res.text).toContain('data: [DONE]');
    });

    test('POST /v1/chat/completions streams v2 tool progress inside think tags', async () => {
        // Given
        const sessionId = 'test-session-id';
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: {} };
            yield { type: 'session.tool.input.started', data: { sessionID: sessionId, id: 'call-1', name: 'bash' } };
            yield { type: 'session.tool.called', data: { sessionID: sessionId, id: 'call-1', input: { command: 'secret-command' } } };
            yield { type: 'session.tool.success', data: { sessionID: sessionId, id: 'call-1', content: [{ text: 'secret-output' }] } };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'Done' } };
            yield { type: 'session.step.ended', data: { sessionID: sessionId, finish: 'stop', tokens: { input: 1, output: 1, reasoning: 0 } } };
            yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
        })());

        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', messages: [{ role: 'user', content: 'Hello' }], stream: true });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('[tool: bash] pending');
        expect(res.text).toContain('[tool: bash] running');
        expect(res.text).toContain('[tool: bash] completed');
        expect(res.text).toContain('</think>');
        expect(res.text).toContain('Done');
        expect(res.text).not.toContain('secret-command');
        expect(res.text).not.toContain('secret-output');
    });

    test('POST /v1/responses preserves text and tool order in the final aggregated text', async () => {
        // Given
        const sessionId = 'test-session-id';
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: {} };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'Before' } };
            yield { type: 'session.tool.called', data: { sessionID: sessionId, id: 'call-1', name: 'bash', input: {} } };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'After' } };
            yield { type: 'session.step.ended', data: { sessionID: sessionId, finish: 'stop', tokens: { input: 1, output: 2, reasoning: 0 } } };
            yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
        })());

        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Hello', stream: true });

        // Then
        expect(res.statusCode).toEqual(200);
        const completedLine = res.text.split('\n').find((line) => line.includes('"type":"response.completed"'));
        const completed = JSON.parse(completedLine.slice('data: '.length));
        const finalText = completed.response.output[0].content[0].text;
        const before = finalText.indexOf('Before');
        const tool = finalText.indexOf('[tool: bash]');
        const after = finalText.indexOf('After');
        expect(before).toBeGreaterThanOrEqual(0);
        expect(tool).toBeGreaterThan(before);
        expect(after).toBeGreaterThan(tool);
        const deltas = res.text.split('\n')
            .filter((line) => line.includes('"type":"response.output_text.delta"'))
            .map((line) => JSON.parse(line.slice('data: '.length)).delta)
            .join('');
        expect(finalText).toBe(deltas);
        const itemDoneLine = res.text.split('\n').find((line) => line.includes('"type":"response.output_item.done"'));
        const itemDone = JSON.parse(itemDoneLine.slice('data: '.length));
        expect(itemDone.item.content[0].text).toBe(deltas);
    });

    test('POST /v1/chat/completions emits final text and reasoning snapshots without deltas or duplication', async () => {
        // Given
        const sessionId = 'test-session-id';
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: {} };
            yield { type: 'session.reasoning.ended', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, text: 'Final thought' } };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'Par' } };
            yield { type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, text: 'Partial answer' } };
            yield { type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, text: 'Partial answer' } };
            yield { type: 'session.step.ended', data: { sessionID: sessionId, finish: 'stop', tokens: { input: 1, output: 3, reasoning: 1 } } };
            yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
        })());

        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', messages: [{ role: 'user', content: 'Hello' }], stream: true });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('Final thought');
        expect(res.text).toContain('Par');
        expect(res.text).toContain('tial answer');
        expect(res.text).not.toContain('Partial answerPartial answer');
        expect(res.text).toContain('data: [DONE]');
    });

    test('POST /v1/responses emits final text and reasoning snapshots without deltas or duplication', async () => {
        // Given
        const sessionId = 'test-session-id';
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: {} };
            yield { type: 'session.reasoning.ended', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, text: 'Final thought' } };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'Par' } };
            yield { type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, text: 'Partial answer' } };
            yield { type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, text: 'Partial answer' } };
            yield { type: 'session.step.ended', data: { sessionID: sessionId, finish: 'stop', tokens: { input: 1, output: 3, reasoning: 1 } } };
            yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
        })());

        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Hello', stream: true });

        // Then
        expect(res.statusCode).toEqual(200);
        const completedLine = res.text.split('\n').find((line) => line.includes('"type":"response.completed"'));
        const completed = JSON.parse(completedLine.slice('data: '.length));
        const finalText = completed.response.output[0].content[0].text;
        expect(finalText).toContain('Final thought');
        expect(finalText).toContain('Partial answer');
        expect(finalText).not.toContain('Partial answerPartial answer');
        const deltas = res.text.split('\n')
            .filter((line) => line.includes('"type":"response.output_text.delta"'))
            .map((line) => JSON.parse(line.slice('data: '.length)).delta)
            .join('');
        expect(finalText).toBe(deltas);
    });

    test('POST /v1/chat/completions should support multimodal content (images) via v2 files', async () => {
        // When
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

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.choices[0].message.content).toEqual('Simulated response');
        expect(client.session.prompt).toHaveBeenCalledWith(expect.objectContaining({
            sessionID: 'test-session-id',
            files: [{ uri: expect.stringMatching(/^data:image\/png;base64,/), name: 'image' }]
        }), { signal: expect.any(AbortSignal) });
    });

    test('POST /v1/chat/completions should not generate empty think tags when reasoning has no content (issue #1)', async () => {
        // Given
        const sessionId = 'test-session-id';
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: { stream: 'test-stream' } };
            yield { type: 'session.reasoning.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'The user is asking' } };
            yield { type: 'session.reasoning.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: ' a simple math question' } };
            yield { type: 'session.reasoning.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: '. The answer is 2.' } };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: '1+1' } };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: ' = 2' } };
            yield { type: 'session.reasoning.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 1, delta: null } };
            yield { type: 'session.reasoning.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 1, delta: undefined } };
            yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
        })());

        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: '1+1=?' }],
                stream: true
            });

        // Then
        expect(res.statusCode).toEqual(200);
        const thinkOpenCount = (res.text.match(/<think>/g) || []).length;
        const thinkCloseCount = (res.text.match(/<\/think>/g) || []).length;
        expect(thinkOpenCount).toEqual(1);
        expect(thinkCloseCount).toEqual(1);
    });

    test('POST /v1/chat/completions should return reasoning tokens when available (non-streaming)', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test with reasoning' }]
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.choices[0].message.content).toContain('<think>\nThinking process...\n</think>\n\nSimulated response');
        expect(res.body.usage.completion_tokens_details.reasoning_tokens).toBeGreaterThan(0);
        expect(res.body.choices[0].message.reasoning_content).toBeUndefined();
    });

    test('POST /v1/responses should return response format in non-streaming and pass instructions', async () => {
        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                instructions: 'Respond in JSON.',
                input: 'Hello'
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.object).toEqual('response');
        expect(res.body.status).toEqual('completed');
        expect(res.body.output[0].type).toEqual('message');
        expect(res.body.output[0].content[0].type).toEqual('output_text');
        expect(client.experimental.session.instructions.entry.put).toHaveBeenCalledWith({
            sessionID: 'test-session-id',
            key: 'system',
            value: 'Respond in JSON.'
        }, { signal: expect.any(AbortSignal) });
    });

    test('POST /v1/responses should support streaming in responses format', async () => {
        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Hello',
                stream: true
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.header['content-type']).toContain('text/event-stream');
        expect(res.text).toContain('"type":"response.created"');
        expect(res.text).toContain('"type":"response.output_text.delta"');
        expect(res.text).toContain('"type":"response.completed"');
        expect(res.text).toContain('data: [DONE]');
    });

    test('POST /v1/responses should support previous_response_id using session.switchModel', async () => {
        // Given
        const first = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'First message'
            });

        expect(first.statusCode).toEqual(200);
        expect(first.body.id).toBeDefined();
        client.session.create.mockClear();

        // When
        const second = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                previous_response_id: first.body.id,
                model: 'openrouter/meta/muse-ember-1.1:free',
                input: 'Follow-up'
            });

        // Then
        expect(second.statusCode).toEqual(200);
        expect(second.body.object).toEqual('response');
        expect(client.session.create).not.toHaveBeenCalled();
        expect(client.session.switchModel).toHaveBeenCalledWith({
            sessionID: 'test-session-id',
            model: { providerID: 'openrouter', id: 'meta/muse-ember-1.1:free' }
        }, { signal: expect.any(AbortSignal) });
    });

    test('POST /v1/responses serializes parallel continuations of the same session', async () => {
        // Given
        const base = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Base' });
        const sessionId = 'test-session-id';
        const releaseFirst = Promise.withResolvers();
        const order = [];
        client.event.subscribe
            .mockImplementationOnce(() => (async function* () {
                order.push('first-start');
                yield { type: 'server.connected', data: {} };
                await releaseFirst.promise;
                yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'First result' } };
                yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
            })())
            .mockImplementationOnce(() => (async function* () {
                order.push('second-start');
                yield { type: 'server.connected', data: {} };
                yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'Second result' } };
                yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
            })());
        let secondSettled = false;
        const first = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'First continuation' })
            .then((res) => {
                order.push('first-end');
                return res;
            });
        await new Promise((resolve) => setTimeout(resolve, 10));
        const second = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'Second continuation' })
            .then((res) => {
                secondSettled = true;
                order.push('second-end');
                return res;
            });

        // When
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(secondSettled).toBe(false);
        order.push('release');
        releaseFirst.resolve();
        const [firstResult, secondResult] = await Promise.all([first, second]);

        // Then
        expect(firstResult.body.output_text).toContain('First result');
        expect(firstResult.body.output_text).not.toContain('Second result');
        expect(secondResult.body.output_text).toContain('Second result');
        expect(secondResult.body.output_text).not.toContain('First result');
        expect(order).toEqual(['first-start', 'release', 'second-start', 'first-end', 'second-end']);
    });

    test('POST /v1/responses keeps the queue after a waiting continuation is cancelled', async () => {
        // Given
        const base = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Base' });
        const sessionId = 'test-session-id';
        const releaseA = Promise.withResolvers();
        const order = [];
        client.event.subscribe
            .mockImplementationOnce(() => (async function* () {
                order.push('a-start');
                yield { type: 'server.connected', data: {} };
                await releaseA.promise;
                yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'A-OUT' } };
                yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
            })())
            .mockImplementationOnce(() => (async function* () {
                order.push('c-start');
                yield { type: 'server.connected', data: {} };
                yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'C-OUT' } };
                yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
            })());
        const a = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'A continuation' })
            .then((res) => res);
        await new Promise((resolve) => setTimeout(resolve, 10));
        const bCall = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'B continuation' });
        const b = bCall.then(
            (res) => ({ res }),
            (error) => ({ error })
        );
        await new Promise((resolve) => setTimeout(resolve, 10));

        // When
        bCall.abort();
        await b;
        await new Promise((resolve) => bCall.app.close(resolve));
        const c = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'C continuation' })
            .then((res) => res);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(order).not.toContain('c-start');
        order.push('release-a');
        releaseA.resolve();
        const [aResult, cResult] = await Promise.all([a, c]);

        // Then
        expect(aResult.body.output_text).toContain('A-OUT');
        expect(cResult.body.output_text).toContain('C-OUT');
        expect(cResult.body.output_text).not.toContain('A-OUT');
        expect(order).toEqual(['a-start', 'release-a', 'c-start']);
    });

    test('POST /v1/responses waits for a slow interrupt before releasing the next continuation', async () => {
        // Given
        const base = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Base' });
        const sessionId = 'test-session-id';
        const order = [];
        client.session.interrupt.mockImplementationOnce(async () => {
            order.push('interrupt-start');
            await new Promise((resolve) => setTimeout(resolve, 40));
            order.push('interrupt-end');
            return { interrupted: true };
        });
        const limited = {
            type: 'session.retry.scheduled',
            data: { sessionID: sessionId, assistantMessageID: 'm1', attempt: 1, error: { status: 429, message: 'Rate limited', retryAfterMs: 1000 } }
        };
        client.event.subscribe
            .mockImplementationOnce(() => (async function* () {
                yield { type: 'server.connected', data: {} };
                yield limited;
            })())
            .mockImplementationOnce(() => (async function* () {
                yield { type: 'server.connected', data: {} };
                yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'B-OUT' } };
                yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
            })());
        const a = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'A continuation' })
            .then((res) => res);
        await new Promise((resolve) => setTimeout(resolve, 10));
        client.session.prompt.mockImplementationOnce(async (input) => {
            order.push('b-prompt');
            return { id: 'msg_user_b', sessionID: input.sessionID, type: 'user' };
        });

        // When
        const b = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'B continuation' })
            .then((res) => res);
        expect((await a).statusCode).toEqual(429);
        const bResult = await b;

        // Then
        expect(bResult.statusCode).toEqual(200);
        expect(bResult.body.output_text).toContain('B-OUT');
        expect(order).toEqual(['interrupt-start', 'interrupt-end', 'b-prompt']);
    });

    test.each(['reject', 'false'])('POST /v1/responses rejects reuse when interruption is not confirmed (%s)', async (outcome) => {
        // Given
        const sessionId = `interrupt-${outcome}-session`;
        client.session.create.mockResolvedValueOnce({ id: sessionId });
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: {} };
            yield { type: 'session.text.delta', data: { sessionID: sessionId, assistantMessageID: 'm1', ordinal: 0, delta: 'Base answer' } };
            yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
        })());
        const base = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'Base' });
        if (outcome === 'reject') {
            client.session.interrupt.mockImplementationOnce(async () => {
                await new Promise((resolve) => setTimeout(resolve, 20));
                throw new Error('Interrupt timed out');
            });
        } else {
            client.session.interrupt.mockImplementationOnce(async () => {
                await new Promise((resolve) => setTimeout(resolve, 20));
                return { interrupted: false };
            });
        }
        client.event.subscribe.mockImplementationOnce(() => (async function* () {
            yield { type: 'server.connected', data: {} };
            yield {
                type: 'session.retry.scheduled',
                data: { sessionID: sessionId, assistantMessageID: 'm1', attempt: 1, error: { status: 429, message: 'Rate limited', retryAfterMs: 1000 } }
            };
        })());
        const first = request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'A continuation' })
            .then((res) => res);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const promptCalls = client.session.prompt.mock.calls.length;
        const subscriptions = client.event.subscribe.mock.calls.length;
        const modelCalls = client.session.switchModel.mock.calls.length;
        const putCalls = client.experimental.session.instructions.entry.put.mock.calls.length;
        const removeCalls = client.experimental.session.instructions.entry.remove.mock.calls.length;

        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: base.body.id, input: 'Unsafe continuation' });

        // Then
        expect((await first).statusCode).toEqual(429);
        expect(res.statusCode).toEqual(502);
        expect(res.body.error.message).toContain('interruption was not confirmed');
        expect(client.session.prompt).toHaveBeenCalledTimes(promptCalls);
        expect(client.event.subscribe).toHaveBeenCalledTimes(subscriptions);
        expect(client.session.switchModel).toHaveBeenCalledTimes(modelCalls);
        expect(client.experimental.session.instructions.entry.put).toHaveBeenCalledTimes(putCalls);
        expect(client.experimental.session.instructions.entry.remove).toHaveBeenCalledTimes(removeCalls);
    });

    test('POST /v1/responses replaces instructions per continuation and clears them when omitted', async () => {
        // Given
        const first = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ model: 'opencode/big-pickle', input: 'First', instructions: 'Old instructions' });
        expect(first.statusCode).toEqual(200);

        // When
        const second = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: first.body.id, input: 'Second without instructions' });

        // Then
        expect(second.statusCode).toEqual(200);
        expect(client.experimental.session.instructions.entry.remove).toHaveBeenCalledWith({
            sessionID: 'test-session-id', key: 'system'
        }, { signal: expect.any(AbortSignal) });

        // When
        const third = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({ previous_response_id: second.body.id, input: 'Third', instructions: 'New instructions' });

        // Then
        expect(third.statusCode).toEqual(200);
        expect(client.experimental.session.instructions.entry.put).toHaveBeenLastCalledWith({
            sessionID: 'test-session-id', key: 'system', value: 'New instructions'
        }, { signal: expect.any(AbortSignal) });
    });

    test('POST /v1/responses should reject invalid previous_response_id', async () => {
        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                previous_response_id: 'resp_invalid',
                input: 'test'
            });

        // Then
        expect(res.statusCode).toEqual(400);
        expect(res.body.error.message).toContain('previous_response_id');
    });

    test('POST /v1/responses should ignore tools and return warning in metadata', async () => {
        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Test',
                tools: [{ type: 'function', function: { name: 'weather' } }]
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.metadata.tools_support).toContain('ignored');
    });

    test('POST /v1/responses should not reject if tools is empty or tool_choice is none', async () => {
        // When
        const res = await request(app)
            .post('/v1/responses')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                input: 'Test',
                tools: [],
                tool_choice: 'none'
            });

        // Then
        expect(res.statusCode).toEqual(200);
    });

    test('POST /v1/chat/completions should ignore tools and return warning in metadata', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test' }],
                tools: [{ type: 'function', function: { name: 'weather' } }]
            });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.body.metadata.tools_support).toContain('ignored');
    });

    test('POST /v1/chat/completions should not reject if tools is empty or tool_choice is none', async () => {
        // When
        const res = await request(app)
            .post('/v1/chat/completions')
            .set('Authorization', 'Bearer test-password')
            .send({
                model: 'opencode/big-pickle',
                messages: [{ role: 'user', content: 'Test' }],
                tools: [],
                tool_choice: 'none'
            });

        // Then
        expect(res.statusCode).toEqual(200);
    });
});

describe('Upstream failures (rate limits and v2 events)', () => {
    const originalEnv = process.env;
    const SID = 'test-session-id';
    let client;

    const connected = { type: 'server.connected', data: { stream: 'test-stream' } };
    const subscription = (events, then) => (options) => (async function* () {
        yield connected;
        for (const event of events) {
            if (options?.signal?.aborted) return;
            yield event;
        }
        if (then && !options?.signal?.aborted) {
            yield* then(options?.signal);
        }
    })();
    const never = () => new Promise(() => {});
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const executionFailed = (error) => ({
        type: 'session.execution.failed',
        data: { sessionID: SID, error }
    });
    const retryScheduled = ({ attempt = 1, at, error }) => ({
        type: 'session.retry.scheduled',
        data: { sessionID: SID, assistantMessageID: 'm1', attempt, at, error }
    });
    const retryStatus = (message, next, attempt = 1) => ({
        type: 'session.status',
        data: { sessionID: SID, status: { type: 'retry', attempt, message, next } }
    });
    const shorten = (name, from, to) => {
        const real = global[name];
        return jest.spyOn(global, name).mockImplementation((fn, ms, ...args) => real(fn, ms === from ? to : ms, ...args));
    };
    const endpoints = [
        ['/v1/chat/completions', { messages: [{ role: 'user', content: 'Hello' }] }],
        ['/v1/responses', { input: 'Hello' }]
    ];
    const goodEvents = [
        { type: 'session.text.delta', data: { sessionID: SID, assistantMessageID: 'm1', ordinal: 0, delta: 'Recovered' } },
        { type: 'session.execution.succeeded', data: { sessionID: SID } }
    ];
    const post = (path, body) => request(app).post(path).set('Authorization', 'Bearer test-password').send(body);
    const chat = (extra = {}) => post('/v1/chat/completions', {
        model: 'opencode/big-pickle',
        messages: [{ role: 'user', content: 'Hello' }],
        ...extra
    });

    beforeEach(() => {
        process.env = { ...originalEnv, OPENCODE_SERVER_PASSWORD: 'test-password' };
        delete process.env.OPENCODE_PASSWORD;
        lastPromptText = '';
        client = OpenCode.make();
        client.session.interrupt.mockClear();
        client.session.prompt.mockClear();
        client.event.subscribe.mockClear();
        delete process.env.WARP_ENABLED;
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    test('createSession interrupts a v2 session completed as the client disconnects', async () => {
        // Given
        const controller = new AbortController();
        const fakeClient = {
            session: {
                create: jest.fn(async () => ({ id: 'late-v2-session' })),
                interrupt: jest.fn(async () => ({ interrupted: true }))
            }
        };
        const pending = createSession(fakeClient, undefined, controller.signal);
        Promise.resolve().then(() => controller.abort());

        // When
        await expect(pending).rejects.toMatchObject({ kind: 'client_disconnect' });
        await new Promise((resolve) => setImmediate(resolve));

        // Then
        expect(fakeClient.session.interrupt).toHaveBeenCalledTimes(1);
        expect(fakeClient.session.interrupt).toHaveBeenCalledWith(
            { sessionID: 'late-v2-session' },
            { signal: expect.any(AbortSignal) }
        );
    });

    test('OpenCode free-tier limit message is treated as a rate limit', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(subscription([
            retryStatus('Free usage exceeded, subscribe to Go https://opencode.ai/go', Date.now() + 3_600_000)
        ]));

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(429);
        expect(res.body.error.code).toEqual('rate_limit_exceeded');
    });

    test('an unrecognised message with a very long retry wait fails instead of hanging', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Something new', Date.now() + 3_600_000)])
        );

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(502);
        expect(client.session.interrupt).toHaveBeenCalled();
    });

    test('streaming chat returns a real 429 with Retry-After and interrupts session', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Rate Limited', Date.now() + 30_000)])
        );

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(429);
        expect(Number(res.header['retry-after'])).toBeGreaterThanOrEqual(29);
        expect(res.body.error.type).toEqual('rate_limit_error');
        expect(client.session.interrupt).toHaveBeenCalledWith(
            { sessionID: SID },
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
    });

    test('session.retry.scheduled with retryAfterMs returns 429 and exact Retry-After', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(subscription([
            retryScheduled({
                attempt: 1,
                at: Date.now() + 20_000,
                error: { type: 'provider.rate-limit', message: 'Too many requests', status: 429, retryAfterMs: 12_500 }
            })
        ]));

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(429);
        expect(res.header['retry-after']).toEqual('13');
        expect(res.body.error.code).toEqual('rate_limit_exceeded');
        expect(client.session.interrupt).toHaveBeenCalled();
    });

    test('non-streaming chat returns 429 while the prompt call is still blocked on retries', async () => {
        // Given
        client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Too Many Requests', Date.now() + 5_000)])
        );

        // When
        const res = await chat();

        // Then
        expect(res.statusCode).toEqual(429);
        expect(res.body.error.code).toEqual('rate_limit_exceeded');
        expect(client.session.interrupt).toHaveBeenCalled();
    });

    test('session.execution.failed with 429 preserves retryAfterMs as Retry-After header', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(subscription([
            executionFailed({
                type: 'provider.free-limit',
                message: 'Slow down',
                status: 429,
                retryAfterMs: 42_000
            })
        ]));

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(429);
        expect(res.header['retry-after']).toEqual('42');
        expect(res.body.error.message).toEqual('Slow down');
    });

    test('session.execution.interrupted returns 502 instead of hanging', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(subscription([
            { type: 'session.execution.interrupted', data: { sessionID: SID, reason: 'shutdown' } }
        ]));

        // When
        const res = await chat();

        // Then
        expect(res.statusCode).toEqual(502);
        expect(res.body.error.message).toContain('shutdown');
    });

    test('repeated non-rate-limit retries give up with a 502', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(subscription(
            Array.from({ length: 4 }, (_, index) => retryScheduled({
                attempt: index + 1,
                at: Date.now() + 1_000,
                error: { type: 'provider.network', message: 'Connection reset' }
            }))
        ));

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(502);
        expect(res.body.error.type).toEqual('api_error');
    });

    test('same retry attempt emitted by both session.retry.scheduled and session.status is counted once', async () => {
        // Given
        const soon = Date.now() + 1_000;
        client.event.subscribe.mockImplementationOnce(subscription([
            retryScheduled({ attempt: 1, at: soon, error: { type: 'provider.network', message: 'Connection reset' } }),
            retryStatus('Connection reset', soon, 1),
            retryScheduled({ attempt: 2, at: soon, error: { type: 'provider.network', message: 'Connection reset' } }),
            retryStatus('Connection reset', soon, 2),
            retryScheduled({ attempt: 3, at: soon, error: { type: 'provider.network', message: 'Connection reset' } }),
            retryStatus('Connection reset', soon, 3),
            ...goodEvents
        ]));

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('Recovered');
    });

    test('a single non-rate-limit retry is tolerated', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Connection reset', Date.now() + 1_000, 1), ...goodEvents])
        );

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.statusCode).toEqual(200);
        expect(res.text).toContain('Recovered');
    });

    test('/v1/responses streaming returns a real 429', async () => {
        // Given
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Rate Limited', Date.now() + 10_000)])
        );

        // When
        const res = await post('/v1/responses', { model: 'opencode/big-pickle', input: 'Hi', stream: true });

        // Then
        expect(res.statusCode).toEqual(429);
        expect(res.body.error.type).toEqual('rate_limit_error');
    });

    test('/v1/responses non-streaming returns a real 429', async () => {
        // Given
        client.session.prompt.mockImplementationOnce(() => new Promise(() => {}));
        client.event.subscribe.mockImplementationOnce(
            subscription([retryStatus('Rate Limited', Date.now() + 10_000)])
        );

        // When
        const res = await post('/v1/responses', { model: 'opencode/big-pickle', input: 'Hi' });

        // Then
        expect(res.statusCode).toEqual(429);
    });

    describe.each(endpoints)('%s', (path, body) => {
        afterEach(() => jest.restoreAllMocks());

        test('a successful prompt answers and closes an idle event stream', async () => {
            // Given
            let signal;
            client.event.subscribe.mockImplementationOnce((options) => {
                signal = options.signal;
                return subscription(goodEvents, async function* () { await never(); })(options);
            });

            // When
            const res = await post(path, body);

            // Then
            expect(res.statusCode).toEqual(200);
            expect(signal.aborted).toBe(true);
        });

        test('the prompt is sent only after the event stream is connected', async () => {
            // Given
            const order = [];
            client.session.prompt.mockImplementationOnce(() => { order.push('prompt'); return never(); });
            client.event.subscribe.mockImplementationOnce(() => (async function* () {
                await sleep(20);
                order.push('connected');
                yield connected;
                yield retryStatus('Rate Limited', Date.now() + 10_000);
            })());

            // When
            const res = await post(path, { ...body, stream: true });

            // Then
            expect(res.statusCode).toEqual(429);
            expect(order).toEqual(['connected', 'prompt']);
        });

        test('an event stream that never connects ends in a 502', async () => {
            // Given
            shorten('setTimeout', 10_000, 20);
            client.event.subscribe.mockImplementationOnce(() => (async function* () { await never(); })());

            // When
            const res = await post(path, { ...body, stream: true });

            // Then
            expect(res.statusCode).toEqual(502);
        });

        test.each([true, false])('a failed prompt call throwing client error ends the request without an event (stream: %s)', async (stream) => {
            // Given
            client.session.prompt.mockImplementationOnce(async () => {
                throw Object.assign(new Error('boom'), { status: 500 });
            });
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            // When
            const res = await post(path, { ...body, stream });

            // Then
            expect(res.statusCode).toEqual(500);
            expect(res.body.error.message).toEqual('boom');
        });

        test.each([true, false])('a declared InvalidRequestError thrown by session.prompt returns 400 (stream: %s)', async (stream) => {
            // Given
            client.session.prompt.mockImplementationOnce(async () => {
                throw Object.assign(new Error('Invalid prompt'), { _tag: 'InvalidRequestError', name: 'InvalidRequestError' });
            });
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            // When
            const res = await post(path, { ...body, stream });

            // Then
            expect(res.statusCode).toEqual(400);
            expect(res.body.error.message).toEqual('Invalid prompt');
        });

        test('a short idle setting does not reject before the subscription timeout', async () => {
            // Given
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '500';
            const realSetTimeout = global.setTimeout;
            jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...args) =>
                realSetTimeout(fn, ms === 500 ? 20 : (ms === 10_000 ? 40 : ms), ...args));
            client.event.subscribe.mockImplementationOnce(() => ({
                [Symbol.asyncIterator]: () => ({ next: () => never() })
            }));

            // When
            const res = await post(path, body);

            // Then
            expect(res.statusCode).toEqual(502);
            expect(res.body.error.message).toEqual('OpenCode event stream is unavailable');
        });

        test.each([true, false])('a premature event stream close before completion returns 502 (stream: %s)', async (stream) => {
            // Given
            client.event.subscribe.mockImplementationOnce(subscription([]));

            // When
            const res = await post(path, { ...body, stream });

            // Then
            expect(res.statusCode).toEqual(502);
            expect(res.body.error.message).toContain('closed before completion');
            expect(client.session.interrupt).toHaveBeenCalledWith(
                { sessionID: SID },
                { signal: expect.any(AbortSignal) }
            );
        });

        test.each([true, false])('an idle v2 event stream times out and interrupts the session (stream: %s)', async (stream) => {
            // Given
            process.env.UPSTREAM_IDLE_TIMEOUT_MS = '10000';
            shorten('setTimeout', 10_000, 20);
            shorten('setInterval', 15_000, 5);
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }));

            // When
            const res = await post(path, { ...body, stream });

            // Then
            expect(res.statusCode).toEqual(stream ? 200 : 504);
            expect(res.text).toContain('Upstream timed out: no progress for 10000 ms');
            expect(client.session.interrupt).toHaveBeenCalledWith(
                { sessionID: SID },
                { signal: expect.any(AbortSignal) }
            );
        });

        test.each([true, false])('a client disconnect during v2 subscription interrupts the session (stream: %s)', async (stream) => {
            // Given
            let eventSignal;
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return (async function* () { await never(); })();
            });
            const call = post(path, { ...body, stream });
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && !eventSignal; i++) await sleep(5);

            // When
            call.abort();
            const { error } = await pending;
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && client.session.interrupt.mock.calls.length === 0; i++) await sleep(5);

            // Then
            expect(error).toBeDefined();
            expect(client.session.prompt).not.toHaveBeenCalled();
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.interrupt).toHaveBeenCalledWith(
                { sessionID: SID },
                { signal: expect.any(AbortSignal) }
            );
        });

        test.each([true, false])('a client disconnect during v2 progress interrupts the session (stream: %s)', async (stream) => {
            // Given
            let eventSignal;
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return subscription([], async function* () {
                    for (let i = 0; i < 20; i++) {
                        await sleep(5);
                        yield { type: 'session.text.delta', data: { sessionID: SID, assistantMessageID: 'm1', ordinal: 0, delta: 'progress ' } };
                    }
                    await new Promise(() => {});
                })();
            });
            const call = post(path, { ...body, stream });
            const pending = call.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && (!eventSignal || client.session.prompt.mock.calls.length === 0); i++) await sleep(5);
            const promptOptions = client.session.prompt.mock.calls.at(-1)[1];

            // When
            call.abort();
            const { error } = await pending;
            await new Promise((resolve) => call.app.close(resolve));
            for (let i = 0; i < 20 && !eventSignal.aborted; i++) await sleep(5);

            // Then
            expect(error).toBeDefined();
            expect(promptOptions.signal.aborted).toBe(true);
            expect(eventSignal.aborted).toBe(true);
            expect(client.session.interrupt).toHaveBeenCalledWith(
                { sessionID: SID },
                { signal: expect.any(AbortSignal) }
            );
        });

        test('an interrupt that never settles does not delay the error', async () => {
            // Given
            client.session.interrupt.mockImplementationOnce(never);
            client.event.subscribe.mockImplementationOnce(
                subscription([retryStatus('Rate Limited', Date.now() + 10_000)])
            );

            // When
            const res = await post(path, { ...body, stream: true });

            // Then
            expect(res.statusCode).toEqual(429);
        });

        test('a failure after the first keepalive is sent as an SSE event', async () => {
            // Given
            shorten('setInterval', 15_000, 5);
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                await sleep(40);
                yield retryStatus('Rate Limited', Date.now() + 10_000);
            }));

            // When
            const res = await post(path, { ...body, stream: true });

            // Then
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
        // Given
        client.event.subscribe.mockImplementationOnce(subscription([
            executionFailed({ message: 'Slow down', status: 429, responseHeaders: { 'retry-after': value } })
        ]));

        // When
        const res = await chat({ stream: true });

        // Then
        expect(res.header['retry-after']).toMatch(/^\d+$/);
        expect(Number(res.header['retry-after'])).toBeGreaterThanOrEqual(min);
        expect(Number(res.header['retry-after'])).toBeLessThanOrEqual(max);
    });

    describe('WARP recovery with v2 events', () => {
        const limited = retryScheduled({ error: { status: 429, message: 'Rate limited', retryAfterMs: 30000 } });
        const recovered = goodEvents.map(event => ({ ...event, data: { ...event.data, sessionID: 'fresh' } }));
        beforeEach(() => {
            process.env.WARP_ENABLED = 'true';
            switchToWarp.mockReset().mockResolvedValue({ changed: true });
        });

        describe.each(endpoints)('%s', (path, body) => {
            test.each([true, false])('replays in a fresh session and ignores old events (stream: %s)', async stream => {
                client.session.create.mockResolvedValueOnce({ id: SID }).mockResolvedValueOnce({ id: 'fresh' });
                const stale = { type: 'session.text.delta', data: { sessionID: SID, delta: 'stale' } };
                client.event.subscribe
                    .mockImplementationOnce(subscription(stream ? [limited] : [stale, limited]))
                    .mockImplementationOnce(subscription([stale, ...recovered]));

                const res = await post(path, { ...body, stream });

                expect(res.statusCode).toBe(200);
                expect(res.text).toContain('Recovered');
                expect(res.text).not.toContain('stale');
                expect(switchToWarp).toHaveBeenCalledWith(30);
                expect(client.session.interrupt).toHaveBeenCalledTimes(1);
                expect(client.session.prompt.mock.calls.map(([input]) => input.sessionID)).toEqual([SID, 'fresh']);
            });

            test('does not replay streamed content', async () => {
                client.event.subscribe.mockImplementationOnce(subscription([goodEvents[0], limited]));
                const res = await post(path, { ...body, stream: true });
                expect(res.text).toContain('rate_limit_error');
                expect(switchToWarp).not.toHaveBeenCalled();
            });
        });

        test('stores the renewed session for continuations and never replays a continuation', async () => {
            client.session.create.mockResolvedValueOnce({ id: SID }).mockResolvedValueOnce({ id: 'fresh' });
            client.event.subscribe.mockImplementationOnce(subscription([limited]))
                .mockImplementationOnce(subscription(recovered))
                .mockImplementationOnce(subscription([{ ...limited, data: { ...limited.data, sessionID: 'fresh' } }]));
            const first = await post('/v1/responses', { input: 'Hi', instructions: 'Be concise.' });
            expect(client.experimental.session.instructions.entry.put).toHaveBeenLastCalledWith({
                sessionID: 'fresh', key: 'system', value: 'Be concise.'
            }, { signal: expect.any(AbortSignal) });

            const res = await post('/v1/responses', { input: 'Again', previous_response_id: first.body.id });

            expect(res.statusCode).toBe(429);
            expect(switchToWarp).toHaveBeenCalledTimes(1);
            expect(client.session.prompt.mock.calls.at(-1)[0].sessionID).toBe('fresh');
        });

        test('stops after one switch when prompt submission fails and the next session is limited', async () => {
            client.session.prompt.mockRejectedValueOnce(Object.assign(new Error('Rate limited'), { status: 429 }));
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () { await never(); }))
                .mockImplementationOnce(subscription([limited]));
            const res = await chat();
            expect(res.statusCode).toBe(429);
            expect(switchToWarp).toHaveBeenCalledTimes(1);
            expect(client.session.prompt).toHaveBeenCalledTimes(2);
        });

        test('keeps the original error if the route does not change', async () => {
            switchToWarp.mockResolvedValueOnce({ changed: false });
            client.event.subscribe.mockImplementationOnce(subscription([limited]));
            const res = await chat();
            expect(res.statusCode).toBe(429);
            expect(client.session.prompt).toHaveBeenCalledTimes(1);
        });

        test('keeps the next prompt waiting for the real switch after the initiator disconnects', async () => {
            // Given
            const switchResult = Promise.withResolvers();
            let eventSignal;
            switchToWarp.mockImplementationOnce(() => switchResult.promise);
            client.event.subscribe.mockImplementationOnce((options) => {
                eventSignal = options.signal;
                return subscription([limited])(options);
            });
            const first = chat();
            const abandoned = first.then(
                (res) => ({ res }),
                (error) => ({ error })
            );
            for (let i = 0; i < 20 && switchToWarp.mock.calls.length === 0; i++) await sleep(5);
            first.abort();
            await abandoned;
            await new Promise((resolve) => first.app.close(resolve));
            for (let i = 0; i < 20 && !eventSignal.aborted; i++) await sleep(5);

            // When
            const second = chat().then((res) => res);
            for (let i = 0; i < 20 && client.event.subscribe.mock.calls.length < 2; i++) await sleep(5);
            expect(client.session.prompt).toHaveBeenCalledTimes(1);
            switchResult.resolve({ changed: false });

            // Then
            expect((await second).statusCode).toBe(200);
            expect(client.session.prompt).toHaveBeenCalledTimes(2);
            expect(switchToWarp).toHaveBeenCalledTimes(1);
        });

        test('does not switch during another active prompt', async () => {
            const ready = Promise.withResolvers();
            const finish = Promise.withResolvers();
            client.event.subscribe.mockImplementationOnce(subscription([], async function* () {
                ready.resolve();
                await finish.promise;
                yield* goodEvents;
            })).mockImplementationOnce(subscription([limited]));
            const healthy = chat().then(res => res);
            await ready.promise;

            const res = await chat();
            finish.resolve();

            expect((await healthy).statusCode).toBe(200);
            expect(res.statusCode).toBe(429);
            expect(switchToWarp).not.toHaveBeenCalled();
        });
    });
});

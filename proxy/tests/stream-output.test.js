import { createStreamOutput } from '../stream-output.js';

const SID = 'session-one';

function setup() {
    const session = { id: SID };
    const output = createStreamOutput(session);
    return { session, output };
}

function partUpdated(part, delta) {
    return { type: 'message.part.updated', properties: { part, delta } };
}

function partDelta(partID, delta, overrides = {}) {
    return {
        type: 'message.part.delta',
        properties: { sessionID: SID, messageID: 'assistant-message', partID, field: 'text', delta, ...overrides }
    };
}

function messageUpdated(overrides = {}) {
    return {
        type: 'message.updated',
        properties: {
            info: { id: 'assistant-message', sessionID: SID, role: 'assistant', ...overrides }
        }
    };
}

test('modern snapshots and deltas produce text once without repeating the final snapshot', () => {
    const { output } = setup();
    const part = { id: 'text-part', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };

    expect(output.consume(partUpdated(part))).toEqual([]);
    expect(output.consume(partDelta('text-part', 'Hello'))).toEqual([{ kind: 'text', text: 'Hello' }]);
    expect(output.consume(partDelta('text-part', ' world'))).toEqual([{ kind: 'text', text: ' world' }]);
    expect(output.consume(partUpdated({ ...part, text: 'Hello world' }))).toEqual([]);
    expect(output.consume(messageUpdated({ finish: 'stop' }))).toEqual([{ kind: 'done', finish: 'stop' }]);
});

test('legacy reasoning deltas and cumulative snapshots are deduplicated', () => {
    const { output } = setup();
    const part = { id: 'reasoning-part', messageID: 'assistant-message', sessionID: SID, type: 'reasoning', text: '' };

    expect(output.consume(partUpdated(part, 'Think'))).toEqual([{ kind: 'reasoning', text: 'Think' }]);
    expect(output.consume(partUpdated({ ...part, text: 'Think' }, 'ing'))).toEqual([{ kind: 'reasoning', text: 'ing' }]);
    expect(output.consume(partUpdated({ ...part, text: 'Thinking' }))).toEqual([]);
});

test('orphan deltas and events from another session are ignored', () => {
    const { output } = setup();

    expect(output.consume(partDelta('unknown-part', 'lost'))).toEqual([]);
    expect(output.consume(partDelta('text-part', 'other', { sessionID: 'other-session' }))).toEqual([]);
});

test('tool lifecycle updates enter reasoning without raw input or output', () => {
    const { output } = setup();
    const part = {
        id: 'tool-part',
        messageID: 'assistant-message',
        sessionID: SID,
        type: 'tool',
        tool: 'bash',
        state: { status: 'running', input: { command: 'secret-command' }, time: { start: 1 } }
    };

    const running = output.consume(partUpdated(part));
    expect(running).toHaveLength(1);
    expect(running[0].kind).toBe('reasoning');
    expect(running[0].text).toContain('[tool: bash] running');
    expect(output.consume(partUpdated(part))).toEqual([]);

    const completed = output.consume(partUpdated({
        ...part,
        state: {
            status: 'completed',
            input: { command: 'secret-command' },
            title: 'npm test',
            output: 'secret-output',
            metadata: {},
            time: { start: 1, end: 2 }
        }
    }));
    expect(completed[0].text).toContain('[tool: bash] completed: npm test');
    expect(completed[0].text).not.toContain('secret-command');
    expect(completed[0].text).not.toContain('secret-output');
});

test('a failed tool includes a concise error in reasoning', () => {
    const { output } = setup();
    const part = {
        id: 'tool-part',
        messageID: 'assistant-message',
        sessionID: SID,
        type: 'tool',
        tool: 'read',
        state: { status: 'error', error: 'File not found', input: {}, time: { start: 1, end: 2 } }
    };

    expect(output.consume(partUpdated(part))[0].text).toContain('[tool: read] failed: File not found');
});

test('user prompt parts and synthetic text are not streamed back', () => {
    const { output } = setup();
    output.consume(messageUpdated({ id: 'user-message', role: 'user' }));
    const userPart = { id: 'user-part', messageID: 'user-message', sessionID: SID, type: 'text', text: 'My prompt' };

    expect(output.consume(partUpdated(userPart))).toEqual([]);
    expect(output.consume(partDelta('user-part', 'My prompt', { messageID: 'user-message' }))).toEqual([]);
    expect(output.consume(partUpdated({
        id: 'synthetic-part',
        messageID: 'assistant-message',
        sessionID: SID,
        type: 'text',
        text: 'Synthetic instruction',
        synthetic: true
    }))).toEqual([]);
});

test('a trimmed or rewritten final snapshot never repeats streamed content', () => {
    const { output } = setup();
    const part = { id: 'text-part', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };

    output.consume(partUpdated(part));
    expect(output.consume(partDelta('text-part', 'Hello world\n'))).toEqual([{ kind: 'text', text: 'Hello world\n' }]);
    expect(output.consume(partUpdated({ ...part, text: 'Hello world' }))).toEqual([]);
    expect(output.consume(partUpdated({ ...part, text: 'Rewritten answer' }))).toEqual([]);
});

test('trimmed reasoning is not repeated in the final snapshot', () => {
    const { output } = setup();
    const part = { id: 'reasoning-part', messageID: 'assistant-message', sessionID: SID, type: 'reasoning', text: '' };

    output.consume(partUpdated(part));
    output.consume(partDelta('reasoning-part', 'Thinking\n'));
    expect(output.consume(partUpdated({ ...part, text: 'Thinking' }))).toEqual([]);
});

test('length finishes the response but tool-calls continues', () => {
    const { output } = setup();

    expect(output.consume(messageUpdated({ finish: 'tool-calls' }))).toEqual([]);
    expect(output.consume(messageUpdated({ finish: 'length' }))).toEqual([{ kind: 'done', finish: 'length' }]);
});

test('a removed part cannot emit late deltas', () => {
    const { output } = setup();
    const part = { id: 'text-part', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };
    output.consume(partUpdated(part));

    expect(output.consume({
        type: 'message.part.removed',
        properties: { sessionID: SID, messageID: 'assistant-message', partID: part.id }
    })).toEqual([]);
    expect(output.consume(partDelta(part.id, 'late'))).toEqual([]);
});

test('a WARP session renewal resets prior parts and ignores the old session', () => {
    const { session, output } = setup();
    const part = { id: 'shared-part', messageID: 'assistant-message', sessionID: SID, type: 'text', text: '' };
    output.consume(partUpdated(part));
    output.consume(partDelta('shared-part', 'old'));

    session.id = 'session-two';
    expect(output.consume(partDelta('shared-part', 'ignored'))).toEqual([]);
    expect(output.consume(partUpdated({ ...part, sessionID: 'session-two' }))).toEqual([]);
    expect(output.consume(partDelta('shared-part', 'new', { sessionID: 'session-two' })))
        .toEqual([{ kind: 'text', text: 'new' }]);
});

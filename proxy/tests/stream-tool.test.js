import { createToolStream } from '../stream-tool.js';

test('v2 tool lifecycle emits concise pending, running, completed and failed updates once', () => {
    const tools = createToolStream();

    expect(tools.consume({ type: 'session.tool.input.started', data: { id: 'call-1', name: 'bash' } }))
        .toBe('\n[tool: bash] pending\n');
    expect(tools.consume({ type: 'session.tool.input.started', data: { id: 'call-1', name: 'bash' } })).toBeNull();
    expect(tools.consume({ type: 'session.tool.called', data: { id: 'call-1', input: { command: 'secret' } } }))
        .toBe('\n[tool: bash] running\n');
    expect(tools.consume({ type: 'session.tool.success', data: { id: 'call-1', content: [{ text: 'secret-output' }] } }))
        .toBe('\n[tool: bash] completed\n');
    expect(tools.consume({ type: 'session.tool.failed', data: { id: 'call-1', error: { message: 'Permission denied' } } }))
        .toBe('\n[tool: bash] failed: Permission denied\n');
});

test('tool updates hide raw input and output and reset cleanly', () => {
    const tools = createToolStream();
    const called = tools.consume({ type: 'session.tool.called', data: { id: 'call-2', name: 'grep', input: { pattern: 'secret-pattern' } } });

    expect(called).toBe('\n[tool: grep] running\n');
    expect(called).not.toContain('secret-pattern');
    const completed = tools.consume({
        type: 'session.tool.success',
        data: { id: 'call-2', content: [{ text: 'secret-output' }] }
    });
    expect(completed).not.toContain('secret-output');

    tools.reset();
    expect(tools.consume({ type: 'session.tool.called', data: { id: 'call-2', name: 'grep', input: {} } }))
        .toBe('\n[tool: grep] running\n');
});

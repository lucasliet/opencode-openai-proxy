import { createBlockTracker } from '../stream-blocks.js';

test('final snapshots emit full text only when deltas are absent', () => {
    const blocks = createBlockTracker();

    expect(blocks.finish('text', { assistantMessageID: 'm1', ordinal: 0, text: 'Complete answer' }))
        .toBe('Complete answer');
    expect(blocks.finish('text', { assistantMessageID: 'm1', ordinal: 0, text: 'Complete answer' }))
        .toBe('');
});

test('final snapshots emit only missing suffixes and never repeat trimmed text', () => {
    const blocks = createBlockTracker();
    blocks.append('text', { assistantMessageID: 'm1', ordinal: 0, delta: 'Partial ' });
    blocks.append('text', { assistantMessageID: 'm1', ordinal: 0, delta: 'ans' });

    expect(blocks.finish('text', { assistantMessageID: 'm1', ordinal: 0, text: 'Partial answer' }))
        .toBe('wer');
    expect(blocks.finish('reasoning', { assistantMessageID: 'm1', ordinal: 0, text: 'Partial answer' }))
        .toBe('Partial answer');
    expect(blocks.finish('text', { assistantMessageID: 'm1', ordinal: 0, text: 'Partial ans' }))
        .toBe('');
});

test('text and reasoning with the same message and ordinal stay isolated', () => {
    const blocks = createBlockTracker();
    blocks.append('reasoning', { assistantMessageID: 'm1', ordinal: 0, delta: 'Think' });
    blocks.append('text', { assistantMessageID: 'm1', ordinal: 0, delta: 'Answer' });

    expect(blocks.finish('reasoning', { assistantMessageID: 'm1', ordinal: 0, text: 'Thinking' }))
        .toBe('ing');
    expect(blocks.finish('text', { assistantMessageID: 'm1', ordinal: 0, text: 'Answer' }))
        .toBe('');
});

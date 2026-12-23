import crypto from 'crypto';
import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import axios from 'axios';
import { OpenCode } from '@opencode/client';
import { createBlockTracker } from './stream-blocks.js';
import { createToolStream } from './stream-tool.js';
import {
    UpstreamError,
    KEEPALIVE_MS,
    createSession,
    promptWithWatch,
    streamPrompt,
    sendUpstreamError
} from './upstream.js';

const app = express();
const TARGET_PORT = 4097;
const DEFAULT_PROVIDER_ID = 'opencode';
const DEFAULT_MODEL_ID = 'big-pickle';
const DEFAULT_MODEL_CREATED_UNIX = 1704067200;
const RESPONSE_STATE_TTL_MS = 30 * 60 * 1000;
const responseState = new Map();
const sessionTurns = new Map();
const blockedSessions = new Set();

app.use(cors());
app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

setInterval(() => {
    const now = Date.now();
    for (const [id, state] of responseState.entries()) {
        if (state.expiresAt <= now) {
            responseState.delete(id);
        }
    }
}, 60 * 1000).unref();

/**
 * Resolves the configured OpenCode server password from v1 or v2 environment variables.
 *
 * @returns {string | undefined} Configured server password, if set
 */
function getServerPassword() {
    return process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD;
}

/**
 * Downloads an image and returns it as a data URI.
 * If the input is already a data URI, it returns it directly.
 *
 * @param {string} url The image URL or data URI
 * @returns {Promise<string>} The image as a data URI
 */
async function getImageDataUri(url) {
    if (url.startsWith('data:')) {
        return url;
    }
    try {
        const response = await axios.get(url, { responseType: 'arraybuffer' });
        const contentType = response.headers['content-type'] || 'image/jpeg';
        const base64 = Buffer.from(response.data, 'binary').toString('base64');
        return `data:${contentType};base64,${base64}`;
    } catch (error) {
        console.error(`Failed to fetch image from ${url}:`, error.message);
        throw new Error(`Failed to fetch image: ${url}`);
    }
}

/**
 * Creates and returns an OpenCode v2 client configured with target URL and Basic authentication.
 *
 * @returns {object} The OpenCode v2 client
 */
function getClient() {
    const serverPassword = getServerPassword();
    const targetPort = process.env.OPENCODE_SERVER_PORT || TARGET_PORT;
    const baseUrl = process.env.OPENCODE_SERVER_URL || `http://127.0.0.1:${targetPort}`;
    const headers = {};

    if (serverPassword) {
        headers['Authorization'] = 'Basic ' + Buffer.from(`opencode:${serverPassword}`).toString('base64');
    }

    return OpenCode.make({ baseUrl, headers });
}

/**
 * Splits a `provider/model` identifier on the first slash so model IDs containing slashes remain intact.
 *
 * @param {string | undefined} model Requested OpenAI model string
 * @returns {{ providerId: string, modelId: string }} Parsed provider and model identifiers
 */
function parseModel(model) {
    if (typeof model === 'string') {
        const slashIndex = model.indexOf('/');
        if (slashIndex > 0 && slashIndex < model.length - 1) {
            return {
                providerId: model.slice(0, slashIndex),
                modelId: model.slice(slashIndex + 1)
            };
        }
    }

    return { providerId: DEFAULT_PROVIDER_ID, modelId: DEFAULT_MODEL_ID };
}

/**
 * Extracts text transcript, system instructions, and v2 file attachments from OpenAI-style messages.
 *
 * @param {Array<{ role: string, content: string | Array<Record<string, any>> }>} messages Request messages
 * @returns {Promise<{ files: Array<{ uri: string, name: string }>, fullPromptText: string, systemPrompt: string }>} Prompt inputs
 */
async function buildPromptFilesAndSystem(messages) {
    const files = [];
    let fullPromptText = '';
    let systemPrompt = '';

    for (const message of messages) {
        if (message.role === 'system' || message.role === 'developer') {
            if (typeof message.content === 'string') {
                systemPrompt += `${message.content}\n`;
            } else if (Array.isArray(message.content)) {
                systemPrompt += `${message.content.map((part) => part.text || '').join('\n')}\n`;
            }
            continue;
        }

        const roleLabel = message.role === 'assistant' ? 'Assistant' : 'User';

        if (typeof message.content === 'string') {
            fullPromptText += `${roleLabel}: ${message.content}\n\n`;
            continue;
        }

        if (!Array.isArray(message.content)) {
            continue;
        }

        for (const part of message.content) {
            if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
                const text = part.text || '';
                fullPromptText += `${roleLabel}: ${text}\n\n`;
            } else if (part.type === 'image_url' || part.type === 'input_image') {
                const url =
                    typeof part.image_url === 'string'
                        ? part.image_url
                        : part.image_url?.url || part.url;

                if (!url) {
                    continue;
                }

                try {
                    const dataUri = await getImageDataUri(url);
                    files.push({
                        uri: dataUri,
                        name: 'image'
                    });
                    fullPromptText += `${roleLabel}: [Image attached]\n\n`;
                } catch (error) {
                    console.warn('Skipping image due to error:', error.message);
                }
            }
        }
    }

    return {
        files,
        fullPromptText: fullPromptText.trim(),
        systemPrompt: systemPrompt.trim()
    };
}

/**
 * Normalizes OpenAI Responses API `input` and `instructions` into an array of chat messages.
 *
 * @param {{ input: any, instructions?: string }} params Responses request parameters
 * @returns {Array<{ role: string, content: any }>} Normalized messages
 */
function normalizeResponsesInputToMessages({ input, instructions }) {
    const messages = [];

    if (instructions && typeof instructions === 'string') {
        messages.push({ role: 'system', content: instructions });
    }

    if (typeof input === 'string') {
        messages.push({ role: 'user', content: input });
        return messages;
    }

    if (input && typeof input === 'object' && !Array.isArray(input) && input.role && input.content !== undefined) {
        messages.push({ role: input.role, content: input.content });
        return messages;
    }

    if (!Array.isArray(input)) {
        return messages;
    }

    for (const item of input) {
        if (typeof item === 'string') {
            messages.push({ role: 'user', content: item });
            continue;
        }

        if (!item || typeof item !== 'object') {
            continue;
        }

        if (item.type === 'message') {
            messages.push({ role: item.role || 'user', content: item.content || '' });
            continue;
        }

        if (item.type === 'input_text') {
            messages.push({
                role: 'user',
                content: [{ type: 'input_text', text: item.text || '' }]
            });
            continue;
        }

        if (item.type === 'input_image') {
            messages.push({
                role: 'user',
                content: [{ type: 'input_image', image_url: item.image_url || item.url || '' }]
            });
            continue;
        }

        if (item.role && item.content !== undefined) {
            messages.push({ role: item.role, content: item.content });
        }
    }

    return messages;
}

/**
 * Watches premature HTTP client disconnects and cleans listeners on every response finish.
 *
 * @param {import('express').Response} res Express response
 * @returns {{ signal: AbortSignal, stop: () => void }} Disconnect signal and cleanup
 */
function watchClientDisconnect(res) {
    const controller = new AbortController();
    const stop = () => {
        res.off('close', onClose);
        res.off('finish', stop);
    };
    const onClose = () => {
        if (!res.writableEnded) controller.abort();
        stop();
    };
    if (res.destroyed) controller.abort();
    else res.once('close', onClose);
    res.once('finish', stop);
    return { signal: controller.signal, stop };
}

/**
 * Creates a new OpenCode v2 session or switches the model on an existing session,
 * and registers durable system instructions when provided.
 *
 * @param {object} client OpenCode v2 client instance
 * @param {{ existingSessionId?: string, providerId: string, modelId: string, systemPrompt: string }} options Session configuration
 * @returns {Promise<string>} Ready session ID
 */
async function prepareSession(client, { existingSessionId, providerId, modelId, systemPrompt, signal }) {
    const modelRef = { providerID: providerId, id: modelId };
    let sessionId = existingSessionId;

    if (!sessionId) {
        sessionId = await createSession(client, { model: modelRef }, signal);
    } else {
        await client.session.switchModel({ sessionID: sessionId, model: modelRef }, { signal });
    }

    if (systemPrompt) {
        await client.experimental.session.instructions.entry.put({
            sessionID: sessionId,
            key: 'system',
            value: systemPrompt
        }, { signal });
    } else if (existingSessionId) {
        await client.experimental.session.instructions.entry.remove({
            sessionID: sessionId,
            key: 'system'
        }, { signal });
    }

    return sessionId;
}

/**
 * Serializes continuations that share a session so model, instructions, and events cannot mix.
 *
 * @param {string | undefined} sessionId Existing session ID, if this is a continuation
 * @param {AbortSignal} signal Client disconnect signal
 * @returns {Promise<() => void>} Idempotent queue release
 */
async function acquireSessionTurn(sessionId, signal) {
    if (!sessionId) return () => {};
    if (blockedSessions.has(sessionId)) {
        throw new UpstreamError({
            status: 502,
            kind: 'upstream',
            message: 'Session cannot be continued because its previous interruption was not confirmed'
        });
    }
    const previous = sessionTurns.get(sessionId) || Promise.resolve();
    let releaseCurrent;
    const current = new Promise((resolve) => { releaseCurrent = resolve; });
    sessionTurns.set(sessionId, current);
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        if (sessionTurns.get(sessionId) === current) sessionTurns.delete(sessionId);
        releaseCurrent();
    };
    let onDisconnect;
    const disconnected = new Promise((resolve) => {
        onDisconnect = () => resolve(true);
        if (signal.aborted) onDisconnect();
        else signal.addEventListener('abort', onDisconnect, { once: true });
    });
    try {
        const abandoned = await Promise.race([previous, disconnected]);
        if (abandoned === true || signal.aborted) {
            previous.then(release, release);
            throw new UpstreamError({ status: 499, kind: 'client_disconnect', message: 'Client disconnected' });
        }
        if (blockedSessions.has(sessionId)) {
            release();
            throw new UpstreamError({
                status: 502,
                kind: 'upstream',
                message: 'Session cannot be continued because its previous interruption was not confirmed'
            });
        }
        return release;
    } finally {
        signal.removeEventListener('abort', onDisconnect);
    }
}

/**
 * Prepare a turn that can replay the original input in a fresh session.
 *
 * @param {object} client OpenCode v2 client instance
 * @param {object} res Client response
 * @param {object} options Model, instructions, input and optional continuation
 * @returns {Promise<object>} Session state shared with the event reader
 */
async function prepareTurn(client, res, { fullPromptText, files, ...options }) {
    const disconnect = watchClientDisconnect(res);
    let release;
    try {
        release = await acquireSessionTurn(options.existingSessionId, disconnect.signal);
        const turn = {
            id: await prepareSession(client, { ...options, signal: disconnect.signal }),
            signal: disconnect.signal,
            release,
            onInterruptFailed: () => blockedSessions.add(options.existingSessionId),
            closed: () => disconnect.signal.aborted || res.destroyed,
            canRetry: () => !options.existingSessionId && !disconnect.signal.aborted && !res.headersSent,
            renew: async () => {
                turn.id = await prepareSession(client, { ...options, signal: disconnect.signal });
            },
            fire: (signal) => client.session.prompt({
                sessionID: turn.id,
                text: fullPromptText,
                ...(files.length > 0 ? { files } : {})
            }, {
                signal: signal ? AbortSignal.any([disconnect.signal, signal]) : disconnect.signal
            })
        };
        res.once('close', () => turn.close?.());
        return turn;
    } catch (error) {
        release?.();
        throw error;
    }
}

/**
 * Stores response-to-session mapping for Responses API `previous_response_id` continuation.
 *
 * @param {string} responseId Generated OpenAI response ID
 * @param {{ sessionId: string, model: string }} state Session state to store
 * @returns {void}
 */
function storeResponseState(responseId, state) {
    responseState.set(responseId, {
        ...state,
        expiresAt: Date.now() + RESPONSE_STATE_TTL_MS
    });
}

/**
 * Retrieves non-expired session state for a `previous_response_id`.
 *
 * @param {string} responseId Previously issued response ID
 * @returns {{ sessionId: string, model: string, expiresAt: number } | null} Stored state or null
 */
function getResponseState(responseId) {
    const state = responseState.get(responseId);
    if (!state) {
        return null;
    }

    if (state.expiresAt <= Date.now()) {
        responseState.delete(responseId);
        return null;
    }

    return state;
}

/**
 * Formats reasoning and answer text into inline `<think>` output when reasoning is present.
 *
 * @param {string} content Assistant answer text
 * @param {string} reasoningContent Assistant reasoning text
 * @returns {string} Combined text output
 */
function buildResponsesOutputText(content, reasoningContent) {
    if (!reasoningContent) {
        return content;
    }

    return `<think>\n${reasoningContent}\n</think>\n\n${content}`;
}

/**
 * Resolves input, output, reasoning, and total token counts using provider metrics when available
 * and falling back to character-length estimation.
 *
 * @param {string} promptText Prompt text sent to OpenCode
 * @param {string} contentText Assistant output text
 * @param {string} reasoningText Assistant reasoning text
 * @param {{ input: number, output: number, reasoning: number } | null} [reportedTokens] Tokens reported by OpenCode
 * @returns {{ inputTokens: number, outputTokens: number, reasoningTokens: number, totalTokens: number }} Resolved token counts
 */
function resolveTokenCounts(promptText, contentText, reasoningText, reportedTokens) {
    const estimatedInput = Math.ceil(promptText.length / 4);
    const estimatedContent = Math.ceil(contentText.length / 4);
    const estimatedReasoning = Math.ceil(reasoningText.length / 4);

    if (reportedTokens && (reportedTokens.input > 0 || reportedTokens.output > 0 || reportedTokens.reasoning > 0)) {
        const inputTokens = reportedTokens.input > 0 ? reportedTokens.input : estimatedInput;
        const reasoningTokens = reportedTokens.reasoning > 0 ? reportedTokens.reasoning : estimatedReasoning;
        const outputTokens = reportedTokens.output > 0
            ? Math.max(reportedTokens.output, reasoningTokens)
            : estimatedContent + reasoningTokens;
        return {
            inputTokens,
            outputTokens,
            reasoningTokens,
            totalTokens: inputTokens + outputTokens
        };
    }

    const outputTokens = Math.ceil((contentText.length + reasoningText.length) / 4);
    return {
        inputTokens: estimatedInput,
        outputTokens,
        reasoningTokens: estimatedReasoning,
        totalTokens: estimatedInput + outputTokens
    };
}

/**
 * Builds an OpenAI Chat Completions usage object.
 *
 * @param {string} promptText Prompt text sent to OpenCode
 * @param {string} contentText Assistant text output
 * @param {string} reasoningText Assistant reasoning output
 * @param {{ input: number, output: number, reasoning: number } | null} [reportedTokens] Provider token metrics
 * @returns {object} Chat completions usage object
 */
function buildChatUsage(promptText, contentText, reasoningText, reportedTokens) {
    const { inputTokens, outputTokens, reasoningTokens, totalTokens } = resolveTokenCounts(
        promptText,
        contentText,
        reasoningText,
        reportedTokens
    );

    return {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: totalTokens,
        completion_tokens_details: {
            reasoning_tokens: reasoningTokens
        }
    };
}

/**
 * Builds an OpenAI Responses API usage object.
 *
 * @param {string} promptText Prompt text sent to OpenCode
 * @param {string} contentText Assistant text output
 * @param {string} reasoningText Assistant reasoning output
 * @param {{ input: number, output: number, reasoning: number } | null} [reportedTokens] Provider token metrics
 * @returns {object} Responses API usage object
 */
function buildResponsesUsage(promptText, contentText, reasoningText, reportedTokens) {
    const { inputTokens, outputTokens, reasoningTokens, totalTokens } = resolveTokenCounts(
        promptText,
        contentText,
        reasoningText,
        reportedTokens
    );

    return {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: totalTokens,
        output_tokens_details: {
            reasoning_tokens: reasoningTokens
        }
    };
}

/**
 * Writes a JSON payload formatted as an SSE `data:` frame.
 *
 * @param {import('express').Response} res Express response object
 * @param {object} payload Event payload to serialize
 * @returns {void}
 */
function sendResponseSseEvent(res, payload) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * Writes a single OpenAI Chat Completions streaming delta chunk.
 *
 * @param {import('express').Response} res Express response object
 * @param {string} completionId Completion ID
 * @param {string} modelLabel Full `provider/model` string
 * @param {string} content Delta content string
 * @returns {void}
 */
function writeChatDeltaChunk(res, completionId, modelLabel, content) {
    res.write(`data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: modelLabel,
        choices: [{
            index: 0,
            delta: { content },
            finish_reason: null
        }]
    })}\n\n`);
}

/**
 * Maps an OpenCode step finish value to an OpenAI chat finish reason.
 *
 * @param {string | undefined} stepFinish OpenCode step finish status
 * @returns {'length' | 'stop'} OpenAI finish reason
 */
function mapFinishReason(stepFinish) {
    return stepFinish === 'length' ? 'length' : 'stop';
}

// Auth Middleware
app.use((req, res, next) => {
    // Permite health check sem auth
    if (req.path === '/health') return next();

    const serverPassword = getServerPassword();

    if (serverPassword) {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({
                error: { message: 'Missing or invalid Authorization header. Expected Bearer <OPENCODE_SERVER_PASSWORD>' }
            });
        }

        const token = authHeader.split(' ')[1];
        if (token !== serverPassword) {
            return res.status(401).json({ error: { message: 'Invalid API key' } });
        }
    }
    next();
});

/**
 * Wait briefly for v2 to populate the catalog after the first model lookup.
 * @param {object} client OpenCode client
 * @returns {Promise<object[]>} Available models, possibly empty after startup
 */
async function listModels(client) {
    let catalog = await client.model.list();
    for (const delay of [150, 350, 750, 1500]) {
        if (catalog?.data?.length !== 0) break;
        await new Promise(resolve => setTimeout(resolve, delay));
        catalog = await client.model.list();
    }
    return Array.isArray(catalog?.data) ? catalog.data : [];
}

// Endpoint: GET /v1/models
app.get('/v1/models', async (req, res) => {
    try {
        const client = getClient();
        const modelsList = await listModels(client);

        const models = modelsList.map((modelInfo) => {
            const modelSlug = modelInfo.modelID || modelInfo.id;
            return {
                id: `${modelInfo.providerID}/${modelSlug}`,
                name: modelInfo.name || modelSlug,
                object: 'model',
                created: modelInfo.time?.released
                    ? Math.floor(modelInfo.time.released / 1000)
                    : DEFAULT_MODEL_CREATED_UNIX,
                owned_by: modelInfo.providerID
            };
        });

        res.json({
            object: 'list',
            data: models
        });
    } catch (error) {
        console.error('Error fetching models:', error);
        res.status(500).json({ error: { message: 'Failed to fetch models from OpenCode' } });
    }
});

// Endpoint: POST /v1/chat/completions
app.post('/v1/chat/completions', async (req, res) => {
    try {
        const {
            messages,
            model,
            stream,
            tools,
            tool_choice: toolChoice
        } = req.body || {};

        let ignoredTools = false;
        if (
            (Array.isArray(tools) && tools.length > 0) ||
            (toolChoice && toolChoice !== 'none' && toolChoice !== 'auto')
        ) {
            ignoredTools = true;
        }

        if (!messages || !Array.isArray(messages)) {
            return res.status(400).json({ error: { message: 'messages array is required' } });
        }

        const { providerId, modelId } = parseModel(model);
        const modelLabel = `${providerId}/${modelId}`;
        const client = getClient();

        console.log(`Using model: ${modelLabel}${stream ? ' (streaming)' : ''}`);

        const { files, fullPromptText, systemPrompt } = await buildPromptFilesAndSystem(messages);
        const turn = await prepareTurn(client, res, { providerId, modelId, systemPrompt, fullPromptText, files });

        if (stream) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');

            const completionId = `chatcmpl-${crypto.randomUUID()}`;
            const toolStream = createToolStream();
            const blocks = createBlockTracker();
            let streamedText = '';
            let streamedReasoning = '';
            let insideReasoning = false;
            let completed = false;
            let lastFinish = 'stop';
            const stepUsage = { input: 0, output: 0, reasoning: 0, hasReportedTokens: false };
            let keepaliveInterval;
            const reset = () => {
                lastFinish = 'stop';
                Object.assign(stepUsage, { input: 0, output: 0, reasoning: 0, hasReportedTokens: false });
            };

            try {
                keepaliveInterval = setInterval(() => {
                    if (!res.destroyed) {
                        res.write(': keepalive\n\n');
                    }
                }, KEEPALIVE_MS);

                for await (const event of streamPrompt(client, turn, reset)) {
                    if (res.destroyed) break;

                    const toolUpdate = toolStream.consume(event);
                    if (toolUpdate) {
                        if (!insideReasoning) {
                            writeChatDeltaChunk(res, completionId, modelLabel, '<think>\n');
                            insideReasoning = true;
                        }
                        streamedReasoning += toolUpdate;
                        writeChatDeltaChunk(res, completionId, modelLabel, toolUpdate);
                        continue;
                    }

                    const eventPayload = event.data;

                    if (event.type === 'session.reasoning.delta' || event.type === 'session.reasoning.ended') {
                        const delta = event.type === 'session.reasoning.ended'
                            ? blocks.finish('reasoning', eventPayload)
                            : blocks.append('reasoning', eventPayload);
                        if (!delta) continue;
                        if (!insideReasoning) {
                            writeChatDeltaChunk(res, completionId, modelLabel, '<think>\n');
                            insideReasoning = true;
                        }
                        streamedReasoning += delta;
                        writeChatDeltaChunk(res, completionId, modelLabel, delta);
                    } else if (event.type === 'session.text.delta' || event.type === 'session.text.ended') {
                        const delta = event.type === 'session.text.ended'
                            ? blocks.finish('text', eventPayload)
                            : blocks.append('text', eventPayload);
                        if (!delta) continue;
                        if (insideReasoning) {
                            writeChatDeltaChunk(res, completionId, modelLabel, '\n</think>\n\n');
                            insideReasoning = false;
                        }
                        streamedText += delta;
                        writeChatDeltaChunk(res, completionId, modelLabel, delta);
                    } else if (event.type === 'session.step.ended') {
                        if (eventPayload.finish && eventPayload.finish !== 'tool-calls') {
                            lastFinish = mapFinishReason(eventPayload.finish);
                        }
                        if (eventPayload.tokens) {
                            stepUsage.input += eventPayload.tokens.input || 0;
                            stepUsage.output += eventPayload.tokens.output || 0;
                            stepUsage.reasoning += eventPayload.tokens.reasoning || 0;
                            stepUsage.hasReportedTokens = true;
                        }
                    } else if (event.type === 'session.execution.succeeded') {
                        if (insideReasoning) {
                            writeChatDeltaChunk(res, completionId, modelLabel, '\n</think>\n\n');
                            insideReasoning = false;
                        }

                        const usage = buildChatUsage(
                            fullPromptText,
                            streamedText,
                            streamedReasoning,
                            stepUsage.hasReportedTokens ? stepUsage : null
                        );

                        const finalChunk = {
                            id: completionId,
                            object: 'chat.completion.chunk',
                            created: Math.floor(Date.now() / 1000),
                            model: modelLabel,
                            choices: [{
                                index: 0,
                                delta: {},
                                finish_reason: lastFinish
                            }],
                            usage
                        };
                        if (ignoredTools) {
                            finalChunk.metadata = { tools_support: 'tools/function calling is not enabled in this branch yet and was ignored' };
                        }
                        res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
                        res.write('data: [DONE]\n\n');
                        completed = true;
                        clearInterval(keepaliveInterval);
                        res.end();
                        break;
                    }
                }

                clearInterval(keepaliveInterval);
                if (!completed && !res.destroyed) {
                    throw new UpstreamError({
                        status: 502,
                        kind: 'upstream',
                        message: 'OpenCode event stream closed before completion'
                    });
                }
            } catch (streamError) {
                clearInterval(keepaliveInterval);
                if (streamError instanceof UpstreamError) {
                    console.warn(`Upstream ${streamError.status}: ${streamError.message}`);
                    sendUpstreamError(res, streamError);
                } else if (!res.destroyed && !res.headersSent) {
                    console.error('Streaming error:', streamError);
                    res.status(500).json({
                        error: {
                            message: 'Streaming error',
                            details: streamError.message
                        }
                    });
                } else if (!res.destroyed) {
                    console.error('Streaming error:', streamError);
                    res.write(`data: ${JSON.stringify({
                        error: { message: streamError.message }
                    })}\n\n`);
                    res.end();
                }
            }
            return;
        }

        const turnResult = await promptWithWatch(client, turn);
        const content = turnResult.text;
        const reasoningContent = turnResult.reasoning;
        const usage = buildChatUsage(fullPromptText, content, reasoningContent, turnResult.tokens);
        const finalContent = buildResponsesOutputText(content, reasoningContent);

        const result = {
            id: `chatcmpl-${crypto.randomUUID()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: modelLabel,
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: finalContent
                },
                finish_reason: mapFinishReason(turnResult.finish)
            }],
            usage
        };
        if (ignoredTools) {
            result.metadata = { tools_support: 'tools/function calling is not enabled in this branch yet and was ignored' };
        }
        return res.json(result);
    } catch (error) {
        if (error instanceof UpstreamError) {
            console.warn(`Upstream ${error.status}: ${error.message}`);
            return sendUpstreamError(res, error);
        }
        console.error('Proxy Processing Error:', error);
        const errorMessage = error.response?.data?.error?.message || error.message || 'Unknown error';
        res.status(500).json({
            error: {
                message: 'Internal Proxy Error',
                details: errorMessage
            }
        });
    }
});

app.post('/v1/responses', async (req, res) => {
    try {
        const {
            input,
            instructions,
            model,
            stream,
            previous_response_id: previousResponseId,
            tools,
            tool_choice: toolChoice
        } = req.body || {};

        let ignoredTools = false;
        if (
            (Array.isArray(tools) && tools.length > 0) ||
            (toolChoice && toolChoice !== 'none' && toolChoice !== 'auto')
        ) {
            ignoredTools = true;
        }

        if (Array.isArray(input)) {
            const hasToolOutputs = input.some((item) => item?.type === 'function_call_output');
            if (hasToolOutputs) {
                return res.status(400).json({
                    error: {
                        message: 'function_call_output is not enabled in this branch yet',
                        type: 'invalid_request_error'
                    }
                });
            }
        }

        let previousState = null;
        if (previousResponseId) {
            previousState = getResponseState(previousResponseId);
            if (!previousState) {
                return res.status(400).json({
                    error: {
                        message: 'Invalid or expired previous_response_id',
                        type: 'invalid_request_error'
                    }
                });
            }
        }

        const selectedModel = model || previousState?.model || `${DEFAULT_PROVIDER_ID}/${DEFAULT_MODEL_ID}`;
        const { providerId, modelId } = parseModel(selectedModel);
        const modelLabel = `${providerId}/${modelId}`;
        const client = getClient();

        const messages = normalizeResponsesInputToMessages({ input, instructions });
        if (messages.length === 0) {
            return res.status(400).json({
                error: {
                    message: 'input is required when no usable previous_response_id context is provided',
                    type: 'invalid_request_error'
                }
            });
        }

        const { files, fullPromptText, systemPrompt } = await buildPromptFilesAndSystem(messages);
        const turn = await prepareTurn(client, res, {
            existingSessionId: previousState?.sessionId,
            fullPromptText,
            files,
            providerId,
            modelId,
            systemPrompt
        });

        const createdAt = Math.floor(Date.now() / 1000);
        const responseId = `resp_${crypto.randomUUID()}`;
        const outputMessageId = `msg_${crypto.randomUUID()}`;

        if (stream) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');

            let completionText = '';
            let rawReasoningText = '';
            let outputText = '';
            const toolStream = createToolStream();
            const blocks = createBlockTracker();
            let insideReasoning = false;
            let startedEmitted = false;
            let completed = false;
            const stepUsage = { input: 0, output: 0, reasoning: 0, hasReportedTokens: false };
            const reset = () => Object.assign(stepUsage, { input: 0, output: 0, reasoning: 0, hasReportedTokens: false });
            let keepaliveInterval;

            // The opening events are held back until the first real event, so a provider
            // error that arrives first can still be returned as a real HTTP status.
            const emitStarted = () => {
                if (startedEmitted) return;
                startedEmitted = true;
                sendResponseSseEvent(res, {
                    type: 'response.created',
                    response: {
                        id: responseId,
                        object: 'response',
                        created_at: createdAt,
                        status: 'in_progress',
                        model: modelLabel
                    }
                });

                sendResponseSseEvent(res, {
                    type: 'response.output_item.added',
                    response_id: responseId,
                    output_index: 0,
                    item: {
                        id: outputMessageId,
                        type: 'message',
                        role: 'assistant',
                        status: 'in_progress',
                        content: [{ type: 'output_text', text: '' }]
                    }
                });
            };

            try {
                keepaliveInterval = setInterval(() => {
                    if (!res.destroyed) {
                        emitStarted();
                        res.write(': keepalive\n\n');
                    }
                }, KEEPALIVE_MS);

                for await (const event of streamPrompt(client, turn, reset)) {
                    if (res.destroyed) {
                        break;
                    }

                    const toolUpdate = toolStream.consume(event);
                    if (toolUpdate) {
                        emitStarted();
                        if (!insideReasoning) {
                            sendResponseSseEvent(res, {
                                type: 'response.output_text.delta',
                                response_id: responseId,
                                output_index: 0,
                                content_index: 0,
                                delta: '<think>\n'
                            });
                            outputText += '<think>\n';
                            insideReasoning = true;
                        }
                        sendResponseSseEvent(res, {
                            type: 'response.output_text.delta',
                            response_id: responseId,
                            output_index: 0,
                            content_index: 0,
                            delta: toolUpdate
                        });
                        rawReasoningText += toolUpdate;
                        outputText += toolUpdate;
                        continue;
                    }

                    const eventPayload = event.data;

                    if (event.type === 'session.reasoning.delta' || event.type === 'session.reasoning.ended') {
                        const delta = event.type === 'session.reasoning.ended'
                            ? blocks.finish('reasoning', eventPayload)
                            : blocks.append('reasoning', eventPayload);
                        if (!delta) continue;
                        emitStarted();

                        if (!insideReasoning) {
                            sendResponseSseEvent(res, {
                                type: 'response.output_text.delta',
                                response_id: responseId,
                                output_index: 0,
                                content_index: 0,
                                delta: '<think>\n'
                            });
                            outputText += '<think>\n';
                            insideReasoning = true;
                        }

                        sendResponseSseEvent(res, {
                            type: 'response.output_text.delta',
                            response_id: responseId,
                            output_index: 0,
                            content_index: 0,
                            delta
                        });
                        rawReasoningText += delta;
                        outputText += delta;
                    } else if (event.type === 'session.text.delta' || event.type === 'session.text.ended') {
                        const delta = event.type === 'session.text.ended'
                            ? blocks.finish('text', eventPayload)
                            : blocks.append('text', eventPayload);
                        if (!delta) continue;
                        emitStarted();

                        if (insideReasoning) {
                            sendResponseSseEvent(res, {
                                type: 'response.output_text.delta',
                                response_id: responseId,
                                output_index: 0,
                                content_index: 0,
                                delta: '\n</think>\n\n'
                            });
                            outputText += '\n</think>\n\n';
                            insideReasoning = false;
                        }

                        sendResponseSseEvent(res, {
                            type: 'response.output_text.delta',
                            response_id: responseId,
                            output_index: 0,
                            content_index: 0,
                            delta
                        });
                        completionText += delta;
                        outputText += delta;
                    } else if (event.type === 'session.step.ended') {
                        if (eventPayload.tokens) {
                            stepUsage.input += eventPayload.tokens.input || 0;
                            stepUsage.output += eventPayload.tokens.output || 0;
                            stepUsage.reasoning += eventPayload.tokens.reasoning || 0;
                            stepUsage.hasReportedTokens = true;
                        }
                    } else if (event.type === 'session.execution.succeeded') {
                        emitStarted();
                        if (insideReasoning) {
                            sendResponseSseEvent(res, {
                                type: 'response.output_text.delta',
                                response_id: responseId,
                                output_index: 0,
                                content_index: 0,
                                delta: '\n</think>\n\n'
                            });
                            outputText += '\n</think>\n\n';
                            insideReasoning = false;
                        }

                        const usage = buildResponsesUsage(
                            fullPromptText,
                            completionText,
                            rawReasoningText,
                            stepUsage.hasReportedTokens ? stepUsage : null
                        );
                        const finalStreamText = outputText;

                        sendResponseSseEvent(res, {
                            type: 'response.output_item.done',
                            response_id: responseId,
                            output_index: 0,
                            item: {
                                id: outputMessageId,
                                type: 'message',
                                role: 'assistant',
                                status: 'completed',
                                content: [{ type: 'output_text', text: finalStreamText }]
                            }
                        });

                        const finalResponseEvent = {
                            type: 'response.completed',
                            response: {
                                id: responseId,
                                object: 'response',
                                created_at: createdAt,
                                status: 'completed',
                                model: modelLabel,
                                output: [{
                                    id: outputMessageId,
                                    type: 'message',
                                    role: 'assistant',
                                    status: 'completed',
                                    content: [{ type: 'output_text', text: finalStreamText }]
                                }],
                                usage,
                                error: null
                            }
                        };
                        if (ignoredTools) {
                            finalResponseEvent.response.metadata = { tools_support: 'tools/function calling for /v1/responses is not enabled in this branch yet and was ignored' };
                        }
                        sendResponseSseEvent(res, finalResponseEvent);

                        storeResponseState(responseId, {
                            sessionId: turn.id,
                            model: modelLabel
                        });

                        res.write('data: [DONE]\n\n');
                        completed = true;
                        clearInterval(keepaliveInterval);
                        res.end();
                        break;
                    }
                }

                clearInterval(keepaliveInterval);
                if (!completed && !res.destroyed) {
                    throw new UpstreamError({
                        status: 502,
                        kind: 'upstream',
                        message: 'OpenCode event stream closed before completion'
                    });
                }
            } catch (streamError) {
                clearInterval(keepaliveInterval);
                if (streamError instanceof UpstreamError) {
                    console.warn(`Upstream ${streamError.status}: ${streamError.message}`);
                    sendUpstreamError(res, streamError, {
                        sse: (err) => ({ type: 'error', error: err.toBody().error })
                    });
                } else {
                    console.error('Responses streaming error:', streamError);
                    if (!res.destroyed && !res.headersSent) {
                        res.status(500).json({
                            error: { message: 'Streaming error', details: streamError.message }
                        });
                    } else if (!res.destroyed) {
                        emitStarted();
                        sendResponseSseEvent(res, {
                            type: 'error',
                            error: {
                                message: streamError.message
                            }
                        });
                        res.end();
                    }
                }
            }

            return;
        }

        const turnResult = await promptWithWatch(client, turn);
        const finalOutputText = buildResponsesOutputText(turnResult.text, turnResult.reasoning);
        const usage = buildResponsesUsage(
            fullPromptText,
            turnResult.text,
            turnResult.reasoning,
            turnResult.tokens
        );

        storeResponseState(responseId, {
            sessionId: turn.id,
            model: modelLabel
        });

        const result = {
            id: responseId,
            object: 'response',
            created_at: createdAt,
            status: 'completed',
            model: modelLabel,
            output: [{
                id: outputMessageId,
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: finalOutputText }]
            }],
            output_text: finalOutputText,
            parallel_tool_calls: false,
            usage,
            error: null
        };
        if (ignoredTools) {
            result.metadata = { tools_support: 'tools/function calling for /v1/responses is not enabled in this branch yet and was ignored' };
        }
        return res.json(result);
    } catch (error) {
        if (error instanceof UpstreamError) {
            console.warn(`Upstream ${error.status}: ${error.message}`);
            return sendUpstreamError(res, error, {
                sse: (err) => ({ type: 'error', error: err.toBody().error })
            });
        }
        console.error('Responses API Proxy Error:', error);
        const errorMessage = error.response?.data?.error?.message || error.message || 'Unknown error';
        return res.status(500).json({
            error: {
                message: 'Internal Proxy Error',
                details: errorMessage
            }
        });
    }
});

app.get('/health', (req, res) => {
    res.json({ status: 'ok', proxy: true });
});

export default app;

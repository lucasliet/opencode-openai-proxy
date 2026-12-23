# OpenCode AI - Docker Image with OpenAI Compatibility

This Docker image provides a complete and optimized environment to run the [OpenCode AI](https://opencode.ai) v2 server (`@opencode/cli` / `opencode2`). It includes an integrated Translation Layer (Proxy) powered by `@opencode/client` that makes OpenCode compatible with any tool that supports the OpenAI API.

## 🌟 Key Features

- **OpenAI Compatibility Proxy:** Use OpenCode as if it were the OpenAI service. Compatible with LibreChat, Dify, TypingMind, etc.
- **Streaming Support:** Real-time responses via Server-Sent Events (SSE).
- **Dynamic Model Mapping:** Automatic support for multiple providers in `provider/model` format.
- **Native API Exposed:** Full access to OpenCode's original features and web interface.
- **Secure by Default:** Authentication via Bearer Token for the Proxy and Basic Auth for the native API.
- **Data Persistence:** Volumes configured to keep sessions, database, and settings.
- **Permission Support (NAS):** Supports `PUID` and `PGID` variables to avoid permission issues on network volumes.

---

## 🚀 Getting Started

### 1. Via Docker Compose (Recommended)

Use the provided [`docker-compose.yml`](./docker-compose.yml) to spin up the service quickly:

1. Define your password in a `.env` file (or directly in the compose file):
   ```env
   OPENCODE_SERVER_PASSWORD=your_secret_password
   ```
   For OpenCode v2, `OPENCODE_PASSWORD` takes precedence when both variables are set; `OPENCODE_SERVER_PASSWORD` remains the legacy fallback.

2. Start the container:
   ```bash
   docker-compose up -d
   ```

### 2. Via Docker Run

```bash
docker run -d \
  --name opencode-server \
  -p 4096:4096 \
  -p 4097:4097 \
  -e OPENCODE_SERVER_PASSWORD=your_secret_password \
  -e PUID=1000 \
  -e PGID=1000 \
  -v opencode_data:/home/node/.local/share/opencode \
  -v opencode_config:/home/node/.config/opencode \
  ghcr.io/lucasliet/opencode-openai-proxy:latest
```

---

## 🔌 Connectivity & Ports

| Port | Service | Description | Authentication |
| :--- | :--- | :--- | :--- |
| **4096** | **OpenAI Proxy** | OpenAI SDK/Tools compatible endpoint | `Bearer <YOUR_PASSWORD>` |
| **4097** | **OpenCode Native** | Original API and Web Interface (if available) | `Basic opencode:<YOUR_PASSWORD>` |

---

## 🤖 OpenAI API Usage (Proxy)

The proxy translates OpenAI format calls to the internal OpenCode v2 API via `@opencode/client` transparently.

- **Base URL:** `http://localhost:4096/v1`
- **API Key:** Use the password defined in `OPENCODE_SERVER_PASSWORD` (or `OPENCODE_PASSWORD`).
- **Models:** Use the `provider/model-id` format. Examples: `opencode/big-pickle` (Free), `anthropic/claude-3-5-sonnet`, `openrouter/meta/muse-ember-1.1:free`.

### Chat Completion Example (Sync)
```bash
curl http://localhost:4096/v1/chat/completions \
  -H "Authorization: Bearer <YOUR_PASSWORD>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "opencode/big-pickle",
    "messages": [{"role": "user", "content": "Hello, who are you?"}]
  }'
```

### Streaming Example (SSE)
Simply add `"stream": true` to the payload and the proxy will send data word by word. Text and reasoning are streamed incrementally, including support for current `message.part.delta` events and legacy inline deltas. Tool lifecycle updates appear inside `<think>` as concise `[tool: name] status` messages with a sanitized title or error; raw tool input and output bodies are not exposed.

### Responses API Example (Non-Streaming)
```bash
curl http://localhost:4096/v1/responses \
  -H "Authorization: Bearer <YOUR_PASSWORD>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "opencode/big-pickle",
    "input": "Hello from responses api"
  }'
```

### Responses API Streaming Example (SSE)
```bash
curl -N http://localhost:4096/v1/responses \
  -H "Authorization: Bearer <YOUR_PASSWORD>" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "opencode/big-pickle",
    "input": "Stream a short answer",
    "stream": true
  }'
```

Note: in this phase, `/v1/responses` supports text/multimodal + streaming + `previous_response_id`.
Function/tool calling is implemented in a separate feature branch.

---

## ⏱️ Rate Limits

When a provider rate-limits a request, the proxy answers with a real `429` (plus a `Retry-After` header when the provider or OpenCode gives a retry time) instead of hanging while OpenCode retries in the background. Other repeated upstream failures end in a `502` after `UPSTREAM_MAX_RETRIES` retries (default `3`).

Streaming requests can get a real error status only until the stream starts: at the first model output, or at the first keepalive 15 seconds after the prompt is sent. After that the response is already a `200`, so the error is sent as a final SSE event, without a `Retry-After` header.

## ⏱️ Upstream Timeouts

OpenCode v2 enqueues prompts quickly, so long-running work is bounded by session activity rather than a blocking prompt request. If the event stream stalls, the proxy returns `504` and interrupts the OpenCode session. If a streaming response has already started, the timeout is sent as a final SSE error event.

By default, streaming and non-streaming requests fail after `60000` ms without session progress. Set `UPSTREAM_IDLE_TIMEOUT_MS` to change this limit, or to `0` to disable it:

```bash
docker run -e UPSTREAM_IDLE_TIMEOUT_MS=120000 ...
```

Events belonging to the session reset this deadline; server heartbeats and other sessions' events do not. While the watchdog is enabled, turns have no absolute time cap and can continue for as long as session events arrive. Zero, negative, or invalid values disable the watchdog entirely; larger values are capped at `300000` ms. If the event stream ends before `session.execution.succeeded`, the proxy returns `502` immediately and interrupts the session rather than waiting for a fallback. If the HTTP client disconnects before a response completes, the proxy cancels the prompt fetch and interrupts the OpenCode session.

## 🧪 Automated Tests

We ensure proxy stability through two test layers located in the `tests/` folder:

1. **Unit Tests:** Validates routing and mapping logic using SDK mocks.
   ```bash
   ./tests/test-unit.sh
   ```
2. **Integration Tests:** Builds the actual Docker image and runs requests against a live OpenCode server.
   ```bash
   ./tests/test-integration.sh
   ```

---

## 🛠️ Development & Build

The image is built on top of `node:lts-slim` to ensure it is lightweight and compatible.

### Local Build
```bash
docker build -t opencode-api .
```
You can override the installed `@opencode/cli` version with `--build-arg OPENCODE_VERSION=2.5.1`.

### Internal Orchestration
The container uses [`entrypoint.sh`](./entrypoint.sh) to start the OpenCode v2 server (`opencode2 serve`) in the background, wait for the `/api/info` readiness check, and then bring up the Express Proxy in the foreground.

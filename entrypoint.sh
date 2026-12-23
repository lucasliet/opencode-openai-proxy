#!/bin/bash

# Define UID e GID padrões se não forem fornecidos
PUID=${PUID:-1000}
PGID=${PGID:-1000}

# Ajusta o GID do grupo node se necessário
if [ "$(id -g node)" -ne "$PGID" ]; then
    groupmod -o -g "$PGID" node
fi

# Ajusta o UID do usuário node se necessário
if [ "$(id -u node)" -ne "$PUID" ]; then
    usermod -o -u "$PUID" node
fi

# Garante que as pastas de configuração, estado, cache e dados pertencem ao usuário node
# Isso resolve o erro EACCES que você está recebendo
mkdir -p /home/node/.local/share/opencode \
    /home/node/.local/state/opencode \
    /home/node/.config/opencode \
    /home/node/.cache/opencode \
    /home/node/project
chown -R node:node /home/node/.local/share/opencode
chown -R node:node /home/node/.local/state/opencode
chown -R node:node /home/node/.config/opencode
chown -R node:node /home/node/.cache/opencode
chown -R node:node /home/node/project

check_opencode_ready() {
    local internal_port="${OPENCODE_SERVER_PORT:-4097}"
    local server_password="${OPENCODE_SERVER_PASSWORD:-$OPENCODE_PASSWORD}"
    local info_url="http://127.0.0.1:${internal_port}/api/info"

    if [ -n "$server_password" ]; then
        local auth_b64
        auth_b64="$(printf 'opencode:%s' "$server_password" | base64 | tr -d '\n')"
        curl -sf --max-time 2 -H @- "$info_url" <<< "Authorization: Basic ${auth_b64}" > /dev/null
    else
        curl -sf --max-time 2 "$info_url" > /dev/null
    fi
}

# Check if we are running the default server command
if [[ ("$1" == "opencode" || "$1" == "opencode2") && "$2" == "serve" ]]; then
    echo "Initializing OpenCode Super Mode (Server + Proxy)"
    
    # Start the OpenCode server in the background
    # We ensure it listens on 4097 (Internal)
    # The CMD in Dockerfile already sets --port 4097, so "$@" carries that.
    # Optional: WARP egress for OpenCode's provider traffic (opt-in).
    # warpd runs in this container; only the OpenCode process gets HTTPS_PROXY.
    OPENCODE_ENV=()
    if [[ "$WARP_ENABLED" == "true" ]]; then
        echo "WARP_ENABLED=true: starting warpd..."
        WARPD_STATUS="http://127.0.0.1:${WARPD_CONTROL_PORT:-4099}/status"
        if command -v wgcf > /dev/null && command -v wireproxy > /dev/null; then
            # Restarted if it dies: OpenCode's HTTPS traffic goes through it.
            ( while true; do gosu node node /usr/src/proxy/warpd.js; sleep 2; done ) &
            for _ in $(seq 1 20); do
                curl -sf "$WARPD_STATUS" > /dev/null && break
                sleep 0.5
            done
        fi
        if curl -sf "$WARPD_STATUS" > /dev/null; then
            OPENCODE_ENV=(
                "HTTPS_PROXY=http://127.0.0.1:${WARPD_FORWARD_PORT:-4098}" "https_proxy=http://127.0.0.1:${WARPD_FORWARD_PORT:-4098}"
                "NO_PROXY=localhost,127.0.0.1" "no_proxy=localhost,127.0.0.1"
            )
        else
            echo "warpd did not start; continuing without WARP."
            export WARP_ENABLED=false
        fi
    fi

    echo "Starting OpenCode Server on internal port ${OPENCODE_SERVER_PORT:-4097}..."
    env "${OPENCODE_ENV[@]}" gosu node "$@" &
    SERVER_PID=$!
    
    # Wait for the server to be responsive
    echo "Waiting for OpenCode Server to become available..."
    MAX_RETRIES=30
    COUNT=0
    while ! check_opencode_ready; do
        if [ $COUNT -ge $MAX_RETRIES ]; then
            echo "Timeout waiting for OpenCode Server."
            kill $SERVER_PID
            exit 1
        fi
        
        # Check if process is still running
        if ! kill -0 $SERVER_PID 2>/dev/null; then
            echo "OpenCode Server process died unexpectedly."
            exit 1
        fi
        
        sleep 1
        COUNT=$((COUNT+1))
    done
    echo "OpenCode Server is up!"

    # Start the Proxy
    echo "Starting OpenAI Proxy on port 4096..."
    exec gosu node node /usr/src/proxy/index.js
else
    # Executa o comando passado para o container usando gosu para dropar privilégios de root
    exec gosu node "$@"
fi

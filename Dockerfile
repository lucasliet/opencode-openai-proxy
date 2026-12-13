# Use Node.js LTS Slim como base (Debian-based, leve e compatível)
FROM node:lts-slim

# Instala dependências mínimas necessárias para o OpenCode, Git e suporte a PUID/PGID
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    curl \
    ca-certificates \
    && dpkgArch="$(dpkg --print-architecture | awk -F- '{ print $NF }')" \
    && curl -Lo /usr/local/bin/gosu "https://github.com/tianon/gosu/releases/download/1.17/gosu-$dpkgArch" \
    && chmod +x /usr/local/bin/gosu \
    && gosu --version \
    && rm -rf /var/lib/apt/lists/*

# Optional WARP egress (only used when WARP_ENABLED=true): wgcf creates anonymous WARP
# identities, wireproxy runs the WireGuard tunnel in userspace (no NET_ADMIN or TUN needed).
ARG WGCF_VERSION=2.3.1
ARG WIREPROXY_VERSION=1.1.3
RUN dpkgArch="$(dpkg --print-architecture | awk -F- '{ print $NF }')" \
    && case "$dpkgArch" in \
        amd64) wgcfSha=4fb7a136aa470ece11d17949c7db07b040ec9c604742dc8680bcf1889f85d0c8; \
               wireproxySha=e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c ;; \
        arm64) wgcfSha=710ab2d8ac145d81a4cf0c11bdb0e05914f77ae2a45f67b87e718d84b4cb7301; \
               wireproxySha=370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6 ;; \
        *) echo "WARP is not available on $dpkgArch; skipping" >&2; exit 0 ;; \
    esac \
    && curl -fsSLo /usr/local/bin/wgcf "https://github.com/ViRb3/wgcf/releases/download/v${WGCF_VERSION}/wgcf_${WGCF_VERSION}_linux_${dpkgArch}" \
    && echo "$wgcfSha  /usr/local/bin/wgcf" | sha256sum -c - \
    && chmod +x /usr/local/bin/wgcf \
    && curl -fsSLo /tmp/wireproxy.tar.gz "https://github.com/windtf/wireproxy/releases/download/v${WIREPROXY_VERSION}/wireproxy_linux_${dpkgArch}.tar.gz" \
    && echo "$wireproxySha  /tmp/wireproxy.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy \
    && rm /tmp/wireproxy.tar.gz \
    && wgcf --help > /dev/null && wireproxy -v

# Instala o OpenCode v2 globalmente via NPM (@opencode/cli)
ARG OPENCODE_VERSION=2.5.1
RUN npm install -g "@opencode/cli@${OPENCODE_VERSION}"

# Cria diretórios para persistência de dados, estado, cache e config
RUN mkdir -p /home/node/.local/share/opencode \
    && mkdir -p /home/node/.local/state/opencode \
    && mkdir -p /home/node/.config/opencode \
    && mkdir -p /home/node/.cache/opencode \
    && mkdir -p /home/node/project \
    && chown -R node:node /home/node

# Copia e configura o script de entrada
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Define o diretório de trabalho
WORKDIR /home/node/project

# Setup Proxy
COPY proxy /usr/src/proxy
RUN cd /usr/src/proxy && npm install

# Expõe a porta padrão (agora servida pelo Proxy)
EXPOSE 4096

# Variáveis de ambiente
# O servidor OpenCode rodará na 4097 internamente
ENV OPENCODE_DISABLE_AUTOUPDATE=1
ENV OPENCODE_SERVER_HOSTNAME=0.0.0.0
ENV OPENCODE_SERVER_PORT=4097

# Define o script de entrada
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

# Comando padrão
CMD ["opencode2", "serve", "--hostname", "0.0.0.0", "--port", "4097"]

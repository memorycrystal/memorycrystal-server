# One private Memory Crystal: gateway, MCP bridge, Convex backend and a small local embedding model in one container.
# Mount a volume at /data and set MEMORY_CRYSTAL_API_KEY. Every download below is pinned by hash.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS base

# Ollama's release also carries several GB of GPU libraries; only the program and its CPU libraries are kept.
FROM base AS ollama
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl zstd && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
  case "$TARGETARCH" in \
    amd64) sum=af4d3fd9162092b20626fcf1c28903d45fffe4b32a58a10343121467122a802d ;; \
    arm64) sum=9be76f2e6c315b9d60b4a4bdcf6620e91bb742ab238f0daffb71a4c8e110aaaa ;; \
    *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  curl -fsSL --retry 3 -o /tmp/ollama.tar.zst "https://github.com/ollama/ollama/releases/download/v0.40.26/ollama-linux-$TARGETARCH.tar.zst"; \
  echo "$sum  /tmp/ollama.tar.zst" | sha256sum -c -; \
  mkdir -p /opt/ollama; \
  tar --zstd -xf /tmp/ollama.tar.zst -C /opt/ollama --no-same-owner --exclude='*/cuda*' --exclude='*/vulkan*' --exclude='*/mlx*' --exclude='*/rocm*' --exclude='*/jetpack*'; \
  rm /tmp/ollama.tar.zst; \
  /opt/ollama/bin/ollama --version
COPY model /model
RUN node /model/fetch.mjs /opt/ollama/models && chmod -R go+rX /opt/ollama

FROM base AS backend
WORKDIR /build/backend-deps
COPY backend-deps ./
RUN npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund
COPY backend /build/backend
RUN mv node_modules /build/backend/node_modules

FROM base AS mcp
WORKDIR /build/mcp
COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY mcp ./
RUN export SOURCE_COMMIT="$(cat SOURCE_COMMIT)" && npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# The files as the final image holds them: readable by the unprivileged user whatever the checkout's own permissions were.
FROM base AS app
WORKDIR /app
COPY --from=backend /build/backend ./backend
COPY --from=mcp /build/mcp/package.json ./mcp/package.json
COPY --from=mcp /build/mcp/node_modules ./mcp/node_modules
COPY --from=mcp /build/mcp/dist ./mcp/dist
COPY local ./local
COPY server ./server
COPY entrypoint.sh LICENSE ./
RUN chmod -R u=rwX,go=rX /app && chmod 0755 entrypoint.sh

FROM base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini util-linux && rm -rf /var/lib/apt/lists/*
COPY --from=ollama /opt/ollama /opt/ollama
# Ollama writes its own index of the models on first use, so it may add to this folder. The model files stay root's.
RUN chown node:node /opt/ollama/models
COPY --from=app /app /app
WORKDIR /app
ENV NODE_ENV=production MEMORY_CRYSTAL_CONTAINER=1
# No USER on purpose: hosts mount the volume as root. The entrypoint prepares its two folders there, then runs everything
# as the unprivileged user "node" (setpriv, no new privileges).
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/app/entrypoint.sh"]

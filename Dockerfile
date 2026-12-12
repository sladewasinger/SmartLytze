# Single all-in-one container for Raspberry Pi (arm64) and amd64:
# Bundles Python Vision Worker + Node API + built React Web UI on one port (3001).

FROM node:22.14-bookworm-slim AS web_api_build

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/api apps/api
COPY apps/web apps/web
RUN npm run build

# Prune devDependencies so only runtime Node deps remain
RUN npm prune --omit=dev

FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libgl1 \
    libegl1 \
    libgles2 \
    libglib2.0-0 \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Copy Node 22 binary from matching Debian Bookworm base (works on both amd64 and arm64)
COPY --from=web_api_build /usr/local/bin/node /usr/local/bin/node

WORKDIR /app
COPY services/vision/requirements.txt services/vision/requirements.txt
RUN pip install --no-cache-dir -r services/vision/requirements.txt

COPY services/vision services/vision
COPY configs configs
COPY docker/entrypoint.sh /app/entrypoint.sh
RUN sed -i 's/\r$//' /app/entrypoint.sh && chmod +x /app/entrypoint.sh

COPY --from=web_api_build /app/package.json /app/package.json
COPY --from=web_api_build /app/node_modules /app/node_modules
COPY --from=web_api_build /app/packages/contracts/package.json /app/packages/contracts/package.json
COPY --from=web_api_build /app/packages/contracts/dist /app/packages/contracts/dist
COPY --from=web_api_build /app/apps/api/package.json /app/apps/api/package.json
COPY --from=web_api_build /app/apps/api/dist /app/apps/api/dist
COPY --from=web_api_build /app/apps/web/dist /app/apps/web/dist

ENV DATA_DIR=/app/data \
    PORT=3001 \
    HOST=0.0.0.0 \
    VISION_PORT=8001 \
    VISION_SERVICE_URL=http://127.0.0.1:8001 \
    WEB_DIST_DIR=/app/apps/web/dist

VOLUME ["/app/data"]
EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3001/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/app/entrypoint.sh"]

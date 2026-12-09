ARG NODE_IMAGE=node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
# The API process runs on Node's unofficial pointer-compression build of the
# same version: its V8 heap needs fewer bytes per object, so the API process
# uses about a quarter less memory. Each isolate's heap is capped at 4 GiB.
FROM scratch AS node-pc-amd64
ADD --checksum=sha256:53cfacd566d0e8cf7dc9bf118eb00d032211a3f752f57811afc42115dca0be64 \
    https://unofficial-builds.nodejs.org/download/release/v26.14.0/node-v26.14.0-linux-x64-pointer-compression.tar.gz /node.tar.gz
FROM scratch AS node-pc-arm64
ADD --checksum=sha256:e3a362e0a538d63e3d43c5828ff3b9f479050230dbd15cc342c8bd0d0912ccd1 \
    https://unofficial-builds.nodejs.org/download/release/v26.14.0/node-v26.14.0-linux-arm64-pointer-compression.tar.gz /node.tar.gz
FROM node-pc-${TARGETARCH} AS node-pc-archive
FROM ${NODE_IMAGE} AS node-pc
RUN --mount=from=node-pc-archive,target=/archive \
    mkdir -p /opt/node-pc && tar -xzf /archive/node.tar.gz -C /opt/node-pc \
      --no-same-owner --strip-components=1 --wildcards '*/bin/node'

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig*.json ./
COPY THIRD_PARTY_JAVASCRIPT_LICENSES.txt ./
COPY src ./src
COPY public ./public
COPY server ./server
COPY scripts/stage-runtime.mjs scripts/api-contract.mjs scripts/browser-notices.mjs scripts/browser-notices.d.mts scripts/split-ui-locale-data.mjs scripts/split-ui-locale-data.d.mts ./scripts/
RUN npm run build && node scripts/stage-runtime.mjs /runtime-server

FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ARG APP_REVISION
LABEL org.opencontainers.image.title="European Parliament data explorer" \
      org.opencontainers.image.revision=${APP_REVISION}
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8790 APP_REVISION=${APP_REVISION} \
    ODP_CACHE_DIR=/data/cache ACTIVITY_INDEX_DIR=/data/index ERROR_LOG_DIR=/data/diagnostics \
    ACTIVITY_INDEX_ENABLED=false
# Fewer glibc malloc pools per thread: the worker threads otherwise each keep
# freed memory in their own pool. Measured 40-65 MiB less resident memory for
# the full process, with no extra CPU.
# Fixed thresholds: blocks of 128 KiB or more get their own mapping, returned
# on free, and a pool gives back free space above 256 KiB at its top. Setting
# them also turns off glibc's adaptive threshold, which would otherwise grow to
# the largest freed block and keep such blocks. Measured a further ~25 MiB less
# resident memory, with no measurable CPU change.
ENV MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=262144
ENV EXPLORER_API_NODE=/opt/node-pc/bin/node
COPY --from=node-pc /opt/node-pc /opt/node-pc
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/package.json /app/package-lock.json ./
COPY --from=build /runtime-server ./server
COPY --from=build /app/scripts/api-contract.mjs ./scripts/api-contract.mjs
COPY --from=build /app/src/speakerNames.mjs /app/src/speakerRoles.mjs /app/src/groupVoiceTerms.mjs /app/src/memberOrder.mjs /app/src/amendmentLanguageScope.mjs /app/src/amendmentJustification.mjs /app/src/proposalPassage.mjs ./src/
COPY --from=build /app/dist ./dist
COPY THIRD_PARTY_NOTICES.md ./
RUN mkdir -p /data/cache /data/index /data/diagnostics && chown -R node:node /data
USER node
EXPOSE 8790
# A bash probe instead of a Node process: about 3 ms of CPU per check instead of 200 ms.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60m \
  CMD ["bash","-c","exec 3<>/dev/tcp/127.0.0.1/8790 && printf 'GET /healthz HTTP/1.1\\r\\nHost: 127.0.0.1:8790\\r\\nConnection: close\\r\\n\\r\\n' >&3 && read -r -t 4 status <&3 && [[ $status == 'HTTP/1.1 200 '* ]]"]
CMD ["node","server/main.mjs"]

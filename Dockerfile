ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:4c639e467eb49f2898bf18c790355d70dbc50d4b179af2370e202e30e57d96bf
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig*.json ./
COPY THIRD_PARTY_JAVASCRIPT_LICENSES.txt ./
COPY src ./src
COPY public ./public
COPY server ./server
COPY scripts/stage-runtime.mjs scripts/api-contract.mjs scripts/browser-notices.mjs scripts/browser-notices.d.mts scripts/split-ui-locale-data.mjs scripts/split-ui-locale-data.d.mts scripts/split-ui-messages.mjs scripts/split-ui-messages.d.mts ./scripts/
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

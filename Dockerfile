# Build from this directory: docker build -t atc-gateway .
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production PORT=3000 ROUTES_FILE=/config/routes.json DATA_DIR=/data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY openapi.yaml ./
COPY src ./src
# Breaker states (breakers.json) survive a container restart when /data is a volume.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/config", "/data"]
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- --no-check-certificate "$( [ -n "$TLS_CERT_PATH" ] && echo https || echo http )://127.0.0.1:3000/health" || exit 1
# Graceful shutdown: SIGTERM starts the ordered steps (docs/READINESS.md); give the container at least
# 165 s to stop (`docker stop -t 165`, compose `stop_grace_period: 165s`), the same budget as PM2's kill_timeout.
STOPSIGNAL SIGTERM
CMD ["node", "src/index.js"]

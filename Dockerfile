# HSK Trading Desk. Same runtime the tests run on (Bun 1.4.4), amd64 and arm64.
FROM oven/bun:1.4.4-slim

WORKDIR /app
ENV NODE_ENV=production

# Dependencies first (cached layer). Exact versions from bun.lock; no install scripts run.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts --production

COPY tsconfig.json ./
COPY src ./src
COPY public ./public

# Trade journal and settings (kill switch) live here. Mount a volume on it so they survive redeploys.
RUN mkdir -p /app/data && chown -R bun:bun /app/data
VOLUME ["/app/data"]

# Public dashboard: visitors can watch, ask and suggest trades. Owner controls need DASHBOARD_TOKEN.
# TRUST_PROXY: Dokploy's Traefik passes the visitor address in X-Forwarded-For (used for rate limits).
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/app/data TRUST_PROXY=true
EXPOSE 8787

USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["bun", "src/index.ts"]

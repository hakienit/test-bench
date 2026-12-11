# Hosted Test Bench (docs/architecture.md, "Deployment"). Build: docker build -t test-bench .
# The server runs its TypeScript sources directly (Node strips types), so only the web app is built.

# Same Node as the CI node jobs (.github/workflows/ci.yml); update together (deploy/README.md section 1 step 6).
FROM node:24.22.1-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
# No install scripts: there is no git repository for the hooks, and native packages ship prebuilt.
# CI=true: the switch to production dependencies purges node_modules without asking for a TTY.
ENV CI=true
RUN pnpm install --frozen-lockfile --ignore-scripts \
  && pnpm --filter @test-bench/web build \
  && pnpm install --frozen-lockfile --ignore-scripts --prod

FROM node:24.22.1-bookworm-slim
# git and git-lfs for repositories and agent worktrees, chromium for PDF reports, tini to reap test processes,
# iproute2 for the metadata block of hosted run containers (deploy/run-entry.sh, ADR 0005).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git git-lfs chromium fonts-dejavu-core tini iproute2 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src /app
RUN chmod 755 /app/deploy/entrypoint.sh /app/deploy/run-entry.sh
# Mount point of the pdf-socket volume; its tmpfs options set uid 1000 and mode 700 (ADR 0002, deploy/compose.yaml).
RUN install -d -o node -g node -m 700 /run/pdf
# The node user (uid 1000) owns only the data volume; the code stays read-only to it.
USER node
ENV NODE_ENV=production
EXPOSE 4319
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4319/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["tini", "--", "/app/deploy/entrypoint.sh"]

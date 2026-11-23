# syntax=docker/dockerfile:1.7
# One image for the API, the worker and the migration job (different commands).
# Build from the repository root:  docker build -f apps/api/Dockerfile --target runtime -t october-api .
#
# Behind a TLS-intercepting proxy or antivirus, pass its root CA as a build secret. It is used only
# during the build steps that download packages and is never stored in any image layer:
#   docker build --secret id=extra_ca,src=/path/to/proxy-ca.pem ...

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /app

# ---- install (cached on lockfile + manifests only)
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
COPY packages/providers/package.json packages/providers/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    --mount=type=secret,id=extra_ca,required=false \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile --filter "@october/api..."

# ---- build
FROM deps AS build
COPY packages/shared packages/shared
COPY packages/providers packages/providers
COPY apps/api apps/api
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm --filter @october/api exec prisma generate \
 && pnpm --filter @october/api build \
 && pnpm --filter @october/api deploy --prod --legacy /out \
 && cp -r apps/api/dist apps/api/prisma /out/ \
 && cd /out && /app/apps/api/node_modules/.bin/prisma generate --schema prisma/schema.prisma

# ---- migrations job
FROM build AS migrate
WORKDIR /app/apps/api
CMD ["/app/apps/api/node_modules/.bin/prisma", "migrate", "deploy"]

# ---- runtime
FROM node:22-bookworm-slim AS runtime
# git: repository mirrors/worktrees. docker CLI: the worker launches sandbox containers.
RUN --mount=type=secret,id=extra_ca,required=false \
    set -e; \
    apt-get update; \
    apt-get install -y --no-install-recommends git ca-certificates curl; \
    # Build-only extra CA (proxy/antivirus): trusted for the downloads below, removed before the layer ends.
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/build-extra-ca.crt && update-ca-certificates >/dev/null; fi; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends docker-ce-cli; \
    rm -f /usr/local/share/ca-certificates/build-extra-ca.crt; \
    update-ca-certificates --fresh >/dev/null; \
    rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /srv
COPY --from=build /out ./
# Runs as an unprivileged user. (The worker additionally needs access to a Docker daemon; see docs/DEPLOYMENT.md.)
RUN useradd --system --uid 10001 october && mkdir -p /var/lib/october && chown october /var/lib/october
USER october
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD curl -fsS http://localhost:4000/health || exit 1
CMD ["node", "dist/server.js"]

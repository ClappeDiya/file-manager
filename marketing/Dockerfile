# syntax=docker/dockerfile:1.7

# Marketing site for filemanager.clappe.com
# Multi-stage build for Dokploy + GHCR pipeline.

FROM cgr.dev/chainguard/wolfi-base:latest@sha256:cc7d4006ee760d035bbfb8475cabbed324d2ee400bfce8972742a318608d31fd AS node-runtime
# Wolfi packages Node and OpenSSL separately so the runtime receives OpenSSL fixes.
RUN apk upgrade --no-cache && apk add --no-cache nodejs-26

FROM node-runtime AS base
RUN apk add --no-cache npm-12
RUN npm install --global --no-fund --no-audit pnpm@12.26.0
WORKDIR /repo

# ---------------------------------------------------------------------------
# deps: install workspace deps once, cache across stages
# ---------------------------------------------------------------------------
FROM base AS deps
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json .npmrc .pnpmfile.cjs ./
COPY packages/design-tokens/package.json packages/design-tokens/
COPY packages/ui-components/package.json packages/ui-components/
COPY marketing/package.json marketing/
RUN pnpm install --frozen-lockfile --filter marketing... --prod=false

# ---------------------------------------------------------------------------
# build: produce .next/standalone output
# ---------------------------------------------------------------------------
FROM deps AS build
COPY CHANGELOG.md CHANGELOG.md
# The published docs (marketing/src/lib/docs.ts) are rendered and indexed for search at build time.
COPY docs docs
COPY packages/design-tokens packages/design-tokens
COPY packages/ui-components packages/ui-components
COPY marketing marketing
WORKDIR /repo/marketing
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build \
    && test ! -e .next/standalone/docs \
    && test ! -e .next/standalone/CHANGELOG.md

# ---------------------------------------------------------------------------
# runner: minimal image for production
# ---------------------------------------------------------------------------
FROM node-runtime AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3002
ENV HOSTNAME=0.0.0.0

RUN addgroup -S app && adduser -S app -G app

COPY --from=build --chown=app:app /repo/marketing/.next/standalone ./
COPY --from=build --chown=app:app /repo/marketing/.next/static ./marketing/.next/static
COPY --from=build --chown=app:app /repo/marketing/public ./marketing/public

USER app
EXPOSE 3002

CMD ["node", "marketing/server.js"]

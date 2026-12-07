# syntax=docker/dockerfile:1.7
FROM cgr.dev/chainguard/wolfi-base:latest@sha256:cc7d4006ee760d035bbfb8475cabbed324d2ee400bfce8972742a318608d31fd AS node-runtime
# Wolfi packages Node and OpenSSL separately so the runtime receives OpenSSL fixes.
RUN apk upgrade --no-cache && apk add --no-cache nodejs-26
RUN addgroup -S -g 1000 node && adduser -S -u 1000 -G node node

FROM node-runtime AS deps
RUN apk add --no-cache npm-12 python-3.13 build-base
RUN npm install --global --no-fund --no-audit pnpm@12.26.0
WORKDIR /repo
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json .npmrc .pnpmfile.cjs ./
COPY admin/package.json admin/
COPY packages/design-tokens/package.json packages/design-tokens/
COPY packages/ui-components/package.json packages/ui-components/
RUN pnpm install --frozen-lockfile --filter admin... --prod=false
FROM deps AS build
COPY packages packages
COPY admin admin
WORKDIR /repo/admin
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build
FROM node-runtime AS runner
RUN mkdir -p /data && chown node:node /data
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3001 HOSTNAME=0.0.0.0 ADMIN_DB_PATH=/data/admin.sqlite
COPY --from=build --chown=node:node /repo/admin/.next/standalone ./
COPY --from=build --chown=node:node /repo/admin/.next/static ./admin/.next/static
USER node
EXPOSE 3001
CMD ["node", "admin/server.js"]

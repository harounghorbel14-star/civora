# civora-directory image (Phase 5, P5-D3/P5-A2; doc phase-5/06). Build context: repository root.
#   docker build -f apps/directory/Dockerfile -t civora-directory:dev .
# Serves the public Government Services Directory: the verified, generated site from memory, rebuilt when the core's
# published set changes; also runs the daily link check of the official sources (P5-T2). No script in its pages.
# Same rules as the core image (ADR-013, ADR-027): pnpm from npm (Node 25+ has no corepack), no package manager and
# no write access to its code at runtime, a high non-system UID.
FROM node:26-alpine AS build
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json .npmrc ./
COPY packages ./packages
COPY apps/directory ./apps/directory
RUN --mount=type=secret,id=proxy_ca,required=false \
    export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; [ -f /run/secrets/proxy_ca ] || unset NODE_EXTRA_CA_CERTS; \
    npm install --global --ignore-scripts pnpm@10.28.0 && \
    pnpm install --frozen-lockfile --filter @civora/directory... \
 && pnpm --filter @civora/directory... run build \
 && pnpm deploy --filter @civora/directory --prod --legacy /out \
 && test -f /out/dist/cli.js && test -f /out/dist/server.js \
 && find /out/node_modules/.pnpm -type d \( -name test -o -name tests -o -name __tests__ \) -prune -exec rm -rf {} +

FROM node:26-alpine AS runtime
ENV NODE_ENV=production
# The base image's Alpine packages are brought up to the latest fixes of its release: an image tag can lag behind
# Alpine's security updates (busybox, OpenSSL), and the image scan in CI refuses fixed HIGH/CRITICAL findings.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=build /out /app
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--core", "http://civora-core:3000", "--origin", "https://www.civora-cell.invalid", "--port", "8080"]

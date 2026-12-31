# guide-ai image (Phase 10 work package 9; docs/phase-10/10). Build context: repository root.
#   docker build -f services/guide/Dockerfile -t civora-guide:dev .
# The CIVORA Guide: answers only from official, cited passages, never decides. Same rules as the core image (ADR-013,
# ADR-027): pnpm from npm, no package manager and no write access to its code at runtime, a high non-system UID.
# Debian, not Alpine: the llama.cpp CPU binary (@node-llama-cpp/linux-x64, from npm, in the lockfile) links glibc.
# Not in the image, by design:
#   - the Phase 5 drafts (P10-DEC2): dev and test mount them read-only, so no image can serve an unreviewed procedure;
#   - the model weights (P10-PV1): mounted at GUIDE_MODELS_DIR and checked against the pack's SHA-256 before loading.
# Optional: behind a TLS-inspecting proxy, pass its CA as a build secret (never baked into the image):
#   docker build --secret id=proxy_ca,src=/path/ca.crt ...
FROM node:26-trixie-slim AS build
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json .npmrc ./
COPY packages ./packages
COPY services/guide ./services/guide
RUN --mount=type=secret,id=proxy_ca,required=false \
    export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; [ -f /run/secrets/proxy_ca ] || unset NODE_EXTRA_CA_CERTS; \
    npm install --global --ignore-scripts pnpm@10.28.0 && \
    pnpm install --frozen-lockfile --filter @civora/guide... \
 && pnpm --filter @civora/guide... run build \
 && pnpm --filter @civora/country-packs run verify \
 && pnpm deploy --filter @civora/guide --prod --legacy /out \
 && test -f /out/dist/src/main.js && test -d /out/migrations-public && test -d /out/migrations-store \
 && test -d /out/templates && test -d /out/eval \
 && ! find /out -path '*/content/*/curation*' | grep -q . \
 && arch="$(node -p process.arch)" \
 && test -f "/out/node_modules/.pnpm/@node-llama-cpp+linux-$arch@3.22.5/node_modules/@node-llama-cpp/linux-$arch/bins/linux-$arch/llama-addon.node" \
 && find /out/node_modules/.pnpm -mindepth 1 -maxdepth 1 -name '@node-llama-cpp+*' ! -name "@node-llama-cpp+linux-$arch@*" -exec rm -rf {} + \
 && find /out/node_modules/.pnpm -path '*/node-llama-cpp/llama/gitRelease.bundle' -delete \
 && find /out/node_modules -xtype l -delete \
 && find /out/node_modules/.pnpm -type d \( -name test -o -name tests -o -name __tests__ \) -prune -exec rm -rf {} +
# Kept: the prebuilt CPU binary for this image's architecture. Removed: the other architectures' binaries and the links
# to them, and llama.cpp's source (only for building it, which the runtime never does: getLlama({ build: 'never' })).

FROM node:26-trixie-slim AS runtime
ENV NODE_ENV=production PORT=3200
# The base image's Debian packages are brought up to the latest fixes of its release (the image scan in CI refuses
# fixed HIGH/CRITICAL findings), and the package managers bundled with Node are removed: nothing installs at runtime.
RUN apt-get update \
 && apt-get -y --no-install-recommends upgrade \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
# Code is owned by root and only readable by the runtime user: the process cannot modify itself.
COPY --from=build /out /app
# High, non-system UID/GID; matches the Helm chart's securityContext.
USER 10001:10001
EXPOSE 3200
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:3200/healthz/ready').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/src/main.js"]

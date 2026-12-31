# civora-health-bridge image (Phase 7, ADR-007, ADR-028). Build context: repository root.
#   docker build -f services/health-bridge/Dockerfile -t civora-health-bridge:dev .
# Its own image, built only from the health-bridge and @civora/policies: no code of the core or the apps is in the build
# context it copies (founder condition P7-C8). One image, five commands in the health cluster:
#   node dist/src/main.js                       the bridge (port 3100; metrics 9464)
#   node dist/src/source/main.js                the SIMULATED record source (port 3110, synthetic records only)
#   node dist/src/tools/provision-medplum.js    Medplum provisioning and the P7-C1/C2/C4 checks (one-shot)
#   node dist/src/tools/tls-front.js            TLS in front of Medplum, in its pod (Kubernetes chart, S7-6)
#   node node_modules/node-pg-migrate/bin/node-pg-migrate.js up ...   migrations (one-shot; see docker-compose)
# Base images are pinned by tag here; CI pins them by digest (renovate keeps digests current).
# Optional: behind a TLS-inspecting proxy, pass its CA as a build secret: --secret id=proxy_ca,src=/path/ca.crt
FROM node:26-alpine AS build
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json .npmrc ./
COPY packages/policies ./packages/policies
COPY services/health-bridge ./services/health-bridge
RUN --mount=type=secret,id=proxy_ca,required=false \
    export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; [ -f /run/secrets/proxy_ca ] || unset NODE_EXTRA_CA_CERTS; \
    npm install --global --ignore-scripts pnpm@10.28.0 && \
    pnpm install --frozen-lockfile --filter @civora/health-bridge... \
 && pnpm --filter @civora/health-bridge... run build \
 && pnpm deploy --filter @civora/health-bridge --prod --legacy /out \
 && test -f /out/dist/src/main.js && test -f /out/dist/src/source/main.js && test -f /out/dist/src/tools/provision-medplum.js \
 && test -f /out/dist/src/tools/tls-front.js \
 && test -d /out/migrations && test -z "$(find /out/dist -name '*.test.js')" \
 && find /out/node_modules/.pnpm -type d \( -name test -o -name tests -o -name __tests__ \) -prune -exec rm -rf {} +

FROM node:26-alpine AS runtime
# No CIVORA_ENV here (finding S7-15): the dev cell, CI and the chart set it; an image started without it refuses to start.
ENV NODE_ENV=production PORT=3100
# Only `node` at runtime: the package managers bundled in the base image are removed; Alpine packages brought up to the
# latest fixes of the release (the CI image scan refuses fixed HIGH/CRITICAL findings).
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /var/lib/civora-health && chown 10001:10001 /var/lib/civora-health && chmod 700 /var/lib/civora-health
# /var/lib/civora-health: the Medplum client written by provisioning and read by the bridge (a named volume takes this
# directory's owner when first mounted).
WORKDIR /app
# Code owned by root, readable by the runtime user: the process cannot modify itself.
COPY --from=build /out /app
USER 10001:10001
EXPOSE 3100 9464
# The probe speaks TLS 1.3 when the bridge has TLS settings (ASVS V12.3) and verifies the bridge's certificate.
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD ["node", "dist/src/tools/probe.js"]
CMD ["node", "dist/src/main.js"]

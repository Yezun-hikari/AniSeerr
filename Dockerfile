# Multi-arch (linux/amd64, linux/arm64).
# AniSeerr has no native modules (node:sqlite is built into Node 22), so every RUN step
# executes natively on the build machine ($BUILDPLATFORM) and the target stage only
# copies files. Cross-building for the Raspberry Pi therefore needs no QEMU emulation.

FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY ui ./ui
RUN npm run build

FROM --platform=$BUILDPLATFORM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force && mkdir -p /out/data

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=5010 \
    DATA_DIR=/data
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/ui/dist ./ui/dist
COPY --from=prod-deps --chown=node:node /out/data /data
# Runs as uid/gid 1000 ("node") by default; override with `user:` in compose to match your media library owner.
USER node
EXPOSE 5010
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
CMD ["node", "--no-warnings=ExperimentalWarning", "dist/main.js"]

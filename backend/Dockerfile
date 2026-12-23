FROM node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS base
WORKDIR /app
RUN node -e "if (process.versions.node.split('.')[0] !== '22') throw new Error('Node 22.x is required')" \
  && apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
COPY src ./src
COPY assets ./assets
RUN DATABASE_URL='postgresql://build:build@127.0.0.1:5432/build' DIRECT_URL='postgresql://build:build@127.0.0.1:5432/build' npm run build

# Release-only target: retains Prisma CLI and TSX for controlled migrations/seeding.
FROM build AS migration
ENV NODE_ENV=production
CMD ["npm", "run", "migrate:deploy"]

FROM build AS producao
# optional too: the Prisma CLI, its engines and TypeScript are optional peers of @prisma/client and would stay (150 MB).
# The API uses the native PostgreSQL engine, so the WebAssembly ones for every other database go as well.
RUN npm prune --omit=dev --omit=optional \
  && rm -f node_modules/@prisma/client/runtime/query_engine_bg.* node_modules/@prisma/client/runtime/query_compiler_bg.*

# Runtime image contains only production dependencies and compiled application code: it starts from the clean base,
# so the sources, the build tools and the npm cache never reach the 1 GB VM's disk as image layers.
FROM base AS runtime
COPY --from=producao /app/package.json ./
COPY --from=producao /app/node_modules ./node_modules
COPY --from=producao /app/dist ./dist
COPY --from=producao /app/assets ./assets
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 RFID_BRIDGE_ENABLED=false
USER node
EXPOSE 3000
# Liveness only (/health has no database query), so the Neon compute can scale to zero when idle. Bash instead of a
# second Node process every 30 s.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3000 && printf 'GET /health HTTP/1.0\\r\\n\\r\\n' >&3 && head -n1 <&3 | grep -q ' 200 '"]
CMD ["node", "dist/src/server.js"]

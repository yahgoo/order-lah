# Order Lah backend — B7 cloud-prep image definition.
#
# NOT BUILT: Docker is not installed on this machine. Everything asserted
# about this file (test/b7.test.ts) is a STATIC CHECK of its text — not
# build proof. A real `docker build` on the cloud host is still outstanding.
#
# How the app runs today (package.json untouched): `npm start` = `tsx
# src/server.ts`, `npm run dev` = `tsx watch src/server.ts`, and
# tsconfig.json sets noEmit — there is NO build script and no compiled
# output; the app executes TypeScript directly through tsx, which is a
# devDependency. Since package files must not change, the build stage below
# compiles src/ with the project's OWN TypeScript compiler via the new
# tsconfig.build.json (same options, emit to dist/, src only), and the
# runtime stage runs plain `node dist/server.js`: no tsx, no devDependencies.

# ---------- build stage: all deps, compile with the project's own tsc ----------
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN ./node_modules/.bin/tsc -p tsconfig.build.json

# ---------- runtime stage: Node LTS slim, prod deps only, non-root ----------
FROM node:24-slim AS runtime
# PORT is read by src/config.ts (Number(env.PORT ?? 8787)) and the server
# listens on config.port with no host binding assumption. Secrets are NEVER
# baked here: APP_TOKEN, AUDIO_URL_SECRET and every provider key arrive only
# as runtime environment variables from the host.
ENV NODE_ENV=production \
    PORT=8787
# Durable state paths come from env vars pointing at the MOUNTED DISK, never
# from files inside the image:
#   SPEND_LEDGER_FILE, NOSANA_SPEND_LEDGER_FILE, NOSANA_JOB_STATE_FILE
#   AUDIO_CACHE_DIR           e.g. /data/audio-cache
# The host mounts its disk at /data; the image copies no ledger and no cache.
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Boot reads worker/server.py to build any GPU job body; absent, the GPU path
# fails closed (server.ts). audio/ is the approved static clip dir (absent,
# the static route 404s); neither is edited — both are copied read-only.
COPY worker ./worker
COPY audio ./audio
# The mounted-disk placeholder; the host owns real contents on /data.
RUN mkdir -p /data && chown -R node:node /data
USER node
# Documents the default only; the host sets PORT and maps it.
EXPOSE 8787
CMD ["node", "dist/server.js"]

# One image for the hosted demo: sample portal server, API, worker and dashboard in one container.
# PostgreSQL is separate (a managed database). Only the dashboard is public, on $PORT.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY apps/fake-gem/package.json apps/fake-gem/
COPY packages/config/package.json packages/config/
COPY packages/connectors/package.json packages/connectors/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/documents/package.json packages/documents/
COPY packages/domain/package.json packages/domain/
COPY packages/messaging/package.json packages/messaging/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm run build -w apps/web && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# Fonts for the canvas that draws the sample portal's scanned page (the slim image has none).
RUN apt-get update && apt-get install -y --no-install-recommends fonts-liberation fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
# Documents, raw pages and the sample portal's state. Mount a volume here to keep them across restarts.
RUN mkdir -p /app/var && chown -R node:node /app/var
USER node
EXPOSE 3000
CMD ["node", "scripts/start-production.mjs"]

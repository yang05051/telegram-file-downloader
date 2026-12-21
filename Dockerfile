FROM node:24-trixie-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
USER node
COPY src/ src/

FROM base AS test
COPY test/ test/
RUN --network=none node --test

FROM base AS runtime
CMD ["node", "src/index.mjs"]

FROM node:24-trixie-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3-venv \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
ENV PATH="/opt/yt-dlp/bin:${PATH}"
RUN python3 -m venv /opt/yt-dlp \
 && python3 -m pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
FROM base AS app
RUN install -d -m 0700 -o node -g node /home/node/.telegram-file-downloader
USER node
COPY src/ src/

FROM app AS test
COPY test/ test/
RUN --network=none python3 -B -m unittest discover -s test -p '*_test.py'
RUN --network=none node --test

FROM app AS runtime
CMD ["node", "src/index.mjs"]

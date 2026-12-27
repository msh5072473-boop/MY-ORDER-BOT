FROM node:20-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && npm install --omit=dev \
  && npx playwright install --with-deps chromium \
  && rm -rf /root/.npm /var/lib/apt/lists/*

COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /data
VOLUME ["/data"]
ENV DATA_DIR=/data
ENV PORT=3000
EXPOSE 3000

CMD ["node", "src/server.js"]

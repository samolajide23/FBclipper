FROM node:22-slim

ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# YouTube changes frequently break the monthly stable release between
# releases. yt-dlp recommends its nightly channel for regular use.
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_linux \
      -o /usr/local/bin/yt-dlp \
  && chmod +x /usr/local/bin/yt-dlp \
  && /usr/local/bin/yt-dlp --version \
  && /usr/local/bin/yt-dlp --remote-components ejs:github --version

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY server.mjs clip-worker.mjs ./

EXPOSE 9000
CMD ["node", "server.mjs"]


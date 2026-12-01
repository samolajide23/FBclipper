FROM node:22-slim

ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# Standalone PyInstaller build ("yt-dlp" is a Python zipapp and would need
# python3 in the image; "yt-dlp_linux" needs nothing).
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
      -o /usr/local/bin/yt-dlp \
  && chmod +x /usr/local/bin/yt-dlp \
  && /usr/local/bin/yt-dlp --version

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY server.mjs ./

EXPOSE 9000
CMD ["node", "server.mjs"]

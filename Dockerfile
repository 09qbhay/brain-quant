FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y \
    chromium \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . /app

ENV PORT=3000
ENV CDP_PORT=9222
ENV AUTO_RESUME=1

EXPOSE 3000

CMD ["sh", "-c", "chromium --headless=new --no-sandbox --disable-gpu --remote-debugging-port=9222 --user-data-dir=/app/BrainProfile https://platform.worldquantbrain.com & node server.js"]

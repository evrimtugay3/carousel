FROM node:22-bookworm-slim

WORKDIR /app
COPY --chown=node:node package.json server.mjs ./
COPY --chown=node:node lib/ ./lib/
COPY --chown=node:node public/ ./public/
RUN install -d -o node -g node -m 0700 /app/data

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]

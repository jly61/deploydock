FROM node:22.19.0-bookworm-slim
WORKDIR /fixture
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.mjs probe.mjs ./
USER node
HEALTHCHECK --interval=2s --timeout=3s --retries=30 CMD ["node", "probe.mjs", "health"]
CMD ["node", "server.mjs"]

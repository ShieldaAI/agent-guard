# The control room as one container. Run exactly one, always on: its state is in memory.
FROM node:22-slim
WORKDIR /app
RUN npm init -y > /dev/null && npm install --omit=dev --ignore-scripts @shieldaai/agent-guard-adapters@1.12.0
COPY room.mjs .
ENV HOST=0.0.0.0 PORT=7400
EXPOSE 7400
USER node
CMD ["node_modules/.bin/agent-guard-room", "room.mjs"]

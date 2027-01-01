FROM node:24-bookworm-slim AS build
WORKDIR /build
ENV npm_config_replace_registry_host=always
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY a-base-agent/package.json a-base-agent/
RUN npm ci --no-audit --no-fund
COPY LICENSE tsconfig.json ./
COPY scripts/build.mjs scripts/runtime.mjs scripts/
COPY scripts/package/ scripts/package/
COPY a-base-agent/src/ a-base-agent/src/
COPY shared/ shared/
COPY server/ server/
COPY web/ web/
RUN npm run package:docker

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production MOJI_CONTAINER=1 PORT=9882
COPY --from=build /build/dist/ ./
RUN mkdir /app/data && chown node:node /app/data && chmod 700 /app/data
USER node
EXPOSE 9882
VOLUME ["/app/data"]
CMD ["node", "server/dist/main.mjs"]

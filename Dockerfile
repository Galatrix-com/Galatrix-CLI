# The Galatrix MCP server in a container, built from this repo's source: what directories such as
# Glama run to check the server and list its tools. Everyday use needs no container:
#   npx -y @galatrix/cli mcp
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY LICENSE NOTICE ./
ENTRYPOINT ["node", "dist/cli.js", "mcp"]

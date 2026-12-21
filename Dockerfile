FROM node:22-alpine

WORKDIR /app

COPY package*.json ./

RUN npm install

COPY . .

RUN npm run build

# Two things matter here:
#
# 1. The transport mode must be explicit. index.ts defaults argv[2] to "stdio",
#    which would start a STDIO server with no HTTP listener at all — so any
#    deployment relying on the bare command was overriding it elsewhere.
#
# 2. --max-old-space-size must be set. V8's default old-space ceiling is ~2 GB
#    regardless of how much memory the container has. Each live MCP session keeps
#    its own McpServer (the SDK forbids sharing one), so the ceiling is what
#    bounds session capacity.
#
# Override the value for a smaller instance — keep it comfortably under the
# container limit so V8 does the GC before the container limit is reached.
ENV NODE_OPTIONS="--max-old-space-size=12288"

CMD ["node", "/app/dist/index.js", "HTTPAndSSE"]

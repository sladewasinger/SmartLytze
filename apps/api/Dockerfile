FROM node:22-slim

WORKDIR /app
COPY package.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/api/package.json apps/api/
RUN npm install --workspace=@smartlytze/contracts --workspace=@smartlytze/api --include-workspace-root

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/api apps/api
RUN npm run build --workspace=@smartlytze/contracts && npm run build --workspace=@smartlytze/api

EXPOSE 3001
CMD ["node", "apps/api/dist/server.js"]

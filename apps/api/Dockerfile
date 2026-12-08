FROM node:22.14-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/api apps/api
COPY configs/example-room.json configs/example-room.json
RUN npm run build --workspace=@smartlytze/contracts && npm run build --workspace=@smartlytze/api

EXPOSE 3001
CMD ["node", "apps/api/dist/server.js"]

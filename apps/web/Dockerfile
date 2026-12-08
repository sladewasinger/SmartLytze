FROM node:22-slim AS build
WORKDIR /app
COPY package.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/web/package.json apps/web/
RUN npm install --workspace=@smartlytze/contracts --workspace=@smartlytze/web --include-workspace-root

COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/web apps/web
RUN npm run build --workspace=@smartlytze/contracts && npm run build --workspace=@smartlytze/web

FROM nginx:alpine
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
RUN printf 'server {\n  listen 80;\n  location /api/ { proxy_pass http://api:3001; }\n  location /ws/ { proxy_pass http://api:3001; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; }\n  location / { try_files $uri /index.html; }\n}\n' > /etc/nginx/conf.d/default.conf
EXPOSE 80

# M1 build image — deployment unit finalizes Traefik labels per house standard
FROM node:22-alpine
WORKDIR /hub
COPY package.json tsconfig.json ./
RUN npm i --ignore-scripts || true
COPY src ./src
RUN npm run build && npm prune --omit=dev
COPY SPEC.md README.md LICENSE ./
EXPOSE 8100
CMD ["node", "dist/server.js", "--port", "8100", "--data", "/hub/data"]

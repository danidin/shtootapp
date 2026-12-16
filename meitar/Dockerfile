FROM node:20-alpine AS meitar-build

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npx tsc

FROM node:20-alpine AS meitar-run

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=meitar-build /app/dist ./dist
USER node

CMD ["node", "dist/index.js"]

FROM node:20-alpine AS irun-build

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npx tsc

FROM node:20-alpine AS irun-run

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=irun-build /app/dist ./dist
USER node
EXPOSE 4500

CMD ["node", "dist/index.js"]

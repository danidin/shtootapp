FROM node:20-alpine AS kis-build

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npx tsc

FROM node:20-alpine AS kis-run

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=kis-build /app/dist ./dist
USER node
EXPOSE 4300

CMD ["node", "dist/index.js"]

FROM node:20-alpine AS boris-build

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npx tsc

FROM node:20-alpine AS boris-run

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=boris-build /app/dist ./dist
USER node
EXPOSE 4100

CMD ["node", "dist/index.js"]

FROM node:20-alpine AS ayin-build

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npx tsc

FROM node:20-alpine AS ayin-run

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=ayin-build /app/dist ./dist
# The files volume is mounted here; owned by node so ayin can write to it.
RUN mkdir -p /data && chown node /data
USER node
EXPOSE 4200

CMD ["node", "dist/index.js"]

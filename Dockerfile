# Stage 1: build the React frontend
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js postcss.config.js ./
COPY client ./client
COPY public ./public
RUN npm run build
RUN npm prune --production

# Stage 2: lean runtime image
FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY src ./src
COPY package.json .

# SQLite lives in /app/data. Create it owned by uid 1000 so a fresh volume is writable by the
# app user. A volume that already exists keeps its own ownership and must be writable by
# uid 1000 (in Kubernetes the pod's fsGroup does that).
RUN mkdir -p /app/data && chown 1000:1000 /app/data

# Run as the `node` user (uid/gid 1000) in every environment, not only where the platform
# sets a user. Numeric, so Kubernetes can verify runAsNonRoot without a securityContext.
USER 1000:1000

EXPOSE 3001 9090
CMD ["node", "src/index.js"]

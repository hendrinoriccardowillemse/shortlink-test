# The published image is public: nothing secret may be copied in or set here.
# All configuration comes from the environment at run time (see .env.example).

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM base AS production-packages
RUN npm ci --omit=dev --ignore-scripts

# Node.js and the system files it needs, with no shell or package manager: less to download when the
# app starts from zero, and less for an attacker to use. "nonroot" runs as user 65532.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661
ENV NODE_ENV=production PATH=/nodejs/bin:/usr/bin:/bin
WORKDIR /app
COPY package.json ./
COPY --from=production-packages /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER 65532
EXPOSE 8080
# The base image's own entrypoint is node. Cleared, so that the backup job can name its command in full.
ENTRYPOINT []
CMD ["node", "dist/main.js"]

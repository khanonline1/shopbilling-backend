# One image for both services. Build from the project root:
#   docker build -f deploy/Dockerfile -t shop-billing .
FROM node:24-slim
WORKDIR /app
COPY ["backend server/*.mjs", "backend server/package.json", "./backend server/"]
COPY ["backend server/portal", "./backend server/portal/"]
COPY admin/*.mjs admin/*.sh admin/package.json ./admin/
COPY admin/public ./admin/public
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production \
    DATABASE_PATH=/data/entitlements.sqlite \
    SIGNING_KEY_PATH=/data/signing-key.pem \
    ADMIN_AUTH_KEY_PATH=/data/admin-auth-key.bin \
    BACKUP_DIR=/data/backups
VOLUME /data
WORKDIR "/app/backend server"
EXPOSE 8787
CMD ["node", "server.mjs"]

# Portal: Node 24 sin dependencias. Los bloques se bajan de GitHub al arrancar (quedan en /data/bloques).
FROM node:24.21.0-alpine
WORKDIR /app
COPY portal.mjs ./
RUN mkdir /data && chown node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:8080/salud || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "portal.mjs"]

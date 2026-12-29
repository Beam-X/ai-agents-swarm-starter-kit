FROM node:24-bookworm-slim
WORKDIR /workspace
ENV CI=true npm_config_offline=true
COPY . .
RUN chown -R node:node src tests
USER node
ENTRYPOINT ["timeout","--signal=KILL","1000","node","tools/swarm/check-candidate.mjs"]

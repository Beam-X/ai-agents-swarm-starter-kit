FROM node:24-bookworm-slim
WORKDIR /workspace
ENV CI=true npm_config_offline=true
COPY . .
# Only the configured application directories need to accept candidate files.
RUN node --input-type=module -e 'import {project} from "./agents/config.mjs"; import {mkdirSync} from "node:fs"; for (const p of project.writableRoots) mkdirSync(p,{recursive:true})' \
 && node --input-type=module -e 'import {project} from "./agents/config.mjs"; import {execFileSync} from "node:child_process"; execFileSync("chown",["-R","node:node","--",...project.writableRoots])'
USER node
ENTRYPOINT ["timeout","--signal=KILL","1000","node","tools/swarm/check-candidate.mjs"]

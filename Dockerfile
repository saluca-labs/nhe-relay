# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Saluca Labs
#
# Builds the nhe-relay:latest image the install bundle names. Runs the Node host server
# (host/server.js) instead of the Cloudflare Worker, so the relay can be self-hosted on-prem.
# Zero dependencies: nothing is installed, the source is copied and run with Node.
#
#   docker build -t nhe-relay:latest .
#   docker run -p 9001:9001 -e NHE_RELAY_PORT=9001 -e RELAY_HMAC_KEY=<key> -e RELAY_ENABLED=yes nhe-relay:latest
#
# HOST defaults to 0.0.0.0 so the server is reachable from outside the container. A compose
# stack overrides NHE_RELAY_PORT (e.g. 9001) and mounts its secrets.

FROM node:24-alpine

WORKDIR /app

# "type": "module" in package.json is what makes host/server.js an ESM module.
COPY package.json ./
COPY host/ ./host/
COPY src/ ./src/
COPY relay.config.js ./relay.config.js
COPY personas/ ./personas/
COPY knowledge/ ./knowledge/

# Bind every interface so the stack can reach the relay from outside the container.
ENV HOST=0.0.0.0
# A default port so the image starts standalone; compose overrides this (e.g. 9001).
ENV NHE_RELAY_PORT=8787
# Kill switch ships off; the operator sets RELAY_ENABLED=yes and provides RELAY_HMAC_KEY.
ENV RELAY_ENABLED=no

EXPOSE 8787

USER node

CMD ["node", "host/server.js"]

# syntax=docker/dockerfile:1
# Maxwell Core headless runner image.
#
# This is the container that runs one Maxwell workflow headlessly:
#   node .claude/scripts/run-headless.mjs --workflow <name> --company <id> [--app ...] [--env ...]
#
# The image bakes the harness (.claude / .agents / opencode.json) at the build commit and carries
# the toolchain the runner needs: Node 22, the OpenCode CLI, git, openssl, and age + sops for the
# sops/age-encrypted credential *references* in applications/<app>/credentials.json (values are never
# decrypted into the workspace). Company state (company-profile/<company>, applications, kpis) is NOT
# baked; it is provided at run time by the Kubernetes Job (an init container clones the state repo onto
# a writable workspace volume). See README "Headless deployment (Maxwell Core runner)".
#
# Phase 1 workflows (refresh-ctx, refresh-soc, report-*) need no scanner sandbox, so this image ships
# no Docker client. Phase 2 (execute-scr and the probes) runs scanners through the cluster's Kubernetes
# executor, not Docker-in-image.

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim

# Toolchain. curl is needed only to fetch sops; it is removed from the final layer's package cache.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssl age curl \
 && rm -rf /var/lib/apt/lists/*

# sops, pinned, for age-encrypted credential references.
ARG SOPS_VERSION=3.9.4
RUN arch="$(dpkg --print-architecture)" \
 && curl -fsSL -o /usr/local/bin/sops \
      "https://github.com/getsops/sops/releases/download/v${SOPS_VERSION}/sops-v${SOPS_VERSION}.linux.${arch}" \
 && chmod 0755 /usr/local/bin/sops \
 && sops --version

# OpenCode CLI (the headless harness; authenticates from the environment, e.g. ANTHROPIC_API_KEY or a
# Bedrock provider). Pinned to a verified release; bump deliberately.
ARG OPENCODE_VERSION=1.19.6
RUN npm install -g "opencode-ai@${OPENCODE_VERSION}" && opencode --version || true

WORKDIR /workspace

# Harness + manifests only (the .dockerignore keeps company state and checkouts out of the build).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

# Run as the image's built-in non-root `node` user (uid 1000); the writable workspace state is mounted at run time.
RUN chown -R node:node /workspace
USER node

ENV NODE_ENV=production \
    MAXWELL_HARNESS=opencode

# The Kubernetes Job supplies the arguments (--workflow, --company, ...).
ENTRYPOINT ["node", ".claude/scripts/run-headless.mjs"]

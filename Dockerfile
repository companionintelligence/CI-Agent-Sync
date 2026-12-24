# CI Agent Sync's console in Hub mode, for the CI Hub (docs/hub.md). From the repository root,
# build the committed files alone (a tar piped to `docker build -` would skip .dockerignore):
#
#   src=$(mktemp -d) && git archive HEAD | tar -x -C "$src"
#   docker build -t ci-agent-sync:dev "$src"
#
# The base image is pinned by digest. To move it, take the multi-arch index digest of the new tag:
#   docker buildx imagetools inspect node:22.x.y-bookworm-slim
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base

# Debian packages at exact versions: tini (PID 1), git and ripgrep for the console's repository
# checks, ca-certificates, and curl and unzip for scripts/setup-toolchains.sh. Debian drops a
# version once an update replaces it, so when this step fails, take the new Candidate versions
# from:  docker run --rm <the base image> sh -c 'apt-get update && apt-cache policy
#        tini git ripgrep ca-certificates curl unzip'
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    tini=0.19.0-1+b3 \
    git=1:2.39.5-0+deb12u3 \
    ripgrep=13.0.0-4+b2 \
    ca-certificates=20250419~deb12u2 \
    curl=7.88.1-10+deb12u15 \
    unzip=6.0-28+deb12u1 \
  && rm -rf /var/lib/apt/lists/*

# The store's production dependencies.
WORKDIR /opt/ci-agent-sync
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# Quint (with Apalache and its Rust evaluator), Dafny and Bombadil, installed as the console's
# user and checked against the sha256 pins in integrations/verification/toolchains.yaml. Dafny has
# no linux-arm64 release, so only the amd64 image has it. The stage builds on base, so a change to
# package.json or package-lock.json, a version bump included, downloads and installs them again, as
# a change to the install script or the pins does; a change to the store's other files reuses these
# layers. Quint's releases carry no licence text, so the Apache-2.0 and TLC texts come from
# Apalache's jar; NOTICE.md lists what the image redistributes.
FROM base AS toolchains
COPY scripts/setup-toolchains.sh scripts/toolchain-pins.mjs scripts/
COPY integrations/verification/toolchains.yaml integrations/verification/
ENV CI_AGENT_SYNC_TOOLCHAINS=/opt/toolchains/cache \
  CI_AGENT_SYNC_BIN_DIR=/opt/toolchains/bin \
  DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
RUN install -d -o node -g node /opt/toolchains
USER node
RUN export HOME="$(mktemp -d)" \
  && ./scripts/setup-toolchains.sh install --apply \
  && ./scripts/setup-toolchains.sh verify \
  && ln -s "$CI_AGENT_SYNC_TOOLCHAINS/quint/$(node scripts/toolchain-pins.mjs pin quint)" /opt/toolchains/quint-home \
  && mkdir /opt/toolchains/licenses \
  && jar="$(echo /opt/toolchains/quint-home/apalache-dist-*/apalache/lib/apalache.jar)" \
  && unzip -p "$jar" LICENSE-2.0.txt > /opt/toolchains/licenses/Apache-2.0.txt \
  && unzip -p "$jar" License_tla2tools.txt > /opt/toolchains/licenses/TLC-MIT.txt \
  && rm -rf "$HOME"

# The image: the toolchains and the store, both owned by root, so the console cannot change its
# own tools or code. The store's local/ folder (rendered config, evidence) is on the data volume,
# and backups are in /data/state/backups.
FROM base
COPY --from=toolchains --chown=root:root /opt/toolchains /opt/toolchains
COPY . .
RUN find . \( -type d ! -perm -005 -o -type f ! -perm -004 \) -exec chmod a+rX {} + \
  && chmod 0755 docker/entrypoint.sh \
  && cp docker/licenses/* /opt/toolchains/licenses/ \
  && ln -s /data/local local
# What the console keeps is under /data, the one volume; checks also need a writable /tmp.
# Making /data and its workspace here, owned by the console's user, gives a new named volume the
# same owner, also when a folder is bound under /data/repos. A folder bound at /data gets neither.
RUN install -d -o node -g node /data /data/repos

# The version in package.json; src/hub-mode.test.ts holds the two together.
ARG VERSION=0.2.1
LABEL org.opencontainers.image.title="CI Agent Sync" \
  org.opencontainers.image.source="https://github.com/companionintelligence/CI-Agent-Sync" \
  org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0" \
  org.opencontainers.image.version="${VERSION}"

# HOME moves to the data volume, so the wrappers and QUINT_HOME point into the image by path.
ENV HOME=/data/home \
  CI_AGENT_SYNC_STATE=/data/state \
  CI_ROOT=/data/repos \
  CI_AGENT_SYNC_TOOLCHAINS=/opt/toolchains/cache \
  CI_AGENT_SYNC_BIN_DIR=/opt/toolchains/bin \
  QUINT_HOME=/opt/toolchains/quint-home \
  DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 \
  PATH=/opt/toolchains/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER 1000:1000
EXPOSE 18802
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD ["node", "/opt/ci-agent-sync/docker/healthcheck.mjs"]
# The entry point execs tini once the key is out of the environment, so PID 1 never holds it.
ENTRYPOINT ["/opt/ci-agent-sync/docker/entrypoint.sh"]

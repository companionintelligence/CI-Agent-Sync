# Image for backing up and restoring Codex, Claude Code and OpenCode settings. Only `backup` and
# `restore` run here: the other commands need zsh, Ruby, git or ripgrep, which it does not have.
# The build context is prepared by scripts/package-distributions.sh.
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

ARG VERSION=dev
LABEL org.opencontainers.image.title="CI Agent Sync" \
      org.opencontainers.image.description="Redacted agent harness configuration backup and restore" \
      org.opencontainers.image.source="https://github.com/companionintelligence/CI-Agent-Sync" \
      org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0" \
      org.opencontainers.image.version=$VERSION

COPY --chown=0:0 app/ /opt/agent-sync/
COPY --chown=0:0 entrypoint.sh /usr/local/bin/agent-sync-entrypoint
COPY --chown=1000:1000 data/ /data/
ENV HOME=/data/home \
    CI_AGENT_SYNC_STATE=/data/state \
    XDG_CONFIG_HOME=/data/home/.config
WORKDIR /data
VOLUME ["/data"]
USER 1000:1000
ENTRYPOINT ["/bin/sh", "/usr/local/bin/agent-sync-entrypoint"]
CMD ["--help"]

# Claude Code in a container, as the agent of this stack.
#
# The agent reaches only the `mcp` service of the stack (Compose network
# `agent`) and the Internet. It has no host files, no Docker socket and no
# route to phoenixd or Helios. The MCP servers are fixed by the managed file
# /etc/claude-code/managed-mcp.json: this copy has only `firebird`, and
# Compose mounts CLAUDE_MCP_CONFIG over it.

# node:24-alpine
ARG NODE_IMAGE=node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1

FROM ${NODE_IMAGE}
# bash and ripgrep for the Claude Code tools; git for repositories in /workspace.
# hadolint ignore=DL3018
RUN apk add --no-cache bash git ripgrep
WORKDIR /opt/claude-code
# package-lock.json pins the version and the integrity of each package. The
# install script links the native binary of this platform.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && ln -s /opt/claude-code/node_modules/.bin/claude /usr/local/bin/claude \
    && claude --version
COPY managed-mcp.json CLAUDE.md /etc/claude-code/
COPY --chmod=0755 mcp-headers.sh /usr/local/bin/firebird-mcp-headers
COPY --chmod=0755 mcp-token-header.sh /usr/local/bin/mcp-token-header
COPY --chmod=0755 entrypoint.sh /usr/local/bin/claude-entrypoint
RUN mkdir /workspace && chown 1000:1000 /workspace
# The image is pinned: no self-update. The system ripgrep has the musl build.
ENV DISABLE_AUTOUPDATER=1 \
    USE_BUILTIN_RIPGREP=0
USER 1000:1000
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/claude-entrypoint"]

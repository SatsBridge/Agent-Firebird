# Helios Ethereum light client, from the official release binary.
#
# There is no official Helios image. The release tarball is fetched for the
# target architecture and checked against its published SHA-256. The binary
# needs glibc >= 2.39, so the base is Debian trixie (bookworm has 2.36).

# debian:trixie-slim, pinned by digest
ARG DEBIAN_IMAGE=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

FROM ${DEBIAN_IMAGE} AS fetch
ARG HELIOS_VERSION=0.12.1
ARG HELIOS_SHA256_AMD64=9913fd8595d94f7d2a13619e508fe5c30ad99830fceda046b869fdcdcf380cfe
ARG HELIOS_SHA256_ARM64=b3350756462356d71167b77b7c4c278ee82336125dc9583d606f9de0e45d69a4
ARG TARGETARCH
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN case "${TARGETARCH}" in \
        amd64) sha="${HELIOS_SHA256_AMD64}" ;; \
        arm64) sha="${HELIOS_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/helios.tar.gz \
        "https://github.com/a16z/helios/releases/download/${HELIOS_VERSION}/helios_linux_${TARGETARCH}.tar.gz" \
    && echo "${sha}  /tmp/helios.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/helios.tar.gz -C /usr/local/bin helios \
    && chmod 0755 /usr/local/bin/helios

FROM ${DEBIAN_IMAGE}
ARG HELIOS_VERSION=0.12.1
LABEL org.opencontainers.image.title="helios" \
      org.opencontainers.image.version="${HELIOS_VERSION}" \
      org.opencontainers.image.source="https://github.com/a16z/helios"
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --user-group --create-home \
        --home-dir /home/helios helios \
    && mkdir -p /data \
    && chown helios:helios /data
COPY --from=fetch /usr/local/bin/helios /usr/local/bin/helios
COPY --chmod=0755 entrypoint.sh /usr/local/bin/helios-entrypoint.sh
USER 10001:10001
ENV HOME=/home/helios
EXPOSE 8545
ENTRYPOINT ["/usr/local/bin/helios-entrypoint.sh"]

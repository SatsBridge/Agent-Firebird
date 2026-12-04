# phoenixd, built from the SatsBridge fork (branch `firebird`).
#
# The fork adds LNURL features and small Firebird changes on top of the
# upstream release. See FIREBIRD.md in the fork. This file follows upstream
# .docker/Dockerfile at v0.9.3, with three changes:
#   - the source is a pinned fork commit, not a branch name;
#   - the base images are pinned by digest;
#   - Gradle and Kotlin/Native caches are BuildKit cache mounts.
# The runtime user (phoenix, uid 1000), paths and entrypoint are the same as
# in acinq/phoenixd, so the existing data volume works without changes.

# eclipse-temurin:21-jdk-jammy, pinned by digest
ARG BUILD_IMAGE=eclipse-temurin:21-jdk-jammy@sha256:d8f38a1b0dd10ea48bfdd161614157d29ef6154ca86371446dcd54cadcda8faf
# debian:bookworm-slim, pinned by digest (the upstream runtime base)
ARG RUNTIME_IMAGE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
# Branch firebird: upstream v0.9.3 + LNURL-auth hardening (FIREBIRD.md).
ARG PHOENIXD_COMMIT=41596e01d9d7fa6ab00077b5a67356eec287fd58

FROM --platform=$BUILDPLATFORM ${BUILD_IMAGE} AS build
ARG TARGETARCH
ARG PHOENIXD_REPO=https://github.com/SatsBridge/phoenixd.git
ARG PHOENIXD_COMMIT
RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
# The build reads `git rev-parse HEAD` for the version string, so keep .git.
WORKDIR /phoenixd
RUN git init -q . \
    && git remote add origin "${PHOENIXD_REPO}" \
    && git fetch -q --depth 1 origin "${PHOENIXD_COMMIT}" \
    && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${PHOENIXD_COMMIT}"
RUN --mount=type=cache,target=/root/.gradle \
    --mount=type=cache,target=/root/.konan \
    case "${TARGETARCH}" in \
        amd64) target=LinuxX64 ;; \
        arm64) target=LinuxArm64 ;; \
        *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && ./gradlew --no-daemon \
        "linkPhoenixdReleaseExecutable${target}" \
        "linkPhoenix-cliReleaseExecutable${target}" \
    && mkdir -p /out \
    && cp build/bin/*/phoenixdReleaseExecutable/phoenixd.kexe /out/phoenixd \
    && cp build/bin/*/phoenix-cliReleaseExecutable/phoenix-cli.kexe /out/phoenix-cli

FROM ${RUNTIME_IMAGE}
ARG PHOENIXD_COMMIT
LABEL org.opencontainers.image.title="phoenixd-firebird" \
      org.opencontainers.image.source="https://github.com/SatsBridge/phoenixd" \
      org.opencontainers.image.revision="${PHOENIXD_COMMIT}"
# bash is for the Compose health check (no curl or wget in the image).
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && addgroup --system phoenix --gid 1000 \
    && adduser --system phoenix --ingroup phoenix --uid 1000 --home /phoenix
USER 1000:1000
WORKDIR /phoenix
COPY --chown=phoenix:phoenix --from=build /out/phoenixd /out/phoenix-cli ./
# Create the data directory so that a new volume gets the phoenix owner.
RUN mkdir -p /phoenix/.phoenix
VOLUME ["/phoenix/.phoenix"]
EXPOSE 9740
ENTRYPOINT ["/phoenix/phoenixd", "--agree-to-terms-of-service", "--http-bind-ip", "0.0.0.0"]

# node:24-alpine
ARG NODE_IMAGE=node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
# golang:1.26-alpine
ARG GO_IMAGE=golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab

# policygate, built from a pinned commit of the SatsBridge fork (branch
# `firebird`). A failing Go test stops the image build.
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS policygate
ARG TARGETARCH
ARG POLICYGATE_REPO=https://github.com/SatsBridge/PolicyApprovalGate.git
ARG POLICYGATE_COMMIT=0c83ad10cef8a32ce754dd602cf036456a0e8705
# hadolint ignore=DL3018
RUN apk add --no-cache git
WORKDIR /src
RUN git init -q . \
    && git remote add origin "${POLICYGATE_REPO}" \
    && git fetch -q --depth 1 origin "${POLICYGATE_COMMIT}" \
    && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${POLICYGATE_COMMIT}"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go test ./... \
    && CGO_ENABLED=0 GOARCH="${TARGETARCH}" \
        go build -trimpath -ldflags=-buildid= -o /out/policygate ./cmd/policygate

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
# For the tests, which run the real binary.
COPY --from=policygate /out/policygate /usr/local/bin/policygate

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=policygate /out/policygate /usr/local/bin/policygate
COPY package.json ./
RUN mkdir /data && chown 1000:1000 /data
USER 1000:1000
CMD ["node", "dist/index.js"]

# Sencho recovery helper.
#
# A purpose-built worker image for volume points: restic built from a pinned
# source commit, plus `sencho-recovery-probe`, on an empty root filesystem.
# Nothing else is in the image, so a container started from it can hold no
# shell, no package manager and no network client.
#
# Sencho publishes this digest and bakes it into the paired Sencho image; the
# runtime only ever starts a helper by digest. Operator-facing setup and
# recovery behavior are described in docs/operations/volume-recovery-points.mdx.

# The 1.27.5 toolchain carries the stdlib fixes for CVE-2026-97044 through
# CVE-2026-97053 (net/http, net/url, and related HIGH advisories) that 1.27.4
# shipped.
ARG GO_IMAGE=golang:1.27.5-alpine@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d

# restic 0.20.0, tag v0.20.0. The tag-to-commit match is checked below, so a
# moved tag or a wrong SHA fails the build instead of shipping different code.
ARG RESTIC_VERSION=0.20.0
ARG RESTIC_COMMIT=9c88ff768f10c192dc6a87619a65a16374080e33

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS restic-builder

ARG RESTIC_VERSION
ARG RESTIC_COMMIT
ARG TARGETARCH

RUN apk add --no-cache git

WORKDIR /src
RUN git init --quiet . \
 && git remote add origin https://github.com/restic/restic.git \
 && git fetch --quiet --depth 1 origin "${RESTIC_COMMIT}" \
 && git checkout --quiet FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "${RESTIC_COMMIT}" \
 && test "$(cat VERSION)" = "${RESTIC_VERSION}"

# Dependency floors. v0.20.0 already resolves github.com/klauspost/compress
# v1.20.3 and google.golang.org/grpc v1.85.0 at or above the fix lines for
# CVE-2026-116591, CVE-2026-63209, and the grpc advisories, so those are not
# pinned here. The three golang.org/x modules below match what the tag resolves
# and the floors the main Dockerfile carries, so one triage covers both
# binaries without downgrading restic's own module choices:
#   golang.org/x/crypto v0.60.0  CVE-2026-56854 (ssh source-address bypass)
#   golang.org/x/net v0.64.0     CVE-2026-46600, CVE-2026-78669, CVE-2026-78661,
#                                CVE-2026-97044 through CVE-2026-97053
#   golang.org/x/text v0.44.0    CVE-2026-56851, CVE-2026-56852 (slice, UTF-8 DoS)
# x/net v0.64.0's go.mod requires those x/crypto and x/text minimums, so the
# three are pinned together.
# `go mod tidy` drops any pin restic does not import.
RUN go get golang.org/x/crypto@v0.60.0 \
           golang.org/x/net@v0.64.0 \
           golang.org/x/text@v0.44.0 \
 && go mod tidy

# `-trimpath` and an empty build id keep the binary reproducible; no CGO means
# no libc in the final stage, which is what lets it run on `scratch`.
RUN CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath \
      -tags "selfupdate disable_grpc_modules" \
      -ldflags "-s -w -buildid=" \
      -o /out/restic ./cmd/restic

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS probe-builder

ARG TARGETARCH

WORKDIR /src
COPY probe/go.mod ./
COPY probe/*.go ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go vet ./... \
 && CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go test ./... \
 && CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags "-s -w -buildid=" -o /out/sencho-recovery-probe .

FROM scratch

ARG RESTIC_VERSION
ARG RESTIC_COMMIT

LABEL org.opencontainers.image.title="sencho-recovery-helper" \
      org.opencontainers.image.description="Restic worker for Sencho volume recovery points" \
      org.opencontainers.image.source="https://github.com/studio-saelix/sencho" \
      org.opencontainers.image.licenses="BSD-2-Clause" \
      org.opencontainers.image.version="${RESTIC_VERSION}" \
      org.opencontainers.image.revision="${RESTIC_COMMIT}" \
      dev.sencho.recovery.helper="1"

COPY --from=restic-builder /out/restic /restic
COPY --from=probe-builder /out/sencho-recovery-probe /sencho-recovery-probe

# The runtime starts the helper with an explicit profile (root, no added
# capability unless the profile names one) and a read-only root filesystem with
# a size-capped /tmp. These defaults only make a manual run behave the same way.
ENV TMPDIR=/tmp
USER 0:0
ENTRYPOINT ["/restic"]

# syntax=docker/dockerfile:1

# Use the host platform for the builder so QEMU is not needed for compilation.
# TARGETOS / TARGETARCH are injected by BuildKit for multi-arch builds.
FROM --platform=$BUILDPLATFORM golang:1.27-bookworm AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
# Bust BuildKit cache when deploy-cluster passes git SHA.
ARG CACHEBUST=0
ARG AGENT_VERSION=dev
ARG TARGETOS=linux
ARG TARGETARCH=amd64
RUN printf 'cachebust=%s\n' "$CACHEBUST"
COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags "-X main.version=${AGENT_VERSION}" -o /out/heimdall-agent ./cmd/agent
# Empty state dir: a fresh named volume mounted here inherits 65532 ownership (nonroot can write).
RUN mkdir -p /out/state

# base-debian13 (still distroless, no shell, nonroot) includes glibc so nvidia-smi
# injected by the nvidia RuntimeClass can execute.
FROM gcr.io/distroless/base-debian13:nonroot
COPY --from=builder /out/heimdall-agent /heimdall-agent
COPY --from=builder --chown=65532:65532 /out/state /var/lib/heimdall
USER 65532:65532
ENTRYPOINT ["/heimdall-agent"]
CMD ["run", "--interval", "10s"]

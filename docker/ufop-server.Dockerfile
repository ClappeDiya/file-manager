# syntax=docker/dockerfile:1.7
# UFOP headless backup server (multi-arch: linux/amd64, linux/arm64).
#
#   docker build -f docker/ufop-server.Dockerfile -t ufop-server .
#   (behind a TLS-intercepting proxy add: --network host --secret id=ca,src=ca.crt
#    --build-arg https_proxy=…; see docker/with-ca.sh)
#   scripts/docker-build.sh --platforms linux/amd64,linux/arm64 --push   # one manifest list on GHCR
#
# Multi-arch: the web UI is built once on the build machine's platform
# (BUILDPLATFORM; its output is architecture-independent), the server binary
# inside each TARGETPLATFORM's userspace. Prefer native buildx nodes because
# ufop-server links GTK/WebKitGTK through Tauri. On Apple Silicon, a builder
# with Rosetta can also run the AMD64 toolchain when QEMU fails to start rustc.
# See docs/release-checklist.md, "Docker images".
#
#   docker run -d -p 8200:8200 -v ufop-data:/data -v /home:/source:ro \
#     -e UFOP_SERVER_PASSWORD=change-me ufop-server
#
# Settings come from environment variables (see ufop-server --help):
# UFOP_SERVER_PORT, UFOP_SERVER_ALLOWED_HOSTNAMES, UFOP_SERVER_PREAUTH_TOKENS,
# UFOP_SERVER_CORS_ORIGINS, UFOP_SETTINGS_ENCRYPTION_KEY, UFOP_ALLOWED_BACKENDS…

# Fedora's signed updates provide patched WebKitGTK 4.1 for both architectures.
ARG SERVER_BASE=docker.io/library/fedora:45@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c

# ── Web UI (once, on the build machine's platform) ──
FROM --platform=$BUILDPLATFORM cgr.dev/chainguard/wolfi-base:latest@sha256:cc7d4006ee760d035bbfb8475cabbed324d2ee400bfce8972742a318608d31fd AS web
WORKDIR /src
RUN apk upgrade --no-cache && apk add --no-cache nodejs-26 npm-12
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh sh /with-ca.sh npm install --global --no-fund --no-audit pnpm@12.26.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs ./
COPY packages ./packages
COPY admin/package.json ./admin/package.json
COPY marketing/package.json ./marketing/package.json
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh sh /with-ca.sh pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh sh /with-ca.sh pnpm build

# ── Fedora OpenSSL security update (per target platform) ──
FROM ${SERVER_BASE} AS openssl-build
WORKDIR /work
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh sh /with-ca.sh sh -c 'dnf -y ${SSL_CERT_FILE:+--setopt=sslcacert="$SSL_CERT_FILE"} --setopt=install_weak_deps=False install rpm-build cpio dnf5-plugins curl-minimal'
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh \
    --mount=type=bind,source=docker/build-fedora-openssl.sh,target=/build-fedora-openssl.sh \
    sh /with-ca.sh bash /build-fedora-openssl.sh

FROM scratch AS openssl-rpm
COPY --from=openssl-build /work/rpm/RPMS /rpms

# ── Shared server base (per target platform) ──
FROM ${SERVER_BASE} AS server-base
# Keep the compiler and runtime on the same package set and retain the RPM
# inventory for scanning. The version floors protect both WebKitGTK packages.
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh \
    --mount=type=bind,from=openssl-rpm,source=/rpms,target=/tmp/openssl-rpms \
    sh /with-ca.sh sh -c 'dnf -y ${SSL_CERT_FILE:+--setopt=sslcacert="$SSL_CERT_FILE"} upgrade --refresh \
    && dnf -y ${SSL_CERT_FILE:+--setopt=sslcacert="$SSL_CERT_FILE"} --setopt=install_weak_deps=False install \
      "webkit2gtk4.1 >= 2.54.3" "javascriptcoregtk4.1 >= 2.54.3" \
      gtk3 libayatana-appindicator-gtk3 /tmp/openssl-rpms/*/openssl-libs-4.0.4-*.rpm \
      ca-certificates tini par2cmdline shadow-utils \
    && dnf clean all && rm -f /tmp/extra-ca.crt'

# ── Server binary ──
FROM server-base AS server
# Set by BuildKit for each --platform (amd64, arm64); plain `docker build` sets it too.
ARG TARGETARCH
ENV PATH=/root/.cargo/bin:$PATH
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh \
    --mount=type=bind,from=openssl-rpm,source=/rpms,target=/tmp/openssl-rpms \
    sh /with-ca.sh sh -c 'dnf -y ${SSL_CERT_FILE:+--setopt=sslcacert="$SSL_CERT_FILE"} --setopt=install_weak_deps=False install \
      gcc gcc-c++ make curl-minimal pkgconf-pkg-config /tmp/openssl-rpms/*/openssl-devel-4.0.4-*.rpm \
      webkit2gtk4.1-devel gtk3-devel libsoup3-devel libayatana-appindicator-gtk3-devel librsvg2-devel \
    && dnf clean all && rm -f /tmp/extra-ca.crt'
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh sh /with-ca.sh sh -c 'case "${TARGETARCH}" in \
        amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; *) echo "unsupported TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; esac \
      && curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/dist/${arch}-unknown-linux-gnu/rustup-init" \
      && chmod +x /tmp/rustup-init && /tmp/rustup-init -y --profile minimal && rm /tmp/rustup-init && cargo --version'
WORKDIR /src
COPY crates ./crates
COPY src-tauri ./src-tauri
# Guides embedded by include_str! in the Rust library.
COPY docs ./docs
# tauri::generate_context! reads the frontend dist path at compile time.
COPY --from=web /src/dist ./dist
# Registry and target caches are kept per architecture between builds.
RUN --mount=type=secret,id=ca --mount=type=bind,source=docker/with-ca.sh,target=/with-ca.sh \
    --mount=type=cache,id=ufop-cargo-registry-${TARGETARCH},target=/root/.cargo/registry \
    --mount=type=cache,id=ufop-server-target-fedora45-${TARGETARCH},target=/src/src-tauri/target \
    sh /with-ca.sh sh -c 'cd src-tauri && cargo build --release --locked --bin ufop-server && cp target/release/ufop-server /usr/local/bin/ufop-server'

# ── Runtime ──
FROM server-base
# Preserve the numeric ownership of files written by the Ubuntu-based image.
RUN groupadd --system --gid 997 ufop \
    && useradd --system --uid 10001 --gid ufop --home /data ufop \
    && mkdir -p /data /source && chown ufop /data
COPY --from=server /usr/local/bin/ufop-server /usr/local/bin/ufop-server
COPY --from=web /src/dist /app/web
COPY docker/entrypoint.sh /usr/local/bin/ufop-entrypoint
USER ufop
ENV UFOP_SERVER_DATADIR=/data \
    UFOP_SERVER_WEBROOT=/app/web \
    UFOP_SERVER_INTERFACE=any \
    UFOP_SERVER_PORT=8200
VOLUME ["/data"]
EXPOSE 8200
HEALTHCHECK --interval=30s --timeout=5s CMD ["/bin/sh", "-c", "exec 3<>/dev/tcp/127.0.0.1/${UFOP_SERVER_PORT}"]
ENTRYPOINT ["tini", "--", "ufop-entrypoint"]

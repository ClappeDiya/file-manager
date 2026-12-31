# syntax=docker/dockerfile:1.7
# Toolchain image for the Linux desktop installers (.AppImage, .deb, .rpm).
# Used by scripts/build-desktop-linux.sh, which copies the source in at run time;
# the image holds no source and no secrets.
#
# Ubuntu 22.04 is the oldest release that ships WebKitGTK 4.1, so binaries built
# here need no newer glibc than 2.35.
FROM ubuntu:22.04

ARG NODE_VERSION=26.15.1
ARG PNPM_VERSION=12.26.0
# Keep in step with rust-toolchain.toml.
ARG RUST_VERSION=1.100.0
ARG TARGETARCH

ENV DEBIAN_FRONTEND=noninteractive \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    APPIMAGE_EXTRACT_AND_RUN=1

# Tauri 2 Linux prerequisites, plus: dbus (keyring), rpm and squashfs-tools and
# patchelf (bundling). libssh2-1-dev is left out on
# purpose: libssh2-sys then compiles its bundled copy and the packages need no
# libssh2 at run time.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates cmake curl desktop-file-utils file git \
      libayatana-appindicator3-dev libdbus-1-dev libfuse2 libgtk-3-dev \
      librsvg2-dev libssl-dev libwebkit2gtk-4.1-dev libxdo-dev \
      patchelf perl pkg-config python3 rpm squashfs-tools wget xdg-utils xz-utils zsync \
 && rm -rf /var/lib/apt/lists/*

# Node.js, checked against the release's SHASUMS256.txt.
RUN set -eu; \
    case "$TARGETARCH" in amd64) a=x64 ;; arm64) a=arm64 ;; *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; esac; \
    f="node-v${NODE_VERSION}-linux-${a}.tar.xz"; cd /tmp; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${f}"; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" | grep " ${f}\$" | sha256sum -c -; \
    tar -xJf "$f" -C /usr/local --strip-components=1; rm "$f"; \
    npm install -g "pnpm@${PNPM_VERSION}"; \
    node --version; pnpm --version

# Rust, with rustup-init checked against its published checksum.
RUN set -eu; \
    case "$TARGETARCH" in amd64) t=x86_64-unknown-linux-gnu ;; arm64) t=aarch64-unknown-linux-gnu ;; *) exit 1 ;; esac; \
    cd /tmp; u="https://static.rust-lang.org/rustup/dist/${t}/rustup-init"; \
    curl -fsSLO "$u"; echo "$(curl -fsSL "$u.sha256" | cut -d' ' -f1)  rustup-init" | sha256sum -c -; \
    chmod +x rustup-init; \
    ./rustup-init -y --no-modify-path --profile minimal --component clippy,rustfmt \
      --default-toolchain "$RUST_VERSION" --default-host "$t"; \
    rm rustup-init; rustc -vV; cargo --version

WORKDIR /build

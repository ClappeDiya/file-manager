# syntax=docker/dockerfile:1
# Toolchain images for cross-building the Windows x86_64 desktop installers.
# Driven by scripts/build-desktop-windows.sh. Two targets:
#
#   toolchain (default, native arm64 or amd64): Rust + cargo-xwin + Node +
#             NSIS; compiles the app, builds setup.exe, signs.
#   msi       (linux/amd64, emulated on Apple Silicon): WiX 3.14 under Wine,
#             because Tauri only builds MSIs on Windows.
#
# Tools only: no source, no secrets, and no Microsoft CRT/SDK (cargo-xwin
# downloads those on the first build into a named volume).
#
#   docker build --target toolchain -t filemanager-desktop-windows - < docker/desktop-windows.Dockerfile
#   docker build --platform linux/amd64 --target msi -t filemanager-desktop-windows-msi - < docker/desktop-windows.Dockerfile

# WiX is x86; this stage is amd64 whatever the build host is.
ARG MSI_PLATFORM=linux/amd64

# ---------------------------------------------------------------------------
# msi: WiX 3.14 (the version the Tauri bundler downloads) under Wine
# ---------------------------------------------------------------------------
FROM --platform=${MSI_PLATFORM} debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS msi

ARG WIX_URL=https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip
ARG WIX_SHA256=6ac824e1642d6f7277d0ed7ea09411a508f6116ba6fae0aa5f2c7daa2ff43d31
# The Mono release matching Wine 10.0; WiX is a .NET application.
ARG WINE_MONO_VERSION=9.4.0
ARG WINE_MONO_SHA256=cf6173ae94b79e9de13d9a74cdb2560a886fc3d271f9489acb1cfdbd961cacb2

# wine32:i386 is needed for 32-bit Windows programs (NSIS installers, when the
# image is used to test-install them).
RUN dpkg --add-architecture i386 && apt-get update \
    && apt-get install -y --no-install-recommends wine wine64 wine32:i386 ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*

ENV WINEPREFIX=/opt/wine-wix \
    WINEDEBUG=-all

RUN set -eu; \
    curl -sSfL -o /tmp/wix.zip "${WIX_URL}"; \
    echo "${WIX_SHA256}  /tmp/wix.zip" | sha256sum -c -; \
    mkdir -p /opt/wix; unzip -q /tmp/wix.zip -d /opt/wix; \
    curl -sSfL -o /tmp/wine-mono.msi \
      "https://dl.winehq.org/wine/wine-mono/${WINE_MONO_VERSION}/wine-mono-${WINE_MONO_VERSION}-x86.msi"; \
    echo "${WINE_MONO_SHA256}  /tmp/wine-mono.msi" | sha256sum -c -; \
    WINEDLLOVERRIDES="mscoree=d;mshtml=d" wineboot -i; \
    wine msiexec /i /tmp/wine-mono.msi /qn; \
    wineserver -w; \
    rm /tmp/wix.zip /tmp/wine-mono.msi; \
    wine /opt/wix/candle.exe -? >/dev/null; \
    wineserver -w

# ---------------------------------------------------------------------------
# toolchain
# ---------------------------------------------------------------------------
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

FROM rust:1.100.0-slim-trixie@sha256:24516ae4487ab804e3db145c93f7240e58e225587ab9b7c62ea31a218727bf67 AS toolchain

ARG PNPM_VERSION=12.26.0
ARG CARGO_XWIN_VERSION=0.25.0
ARG CARGO_XWIN_SHA256_ARM64=879a31f9ca6b6384a2ceb5f041265487d1e26bf73beb482e9b756ff52a8fe706
ARG CARGO_XWIN_SHA256_AMD64=0f09f9df77889309550cf868f38172b3adc103f6509078c1130c145fc3016a85
ARG TARGETARCH

# clang-cl/lld-link/llvm-rc/llvm-lib: MSVC-compatible cross toolchain.
# nasm: aws-lc-sys. nsis: setup.exe. 7zip, msitools, minisign,
# python3-pefile, icoutils: artifact checks.
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git perl pkg-config file xz-utils rsync \
      clang-19 clang-tools-19 lld-19 llvm-19 cmake ninja-build nasm \
      nsis msitools 7zip minisign python3 python3-pefile icoutils \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && npm install -g "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force

RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) triple=aarch64-unknown-linux-musl; sha="${CARGO_XWIN_SHA256_ARM64}" ;; \
      amd64) triple=x86_64-unknown-linux-musl; sha="${CARGO_XWIN_SHA256_AMD64}" ;; \
      *) echo "unsupported build architecture" >&2; exit 1 ;; \
    esac; \
    curl -sSfL -o /tmp/cargo-xwin.tar.gz \
      "https://github.com/rust-cross/cargo-xwin/releases/download/v${CARGO_XWIN_VERSION}/cargo-xwin-v${CARGO_XWIN_VERSION}.${triple}.tar.gz"; \
    echo "${sha}  /tmp/cargo-xwin.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/cargo-xwin.tar.gz -C /usr/local/cargo/bin cargo-xwin; \
    rm /tmp/cargo-xwin.tar.gz

RUN rustup target add x86_64-pc-windows-msvc \
    && rustup component add clippy rustfmt llvm-tools

# Tauri CLI 2.13 on a Linux host panics ("Can't detect any appindicator
# library") for an app with a tray icon, even when the target is Windows. It
# only asks pkg-config for a directory, to fill in a .deb dependency, so a stub
# answers it without installing GTK. Nothing links against it.
RUN mkdir -p /usr/local/lib/pkgconfig \
    && printf 'Name: ayatana-appindicator3-0.1\nDescription: stub for the Tauri CLI, Windows builds only\nVersion: 0\nLibs: -L/usr/lib -layatana-appindicator3\n' \
       > /usr/local/lib/pkgconfig/ayatana-appindicator3-0.1.pc

ENV PATH="/usr/lib/llvm-19/bin:${PATH}" \
    XWIN_CACHE_DIR=/cache/xwin \
    XWIN_ARCH=x86_64 \
    CARGO_TARGET_DIR=/cache/target \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=true

RUN for t in clang-cl lld-link llvm-rc llvm-lib makensis msiinfo minisign cargo-xwin nasm node pnpm; do \
      command -v "$t" >/dev/null || { echo "missing tool: $t" >&2; exit 1; }; \
    done

WORKDIR /work

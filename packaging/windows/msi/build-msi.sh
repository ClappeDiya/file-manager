#!/usr/bin/env bash
# build-msi.sh STAGE OUT_DIR — run candle and light (WiX 3.14 under Wine) on a
# directory made by prepare.py. Runs in the "msi" image of
# docker/desktop-windows.Dockerfile.
set -euo pipefail

stage="${1:?usage: build-msi.sh STAGE OUT_DIR}"
out="${2:?usage: build-msi.sh STAGE OUT_DIR}"

cd "$stage"
name="$(cat output-name)"

# -arch, -cultures and the extensions are what `tauri build` passes on Windows.
wine /opt/wix/candle.exe -nologo -arch x64 main.wxs
# -sval: the ICE validation suite needs the real Windows Installer service.
wine /opt/wix/light.exe -nologo -sval -cultures:en-us -loc en-US.wxl \
  -ext WixUIExtension -ext WixUtilExtension -o app.msi main.wixobj

[[ -s app.msi ]] || { echo "light produced no MSI" >&2; exit 1; }
cp app.msi "$out/$name"
wineserver -w
echo "Built $name"

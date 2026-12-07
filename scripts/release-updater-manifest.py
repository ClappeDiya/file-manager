#!/usr/bin/env python3
"""Write the Tauri manifest after verifying every advertised updater asset."""

import argparse
import base64
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import quote


ARTIFACTS = {
    "universal-apple-darwin": (("darwin-aarch64", "darwin-x86_64"), ("universal.app.tar.gz",)),
    "aarch64-apple-darwin": (("darwin-aarch64",), ("mac-arm64.app.tar.gz",)),
    "x86_64-apple-darwin": (("darwin-x86_64",), ("mac-x64.app.tar.gz",)),
    "x86_64-unknown-linux-gnu": (("linux-x86_64",), ("amd64.AppImage",)),
    "aarch64-unknown-linux-gnu": (("linux-aarch64",), ("arm64.AppImage",)),
    "x86_64-pc-windows-msvc": (("windows-x86_64",), ("x64-setup.exe", "x64-setup.nsis.zip", "x64.msi")),
}
REPO = "https://github.com/ClappeDiya/file-manager"
SCRIPTS = Path(__file__).resolve().parent


def signed_asset(installer, signature, version, pubkey_file):
    verify = [
        "bash", str(SCRIPTS / "verify-release.sh"), "--signature-only", "--quiet",
        "--sums", str(installer), "--sig", str(signature),
    ]
    if pubkey_file is not None:
        verify += ["--pubkey-file", str(pubkey_file)]
    else:
        config = SCRIPTS.parent / "src-tauri" / "tauri.conf.json"
        verify += ["--pubkey", json.loads(config.read_text(encoding="utf-8"))["plugins"]["updater"]["pubkey"]]
    subprocess.run(verify, check=True)
    encoded = signature.read_text(encoding="utf-8").strip()
    comment = base64.b64decode(encoded, validate=True).decode("utf-8").splitlines()[2]
    fields = comment.partition("trusted comment: ")[2].split("\t")
    version_field = next((field for field in fields if field.startswith("version:")), None)
    if version_field != f"version:{version}":
        raise ValueError(f"{signature.name} does not bind the release version {version}")
    tag = quote(f"v{version}", safe="")
    url = f"{REPO}/releases/download/{tag}/{quote(installer.name, safe='')}"
    return {"signature": encoded, "url": url}

def signed_assets(stage, version, target, required, pubkey_file):
    _, suffixes = ARTIFACTS[target]
    assets = {}
    for suffix in suffixes:
        installer = stage / f"FileManager-{version}-{suffix}"
        signature = installer.with_name(installer.name + ".sig")
        if not installer.exists() and not signature.exists():
            continue
        if not installer.is_file() or not signature.is_file():
            raise ValueError(f"Missing artifact or signature for {installer.name}")
        assets[suffix] = signed_asset(installer, signature, version, pubkey_file)
    if required and not assets:
        raise ValueError(f"No complete signed updater asset for {target}")
    return assets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--target", action="append", choices=ARTIFACTS)
    parser.add_argument("--pubkey-file", type=Path)
    args = parser.parse_args()
    stage = args.dir.resolve()
    if not stage.is_dir():
        parser.error("--dir must be an existing staging directory")
    version = args.version
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?", version):
        parser.error("--version must be a release version such as 1.2.3")

    platforms = {}
    try:
        for target in args.target or ARTIFACTS:
            assets = signed_assets(stage, version, target, args.target is not None, args.pubkey_file)
            if not assets:
                continue
            asset = next(iter(assets.values()))
            for platform in ARTIFACTS[target][0]:
                platforms[platform] = asset
            if target == "x86_64-pc-windows-msvc":
                nsis = assets.get("x64-setup.exe") or assets.get("x64-setup.nsis.zip")
                if nsis is not None:
                    platforms["windows-x86_64-nsis"] = nsis
                if "x64.msi" in assets:
                    platforms["windows-x86_64-msi"] = assets["x64.msi"]
        if not platforms:
            raise ValueError("No signed desktop updater platforms in the staging directory")
    except (ValueError, IndexError, OSError, subprocess.CalledProcessError) as error:
        parser.error(str(error))

    manifest = {
        "version": version,
        "notes": f"See {REPO}/releases/tag/{quote(f'v{version}', safe='')}",
        "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms,
    }
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=stage, delete=False) as output:
        temporary = Path(output.name)
        try:
            json.dump(manifest, output, indent=2)
            output.write("\n")
            output.close()
            temporary.replace(stage / "latest.json")
        finally:
            temporary.unlink(missing_ok=True)
    print(f"  + latest.json ({', '.join(sorted(platforms))})")


if __name__ == "__main__":
    main()

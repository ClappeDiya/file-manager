#!/usr/bin/env python3
"""Stage everything WiX needs for the MSI of an already compiled application.

Writes main.wxs, en-US.wxl, LICENSE.rtf, icon.ico, the executables and
output-name into --stage. build-msi.sh then runs candle and light there.

Names, IDs and GUIDs are derived exactly as tauri-bundler 2.11.0 derives them,
so that Windows treats a later Tauri-built MSI as an upgrade of this one.
"""

import argparse
import json
import re
import shutil
import sys
import tomllib
import uuid
from pathlib import Path
from xml.sax.saxutils import escape

# tauri-bundler's namespace for the main executable's component GUID.
TAURI_GUID_NAMESPACE = uuid.UUID("fd8595a8-17a3-474e-a616-76148dfa0c7b")
BUNDLE_TYPE_UNKNOWN = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
# Tells the updater plugin in the installed app to fetch MSI updates.
BUNDLE_TYPE_MSI = b"__TAURI_BUNDLE_TYPE_VAR_MSI"


def fail(message):
    sys.exit(f"prepare.py: {message}")


def check_supported(config):
    """main.wxs only covers what this application configures."""
    bundle = config.get("bundle", {})
    windows = bundle.get("windows", {})
    unsupported = [
        key
        for key in ("fileAssociations", "resources", "externalBin", "homepage")
        if bundle.get(key)
    ]
    if config.get("plugins", {}).get("deep-link"):
        unsupported.append("plugins.deep-link")
    if config.get("mainBinaryName"):
        unsupported.append("mainBinaryName")
    if windows.get("allowDowngrades", True):
        unsupported.append("bundle.windows.allowDowngrades = true")
    if windows.get("webviewInstallMode", {}).get("type", "downloadBootstrapper") != "downloadBootstrapper":
        unsupported.append("bundle.windows.webviewInstallMode")
    for key in ("template", "fragmentPaths", "bannerPath", "dialogImagePath", "enableElevatedUpdateTask"):
        if windows.get("wix", {}).get(key):
            unsupported.append(f"bundle.windows.wix.{key}")
    if unsupported:
        fail("main.wxs does not handle: " + ", ".join(unsupported) + " (extend it first)")


def binary_names(tauri_dir):
    """The main executable and the other bins Tauri would install."""
    cargo = tomllib.loads((tauri_dir / "Cargo.toml").read_text())
    package = cargo["package"]
    main = package.get("default-run", package["name"])
    names = {entry["name"] for entry in cargo.get("bin", [])}
    names.update(path.stem for path in (tauri_dir / "src" / "bin").glob("*.rs"))
    names.discard(main)
    names.discard(package["name"])
    return main, sorted(names)


def license_rtf(text):
    out = []
    for char in text:
        if char in "\\{}":
            out.append("\\" + char)
        elif char == "\n":
            out.append("\\par ")
        elif ord(char) > 127:
            out.extend(f"\\u{unit if unit < 32768 else unit - 65536}?" for unit in utf16_units(char))
        else:
            out.append(char)
    return (
        "{\\rtf1\\ansi\\ansicpg1252\\deff0\\nouicompat\\deflang1033{\\fonttbl{\\f0\\fnil\\fcharset0 Calibri;}}\n"
        "{\\*\\generator Riched20 10.0.18362}\\viewkind4\\uc1\n"
        "\\pard\\sa200\\sl276\\slmult1\\f0\\fs22\\lang9 " + "".join(out) + "\\par\n}\n"
    )


def utf16_units(char):
    data = char.encode("utf-16-le")
    return [int.from_bytes(data[i : i + 2], "little") for i in range(0, len(data), 2)]


def render(template, values):
    def value(match):
        key = match.group(1)
        if key not in values:
            fail(f"no value for @{key}@")
        return values[key]

    return re.sub(r"@([A-Z0-9_]+)@", value, template)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, required=True, help="application source root")
    parser.add_argument("--release-dir", type=Path, required=True, help="cargo release directory with the .exe files")
    parser.add_argument("--stage", type=Path, required=True, help="directory to (re)create")
    args = parser.parse_args()

    here = Path(__file__).resolve().parent
    tauri_dir = args.project / "src-tauri"
    config = json.loads((tauri_dir / "tauri.conf.json").read_text())
    check_supported(config)
    bundle = config["bundle"]

    product = config["productName"]
    version = config["version"]
    identifier = config["identifier"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        fail(f"MSI needs a plain x.y.z version, got {version!r}")
    parts = identifier.split(".")
    manufacturer = bundle.get("publisher") or (parts[1] if len(parts) > 1 else identifier)
    upgrade_code = bundle.get("windows", {}).get("wix", {}).get("upgradeCode") or str(
        uuid.uuid5(uuid.NAMESPACE_DNS, f"{product}.exe.app.x64")
    )
    main_name, other_names = binary_names(tauri_dir)

    shutil.rmtree(args.stage, ignore_errors=True)
    args.stage.mkdir(parents=True)

    data = (args.release_dir / f"{main_name}.exe").read_bytes()
    if BUNDLE_TYPE_UNKNOWN not in data:
        fail(f"{main_name}.exe has no unpatched bundle type marker")
    (args.stage / f"{main_name}.exe").write_bytes(data.replace(BUNDLE_TYPE_UNKNOWN, BUNDLE_TYPE_MSI, 1))

    components, references = [], []
    for name in other_names:
        shutil.copyfile(args.release_dir / f"{name}.exe", args.stage / f"{name}.exe")
        ident = re.sub(r"[^A-Za-z0-9_.]", "", name.replace("-", "_"))
        components.append(
            f'<Component Id="{ident}" Guid="*" Win64="$(var.Win64)">'
            f'<File Id="Bin_{ident}" Source="{escape(name)}.exe" KeyPath="yes"/></Component>'
        )
        references.append(f'<ComponentRef Id="{ident}"/>')

    icon = next((i for i in bundle["icon"] if i.endswith(".ico")), None)
    if icon is None:
        fail("bundle.icon has no .ico")
    shutil.copyfile(tauri_dir / icon, args.stage / "icon.ico")

    license_file = tauri_dir / bundle["licenseFile"]
    if license_file.suffix == ".rtf":
        shutil.copyfile(license_file, args.stage / "LICENSE.rtf")
    else:
        (args.stage / "LICENSE.rtf").write_text(license_rtf(license_file.read_text()), encoding="ascii")

    attr = lambda text: escape(text, {'"': "&quot;", "'": "&apos;"})
    values = {
        "PRODUCT_NAME": attr(product),
        "MANUFACTURER": attr(manufacturer),
        "UPGRADE_CODE": upgrade_code,
        "VERSION": version,
        "BUNDLE_ID": attr(identifier),
        "PATH_COMPONENT_GUID": str(uuid.uuid5(TAURI_GUID_NAMESPACE, identifier)),
        "MAIN_BINARY": attr(f"{main_name}.exe"),
        "BINARY_COMPONENTS": "\n            ".join(components),
        "BINARY_COMPONENT_REFS": "\n            ".join(references),
    }
    source = (here / "main.wxs").read_text()
    # The header comment mentions the placeholders; substitute below it.
    head, separator, body = source.partition("-->\n")
    (args.stage / "main.wxs").write_text(head + separator + render(body, values), encoding="utf-8")
    (args.stage / "en-US.wxl").write_text(render((here / "en-US.wxl").read_text(), values), encoding="utf-8")
    (args.stage / "output-name").write_text(f"FileManager-{version}-x64.msi\n")

    print(f"MSI stage: {product} {version}, manufacturer {manufacturer}, UpgradeCode {upgrade_code}")
    print(f"MSI files: {', '.join(f'{n}.exe' for n in [main_name, *other_names])}")


if __name__ == "__main__":
    main()

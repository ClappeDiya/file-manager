#!/usr/bin/env bash
# Build the upstream security release with Fedora's library ABI and crypto policy.
set -euo pipefail

rpm_source=openssl-4.0.3-1.fc45.src.rpm
upstream=openssl-4.0.4.tar.gz
curl --fail --location --silent --show-error --retry 3 \
    --output "$rpm_source" \
    "https://download.fedoraproject.org/pub/fedora/linux/releases/45/Everything/source/tree/Packages/o/$rpm_source"
curl --fail --location --silent --show-error --retry 3 \
    --output "$upstream" \
    "https://github.com/openssl/openssl/releases/download/openssl-4.0.4/$upstream"

sha256sum --check --strict <<SUMS
c302f1b70dc9e991af3d25e932f693935125ccf5551f71e1f8adc0b68ee856bb  $rpm_source
88224ea8adb1e1802465e2c9095decc7ab8b44b55b9bcf734745bfc2acfa4cd2  $upstream
SUMS
rpmkeys --checksig "$rpm_source"

topdir="$PWD/rpm"
mkdir -p "$topdir/SOURCES"
cp "$upstream" "$topdir/SOURCES/"
rpm2cpio "$rpm_source" | (cd "$topdir/SOURCES" && cpio -idm --quiet)
spec="$topdir/SOURCES/openssl.spec"
sed -i 's/^Version: 4\.0\.3$/Version: 4.0.4/;s/^Release: 1%/Release: 1.ufop%/' "$spec"
grep -qx 'Version: 4.0.4' "$spec"
dnf -y ${SSL_CERT_FILE:+--setopt=sslcacert="$SSL_CERT_FILE"} --setopt=install_weak_deps=False builddep "$spec"
rpmbuild -bb --define "_topdir $topdir" "$spec"

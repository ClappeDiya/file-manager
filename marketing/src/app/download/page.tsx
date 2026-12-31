import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { Apple, Monitor, Server, ShieldCheck, ShieldAlert, AlertCircle } from 'lucide-react';
import { CopyChecksum, DownloadLink } from '@/components/download-link';
import { fetchLatestRelease, FILEMANAGER_REPO, type ReleaseAsset } from '@/lib/github-releases';
import { formatSize, readDownloadManifest, slowLinkTime, SLOW_LINK_MBIT } from '@/lib/downloads-manifest';

export const metadata: Metadata = {
  title: 'Download',
  description: 'Check installer availability and platform requirements for FileManager on macOS, Windows, and Linux.',
};

type Download = {
  label: string;
  // What follows `FileManager-<version>-` in the name of a file hosted here.
  hosted?: string;
  // Literal filename produced by scripts/release-local.sh. We try this first,
  // then fall back to the first asset whose name matches `pattern`.
  literal: string;
  pattern: RegExp;
  hideWhenUnavailable?: boolean;
};

type Platform = {
  id: 'macos' | 'windows' | 'linux';
  title: string;
  icon: typeof Apple;
  requirement: string;
  downloads: Download[];
};

const platforms: Platform[] = [
  {
    id: 'macos',
    title: 'macOS',
    icon: Apple,
    requirement: 'macOS 10.15 Catalina or newer · Apple Silicon + Intel',
    downloads: [
      { label: 'Universal .dmg', hosted: 'universal.dmg', literal: 'FileManager-latest-universal.dmg', pattern: /universal\.dmg$/i },
      { label: 'Apple Silicon .dmg', literal: 'FileManager-latest-mac-arm64.dmg', pattern: /(?:mac-arm64|aarch64)\.dmg$/i, hideWhenUnavailable: true },
      { label: 'Intel .dmg', literal: 'FileManager-latest-mac-x64.dmg', pattern: /(?:mac-x64|x64)\.dmg$/i, hideWhenUnavailable: true },
    ],
  },
  {
    id: 'windows',
    title: 'Windows',
    icon: Monitor,
    requirement: 'Windows 10 build 1809+ or Windows 11 · x86_64',
    downloads: [
      { label: '.exe installer (NSIS)', hosted: 'x64-setup.exe', literal: 'FileManager-latest-x64-setup.exe', pattern: /x64-setup\.exe$/i },
      { label: '.msi (WiX)', hosted: 'x64.msi', literal: 'FileManager-latest-x64.msi', pattern: /x64.*\.msi$/i },
    ],
  },
  {
    id: 'linux',
    title: 'Linux',
    icon: Server,
    requirement: 'glibc 2.35+ (Ubuntu 22.04, Debian 12, Fedora 36 or newer) · GTK 3 + WebKit2GTK 4.1',
    downloads: [
      { label: '.AppImage (x86_64)', hosted: 'amd64.AppImage', literal: 'FileManager-latest-amd64.AppImage', pattern: /(?:amd64|x86_64)\.AppImage$/i },
      { label: '.deb (x86_64)', hosted: 'amd64.deb', literal: 'FileManager-latest-amd64.deb', pattern: /(?:amd64|x86_64)\.deb$/i },
      { label: '.rpm (x86_64)', hosted: 'amd64.rpm', literal: 'FileManager-latest-amd64.rpm', pattern: /(?:amd64|x86_64)\.rpm$/i },
      { label: '.AppImage (ARM64)', hosted: 'arm64.AppImage', literal: 'FileManager-latest-arm64.AppImage', pattern: /(?:arm64|aarch64)\.AppImage$/i },
      { label: '.deb (ARM64)', hosted: 'arm64.deb', literal: 'FileManager-latest-arm64.deb', pattern: /(?:arm64|aarch64)\.deb$/i },
      { label: '.rpm (ARM64)', hosted: 'arm64.rpm', literal: 'FileManager-latest-arm64.rpm', pattern: /(?:arm64|aarch64)\.rpm$/i },
    ],
  },
];

function resolveAsset(d: Download, assets: ReleaseAsset[]): ReleaseAsset | undefined {
  return assets.find((a) => a.name === d.literal) ?? assets.find((a) => d.pattern.test(a.name));
}

// Only used to list the visitor's platform first; every platform stays listed.
function detectPlatform(userAgent: string): Platform['id'] | null {
  if (/android|iphone|ipad|ipod|cros/i.test(userAgent)) return null;
  if (/windows/i.test(userAgent)) return 'windows';
  if (/macintosh|mac os x/i.test(userAgent)) return 'macos';
  if (/linux|x11/i.test(userAgent)) return 'linux';
  return null;
}

const buttonClass =
  'block w-full text-center px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary-hover hover:text-primary-foreground no-underline transition-colors';

export default async function DownloadPage() {
  // Reading a request header also renders the page per request, so a newly
  // published downloads.json shows without rebuilding the image.
  const detected = detectPlatform((await headers()).get('user-agent') ?? '');
  const manifest = await readDownloadManifest();
  const hostedFile = (d: Download) =>
    manifest && d.hosted
      ? manifest.files.find((file) => file.name === `FileManager-${manifest.version}-${d.hosted}`)
      : undefined;

  // GitHub is only asked for what this server does not host.
  const complete = platforms.every((p) => p.downloads.every((d) => d.hideWhenUnavailable || hostedFile(d)));
  const release = complete ? null : await fetchLatestRelease();
  const assets = release?.status === 'published' ? release.assets : [];
  const hasInstaller = platforms.some((p) => p.downloads.some((d) => hostedFile(d) || resolveAsset(d, assets)));
  const hasHosted = platforms.some((p) => p.downloads.some(hostedFile));
  const ordered = [...platforms].sort((a, b) => Number(b.id === detected) - Number(a.id === detected));

  return (
    <div className="container-wide py-16">
      <header className="max-w-3xl mb-12">
        <h1 className="marketing-heading">Download FileManager</h1>
        <p className="marketing-subheading mt-4">
          Choose your desktop platform below. Every installer we have published is listed.
        </p>
        {manifest && hasHosted && (
          <p className="mt-4 text-sm text-foreground-secondary">
            Version {manifest.version}, published{' '}
            <time dateTime={manifest.publishedAt}>{manifest.publishedAt.slice(0, 10)}</time>. Downloads can be paused
            and resumed. Times are estimates for a slow {SLOW_LINK_MBIT} Mbit/s connection.
          </p>
        )}
        {!hasInstaller && (
          <div className="mt-6 flex items-start gap-3 rounded-md border border-warning bg-warning-bg p-4">
            <AlertCircle size={18} className="mt-0.5 shrink-0 text-warning" />
            <div className="text-sm">
              <p className="font-medium text-warning-foreground">Installers currently unavailable.</p>
              <p className="mt-1 text-warning-foreground">
                No public release could be loaded. Check availability on{' '}
                <a href={`https://github.com/${FILEMANAGER_REPO}/releases`} className="underline" rel="noopener">
                  GitHub Releases
                </a>{' '}
                or try again later.
              </p>
            </div>
          </div>
        )}
      </header>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-12 items-start">
        {ordered.map((platform) => (
          <section key={platform.id} className="marketing-card min-w-0">
            <div className="flex items-center gap-3 mb-3">
              <platform.icon size={28} className="text-primary" />
              <h2 className="text-xl font-bold text-foreground">{platform.title}</h2>
              {platform.id === detected && <span className="pill">Your platform</span>}
            </div>
            <p className="text-xs text-foreground-tertiary mb-5">{platform.requirement}</p>

            <ul className="space-y-4 mb-5">
              {platform.downloads.map((dl) => {
                const file = hostedFile(dl);
                if (file) {
                  const size = formatSize(file.size);
                  return (
                    <li key={dl.label}>
                      <DownloadLink href={`/downloads/${file.path}`} name={file.name} size={size} className={buttonClass}>
                        {dl.label} · {size}
                      </DownloadLink>
                      <p className="mt-1 text-xs text-foreground-tertiary">
                        Version {manifest?.version} · {slowLinkTime(file.size)} at {SLOW_LINK_MBIT} Mbit/s
                      </p>
                      <p className="mt-1 text-xs text-foreground-tertiary">
                        SHA-256 <code className="font-mono break-all select-all">{file.sha256}</code>{' '}
                        <CopyChecksum value={file.sha256} name={file.name} />
                      </p>
                    </li>
                  );
                }
                const asset = resolveAsset(dl, assets);
                if (asset) {
                  return (
                    <li key={dl.label}>
                      <a href={asset.browser_download_url} className={buttonClass} rel="noopener">
                        {dl.label}
                        {asset.size ? ` · ${formatSize(asset.size)}` : null}
                      </a>
                      <p className="mt-1 text-xs text-foreground-tertiary">
                        From GitHub Releases
                        {asset.size ? ` · ${slowLinkTime(asset.size)} at ${SLOW_LINK_MBIT} Mbit/s` : null}
                      </p>
                    </li>
                  );
                }
                if (dl.hideWhenUnavailable) return null;
                return (
                  <li key={dl.label}>
                    <span
                      className="block w-full text-center px-4 py-2 rounded-md bg-background-secondary border border-border text-foreground-tertiary text-sm font-medium cursor-not-allowed"
                      aria-disabled="true"
                      title="Not yet published"
                    >
                      {dl.label} <span className="opacity-60">— coming soon</span>
                    </span>
                  </li>
                );
              })}
            </ul>

          </section>
        ))}
      </div>

      <section className="marketing-card max-w-3xl mb-6">
        <div className="flex items-center gap-3 mb-3">
          <ShieldAlert className="text-warning" size={20} />
          <h2 className="font-semibold text-foreground">Windows will warn you</h2>
        </div>
        <p className="text-sm text-foreground-secondary mb-3">
          The Windows build is not yet code-signed with a certificate recognised by Microsoft, so your computer cannot
          confirm who made it. Check the SHA-256 first, and only continue if it matches.
        </p>
        <ul className="list-disc pl-5 space-y-1 text-sm text-foreground-secondary">
          <li>
            <strong>Windows:</strong> when SmartScreen appears, choose <em>More info</em>, then <em>Run anyway</em>.
          </li>
          <li>
            <strong>macOS:</strong> the app is signed with an Apple Developer ID and checked by Apple. The first time,
            macOS asks whether to open an app downloaded from the internet; choose <em>Open</em>.
          </li>
        </ul>
      </section>

      <section className="marketing-card max-w-3xl">
        <div className="flex items-center gap-3 mb-3">
          <ShieldCheck className="text-success" size={20} />
          <h2 className="font-semibold text-foreground">Verify your download</h2>
        </div>
        <p className="text-sm text-foreground-secondary mb-3">
          Before opening a file, work out its SHA-256 and compare it with the value published for it.
        </p>
        <ul className="space-y-1 mb-3 text-sm text-foreground-secondary">
          <li>
            Windows (PowerShell): <code className="font-mono break-all">Get-FileHash .\FILE -Algorithm SHA256</code>
          </li>
          <li>
            macOS: <code className="font-mono break-all">shasum -a 256 FILE</code>
          </li>
          <li>
            Linux: <code className="font-mono break-all">sha256sum FILE</code>
          </li>
        </ul>
        {manifest?.signedChecksums && hasHosted && (
          <p className="text-sm text-foreground-secondary mb-3">
            The checksums are also in{' '}
            <a href={`/downloads/v${manifest.version}/SHA256SUMS`} download>
              SHA256SUMS
            </a>
            , signed with our updater key (
            <a href={`/downloads/v${manifest.version}/SHA256SUMS.minisig`} download>
              SHA256SUMS.minisig
            </a>
            ).
          </p>
        )}
        <p className="text-sm text-foreground-secondary mb-3">
          The desktop app&apos;s auto-updater checks an update&apos;s signature before installing it.
        </p>
        <a
          href={`https://github.com/${FILEMANAGER_REPO}/releases`}
          className="text-sm font-medium"
          rel="noopener"
        >
          View releases on GitHub →
        </a>
      </section>
    </div>
  );
}

import type { Metadata } from 'next';
import { Apple, Monitor, Server, ShieldCheck, AlertCircle } from 'lucide-react';
import { fetchLatestRelease, FILEMANAGER_REPO, type ReleaseAsset } from '@/lib/github-releases';

export const metadata: Metadata = {
  title: 'Download',
  description: 'Check installer availability and platform requirements for FileManager on macOS, Windows, and Linux.',
};

export const revalidate = 300;

type Download = {
  label: string;
  // Literal filename produced by scripts/release-local.sh. We try this first,
  // then fall back to the first asset whose name matches `pattern`.
  literal: string;
  pattern: RegExp;
  hideWhenUnavailable?: boolean;
};

type Platform = {
  id: string;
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
      { label: 'Universal .dmg', literal: 'FileManager-latest-universal.dmg', pattern: /universal\.dmg$/i },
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
      { label: '.exe installer (NSIS)', literal: 'FileManager-latest-x64-setup.exe', pattern: /x64-setup\.exe$/i },
      { label: '.msi (WiX)', literal: 'FileManager-latest-x64.msi', pattern: /x64.*\.msi$/i },
    ],
  },
  {
    id: 'linux',
    title: 'Linux',
    icon: Server,
    requirement: 'glibc 2.31+ · GTK 3 + WebKit2GTK 4.1',
    downloads: [
      { label: '.AppImage (x86_64)', literal: 'FileManager-latest-amd64.AppImage', pattern: /(?:amd64|x86_64)\.AppImage$/i },
      { label: '.deb (x86_64)', literal: 'FileManager-latest-amd64.deb', pattern: /(?:amd64|x86_64)\.deb$/i },
      { label: '.rpm (x86_64)', literal: 'FileManager-latest-amd64.rpm', pattern: /(?:amd64|x86_64)\.rpm$/i },
      { label: '.AppImage (ARM64)', literal: 'FileManager-latest-arm64.AppImage', pattern: /(?:arm64|aarch64)\.AppImage$/i },
      { label: '.deb (ARM64)', literal: 'FileManager-latest-arm64.deb', pattern: /(?:arm64|aarch64)\.deb$/i },
      { label: '.rpm (ARM64)', literal: 'FileManager-latest-arm64.rpm', pattern: /(?:arm64|aarch64)\.rpm$/i },
    ],
  },
];

function resolveHref(d: Download, assets: ReleaseAsset[]): string | null {
  const asset = assets.find((a) => a.name === d.literal) ?? assets.find((a) => d.pattern.test(a.name));
  return asset?.browser_download_url ?? null;
}

export default async function DownloadPage() {
  const release = await fetchLatestRelease();
  const assets = release.status === 'published' ? release.assets : [];
  const hasInstaller = platforms.some(({ downloads }) => downloads.some((download) => resolveHref(download, assets)));

  return (
    <div className="container-wide py-16">
      <header className="max-w-3xl mb-12">
        <h1 className="marketing-heading">Download FileManager</h1>
        <p className="marketing-subheading mt-4">
          Choose your desktop platform below. Available installers link to the published release.
        </p>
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

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-12">
        {platforms.map((platform) => (
          <section key={platform.id} className="marketing-card">
            <div className="flex items-center gap-3 mb-3">
              <platform.icon size={28} className="text-primary" />
              <h2 className="text-xl font-bold text-foreground">{platform.title}</h2>
            </div>
            <p className="text-xs text-foreground-tertiary mb-5">{platform.requirement}</p>

            <ul className="space-y-2 mb-5">
              {platform.downloads.map((dl) => {
                const href = resolveHref(dl, assets);
                if (href) {
                  return (
                    <li key={dl.label}>
                      <a
                        href={href}
                        className="block w-full text-center px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary-hover transition-colors"
                        rel="noopener"
                      >
                        {dl.label}
                      </a>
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

      <section className="marketing-card max-w-3xl">
        <div className="flex items-center gap-3 mb-3">
          <ShieldCheck className="text-success" size={20} />
          <h2 className="font-semibold text-foreground">Verify your download</h2>
        </div>
        <p className="text-sm text-foreground-secondary mb-3">
          Every release is signed with our Tauri updater key. Auto-updates verify the signature before installing.
          For manual verification, the SHA-256 checksums and signature files are attached to every GitHub release.
        </p>
        <a
          href={`https://github.com/${FILEMANAGER_REPO}/releases`}
          className="text-sm font-medium"
          rel="noopener"
        >
          View all releases on GitHub →
        </a>
      </section>
    </div>
  );
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DownloadPage from '@/app/download/page';

const request = vi.hoisted(() => ({ userAgent: '' }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': request.userAgent }) }));

let folder: string;

beforeEach(() => {
  request.userAgent = '';
  folder = mkdtempSync(join(tmpdir(), 'downloads-'));
  vi.stubEnv('DOWNLOADS_MANIFEST_PATH', join(folder, 'downloads.json'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const SHA = 'ab'.repeat(32);

function publish(version: string, suffixes: string[], size = 90_000_000) {
  const files = suffixes.map((suffix) => {
    const name = `FileManager-${version}-${suffix}`;
    return { name, size, sha256: SHA, path: `v${version}/${name}` };
  });
  writeFileSync(join(folder, 'downloads.json'), JSON.stringify({ version, published_at: '2026-12-30T10:00:00Z', files }));
}

const render = async () => renderToStaticMarkup(await DownloadPage());

const ALL = ['universal.dmg', 'x64-setup.exe', 'x64.msi', ...['amd64', 'arm64'].flatMap((arch) =>
  ['AppImage', 'deb', 'rpm'].map((format) => `${arch}.${format}`))];

function asset(name: string) {
  return {
    name,
    browser_download_url: `https://github.com/ClappeDiya/file-manager/releases/download/v0.1.0/${name}`,
  };
}

it('offers ARM64 Linux downloads without linking them from the x86_64 choices', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ assets: [
    asset('FileManager-latest-arm64.AppImage'),
    asset('FileManager_0.1.0_aarch64.rpm'),
    asset('FileManager_0.1.0_arm64.deb'),
  ] })));
  const html = renderToStaticMarkup(await DownloadPage());
  expect(html).toMatch(/arm64\.AppImage[^>]*>[^<]*ARM64/);
  expect(html).toMatch(/aarch64\.rpm[^>]*>[^<]*ARM64/);
  expect(html).toMatch(/arm64\.deb[^>]*>[^<]*ARM64/);
  expect(html).toContain('x86_64');
  expect(html).not.toMatch(/arm64\.AppImage[^>]*>[^<]*x86_64/);
});

it('renders the unavailable state when release data is incomplete', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ tag_name: 'v0.1.0' })));
  expect(renderToStaticMarkup(await DownloadPage())).toContain('Installers currently unavailable');
});

it('links a published Windows installer without advertising an unpublished winget package', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ assets: [asset('FileManager-latest-x64-setup.exe')] })));
  const html = renderToStaticMarkup(await DownloadPage());
  expect(html).toContain('releases/download/v0.1.0/FileManager-latest-x64-setup.exe');
  expect(html).not.toContain('winget install UFOP.UnifiedFileOps');
});

it('serves hosted installers with size, time, checksum and version, without asking GitHub', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  publish('0.1.0', ALL);
  const html = await render();
  for (const suffix of ALL) {
    expect(html).toContain(`href="/downloads/v0.1.0/FileManager-0.1.0-${suffix}" download="FileManager-0.1.0-${suffix}"`);
  }
  expect(html).toContain('90 MB');
  expect(html).toContain('about 6 min at 2 Mbit/s');
  expect(html).toContain(SHA);
  expect(html).toContain('Version 0.1.0');
  expect(html).not.toContain('coming soon');
  expect(html).not.toContain('SHA256SUMS');
  expect(fetch).not.toHaveBeenCalled();
});

it('shows a newly published manifest on the next request', async () => {
  vi.stubGlobal('fetch', vi.fn());
  publish('0.1.0', ALL);
  expect(await render()).toContain('/downloads/v0.1.0/');
  publish('0.2.0', ALL);
  const html = await render();
  expect(html).toContain('/downloads/v0.2.0/FileManager-0.2.0-x64-setup.exe');
  expect(html).not.toContain('/downloads/v0.1.0/');
});

it('links the signed checksum files only when both are published', async () => {
  vi.stubGlobal('fetch', vi.fn());
  publish('0.1.0', ALL);
  mkdirSync(join(folder, 'v0.1.0'));
  writeFileSync(join(folder, 'v0.1.0', 'SHA256SUMS'), 'x');
  expect(await render()).not.toContain('SHA256SUMS');
  writeFileSync(join(folder, 'v0.1.0', 'SHA256SUMS.minisig'), 'x');
  expect(await render()).toContain('href="/downloads/v0.1.0/SHA256SUMS.minisig"');
});

it('falls back to GitHub for files this server does not host', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ assets: [
    asset('FileManager-latest-x64-setup.exe'),
    asset('FileManager-latest-x64.msi'),
  ] })));
  publish('0.1.0', ['x64-setup.exe']);
  const html = await render();
  expect(html).toContain('href="/downloads/v0.1.0/FileManager-0.1.0-x64-setup.exe"');
  expect(html).not.toContain('releases/download/v0.1.0/FileManager-latest-x64-setup.exe');
  expect(html).toContain('releases/download/v0.1.0/FileManager-latest-x64.msi');
  expect(html).toContain('coming soon');
});

it('ignores a malformed manifest', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
  writeFileSync(join(folder, 'downloads.json'), '{"version":"0.1.0","files":[{"path":"../../etc/passwd"}]}');
  const html = await render();
  expect(html).toContain('Installers currently unavailable');
  expect(html).not.toContain('passwd');
});

it.each([
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Windows'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'macOS'],
  ['Mozilla/5.0 (X11; Linux x86_64)', 'Linux'],
])('lists the visitor platform first and keeps the others: %s', async (userAgent, first) => {
  vi.stubGlobal('fetch', vi.fn());
  publish('0.1.0', ALL);
  request.userAgent = userAgent;
  const titles = [...(await render()).matchAll(/<h2 class="text-xl[^"]*">([^<]+)<\/h2>/g)].map((match) => match[1]);
  expect(titles[0]).toBe(first);
  expect([...titles].sort()).toEqual(['Linux', 'Windows', 'macOS']);
});

it('says only the Windows build is unsigned and names the Linux baseline', async () => {
  vi.stubGlobal('fetch', vi.fn());
  publish('0.1.0', ALL);
  const html = await render();
  expect(html).toContain('not yet code-signed');
  expect(html).toContain('Run anyway');
  expect(html).toContain('The Windows build is not yet code-signed');
  expect(html).toContain('signed with an Apple Developer ID and checked by Apple');
  expect(html).not.toContain('Open Anyway');
  expect(html).toContain('glibc 2.35+');
  expect(html).not.toContain('Every release is signed');
});

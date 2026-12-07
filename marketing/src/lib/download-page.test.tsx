import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import DownloadPage from '@/app/download/page';

afterEach(() => vi.unstubAllGlobals());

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

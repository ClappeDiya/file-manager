import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/updates/latest/route';

afterEach(() => vi.unstubAllGlobals());

it('returns the Tauri no-update status when GitHub has no public release', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
  const response = await GET();
  expect(response.status).toBe(204);
  expect(await response.text()).toBe('');
});

it('redirects to the update manifest on the discovered release tag', async () => {
  const url = 'https://github.com/ClappeDiya/file-manager/releases/download/v0.1.0/latest.json';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    assets: [{ name: 'latest.json', browser_download_url: url }],
  })));
  const response = await GET();
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(url);
});

it('reports an upstream failure separately from a missing release', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 429 })));
  expect((await GET()).status).toBe(503);
});

it('reports a published release without its GitHub-hosted manifest as unavailable', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ assets: [
    { name: 'latest.json', browser_download_url: 'https://example.com/latest.json' },
  ] })));
  expect((await GET()).status).toBe(503);
});

import { fetchLatestRelease } from '@/lib/github-releases';

export const revalidate = 300;

export async function GET() {
  const release = await fetchLatestRelease();
  if (release.status === 'unpublished') return new Response(null, { status: 204 });
  if (release.status === 'published') {
    const manifest = release.assets.find((asset) => asset.name === 'latest.json');
    if (manifest) return Response.redirect(manifest.browser_download_url, 302);
  }
  return Response.json({ error: 'Desktop update manifest unavailable' }, { status: 503 });
}

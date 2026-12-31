export const FILEMANAGER_REPO = 'ClappeDiya/file-manager';

export type ReleaseAsset = { name: string; browser_download_url: string; size?: number };

type LatestRelease =
  | { status: 'published'; assets: ReleaseAsset[] }
  | { status: 'unpublished' | 'unavailable' };

export async function fetchLatestRelease(): Promise<LatestRelease> {
  try {
    const response = await fetch(`https://api.github.com/repos/${FILEMANAGER_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'filemanager.clappe.com' },
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) return { status: 'unpublished' };
    if (!response.ok) return { status: 'unavailable' };
    const release: { assets?: unknown } | null = await response.json();
    if (!Array.isArray(release?.assets)) return { status: 'unavailable' };
    const assets = release.assets.filter((asset): asset is ReleaseAsset =>
      typeof asset?.name === 'string' && typeof asset.browser_download_url === 'string' &&
      asset.browser_download_url.startsWith(`https://github.com/${FILEMANAGER_REPO}/releases/download/`),
    ).map((asset) => ({ ...asset, size: typeof asset.size === 'number' && asset.size > 0 ? asset.size : undefined }));
    return { status: 'published', assets };
  } catch {
    return { status: 'unavailable' };
  }
}

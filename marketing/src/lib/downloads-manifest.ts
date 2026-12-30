// The installers this server hosts, described by the downloads.json that
// scripts/publish-downloads.sh swaps into place. Server only.
import { access, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const DEFAULT_MANIFEST_PATH = '/srv/downloads/downloads.json';

export type HostedFile = { name: string; size: number; sha256: string; path: string };

export type DownloadManifest = { version: string; publishedAt: string; files: HostedFile[] };

export type HostedDownloads = DownloadManifest & {
  // SHA256SUMS and its signature are published beside the installers.
  signedChecksums: boolean;
};

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
// No separators and no leading dot, so a name can never leave its folder.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The manifest, or null when any part of it is not as expected. */
export function parseDownloadManifest(value: unknown): DownloadManifest | null {
  if (!isRecord(value)) return null;
  const { version, published_at: publishedAt, files } = value;
  if (typeof version !== 'string' || !VERSION.test(version)) return null;
  if (typeof publishedAt !== 'string' || !ISO_DATE.test(publishedAt) || Number.isNaN(Date.parse(publishedAt))) return null;
  if (!Array.isArray(files) || files.length === 0 || files.length > 100) return null;

  const parsed: HostedFile[] = [];
  const names = new Set<string>();
  for (const file of files) {
    if (!isRecord(file)) return null;
    const { name, size, sha256, path } = file;
    if (typeof name !== 'string' || name.length > 200 || !NAME.test(name) || names.has(name)) return null;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return null;
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return null;
    if (path !== `v${version}/${name}`) return null;
    names.add(name);
    parsed.push({ name, size, sha256, path });
  }
  return { version, publishedAt, files: parsed };
}

const exists = (path: string) => access(/* turbopackIgnore: true */ path).then(() => true, () => false);

/** Read on every call, so a newly published manifest shows without a rebuild. */
export async function readDownloadManifest(
  path = process.env.DOWNLOADS_MANIFEST_PATH || DEFAULT_MANIFEST_PATH,
): Promise<HostedDownloads | null> {
  let manifest: DownloadManifest | null;
  try {
    manifest = parseDownloadManifest(JSON.parse(await readFile(/* turbopackIgnore: true */ path, 'utf8')));
  } catch (error) {
    // Nothing published yet is normal; anything else needs attention.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Cannot read ${path}:`, error);
    return null;
  }
  if (!manifest) {
    console.warn(`Ignoring ${path}: not a valid download manifest.`);
    return null;
  }
  const folder = join(/* turbopackIgnore: true */ dirname(path), `v${manifest.version}`);
  const signedChecksums =
    (await exists(join(folder, 'SHA256SUMS'))) && (await exists(join(folder, 'SHA256SUMS.minisig')));
  return { ...manifest, signedChecksums };
}

export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  const megabytes = bytes / 1_000_000;
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}

export const SLOW_LINK_MBIT = 2;

export function slowLinkTime(bytes: number): string {
  const seconds = (bytes * 8) / (SLOW_LINK_MBIT * 1_000_000);
  if (seconds < 60) return 'under a minute';
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  return `about ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

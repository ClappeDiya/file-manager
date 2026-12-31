import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatSize, parseDownloadManifest, readDownloadManifest, slowLinkTime } from '@/lib/downloads-manifest';

const name = 'FileManager-0.1.0-x64-setup.exe';
const file = { name, size: 1234, sha256: 'a'.repeat(64), path: `v0.1.0/${name}` };
const manifest = { version: '0.1.0', published_at: '2026-12-30T10:00:00Z', files: [file] };
const withFile = (change: object) => ({ ...manifest, files: [{ ...file, ...change }] });

describe('parseDownloadManifest', () => {
  it('accepts the published shape', () => {
    expect(parseDownloadManifest(manifest)).toEqual({ version: '0.1.0', publishedAt: manifest.published_at, files: [file] });
  });

  it.each<[string, unknown]>([
    ['not an object', []],
    ['null', null],
    ['no files', { ...manifest, files: [] }],
    ['a version with a path in it', { ...manifest, version: '../0.1.0' }],
    ['a bad date', { ...manifest, published_at: 'yesterday' }],
    ['a file that is not an object', { ...manifest, files: [name] }],
    ['a listed name twice', { ...manifest, files: [file, file] }],
    ['a name that climbs out', withFile({ name: '../secret', path: 'v0.1.0/../secret' })],
    ['a name with a separator', withFile({ name: 'a/b', path: 'v0.1.0/a/b' })],
    ['a dot file', withFile({ name: '.env', path: 'v0.1.0/.env' })],
    ['a name with markup', withFile({ name: 'a"<b>', path: 'v0.1.0/a"<b>' })],
    ['an encoded name', withFile({ name: '%2e%2e', path: 'v0.1.0/%2e%2e' })],
    ['a path elsewhere', withFile({ path: '../../etc/passwd' })],
    ['an absolute path', withFile({ path: '/etc/passwd' })],
    ['a path on another site', withFile({ path: 'https://example.invalid/x.exe' })],
    ['a path of another version', withFile({ path: `v0.2.0/${name}` })],
    ['a size of zero', withFile({ size: 0 })],
    ['a size as text', withFile({ size: '1234' })],
    ['a short checksum', withFile({ sha256: 'abc' })],
  ])('rejects %s', (_case, value) => {
    expect(parseDownloadManifest(value)).toBeNull();
  });
});

describe('readDownloadManifest', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'manifest-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(folder, { recursive: true, force: true });
  });

  it('returns null quietly when nothing is published', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(readDownloadManifest(join(folder, 'downloads.json'))).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['', '{', '{"version":"0.1.0"}'])('returns null and warns for %j', async (content) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(join(folder, 'downloads.json'), content);
    await expect(readDownloadManifest(join(folder, 'downloads.json'))).resolves.toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });
});

it('formats sizes and slow-link times', () => {
  expect([formatSize(900), formatSize(3000), formatSize(9_400_000), formatSize(91_600_000)])
    .toEqual(['900 B', '3 KB', '9.4 MB', '92 MB']);
  expect([slowLinkTime(1_000_000), slowLinkTime(90_000_000), slowLinkTime(1_000_000_000)])
    .toEqual(['under a minute', 'about 6 min', 'about 1 h 7 min']);
});

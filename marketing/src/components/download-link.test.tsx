import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { DownloadLink, DownloadStatus, requestDownload } from '@/components/download-link';

afterEach(() => vi.unstubAllGlobals());

const href = '/downloads/v0.1.0/FileManager-0.1.0-x64.msi';
const name = 'FileManager-0.1.0-x64.msi';
const status = (state: 'idle' | 'checking' | 'started' | 'error') =>
  renderToStaticMarkup(<DownloadStatus state={state} href={href} name={name} size="92 MB" onRetry={() => {}} />);

function stubDocument() {
  const link = { href: '', download: '', click: vi.fn(), remove: vi.fn() };
  vi.stubGlobal('document', { createElement: () => link, body: { appendChild: vi.fn() } });
  return link;
}

it('is a plain download link with a live region, so it works without JavaScript', () => {
  const html = renderToStaticMarkup(<DownloadLink href={href} name={name} size="92 MB">.msi</DownloadLink>);
  expect(html).toContain(`<a href="${href}" download="${name}">.msi</a>`);
  expect(html).toContain('aria-live="polite"');
  expect(html).not.toContain('started');
});

it('asks for the headers only, then hands the file to the browser', async () => {
  const link = stubDocument();
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await expect(requestDownload(href, name)).resolves.toBe('started');
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'HEAD' });
  expect(link).toMatchObject({ href, download: name });
  expect(link.click).toHaveBeenCalledOnce();
});

it.each([
  ['a missing file', () => Promise.resolve(new Response(null, { status: 404 }))],
  ['no connection', () => Promise.reject(new TypeError('offline'))],
])('starts nothing for %s', async (_case, response) => {
  const link = stubDocument();
  vi.stubGlobal('fetch', vi.fn(response));
  await expect(requestDownload(href, name)).resolves.toBe('error');
  expect(link.click).not.toHaveBeenCalled();
});

it('reports a started download with where to find it and how to resume', () => {
  const html = status('started');
  for (const text of ['Your download has started', name, '92 MB', 'Downloads folder', 'Resume', 'Download again']) {
    expect(html).toContain(text);
  }
  expect(html).toContain(`href="${href}" download="${name}"`);
});

it('reports a failed check with a retry', () => {
  const html = status('error');
  expect(html).toContain('The download did not start');
  expect(html).toContain('Try again');
});

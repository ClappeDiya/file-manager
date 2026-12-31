// robots.txt sends search engines to /sitemap.xml, which used to be a 404.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import sitemap from '@/app/sitemap';
import { listDocs } from '@/lib/docs';

const APP = path.join(__dirname, '../app');

const staticPages = (fs.readdirSync(APP, { recursive: true }) as string[])
  .filter((f) => path.basename(f) === 'page.tsx' && !f.includes('['))
  .map((f) => `/${path.dirname(f).split(path.sep).join('/')}`.replace(/^\/\.$/, '/'));

it('lists every page and every published guide exactly once', async () => {
  const site = 'https://filemanager.clappe.com';
  const urls = (await sitemap()).map((e) => e.url);
  const guides = (await listDocs()).map((d) => `/docs/${d.slug}`);
  expect(guides.length).toBeGreaterThan(0);
  expect([...urls].sort()).toEqual([...staticPages, ...guides].map((p) => `${site}${p}`).sort());
});

it('is the file robots.txt names', () => {
  const robots = fs.readFileSync(path.join(__dirname, '../../public/robots.txt'), 'utf8');
  expect(robots).toContain('Sitemap: https://filemanager.clappe.com/sitemap.xml');
});

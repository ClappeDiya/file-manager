import type { MetadataRoute } from 'next';
import { listDocs } from '@/lib/docs';

const SITE = 'https://filemanager.clappe.com';

/** Every page that is not a guide; `sitemap.test.ts` fails when a new page is missing here. */
const PAGES = [
  '/', '/download', '/pricing', '/security', '/changelog', '/contact', '/docs',
  '/legal/privacy', '/legal/terms', '/legal/refund',
];

/** The sitemap that robots.txt points search engines to. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const docs = await listDocs();
  return [...PAGES, ...docs.map((d) => `/docs/${d.slug}`)].map((path) => ({ url: `${SITE}${path}` }));
}

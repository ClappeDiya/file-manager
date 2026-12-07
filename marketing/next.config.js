/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  // The docs and changelog ship as rendered pages, so the Markdown sources
  // and unpublished repository docs do not belong in the runtime image.
  outputFileTracingExcludes: {
    '/*': ['../docs/**/*', '../CHANGELOG.md'],
    'next-server': ['../docs/**/*', '../CHANGELOG.md'],
  },
  transpilePackages: ['@ufop/design-tokens', '@ufop/ui-components'],
  serverExternalPackages: [],
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'Content-Security-Policy',
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://github.com; font-src 'self' data:; connect-src 'self' https://api.github.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self';",
          },
        ],
      },
    ];
  },
};

module.exports = nextConfig;

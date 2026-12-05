import type { NextConfig } from 'next';

/** Origins allowed to call server actions besides this host (behind a reverse proxy); comma-separated host names. */
const allowedOrigins = (process.env.SERVER_ACTION_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // Server actions carry forms only (64 KB). A case document (at most 10 MB, P6-F2) goes to a route handler; the proxy
  // reads a request body up to this size, so a 10 MB file with its multipart envelope must fit (a larger body is cut
  // short, and the core refuses anything over 10 MB in any case).
  experimental: { serverActions: { allowedOrigins, bodySizeLimit: '64kb' }, proxyClientMaxBodySize: '11mb' },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        // Codes and states travel in URLs during sign-in and identity links: never send them to another site.
        // `same-origin`, not `no-referrer`: with no-referrer a browser sends `Origin: null` on a plain form post, and
        // Next refuses that server action (CSRF check), so no form worked without scripts (found 27 Nov 2026).
        { key: 'Referrer-Policy', value: 'same-origin' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
      ],
    }];
  },
};

export default nextConfig;

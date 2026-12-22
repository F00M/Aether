import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

// Pages are prerendered, so no nonce can be put on their inline scripts: 'unsafe-inline' has to stay,
// and the policy keeps out scripts from anywhere else. The wallet SDKs talk to hosts of their own and
// open their own frames, so connections, images and frames are held to https rather than to a list.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  `connect-src 'self' https: wss:${isDev ? " http: ws:" : ""}`,
  "frame-src 'self' https:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // Safe opens apps in a frame; nobody else may.
  "frame-ancestors 'self' https://app.safe.global",
].join("; ");

const nextConfig: NextConfig = {
  poweredByHeader: false,

  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },

  // The Uniswap Trading API and LI.FI are reached through route handlers in
  // src/app/api (uniswap/[endpoint], lifi/quote), which add the API keys on the
  // server. The old `/uniswap-api/*` rewrite forwarded a key the browser had to
  // hold, so it was removed.

  turbopack: {
    // There's an unrelated package-lock.json further up the filesystem, which
    // makes Next infer the wrong workspace root. Pin it to this project.
    root: __dirname,
  },
};

export default nextConfig;

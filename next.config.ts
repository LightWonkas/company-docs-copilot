import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

/**
 * Static CSP. Nonces would need every page rendered per request, which Cache
 * Components' prerendered shells rule out, so inline scripts stay allowed
 * (Next.js emits its own). The policy still limits what an injected script
 * could do: it can't load code from, or send data to, another host, and
 * nobody can frame the app.
 */
function contentSecurityPolicy({ formAction }: { formAction: boolean }) {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${isDev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    ...(formAction ? ["form-action 'self'"] : []),
  ].join("; ");
}

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: contentSecurityPolicy({ formAction: true }) },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Paths carry document and conversation ids, and one-time tokens.
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=63072000" },
        ],
      },
      {
        // Approving an MCP client redirects to that client after the form is
        // submitted, which form-action 'self' would block. Last match wins.
        source: "/oauth/consent",
        headers: [{ key: "Content-Security-Policy", value: contentSecurityPolicy({ formAction: false }) }],
      },
    ];
  },
  // Cache Components: nothing is cached unless opted in with 'use cache'.
  // Project rule: never opt in for user-scoped data (see CLAUDE.md).
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  // Native ONNX runtime + model files: load from node_modules at runtime
  // instead of bundling (once per process, see lib/embeddings). The Anthropic
  // SDK and Bolt use dynamic imports Turbopack can't trace in route handlers.
  serverExternalPackages: ["@huggingface/transformers", "onnxruntime-node", "@anthropic-ai/sdk", "@slack/bolt"],
  // Vercel functions are Linux x64 with a size cap: keep only the ONNX binary
  // that can run there, and drop browser/image backends transformers.js pulls in.
  outputFileTracingExcludes: {
    "/**": [
      "./node_modules/**/onnxruntime-node/bin/*/darwin/**",
      "./node_modules/**/onnxruntime-node/bin/*/win32/**",
      "./node_modules/**/onnxruntime-node/bin/*/linux/arm64/**",
      "./node_modules/**/onnxruntime-web/**",
      "./node_modules/**/@img/**",
      "./.cache/**",
    ],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;

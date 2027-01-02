import type { NextConfig } from "next";

const configuredApiUrl = process.env.ORBIT_API_INTERNAL_URL ?? "http://127.0.0.1:4000";
let apiOrigin: string;
try {
  const parsed = new URL(configuredApiUrl);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("ORBIT_API_INTERNAL_URL must be a plain internal HTTP(S) origin.");
  }
  apiOrigin = parsed.origin;
} catch {
  throw new Error("Invalid ORBIT_API_INTERNAL_URL. Set it to the private API service origin, such as http://api:4000.");
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async rewrites() {
    return [
      {
        source: "/api/auth/:path*",
        destination: `${apiOrigin}/api/auth/:path*`,
      },
      {
        source: "/v1/:path*",
        destination: `${apiOrigin}/v1/:path*`,
      },
    ];
  },
};

export default nextConfig;

import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  poweredByHeader: false,
  async rewrites() {
    return [
      {
        source: "/api/auth/:path*",
        destination: "http://127.0.0.1:4000/api/auth/:path*",
      },
      {
        source: "/v1/:path*",
        destination: "http://127.0.0.1:4000/v1/:path*",
      },
    ];
  },
};
export default nextConfig;

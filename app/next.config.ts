import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  ...(process.env.TURKIFY_PWA_STANDALONE === "1"
    ? { output: "standalone", outputFileTracingRoot: path.join(__dirname) }
    : {}),
  devIndicators: false,
  turbopack: { root: process.cwd() },
  images: {
    /*
      The optimizer fetches the source over HTTP from the server itself, and on
      a LAN start that request carries `Host: 0.0.0.0:<port>` - which the
      pairing gate correctly refuses, leaving every optimized image broken.
      Serving originals removes that round-trip: the browser fetches the file
      directly and its pairing cookie goes with it. It also drops the `sharp`
      requirement, which matters on Termux.
    */
    unoptimized: true,
    remotePatterns: [
      { protocol: "https", hostname: "i.scdn.co" },
      { protocol: "https", hostname: "**.scdn.co" },
      { protocol: "https", hostname: "i.ytimg.com" },
      { protocol: "https", hostname: "**.ytimg.com" },
      { protocol: "https", hostname: "**.googleusercontent.com" },
    ],
  },
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
    ];
  },
};

export default nextConfig;

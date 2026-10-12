import type { MetadataRoute } from "next";

// Per-request start URL; token must not bake into build.
export const dynamic = "force-dynamic";

// iOS standalone pairs via start URL; proxy gates manifest.
export default function manifest(): MetadataRoute.Manifest {
  const token = process.env.TURKIFY_LAN_TOKEN;
  const startUrl = token ? `/api/server/pair?token=${encodeURIComponent(token)}` : "/";
  return {
    name: "Turkify",
    short_name: "Turkify",
    description:
      "Yerel muzik kutuphanesi: arama, begeni ve calma listesi yonetimi, kendi ses dosyalarini calma.",
    lang: "tr",
    dir: "ltr",
    start_url: startUrl,
    scope: "/",
    display: "standalone",
    background_color: "#121212",
    theme_color: "#121212",
    icons: [
      {
        src: "/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}

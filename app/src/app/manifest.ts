import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Turkify",
    short_name: "Turkify",
    description:
      "Yerel muzik kutuphanesi: arama, begeni ve calma listesi yonetimi, kendi ses dosyalarini calma.",
    lang: "tr",
    dir: "ltr",
    start_url: "/pwa",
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

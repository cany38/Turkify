import type { MetadataRoute } from "next";

/**
 * Read per request: the start URL depends on whether LAN mode is on, and the
 * pairing token must not be baked into a build artifact.
 */
export const dynamic = "force-dynamic";

/**
 * iOS keeps a Home Screen web app's cookies in its own container, separate
 * from Safari's. So pairing in Safari does not necessarily carry over to the
 * icon, and the app would open straight into "LAN pairing required".
 *
 * The fix is to make the start URL pair on its own: launching the icon hits
 * the pairing endpoint, which sets the cookie in whatever container the app
 * is using and redirects to `/`. It also means the icon keeps working after
 * Safari clears its website data.
 *
 * The token sits in the manifest, so the manifest must not be readable by an
 * unpaired device - `proxy.ts` gates it, and `layout.tsx` requests it with
 * `crossorigin="use-credentials"` so the cookie is actually sent.
 */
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

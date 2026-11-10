import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import localFont from "next/font/local";
import { LocaleProvider } from "../components/locale-provider";
import { SwRegister } from "../components/sw-register";
import "./globals.css";

// The font files ship in the package (src/fonts). Fetching them from Google
// at build time broke offline and network-restricted installs.
const geistSans = localFont({
  src: "../fonts/geist-latin.woff2",
  variable: "--font-geist-sans",
  display: "swap",
});

const geistMono = localFont({
  src: "../fonts/geist-mono-latin.woff2",
  variable: "--font-geist-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Turkify",
  description:
    "Yerel müzik kütüphanesi: arama, beğeni ve çalma listesi yönetimi, kendi ses dosyalarını çalma.",
  applicationName: "Turkify",
  appleWebApp: {
    capable: true,
    title: "Turkify",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: "/icon.png",
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#121212",
  viewportFit: "cover",
};

// Some browser extensions stamp bis_skin_checked / bis_register on every div
// before React hydrates, and the mismatch shows up as a hydration error. Strip
// them as they appear; stop watching a few seconds after load.
const stripExtensionAttrs = `(function(){var n=["bis_skin_checked","bis_register"];var o=new MutationObserver(function(r){for(var i=0;i<r.length;i++)r[i].target.removeAttribute(r[i].attributeName)});o.observe(document.documentElement,{subtree:true,attributes:true,attributeFilter:n});addEventListener("load",function(){setTimeout(function(){o.disconnect()},5000)})})();`;

// A browser extension's own script can throw on any page (one did:
// "Cannot read properties of undefined (reading 'M_ID')" from a
// chrome-extension:// file), and the dev error overlay showed it as if
// Turkify had crashed. Errors raised only in extension code are stopped
// before the overlay sees them; anything with a frame from this page passes.
const muteExtensionErrors = `(function(){function ext(s){return typeof s==="string"&&s.indexOf("-extension://")>=0}function only(s){return ext(s)&&s.indexOf(location.origin)<0}addEventListener("error",function(e){if(ext(e.filename)||only(e.error&&e.error.stack)){e.stopImmediatePropagation();e.preventDefault()}},true);addEventListener("unhandledrejection",function(e){if(only(e.reason&&e.reason.stack)){e.stopImmediatePropagation();e.preventDefault()}},true)})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        {/*
          A manifest link is fetched without cookies by default. On the LAN the
          manifest is behind the pairing cookie, so it has to be asked for with
          credentials or the phone gets a 403 and loses the app identity.
        */}
        <link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
        {/*
          One script, not two: the extension that stamps bis_* attributes also
          drops its own <script> right after the first one here, and React then
          took it for our second script and reported a hydration mismatch.
        */}
        <script dangerouslySetInnerHTML={{ __html: stripExtensionAttrs + muteExtensionErrors }} />
      </head>
      <body className="flex min-h-full flex-col bg-[#121212] text-white" suppressHydrationWarning>
        <SwRegister />
        <LocaleProvider>{children}</LocaleProvider>
      </body>
    </html>
  );
}

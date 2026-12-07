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
    "Turkify — local music library: search, likes and playlist management. / Yerel müzik kütüphanesi: arama, beğeni ve çalma listesi yönetimi. / Yerli musiqi kitabxanası: axtarış, bəyənmə və pleylist idarəsi.",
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

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="tr"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        {/*
          A manifest link is fetched without cookies by default. On the LAN the
          manifest is behind the pairing cookie, so it has to be asked for with
          credentials or the phone gets a 403 and loses the app identity.
        */}
        <link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
        <script dangerouslySetInnerHTML={{ __html: stripExtensionAttrs }} />
      </head>
      <body className="flex min-h-full flex-col bg-[#121212] text-white" suppressHydrationWarning>
        <SwRegister />
        <LocaleProvider>{children}</LocaleProvider>
      </body>
    </html>
  );
}

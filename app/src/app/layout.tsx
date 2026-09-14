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
};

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
      </head>
      <body className="flex min-h-full flex-col bg-[#121212] text-white">
        <SwRegister />
        <LocaleProvider>{children}</LocaleProvider>
      </body>
    </html>
  );
}

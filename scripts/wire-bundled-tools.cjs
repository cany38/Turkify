// Maintainer-only mechanical path migration for the two distribution trees.
const fs = require('node:fs');
const path = require('node:path');
for (const root of process.argv.slice(2)) {
  for (const name of ['lib/external-audio.ts', 'lib/stream-resolve.ts', 'app/api/download/route.ts', 'app/api/format/route.ts']) {
    const file = path.join(root, 'app/src', name);
    let text = fs.readFileSync(file, 'utf8');
    text = text.replaceAll('path.join(os.homedir(), ".spotdl", ', 'path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), ');
    text = text.replaceAll('= path.join(os.homedir(), ".spotdl");', '= process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl");');
    fs.writeFileSync(file, text);
  }
  const layout = path.join(root, 'app/src/app/layout.tsx');
  let text = fs.readFileSync(layout, 'utf8');
  text = text.replace('import { Geist, Geist_Mono } from "next/font/google";', 'import localFont from "next/font/local";');
  text = text.replace('const geistSans = Geist({', 'const geistSans = localFont({\n  src: "../../fonts/geist-latin.woff2",');
  text = text.replace('const geistMono = Geist_Mono({', 'const geistMono = localFont({\n  src: "../../fonts/geist-mono-latin.woff2",');
  text = text.replaceAll('  subsets: ["latin"],', '  display: "swap",');
  fs.writeFileSync(layout, text);
}

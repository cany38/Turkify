/**
 * Brings the marquee song title to the desktop player bar: adds the
 * plk-marquee keyframes to globals.css and a MarqueeText helper to
 * player.tsx, then swaps the truncating title for it.
 *
 * CRLF-tolerant, idempotent, fails loudly on missing/ambiguous anchors.
 *
 * Usage: node patch-desktop-marquee.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";

const ROOT = "C:/Users/canyi/Desktop/opencode projeler/Turkify";
const APPS = [
  `${ROOT}/Turkify windows/app`,
  `${ROOT}/Turkify windows/Turkify Windows Beta/app`,
  `${ROOT}/turkify linux/app`,
  `${ROOT}/turkify mac/app`,
];

const CSS_ANCHOR = `/* Liste toplu ekleme: ozel onay kutusu (yerel input gizli, kutu cizilir) */`;
const CSS_BLOCK = `/* Oynatici basligi sigmazsa yavas soldan saga kayar;
   bas sonunda bekler, geri doner. Kaydirma mesafesi --marquee-shift ile gelir. */
@keyframes plk-marquee {
  0%, 12% {
    transform: translateX(0);
  }
  50%, 62% {
    transform: translateX(var(--marquee-shift, -3rem));
  }
  100% {
    transform: translateX(0);
  }
}
.plk-marquee {
  display: inline-block;
  white-space: nowrap;
  animation: plk-marquee 12s linear infinite;
  will-change: transform;
}

`;

const PLAYER_PATCHES = [
  {
    anchor: `import { useEffect, useRef, useState } from "react";`,
    replacement: `import { useEffect, useRef, useState } from "react";\nimport type { CSSProperties } from "react";`,
  },
  {
    anchor: `interface PlayerProps {`,
    replacement: `/**
 * Player-bar title with a gentle marquee when it does not fit: eases to the
 * end, pauses and eases back. A fitting title stays still. The cycle scales
 * with the distance (~35 px/s per direction) so long titles never scroll
 * faster than short ones.
 */
function MarqueeText({ text }: { text: string }) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [shift, setShift] = useState<number | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const inner = textRef.current;
    if (!container || !inner) return;
    const measure = () => {
      const overflow = inner.scrollWidth - container.clientWidth;
      setShift(overflow > 2 ? overflow : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [text]);

  // Forward run is 38% of the keyframe cycle; 13.3 ≈ 35 px/s × 0.38⁻¹.
  const durationSec = shift === null ? 0 : Math.max(14, Math.round(shift / 13.3));

  return (
    <span ref={containerRef} className="min-w-0 flex-1 overflow-hidden">
      <span
        ref={textRef}
        className={shift !== null ? "plk-marquee" : "block truncate"}
        style={
          shift !== null
            ? ({ "--marquee-shift": \`-\${shift}px\`, animationDuration: \`\${durationSec}s\` } as CSSProperties)
            : undefined
        }
      >
        {text}
      </span>
    </span>
  );
}

interface PlayerProps {`,
  },
  {
    anchor: `                <p className="flex min-w-0 items-center gap-2 truncate text-sm font-medium text-white">
                  <span className="truncate">{currentTrack.title}</span>`,
    replacement: `                <p className="flex min-w-0 items-center gap-2 text-sm font-medium text-white">
                  <MarqueeText text={currentTrack.title} />`,
  },
];

function apply(file, patches, blockMode) {
  let text = readFileSync(file, "utf8");
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  if (text.includes("plk-marquee")) {
    console.log("already patched, skip:", file);
    return;
  }
  for (const { anchor, replacement } of patches) {
    const anchorNl = anchor.replaceAll("\n", nl);
    const replacementNl = replacement.replaceAll("\n", nl);
    const first = text.indexOf(anchorNl);
    if (first === -1) throw new Error(`Anchor not found in ${file}: ${anchor.slice(0, 60)}`);
    if (text.indexOf(anchorNl, first + 1) !== -1) throw new Error(`Anchor not unique in ${file}: ${anchor.slice(0, 60)}`);
    text = text.replace(anchorNl, replacementNl);
  }
  if (blockMode) {
    const anchorNl = CSS_ANCHOR.replaceAll("\n", nl);
    if (!text.includes(anchorNl)) throw new Error(`CSS anchor not found in ${file}`);
    text = text.replace(anchorNl, CSS_BLOCK.replaceAll("\n", nl) + anchorNl);
  }
  writeFileSync(file, text);
  console.log("patched:", file);
}

for (const app of APPS) {
  apply(`${app}/src/app/globals.css`, [], true);
  apply(`${app}/src/components/player.tsx`, PLAYER_PATCHES, false);
}
console.log("all desktop editions patched");

"use client";

import { VideoIcon } from "./icons";

/**
 * The two quality chips a downloaded row can wear.
 *
 * A song shows its audio codec and bitrate; a video podcast shows its video
 * height. Kept in one place so the library rows and the search rows look the
 * same.
 */

export function CodecBadge({
  codec,
  bitrate,
  title,
}: {
  codec: string;
  bitrate?: number | null;
  title?: string;
}) {
  const name = codec.split(".")[0]?.toUpperCase() ?? "";
  if (!name) return null;
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-full bg-[#242424] px-2.5 py-1 text-[11px] font-semibold tracking-wide text-[#C4C4C4] ring-1 ring-inset ring-white/[0.06]"
    >
      <span>{name}</span>
      {bitrate ? <span className="font-medium text-[#9A9A9A]">{bitrate}k</span> : null}
    </span>
  );
}

export function VideoQualityBadge({
  height,
  label,
  title,
}: {
  height?: number;
  label?: string;
  title?: string;
}) {
  const badgeText = height ? `${height}p` : label ? label.toUpperCase() : null;
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-full bg-[#242424] px-2.5 py-1 text-[11px] font-semibold tracking-wide text-[#C4C4C4] ring-1 ring-inset ring-white/[0.06]"
    >
      <VideoIcon className="h-3.5 w-3.5 text-[#7E7E7E]" />
      {badgeText ? <span>{badgeText}</span> : null}
    </span>
  );
}

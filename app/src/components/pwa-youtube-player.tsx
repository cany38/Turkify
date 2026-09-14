"use client";

import { CloseIcon } from "./icons";
import { isYoutubeVideoId } from "../lib/pwa-youtube";

interface PwaYoutubePlayerProps {
  videoId: string;
  title: string;
  onClose: () => void;
}

export function PwaYoutubePlayer({ videoId, title, onClose }: PwaYoutubePlayerProps) {
  if (!isYoutubeVideoId(videoId)) return null;
  const source = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1`;

  return (
    <aside
      aria-label={`YouTube: ${title}`}
      className="fixed inset-x-3 bottom-24 z-[70] mx-auto max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-[#181818] shadow-2xl shadow-black/70"
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <p className="min-w-0 truncate text-sm font-semibold text-white">{title}</p>
        <button
          type="button"
          onClick={onClose}
          aria-label="YouTube oynatıcıyı kapat"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-[#B3B3B3] hover:bg-white/10 hover:text-white"
        >
          <CloseIcon className="h-5 w-5" />
        </button>
      </div>
      <div className="aspect-video w-full bg-black">
        <iframe
          className="h-full w-full"
          src={source}
          title={`${title} — YouTube`}
          allow="autoplay; encrypted-media; picture-in-picture"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      </div>
    </aside>
  );
}

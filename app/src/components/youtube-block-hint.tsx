"use client";

import { useI18n } from "./locale-provider";

/** Amber, so it reads as the fix to apply rather than more error text. */
export function YoutubeBlockHint() {
  const { t } = useI18n();
  return (
    <span className="block whitespace-normal rounded-md border border-[#F5A524]/50 bg-[#F5A524]/15 px-2 py-1 font-semibold text-[#FFC94D]">
      {t.download.youtubeBlockHint}
    </span>
  );
}

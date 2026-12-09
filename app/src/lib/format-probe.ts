import type { FormatInfo } from "./format-info-cache";

function probeNumber(value: string | undefined): number | null {
  if (!value || value === "NA") return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseProbeFormatLine(line: string): FormatInfo | null {
  const [codec, abr, tbr, ext, asr, filesize, filesizeApprox, duration] = line.split("|");
  if (!codec || codec === "NA" || codec === "none") return null;
  const abrValue = probeNumber(abr);
  const tbrValue = probeNumber(tbr);
  const size = probeNumber(filesize) ?? probeNumber(filesizeApprox);
  const seconds = probeNumber(duration);
  const estimated = size && seconds && seconds > 0
    ? Math.max(1, Math.round((size * 8) / seconds / 1000))
    : null;
  const bitrate = abrValue === null
    ? tbrValue === null
      ? estimated
      : Math.round(tbrValue)
    : Math.round(abrValue);
  const parsedSampleRate = asr && asr !== "NA" ? Number.parseInt(asr, 10) : null;
  return {
    codec,
    bitrate,
    ext: ext && ext !== "NA" ? ext : "",
    sampleRate: Number.isFinite(parsedSampleRate as number) ? parsedSampleRate : null,
  };
}

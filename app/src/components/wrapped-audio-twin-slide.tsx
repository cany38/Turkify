"use client";

import type { Messages } from "../lib/i18n";
import { formatTwinHour, type AudioTwinResult } from "../lib/wrapped-audio-twin";
import type { TwinGift } from "../lib/audio-twin-core";

interface AudioTwinSlideProps {
  index: number;
  active: boolean;
  result: AudioTwinResult;
  t: Messages;
  onPreview?: (gift: TwinGift) => void;
}

export function AudioTwinSlide({ index, active, result, t, onPreview }: AudioTwinSlideProps) {
  return (
    <section
      data-testid={`wrapped-slide-${index + 1}`}
      aria-hidden={!active}
      aria-label={t.wrapped.slideAria({ index: index + 1 })}
      className={`wrapped-slide ${active ? "is-active" : ""}`}
    >
      <div className="wrapped-slide__scroll">
        <div className="wrapped-slide__inner">
          <div className="wrapped-audio-twin" data-testid="wrapped-audio-twin">
            <p className="wrapped-kicker">{t.wrapped.audioTwinKicker}</p>
            <h2 className="wrapped-title">{t.wrapped.audioTwinTitle}</h2>
            <div className="wrapped-audio-twin__facts">
              <section className="wrapped-audio-twin__fact">
                <span>{t.wrapped.audioTwinShared}</span>
                <strong>{result.sharedArtists.join(" · ")}</strong>
              </section>
              {result.city && (
                <section className="wrapped-audio-twin__fact">
                  <strong>{t.wrapped.audioTwinCity({ city: result.city.city, country: result.city.country })}</strong>
                </section>
              )}
              {result.peakHours && (
                <section className="wrapped-audio-twin__fact">
                  <strong>{t.wrapped.audioTwinHours({
                    start: formatTwinHour(result.peakHours.start),
                    end: formatTwinHour(result.peakHours.end),
                  })}</strong>
                  {result.userPeakHour !== null && (
                    <small>{t.wrapped.audioTwinYourPeak({ hour: formatTwinHour(result.userPeakHour) })}</small>
                  )}
                </section>
              )}
            </div>
            {result.gift && (
              <section className="wrapped-audio-twin__gift">
                <span>{t.wrapped.audioTwinGift}</span>
                <strong>{result.gift.trackName}</strong>
                <small>{result.gift.artistName}</small>
                <button
                  type="button"
                  className="wrapped-audio-twin__preview"
                  data-testid="wrapped-audio-twin-play"
                  onClick={() => onPreview?.(result.gift!)}
                >
                  {t.wrapped.audioTwinPlay}
                </button>
              </section>
            )}
            <small className="wrapped-audio-twin__source">{t.wrapped.audioTwinSource}</small>
          </div>
        </div>
      </div>
    </section>
  );
}

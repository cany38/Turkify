"use client";

import Image from "next/image";
import { useEffect, useState } from "react";

import { trimCoverBorders } from "../lib/cover-trim";
import type { Messages } from "../lib/i18n";
import { isPlaceholderCover, type WrappedStats, type WrappedTrackStat } from "../lib/wrapped";
import type { AudioTwinResult } from "../lib/wrapped-audio-twin";
import type { TwinGift } from "../lib/audio-twin-core";
import { AudioTwinSlide } from "./wrapped-audio-twin-slide";

interface SlideProps {
  index: number;
  active: boolean;
  stats: WrappedStats;
  t: Messages;
  audioTwin?: AudioTwinResult | null;
  onGiftPreview?: (gift: TwinGift) => void;
}

function Cover({ src, alt, className }: { src?: string; alt: string; className: string }) {
  const [trimmed, setTrimmed] = useState<{ source: string; value: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    if (!src) return;
    let alive = true;
    void trimCoverBorders(src).then((next) => {
      if (alive && next !== src) setTrimmed({ source: src, value: next });
    });
    return () => {
      alive = false;
    };
  }, [src]);
  const resolved = trimmed && trimmed.source === src ? trimmed.value : src;
  return (
    <span className={`wrapped-cover ${className}`}>
      {resolved && !failed ? (
        <Image
          src={resolved}
          alt={alt}
          width={640}
          height={640}
          unoptimized
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="wrapped-cover__fallback" aria-hidden="true">♪</span>
      )}
    </span>
  );
}

function WrappedBrand({ year, t }: { year: number; t: Messages }) {
  return (
    <div className="wrapped-brand">
      <Image src="/turkify-logo.png" alt="" width={30} height={30} unoptimized className="wrapped-brand__logo" />
      <p className="wrapped-eyebrow">{t.wrapped.introEyebrow({ year })}</p>
    </div>
  );
}

function SlideShell({ index, active, t, children }: SlideProps & { children: React.ReactNode }) {
  return (
    <section
      data-testid={`wrapped-slide-${index + 1}`}
      aria-hidden={!active}
      aria-label={t.wrapped.slideAria({ index: index + 1 })}
      className={`wrapped-slide ${active ? "is-active" : ""}`}
    >
      <div className="wrapped-slide__scroll">
        <div className="wrapped-slide__inner">{children}</div>
      </div>
    </section>
  );
}

function IntroSlide(props: SlideProps) {
  const { stats, t, active } = props;
  const days = Math.round(stats.totalMinutes / 1440);
  return (
    <SlideShell {...props}>
      <div className="wrapped-intro">
        <WrappedBrand year={stats.year} t={t} />
        <p className="wrapped-kicker">{t.wrapped.introKicker}</p>
        <p className="wrapped-year" aria-hidden={!active}>{stats.year}</p>
        <div className="wrapped-total">
          <strong className="wrapped-total__number">{stats.totalMinutes}</strong>
          <span className="wrapped-total__unit">{t.wrapped.minutes}</span>
          {days > 0 && <span className="wrapped-total__days">{t.wrapped.daysCount({ count: days })}</span>}
        </div>
        <div className="wrapped-facts">
          <span><strong>{stats.uniqueTracks}</strong> {t.wrapped.tracksLabel}</span>
          <span><strong>{stats.uniqueArtists}</strong> {t.wrapped.artistsLabel}</span>
        </div>
      </div>
    </SlideShell>
  );
}

function AgeSlide(props: SlideProps) {
  const { stats, t } = props;
  return (
    <SlideShell {...props}>
      <div className="wrapped-age">
        <span className="wrapped-age__wave" aria-hidden="true" />
        <WrappedBrand year={stats.year} t={t} />
        <h2 className="wrapped-title">{t.wrapped.ageTitle}</h2>
        <div className="wrapped-age__halo" aria-hidden="true" />
        <div className="wrapped-age__number" aria-hidden="true">{stats.listeningAge ?? "?"}</div>
        <p className="wrapped-age__unit">{t.wrapped.ageUnit}</p>
        <p className="wrapped-context">
          {t.wrapped.ageContext({ age: stats.listeningAge, delta: stats.ageDelta })}
        </p>
      </div>
    </SlideShell>
  );
}

function ArtistSlide(props: SlideProps) {
  const { stats, t } = props;
  const artist = stats.topArtists[0];
  return (
    <SlideShell {...props}>
      <div className="wrapped-artist">
        <WrappedBrand year={stats.year} t={t} />
        <h2 className="wrapped-title">{t.wrapped.topArtistTitle}</h2>
        <div
          className="wrapped-foil-wrap"
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const x = (event.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
            const y = (event.clientY - rect.top) / Math.max(1, rect.height) - 0.5;
            event.currentTarget.style.setProperty("--wrapped-tilt-x", `${(-y * 9).toFixed(2)}deg`);
            event.currentTarget.style.setProperty("--wrapped-tilt-y", `${(x * 11).toFixed(2)}deg`);
            event.currentTarget.style.setProperty("--wrapped-sheen-x", `${((x + 0.5) * 100).toFixed(1)}%`);
          }}
          onPointerLeave={(event) => {
            event.currentTarget.style.setProperty("--wrapped-tilt-x", "0deg");
            event.currentTarget.style.setProperty("--wrapped-tilt-y", "0deg");
            event.currentTarget.style.setProperty("--wrapped-sheen-x", "50%");
          }}
        >
          <article className="wrapped-foil-card">
            <span className="wrapped-foil-card__strip">{t.wrapped.foilLabel({ year: stats.year })}</span>
            <span className="wrapped-foil-card__shine" aria-hidden="true" />
            <Cover src={artist?.cover} alt={artist?.name ?? ""} className="wrapped-foil-card__cover rounded-full" />
            <h3 className="wrapped-foil-card__name">{artist?.name ?? "?"}</h3>
            <div className="wrapped-foil-card__stats">
              <div className="wrapped-foil-card__stat">
                <span>{t.wrapped.shareLabel}</span>
                <strong>{artist?.sharePercent ?? 0}%</strong>
              </div>
              <div className="wrapped-foil-card__stat">
                <span>{t.wrapped.minutesLabel} / {t.wrapped.playsLabel}</span>
                <strong>{artist?.minutes ?? 0} / {artist?.plays ?? 0}</strong>
              </div>
            </div>
          </article>
        </div>
      </div>
    </SlideShell>
  );
}

function PersonaSlide(props: SlideProps) {
  const { stats, t } = props;
  const cover = stats.topArtists[0]?.cover || stats.topTracks[0]?.cover;
  const rows = [
    [t.wrapped.personaAge, `${stats.listeningAge ?? "?"} ${t.wrapped.ageUnit}`],
    [t.wrapped.personaStatus, t.wrapped.status[stats.soundStatus]],
    [t.wrapped.personaPlace, t.wrapped.places[stats.listeningPlace]],
  ] as const;
  return (
    <SlideShell {...props}>
      <div className="wrapped-persona">
        <WrappedBrand year={stats.year} t={t} />
        <h2 className="wrapped-title">{t.wrapped.personaTitle}</h2>
        <div className="wrapped-persona__orb">
          <span className="wrapped-persona__aura" aria-hidden="true" />
          <Cover src={cover} alt={stats.topArtists[0]?.name ?? stats.topTracks[0]?.title ?? ""} className="wrapped-persona__cover rounded-full" />
        </div>
        <dl className="wrapped-persona__rows">
          {rows.map(([label, value]) => (
            <div key={label} className="wrapped-persona__row">
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </SlideShell>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  return parts.map((part) => Array.from(part)[0]?.toLocaleUpperCase() ?? "").join("");
}

function Top3Slide(props: SlideProps) {
  const { stats, t } = props;
  const album = stats.topAlbum;
  const songCover = stats.topTracks[0]?.cover;
  // The top song usually belongs to the top album, so both carry the same
  // artwork. Repeating it on the vinyl label reads as a duplicate; the record
  // then shows a typographic label instead.
  const albumRepeatsSong = album !== null && songCover !== undefined && album.cover === songCover;
  const topArtist = stats.topArtists[0];
  const artistCover = topArtist?.cover === songCover && !isPlaceholderCover(topArtist?.alternateCover)
    ? topArtist!.alternateCover!
    : topArtist?.cover ?? "";
  const cards = [
    topArtist
      ? { kind: "artist" as const, cover: artistCover, label: topArtist.name, tag: t.wrapped.top3ArtistTag }
      : null,
    stats.topTracks[0]
      ? { kind: "song" as const, cover: stats.topTracks[0].cover, label: stats.topTracks[0].title, tag: t.wrapped.top3SongTag }
      : null,
    album
      ? { kind: "album" as const, cover: album.cover, label: album.album, tag: t.wrapped.top3AlbumTag }
      : null,
  ].filter((card): card is { kind: "artist" | "song" | "album"; cover: string; label: string; tag: string } => card !== null);
  return (
    <SlideShell {...props}>
      <div className="wrapped-top3">
        <WrappedBrand year={stats.year} t={t} />
        <h2 className="wrapped-title">{t.wrapped.top3Title}</h2>
        <div className="wrapped-collage">
          {cards.map((card, index) => (
            <div
              key={card.kind}
              className={`wrapped-collage__card wrapped-collage__card--${index + 1} wrapped-collage__card--${card.kind}`}
            >
              {card.kind === "artist" ? (
                isPlaceholderCover(card.cover) ? (
                  <span className="wrapped-collage__artist" aria-hidden="true">{initials(card.label) || "♪"}</span>
                ) : (
                  <Cover src={card.cover} alt={card.label} className="wrapped-collage__cover wrapped-collage__artist-photo" />
                )
              ) : card.kind === "album" ? (
                <span className="wrapped-collage__album">
                  {albumRepeatsSong ? (
                    <span className="wrapped-collage__album-label wrapped-collage__album-label--text">
                      <strong>{album?.album}</strong>
                      <small>{album?.artist}</small>
                    </span>
                  ) : (
                    <Cover src={card.cover} alt={card.label} className="wrapped-collage__album-label" />
                  )}
                </span>
              ) : (
                <Cover src={card.cover} alt={card.label} className="wrapped-collage__cover" />
              )}
              <span className="wrapped-collage__tag">{card.tag}</span>
            </div>
          ))}
        </div>
        <ul className="wrapped-top3__list">
          <li>
            <span>{t.wrapped.top3Artist}</span>
            <strong>{stats.topArtists[0]?.name ?? "?"}</strong>
            {stats.topArtists[0] && (
              <small className="wrapped-top3__metric">
                <b>{t.wrapped.minutesCount({ count: stats.topArtists[0].minutes })}</b>
                <i>{t.wrapped.playsCount({ count: stats.topArtists[0].plays })}</i>
              </small>
            )}
          </li>
          {stats.topTracks[0] && (
            <li>
              <span>{t.wrapped.top3Song}</span>
              <strong>{stats.topTracks[0].title}</strong>
              <small className="wrapped-top3__metric">
                <b>{t.wrapped.minutesCount({ count: stats.topTracks[0].minutes })}</b>
                <i>{t.wrapped.playsCount({ count: stats.topTracks[0].plays })}</i>
              </small>
            </li>
          )}
          {stats.topAlbum && (
            <li>
              <span>{t.wrapped.top3Album}</span>
              <strong>{stats.topAlbum.album}</strong>
              <small className="wrapped-top3__metric">
                <b>{t.wrapped.minutesCount({ count: stats.topAlbum.minutes })}</b>
                <i>{t.wrapped.playsCount({ count: stats.topAlbum.plays })}</i>
              </small>
            </li>
          )}
        </ul>
      </div>
    </SlideShell>
  );
}

function SummaryMetric({ minutes, plays, t }: { minutes: number; plays: number; t: Messages }) {
  return (
    <span className="wrapped-summary__metric">
      <span className="wrapped-summary__metric-main">
        <span className="wrapped-summary__row-value">{minutes}</span>
        <span className="wrapped-summary__row-unit">{t.wrapped.minutesLabel}</span>
      </span>
      <small className="wrapped-summary__row-sub">{t.wrapped.playsCount({ count: plays })}</small>
    </span>
  );
}

function SummaryTrackRows({ items, t }: { items: WrappedTrackStat[]; t: Messages }) {
  return (
    <ol className="wrapped-summary__rows">
      {items.map((item, index) => (
        <li key={item.id}>
          <span className="wrapped-summary__index">{index + 1}</span>
          <Cover src={item.cover} alt={item.title} className="wrapped-summary__row-cover" />
          <span className="wrapped-summary__row-copy">
            <strong>{item.title}</strong>
            <small>{item.artist}</small>
          </span>
          <SummaryMetric minutes={item.minutes} plays={item.plays} t={t} />
        </li>
      ))}
    </ol>
  );
}

function SummarySlide(props: SlideProps) {
  const { stats, t } = props;
  const cover = stats.topArtists[0]?.cover || stats.topTracks[0]?.cover;
  return (
    <SlideShell {...props}>
      <div className="wrapped-summary">
        <WrappedBrand year={stats.year} t={t} />
        <h2 className="wrapped-title">{t.wrapped.summaryTitle({ year: stats.year })}</h2>
        <div className="wrapped-summary__hero">
          <Cover src={cover} alt={stats.topArtists[0]?.name ?? ""} className="wrapped-summary__cover" />
          <div className="wrapped-summary__hero-copy">
            <span>{t.wrapped.summaryMinutes}</span>
            <strong>{stats.totalMinutes}</strong>
            <span>{t.wrapped.summaryGenre}</span>
            <b>{stats.topGenre ?? t.wrapped.mixedGenre}</b>
          </div>
        </div>
        <div className="wrapped-summary__columns">
          <section>
            <h3>{t.wrapped.summaryArtists}</h3>
            <ol className="wrapped-summary__rows wrapped-summary__rows--artists">
              {stats.topArtists.map((artist, index) => (
                <li key={artist.name}>
                  <span className="wrapped-summary__index">{index + 1}</span>
                  <Cover src={artist.cover} alt={artist.name} className="wrapped-summary__row-cover wrapped-summary__row-cover--artist" />
                  <span className="wrapped-summary__row-copy">
                    <strong>{artist.name}</strong>
                    <small>{artist.topTrack?.title ?? t.wrapped.summaryArtists}</small>
                  </span>
                  <SummaryMetric minutes={artist.minutes} plays={artist.plays} t={t} />
                </li>
              ))}
            </ol>
          </section>
          <section>
            <h3>{t.wrapped.summarySongs}</h3>
            <SummaryTrackRows items={stats.topTracks} t={t} />
          </section>
        </div>
      </div>
    </SlideShell>
  );
}

export function WrappedSlide(props: SlideProps) {
  if (props.index === 0) return <IntroSlide {...props} />;
  if (props.index === 1) return <AgeSlide {...props} />;
  if (props.index === 2) return <ArtistSlide {...props} />;
  if (props.index === 3) return <PersonaSlide {...props} />;
  if (props.index === 4) return <Top3Slide {...props} />;
  if (props.index === 6 && props.audioTwin) {
    return (
      <AudioTwinSlide
        index={props.index}
        active={props.active}
        result={props.audioTwin}
        t={props.t}
        onPreview={props.onGiftPreview}
      />
    );
  }
  return <SummarySlide {...props} />;
}

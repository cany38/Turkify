"""Joins a video-only and an audio-only fragmented MP4 into one plain MP4.

YouTube serves the picture and the sound as two DASH files: `moov` with empty
sample tables, then `moof`+`mdat` pairs. Nothing is decoded here. The sample
tables are rebuilt from the fragments and the payload is copied as it is, so
the cost is the file copy. The phone's MediaMuxer does the same job one sample
at a time through the media service and needs minutes for a long video.

`moov` goes in front of `mdat`, so a player starts without reading the end.
"""

import struct
from itertools import groupby
from pathlib import Path
from typing import Any, BinaryIO, Callable, Iterator

MOVIE_TIMESCALE = 1000
COPY_BLOCK = 4 * 1024 * 1024
IDENTITY_MATRIX = struct.pack(">9I", 0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)

TFHD_BASE_DATA_OFFSET = 0x1
TFHD_DESCRIPTION_INDEX = 0x2
TFHD_DEFAULT_DURATION = 0x8
TFHD_DEFAULT_SIZE = 0x10
TFHD_DEFAULT_FLAGS = 0x20
TRUN_DATA_OFFSET = 0x1
TRUN_FIRST_FLAGS = 0x4
TRUN_DURATION = 0x100
TRUN_SIZE = 0x200
TRUN_FLAGS = 0x400
TRUN_CTS = 0x800
SAMPLE_IS_NON_SYNC = 0x10000


class Mp4Error(ValueError):
    """The file is not something this module can join."""


def _boxes(data: bytes, start: int, end: int) -> Iterator[tuple[bytes, int, int]]:
    """(type, payload start, box end) of every box in `data[start:end]`."""
    position = start
    while position + 8 <= end:
        size, kind = struct.unpack_from(">I4s", data, position)
        header = 8
        if size == 1:
            size = struct.unpack_from(">Q", data, position + 8)[0]
            header = 16
        elif size == 0:
            size = end - position
        if size < header or position + size > end:
            raise Mp4Error("Bozuk MP4 kutusu.")
        yield kind, position + header, position + size
        position += size


def _find(data: bytes, start: int, end: int, *path: bytes) -> tuple[int, int] | None:
    """Payload range of the first box at `path`, None when it is missing."""
    for kind, payload, stop in _boxes(data, start, end):
        if kind == path[0]:
            return (payload, stop) if len(path) == 1 else _find(data, payload, stop, *path[1:])
    return None


def _top_level(stream: BinaryIO, size: int) -> Iterator[tuple[bytes, int, int, int]]:
    """(type, box start, payload start, box end) of every top-level box."""
    position = 0
    while position + 8 <= size:
        stream.seek(position)
        head = stream.read(16)
        box_size, kind = struct.unpack_from(">I4s", head, 0)
        header = 8
        if box_size == 1:
            box_size = struct.unpack_from(">Q", head, 8)[0]
            header = 16
        elif box_size == 0:
            box_size = size - position
        if box_size < header or position + box_size > size:
            raise Mp4Error("Bozuk MP4 kutusu.")
        yield kind, position, position + header, position + box_size
        position += box_size


def is_fragmented(path: Path) -> bool:
    """True for a DASH style file: a `moof` follows the `moov`."""
    try:
        size = path.stat().st_size
        with path.open("rb") as stream:
            for kind, _, _, _ in _top_level(stream, size):
                if kind == b"moof":
                    return True
                if kind == b"mdat":
                    return False
    except (OSError, Mp4Error, struct.error):
        return False
    return False


class _Track:
    """One track's samples, read from every fragment of its file."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.handler = b""
        self.timescale = 0
        self.language = b"\x55\xc4"
        self.width = 0
        self.height = 0
        self.stsd = b""
        self.default_duration = 0
        self.default_size = 0
        self.default_flags = 0
        self.sizes: list[int] = []
        self.durations: list[int] = []
        self.offsets: list[int] = []
        self.has_offsets = False
        self.sync: list[int] = []
        self.all_sync = True
        # (file offset, sample count, byte length, start in media time)
        self.chunks: list[tuple[int, int, int, int]] = []
        self.start = -1
        self.clock = 0

    @property
    def duration(self) -> int:
        return sum(self.durations)

    def read(self) -> None:
        size = self.path.stat().st_size
        with self.path.open("rb") as stream:
            seen_moov = False
            for kind, begin, payload, end in _top_level(stream, size):
                if kind == b"moov":
                    stream.seek(payload)
                    self._read_moov(stream.read(end - payload))
                    seen_moov = True
                elif kind == b"moof":
                    if not seen_moov:
                        raise Mp4Error("moov kutusu yok.")
                    stream.seek(payload)
                    self._read_moof(stream.read(end - payload), begin)
        if not self.sizes:
            raise Mp4Error("Akışta örnek yok.")

    def _read_moov(self, moov: bytes) -> None:
        trak = _find(moov, 0, len(moov), b"trak")
        if trak is None:
            raise Mp4Error("İz bulunamadı.")
        tkhd = _find(moov, *trak, b"tkhd")
        mdhd = _find(moov, *trak, b"mdia", b"mdhd")
        hdlr = _find(moov, *trak, b"mdia", b"hdlr")
        stbl = _find(moov, *trak, b"mdia", b"minf", b"stbl")
        if tkhd is None or mdhd is None or hdlr is None or stbl is None:
            raise Mp4Error("İz başlığı eksik.")
        self.width, self.height = struct.unpack_from(">II", moov, tkhd[1] - 8)
        wide = moov[mdhd[0]] == 1
        self.timescale = struct.unpack_from(">I", moov, mdhd[0] + (20 if wide else 12))[0]
        language_at = mdhd[0] + (32 if wide else 20)
        self.language = moov[language_at:language_at + 2]
        self.handler = moov[hdlr[0] + 8:hdlr[0] + 12]
        for kind, payload, end in _boxes(moov, *stbl):
            if kind == b"stsd":
                self.stsd = moov[payload - 8:end]
        if not self.stsd or self.timescale <= 0:
            raise Mp4Error("Kodek bilgisi eksik.")
        trex = _find(moov, 0, len(moov), b"mvex", b"trex")
        if trex is not None:
            _, _, self.default_duration, self.default_size, self.default_flags = struct.unpack_from(
                ">5I", moov, trex[0] + 4
            )

    def _read_moof(self, moof: bytes, moof_start: int) -> None:
        for kind, payload, end in _boxes(moof, 0, len(moof)):
            if kind == b"traf":
                self._read_traf(moof, payload, end, moof_start)

    def _read_traf(self, moof: bytes, start: int, end: int, moof_start: int) -> None:
        base = moof_start
        duration = self.default_duration
        size = self.default_size
        flags = self.default_flags
        decode_time = self.clock
        next_data = -1
        for kind, payload, stop in _boxes(moof, start, end):
            if kind == b"tfhd":
                tf_flags = struct.unpack_from(">I", moof, payload)[0] & 0xFFFFFF
                at = payload + 8
                if tf_flags & TFHD_BASE_DATA_OFFSET:
                    base = struct.unpack_from(">Q", moof, at)[0]
                    at += 8
                if tf_flags & TFHD_DESCRIPTION_INDEX:
                    at += 4
                if tf_flags & TFHD_DEFAULT_DURATION:
                    duration = struct.unpack_from(">I", moof, at)[0]
                    at += 4
                if tf_flags & TFHD_DEFAULT_SIZE:
                    size = struct.unpack_from(">I", moof, at)[0]
                    at += 4
                if tf_flags & TFHD_DEFAULT_FLAGS:
                    flags = struct.unpack_from(">I", moof, at)[0]
            elif kind == b"tfdt":
                wide = moof[payload] == 1
                decode_time = struct.unpack_from(">Q" if wide else ">I", moof, payload + 4)[0]
            elif kind == b"trun":
                next_data, decode_time = self._read_trun(
                    moof, payload, base, next_data, decode_time, duration, size, flags
                )
        self.clock = decode_time

    def _read_trun(
        self,
        moof: bytes,
        payload: int,
        base: int,
        next_data: int,
        decode_time: int,
        default_duration: int,
        default_size: int,
        default_flags: int,
    ) -> tuple[int, int]:
        head = struct.unpack_from(">II", moof, payload)
        version = head[0] >> 24
        tr_flags = head[0] & 0xFFFFFF
        count = head[1]
        at = payload + 8
        data = next_data if next_data >= 0 else base
        if tr_flags & TRUN_DATA_OFFSET:
            data = base + struct.unpack_from(">i", moof, at)[0]
            at += 4
        first_flags = None
        if tr_flags & TRUN_FIRST_FLAGS:
            first_flags = struct.unpack_from(">I", moof, at)[0]
            at += 4
        if count == 0:
            return data, decode_time

        columns = [flag for flag in (TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_CTS) if tr_flags & flag]
        values = struct.unpack_from(f">{count * len(columns)}I", moof, at) if columns else ()
        width = len(columns)

        def column(flag: int) -> list[int] | None:
            return list(values[columns.index(flag)::width]) if flag in columns else None

        durations = column(TRUN_DURATION) or [default_duration] * count
        sizes = column(TRUN_SIZE) or [default_size] * count
        offsets = column(TRUN_CTS)
        if offsets is not None:
            if version:
                offsets = [value - 0x100000000 if value & 0x80000000 else value for value in offsets]
            if not self.has_offsets:
                # Earlier fragments carried none: those samples sit at zero.
                self.offsets = [0] * len(self.sizes)
                self.has_offsets = True
        elif self.has_offsets:
            offsets = [0] * count

        number = len(self.sizes) + 1
        sample_flags = column(TRUN_FLAGS)
        if sample_flags is not None:
            if first_flags is not None:
                sample_flags[0] = first_flags
            keys = [number + index for index, value in enumerate(sample_flags) if not value & SAMPLE_IS_NON_SYNC]
            self.sync.extend(keys)
            if len(keys) != count:
                self.all_sync = False
        else:
            if not (first_flags if first_flags is not None else default_flags) & SAMPLE_IS_NON_SYNC:
                self.sync.append(number)
            elif count:
                self.all_sync = False
            if default_flags & SAMPLE_IS_NON_SYNC:
                if count > 1:
                    self.all_sync = False
            else:
                self.sync.extend(range(number + 1, number + count))

        if self.start < 0:
            self.start = decode_time
        length = sum(sizes)
        self.chunks.append((data, count, length, decode_time))
        self.sizes.extend(sizes)
        self.durations.extend(durations)
        if offsets is not None:
            self.offsets.extend(offsets)
        return data + length, decode_time + sum(durations)


def _box(kind: bytes, *parts: bytes) -> bytes:
    body = b"".join(parts)
    return struct.pack(">I4s", len(body) + 8, kind) + body


def _full(kind: bytes, version: int, flags: int, *parts: bytes) -> bytes:
    return _box(kind, struct.pack(">I", (version << 24) | flags), *parts)


def _runs(values: list[int]) -> list[tuple[int, int]]:
    """(run length, value) pairs, the shape `stts` and `ctts` store."""
    return [(sum(1 for _ in group), value) for value, group in groupby(values)]


def _table(pairs: list[tuple[int, int]], signed: bool = False) -> bytes:
    flat = [item for pair in pairs for item in pair]
    layout = ("Ii" if signed else "II") * len(pairs)
    return struct.pack(">I", len(pairs)) + struct.pack(">" + layout, *flat)


def _movie_time(track: _Track, value: int) -> int:
    return (value * MOVIE_TIMESCALE + track.timescale // 2) // track.timescale


def _stbl(track: _Track, chunk_offsets: list[int]) -> bytes:
    parts = [track.stsd, _full(b"stts", 0, 0, _table(_runs(track.durations)))]
    if track.has_offsets and any(track.offsets):
        negative = min(track.offsets) < 0
        parts.append(_full(b"ctts", 1 if negative else 0, 0, _table(_runs(track.offsets), negative)))
    if not track.all_sync:
        parts.append(_full(b"stss", 0, 0, struct.pack(f">I{len(track.sync)}I", len(track.sync), *track.sync)))
    entries = []
    previous = -1
    for index, (_, count, _, _) in enumerate(track.chunks):
        if count != previous:
            entries.append((index + 1, count, 1))
            previous = count
    parts.append(
        _full(
            b"stsc",
            0,
            0,
            struct.pack(">I", len(entries)),
            *(struct.pack(">III", *entry) for entry in entries),
        )
    )
    parts.append(_full(b"stsz", 0, 0, struct.pack(f">II{len(track.sizes)}I", 0, len(track.sizes), *track.sizes)))
    parts.append(_full(b"co64", 0, 0, struct.pack(f">I{len(chunk_offsets)}Q", len(chunk_offsets), *chunk_offsets)))
    return _box(b"stbl", *parts)


def _trak(track: _Track, track_id: int, chunk_offsets: list[int]) -> bytes:
    video = track.handler == b"vide"
    media_duration = track.duration
    shown = _movie_time(track, media_duration)
    tkhd = _full(
        b"tkhd",
        0,
        3,
        struct.pack(">IIIII", 0, 0, track_id, 0, shown),
        bytes(8),
        struct.pack(">HHHH", 0, 0, 0 if video else 0x0100, 0),
        IDENTITY_MATRIX,
        struct.pack(">II", track.width, track.height),
    )
    # The first frame is shown at its composition time; without this edit a
    # picture with B-frames starts that much after the sound.
    lead = track.offsets[0] if track.has_offsets and track.offsets and track.offsets[0] > 0 else 0
    edits = []
    if track.start > 0:
        edits.append((_movie_time(track, track.start), -1))
    if lead or edits:
        edits.append((shown, lead))
    edts = b""
    if edits:
        edts = _box(
            b"edts",
            _full(
                b"elst",
                0,
                0,
                struct.pack(">I", len(edits)),
                *(struct.pack(">IiHH", length, media_time, 1, 0) for length, media_time in edits),
            ),
        )
    if media_duration > 0xFFFFFFFF:
        mdhd = _full(b"mdhd", 1, 0, struct.pack(">QQIQ", 0, 0, track.timescale, media_duration), track.language, bytes(2))
    else:
        mdhd = _full(b"mdhd", 0, 0, struct.pack(">IIII", 0, 0, track.timescale, media_duration), track.language, bytes(2))
    hdlr = _full(b"hdlr", 0, 0, bytes(4), track.handler, bytes(12), b"VideoHandler\x00" if video else b"SoundHandler\x00")
    header = _full(b"vmhd", 0, 1, bytes(8)) if video else _full(b"smhd", 0, 0, bytes(4))
    dinf = _box(b"dinf", _full(b"dref", 0, 0, struct.pack(">I", 1), _full(b"url ", 0, 1)))
    minf = _box(b"minf", header, dinf, _stbl(track, chunk_offsets))
    return _box(b"trak", tkhd, edts, _box(b"mdia", mdhd, hdlr, minf))


def _moov(tracks: list[_Track], offsets: list[list[int]]) -> bytes:
    duration = max(_movie_time(track, track.duration + max(track.start, 0)) for track in tracks)
    mvhd = _full(
        b"mvhd",
        0,
        0,
        struct.pack(">IIIIIH", 0, 0, MOVIE_TIMESCALE, duration, 0x10000, 0x0100),
        bytes(10),
        IDENTITY_MATRIX,
        bytes(24),
        struct.pack(">I", len(tracks) + 1),
    )
    traks = [_trak(track, index + 1, offsets[index]) for index, track in enumerate(tracks)]
    return _box(b"moov", mvhd, *traks)


def merge(
    video: Path,
    audio: Path,
    output: Path,
    on_progress: Callable[[float], Any] | None = None,
) -> None:
    """Writes `output` from the two fragmented files; `on_progress` gets 0..1.

    `on_progress` may raise to stop the work; the half-written file is removed.
    """
    tracks = [_Track(video), _Track(audio)]
    for track in tracks:
        track.read()
    if tracks[0].handler != b"vide" or tracks[1].handler != b"soun":
        raise Mp4Error("Görüntü ya da ses izi beklenen türde değil.")

    # One fragment is one chunk, laid down in the order it is played.
    order = sorted(
        ((start / track.timescale, index, position) for index, track in enumerate(tracks)
         for position, (_, _, _, start) in enumerate(track.chunks)),
    )
    ftyp = _box(b"ftyp", b"isom", struct.pack(">I", 0x200), b"isomiso2avc1mp41")
    placeholder = [[0] * len(track.chunks) for track in tracks]
    data_start = len(ftyp) + len(_moov(tracks, placeholder)) + 16
    offsets: list[list[int]] = [[], []]
    position = data_start
    for _, index, chunk in order:
        offsets[index].append(position)
        position += tracks[index].chunks[chunk][2]
    total = position - data_start
    moov = _moov(tracks, offsets)

    block = bytearray(COPY_BLOCK)
    view = memoryview(block)
    written = 0
    try:
        with output.open("wb") as target, video.open("rb") as picture, audio.open("rb") as sound:
            sources = (picture, sound)
            target.write(ftyp)
            target.write(moov)
            target.write(struct.pack(">I4sQ", 1, b"mdat", total + 16))
            for _, index, chunk in order:
                source = sources[index]
                start, _, remaining, _ = tracks[index].chunks[chunk]
                source.seek(start)
                while remaining > 0:
                    got = source.readinto(view[:min(COPY_BLOCK, remaining)])
                    if not got:
                        raise Mp4Error("Akış dosyası beklenenden kısa.")
                    target.write(view[:got])
                    remaining -= got
                    written += got
                if on_progress is not None:
                    on_progress(written / total if total else 1.0)
    except BaseException:
        output.unlink(missing_ok=True)
        raise

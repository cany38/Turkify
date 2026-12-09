# Turkify yt-dlp worker, started as: python -u -c <source> <role>
# One JSON request per stdin line, one JSON reply per stdout line.
# Progress lines carry the request id and event=progress. Exits when stdin closes.
import copy
import json
import os
import sys

# yt-dlp and the helpers it spawns print progress without a trailing newline,
# which glues the next reply onto that noise. The protocol keeps the original
# stdin and stdout; everything else is sent to stderr.
REQUESTS = os.fdopen(os.dup(0), 'rb')
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
PROTOCOL = os.fdopen(os.dup(1), 'wb')
os.dup2(2, 1)


def emit(message):
    line = json.dumps(message, ensure_ascii=True, separators=(',', ':'), default=str) + chr(10)
    PROTOCOL.write(line.encode('ascii'))
    PROTOCOL.flush()


try:
    import yt_dlp
except Exception as error:
    emit({'event': 'fatal', 'message': 'yt_dlp import failed: %s' % error})
    sys.exit(1)

ROLE = sys.argv[1] if len(sys.argv) > 1 else 'interactive'
PROBE_FIELDS = ('acodec', 'abr', 'tbr', 'ext', 'asr', 'filesize', 'filesize_approx', 'duration')
DROP_INFO_KEYS = ('subtitles', 'automatic_captions', 'thumbnails', 'comments', 'heatmap', 'storyboards')
DROP_RESELECT_KEYS = ('requested_formats', 'requested_downloads', '_filename', 'filename', 'filepath')
SESSION_LIMIT = 4
SESSIONS = {}
CURRENT_ID = [None]


def options_for(params, extra=None):
    options = {
        'quiet': True,
        'no_warnings': True,
        'noplaylist': True,
        'socket_timeout': 20,
        'retries': 2,
        'fragment_retries': 2,
    }
    if params.get('denoPath'):
        options['js_runtimes'] = {'deno': {'path': params['denoPath']}}
    if params.get('fallback'):
        options['extractor_args'] = {'youtube': {'player_client': ['web_embedded']}}
    cookies = params.get('cookiesPath')
    if cookies and os.path.isfile(cookies):
        options['cookiefile'] = cookies
    if extra:
        options.update(extra)
    return options


def session_for(params):
    cookies = params.get('cookiesPath')
    stamp = os.path.getmtime(cookies) if cookies and os.path.isfile(cookies) else 0
    key = (cookies, stamp, params.get('denoPath'), bool(params.get('fallback')))
    ydl = SESSIONS.get(key)
    if ydl is None:
        if len(SESSIONS) >= SESSION_LIMIT:
            SESSIONS.clear()
        ydl = yt_dlp.YoutubeDL(options_for(params))
        SESSIONS[key] = ydl
    return ydl


def slim_info(info):
    out = {key: value for key, value in info.items() if key not in DROP_INFO_KEYS}
    if out.get('formats'):
        out['formats'] = [
            item for item in out['formats']
            if item.get('format_note') != 'storyboard' and item.get('ext') != 'mhtml'
        ]
    return out


def reselect_copy(info):
    kept = {key: value for key, value in info.items() if key not in DROP_RESELECT_KEYS}
    return copy.deepcopy(kept)


def picked(result):
    return result.get('requested_formats') or [result]


def probe_line(fmt, top):
    cells = []
    for key in PROBE_FIELDS:
        value = fmt.get(key)
        if value is None and key == 'duration':
            value = top.get('duration')
        cells.append('NA' if value is None else str(value))
    return '|'.join(cells)


def stream_out(fmt):
    return {
        'url': fmt.get('url'),
        'ext': fmt.get('ext'),
        'formatId': fmt.get('format_id'),
        'acodec': fmt.get('acodec'),
        'vcodec': fmt.get('vcodec'),
        'height': fmt.get('height'),
        'protocol': fmt.get('protocol'),
        'httpHeaders': fmt.get('http_headers') or {},
    }


def choose(info, selector, params):
    with yt_dlp.YoutubeDL(options_for(params, {'format': selector})) as ydl:
        return picked(ydl.process_ie_result(reselect_copy(info), download=False))


def safe_probe_line(info, selector, params):
    try:
        chosen = choose(info, selector, params)
    except Exception:
        return None
    return probe_line(chosen[0], info) if chosen else None


def safe_stream(info, selector, params):
    try:
        chosen = choose(info, selector, params)
    except Exception as error:
        return {'error': str(error)[:2000]}
    if not chosen or not chosen[0].get('url'):
        return {'error': 'requested format is not available'}
    return stream_out(chosen[0])


def progress_hook(event):
    if event.get('status') != 'downloading':
        return
    total = event.get('total_bytes') or event.get('total_bytes_estimate')
    if not total:
        return
    done = event.get('downloaded_bytes') or 0
    percent = round(min(done * 100.0 / total, 100.0), 1)
    emit({'id': CURRENT_ID[0], 'event': 'progress', 'percent': percent})


def download_options(params, template):
    extra = {
        'format': params['formatSelector'],
        'outtmpl': {'default': template},
        'progress_hooks': [progress_hook],
    }
    if params.get('embedMetadata'):
        extra['postprocessors'] = [{'key': 'FFmpegMetadata', 'add_metadata': True}]
    if params.get('mergeOutputFormat'):
        extra['merge_output_format'] = params['mergeOutputFormat']
    if params.get('ffmpegDir'):
        extra['ffmpeg_location'] = params['ffmpegDir']
    return options_for(params, extra)


def output_path(ydl, result):
    if not result:
        return None
    if result.get('filepath'):
        return result['filepath']
    for item in result.get('requested_downloads') or []:
        if item.get('filepath'):
            return item['filepath']
    return result.get('_filename') or ydl.prepare_filename(result)


def single_entry(ydl, raw):
    if not raw:
        raise yt_dlp.utils.DownloadError('yt-dlp returned no media info')
    if raw.get('_type') not in ('playlist', 'multi_video'):
        return raw
    for entry in raw.get('entries') or []:
        if not entry:
            continue
        if entry.get('formats'):
            return entry
        url = entry.get('url') or ''
        if not url.startswith('http'):
            url = 'https://www.youtube.com/watch?v=%s' % entry.get('id')
        return ydl.extract_info(url, download=False)
    raise yt_dlp.utils.DownloadError('yt-dlp returned an empty result')


def op_ping(params):
    return {'ytDlpVersion': yt_dlp.version.__version__, 'role': ROLE, 'pid': os.getpid()}


def op_extract(params):
    ydl = session_for(params)
    info = single_entry(ydl, ydl.extract_info(params['target'], download=False))
    clean = slim_info(ydl.sanitize_info(info))
    probe_lines = {}
    for name, selector in (params.get('probeSelectors') or {}).items():
        probe_lines[name] = safe_probe_line(clean, selector, params)
    streams = {}
    for name, selector in (params.get('streamSelectors') or {}).items():
        streams[name] = safe_stream(clean, selector, params)
    return {'info': clean, 'probeLines': probe_lines, 'streams': streams}


def op_select(params):
    chosen = choose(params['info'], params['formatSelector'], params)
    if not chosen:
        return {'stream': None, 'probeLine': None}
    return {'stream': stream_out(chosen[0]), 'probeLine': probe_line(chosen[0], params['info'])}


def op_download(params):
    with yt_dlp.YoutubeDL(download_options(params, params['outputTemplate'])) as ydl:
        result = ydl.process_ie_result(reselect_copy(params['info']), download=True)
        path = output_path(ydl, result)
    return {'path': path, 'ext': (result or {}).get('ext')}


def op_download_direct(params):
    with yt_dlp.YoutubeDL(download_options(params, params['outputTemplate'])) as ydl:
        info = ydl.extract_info(params['target'], download=True)
        path = output_path(ydl, info)
    return {'path': path, 'ext': (info or {}).get('ext')}


def op_search_flat(params):
    count = max(1, min(int(params.get('count') or 5), 10))
    with yt_dlp.YoutubeDL(options_for(params, {'extract_flat': 'in_playlist'})) as ydl:
        info = ydl.extract_info('ytsearch%d:%s' % (count, params['query']), download=False)
    entries = []
    for entry in (info or {}).get('entries') or []:
        if entry and entry.get('id'):
            entries.append({
                'id': entry.get('id'),
                'title': entry.get('title'),
                'duration': entry.get('duration'),
                'uploader': entry.get('uploader') or entry.get('channel'),
            })
    return {'entries': entries}


def op_reset_session(params):
    SESSIONS.clear()
    return {'reset': True}


OPERATIONS = {
    'ping': op_ping,
    'extract': op_extract,
    'select': op_select,
    'download': op_download,
    'download_direct': op_download_direct,
    'search_flat': op_search_flat,
    'reset_session': op_reset_session,
}


def main():
    emit({'event': 'ready', 'role': ROLE})
    reader = REQUESTS
    while True:
        raw = reader.readline()
        if not raw:
            return 0
        text = raw.decode('utf-8', 'replace').strip()
        if not text:
            continue
        request_id = None
        try:
            request = json.loads(text)
            request_id = request.get('id')
            CURRENT_ID[0] = request_id
            method = request.get('method')
            if method == 'shutdown':
                emit({'id': request_id, 'ok': True, 'result': {}})
                return 0
            handler = OPERATIONS.get(method)
            if handler is None:
                raise ValueError('unknown method: %s' % method)
            result = handler(request.get('params') or {})
            emit({'id': request_id, 'ok': True, 'result': result})
        except Exception as error:
            emit({'id': request_id, 'ok': False, 'error': type(error).__name__, 'message': str(error)[:2000]})
        finally:
            CURRENT_ID[0] = None


if __name__ == '__main__':
    sys.exit(main())

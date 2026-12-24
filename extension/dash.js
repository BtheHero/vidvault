/*
 * Rewrites a DASH manifest as HLS playlists, which the media library reads.
 * Handles recorded videos with one period and separate or single files per quality.
 */
const seconds = (text) => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(text ?? '');
  return m ? (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0) : null;
};
const children = (el, name) => [...(el?.children ?? [])].filter((c) => c.localName === name);
const child = (el, name) => children(el, name)[0] ?? null;

/** Returns { master, files: Map of made-up name -> playlist text }. */
export function dashToHls(text, manifestUrl) {
  const mpd = new DOMParser().parseFromString(text, 'application/xml').documentElement;
  if (mpd.localName !== 'MPD') throw new Error('The stream’s description could not be read.');
  if (mpd.getAttribute('type') === 'dynamic') throw new Error('This is a live stream. Save it once it has ended.');
  const periods = children(mpd, 'Period');
  if (periods.length !== 1) throw new Error('This stream is made of several parts, which is not supported.');
  const [period] = periods;
  const total = seconds(period.getAttribute('duration')) ?? seconds(mpd.getAttribute('mediaPresentationDuration'));

  const options = children(period, 'AdaptationSet').flatMap((set) => children(set, 'Representation').map((rep) => {
    const attr = (name) => rep.getAttribute(name) ?? set.getAttribute(name);
    const mime = attr('mimeType') ?? '';
    return {
      set, rep, id: rep.getAttribute('id') ?? '', kind: (set.getAttribute('contentType') || mime).split('/')[0], codecs: attr('codecs') ?? '',
      bandwidth: Number(rep.getAttribute('bandwidth') ?? 0), width: Number(attr('width') ?? 0), height: Number(attr('height') ?? 0), locked: Boolean(child(set, 'ContentProtection') ?? child(rep, 'ContentProtection')),
      base: [mpd, period, set, rep].reduce((url, el) => new URL(child(el, 'BaseURL')?.textContent.trim() ?? '', url).href, manifestUrl),
    };
  }));
  const best = (kind) => options.filter((o) => o.kind === kind).sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
  const video = best('video');
  const audio = best('audio');
  if (!video) throw new Error('The stream has no picture.');
  if (video.locked || audio?.locked) throw new Error('This video is protected with DRM.');

  const files = new Map([['video.m3u8', playlist(video, total)]]);
  if (audio) files.set('audio.m3u8', playlist(audio, total));
  const codecs = [video.codecs, audio?.codecs].filter(Boolean).join(',');
  const master = ['#EXTM3U',
    audio && '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,URI="audio.m3u8"',
    `#EXT-X-STREAM-INF:BANDWIDTH=${video.bandwidth + (audio?.bandwidth ?? 0) || 1}${video.width ? `,RESOLUTION=${video.width}x${video.height}` : ''}${codecs ? `,CODECS="${codecs}"` : ''}${audio ? ',AUDIO="a"' : ''}`,
    'video.m3u8'].filter(Boolean).join('\n');
  return { master, files };
}

function playlist(option, total) {
  const { set, rep, base } = option;
  const pick = (name) => child(rep, name) ?? child(set, name) ?? child(set.parentNode, name);
  const attr = (el, name) => el.getAttribute(name) ?? child(set, el.localName)?.getAttribute(name) ?? child(set.parentNode, el.localName)?.getAttribute(name);
  const range = (text) => { const [a, b] = text.split('-').map(Number); return `${b - a + 1}@${a}`; };
  const lines = [];
  let init = null;

  const template = pick('SegmentTemplate');
  const list = pick('SegmentList');
  if (template) {
    const fill = (pattern, values) => pattern.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (_, name, width) => (name === '' ? '$' : String(values[name]).padStart(Number(width ?? 0), '0')));
    const common = { RepresentationID: option.id, Bandwidth: option.bandwidth };
    const scale = Number(attr(template, 'timescale') ?? 1);
    const pattern = attr(template, 'media');
    const first = Number(attr(template, 'startNumber') ?? 1);
    if (attr(template, 'initialization')) init = `URI="${new URL(fill(attr(template, 'initialization'), common), base)}"`;
    const add = (number, time, length) => lines.push(`#EXTINF:${length / scale},`, new URL(fill(pattern, { ...common, Number: number, Time: time }), base).href);
    const timeline = child(template, 'SegmentTimeline') ?? child(child(set, 'SegmentTemplate'), 'SegmentTimeline');
    if (timeline) {
      let time = 0;
      let number = first;
      const runs = children(timeline, 'S');
      runs.forEach((s, i) => {
        const length = Number(s.getAttribute('d'));
        time = Number(s.getAttribute('t') ?? time);
        let repeat = Number(s.getAttribute('r') ?? 0);
        if (repeat < 0) repeat = Math.ceil(((runs[i + 1] ? Number(runs[i + 1].getAttribute('t')) : total * scale + Number(attr(template, 'presentationTimeOffset') ?? 0)) - time) / length) - 1;
        for (let n = 0; n <= repeat; n++, time += length) add(number++, time, length);
      });
    } else {
      const length = Number(attr(template, 'duration'));
      for (let i = 0, count = Math.ceil((total * scale) / length - 0.001); i < count; i++) add(first + i, i * length, length);
    }
  } else if (list) {
    const start = child(list, 'Initialization');
    if (start) init = `URI="${new URL(start.getAttribute('sourceURL') ?? '', base)}"${start.getAttribute('range') ? `,BYTERANGE="${range(start.getAttribute('range'))}"` : ''}`;
    const length = Number(attr(list, 'duration') ?? 1) / Number(attr(list, 'timescale') ?? 1);
    for (const s of children(list, 'SegmentURL')) {
      lines.push(`#EXTINF:${length},`);
      if (s.getAttribute('mediaRange')) lines.push(`#EXT-X-BYTERANGE:${range(s.getAttribute('mediaRange'))}`);
      lines.push(new URL(s.getAttribute('media') ?? '', base).href);
    }
  } else {
    lines.push(`#EXTINF:${total ?? 1},`, base); // the whole quality is one ordinary file
  }
  const longest = Math.ceil(Math.max(1, ...lines.filter((l) => l.startsWith('#EXTINF')).map((l) => parseFloat(l.slice(8)))));
  return ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${longest}`, '#EXT-X-PLAYLIST-TYPE:VOD', init && `#EXT-X-MAP:${init}`, ...lines, '#EXT-X-ENDLIST'].filter(Boolean).join('\n');
}

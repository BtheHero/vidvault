import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, cleanTitle, findInPage, planCandidates, readManifest, visibleItems } from '../extension/detect.js';

test('classify tells whole videos from fragments and other files', () => {
  const kind = (o) => classify(o)?.kind ?? null;
  assert.equal(kind({ url: 'https://a.b/v.mp4?x=1', type: 'media', contentType: 'video/mp4', length: 5e6 }), 'direct');
  assert.equal(kind({ url: 'https://a.b/get?id=1', type: 'media', contentType: 'video/webm', contentRange: 'bytes 0-99/5000000', length: 100 }), 'direct');
  assert.equal(kind({ url: 'https://a.b/live/index.m3u8', type: 'xmlhttprequest', contentType: 'text/plain' }), 'stream');
  assert.equal(kind({ url: 'https://a.b/x', type: 'xmlhttprequest', contentType: 'application/dash+xml' }), 'stream');
  assert.equal(kind({ url: 'https://a.b/seg1.ts', type: 'xmlhttprequest', contentType: 'video/mp2t' }), null);
  assert.equal(kind({ url: 'https://a.b/seg1.m4s', type: 'xmlhttprequest', contentType: 'video/mp4' }), null);
  assert.equal(kind({ url: 'https://a.b/tiny.mp4', type: 'media', contentType: 'video/mp4', length: 5000 }), null);
  assert.equal(kind({ url: 'https://r1.googlevideo.com/videoplayback', type: 'xmlhttprequest', contentType: 'video/mp4' }), null);
  assert.equal(kind({ url: 'https://a.b/v.mp4', type: 'main_frame', contentType: 'text/html' }), null);
});

test('master playlists hide their variants, and DRM is spotted', () => {
  const { variants, drm } = readManifest('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="a/en.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720.m3u8?t=1\n', 'https://a.b/v/master.m3u8');
  assert.deepEqual([...variants], ['https://a.b/v/a/en.m3u8', 'https://a.b/v/720.m3u8?t=1']);
  assert.equal(drm, false);
  assert.ok(readManifest('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery"', 'https://a.b/').drm);
  assert.ok(!readManifest('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"', 'https://a.b/').drm);
  const items = [{ url: 'https://a.b/v/master.m3u8', kind: 'stream', variants, at: 1 }, { url: variants[1], kind: 'stream', at: 2 }, { url: 'https://a.b/part.mp4', kind: 'direct', weak: true, at: 3 }];
  assert.deepEqual([...visibleItems(items)].map((i) => i.url), ['https://a.b/v/master.m3u8']);
});

test('candidates are ordered from most to least certain', () => {
  const urls = (o) => planCandidates(o).map((c) => `${c.kind} ${c.url} ${c.length ?? '-'}`);
  assert.deepEqual(urls({ video: { src: 'https://cdn.com/v.mp4', frameUrl: 'https://s.com/w', duration: 9 }, items: [] }), ['direct https://cdn.com/v.mp4 -']);
  const items = [
    { kind: 'direct', url: 'https://ad.com/a.mp4', frameUrl: 'https://p.com/embed/1', at: 3 },
    { kind: 'stream', url: 'https://c.com/other.m3u8', frameUrl: 'https://s.com/w', at: 2 },
    { kind: 'stream', url: 'https://c.com/m.m3u8', frameUrl: 'https://p.com/embed/1', at: 1 },
  ];
  assert.deepEqual(urls({ video: { src: 'blob:x', frameUrl: 'https://p.com/embed/1', duration: 9 }, items }),
    ['stream https://c.com/m.m3u8 9', 'direct https://ad.com/a.mp4 9', 'stream https://c.com/other.m3u8 9']);
  assert.deepEqual(planCandidates({ video: null, items: [{ ...items[0], drm: true }] }), []);
  assert.equal(cleanTitle('(12) A song'), 'A song');
});

test('finds the video in a page behind a link', () => {
  const html = `<meta property="og:video" content="https://a.b/og.mp4?a=1&amp;b=2"><video><source src="/two.webm"></video>
    <script>x={"contentUrl":"https:\\/\\/a.b\\/three.mp4","hls":"https:\\/\\/a.b\\/four.m3u8?t=1"}</script><a href="https://a.b/page.html">no</a>`;
  assert.deepEqual(findInPage(html, 'https://a.b/watch').map((f) => f.url), ['https://a.b/og.mp4?a=1&b=2', 'https://a.b/three.mp4', 'https://a.b/two.webm', 'https://a.b/four.m3u8?t=1']);
});

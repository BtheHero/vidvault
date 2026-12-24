/*
 * Lets <video> play files that need a login or decryption. The player asks for play/<token>; this worker
 * passes each request to the page that made it, which fetches the bytes from Drive or MEGA. Answers are
 * short pieces, so nothing has to stay open and memory stays flat.
 */
'use strict';
const PREFIX = new URL('play/', self.registration.scope).href;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
// After a forced reload (Ctrl+F5) the page is without its worker, and asks for it.
self.addEventListener('message', (event) => { if (event.data === 'claim') event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  if (event.request.url.startsWith(PREFIX)) event.respondWith(answer(event));
});

function ask(client, message) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 60_000);
    port1.onmessage = ({ data }) => { clearTimeout(timer); resolve(data); };
    client.postMessage(message, [port2]);
  });
}

async function answer({ request, clientId }) {
  const client = await self.clients.get(clientId);
  if (!client) return new Response(null, { status: 404 });
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range') ?? 'bytes=0-');
  const token = request.url.slice(PREFIX.length);
  const reply = await ask(client, { type: 'read', token, start: Number(range?.[1] ?? 0), end: range?.[2] ? Number(range[2]) : null });
  if (!reply || reply.error) return new Response(null, { status: 502 });
  if (reply.outside) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${reply.size}` } });
  return new Response(reply.data, {
    status: 206,
    headers: {
      'Content-Type': reply.mime, 'Content-Length': String(reply.data.byteLength), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      'Content-Range': `bytes ${reply.start}-${reply.start + reply.data.byteLength - 1}/${reply.size}`,
    },
  });
}

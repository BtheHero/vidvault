'use strict';
/* globals browser */
const $ = (id) => document.getElementById(id);
const say = (text, bad) => { $('status').textContent = text; $('status').className = bad ? 'err' : 'soft'; };

browser.storage.local.get().then((s) => {
  $('server').value = s.server ?? '';
  $('key').value = s.key ?? '';
  $('showButton').checked = s.showButton ?? true;
});
$('showButton').onchange = () => browser.storage.local.set({ showButton: $('showButton').checked });

$('form').onsubmit = async (event) => {
  event.preventDefault();
  say('Checking…');
  const server = new URL($('server').value).origin;
  const key = $('key').value.trim();
  try {
    const res = await fetch(`${server}/api/ping`, { credentials: 'omit', headers: { Authorization: `Bearer ${key}` } });
    const data = await res.json().catch(() => ({}));
    if (data.app !== 'vidvault') throw new Error(data.error ?? 'There is no VidVault at that address.');
    await browser.storage.local.set({ server, key, showButton: $('showButton').checked });
    $('server').value = server;
    say('Connected. You can close this tab.');
  } catch (err) {
    say(err instanceof TypeError ? `Could not reach ${server}.` : err.message, true);
  }
};

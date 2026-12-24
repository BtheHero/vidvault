'use strict';
/* globals browser */
const $ = (id) => document.getElementById(id);

async function draw() {
  const { site, accounts = [], showButton = true } = await browser.storage.local.get();
  $('on').hidden = !site;
  $('off').hidden = Boolean(site);
  $('site').href = $('site').textContent = site ?? '';
  $('accounts').textContent = accounts.length ? `Saves to ${accounts.map((a) => a.name).join(', ')}.` : 'No storage is connected there yet.';
  $('showButton').checked = showButton;
}
$('showButton').onchange = () => browser.storage.local.set({ showButton: $('showButton').checked });
$('disconnect').onclick = () => browser.storage.local.remove(['site', 'accounts']);
browser.storage.onChanged.addListener(draw);
draw();

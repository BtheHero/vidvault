/* The small window that asks for a name before an image is saved. */
const $ = (id) => document.getElementById(id);
const id = location.hash.slice(1);
const ask = async (message) => {
  const { value, error } = await browser.runtime.sendMessage(message);
  if (error) throw new Error(error);
  return value;
};
const close = async () => browser.windows.remove((await browser.windows.getCurrent()).id);
const problem = (text) => { $('problem').textContent = text; $('problem').hidden = !text; };

$('cancel').onclick = close;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
$('form').onsubmit = async (e) => {
  e.preventDefault();
  $('save').disabled = true;
  problem('');
  try { await ask({ type: 'named', id, title: $('title').value }); await close(); } catch (err) { problem(err.message); $('save').disabled = false; }
};

try {
  const { title, blob, src } = await ask({ type: 'naming', id });
  $('title').value = title;
  $('title').focus();
  $('title').select();
  $('preview').onerror = () => { $('preview').hidden = true; }; // some sites only show images on their own pages
  $('preview').src = blob ? URL.createObjectURL(blob) : src;
} catch (err) { problem(err.message); $('save').disabled = true; }

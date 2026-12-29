/* Pictures: which files are one, how large they are, and a small version for the gallery. */

export const IMAGE_MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', heic: 'image/heic', bmp: 'image/bmp', svg: 'image/svg+xml' };
/** File names that belong to a picture. */
export const IMAGE_FILE = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/i;

/** The kind of picture, going by the contents and not the name: 'jpg', 'png' and so on, or null. */
export async function imageType(blob) {
  const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const text = String.fromCharCode(...bytes);
  if (text.startsWith('\xff\xd8\xff')) return 'jpg';
  if (text.startsWith('\x89PNG\r\n')) return 'png';
  if (/^GIF8[79]a/.test(text)) return 'gif';
  if (/^RIFF[^]{4}WEBP/.test(text)) return 'webp';
  if (text.slice(4, 8) === 'ftyp') {
    const brands = text.slice(8, Math.min(64, (bytes[2] << 8) + bytes[3]));
    return /avi[fs]/.test(brands) ? 'avif' : /hei[cxms]|hev[cx]|mif1|msf1/.test(brands) ? 'heic' : null; // other brands are videos
  }
  if (text.startsWith('BM') && bytes[14] >= 12 && !bytes[15] && !bytes[6]) return 'bmp';
  if (/^(\xef\xbb\xbf)?\s*(<\?xml[^>]*>\s*)?(<!--[^]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(text)) return 'svg';
  return null;
}

/** Details and a small JPEG. Without either when this browser cannot show the picture; it can still be stored. */
export async function readImage(blob, type) {
  const src = URL.createObjectURL(new Blob([blob], { type: IMAGE_MIME[type] }));
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    const [width, height] = [image.naturalWidth, image.naturalHeight];
    if (!width || !height) return { width: null, height: null, thumbnail: null };
    const scale = Math.min(type === 'svg' ? Infinity : 1, 480 / width, 960 / height);
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; // JPEG has no see-through parts
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { width, height, thumbnail: await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.82); }) };
  } catch { return { width: null, height: null, thumbnail: null }; } finally { URL.revokeObjectURL(src); }
}

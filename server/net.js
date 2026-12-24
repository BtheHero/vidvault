import dns from 'node:dns/promises';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(address, prefix, 'ipv6');

export function isPrivateAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) address = mapped[1];
  return blocked.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

const problem = (message) => Object.assign(new Error(message), { statusCode: 400 });

export function parseHttpUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw problem('That is not a valid web address.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw problem('Only http and https addresses can be saved.');
  return url;
}

/** Stops a web page from using the server to reach the machine's own network. */
export async function assertPublic(value, { allowPrivateUrls }) {
  const url = parseHttpUrl(value);
  if (allowPrivateUrls) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) addresses = [host];
  else {
    try { addresses = (await dns.lookup(host, { all: true })).map((a) => a.address); }
    catch { throw problem(`Could not find the site ${host}.`); }
  }
  if (addresses.some(isPrivateAddress)) {
    throw problem(`${host} is a private network address. Set ALLOW_PRIVATE_URLS=1 to allow this.`);
  }
  return url;
}

/* Cookies use the shape of chrome.cookies.Cookie. */

export function cookieHeader(url, cookies = []) {
  const { hostname, pathname, protocol } = new URL(url);
  return cookies.filter((c) => {
    const domain = c.domain.replace(/^\./, '');
    const hostOk = hostname === domain || (!c.hostOnly && hostname.endsWith(`.${domain}`));
    const pathOk = pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`);
    return hostOk && pathOk && (!c.secure || protocol === 'https:');
  }).map((c) => `${c.name}=${c.value}`).join('; ');
}

export function netscapeCookies(cookies = []) {
  const clean = (value) => String(value ?? '').replace(/[\t\r\n]/g, '');
  const lines = cookies.map((c) => {
    const domain = c.hostOnly ? clean(c.domain) : `.${clean(c.domain).replace(/^\./, '')}`;
    return [
      (c.httpOnly ? '#HttpOnly_' : '') + domain, c.hostOnly ? 'FALSE' : 'TRUE', clean(c.path) || '/',
      c.secure ? 'TRUE' : 'FALSE', Math.floor(c.expirationDate ?? 0), clean(c.name), clean(c.value),
    ].join('\t');
  });
  return `# Netscape HTTP Cookie File\n${lines.join('\n')}\n`;
}

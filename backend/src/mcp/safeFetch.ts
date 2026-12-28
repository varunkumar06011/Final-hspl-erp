/**
 * Downloads a file named by address, to upload it into the ERP. https only, public addresses only
 * (checked at connect time), with a size cap and a time limit.
 */
import { lookup, type LookupAddress } from 'dns';
import https from 'https';
import { BlockList, isIP, type LookupFunction } from 'net';

const blocked = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) {
  blocked.addSubnet(ip, bits, 'ipv4');
}
for (const [ip, bits] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) {
  blocked.addSubnet(ip, bits, 'ipv6');
}
export const isPublic = (address: string, family: number) => !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');

const safeLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, list) => {
    const found = list as LookupAddress[];
    const cb = callback as (e: Error | null, a?: unknown, f?: number) => void;
    if (err) return cb(err);
    if (!found.length || !found.every((a) => isPublic(a.address, a.family))) return cb(new Error('That address is not a public one.'));
    if (options.all) return cb(null, found);
    return cb(null, found[0]!.address, found[0]!.family);
  });
};

export function checkUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('That is not a web address.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Give an https address.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublic(host, isIP(host))) throw new Error('That address is not a public one.');
  return url;
}

export interface Downloaded { data: Buffer; name: string; type: string }

export function safeFetch(address: string, maxBytes = 10 * 1024 * 1024, redirects = 3): Promise<Downloaded> {
  return new Promise((resolve, reject) => {
    const url = checkUrl(address);
    const req = https.get(url, { lookup: safeLookup, signal: AbortSignal.timeout(30_000) }, (res) => {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (!redirects) return reject(new Error('The file address redirects too many times.'));
        return safeFetch(new URL(res.headers.location, url).href, maxBytes, redirects - 1).then(resolve, reject);
      }
      if (status !== 200) {
        res.resume();
        return reject(new Error(`The file address answered ${status}.`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) return void req.destroy(new Error(`The file is bigger than ${Math.round(maxBytes / 1048576)} MB.`));
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve({
        data: Buffer.concat(chunks),
        name: decodeURIComponent(url.pathname.split('/').pop() || 'file'),
        type: String(res.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!,
      }));
    });
    req.on('error', reject);
  });
}

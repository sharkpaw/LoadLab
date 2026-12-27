import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { config } from './config.js';
import { HttpError } from './errors.js';

/**
 * Where webhooks may go. The address is entered by a user but requested by this server, which can reach things the
 * user cannot (databases, cloud metadata, other containers). So: HTTPS to public addresses only. Hosts listed in
 * WEBHOOK_PRIVATE_HOSTS by the operator may also be private and use HTTP.
 */
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
// inside 2000::/3: Teredo and other special use, documentation, 6to4 (which can carry a private IPv4 address)
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
// cloud metadata services live here; no exception for listed hosts
const linkLocal = new net.BlockList();
linkLocal.addSubnet('169.254.0.0', 16, 'ipv4');
linkLocal.addSubnet('fe80::', 10, 'ipv6');
linkLocal.addAddress('fd00:ec2::254', 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function isLinkLocal(address: string): boolean {
  // an IPv4 address written as IPv6
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;
  return linkLocal.check(mapped, net.isIP(mapped) === 4 ? 'ipv4' : 'ipv6');
}

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address);

/** Checks a webhook address and returns the IP addresses it may be sent to. */
export async function checkWebhookUrl(raw: string, resolve: Resolve = resolveHost, privateHosts: string[] = config.webhookPrivateHosts): Promise<{ url: URL; addresses: string[] }> {
  const refuse = (why: string): never => {
    throw new HttpError(400, `Webhook address refused: ${why}`);
  };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse('not a valid URL');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const listed = privateHosts.includes(host);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && listed)) refuse('it must use https');
  if (url.username || url.password) refuse('it must not contain a user name or password');
  const addresses = net.isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (!addresses.length) refuse(`${host} cannot be resolved`);
  if (addresses.some((a) => isLinkLocal(a) || (!listed && !isPublicAddress(a)))) refuse(`${host} is not a public address`);
  return { url, addresses };
}

/**
 * Sends a POST and returns the status code. The connection goes to the address that was just checked, so a DNS answer
 * that changes in between cannot redirect it. Redirects are not followed and the response body is not read.
 */
export async function postWebhook(raw: string, body: string, headers: Record<string, string>, timeoutMs = 10_000): Promise<number> {
  const { url, addresses } = await checkWebhookUrl(raw);
  const address = addresses[0];
  const family = net.isIP(address);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
        agent: false,
        lookup: (_host, options, callback) => {
          if (options.all) (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family }]);
          else callback(null, address, family);
        },
      },
      (res) => {
        clearTimeout(timer);
        resolve(res.statusCode ?? 0);
        res.destroy();
      },
    );
    const timer = setTimeout(() => {
      reject(new Error(`no answer within ${timeoutMs / 1000} s`));
      req.destroy();
    }, timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}

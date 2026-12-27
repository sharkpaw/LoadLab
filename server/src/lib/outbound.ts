import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isLinkLocal, isPublicAddress } from './addresses.js';
import { config } from './config.js';
import { HttpError } from './errors.js';

export { isPublicAddress };

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address);

/**
 * Where webhooks may go. The address is entered by a user but requested by this server, which can reach things the
 * user cannot (databases, cloud metadata, other containers). So: HTTPS to public addresses only. Hosts listed in
 * WEBHOOK_PRIVATE_HOSTS by the operator may also be private and use HTTP.
 * Returns the IP addresses it may be sent to.
 */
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

import dns from 'node:dns/promises';
import net from 'node:net';
import { isLinkLocal, isPublicAddress, privateRanges } from '../lib/addresses.js';
import type { RunnerConfig } from '../lib/compiler.js';
import { hostOf, unapproved } from '../lib/hosts.js';
import { type ApprovedHost, ApprovedHostSchema, isSignedBy, type Job, JobSchema, PROTOCOL } from './protocol.js';

// What this machine accepts. LoadLab checks the same things before it sends a test; the owner of the machine does not
// have to rely on that.

export class Refused extends Error {
  /** `hosts`: what the owner would have to approve. `runId`: the run to report it to, once the signature was checked. */
  constructor(message: string, public hosts: ApprovedHost[] = [], public runId?: string) {
    super(message);
  }
}

/** Accepts a job only if the paired LoadLab signed it for this machine and for this very request. */
export function openJob(job: { payload: string; signature: string }, expect: { publicKey: string; testServerId: string; nonce: string; scripts: string }): Job {
  if (!isSignedBy(job.payload, job.signature, expect.publicKey)) throw new Refused('The test is not signed by the LoadLab this machine was connected to');
  const raw = JSON.parse(job.payload);
  if (raw.testServerId !== expect.testServerId || raw.nonce !== expect.nonce) throw new Refused('The test was meant for another machine or request');
  const refuse = (why: string): never => {
    throw new Refused(why, [], raw.runId);
  };
  if (raw.protocol !== PROTOCOL || raw.scripts !== expect.scripts) refuse('LoadLab has another version; update the test server');
  const parsed = JobSchema.safeParse(raw);
  if (!parsed.success) return refuse(`The test has a part that is not allowed here: ${parsed.error.issues[0].path.join('.')} (${parsed.error.issues[0].message})`);
  const j = parsed.data as unknown as Job;
  if (j.config.meta.shards !== j.shards || j.shard >= j.shards) refuse('The share of the test does not add up');
  return j;
}

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address);
const plain = (host: string) => host.replace(/^\[|\]$/g, '');

/**
 * Checks the hosts of a test against what the owner approved, and returns the k6 option that blocks every private
 * address except those of approved private hosts.
 */
export async function guardHosts(cfg: Pick<RunnerConfig, 'allowedHosts' | 'targets' | 'baseUrl'>, approved: ApprovedHost[], resolve: Resolve = resolveHost): Promise<{ blacklistIPs: string[] }> {
  const missing = unapproved(cfg.allowedHosts, approved);
  if (missing.length) throw new Refused(`These hosts are not approved on this machine: ${missing.join(', ')}`, missing.map((host) => ({ host, private: false })));
  const main = hostOf(cfg.baseUrl);
  const hosts = new Set([...cfg.allowedHosts, ...cfg.targets.map((t) => hostOf(t.baseUrl)!)].filter((h) => !h.startsWith('*.')));
  const privateApproved = approved.filter((a) => a.private && a.host !== '*');
  const allowed: string[] = [];
  const refused: string[] = [];
  await Promise.all(
    [...hosts].map(async (host) => {
      const addresses = net.isIP(plain(host)) ? [plain(host)] : await resolve(host).catch(() => []);
      if (!addresses.length && host === main) throw new Refused(`${host} cannot be found from this machine`);
      const inside = addresses.filter((a) => !isPublicAddress(a));
      if (!inside.length) return;
      if (inside.some(isLinkLocal)) throw new Refused(`${host} is a link-local address; tests may never reach those`);
      if (unapproved([host], privateApproved).length) refused.push(host);
      else allowed.push(...inside);
    }),
  );
  if (refused.length) throw new Refused(`These hosts are in a private network of this machine, which its owner has not opened for tests: ${refused.join(', ')}`, refused.map((host) => ({ host, private: true })));
  return { blacklistIPs: privateRanges(allowed) };
}

/** A host in a private network has to be approved as such, so the owner is asked the right question at once. */
export async function isPrivateHost(host: string, resolve: Resolve = resolveHost): Promise<boolean> {
  if (host.startsWith('*')) return false;
  const addresses = net.isIP(plain(host)) ? [plain(host)] : await resolve(host).catch(() => []);
  return addresses.some((a) => !isPublicAddress(a));
}

/** "shop.example.com, *.example.org" from an environment variable or a form. */
export function parseHosts(list: string, isPrivate: boolean): ApprovedHost[] {
  return list
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((raw) => {
      const r = ApprovedHostSchema.safeParse({ host: raw.toLowerCase(), private: isPrivate });
      if (!r.success) throw new Error(`"${raw}" is not a host name (examples: shop.example.com, *.example.com)`);
      return r.data;
    });
}

/** The host a request really goes to: "http://shop.example:80@other.example/" is other.example. The URL may hold templates. */
export function hostOf(url: string): string | null {
  const m = /^https?:\/\/(?:[^/?#]*@)?(\[[^\]/?#]*\]|[^/?#:]+)/i.exec(url);
  return m ? m[1].toLowerCase() : null;
}

export function siteHosts(site: { baseUrl: string; allowedHosts: string[] }): string[] {
  const set = new Set<string>();
  const h = hostOf(site.baseUrl);
  if (h) set.add(h);
  for (const a of site.allowedHosts ?? []) set.add(a.toLowerCase().trim());
  return [...set].filter(Boolean);
}

export function hostAllowed(host: string, allowed: string[]): boolean {
  host = host.toLowerCase();
  return allowed.some((a) => a === host || (a.startsWith('*.') && (host.endsWith(a.slice(1)) || host === a.slice(2))));
}

/**
 * Hosts of a test that the owner of a machine has not approved. `*` stands for all of them, `*.example.com` for a domain
 * with its subdomains.
 */
export function unapproved(hosts: string[], approved: { host: string }[]): string[] {
  return hosts.filter((h) => !approved.some((a) => a.host === '*' || a.host === h || (a.host.startsWith('*.') && (h.endsWith(a.host.slice(1)) || h === a.host.slice(2)))));
}

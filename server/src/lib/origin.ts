// A response time includes the network between the load generator and the site. The same site tested from a server next to
// it and from a laptop at home gives two different results, so such runs must not be read as "faster" or "slower".

interface Origin {
  kind: string;
  id: string | null;
  name: string;
}
interface Summary {
  origin?: Origin[];
  network?: { connectMs: number | null } | null;
  generator?: unknown;
  workers?: { workerId: string; saturated?: boolean }[];
}

// runs from before there were test servers
const placesOf = (s: Summary | null | undefined): Origin[] => s?.origin ?? [{ kind: 'loadlab', id: null, name: 'LoadLab' }];
const key = (o: Origin[]) => [...new Set(o.map((x) => x.id ?? ''))].sort().join();
const names = (o: Origin[]) => [...new Set(o.map((x) => x.name))].join(' + ');

/** "LoadLab / Office Mac" if two runs were not sent from the same places, otherwise null. */
export function differentPlaces(a: Summary | null | undefined, b: Summary | null | undefined): string | null {
  const [x, y] = [placesOf(a), placesOf(b)];
  return key(x) === key(y) ? null : `${names(x)} / ${names(y)}`;
}

export function comparisonWarnings(a: Summary | null | undefined, b: Summary | null | undefined): string[] {
  const out: string[] = [];
  const places = differentPlaces(a, b);
  if (places) out.push(`These tests were sent from different places (${places}). Response times include the network in between, so a difference does not have to come from the site.`);
  for (const [side, s] of [['A', a], ['B', b]] as const) {
    const slow = s?.workers?.filter((w) => w.saturated).map((w) => w.workerId);
    if (slow?.length) out.push(`The load generator of ${side} was at its limit (${slow.join(', ')}); its results may be worse than the site really is.`);
  }
  return out;
}

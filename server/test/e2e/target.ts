// Synthetic HTTP tenants sharing one process. Report its CPU and RSS and the filesystem's used bytes.
import { statfsSync } from 'node:fs';

let last = performance.now();
let cpu = process.cpuUsage();
// What arrived, for tests that check limits from the outside: GET /stats, GET /stats?reset
let seen: { at: number; method: string; path: string }[] = [];
function stats() {
  let peak = 0;
  for (let i = 0, from = 0; i < seen.length; i++) {
    while (seen[i].at - seen[from].at >= 1000) from++;
    peak = Math.max(peak, i - from + 1);
  }
  const writes = seen.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);
  return { total: seen.length, peakPerSecond: peak, writes: [...new Set(writes)] };
}

// A webhook receiver: POST /hook, and GET /hooks takes the oldest one away. /hook?fail answers 500 every other time.
const hooks: { headers: Record<string, string>; body: string }[] = [];
let failed = false;
let delay = 15;

Bun.serve({
  port: 8080,
  idleTimeout: 0,
  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    if (pathname === '/stats') {
      if (search === '?reset') seen = [];
      return Response.json(stats());
    }
    if (pathname === '/metrics') {
      const next = process.cpuUsage();
      const now = performance.now();
      const disk = statfsSync('/');
      const cpuCores = (next.user + next.system - cpu.user - cpu.system) / (1000 * (now - last));
      cpu = next;
      last = now;
      return Response.json({
        cpuCores, memoryBytes: process.memoryUsage().rss, diskBytes: (disk.blocks - disk.bfree) * disk.bsize,
      });
    }
    if (pathname === '/hook') {
      hooks.push({ headers: request.headers.toJSON(), body: await request.text() });
      if (search === '?redirect') return new Response('', { status: 302, headers: { location: '/hook' } });
      if (search === '?fail' && (failed = !failed)) return new Response('', { status: 500 });
      return new Response('thanks');
    }
    if (pathname === '/hooks') return Response.json(hooks.shift() ?? null);
    // GET /tunable takes as long as the last GET /tune?<ms> said
    if (pathname === '/tune') return Response.json((delay = Number(search.slice(1))));
    if (pathname === '/tunable') return Bun.sleep(delay).then(() => new Response('ok'));
    seen.push({ at: performance.now(), method: request.method, path: pathname });
    if (seen.length > 50_000) seen.splice(0, 10_000);
    if (pathname === '/broken') return new Response('', { status: 500 });
    if (pathname === '/hang') await Bun.sleep(100_000);
    if (pathname === '/login-elsewhere') return new Response('', { status: 307, headers: { location: '/orders' } });
    if (pathname.startsWith('/missing-')) return new Response('', { status: 404 });
    if (pathname.endsWith('/moved')) return new Response('', { status: 307, headers: { location: pathname.replace(/moved$/, 'record') } });
    if (pathname.endsWith('/away')) return new Response('', { status: 302, headers: { location: 'https://other.example.org/' } });
    const slow = pathname.startsWith('/slow/');
    await Bun.sleep(slow ? 190 : 15);
    const tenant = slow !== pathname.endsWith('/leak') ? 'blue' : 'green';
    return Response.json({ owner: 'canary-' + tenant, value: 'private-response-fixture' });
  },
});

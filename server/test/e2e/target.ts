// Synthetic HTTP tenants sharing one process. Report its CPU and RSS and the filesystem's used bytes.
import { statfsSync } from 'node:fs';

let last = performance.now();
let cpu = process.cpuUsage();
Bun.serve({
  port: 8080,
  async fetch(request) {
    const { pathname } = new URL(request.url);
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
    if (pathname.startsWith('/missing-')) return new Response('', { status: 404 });
    if (pathname.endsWith('/moved')) return new Response('', { status: 307, headers: { location: pathname.replace(/moved$/, 'record') } });
    if (pathname.endsWith('/away')) return new Response('', { status: 302, headers: { location: 'https://other.example.org/' } });
    const slow = pathname.startsWith('/slow/');
    await Bun.sleep(slow ? 190 : 15);
    const tenant = slow !== pathname.endsWith('/leak') ? 'blue' : 'green';
    return Response.json({ owner: 'canary-' + tenant, value: 'private-response-fixture' });
  },
});

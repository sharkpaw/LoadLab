import fs from 'node:fs';
import { hostAllowed, siteHosts } from '../lib/compiler.js';

export interface Reading {
  cpuCores?: number;
  memoryBytes?: number;
  diskBytes?: number;
  pgConnections?: number;
}

interface Counter { seconds: number; time: number }
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

// A single node, root filesystem or filtered container per endpoint.
export function parseProbe(text: string, time: number, previous?: Counter) {
  const reading: Reading = {};
  let counter: Counter | undefined;
  if (text.trimStart().startsWith('{')) {
    const data = JSON.parse(text);
    // Netdata allmetrics JSON. Require explicit units and a per-core count.
    const cores = Object.keys(data).filter((k) => /^cpu\.cpu\d+$/.test(k)).length;
    const idle = data['system.cpu']?.dimensions?.idle?.value;
    if (cores && valid(idle) && idle <= 100) reading.cpuCores = cores * (1 - idle / 100);
    for (const [name, key] of [['system.ram', 'memoryBytes'], ['disk_space._', 'diskBytes']] as const) {
      const chart = data[name];
      const used = chart?.dimensions?.used?.value;
      const unit = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(chart?.units);
      if (valid(used) && unit >= 0) reading[key] = used * 1024 ** unit;
    }
    for (const k of ['cpuCores', 'memoryBytes', 'diskBytes', 'pgConnections'] as const) {
      if (valid(data[k])) reading[k] = data[k];
    }
  } else {
    const values = new Map<string, number>();
    for (const line of text.split('\n')) {
      const m = /^(\w+)(\{.*\})?\s+(\S+)/.exec(line);
      if (!m) continue;
      const [, name, labels = '', raw] = m;
      const n = Number(raw);
      if (!valid(n)) continue;
      if (name === 'node_cpu_seconds_total' && /mode="(idle|iowait|guest|guest_nice)"/.test(labels)) continue;
      if (name.startsWith('node_filesystem_') && !labels.includes('mountpoint="/"')) continue;
      if (name.startsWith('container_') && /(?:^|[,{])id="\/"/.test(labels)) continue;
      values.set(name, (values.get(name) ?? 0) + n);
    }
    const get = (name: string) => values.get(name) ?? NaN;
    const seconds = values.get('node_cpu_seconds_total') ?? get('container_cpu_usage_seconds_total');
    if (valid(seconds)) {
      counter = { seconds, time };
      if (previous && time > previous.time && seconds >= previous.seconds) {
        reading.cpuCores = (seconds - previous.seconds) * 1000 / (time - previous.time);
      }
    } else reading.cpuCores = get('loadlab_cpu_cores');
    reading.memoryBytes = values.get('loadlab_memory_bytes') ?? values.get('container_memory_working_set_bytes')
      ?? get('node_memory_MemTotal_bytes') - get('node_memory_MemAvailable_bytes');
    reading.diskBytes = values.get('loadlab_disk_bytes') ?? values.get('container_fs_usage_bytes')
      ?? get('node_filesystem_size_bytes') - get('node_filesystem_free_bytes');
    reading.pgConnections = values.get('pg_stat_activity_count') ?? get('pg_stat_database_numbackends');
    for (const k of Object.keys(reading) as (keyof Reading)[]) if (!valid(reading[k])) delete reading[k];
  }
  return { reading, counter };
}

type ProbeSite = { id: string; baseUrl: string; allowedHosts: string[]; probeUrl: string };

export function probeHeaders(site: ProbeSite, allowed: string[], secrets: Record<string, { url: string; token: string }>) {
  const url = new URL(site.probeUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !/^(\?format=(json|prometheus))?$/.test(url.search) || url.hash ||
      !hostAllowed(url.hostname, siteHosts(site)) || !hostAllowed(url.hostname, allowed)) throw new Error('Invalid probe');
  const headers = new Headers();
  const secret = secrets[site.id];
  if (secret) {
    if (url.protocol !== 'https:' || secret.url !== site.probeUrl || !secret.token) throw new Error('Probe credentials mismatch');
    headers.set('Authorization', 'Bearer ' + secret.token);
  }
  return headers;
}

export class ResourceProbe {
  private counter?: Counter;
  private pending?: Promise<void>;
  private samples = new Map<number, Reading>();
  missed = 0;

  constructor(private site: ProbeSite, private allowed: string[]) {}

  sample(t: number) {
    if (this.pending) return;
    this.pending = this.read(t).catch(() => { this.missed++; }).finally(() => { this.pending = undefined; });
  }

  async finish() {
    await this.pending;
  }

  at(t: number) {
    return this.samples.get(t);
  }

  private async read(t: number) {
    const file = '/run/secrets/loadlab-probes';
    const headers = probeHeaders(this.site, this.allowed, fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
    const res = await fetch(this.site.probeUrl, { headers, redirect: 'error', signal: AbortSignal.timeout(950) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error('Probe unavailable');
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2_000_000) {
        await reader.cancel();
        throw new Error('Probe too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    const { reading, counter } = parseProbe(text + decoder.decode(), Date.now(), this.counter);
    this.counter = counter;
    if (Object.keys(reading).length) this.samples.set(t, reading);
    else this.missed++;
  }
}

export function resourceStats(rows: { resource?: Reading | null; rps: number }[]) {
  let cpu = 0, requests = 0, cpuSamples = 0;
  let peakMemoryBytes: number | null = null;
  let peakDiskBytes: number | null = null;
  for (const { resource: r, rps } of rows) {
    if (!r) continue;
    if (valid(r.cpuCores)) {
      cpu += r.cpuCores;
      requests += rps;
      cpuSamples++;
    }
    if (valid(r.memoryBytes)) peakMemoryBytes = Math.max(peakMemoryBytes ?? 0, r.memoryBytes);
    if (valid(r.diskBytes)) peakDiskBytes = Math.max(peakDiskBytes ?? 0, r.diskBytes);
  }
  return { cpuSamples, cpuSecondsPerRequest: requests ? cpu / requests : null, peakMemoryBytes, peakDiskBytes };
}

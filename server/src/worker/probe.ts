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
// `busy` is the used share of a machine whose number of cores the text does not tell (Netdata).
export function parseProbe(text: string, time: number, previous?: Counter) {
  const reading: Reading = {};
  let counter: Counter | undefined;
  let busy: number | undefined;
  if (text.trimStart().startsWith('{')) {
    const data = JSON.parse(text);
    // Netdata allmetrics JSON. Require explicit units.
    const cpu = data['system.cpu']?.dimensions;
    // waiting for the disk is no work for the CPU; node_exporter counters are read the same way below
    const unused = cpu?.idle?.value + (cpu?.iowait?.value ?? 0);
    if (valid(unused)) {
      busy = Math.max(0, 1 - unused / 100);
      // since version 2 there is one chart per core only if "per cpu core utilization" is turned on
      const cores = Object.keys(data).filter((k) => /^cpu\.cpu\d+$/.test(k)).length;
      if (cores) reading.cpuCores = cores * busy;
    }
    // version 1 wrote the root file system as "_"
    for (const [chart, key] of [[data['system.ram'], 'memoryBytes'], [data['disk_space./'] ?? data['disk_space._'], 'diskBytes']] as const) {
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
      if (name.startsWith('node_filesystem_') && (!labels.includes('mountpoint="/"') || labels.includes('fstype="rootfs"'))) continue;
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
  return { reading, counter, busy };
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
  private cores?: number;
  missed = 0;

  constructor(private site: ProbeSite, private allowed: string[]) {}

  sample(t: number) {
    // the endpoint has not answered the last request yet
    if (this.pending) {
      this.missed++;
      return;
    }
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
    const { reading, counter, busy } = parseProbe(await this.get(this.site.probeUrl, headers), Date.now(), this.counter);
    this.counter = counter;
    if (reading.cpuCores === undefined && busy !== undefined) {
      this.cores ??= await this.netdataCores(headers).catch(() => undefined);
      if (this.cores) reading.cpuCores = this.cores * busy;
    }
    if (Object.keys(reading).length) this.samples.set(t, reading);
    else this.missed++;
  }

  /** Netdata tells the number of cores at a second address of the same server. */
  private async netdataCores(headers: Headers): Promise<number | undefined> {
    const url = new URL(this.site.probeUrl);
    if (!url.pathname.endsWith('/allmetrics')) return undefined;
    url.pathname = url.pathname.replace(/allmetrics$/, 'info');
    url.search = '';
    const cores = Number(JSON.parse(await this.get(url.toString(), headers)).cores_total);
    return cores > 0 ? cores : undefined;
  }

  private async get(url: string, headers: Headers): Promise<string> {
    const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(950) });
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
    return text + decoder.decode();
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

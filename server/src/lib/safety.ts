import { isWrite, overridesMethod, writeAllowed } from '../../k6/safety.js';
import type { Hours, Safety, Step } from './schemas.js';

/** Every limit filled in; null means that this one is off. */
export type EffectiveSafety = Required<Safety>;

const OFF: EffectiveSafety = { maxRate: null, maxVus: null, maxDurationSec: null, hours: null, safeMethodsOnly: false, allowedWrites: [], stopErrorRate: null };

/** What a site marked as production gets unless a limit is set explicitly. Quiet hours differ per site, so they have no default. */
export const PRODUCTION_DEFAULTS: EffectiveSafety = { ...OFF, maxRate: 10, maxVus: 10, maxDurationSec: 600, safeMethodsOnly: true, stopErrorRate: 0.05 };

export function effectiveSafety(site: { production?: boolean; safety?: Safety }): EffectiveSafety {
  return { ...(site.production ? PRODUCTION_DEFAULTS : OFF), ...site.safety };
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const hoursLength = (h: Hours) => (minutes(h.end) - minutes(h.start) + 1440) % 1440;

/** Minutes until the window closes, or 0 if it is closed. A window over midnight belongs to the day it opens. */
export function minutesOpen(h: Hours, at = new Date()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: h.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((p) => [p.type, p.value]),
  );
  const sinceStart = (Number(parts.hour) * 60 + Number(parts.minute) - minutes(h.start) + 1440) % 1440;
  if (sinceStart >= hoursLength(h)) return 0;
  const today = WEEKDAYS.indexOf(parts.weekday) + 1;
  const openedYesterday = Number(parts.hour) * 60 + Number(parts.minute) < minutes(h.start);
  const day = openedYesterday ? (today === 1 ? 7 : today - 1) : today;
  if (h.days && !h.days.includes(day)) return 0;
  return hoursLength(h) - sinceStart;
}

const hoursText = (h: Hours) => `${h.start}-${h.end} ${h.timeZone}`;

/** Why a test may not start now, or null. */
export function startRefusal(s: EffectiveSafety, durationSec: number, at = new Date()): string | null {
  if (!s.hours) return null;
  const open = minutesOpen(s.hours, at);
  if (!open) return `This site may only be tested ${hoursText(s.hours)}`;
  // the current minute has partly passed
  if (durationSec > open * 60 - at.getUTCSeconds()) return `This test would run past the site's allowed hours (${hoursText(s.hours)})`;
  return null;
}

interface Window {
  rps: number;
  errRate: number;
}

/**
 * The site's error limit while a test runs, or null. Looks at the last 10 seconds, or at the last minute when the test
 * is too slow to judge by so few requests.
 */
export function errorStop(s: EffectiveSafety, window: (seconds: number) => Window | null): string | null {
  if (s.stopErrorRate === null) return null;
  for (const seconds of [10, 60]) {
    const w = window(seconds);
    if (!w || w.rps * seconds < 5) continue;
    if (w.errRate > s.stopErrorRate) return `Safety limit: error rate ${(w.errRate * 100).toFixed(2)}% > ${(s.stopErrorRate * 100).toFixed(2)}% (last ${seconds}s)`;
    return null;
  }
  return null;
}

/** Requests that a safety-limited site would refuse. Addresses with templates are checked again inside k6. */
export function checkWrites(steps: Step[], s: EffectiveSafety, bases: string[], errors: string[], prefix = ''): void {
  if (!s.safeMethodsOnly) return;
  steps.forEach((step, i) => {
    const where = `${prefix}steps[${i}]${'name' in step && step.name ? ` (${step.name})` : ''}`;
    if (step.type === 'group') checkWrites(step.steps, s, bases, errors, `${where}.`);
    if (step.type !== 'request' && step.type !== 'page') return;
    if (overridesMethod(step.headers)) errors.push(`${where}: headers that replace the request method are not allowed on this site`);
    if (step.type === 'page' || !isWrite(step.method)) return;
    const query = Object.keys(step.query ?? {}).length > 0;
    const dynamic = step.url.includes('{{') || query;
    const urls = /^https?:\/\//i.test(step.url) ? [step.url] : bases.map((b) => b.replace(/\/$/, '') + (step.url.startsWith('/') ? '' : '/') + step.url);
    const allowed = dynamic ? s.allowedWrites.some((w) => w.method === step.method) : urls.every((u) => writeAllowed(step.method, u, s.allowedWrites));
    if (!allowed) errors.push(`${where}: ${step.method} requests are not allowed on this site; add this address to its exceptions if the test needs it`);
  });
}

/** Requests one pass through the steps sends on average, without page assets. */
export function averageRequests(steps: Step[]): number {
  return steps.reduce((sum, s) => {
    const p = 'probability' in s ? (s.probability ?? 1) : 1;
    if (s.type === 'request' || s.type === 'page') return sum + p;
    if (s.type === 'group') return sum + p * (s.repeat ? (s.repeat.min + s.repeat.max) / 2 : 1) * averageRequests(s.steps);
    return sum;
  }, 0);
}

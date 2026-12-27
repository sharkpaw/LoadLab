import { useEffect, useReducer } from 'react';
import { tr } from '../locales/tr';

/**
 * Minimal i18n: English source strings are the keys; other languages map them.
 *   t('Save')                      → "Kaydet" in Turkish
 *   t('{n} runs', { n: 3 })        → placeholders in {braces}
 * Always pass a string literal to t() (or msg() in constants) so scripts/check-i18n.ts can find it.
 */

export type Lang = 'en' | 'tr';

export const LANGUAGES: { code: Lang; label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'tr', label: 'Türkçe' },
];

const DICTS: Record<Lang, Record<string, string>> = { en: {}, tr };
const STORAGE_KEY = 'loadlab.lang';

function detect(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'tr') return saved;
  } catch {
    /* storage unavailable */
  }
  return navigator.language?.toLowerCase().startsWith('tr') ? 'tr' : 'en';
}

let current: Lang = detect();
const listeners = new Set<() => void>();
if (typeof document !== 'undefined') document.documentElement.lang = current;

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang) {
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* storage unavailable */
  }
  document.documentElement.lang = lang;
  listeners.forEach((fn) => fn());
}

/** BCP-47 locale for number/date formatting. */
export function locale(): string {
  return current === 'tr' ? 'tr-TR' : 'en-US';
}

function interpolate(s: string, vars?: Record<string, string | number>) {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? `{${k}}` : String(vars[k])));
}

/** Marks a source string for extraction without translating it yet (for constant arrays; call t() at render). */
export const msg = (s: string) => s;

export function t(s: string, vars?: Record<string, string | number>): string {
  if (current === 'en') return interpolate(s, vars);
  const hit = DICTS[current][s];
  if (hit === undefined && import.meta.env.DEV) console.warn(`[i18n] missing ${current}: ${JSON.stringify(s)}`);
  return interpolate(hit ?? s, vars);
}

/** Exact server messages (see server executor/services); listed so check-i18n requires their translations. */
export const SERVER_MESSAGES = [
  msg('Some resource samples are unavailable'),
  msg('Stopped by user'),
  msg('Safety limit: the allowed hours ended'),
  msg("The site's safety limits changed while this test was queued; start it again"),
  msg('The safety limits could not be checked'),
  msg('The site was deleted'),
  msg('Canceled while queued'),
  msg('Maximum duration exceeded'),
  msg('Worker shut down'),
  msg('Worker not responding (crashed or restarted)'),
  msg('k6 exited before the test started'),
  msg('could not resume the paused k6 process'),
  msg('This test runs browser workflows, but no worker with a browser (Chromium) is online'),
  msg('A chosen test server no longer exists; edit the plan'),
  msg('A chosen test server was removed'),
  msg('No worker of LoadLab is online to collect the results'),
  msg("This worker is too busy to keep the site's request limit; close other programs or choose another test server"),
  msg("It is too busy to keep the site's request limit; close other programs or choose another test server"),
  msg('The computer was asleep during the test'),
  msg('Stopped on the computer that ran it'),
  msg('The test server was shut down'),
  msg('LoadLab was closed on the computer that ran it'),
  msg('No final result'),
  msg('Paused by its owner'),
];

/** Server messages with values in them; the groups of the pattern fill a, b and c in the text. */
const SERVER_PATTERNS: [RegExp, string][] = [
  [/^Test server "(.*?)" has not been connected yet$/, msg('Test server “{a}” has not been connected yet')],
  [/^Test server "(.*?)" is offline$/, msg('Test server “{a}” is offline')],
  [/^Test server "(.*?)" runs another LoadLab version \((.*)\); update it$/, msg('Test server “{a}” runs another LoadLab version ({b}); update it')],
  [/^Test server "(.*?)" is paused by its owner$/, msg('Test server “{a}” is paused by its owner')],
  [/^Test server "(.*?)" can generate at most (\d+) users; its share of this test is (\d+)$/, msg('Test server “{a}” can generate at most {b} users; its share of this test is {c}')],
  [/^Test server "(.*?)" has not approved these hosts: (.*)\. Its owner can allow them there$/, msg('Test server “{a}” has not approved these hosts: {b}. Its owner can allow them there')],
  [/^Test server "(.*?)" did not answer within 60 s$/, msg('Test server “{a}” did not answer within 60 s')],
  [/^Test server "(.*?)" lost its connection for more than (\d+) s$/, msg('Test server “{a}” lost its connection for more than {b} s')],
  [/^Test server "(.*?)" was restarted during the test$/, msg('Test server “{a}” was restarted during the test')],
  [/^Test server "(.*?)" was removed$/, msg('Test server “{a}” was removed')],
  [/^Test server "(.*?)" was connected again$/, msg('Test server “{a}” was connected again')],
  [/^(?:Test server "(.*?)"|Worker (\S+)) sent no final results;/, msg('{a}{b} sent no final results; the summary has its share of the load only until its connection was lost')],
  [/^Test server "(.*?)" sent no results;/, msg('Test server “{a}” sent no results; its share of the load is missing from the summary')],
  [/^Test server "(.*?)": ([\s\S]*)$/, msg('Test server “{a}”: {b}')],
  [/^This test needs (\d+) test servers with the label "(.*)", but only (\d+) can take it$/, msg('This test needs {a} test servers with the label “{b}”, but only {c} can take it')],
  [/^Safety limit: the load generator sent (\d+) requests within one second \(its limit is (\d+)\)$/, msg('Safety limit: the load generator sent {a} requests within one second (its limit is {b})')],
  [/^These hosts are not approved on this machine: (.*)$/, msg('These hosts are not approved on this machine: {a}')],
  [/^These hosts are in a private network of this machine, which its owner has not opened for tests: (.*)$/, msg('These hosts are in a private network of this machine, which its owner has not opened for tests: {a}')],
  [/^(\S+) cannot be found from this machine$/, msg('{a} cannot be found from this machine')],
  [/^LoadLab could not be reached for (\d+) s$/, msg('LoadLab could not be reached for {a} s')],
  [/^The whole computer was busy \(CPU (\d+)%\)/, msg('The whole computer was busy (CPU {a}%). Results may be limited by the load generator; close other programs or choose another test server.')],
  [/^These tests were sent from different places \((.*)\)\. Response times/, msg('These tests were sent from different places ({a}). Response times include the network in between, so a difference does not have to come from the site.')],
  [/^The load generator of (A|B) was at its limit \((.*)\);/, msg('The load generator of {a} was at its limit ({b}); its results may be worse than the site really is.')],
  [/^These runs cannot be compared: they were sent from different places \((.*)\)$/, msg('These runs cannot be compared: they were sent from different places ({a})')],
];

/**
 * Text produced by the server (stop reasons, warnings, breach reasons) is English.
 * Translate the known patterns; unknown text is shown as-is.
 */
export function tServer(s: string | null | undefined): string {
  if (!s) return '';
  // several messages, one per line
  if (current === 'en') return s;
  if (s.includes('\n')) return s.split('\n').map(tServer).join('\n');
  const exact = DICTS[current][s];
  if (exact) return exact;
  let m: RegExpExecArray | null;
  for (const [pattern, text] of SERVER_PATTERNS) {
    if ((m = pattern.exec(s))) return t(text, { a: tServer(m[1]), b: tServer(m[2]), c: m[3] ?? '' });
  }
  if ((m = /^Threshold exceeded: (.*)$/.exec(s))) return t('Threshold exceeded: {reason}', { reason: tServer(m[1]) });
  if ((m = /^Safety limit: (error rate .*)$/.exec(s))) return t('Safety limit: {reason}', { reason: tServer(m[1]) });
  if ((m = /^This site may only be tested (.*)$/.exec(s))) return t('This site may only be tested {hours}', { hours: m[1] });
  if ((m = /^This test would run past the site's allowed hours \((.*)\)$/.exec(s))) return t('This test would run past the site’s allowed hours ({hours})', { hours: m[1] });
  if ((m = /^p95 (\S+) ms > (\S+) ms \(last (\d+)s\)$/.exec(s))) return t('p95 {a} ms > {b} ms (last {w}s)', { a: m[1], b: m[2], w: m[3] });
  if ((m = /^error rate (\S+)% > (\S+)% \(last (\d+)s\)$/.exec(s))) return t('error rate {a}% > {b}% (last {w}s)', { a: m[1], b: m[2], w: m[3] });
  if ((m = /^(\d+) iterations could not start \(dropped\)/.exec(s))) return t('{n} iterations could not start (dropped). The VU pool was too small for the target rate, or the system slowed down; increase maxVUs.', { n: m[1] });
  if ((m = /^Load generator \(k6\) CPU reached (\d+)% \((\S+) cores\)/.exec(s))) {
    return t('Load generator (k6) CPU reached {pct}% ({cores} cores). Results may be limited by the load generator; give the worker more CPU.', { pct: m[1], cores: m[2] });
  }
  if ((m = /^The resource probe sent no values for: (.*)$/.exec(s))) {
    const names: Record<string, string> = { CPU: 'CPU', memory: t('memory'), disk: t('disk') };
    return t('The resource probe sent no values for: {list}', { list: m[1].split(', ').map((x) => names[x] ?? x).join(', ') });
  }
  if ((m = /^k6 exit code: (.*)$/.exec(s))) return t('k6 exit code: {code}', { code: m[1] });
  if ((m = /^Worker (\S+): ([\s\S]*)$/.exec(s))) return t('Worker {worker}: {message}', { worker: m[1], message: tServer(m[2]) });
  if ((m = /^Worker (\S+) stopped responding$/.exec(s))) return t('Worker {worker} stopped responding', { worker: m[1] });
  if ((m = /^Worker (\S+) sent no results/.exec(s))) return t('Worker {worker} sent no results; its share of the load is missing from the summary', { worker: m[1] });
  if ((m = /^Only (\d+) of (\d+) workers were free within 60 s$/.exec(s))) return t('Only {a} of {b} workers were free within 60 s', { a: m[1], b: m[2] });
  if ((m = /^Workers were not ready within 5 minutes \((\d+) of (\d+)\)$/.exec(s))) return t('Workers were not ready within 5 minutes ({a} of {b})', { a: m[1], b: m[2] });
  if ((m = /^This test needs (\d+) workers with a browser, but only (\d+) are online$/.exec(s))) return t('This test needs {n} workers with a browser, but only {online} are online', { n: m[1], online: m[2] });
  if ((m = /^Blocked requests to hosts outside the allowed list: (.*)\. Add a host/.exec(s))) return t('Blocked requests to hosts outside the allowed list: {list}. Add a host to the site’s allowed hosts if it belongs to the test.', { list: m[1] });
  if ((m = /^This test needs (\d+) workers, but only (\d+) are online$/.exec(s))) return t('This test needs {n} workers, but only {online} are online', { n: m[1], online: m[2] });
  return s;
}

/** Re-render the calling component (use once at the app root) when the language changes. */
export function useLang(): Lang {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    listeners.add(force);
    return () => {
      listeners.delete(force);
    };
  }, []);
  return current;
}

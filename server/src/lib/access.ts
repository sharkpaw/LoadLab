import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from './errors.js';

/** Each scope includes the ones before it. */
export const SCOPES = ['read', 'run', 'manage', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

/** Who is calling and what they may touch. `siteIds: null` means every site. */
export interface Access {
  id: string;
  name: string;
  scope: Scope;
  siteIds: string[] | null;
}

/** What an endpoint or MCP tool asks for. `allSites` ones cannot be answered for a part of the sites. */
export interface Rule {
  scope: Scope;
  allSites?: true;
}

export const hasScope = (a: Access, scope: Scope) => SCOPES.indexOf(a.scope) >= SCOPES.indexOf(scope);
export const isAllowed = (a: Access, rule: Rule) => hasScope(a, rule.scope) && !(rule.allSites && a.siteIds);

/** An endpoint without a rule is refused, so a new route stays closed until somebody decides who may use it. */
export function authorize(a: Access, rule: Rule | undefined) {
  if (!rule) throw new HttpError(403, 'This endpoint has no access rule');
  if (!hasScope(a, rule.scope)) throw new HttpError(403, `This needs the "${rule.scope}" scope; the key has "${a.scope}"`);
  if (rule.allSites && a.siteIds) throw new HttpError(403, 'This key is limited to specific sites');
}

const store = new AsyncLocalStorage<Access>();

/** Background work (scheduler, janitor). */
export const SYSTEM: Access = { id: 'system', name: 'System', scope: 'admin', siteIds: null };

export const withAccess = <T>(a: Access, fn: () => T): T => store.run(a, fn);

/** The caller of the current request. Throws outside withAccess, so a forgotten context cannot mean full access. */
export function currentAccess(): Access {
  const a = store.getStore();
  if (!a) throw new Error('No access context');
  return a;
}

export function canUseSite(siteId: string): boolean {
  const { siteIds } = currentAccess();
  return !siteIds || siteIds.includes(siteId);
}

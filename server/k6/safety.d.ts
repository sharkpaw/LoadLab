export function isWrite(method: string): boolean;
export function overridesMethod(headers: Record<string, string> | undefined): boolean;
export function writeAllowed(method: string, url: string, allowedWrites: { method: string; path: string }[]): boolean;

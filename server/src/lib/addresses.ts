import net from 'node:net';

type Subnet = readonly [address: string, prefix: number];

/** IPv4 ranges that are not on the public internet. */
const PRIVATE_V4: Subnet[] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
/** Public IPv6 addresses are in 2000::/3; these are the ranges outside of it… */
const OUTSIDE_V6: Subnet[] = [['::', 3], ['4000::', 2], ['8000::', 1]];
/** …and inside it Teredo and other special use, documentation, 6to4 (which can carry a private IPv4 address) */
const PRIVATE_V6: Subnet[] = [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]];

const blocked = new net.BlockList();
for (const [address, prefix] of PRIVATE_V4) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of PRIVATE_V6) blocked.addSubnet(address, prefix, 'ipv6');
// not a rule in the list above: that would also match every IPv4 address
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
// cloud metadata services live here; nobody can allow these
const linkLocal = new net.BlockList();
linkLocal.addSubnet('169.254.0.0', 16, 'ipv4');
linkLocal.addSubnet('fe80::', 10, 'ipv6');
linkLocal.addAddress('fd00:ec2::254', 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

/** An IPv4 address written as IPv6 */
const unmapped = (address: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;

export function isLinkLocal(address: string): boolean {
  const ip = unmapped(address);
  return linkLocal.check(ip, net.isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}

const bitsOf = (address: string): bigint => {
  if (net.isIP(address) === 4) return address.split('.').reduce((n, part) => (n << 8n) | BigInt(part), 0n);
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const words = (s?: string) => (s ? s.split(':') : []);
  const [left, right] = [words(head), words(tail)];
  const all = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return all.reduce((n, w) => (n << 16n) | BigInt(`0x${w}`), 0n);
};
const textOf = (bits: bigint, size: number): string =>
  size === 32
    ? [24n, 16n, 8n, 0n].map((s) => (bits >> s) & 255n).join('.')
    : Array.from({ length: 8 }, (_, i) => ((bits >> BigInt(112 - i * 16)) & 0xffffn).toString(16)).join(':');

/**
 * Every address range that is not public, in CIDR notation, without the given addresses. k6 checks it whenever it opens
 * a connection, so a DNS answer that changes during a test cannot lead into a private network.
 */
export function privateRanges(except: string[] = []): string[] {
  const allowed = except.map(unmapped);
  const cut = ([address, prefix]: Subnet, size: number, ips: bigint[]): string[] => {
    const base = bitsOf(address);
    const shift = BigInt(size - prefix);
    const inside = ips.filter((ip) => ip >> shift === base >> shift);
    if (!inside.length) return [`${textOf(base, size)}/${prefix}`];
    if (prefix === size) return [];
    // halve the range until only the allowed address is left out
    const half = textOf(base | (1n << (shift - 1n)), size);
    return [...cut([address, prefix + 1], size, inside), ...cut([half, prefix + 1], size, inside)];
  };
  const of = (family: number) => allowed.filter((a) => net.isIP(a) === family).map(bitsOf);
  return [...PRIVATE_V4.flatMap((s) => cut(s, 32, of(4))), ...[...OUTSIDE_V6, ...PRIVATE_V6].flatMap((s) => cut(s, 128, of(6)))];
}

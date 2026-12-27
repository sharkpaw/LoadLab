import { expect, test } from 'bun:test';
import { checkWebhookUrl, isPublicAddress } from '../src/lib/outbound';
import { signatureHeaders } from '../src/lib/webhooks';

test('only globally routable addresses count as public', () => {
  for (const a of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111']) expect([a, isPublicAddress(a)]).toEqual([a, true]);
  for (const a of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fd00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::', 'not-an-ip', '',
  ]) expect([a, isPublicAddress(a)]).toEqual([a, false]);
});

const check = (url: string, addresses: string[] = ['8.8.8.8'], listed: string[] = []) =>
  checkWebhookUrl(url, async () => addresses, listed).then((r) => r.addresses, (e: Error) => e.message);

test('webhooks need https and a public host', async () => {
  expect(await check('https://hooks.example.com/x?token=1')).toEqual(['8.8.8.8']);
  expect(await check('http://hooks.example.com/x')).toContain('https');
  expect(await check('ftp://hooks.example.com/x')).toContain('https');
  expect(await check('hooks.example.com')).toContain('not a valid URL');
  expect(await check('https://user:pw@hooks.example.com/')).toContain('user name');
  expect(await check('https://gone.example.com/', [])).toContain('cannot be resolved');
  expect(await check('https://db.example.com/', ['10.0.0.5'])).toContain('not a public address');
  // one private answer among public ones is enough to refuse
  expect(await check('https://mixed.example.com/', ['8.8.8.8', '127.0.0.1'])).toContain('not a public address');
});

test('other spellings of an address do not get around the rule', async () => {
  for (const host of ['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0177.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]']) {
    expect([host, await check(`https://${host}/`)]).toEqual([host, expect.stringContaining('not a public address')]);
  }
});

test('the operator can allow private hosts, but never the metadata address', async () => {
  expect(await check('http://panel:3000/hook', ['172.20.0.4'], ['panel'])).toEqual(['172.20.0.4']);
  expect(await check('http://PANEL:3000/hook', ['172.20.0.4'], ['panel'])).toEqual(['172.20.0.4']);
  expect(await check('http://panel.example.com/hook', ['172.20.0.4'], ['panel'])).toContain('https');
  expect(await check('http://panel/hook', ['169.254.169.254'], ['panel'])).toContain('not a public address');
  expect(await check('http://panel/hook', ['::ffff:169.254.169.254'], ['panel'])).toContain('not a public address');
});

test('signature covers id, time and body', () => {
  const secret = `whsec_${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`;
  const h = signatureHeaders(secret, 'id-1', 1700000000, '{"a":1}');
  // printf 'id-1.1700000000.{"a":1}' | openssl dgst -sha256 -hmac 0123456789abcdef0123456789abcdef -binary | base64
  expect(h).toEqual({ 'webhook-id': 'id-1', 'webhook-timestamp': '1700000000', 'webhook-signature': 'v1,VCNpD9hIhcnVy4fFyQKFP+CU63f29t+/parsSoyK8kc=' });
  expect(signatureHeaders(secret, 'id-1', 1700000001, '{"a":1}')['webhook-signature']).not.toBe(h['webhook-signature']);
});

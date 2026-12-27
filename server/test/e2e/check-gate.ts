import { BASE, ok, assert } from './client';

export async function checkGate(id: string, reference: string) {
  const limits = { p95Pct: 200, errorPoints: 1, cpuPct: 10000, memoryPct: 100 };
  const gate = await ok('POST', '/api/runs/' + id + '/gate', limits);
  assert(gate.passed && gate.baselineId === reference && gate.checks.length === 4, 'API gate');
  const token = await ok('POST', '/api/tokens', { name: 'gate test' });
  try {
    const response = await fetch(BASE + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token.token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'regression_gate', arguments: { id, ...limits } } }),
    });
    const body = await response.json();
    assert(JSON.parse(body.result.content[0].text).passed, 'MCP gate');
    const cli = Bun.spawnSync(['bun', import.meta.dir + '/../../src/gate.ts', BASE, id, JSON.stringify(limits)], {
      stdin: Buffer.from(token.token), stdout: 'pipe', stderr: 'pipe',
    });
    assert(cli.exitCode === 0 && JSON.parse(cli.stdout.toString()).passed, 'CLI gate');
    console.log('REST, MCP and CLI regression gates passed');
  } finally {
    await ok('DELETE', '/api/tokens/' + token.id);
  }
}

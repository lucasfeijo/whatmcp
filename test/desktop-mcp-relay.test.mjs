import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

test('desktop relay forwards MCP initialization and tool responses unchanged', { skip: process.platform === 'win32' }, async () => {
  // Avoid Unix socket path truncation under deep CI workspaces.
  const dir = await mkdtemp('/tmp/whatmcp-relay-');
  const socket = join(dir, 'mcp.sock');
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
  const response = { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'app-owned', version: '1' } } };
  let received = '';
  const server = createServer(stream => {
    stream.on('data', data => {
      received += data;
      if (received.includes('\n')) stream.end(JSON.stringify(response) + '\n');
    });
  });
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/desktop-mcp.mjs', import.meta.url))], { env: { ...process.env, WHATMCP_DESKTOP_SOCKET: socket }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { errors += d; });
    child.stdin.write(JSON.stringify(request) + '\n');
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0); assert.equal(errors, '');
    assert.deepEqual(JSON.parse(received), request); assert.deepEqual(JSON.parse(output), response);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true }); }
});

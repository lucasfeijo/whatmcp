#!/usr/bin/env node
// Stdio transport only. Protected WhatsApp reads remain inside WhatMCP.app.
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
const socket = process.env.WHATMCP_DESKTOP_SOCKET || join(homedir(), 'Library/Application Support/com.whatmcp.desktop/mcp/stdio.sock');
let launched = false;
const deadline = Date.now() + 25_000;
async function attach() {
  while (Date.now() < deadline) {
    const stream = await new Promise(resolve => {
      const c = connect(socket);
      c.once('connect', () => resolve(c));
      c.once('error', () => { c.destroy(); resolve(null); });
    });
    if (stream) return stream;
    if (!launched) {
      launched = true;
      const child = spawn('/usr/bin/open', ['-a', '/Applications/WhatMCP.app'], { stdio: 'ignore' });
      child.on('error', () => {});
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error('WhatMCP.app MCP bridge unavailable. Open the updated app and select the existing archive.');
}
try {
  const stream = await attach();
  process.stdin.pipe(stream);
  stream.pipe(process.stdout);
  stream.on('error', e => { console.error(`WhatMCP.app bridge: ${e.message}`); process.exitCode = 1; });
  process.stdin.on('end', () => stream.end());
  process.on('SIGTERM', () => { stream.destroy(); process.exit(0); });
} catch (e) { console.error(e.message); process.exitCode = 1; }

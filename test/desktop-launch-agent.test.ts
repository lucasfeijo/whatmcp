import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('macOS agent schedules a single app-owned sync every two hours with catch-up on wake', {
  skip: process.platform !== 'darwin',
}, () => {
  const file = fileURLToPath(new URL('../deploy/com.whatmcp.desktop.sync.plist', import.meta.url));
  const agent = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert','json','-o','-',file], {encoding:'utf8'}));
  assert.deepEqual(agent.ProgramArguments, [
    '/Applications/WhatMCP.app/Contents/MacOS/whatmcp-desktop', '--scheduled-sync',
  ]);
  assert.deepEqual(agent.AssociatedBundleIdentifiers, ['com.whatmcp.desktop']);
  assert.equal(agent.RunAtLoad, true);
  assert.equal(agent.StartInterval, undefined);
  assert.equal(agent.KeepAlive, undefined);
  assert.deepEqual(agent.StartCalendarInterval,
    Array.from({length:12}, (_,i) => ({Hour:2*i+1,Minute:0})));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('wake helper retries a recent timeout after sleep and leaves other jobs alone', {
  skip: process.platform !== 'darwin',
}, t => {
  const helper = fileURLToPath(new URL('../deploy/retry-after-wake.sh', import.meta.url));
  const home = mkdtempSync(join(tmpdir(), 'whatmcp-wake-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const data = join(home, 'Library/Application Support/com.whatmcp.desktop');
  const root = join(home, 'test archive');
  mkdirSync(data, {recursive:true});
  mkdirSync(root);
  // Replace the job, clock and power state. Real plutil reads only the fixture.
  const script = `
    source "$1"
    launchctl() {
      if [[ "$1" = print ]]; then printf 'state = %s\\nlast exit code = %s\\n' "$JOB" "$EXITCODE"
      elif [[ "$1" = kickstart && "$#" = 2 && "$2" = gui/*/com.whatmcp.desktop.sync ]]; then echo retry
      else exit 1; fi
    }
    sysctl() {
      if [[ "$2" = kern.waketime ]]; then value="$WOKE"; else value="$SLEPT"; fi
      echo "{ sec = $value, usec = 0 } date"
    }
    date() { echo "$CLOCK"; }
    main
  `;
  // Multiple dark wakes, timeout 15:14:31, final wake 15:32:42.
  function check({enabled=true, state='failed', code=124, job='not running',
    start=1798654141715, finish=1798654471051, slept=1798655328,
    woke=1798655562, clock='1798657680 16 08 00'} = {}) {
    writeFileSync(join(data, 'automatic-sync.json'), JSON.stringify({version:1,enabled,intervalSeconds:7200,root}));
    writeFileSync(join(root, 'desktop-schedule-status.json'), JSON.stringify({state,startedAt:start,finishedAt:finish}));
    const env = {HOME:home,JOB:job,EXITCODE:String(code),SLEPT:String(slept),WOKE:String(woke),CLOCK:clock};
    return execFileSync('/bin/bash', ['-c',script,'fixture',helper], {encoding:'utf8',env}).trim();
  }
  assert.equal(check(), 'retry');
  assert.equal(check({slept:1798654147,woke:1798654470}), 'retry');
  assert.equal(check({woke:1798657670}), '');
  assert.equal(check({slept:1798654000,woke:1798654010}), '');
  assert.equal(check({clock:'1798661400 17 10 00'}), '');
  assert.equal(check({clock:'1798660740 16 59 00'}), '');
  assert.equal(check({code:1}), '');
  assert.equal(check({job:'running'}), '');
  assert.equal(check({state:'done'}), '');
  assert.equal(check({code:0}), '');
  assert.equal(check({enabled:false}), '');
  // A job running across 17:00 can block that calendar event.
  const across = {start:1798660680000,finish:1798660980000,slept:1798660710,woke:1798660980};
  assert.equal(check({...across,clock:'1798661040 17 04 00'}), '');
  assert.equal(check({...across,clock:'1798661280 17 08 00'}), 'retry');
});

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from '../src/db/index.ts';
import { tryAcquireSyncLock } from '../src/sync-lock.ts';

const mac = { skip: process.platform !== 'darwin', timeout: 30_000 };
const script = fileURLToPath(new URL('../src/desktop/scheduled.ts', import.meta.url));

function fixture(t: TestContext, config: Record<string,unknown> = {}, base = tmpdir()) {
  const home = realpathSync(mkdtempSync(join(base, 'whatmcp-scheduled-')));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const profile = join(home,'profile'), data = join(home,'desktop');
  const group = join(home,'Library/Group Containers/group.net.whatsapp.WhatsApp.shared');
  const source = join(group,'ChatStorage.sqlite'), store = join(profile,'archive.db');
  const schedule = join(data,'automatic-sync.json'), runs = join(home,'captures.log');
  for (const dir of [profile, data, join(group,'Message')]) mkdirSync(dir,{recursive:true});
  openStore(store).close();
  const live = new DatabaseSync(source);
  live.exec(`
    CREATE TABLE ZWACHATSESSION(Z_PK INTEGER PRIMARY KEY,ZCONTACTJID TEXT,ZPARTNERNAME TEXT);
    CREATE TABLE ZWAGROUPMEMBER(Z_PK INTEGER PRIMARY KEY,ZMEMBERJID TEXT,ZCONTACTNAME TEXT);
    CREATE TABLE ZWAPROFILEPUSHNAME(ZJID TEXT,ZPUSHNAME TEXT);
    CREATE TABLE ZWAMEDIAITEM(Z_PK INTEGER PRIMARY KEY,ZMEDIALOCALPATH TEXT);
    CREATE TABLE ZWAMESSAGE(Z_PK INTEGER PRIMARY KEY,ZSTANZAID TEXT,ZISFROMME INTEGER,ZMESSAGETYPE INTEGER,
      ZTEXT TEXT,ZMESSAGEDATE REAL,ZCHATSESSION INTEGER,ZGROUPMEMBER INTEGER,ZMEDIAITEM INTEGER);
    INSERT INTO ZWACHATSESSION VALUES(1,'2195550000@s.whatsapp.net','Synthetic');
    INSERT INTO ZWAMEDIAITEM VALUES(1,'one.wav'),(2,'two.wav');
    INSERT INTO ZWAMESSAGE VALUES(1,'a',0,0,'fixture-message',100,1,NULL,NULL),
      (2,'b',0,3,NULL,101,1,NULL,1),(3,'c',0,3,NULL,102,1,NULL,2);
  `);
  live.close();
  for (const name of ['one.wav','two.wav']) writeFileSync(join(group,'Message',name),name);

  const executable = (name: string, content: string) => {
    const file = join(home, name);
    writeFileSync(file, content, {mode:0o700});
    return file;
  };
  const probe = executable('ffprobe', '#!/bin/sh\necho 1\n');
  const ffmpeg = executable('ffmpeg', '#!/bin/sh\nfor file do :; done\necho synthetic > "$file"\n');
  const apple = executable('apple', `#!/bin/sh
if [ "$1" = probe ]; then echo '{"available":true}'; exit 0; fi
if [ "$FAKE_MODE" = audio-error ]; then exit 1; fi
echo '{"text":"fixture-transcript"}'
`);
  const collector = executable('collector.cjs', `#!/usr/bin/env node
const fs = require('node:fs'), {join} = require('node:path');
const {sourceHome,output,mediaOutput,expiresAt} = JSON.parse(fs.readFileSync(0,'utf8'));
const source = join(sourceHome,'Library/Group Containers/group.net.whatsapp.WhatsApp.shared');
const marker = join(sourceHome,'captures.log'), first = !fs.existsSync(marker);
fs.appendFileSync(marker, expiresAt+'\\n');
if (process.env.FAKE_MODE === 'hang') { setInterval(()=>{},1000); return; }
if (process.env.FAKE_MODE === 'denied') {
  console.error('Cannot read WhatsApp source; check access permission fixture-secret'); process.exit(1);
}
if (first && ['retry','revoke'].includes(process.env.FAKE_MODE)) {
  if (process.env.FAKE_MODE === 'revoke') fs.unlinkSync(join(sourceHome,'desktop','automatic-sync.json'));
  console.error('Source changed during capture; retry'); process.exit(1);
}
const snapshot=join(output,'ChatStorage.sqlite');
fs.copyFileSync(join(source,'ChatStorage.sqlite'),snapshot);
fs.cpSync(join(source,'Message'),mediaOutput,{recursive:true});
console.log(JSON.stringify({snapshot}));
`);
  const preload = executable('network.mjs', `
globalThis.fetch = async (url,req) => {
  if (!String(url).endsWith('/embeddings')) throw Error('Unexpected request');
  const {input}=JSON.parse(req.body);
  if (process.env.FAKE_MODE === 'embed-error') return new Response('fixture-secret',{status:401});
  return Response.json({data:input.map((_,index)=>({index,embedding:[1,0]}))});
};
`);
  writeFileSync(join(profile,'config.json'), JSON.stringify({
    chatstorage: join(home,'not-the-source'), sync_interval_hours: 2, ffprobe_path:probe, ffmpeg_path:ffmpeg,
    media_roots:{macos:join(home,'not-the-media')}, openai_dims:2, ...config,
  }),{mode:0o600});
  function enable(root = profile) {
    writeFileSync(schedule, JSON.stringify({version:1,root,intervalSeconds:7200,enabled:true}),{mode:0o600});
  }
  const env = {
    HOME:home, TMPDIR:home, PATH:dirname(process.execPath)+':/usr/bin:/bin',
    WHATMCP_HOME:profile, WHATMCP_DESKTOP_MODE:'existing', WHATMCP_DESKTOP_DATA:data,
    WHATMCP_USER_HOME:home, WHATMCP_COLLECTOR:collector, WHATMCP_APPLE_BINARY:apple,
  };
  function launch(mode = '', override: Record<string,string> = {}) {
    const child = spawn(process.execPath, ['--experimental-sqlite','--experimental-strip-types','--no-warnings',
      '--import',pathToFileURL(preload).href,script], {env:{...env,FAKE_MODE:mode,...override}});
    let output = '';
    child.stdout.on('data', b => output += b);
    child.stderr.on('data', b => output += b);
    const done = new Promise<number|null>((resolve,reject) => {
      child.once('error',reject);
      child.once('close',code => {
        if (output) reject(new Error('Unexpected output: '+output));
        else resolve(code);
      });
    });
    return {child,done};
  }
  function status() {
    const raw = readFileSync(join(profile,'desktop-schedule-status.json'),'utf8');
    assert.doesNotMatch(raw,/fixture-|\.sqlite|Users\//);
    const result = JSON.parse(raw);
    assert.ok(result.finishedAt >= result.startedAt);
    return result;
  }
  function count(table: string, where = '1') {
    const db = new DatabaseSync(store,{readOnly:true});
    try { return (db.prepare('SELECT COUNT(*) n FROM '+table+' WHERE '+where).get() as {n:number}).n; }
    finally { db.close(); }
  }
  return {enable,launch,status,profile,home,runs,count,schedule,source};
}

test('schedule requires a grant for this profile regardless of CLI interval; a busy lock blocks capture',mac,async t=>{
  const f=fixture(t);
  assert.equal(await f.launch().done,0);
  assert.equal(existsSync(join(f.profile,'desktop-schedule-status.json')),false);
  f.enable(f.home);
  assert.equal(await f.launch().done,0);
  assert.equal(existsSync(f.runs),false);
  assert.equal(existsSync(join(f.profile,'desktop-schedule-status.json')),false);
  f.enable();
  const release=tryAcquireSyncLock(join(f.profile,'sync-lock.db'));
  try { assert.equal(await f.launch().done,75); }
  finally { release?.(); }
  assert.equal(f.status().state,'skipped');
  assert.equal(existsSync(f.runs),false);
});

test('a changing source gets a single retry within the same five-minute grant; offline archive keeps copied audio',mac,async t=>{
  const f=fixture(t);
  f.enable();
  const start=Date.now();
  assert.equal(await f.launch('retry').done,0);
  const deadlines=readFileSync(f.runs,'utf8').trim().split('\n').map(Number);
  assert.equal(deadlines.length,2);
  assert.equal(deadlines[0],deadlines[1]);
  assert.ok(deadlines[0]>=start+298_000 && deadlines[0]<=Date.now()+300_000);
  assert.equal(f.count('messages'),3);
  assert.equal(f.count('audio_media',"source_id='macos' AND availability='available'"),2);
  assert.equal(f.count('window_vectors'),0);
  assert.equal(f.status().state,'done');
  assert.deepEqual(readdirSync(join(f.profile,'captures')),[]);
  assert.equal(await f.launch().done,0);
  assert.equal(f.count('messages'),3);
  assert.match(f.status().detail,/0 mensagens/);
});

test('revoking permission between attempts prevents another read and an access error is never retried',mac,async t=>{
  const f=fixture(t);
  f.enable();
  assert.equal(await f.launch('revoke').done,0);
  assert.equal(f.status().state,'skipped');
  f.enable();
  assert.equal(await f.launch('denied').done,1);
  assert.equal(f.status().state,'failed');
  assert.match(f.status().detail,/acesso/);
  assert.equal(readFileSync(f.runs,'utf8').trim().split('\n').length,2);
  assert.equal(f.count('messages'),0);
  assert.deepEqual(readdirSync(join(f.profile,'captures')),[]);
});

const audio = {transcription_model:'apple-speech',transcription_auto_after_import:false,
  transcription_batch_size:1,openai_api_key:'fixture-secret'};
test('scheduled batch publishes only one transcript then embeds the combined text and transcript',mac,async t=>{
  const f=fixture(t,audio);
  f.enable();
  assert.equal(await f.launch().done,0);
  assert.equal(f.status().state,'done');
  assert.equal(f.count('active_transcripts'),1);
  assert.equal(f.count('windows',"text LIKE '%fixture-message%' AND text LIKE '%fixture-transcript%'"),1);
  assert.equal(f.count('windows w JOIN window_vectors v ON v.content_hash=w.content_hash'),1);
  assert.equal(await f.launch().done,0);
  assert.equal(f.count('active_transcripts'),2);
});

test('audio failure still embeds text and later embedding failure preserves transcripts',mac,async t=>{
  const f=fixture(t,audio);
  f.enable();
  assert.equal(await f.launch('audio-error').done,2);
  assert.equal(f.status().state,'partial');
  assert.match(f.status().detail,/transcrição/);
  assert.equal(f.count('window_vectors'),1);
  assert.equal(await f.launch('embed-error').done,2);
  assert.equal(f.status().state,'partial');
  assert.match(f.status().detail,/busca semântica/);
  assert.equal(f.count('active_transcripts'),1);
});

test('timeout and cancellation remove private snapshots and release the shared lock',mac,async t=>{
  const f=fixture(t,{sync_timeout_minutes:0.02});
  f.enable();
  assert.equal(await f.launch('hang').done,124);
  assert.equal(f.status().state,'failed');
  assert.match(f.status().detail,/tempo limite/);
  const other=fixture(t);
  other.enable();
  const {child,done}=other.launch('hang');
  try {
    for (let i=0;i<100 && !existsSync(other.runs);i++) await delay(50);
    assert.ok(existsSync(other.runs));
    assert.equal(tryAcquireSyncLock(join(other.profile,'sync-lock.db')),null);
    assert.equal(await other.launch().done,75);
    assert.equal(JSON.parse(readFileSync(join(other.profile,'desktop-schedule-status.json'),'utf8')).state,'running');
  } finally { child.kill('SIGTERM'); }
  assert.equal(await done,143);
  assert.deepEqual(readdirSync(join(other.profile,'captures')),[]);
  const release=tryAcquireSyncLock(join(other.profile,'sync-lock.db'));
  assert.ok(release);
  release();
});

test('scheduled app imports a synthetic store through the bundled Swift collector',
  {...mac,skip:mac.skip || !process.env.WHATMCP_TEST_COLLECTOR}, async t=>{
    // Foundation normalizes /private/var to the symlink /var, which the
    // collector deliberately refuses. Use a temporary folder in the checkout.
    const f=fixture(t,{},process.cwd());
    f.enable();
    const before=readFileSync(f.source);
    assert.equal(await f.launch('',{WHATMCP_COLLECTOR:process.env.WHATMCP_TEST_COLLECTOR!}).done,0);
    assert.equal(f.count('messages'),3);
    assert.equal(f.count('audio_media',"availability='available'"),2);
    assert.deepEqual(readFileSync(f.source),before);
  });

test('native capture reuses identical audio and replaces same-size changes without unlinking the old file first',
  {...mac,skip:mac.skip || !process.env.WHATMCP_TEST_COLLECTOR}, t=>{
    const f=fixture(t,{},process.cwd());
    const source=join(dirname(f.source),'Message','one.wav');
    const media=join(f.profile,'media','macos'), saved=join(media,'one.wav');
    const bytes=Buffer.alloc(2*65536+7,42);
    const stamp=new Date('2023-04-12T08:00:00Z');
    const update=()=>{
      writeFileSync(source,bytes);
      utimesSync(source,stamp,stamp);
    };
    const info=(path:string)=>{
      const {ino,mtimeNs,size}=statSync(path,{bigint:true});
      return {ino,mtimeNs,size};
    };
    let n=0;
    const capture=()=>JSON.parse(execFileSync(process.env.WHATMCP_TEST_COLLECTOR!,[],{
      input:JSON.stringify({sourceHome:f.home,output:join(f.home,'capture-'+n++),
        mediaOutput:media,expiresAt:Date.now()+60_000}), encoding:'utf8',
    }));
    update();
    const live=info(source);
    assert.equal(capture().audioCopied,2);
    const first=info(saved);
    assert.deepEqual(readFileSync(saved),bytes);
    const second=capture();
    assert.equal(second.audioUnchanged,2);
    assert.equal(second.audioCopied,0);
    assert.deepEqual(info(saved),first);

    bytes[bytes.length-1]=43;
    update();
    assert.deepEqual(info(source),live);
    const third=capture();
    assert.equal(third.audioUnchanged,1);
    assert.equal(third.audioCopied,1);
    assert.notEqual(info(saved).ino,first.ino);
    assert.deepEqual(readFileSync(saved),bytes);
    assert.deepEqual(info(source),live);
    assert.deepEqual(readFileSync(source),bytes);

    // Invalid replacements must leave the good copy and unrelated files alone.
    const good=info(saved);
    truncateSync(source,100_000_001);
    assert.equal(capture().audioUnavailable,1);
    rmSync(source);
    symlinkSync(join(dirname(source),'two.wav'),source);
    assert.equal(capture().audioUnavailable,1);
    assert.deepEqual(info(saved),good);
    assert.deepEqual(readFileSync(saved),bytes);
    rmSync(source);
    update();
    const other=join(media,'two.wav');
    const prior=info(other);
    rmSync(saved);
    symlinkSync(other,saved);
    assert.equal(capture().audioUnavailable,1);
    assert.deepEqual(info(other),prior);
    assert.deepEqual(readdirSync(media).sort(),['one.wav','two.wav']);
  });

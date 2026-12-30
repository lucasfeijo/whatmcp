// Consent is separate from config.json. A profile imported from another computer
// must never enable collection by itself. Only the desktop UI changes consent.
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { DATA_DIR } from '../config.ts';

const intervalSeconds = 7200;
const statusSchema = z.object({
  startedAt:z.number().int().positive(),
  finishedAt:z.number().int().positive().optional(),
  state:z.enum(['running','done','failed','skipped','partial']),
  detail:z.string().max(1000),
}).strict();
export type ScheduleStatus = z.infer<typeof statusSchema>;

function privateJSON(file:string):unknown {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 65536 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch { return; }
}

function replaceJSON(file:string, value:unknown) {
  const temp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(value) + '\n', {mode:0o600,flag:'wx'});
  try { renameSync(temp,file); }
  finally { rmSync(temp,{force:true}); }
}

function consentPath() {
  const data = process.env.WHATMCP_DESKTOP_DATA;
  const mode = process.env.WHATMCP_DESKTOP_MODE;
  if (process.platform !== 'darwin' || !data || !isAbsolute(data) ||
      !['archive','existing'].includes(mode ?? '') || !process.env.WHATMCP_HOME) return;
  return join(data,'automatic-sync.json');
}

function hasAgent() {
  const home = process.env.WHATMCP_USER_HOME;
  return !!home && isAbsolute(home) &&
    existsSync(join(home,'Library','LaunchAgents','com.whatmcp.desktop.sync.plist'));
}

export function scheduleEnabled():boolean {
  const file = consentPath();
  if (!file) return false;
  const approval = privateJSON(file) as Record<string, unknown> | undefined;
  return approval?.version === 1 && approval.enabled === true &&
    approval.intervalSeconds === intervalSeconds && approval.root === realpathSync(DATA_DIR);
}

export function setSchedule(input:unknown) {
  const {enabled} = z.object({enabled:z.boolean()}).strict().parse(input);
  const file = consentPath();
  if (!file) throw new Error('Selecione um arquivo no macOS.');
  if (enabled && !hasAgent()) throw new Error('Instale o agente do WhatMCP antes de ativar a coleta.');
  if (enabled && (!existsSync(join(DATA_DIR,'config.json')) || !existsSync(join(DATA_DIR,'archive.db'))))
    throw new Error('Conclua a configuração deste arquivo primeiro.');
  replaceJSON(file,{version:1,root:realpathSync(DATA_DIR),intervalSeconds,enabled});
  return {enabled};
}

export function writeScheduleStatus(status:ScheduleStatus) {
  replaceJSON(join(DATA_DIR,'desktop-schedule-status.json'),statusSchema.parse(status));
}

export function scheduleOverview() {
  if (!consentPath()) return;
  const result = statusSchema.safeParse(privateJSON(join(DATA_DIR,'desktop-schedule-status.json')));
  const last = result.success ? result.data : undefined;
  if (last?.state === 'running' && Date.now() - last.startedAt > intervalSeconds*1000) {
    last.state = 'failed';
    last.detail = 'O ciclo anterior foi interrompido sem registrar a conclusão.';
  }
  return {enabled:scheduleEnabled(),installed:hasAgent(),last};
}

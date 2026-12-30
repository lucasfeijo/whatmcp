// Headless mode of WhatMCP.app. The supervisor owns the same SQLite lock as
// manual sync through the entire cycle, including retries and post-processing.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DATA_DIR, loadConfig } from '../config.ts';
import { openStoreRO } from '../db/index.ts';
import { tryAcquireSyncLock } from '../sync-lock.ts';
import { scheduleEnabled, scheduleOverview, writeScheduleStatus } from './schedule.ts';

type State = Parameters<typeof writeScheduleStatus>[0]['state'];
type Stage = 'capture' | 'index' | 'audio' | 'publish' | 'embed';

async function scheduled(): Promise<number> {
  if (process.platform !== 'darwin' || !['existing', 'archive'].includes(process.env.WHATMCP_DESKTOP_MODE ?? '') ||
      !['WHATMCP_HOME', 'WHATMCP_USER_HOME', 'WHATMCP_COLLECTOR', 'WHATMCP_DESKTOP_DATA']
        .every(key => isAbsolute(process.env[key] ?? ''))) return 1;
  const startedAt = Date.now();
  function status(state: State, detail: string, code = 0): number {
    writeScheduleStatus({ startedAt, ...(state === 'running' ? {} : { finishedAt: Date.now() }), state, detail });
    return code;
  }
  if (!scheduleEnabled()) return 0;
  const release = tryAcquireSyncLock();
  if (!release) {
    if (scheduleOverview()?.last?.state === 'running') return 75;
    return status('skipped', 'Outra operação está usando o arquivo.', 75);
  }

  const abort = new AbortController();
  const stop = (signal: NodeJS.Signals) => abort.abort(signal === 'SIGINT' ? 130 : 143);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const signal = abort.signal;
  let newMessages = 0;

  // A synchronous SQLite operation or a blocked native helper cannot service
  // timers. Run each step in its own group and wait for exit before unlocking.
  async function stage(kind: Stage, timeoutMs: number, id: string, expiresAt = 0): Promise<number> {
    signal.throwIfAborted();
    if (!scheduleEnabled()) throw 76;
    const result = await new Promise<number>((resolve) => {
      const child = fork(join(import.meta.dirname, 'scheduled-stage.ts'), [kind, id, String(expiresAt)], {
        detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let stopped = 0;
      function cancel(code: number) {
        if (stopped) return;
        stopped = code;
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
        }
      }
      const cancelStage = () => cancel(signal.reason);
      signal.addEventListener('abort', cancelStage, { once: true });
      const deadline = setTimeout(() => cancel(124), Math.max(1, timeoutMs));
      const check = setInterval(() => {
        try { if (!scheduleEnabled()) cancel(76); } catch { cancel(76); }
      }, 1000);
      child.on('message', (result: {newMessages?: number}) => {
        if (kind === 'index' && Number.isSafeInteger(result?.newMessages)) newMessages = result.newMessages!;
      });
      child.once('error', () => cancel(1));
      child.once('close', code => {
        signal.removeEventListener('abort', cancelStage);
        clearInterval(check);
        clearTimeout(deadline);
        resolve(stopped || (code ?? 1));
      });
    });
    signal.throwIfAborted();
    if (result === 76) throw 76;
    return result;
  }

  let imported = false;
  try {
    const cfg = loadConfig();
    if (cfg.sourceType !== 'chatstorage') return status('failed', 'Fonte incompatível com o macOS.', 1);
    // Fail closed if the profile disappeared or requires a schema migration.
    openStoreRO(cfg.store).close();
    const timeout = Math.floor((cfg.syncTimeoutMinutes ?? 10) * 60_000);
    const expiresAt = Date.now() + Math.min(300_000, timeout);
    status('running', 'Lendo o WhatsApp.');
    for (let attempt = 0; ; attempt++) {
      const id = randomUUID();
      const output = join(DATA_DIR, 'captures', id);
      try {
        const capture = await stage('capture', expiresAt - Date.now(), id, expiresAt);
        if (capture === 78 && attempt === 0 && expiresAt - Date.now() > 2000) {
          await delay(1000, undefined, { signal });
          continue;
        }
        if (capture === 78) return status('failed', 'O banco do WhatsApp mudou durante a cópia. Nova tentativa no próximo ciclo.', 1);
        if (capture === 77) return status('failed', 'Confira se o WhatsApp está conectado e se o WhatMCP tem acesso aos dados dele.', 1);
        if (capture === 124) return status('failed', 'A leitura do WhatsApp excedeu o tempo limite.', 124);
        if (capture) return status('failed', 'Não foi possível copiar os dados do WhatsApp.', 1);

        status('running', 'Atualizando o arquivo local.');
        const index = await stage('index', timeout, id);
        if (index === 124) return status('failed', 'A importação excedeu o tempo limite.', 124);
        if (index) return status('failed', 'Não foi possível importar as mensagens.', 1);
        imported = true;
        break;
      } finally { rmSync(output, { recursive: true, force: true }); }
    }

    const pending: string[] = [];
    const id = randomUUID();
    if (cfg.transcriptionModel) {
      status('running', 'Transcrevendo áudios.');
      if (await stage('audio', 90 * 60_000, id)) pending.push('transcrição');
    }
    if (!cfg.transcriptionModel || pending.length) {
      status('running', 'Atualizando o índice de áudios.');
      if (await stage('publish', timeout, id)) pending.push('índice de áudios');
    }
    if (cfg.openaiKey) {
      status('running', 'Atualizando a busca semântica.');
      if (await stage('embed', timeout, id)) pending.push('busca semântica');
    }
    const summary = newMessages === 1 ? '1 mensagem nova.' : newMessages + ' mensagens novas.';
    if (pending.length) return status('partial', summary + ' Falha em ' + pending.join(' e ') + '.', 2);
    return status('done', summary);
  } catch (error) {
    if (signal.aborted) return status(imported ? 'partial' : 'failed', 'Sincronização interrompida.', signal.reason);
    if (error === 76) return status(imported ? 'partial' : 'skipped', 'Sincronização automática desativada.');
    return status(imported ? 'partial' : 'failed', 'Confira o arquivo e as configurações no WhatMCP.', imported ? 2 : 1);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    release();
  }
}

process.exitCode = await scheduled().catch(() => 1);

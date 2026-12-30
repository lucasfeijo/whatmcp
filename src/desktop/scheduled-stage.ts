import { join } from 'node:path';
import { DATA_DIR, loadConfig } from '../config.ts';
import { openStore } from '../db/index.ts';
import { processImportedArchive } from '../index/post-import.ts';
import { refreshAudioMedia, runTranscription } from '../transcription/worker.ts';
import { prepareReadyCandidates, publishCandidates, reconcileProjectionModel } from '../transcription/projection.ts';
import { captureMac, importMac, macMedia } from './mac-capture.ts';
import { scheduleEnabled } from './schedule.ts';

// Only the supervisor spawns stages. No arbitrary paths or commands cross IPC.
// Reserve 76 for revoked authorization, 77 for source access, 78 for a moving database.
async function run(): Promise<number> {
  if (!process.send || process.platform !== 'darwin' || !scheduleEnabled()) return 76;
  const [, , stage, id, expires] = process.argv;
  if (!/^[a-f0-9-]{36}$/.test(id)) return 1;
  const output = join(DATA_DIR, 'captures', id);
  const cfg = loadConfig();
  cfg.mediaRoots = { ...cfg.mediaRoots, macos: macMedia };
  switch (stage) {
    case 'capture': {
      const expiresAt = Number(expires);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 300_000) return 124;
      if (!scheduleEnabled()) return 76;
      try {
        captureMac(output, expiresAt);
      } catch (error) {
        const e = error as NodeJS.ErrnoException & {stderr?: string};
        if (e.code === 'ETIMEDOUT' || /authorization.*expired/i.test(e.stderr ?? '')) return 124;
        if (/Source changed during capture|database kept changing|Capture is inconsistent/i.test(e.stderr ?? '')) return 78;
        if (/Cannot read WhatsApp source|check access|ChatStorage.sqlite was not found/i.test(e.stderr ?? '')) return 77;
        return 1;
      }
      return 0;
    }
    case 'index': {
      const { newMessages } = importMac(cfg.store, output);
      process.send({ newMessages });
      return 0;
    }
    case 'audio': {
      // Scheduled batches follow the configured model even when automatic
      // transcription after *manual* imports is disabled.
      const result = await runTranscription(cfg, { limit: cfg.transcriptionBatchSize });
      return result.failed ? 1 : 0;
    }
    case 'publish': {
      // runTranscription normally refreshes inventory and publishes transcripts.
      // Recover committed work after interrupted audio and index copied media
      // even when no transcription model is enabled.
      const db = openStore(cfg.store);
      try {
        await refreshAudioMedia(db, cfg);
        reconcileProjectionModel(db, cfg.transcriptionModel ?? null, cfg.transcriptionDefaultLanguage);
        for (;;) {
          const prepared = prepareReadyCandidates(db, cfg, 100);
          const published = publishCandidates(db, cfg, 100);
          if (!prepared && !published) break;
        }
      } finally { db.close(); }
      return 0;
    }
    case 'embed':
      await processImportedArchive(cfg, { skipTranscription: true });
      return 0;
    default: return 1;
  }
}

// Do not forward provider responses, file names, credentials or message text.
process.exitCode = await run().catch(() => 1);

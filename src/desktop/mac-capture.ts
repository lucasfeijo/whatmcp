import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../config.ts';
import { runIndex } from '../index/indexer.ts';

export const macMedia = join(DATA_DIR, 'media', 'macos');

// Both manual and scheduled jobs use the same native reader. Callers own the
// lifetime of the private output folder, including cancellation and timeout.
export function captureMac(output: string, expiresAt: number) {
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
    throw new Error('Capture authorization expired; authorize again in Settings.');
  }
  const collector = process.env.WHATMCP_COLLECTOR;
  if (!collector) throw new Error('macOS collector is not bundled');
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const receipt = JSON.parse(execFileSync(collector, [], {
    input: JSON.stringify({ sourceHome: process.env.WHATMCP_USER_HOME, output, mediaOutput: macMedia, expiresAt }),
    encoding: 'utf8', timeout: Math.max(1, expiresAt - Date.now()), maxBuffer: 65536,
    stdio: ['pipe', 'pipe', 'pipe'], killSignal: 'SIGKILL',
  }));
  if (receipt.snapshot !== join(output, 'ChatStorage.sqlite')) throw new Error('Invalid capture snapshot');
}

export function importMac(store: string, output: string, onProgress?: (message: string) => void) {
  return runIndex(store, {
    chatstorage: '', snapshotPath: join(output, 'ChatStorage.sqlite'), mediaSourceId: 'macos', onProgress,
  });
}

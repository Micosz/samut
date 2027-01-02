import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface UpdateItem {
  id: 'protheon' | 'codex';
  name: string;
  current: string;
  latest: string;
  command: string;
}

export interface UpdateStatus {
  checkedAt: number | null;
  updates: UpdateItem[];
}

export type CheckUpdates = (installed: { codex?: string | null }) => Promise<UpdateItem[]>;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function run(file: string, args: string[], cwd: string, timeout = 8_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, timeout, killSignal: 'SIGKILL', maxBuffer: 64_000 }, (error, stdout) => {
      if (error) return resolve(null);
      const out = stdout.trim();
      resolve(out || null);
    });
  });
}

/** Extracts the first major.minor.patch tuple from strings like "codex-cli 0.165.0". */
export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isNewerVersion(latest: string | null | undefined, current: string | null | undefined): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return false;
}

/** Read-only check: compares HEAD with origin/main and installed Codex version with npm registry. */
export async function checkForUpdates(installed: { codex?: string | null }): Promise<UpdateItem[]> {
  const items: UpdateItem[] = [];
  const tasks: Promise<void>[] = [];

  if (existsSync(join(repoRoot, '.git'))) {
    tasks.push((async () => {
      const [localHead, remoteLine] = await Promise.all([
        run('git', ['rev-parse', 'HEAD'], repoRoot),
        run('git', ['ls-remote', 'origin', 'refs/heads/main'], repoRoot),
      ]);
      const remoteHead = remoteLine?.split(/\s+/)[0] ?? null;
      if (localHead && remoteHead && /^[0-9a-f]{40}$/i.test(remoteHead) && localHead !== remoteHead) {
        items.push({
          id: 'protheon',
          name: 'Protheon',
          current: localHead.slice(0, 7),
          latest: remoteHead.slice(0, 7),
          command: 'git pull origin main',
        });
      }
    })());
  }

  if (installed.codex) {
    tasks.push((async () => {
      const latest = await run('npm', ['view', '@openai/codex', 'version'], repoRoot);
      const currentVer = parseSemver(installed.codex);
      if (latest && currentVer && isNewerVersion(latest, installed.codex)) {
        items.push({
          id: 'codex',
          name: 'Codex CLI',
          current: currentVer.join('.'),
          latest: latest.trim(),
          command: 'npm install -g @openai/codex',
        });
      }
    })());
  }

  await Promise.all(tasks);
  return items;
}

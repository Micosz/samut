import { homedir } from 'node:os';
import { join } from 'node:path';
import { createClaude } from './claude.ts';
import { readPort, runCli } from './cli.ts';
import { createCodex } from './codex.ts';
import { createGemini } from './gemini.ts';

const dataDir = process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut');

await runCli(() => ({
  home: homedir(),
  dataDir,
  workspacesDir: process.env.SAMUT_WORKSPACES_DIR ?? join(homedir(), 'Samut'),
  // Another data folder is a second Protheon, and sharing backups would make the two lock each other out.
  defaultBackupFolder: process.env.SAMUT_DATA_DIR ? undefined : join(homedir(), 'Protheon Backups'),
  port: readPort(),
  suggestAllAgents: true,
  checkUpdatesInBackground: true,
  agents: { claude: createClaude(dataDir), codex: createCodex(dataDir), gemini: createGemini(dataDir) },
}));

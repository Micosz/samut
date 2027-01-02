import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentName } from './agent.ts';
import { childEnv } from './process-group.ts';

export function cleanSuggestion(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const line = raw.replace(/\s+/g, ' ').trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!line) return null;
  return line.slice(0, 500);
}

/** True when quota is safe for an optional background follow-up suggestion (< 80% used and not exhausted). */
export async function canSuggestForAgent(agent: Agent): Promise<boolean> {
  const quota = await agent.quota().catch(() => null);
  if (!quota) return true;
  if (quota.exhausted) return false;
  return quota.windows.every((w) => w.usedPercent < 80);
}

/** Runs one read-only, toolless same-agent prompt in an empty temp folder to guess the next user question. */
export async function generateFollowUpSuggestion(
  agentName: AgentName,
  agent: Agent,
  question: string,
  answer: string,
): Promise<string | null> {
  if (agentName === 'claude') return null; // Claude uses --prompt-suggestions on the main turn.
  if (!(await canSuggestForAgent(agent))) return null;
  const dir = mkdtempSync(join(tmpdir(), 'protheon-suggest-'));
  try {
    const cmd = agent.command({ workspace: dir, runDir: dir, network: false, attachments: [], readOnly: true, sessionId: null, model: null, effort: null });
    const prompt = [
      'Suggest ONE short, helpful next question the user might ask next (same language as the conversation).',
      'Reply with only the single question sentence, no quotes, no preamble.',
      `User: ${question.slice(0, 1200)}`,
      `Assistant: ${answer.slice(0, 1800)}`,
    ].join('\n');
    const stdout = await new Promise<string | null>((resolve) => {
      const child = execFile(
        cmd.file,
        cmd.args,
        { cwd: dir, env: { ...childEnv(dir), ...cmd.env }, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 512_000 },
        (error, out) => resolve(error ? null : out),
      );
      child.stdin?.end(prompt);
    });
    cmd.cleanUp?.();
    if (!stdout) return null;
    const parts: string[] = [];
    for (const line of stdout.split('\n')) {
      try {
        for (const ev of agent.parse(JSON.parse(line))) {
          if (ev.type === 'text') parts.push(ev.payload.text);
        }
      } catch {}
    }
    return cleanSuggestion(parts.join(' '));
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

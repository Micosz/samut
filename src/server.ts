import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { agentNames, type AgentModel, type AgentName, type Agents, type AgentStatus } from './agent.ts';
import { createAttachments } from './attachments.ts';
import { createBackups } from './backup.ts';
import { askCalendar, defaultCalendarReader, defaultCalendarStatus, localYmd, type CalendarClaudeRunner, type CalendarReaderFn, type CalendarStatusFn } from './calendar-ask.ts';
import { DEFAULT_KAIROTIC_URL, kairoticCredentials, normalizeKairoticUrl, readKairoticEvents } from './kairotic-calendar.ts';
import { listSubtasks, type CopyStatus } from './coordinator.ts';
import { applyCopyChanges, inspectCopy, MergeConflictError, removeFolderCopy, undoAccept, type CopyCommand } from './copies.ts';
import { openDb } from './db.ts';
import { summarizeRecords } from './history.ts';
import { parseScheduleDraft } from './schedule-draft.ts';
import { generateFollowUpSuggestion } from './suggestions.ts';
import { checkForUpdates, type CheckUpdates, type UpdateStatus } from './updates.ts';
import { pickDefaultModel, readDefaultModels, saveDefaultModels, type DefaultModelScope } from './default-models.ts';
import { AppError } from './errors.ts';
import { exportChatMarkdown, exportDisposition } from './export.ts';
import { fileExistsInside, listFiles, MAX_PDF, readFileInside } from './files.ts';
import { forkChat } from './fork.ts';
import { copyRepository, readRepository } from './github.ts';
import { createLease } from './lease.ts';
import { readLinks, savedLinks } from './links.ts';
import { findOfficeTools } from './office.ts';
import { createOfficePreviewer, MAX_OFFICE_PREVIEW, OFFICE_PREVIEW_EXTENSIONS, officePreviewPolicy, type OfficePreviewConverter } from './office-preview.ts';
import { injectPickerScript } from './preview-picker.ts';
import { expireStaleRequests, listChatRequests, readVerifiedApprovedFile, type FileRequestDetail } from './requests.ts';
import { createRunner, type RunEvent } from './runner.ts';
import { createScheduler, nextScheduleAt, scheduleColumns, type ScheduleRow } from './schedules.ts';
import { listSkills } from './skills.ts';
import { createSnapshots } from './snapshot.ts';
import { autoWebRequest, webRequest, type ReadWebPage } from './web-page.ts';
import { checkWorkspace, defaultForbidden, recheckWorkspace, type WorkspaceRules } from './workspace.ts';

export type ServerOptions = {
  dataDir: string;
  workspacesDir: string;
  home: string;
  /** Used until the user chooses a backup folder or clears it. */
  defaultBackupFolder?: string;
  port: number;
  agents: Agents;
  forbidden?: string[];
  stopDelayMs?: number;
  timeoutMs?: number;
  copyTimeoutMs?: number;
  minFreeBytes?: number;
  copyCommand?: CopyCommand;
  officePreviewConverter?: OfficePreviewConverter;
  reportBatchMs?: number;
  scheduleMs?: number;
  maxSnapshotFile?: number;
  now?: () => number;
  deviceName?: string;
  leaseMs?: number;
  /** The server takes sign-ins and shows its page, but still checks the agents. Until then the API answers `starting`. */
  onListen?(loginUrl: string): void;
  /** Run initial agent sandbox checks after the server becomes ready, so the page opens immediately. */
  checkAgentsInBackground?: boolean;
  suggestAllAgents?: boolean;
  readWebPage?: ReadWebPage;
  checkUpdates?: CheckUpdates;
  checkUpdatesInBackground?: boolean;
  calendarClaude?: CalendarClaudeRunner;
  calendarReader?: CalendarReaderFn;
  calendarStatus?: CalendarStatusFn;
  calendarFetch?: typeof fetch;
  allowLoopbackCalendar?: boolean;
  onRunEnd?(run: { chatId: string; title: string; status: string }): void;
};

const MAX_BODY = 2 * 1024 * 1024;
const TOKEN_LIFE = 60_000;
const LIBRARY_PAGE_SIZE = 100;
const LIBRARY_EXTENSIONS: Record<string, string[]> = {
  pages: ['.html', '.htm'],
  documents: ['.md', '.txt', '.pdf', '.docx'],
  images: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'],
  data: ['.csv', '.json', '.xlsx'],
};
const ALL_LIBRARY_EXTENSIONS = Object.values(LIBRARY_EXTENSIONS).flat();
const extMatch = (exts: string[]) => `(${exts.map((ext) => `lower(path) LIKE '%${ext}'`).join(' OR ')})`;
const headers = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
/** A page made by an agent. It gets an origin of its own, so it cannot use Protheon, and no way to load or send anything. */
const previewPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
/** A PDF viewed beside the chat inside Protheon.app. WebKit refuses PDFs in a sandboxed iframe; CSP blocks scripts and network. */
const pdfPolicy = "default-src 'none'; frame-ancestors 'self'";
const looks: Record<string, string[]> = { theme: ['light', 'dark', 'auto'], sidebar: ['open', 'closed'], figure: ['cloud', 'grass'], quotaMode: ['manual', 'switch', 'resume'] }; // The first is the default.
const files: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/pane.js': ['pane.js', 'text/javascript; charset=utf-8'],
  '/render.js': ['render.js', 'text/javascript; charset=utf-8'],
  '/find.js': ['find.js', 'text/javascript; charset=utf-8'],
  '/usage.js': ['usage.js', 'text/javascript; charset=utf-8'],
  '/composer.js': ['composer.js', 'text/javascript; charset=utf-8'],
  '/picker.js': ['picker.js', 'text/javascript; charset=utf-8'],
  '/water.js': ['water.js', 'text/javascript; charset=utf-8'],
  '/figures.js': ['figures.js', 'text/javascript; charset=utf-8'],
  '/fonts/newsreader.woff2': ['fonts/newsreader.woff2', 'font/woff2'],
  '/fonts/newsreader-italic.woff2': ['fonts/newsreader-italic.woff2', 'font/woff2'],
  '/fonts/noto-serif-thai.woff2': ['fonts/noto-serif-thai.woff2', 'font/woff2'],
  '/fonts/google-sans-code.woff2': ['fonts/google-sans-code.woff2', 'font/woff2'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const bad = (message: string) => new AppError(400, 'invalid_input', message);

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AppError(413, 'too_large', 'The message is too long');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw bad('The request is not valid');
}

function readMessage(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw bad('Type a message');
  if (value.length > 200_000) throw new AppError(413, 'too_large', 'The message is longer than 200,000 characters');
  return value;
}

function readTitle(value: unknown, kind = 'chat'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw bad(`A ${kind} name needs 1 to 200 characters`);
  return value.trim();
}

function readInstructions(value: unknown): string {
  if (typeof value !== 'string' || value.length > 16_000) throw bad('Project instructions can have up to 16,000 characters'); // As in the Claude app.
  return value.trim();
}

function readAgent(value: unknown): AgentName {
  const name = agentNames.find((known) => known === value);
  if (!name) throw bad('Choose an agent');
  return name;
}

/** Null when a project leaves the choice open. */
const readProjectAgent = (value: unknown) => (value === null || value === '' ? null : readAgent(value));

function readModel(value: unknown): string | null {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._\[\]-]{1,64}$/.test(value)) throw bad('That model name is not valid');
  return value;
}

function readOptions({ model, effort }: Record<string, unknown>) {
  if (effort !== undefined && effort !== '' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort))) throw bad('That effort level is not valid');
  return { model: readModel(model), effort: effort ? String(effort) : null };
}

export async function startServer(options: ServerOptions) {
  const db = openDb(options.dataDir);
  const backups = createBackups({ db, dataDir: options.dataDir, deviceName: options.deviceName, now: options.now });
  const officePreview = createOfficePreviewer(options.officePreviewConverter);
  const lease = createLease(backups, options.leaseMs);
  const rules: WorkspaceRules = {
    home: options.home,
    dataDir: options.dataDir,
    workspacesDir: options.workspacesDir,
    forbidden: options.forbidden ?? defaultForbidden(options.home),
    backupFolder: backups.folder,
  };
  const usedPaths = () => [
    ...db.all<{ workspace: string }>('SELECT workspace FROM chats UNION SELECT workspace FROM projects UNION SELECT workspace FROM schedules').map((chat) => chat.workspace),
    ...db.all<{ links: string }>('SELECT links FROM projects').flatMap((project) => savedLinks(project.links)),
  ];
  const session = randomBytes(32).toString('base64url');
  const tokens = new Map<string, number>();
  const streams = new Set<ServerResponse>();
  let ready = false;

  const readLooks = () => Object.fromEntries(Object.entries(looks).map(([key, [standard]]) => [key, db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value ?? standard]));
  const statuses: Partial<Record<AgentName, AgentStatus>> = {};
  const checking = new Set<AgentName>();
  const models: Partial<Record<AgentName, AgentModel[]>> = {};
  const checkOneAgent = async (name: AgentName, agent: Agents[AgentName]) => {
    if (!agent) return;
    checking.add(name);
    try {
      statuses[name] = await agent.check();
      delete models[name]; // The plan may have changed.
    } finally {
      checking.delete(name);
    }
    if (ready) {
      const event: RunEvent = { id: 0, chatId: '', runId: '', type: 'agents', payload: readStatus(), createdAt: Date.now() };
      streams.forEach((res) => writeEvent(res, event));
    }
  };
  const checkAgents = () => Promise.all(Object.entries(options.agents).map(([name, agent]) => checkOneAgent(name as AgentName, agent)));
  const readStatus = () => ({
    ...readLooks(),
    defaultModels: readDefaultModels(db),
    lease: lease.state(),
    agents: agentNames.map((name) => {
      if (checking.has(name)) return { name, available: false, checking: true, version: null, problem: null };
      const { version, problem } = statuses[name]
        ?? { version: null, problem: { code: 'agent_missing', message: 'This version of Protheon does not support it' } };
      return { name, available: !problem, checking: false, version, problem: problem ?? null };
    }),
  });

  const writeEvent = (res: ServerResponse, event: RunEvent) => {
    res.write(`${event.id ? `id: ${event.id}\n` : ''}data: ${JSON.stringify(event)}\n\n`);
    if (res.writableLength > 10 * 1024 * 1024) res.destroy(); // A stuck page reconnects and catches up.
  };
  const snapshots = createSnapshots(join(options.dataDir, 'snapshots'), options.maxSnapshotFile);
  const attachments = createAttachments(db, options.dataDir);
  const runner = createRunner({
    db, rules, snapshots, attachments,
    dataDir: options.dataDir,
    workspacesDir: options.workspacesDir,
    agents: options.agents,
    stopDelayMs: options.stopDelayMs ?? 5000,
    timeoutMs: options.timeoutMs ?? 60 * 60 * 1000,
    copyTimeoutMs: options.copyTimeoutMs,
    minFreeBytes: options.minFreeBytes,
    copyCommand: options.copyCommand,
    readWebPage: options.readWebPage,
    reportBatchMs: options.reportBatchMs,
    now: options.now,
    canWrite: () => lease.state().state !== 'locked' && lease.state().state !== 'choose',
    officeAvailable: (name) => statuses[name]?.officeOk !== false,
    defaultModel: async (agentName: AgentName, scope: DefaultModelScope) => {
      const defaults = readDefaultModels(db);
      if (!defaults[scope][agentName]) return null;
      if (!models[agentName] && options.agents[agentName]) {
        const list = await options.agents[agentName]!.models().catch(() => null);
        if (list) models[agentName] = list;
      }
      return pickDefaultModel(defaults, scope, agentName, models[agentName]);
    },
    onEvent: (event) => streams.forEach((res) => writeEvent(res, event)),
    onEnd: ({ chatId, status }) => {
      options.onRunEnd?.({ chatId, status, title: findChat(chatId).title });
      if (status === 'succeeded' && options.suggestAllAgents) {
        const last = db.get<{ id: string; agent: AgentName; kind: string; prompt_seq: number }>(
          'SELECT id, agent, kind, prompt_seq FROM runs WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1', chatId);
        if (last && last.kind === 'chat' && last.agent !== 'claude') {
          const agent = options.agents[last.agent];
          const question = db.get<{ text: string }>('SELECT text FROM messages WHERE chat_id = ? AND seq = ?', chatId, last.prompt_seq)?.text ?? '';
          const answer = db.get<{ text: string }>("SELECT text FROM messages WHERE run_id = ? AND author != 'user' ORDER BY seq DESC LIMIT 1", last.id)?.text ?? '';
          if (agent && question && answer) {
            void generateFollowUpSuggestion(last.agent, agent, question, answer).then((text) => {
              if (!text) return;
              const createdAt = nowFn();
              const payload = { text };
              const { lastInsertRowid } = db.run(
                'INSERT INTO run_events (run_id, type, payload, created_at) VALUES (?, ?, ?, ?)',
                last.id, 'suggestion', JSON.stringify(payload), createdAt);
              const event = { id: Number(lastInsertRowid), chatId, runId: last.id, type: 'suggestion', payload, createdAt };
              streams.forEach((res) => writeEvent(res, event));
            }).catch(() => {});
          }
        }
      }
      if (status !== 'quota_exhausted') return;
      const mode = db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'quotaMode'")?.value ?? 'manual';
      if (mode !== 'resume') return;
      const last = db.get<{ id: string; agent: AgentName; model: string | null; effort: string | null; kind: string }>(
        'SELECT id, agent, model, effort, kind FROM runs WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1', chatId);
      if (!last || last.kind !== 'chat' || retriedOnQuota.has(last.id)) return;
      void scheduleQuotaResume(chatId, last);
    },
  });
  const nowFn = options.now ?? Date.now;
  let updateStatus: UpdateStatus = { checkedAt: null, updates: [] };
  const runUpdateCheck = async (): Promise<UpdateStatus> => {
    try {
      const checker = options.checkUpdates ?? checkForUpdates;
      const updates = await checker({ codex: statuses.codex?.version ?? null });
      updateStatus = { checkedAt: nowFn(), updates };
    } catch {
      updateStatus = { checkedAt: nowFn(), updates: updateStatus.updates };
    }
    return updateStatus;
  };
  const scheduleQuotaResume = (chatId: string, last: { id: string; agent: AgentName; model: string | null; effort: string | null }): Promise<{ scheduledAt: number | null; reason?: string }> => {
    if (retriedOnQuota.has(last.id)) return Promise.resolve({ scheduledAt: null, reason: 'Already scheduled to resume once' });
    const agent = options.agents[last.agent];
    if (!agent) return Promise.resolve({ scheduledAt: null, reason: 'Agent is not available' });
    return agent.quota().then((q) => {
      const nextReset = q?.windows.map((w) => w.resetsAt).filter((t): t is number => typeof t === 'number' && t > nowFn()).sort((a, b) => a - b)[0];
      if (!nextReset || nextReset - nowFn() > 12 * 3600_000) {
        return { scheduledAt: null, reason: 'No reset time within 12 hours' };
      }
      retriedOnQuota.add(last.id);
      const timer = setTimeout(() => {
        quotaTimers.delete(chatId);
        const stillLatest = db.get<{ id: string }>('SELECT id FROM runs WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1', chatId)?.id === last.id;
        if (stillLatest && ready && lease.state().state !== 'locked' && lease.state().state !== 'choose') {
          void runner.send(chatId, last.agent, { model: last.model, effort: last.effort }, { type: 'retry', runId: last.id }).catch(() => {});
        }
      }, Math.max(1000, nextReset - nowFn()));
      timer.unref?.();
      const prev = quotaTimers.get(chatId);
      if (prev) clearTimeout(prev);
      quotaTimers.set(chatId, timer);
      return { scheduledAt: nextReset };
    }).catch(() => ({ scheduledAt: null, reason: 'Could not read quota reset time' }));
  };
  const retriedOnQuota = new Set<string>();
  const quotaTimers = new Map<string, NodeJS.Timeout>();
  const scheduler = createScheduler({
    db, agents: options.agents, rules, now: nowFn,
    intervalMs: options.scheduleMs ?? 30_000,
    canRun: () => ready && lease.state().state !== 'locked' && lease.state().state !== 'choose',
    send: (chatId, agentName, opts, task) => runner.send(chatId, agentName, opts, task),
  });
  const showSchedule = (row: ScheduleRow) => ({ ...row, network: Boolean(row.network), enabled: Boolean(row.enabled) });
  const findSchedule = (scheduleId: string) => {
    const row = db.get<ScheduleRow>(`SELECT ${scheduleColumns} FROM schedules WHERE id = ?`, scheduleId);
    if (!row) throw new AppError(404, 'not_found', 'This schedule was not found');
    return row;
  };
  const readScheduleDays = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 127) throw bad('Choose at least one day of the week');
    return value;
  };
  const readMinuteOfDay = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1439) throw bad('That time of day is not valid');
    return value;
  };

  type ChatRow = {
    id: string; title: string; workspace: string; network: number; starred: number;
    projectId: string | null; role: 'chat' | 'coordinator' | 'task'; parentChatId: string | null;
    closedAt: number | null; copyWorkspace: string | null; copyBaseSnapshot: string | null;
    copyStatus: CopyStatus | null; copyReason: string | null; copyIndependent: number;
    acceptSnapshot: string | null; acceptedSnapshot: string | null; createdAt: number; updatedAt: number;
  };
  const chatColumns = `id, title, workspace, network, starred, project_id AS projectId, role, parent_chat_id AS parentChatId,
    closed_at AS closedAt, copy_workspace AS copyWorkspace, copy_base_snapshot AS copyBaseSnapshot,
    copy_status AS copyStatus, copy_reason AS copyReason, copy_independent AS copyIndependent,
    accept_snapshot AS acceptSnapshot, accepted_snapshot AS acceptedSnapshot, created_at AS createdAt, updated_at AS updatedAt`;
  const findChat = (id: string) => {
    const chat = db.get<ChatRow>(`SELECT ${chatColumns} FROM chats WHERE id = ?`, id);
    if (!chat) throw new AppError(404, 'not_found', 'This chat was not found');
    const { copyWorkspace, copyBaseSnapshot, copyIndependent, acceptSnapshot, acceptedSnapshot, ...rest } = chat;
    return {
      ...rest,
      network: Boolean(chat.network),
      starred: Boolean(chat.starred),
      independent: copyIndependent === 1,
      hasCopy: Boolean(copyWorkspace && existsSync(copyWorkspace)),
      undoAvailable: Boolean(acceptSnapshot),
      workspaceMissing: !existsSync(chat.workspace),
      _copyWorkspace: copyWorkspace,
      _copyBaseSnapshot: copyBaseSnapshot,
      _acceptSnapshot: acceptSnapshot,
      _acceptedSnapshot: acceptedSnapshot,
    };
  };
  const publicChat = ({ _copyWorkspace, _copyBaseSnapshot, _acceptSnapshot, _acceptedSnapshot, ...chat }: ReturnType<typeof findChat>) => chat;
  const activeWorkspaceOf = (chat: ReturnType<typeof findChat>) =>
    chat._copyWorkspace && existsSync(chat._copyWorkspace) ? chat._copyWorkspace : chat.workspace;
  type ProjectRow = { id: string; name: string; workspace: string; instructions: string; agent: AgentName | null; links: string; autoStart: number; maxParallel: number; memory: string };
  const projectColumns = 'id, name, workspace, instructions, agent, links, auto_start AS autoStart, max_parallel AS maxParallel, memory';
  const showProject = ({ links, autoStart, ...project }: ProjectRow) => ({ ...project, autoStart: Boolean(autoStart), links: savedLinks(links).map((path) => ({ path, missing: !existsSync(path) })) });
  const readMaxParallel = (value: unknown) => {
    if (value === undefined) return 2;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3) throw bad('Parallel tasks must be 1, 2 or 3');
    return value;
  };
  const findProject = (id: unknown) => {
    const project = typeof id === 'string' && db.get<ProjectRow>(`SELECT ${projectColumns} FROM projects WHERE id = ?`, id);
    if (!project) throw new AppError(404, 'not_found', 'This project was not found');
    return project;
  };
  const defaultWorkspace = (id: string) => {
    const folder = join(options.workspacesDir, id);
    mkdirSync(folder, { recursive: true });
    return realpathSync.native(folder);
  };
  /** The folder that a request names, or a new one named by `id`. */
  const readWorkspace = (value: unknown, id: string) => {
    if (value === undefined || value === '') return defaultWorkspace(id);
    if (typeof value !== 'string') throw bad('That folder is not valid');
    return checkWorkspace(value, rules);
  };
  type NewProject = { id: string; name: string; instructions: string; agent: AgentName | null; links: string[]; autoStart: boolean; maxParallel: number; memory: string };
  const addProject = (project: NewProject, workspace: string) => {
    db.run('INSERT INTO projects (id, name, workspace, instructions, agent, links, auto_start, max_parallel, memory, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      project.id, project.name, workspace, project.instructions, project.agent, JSON.stringify(project.links), project.autoStart ? 1 : 0, project.maxParallel, project.memory, Date.now());
    return showProject(findProject(project.id));
  };
  /** Projects whose repository is being copied, or was. Kept by project ID until Protheon closes. */
  const clones = new Map<string, { state: 'copying' | 'done' | 'failed'; message?: string; cancel: AbortController; ended: Promise<void> }>();
  /** A large repository takes longer than a request may, so the page asks how it goes. */
  const cloneProject = (project: NewProject, url: string) => {
    const folder = defaultWorkspace(project.id);
    const cancel = new AbortController();
    const work = async () => {
      try {
        await copyRepository(url, folder, options.home, cancel.signal);
        cancel.signal.throwIfAborted();
        lease.assertWritable(); // Another device may have taken over meanwhile.
        addProject(project, folder);
        clones.get(project.id)!.state = 'done';
      } catch (error) {
        if (!(error instanceof AppError)) console.error(error);
        rmSync(folder, { recursive: true, force: true });
        Object.assign(clones.get(project.id)!, { state: 'failed', message: error instanceof AppError ? error.message : "The repository couldn't be copied. See Terminal for details" });
      }
    };
    const clone = { state: 'copying' as const, cancel, ended: Promise.resolve() };
    clones.set(project.id, clone);
    clone.ended = work();
  };
  const eventsAfter = (id: number, chatId?: string) =>
    db.all<Omit<RunEvent, 'payload'> & { payload: string }>(
      `SELECT e.id, r.chat_id AS chatId, e.run_id AS runId, e.type, e.payload, e.created_at AS createdAt
       FROM run_events e JOIN runs r ON r.id = e.run_id
       WHERE e.id > ? ${chatId ? 'AND r.chat_id = ?' : ''} ORDER BY e.id`, ...(chatId ? [id, chatId] : [id]))
      .map((row): RunEvent => ({ ...row, payload: JSON.parse(row.payload) }));

  const readChat = (id: string) => {
    const events = eventsAfter(0, id);
    const hasFilesEvent = new Set(events.filter((event) => event.type === 'files').map((event) => event.runId));
    const counts = new Map<string, { added: number; changed: number; deleted: number }>();
    for (const row of db.all<{ runId: string; change: 'added' | 'changed' | 'deleted'; count: number }>(
      `SELECT f.run_id AS runId, f.change, count(*) AS count
       FROM run_files f JOIN runs r ON r.id = f.run_id
       WHERE r.chat_id = ? GROUP BY f.run_id, f.change`, id)) {
      const entry = counts.get(row.runId) ?? { added: 0, changed: 0, deleted: 0 };
      entry[row.change] = row.count;
      counts.set(row.runId, entry);
    }
    const chat = findChat(id);
    return {
      chat: publicChat(chat),
      messages: db.all<{ partial: number }>(
        `SELECT seq, run_id AS runId, author, kind, text, partial, created_at AS createdAt
         FROM messages WHERE chat_id = ? ORDER BY seq`, id).map((m) => ({ ...m, partial: Boolean(m.partial) })),
      runs: db.all<{ id: string; before: string | null; inCopy: number } & Record<string, unknown>>(
        `SELECT id, agent, model, effort, kind, origin, status, error_code AS errorCode, error_message AS errorMessage,
                before_snapshot AS before, in_copy AS inCopy, created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt, replaced_at AS replacedAt
         FROM runs WHERE chat_id = ? ORDER BY created_at, rowid`, id).map(({ before, inCopy, ...row }) => {
        const run = inCopy ? { ...row, inCopy: true } : row;
        const files = hasFilesEvent.has(run.id) ? undefined : counts.get(run.id);
        return files ? { ...run, files, restorable: Boolean(before) } : run;
      }),
      attachments: attachments.list(id),
      queued: db.all<{ id: string; agent: AgentName; model: string | null; effort: string | null; text: string; problem: string | null; paused: number; createdAt: number }>(
        'SELECT id, agent, model, effort, text, problem, paused, created_at AS createdAt FROM queued_messages WHERE chat_id = ? ORDER BY rowid', id)
        .map((row) => ({ ...row, paused: Boolean(row.paused) })),
      proposals: db.all<{
        id: string; runId: string; title: string; prompt: string; agent: AgentName;
        status: 'pending' | 'started' | 'dismissed'; reason: string | null; independent: number; taskChatId: string | null; createdAt: number;
      }>(`SELECT id, run_id AS runId, title, prompt, agent, status, reason, independent, task_chat_id AS taskChatId, created_at AS createdAt
          FROM task_proposals WHERE chat_id = ? ORDER BY rowid`, id).map((p) => ({ ...p, independent: p.independent === 1 })),
      memoryProposals: db.all<{ id: string; runId: string; text: string; status: 'pending' | 'saved' | 'dismissed'; createdAt: number }>(
        'SELECT id, run_id AS runId, text, status, created_at AS createdAt FROM memory_proposals WHERE chat_id = ? ORDER BY rowid', id),
      tasks: chat.role === 'coordinator' ? listSubtasks(db, id) : [],
      requests: listChatRequests(db, id, (options.now ?? Date.now)()),
      events,
      live: runner.live(id),
      latestEventId: db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'run_events'")?.seq ?? 0,
    };
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    };
    const [, , kind, id, action] = url.pathname.split('/');
    const route = `${req.method} ${[kind, id && ':id', action].filter(Boolean).join('/')}`;

    const always = ['POST status', 'PUT settings', 'PATCH settings', 'POST lease/:id', 'POST runs/:id/stop', 'POST projects/:id/stop'];
    const choosing = lease.state().state === 'choose' && route === 'POST backups/:id';
    if (req.method !== 'GET' && req.method !== 'HEAD' && !always.includes(route) && !choosing) lease.assertWritable();

    switch (route) {
      case 'GET status':
        return reply(200, readStatus());
      case 'POST status':
        await checkAgents();
        return reply(200, readStatus());
      case 'GET quota': // Apart from the status, because reading it can take seconds.
        return reply(200, Object.fromEntries(await Promise.all(Object.entries(options.agents)
          .map(async ([name, agent]) => [name, checking.has(name as AgentName) || statuses[name as AgentName]?.problem ? null : await agent.quota()]))));
      case 'GET models': // Apart from the status for the same reason.
        return reply(200, Object.fromEntries(await Promise.all(Object.entries(options.agents).map(async ([key, agent]) => {
          const name = key as AgentName;
          if (!models[name] && !checking.has(name) && !statuses[name]?.problem) models[name] = await agent.models() ?? undefined;
          return [name, models[name] ?? []];
        }))));
      case 'GET skills':
        return reply(200, { skills: listSkills(options.home).map(({ name, description }) => ({ name, description })) });
      case 'GET memory':
        return reply(200, { text: db.get<{ text: string }>('SELECT text FROM memory WHERE id = 1')?.text ?? '' });
      case 'POST schedules/:id':
        if (id !== 'draft') throw new AppError(404, 'not_found', 'Not found');
        return reply(200, { draft: parseScheduleDraft(String((await readJson(req)).text ?? '')) });
      case 'GET schedules':
        return reply(200, { schedules: db.all<ScheduleRow>(`SELECT ${scheduleColumns} FROM schedules ORDER BY created_at, rowid`).map(showSchedule) });
      case 'POST schedules': {
        const body = await readJson(req);
        const name = readTitle(body.name, 'schedule');
        const text = readMessage(body.text);
        const agent = readAgent(body.agent);
        const { model, effort } = readOptions(body);
        const days = readScheduleDays(body.days);
        const minuteOfDay = readMinuteOfDay(body.minuteOfDay);
        const network = body.network ?? false;
        if (typeof network !== 'boolean') throw bad('The network setting is not valid');
        const enabled = body.enabled ?? true;
        if (typeof enabled !== 'boolean') throw bad('That enabled setting is not valid');
        const project = body.projectId ? findProject(body.projectId) : null;
        const scheduleId = randomUUID();
        const workspace = readWorkspace(body.workspace || project?.workspace, scheduleId);
        const createdAt = nowFn();
        const nextAt = enabled ? nextScheduleAt(days, minuteOfDay, createdAt) : null;
        db.run(
          `INSERT INTO schedules (id, name, text, agent, model, effort, workspace, project_id, network, days, minute_of_day, enabled, next_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          scheduleId, name, text, agent, model, effort, workspace, project?.id ?? null, network ? 1 : 0, days, minuteOfDay, enabled ? 1 : 0, nextAt, createdAt);
        return reply(201, { schedule: showSchedule(findSchedule(scheduleId)) });
      }
      case 'PATCH schedules/:id': {
        const row = findSchedule(id!);
        const body = await readJson(req);
        const name = body.name === undefined ? row.name : readTitle(body.name, 'schedule');
        const text = body.text === undefined ? row.text : readMessage(body.text);
        const agent = body.agent === undefined ? row.agent : readAgent(body.agent);
        const opts = (body.model !== undefined || body.effort !== undefined)
          ? readOptions({ model: body.model === undefined ? row.model : body.model, effort: body.effort === undefined ? row.effort : body.effort })
          : { model: row.model, effort: row.effort };
        const days = body.days === undefined ? row.days : readScheduleDays(body.days);
        const minuteOfDay = body.minuteOfDay === undefined ? row.minuteOfDay : readMinuteOfDay(body.minuteOfDay);
        const network = body.network === undefined ? Boolean(row.network) : body.network;
        if (typeof network !== 'boolean') throw bad('The network setting is not valid');
        const enabled = body.enabled === undefined ? Boolean(row.enabled) : body.enabled;
        if (typeof enabled !== 'boolean') throw bad('That enabled setting is not valid');
        const projectId = body.projectId === undefined ? row.projectId : body.projectId === null ? null : findProject(body.projectId).id;
        const workspace = body.workspace === undefined || body.workspace === row.workspace ? row.workspace : readWorkspace(body.workspace, row.id);
        const timingChanged = days !== row.days || minuteOfDay !== row.minuteOfDay || enabled !== Boolean(row.enabled);
        const nextAt = !enabled ? null : timingChanged ? nextScheduleAt(days, minuteOfDay, nowFn()) : row.nextAt;
        db.run(
          `UPDATE schedules SET name = ?, text = ?, agent = ?, model = ?, effort = ?, workspace = ?, project_id = ?, network = ?, days = ?, minute_of_day = ?, enabled = ?, next_at = ? WHERE id = ?`,
          name, text, agent, opts.model, opts.effort, workspace, projectId, network ? 1 : 0, days, minuteOfDay, enabled ? 1 : 0, nextAt, row.id);
        return reply(200, { schedule: showSchedule(findSchedule(row.id)) });
      }
      case 'DELETE schedules/:id':
        db.run('DELETE FROM schedules WHERE id = ?', findSchedule(id!).id);
        return reply(200, {});
      case 'POST schedules/:id/run':
        return reply(202, await scheduler.runNow(id!));
      case 'PUT memory': {
        const body = await readJson(req);
        if (typeof body.text !== 'string') throw bad('Memory must be text');
        if (body.text.length > 8000) throw bad('Memory can be up to 8,000 characters');
        db.run(
          'INSERT INTO memory (id, text, updated_at) VALUES (1, ?, ?) ON CONFLICT DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
          body.text, Date.now());
        return reply(200, { text: body.text });
      }
      case 'GET library': {
        const rawType = url.searchParams.get('type') ?? 'all';
        const type = rawType === '' ? 'all' : rawType;
        if (type !== 'all' && type !== 'other' && !Object.hasOwn(LIBRARY_EXTENSIONS, type)) throw bad('That file type is not valid');
        const rawPage = url.searchParams.get('page');
        let page = 1;
        if (rawPage !== null && rawPage !== '') {
          if (!/^[1-9]\d*$/.test(rawPage)) throw bad('That page number is not valid');
          page = Number(rawPage);
        }
        const offset = (page - 1) * LIBRARY_PAGE_SIZE;
        if (!Number.isSafeInteger(offset)) throw bad('That page number is not valid');
        const q = (url.searchParams.get('q') ?? '').slice(0, 200);
        const clauses = ["rn = 1", "everAdded = 1", "change != 'deleted'"];
        const params: (string | number)[] = [];
        if (type === 'other') clauses.push(`NOT ${extMatch(ALL_LIBRARY_EXTENSIONS)}`);
        else if (type !== 'all') clauses.push(extMatch(LIBRARY_EXTENSIONS[type]!));
        if (q) {
          clauses.push("path LIKE ? ESCAPE '\\'");
          params.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`);
        }
        params.push(LIBRARY_PAGE_SIZE + 1, offset);
        const rows = db.all<{
          path: string; workspace: string; chatId: string; chatTitle: string;
          projectId: string | null; runId: string; agent: AgentName; at: number;
        }>(`
          WITH latest AS (
            SELECT
              c.workspace,
              rf.path,
              rf.change,
              r.id AS runId,
              r.rowid AS runRowid,
              c.id AS chatId,
              c.title AS chatTitle,
              c.project_id AS projectId,
              r.agent,
              COALESCE(r.ended_at, r.created_at) AS at,
              MAX(CASE WHEN rf.change = 'added' THEN 1 ELSE 0 END)
                OVER (PARTITION BY c.workspace, rf.path) AS everAdded,
              ROW_NUMBER()
                OVER (PARTITION BY c.workspace, rf.path ORDER BY r.rowid DESC) AS rn
            FROM run_files rf
            JOIN runs r ON r.id = rf.run_id
            JOIN chats c ON c.id = r.chat_id
          )
          SELECT path, workspace, chatId, chatTitle, projectId, runId, agent, at
          FROM latest
          WHERE ${clauses.join(' AND ')}
          ORDER BY at DESC, runRowid DESC, path ASC
          LIMIT ? OFFSET ?`, ...params);
        const more = rows.length > LIBRARY_PAGE_SIZE;
        const files = await Promise.all(rows.slice(0, LIBRARY_PAGE_SIZE).map(async (row) => ({
          ...row,
          missing: !(await fileExistsInside(row.workspace, row.path)),
        })));
        return reply(200, { files, more });
      }
      case 'GET chats': {
        const query = `%${(url.searchParams.get('q') ?? '').slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`;
        return reply(200, {
          chats: db.all<ChatRow & { active: number; waitingApproval: number; lastRun: string | null }>( // max(rowid) picks the row that the other columns come from.
            `SELECT ${chatColumns},
               EXISTS (SELECT 1 FROM runs WHERE chat_id = chats.id AND status IN ('queued', 'running')) AS active,
               EXISTS (SELECT 1 FROM requests rq JOIN runs rr ON rr.id = rq.run_id WHERE rr.chat_id = chats.id AND rq.status = 'pending') AS waitingApproval,
               lastRun
             FROM chats LEFT JOIN (
               SELECT chat_id, max(rowid), json_object('agent', agent, 'kind', kind, 'status', status, 'errorMessage', error_message,
                 'startedAt', started_at, 'endedAt', ended_at) AS lastRun
               FROM runs WHERE kind != 'side' GROUP BY chat_id) ON chat_id = chats.id
             WHERE title LIKE ?1 ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages WHERE chat_id = chats.id AND text LIKE ?1 ESCAPE '\\')
             ORDER BY updated_at DESC, chats.rowid DESC`, query)
            .map(({ copyWorkspace, copyBaseSnapshot, copyIndependent, acceptSnapshot, acceptedSnapshot, waitingApproval, ...chat }) => ({
              ...chat, network: Boolean(chat.network), starred: Boolean(chat.starred), active: Boolean(chat.active),
              waitingApproval: Boolean(waitingApproval),
              independent: copyIndependent === 1, hasCopy: Boolean(copyWorkspace && existsSync(copyWorkspace)),
              undoAvailable: Boolean(acceptSnapshot), lastRun: chat.lastRun && JSON.parse(chat.lastRun),
            })),
        });
      }
      case 'POST chats': {
        const body = await readJson(req);
        const chatId = randomUUID();
        const title = body.title === undefined ? 'New chat' : readTitle(body.title);
        const project = body.projectId ? findProject(body.projectId) : null;
        if (project && !existsSync(project.workspace) && [undefined, '', project.workspace].includes(body.workspace as string)) {
          throw new AppError(409, 'workspace_missing', "The project's folder was not found. Edit the project to choose another");
        }
        const workspace = readWorkspace(body.workspace || project?.workspace, chatId);
        const now = Date.now();
        db.run('INSERT INTO chats (id, title, workspace, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', chatId, title, workspace, project?.id ?? null, now, now);
        return reply(201, { chat: publicChat(findChat(chatId)) });
      }
      case 'GET chats/:id':
        return reply(200, readChat(id!));
      case 'PATCH chats/:id': {
        const body = await readJson(req);
        const chat = findChat(id!);
        const title = body.title === undefined ? chat.title : readTitle(body.title);
        const network = body.network ?? chat.network;
        if (typeof network !== 'boolean') throw bad('The network setting is not valid');
        const starred = body.starred ?? chat.starred;
        if (typeof starred !== 'boolean') throw bad('The star setting is not valid');
        if (body.closed !== undefined && typeof body.closed !== 'boolean') throw bad('The closed setting is not valid');
        const closedAt = body.closed === undefined ? chat.closedAt : body.closed ? Date.now() : null;
        const projectId = body.projectId === undefined ? chat.projectId : body.projectId === null ? null : findProject(body.projectId).id;
        if (chat.role !== 'chat' && projectId !== chat.projectId) throw bad("This chat belongs to its project and can't be moved");
        let { workspace } = chat;
        if (body.workspace !== undefined) {
          const used = db.get('SELECT 1 FROM runs WHERE chat_id = ?', chat.id);
          if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
            throw new AppError(409, 'run_active', 'Stop the task in this chat before you change its folder');
          }
          if (used && !chat.workspaceMissing) throw bad('A chat keeps its folder once it has started');
          workspace = readWorkspace(body.workspace, chat.id);
        }
        db.run('UPDATE chats SET title = ?, network = ?, starred = ?, closed_at = ?, workspace = ?, project_id = ? WHERE id = ?', title, network ? 1 : 0, starred ? 1 : 0, closedAt, workspace, projectId, chat.id);
        if (closedAt !== null && chat.role === 'task') runner.onCopySettled();
        return reply(200, { chat: publicChat(findChat(chat.id)) });
      }
      case 'DELETE chats/:id': {
        const chat = findChat(id!);
        const force = url.searchParams.get('force') === '1';
        if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
          throw new AppError(409, 'run_active', 'Stop the task in this chat before you delete it');
        }
        if (!force && chat.copyStatus && ['copying', 'open', 'accepting'].includes(chat.copyStatus)) {
          throw new AppError(409, 'unaccepted_work', 'This task has unaccepted changes in its copy. Accept or discard them first, or confirm deletion');
        }
        if (runner.isBusy(chat.workspace) && !db.get('SELECT 1 FROM chats WHERE workspace = ? AND id != ?', chat.workspace, chat.id)) {
          throw new AppError(409, 'workspace_busy', 'Files in this folder are being restored. Wait a moment');
        }
        if (chat._copyWorkspace) removeFolderCopy(chat._copyWorkspace);
        db.run('DELETE FROM chats WHERE id = ?', chat.id);
        if (!db.get('SELECT 1 FROM chats WHERE workspace = ?', chat.workspace)) snapshots.forget(chat.workspace);
        attachments.forgetChat(chat.id);
        if (chat.role === 'task') runner.onCopySettled();
        return reply(200, {});
      }
      case 'GET projects':
        return reply(200, { projects: db.all<ProjectRow>(`SELECT ${projectColumns} FROM projects ORDER BY rowid`).map(showProject) });
      case 'POST projects': {
        const body = await readJson(req);
        if (body.autoStart !== undefined && typeof body.autoStart !== 'boolean') throw bad('That automatic start setting is not valid');
        const memory = body.memory === undefined ? '' : (typeof body.memory === 'string' && body.memory.length <= 8000 ? body.memory : (() => { throw bad('Project memory can be up to 8,000 characters'); })());
        const project = {
          id: randomUUID(), name: readTitle(body.name, 'project'), instructions: readInstructions(body.instructions ?? ''),
          agent: readProjectAgent(body.agent ?? null), links: readLinks(body.links ?? [], [], rules),
          autoStart: body.autoStart ?? true, maxParallel: readMaxParallel(body.maxParallel), memory,
        };
        if (body.repository) {
          if (body.workspace) throw bad('Choose a folder or a GitHub repository, not both');
          cloneProject(project, readRepository(body.repository));
          return reply(202, { cloneId: project.id });
        }
        return reply(201, { project: addProject(project, readWorkspace(body.workspace, project.id)) });
      }
      case 'GET clones/:id':
      case 'DELETE clones/:id': {
        const clone = clones.get(id!);
        if (!clone) throw new AppError(404, 'not_found', 'This copy was not found');
        if (req.method === 'DELETE') {
          clone.cancel.abort();
          await clone.ended;
        }
        const { state, message } = clone;
        return reply(200, { state, message, project: state === 'done' ? showProject(findProject(id)) : undefined });
      }
      case 'PATCH projects/:id': {
        const body = await readJson(req);
        const project = findProject(id);
        const name = body.name === undefined ? project.name : readTitle(body.name, 'project');
        const instructions = body.instructions === undefined ? project.instructions : readInstructions(body.instructions);
        // An unchanged folder is not checked, so the rest can be saved while it is missing.
        const workspace = body.workspace === undefined || body.workspace === project.workspace ? project.workspace : readWorkspace(body.workspace, project.id);
        const agent = body.agent === undefined ? project.agent : readProjectAgent(body.agent);
        if (body.autoStart !== undefined && typeof body.autoStart !== 'boolean') throw bad('That automatic start setting is not valid');
        const autoStart = body.autoStart === undefined ? Boolean(project.autoStart) : body.autoStart;
        const maxParallel = body.maxParallel === undefined ? project.maxParallel : readMaxParallel(body.maxParallel);
        const memory = body.memory === undefined ? project.memory : (typeof body.memory === 'string' && body.memory.length <= 8000 ? body.memory : (() => { throw bad('Project memory can be up to 8,000 characters'); })());
        const saved = savedLinks(project.links);
        const links = body.links === undefined ? saved : readLinks(body.links, saved, rules);
        db.run('UPDATE projects SET name = ?, workspace = ?, instructions = ?, agent = ?, links = ?, auto_start = ?, max_parallel = ?, memory = ? WHERE id = ?', name, workspace, instructions, agent, JSON.stringify(links), autoStart ? 1 : 0, maxParallel, memory, project.id);
        runner.onCopySettled();
        return reply(200, { project: showProject(findProject(project.id)) });
      }
      case 'GET projects/:id/memory':
        return reply(200, { text: findProject(id).memory });
      case 'PUT projects/:id/memory': {
        const project = findProject(id);
        const body = await readJson(req);
        if (typeof body.text !== 'string') throw bad('Project memory must be text');
        if (body.text.length > 8000) throw bad('Project memory can be up to 8,000 characters');
        db.run('UPDATE projects SET memory = ? WHERE id = ?', body.text, project.id);
        return reply(200, { text: body.text });
      }
      case 'POST memory-proposals/:id/save': {
        const proposal = db.get<{ id: string; chatId: string; text: string; status: string }>(
          'SELECT id, chat_id AS chatId, text, status FROM memory_proposals WHERE id = ?', id!);
        if (!proposal) throw new AppError(404, 'not_found', 'This memory suggestion was not found');
        if (proposal.status !== 'pending') throw new AppError(409, 'invalid_state', 'This memory suggestion was already handled');
        const body = await readJson(req);
        const text = body.text === undefined ? proposal.text : (typeof body.text === 'string' && body.text.trim() && body.text.length <= 1000 ? body.text.trim() : (() => { throw bad('Type a note to save'); })());
        const chat = findChat(proposal.chatId);
        if (!chat.projectId) throw new AppError(400, 'invalid_input', 'This chat is not in a project');
        const project = findProject(chat.projectId);
        const next = project.memory.trim() ? `${project.memory.trimEnd()}\n${text}` : text;
        if (next.length > 8000) throw bad('Project memory can be up to 8,000 characters');
        db.transaction(() => {
          db.run('UPDATE projects SET memory = ? WHERE id = ?', next, project.id);
          db.run("UPDATE memory_proposals SET text = ?, status = 'saved' WHERE id = ?", text, proposal.id);
        });
        return reply(200, { memory: next });
      }
      case 'POST memory-proposals/:id/dismiss': {
        const proposal = db.get<{ id: string; status: string }>('SELECT id, status FROM memory_proposals WHERE id = ?', id!);
        if (!proposal) throw new AppError(404, 'not_found', 'This memory suggestion was not found');
        if (proposal.status !== 'pending') throw new AppError(409, 'invalid_state', 'This memory suggestion was already handled');
        db.run("UPDATE memory_proposals SET status = 'dismissed' WHERE id = ?", proposal.id);
        return reply(200, {});
      }
      case 'POST projects/:id/stop': {
        const project = findProject(id);
        return reply(202, { stopped: runner.stopProject(project.id) });
      }
      case 'DELETE projects/:id': { // Its chats stay, outside any project.
        const project = findProject(id);
        const force = url.searchParams.get('force') === '1';
        if (!force && db.get("SELECT 1 FROM chats WHERE project_id = ? AND copy_status IN ('copying', 'open', 'accepting')", project.id)) {
          throw new AppError(409, 'unaccepted_work', 'This project has tasks with unaccepted changes. Accept or discard them first, or confirm deletion');
        }
        db.run('DELETE FROM projects WHERE id = ?', project.id);
        return reply(200, {});
      }
      case 'POST projects/:id/coordinator': {
        const project = findProject(id);
        const existing = db.get<{ id: string }>("SELECT id FROM chats WHERE project_id = ? AND role = 'coordinator'", project.id);
        if (existing) return reply(200, { chat: publicChat(findChat(existing.id)) });
        if (!existsSync(project.workspace)) {
          throw new AppError(409, 'workspace_missing', "The project's folder was not found. Edit the project to choose another");
        }
        const chatId = randomUUID();
        const now = Date.now();
        db.run(
          "INSERT INTO chats (id, title, workspace, project_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, 'coordinator', ?, ?)",
          chatId, project.name, project.workspace, project.id, now, now);
        return reply(201, { chat: publicChat(findChat(chatId)) });
      }
      case 'PATCH proposals/:id': {
        const proposal = db.get<{ id: string; chatId: string; title: string; prompt: string; agent: AgentName; status: string; independent: number }>(
          'SELECT id, chat_id AS chatId, title, prompt, agent, status, independent FROM task_proposals WHERE id = ?', id!);
        if (!proposal) throw new AppError(404, 'not_found', 'This task proposal was not found');
        if (proposal.status !== 'pending') throw new AppError(409, 'invalid_state', 'This task has already been started or dismissed');
        const body = await readJson(req);
        const title = body.title === undefined ? proposal.title : readTitle(body.title);
        const prompt = body.prompt === undefined ? proposal.prompt : (typeof body.prompt === 'string' && body.prompt.trim() && body.prompt.length <= 200_000 ? body.prompt.trim() : (() => { throw bad('Type instructions for the task'); })());
        const agent = body.agent === undefined ? proposal.agent : readAgent(body.agent);
        const independent = body.independent === undefined ? proposal.independent === 1 : Boolean(body.independent);
        const status = body.status === undefined ? proposal.status : body.status === 'dismissed' ? 'dismissed' : (() => { throw bad('That status is not valid'); })();
        db.run('UPDATE task_proposals SET title = ?, prompt = ?, agent = ?, independent = ?, status = ? WHERE id = ?', title, prompt, agent, independent ? 1 : 0, status, proposal.id);
        const updated = db.get<{ independent: number } & Record<string, unknown>>(
          'SELECT id, run_id AS runId, title, prompt, agent, status, reason, independent, task_chat_id AS taskChatId, created_at AS createdAt FROM task_proposals WHERE id = ?', proposal.id)!;
        return reply(200, { proposal: { ...updated, independent: updated.independent === 1 } });
      }
      case 'POST proposals/:id/start': {
        const proposal = db.get<{ id: string; chatId: string; title: string; prompt: string; agent: AgentName; status: string; independent: number; taskChatId: string | null }>(
          'SELECT id, chat_id AS chatId, title, prompt, agent, status, independent, task_chat_id AS taskChatId FROM task_proposals WHERE id = ?', id!);
        if (!proposal) throw new AppError(404, 'not_found', 'This task proposal was not found');
        if (proposal.status !== 'pending') throw new AppError(409, 'invalid_state', 'This task has already been started or dismissed');
        const body = await readJson(req);
        const title = body.title === undefined ? proposal.title : readTitle(body.title);
        const prompt = body.prompt === undefined ? proposal.prompt : (typeof body.prompt === 'string' && body.prompt.trim() && body.prompt.length <= 200_000 ? body.prompt.trim() : (() => { throw bad('Type instructions for the task'); })());
        const agent = body.agent === undefined ? proposal.agent : readAgent(body.agent);
        const independent = body.independent === undefined ? proposal.independent === 1 : Boolean(body.independent);
        const parent = findChat(proposal.chatId);
        if (proposal.taskChatId && db.get('SELECT 1 FROM chats WHERE id = ? AND parent_chat_id = ?', proposal.taskChatId, parent.id)) {
          const result = await runner.enqueueOrSend(proposal.taskChatId, agent, { model: null, effort: null }, { text: prompt, attachmentIds: [], queue: true });
          db.run("UPDATE task_proposals SET title = ?, prompt = ?, agent = ?, status = 'started' WHERE id = ?", title, prompt, agent, proposal.id);
          const updated = db.get<{ independent: number } & Record<string, unknown>>(
            'SELECT id, run_id AS runId, title, prompt, agent, status, reason, independent, task_chat_id AS taskChatId, created_at AS createdAt FROM task_proposals WHERE id = ?', proposal.id)!;
          return reply(202, {
            chat: publicChat(findChat(proposal.taskChatId)),
            ...result,
            proposal: { ...updated, independent: updated.independent === 1 },
          });
        }
        const project = parent.projectId ? findProject(parent.projectId) : null;
        const workspace = project?.workspace ?? parent.workspace;
        if (!existsSync(workspace)) {
          throw new AppError(409, 'workspace_missing', "The project's folder was not found. Edit the project to choose another");
        }
        const taskChatId = randomUUID();
        const now = Date.now();
        // Sub-task chats start with network off (0) unless the user turns it on manually.
        db.transaction(() => {
          db.run(
            "INSERT INTO chats (id, title, workspace, network, project_id, role, parent_chat_id, copy_independent, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 'task', ?, ?, ?, ?)",
            taskChatId, title, workspace, parent.projectId, parent.id, independent ? 1 : 0, now, now);
          db.run("UPDATE task_proposals SET title = ?, prompt = ?, agent = ?, independent = ?, status = 'started', task_chat_id = ? WHERE id = ?",
            title, prompt, agent, independent ? 1 : 0, taskChatId, proposal.id);
        });
        try {
          const runId = await runner.send(taskChatId, agent, { model: null, effort: null }, { type: 'message', text: prompt, attachmentIds: [] });
          const updated = db.get<{ independent: number } & Record<string, unknown>>(
            'SELECT id, run_id AS runId, title, prompt, agent, status, reason, independent, task_chat_id AS taskChatId, created_at AS createdAt FROM task_proposals WHERE id = ?', proposal.id)!;
          return reply(201, {
            chat: publicChat(findChat(taskChatId)),
            runId,
            proposal: { ...updated, independent: updated.independent === 1 },
          });
        } catch (error) {
          db.transaction(() => {
            db.run("UPDATE task_proposals SET status = 'pending', task_chat_id = NULL WHERE id = ?", proposal.id);
            db.run('DELETE FROM chats WHERE id = ?', taskChatId);
          });
          throw error;
        }
      }
      case 'POST chats/:id/side': {
        const body = await readJson(req);
        return reply(202, { runId: await runner.send(findChat(id!).id, readAgent(body.agent), readOptions(body), { type: 'side', text: readMessage(body.text) }) });
      }
      case 'POST chats/:id/messages': {
        const body = await readJson(req);
        const chat = findChat(id!);
        const text = readMessage(body.text);
        const { replaces, queue } = body;
        if (replaces !== undefined && typeof replaces !== 'string') throw bad('That message is not valid');
        const agent = readAgent(body.agent);
        const explicitWebUrl = webRequest(text);
        const webUrl = explicitWebUrl ?? (agent === 'claude' && chat.role === 'chat' && chat.network ? autoWebRequest(text) : undefined);
        if (webUrl !== undefined) {
          const runId = await runner.send(chat.id, agent, readOptions(body),
            { type: 'message', text, attachmentIds: body.attachmentIds ?? [], replaces, webUrl });
          return reply(202, { runId });
        }
        const result = await runner.enqueueOrSend(chat.id, agent, readOptions(body), { text, attachmentIds: body.attachmentIds ?? [], replaces, queue: Boolean(queue) });
        return reply(202, result);
      }
      case 'POST chats/:id/continue': {
        const chat = findChat(id!);
        const runId = await runner.continueQueue(chat.id);
        return reply(202, { runId });
      }
      case 'PATCH queued/:id': {
        const body = await readJson(req);
        const text = readMessage(body.text);
        const row = db.get<{ id: string }>('SELECT id FROM queued_messages WHERE id = ?', id!);
        if (!row) throw new AppError(404, 'not_found', 'This queued message was not found');
        db.run('UPDATE queued_messages SET text = ?, problem = NULL WHERE id = ?', text, id!);
        const updated = db.get<{ id: string; agent: AgentName; model: string | null; effort: string | null; text: string; problem: string | null; paused: number; createdAt: number }>(
          'SELECT id, agent, model, effort, text, problem, paused, created_at AS createdAt FROM queued_messages WHERE id = ?', id!)!;
        return reply(200, { queued: { ...updated, paused: Boolean(updated.paused) } });
      }
      case 'DELETE queued/:id': {
        const row = db.get<{ id: string; chatId: string }>('SELECT id, chat_id AS chatId FROM queued_messages WHERE id = ?', id!);
        if (!row) throw new AppError(404, 'not_found', 'This queued message was not found');
        attachments.removeForQueue(row.chatId, row.id);
        db.run('DELETE FROM queued_messages WHERE id = ?', row.id);
        return reply(200, {});
      }
      case 'POST chats/:id/compact': {
        const chat = findChat(id!);
        const rows = db.all<{ author: string; text: string }>(
          `SELECT m.author, m.text FROM messages m JOIN runs r ON r.id = m.run_id
           WHERE m.chat_id = ? AND r.replaced_at IS NULL AND r.kind != 'side' ORDER BY m.seq`, chat.id);
        const older = rows.length > 2 ? rows.slice(0, -2) : [];
        const summary = summarizeRecords(older);
        return reply(200, { summarized: older.length, summary, keptOriginal: rows.length });
      }
      case 'POST chats/:id/review': {
        const body = await readJson(req);
        const agent = readAgent(body.agent);
        return reply(202, { runId: await runner.send(findChat(id!).id, agent, readOptions(body), { type: 'review' }) });
      }
      case 'POST chats/:id/fork': {
        const { upToRunId } = await readJson(req);
        if (upToRunId !== undefined && typeof upToRunId !== 'string') throw bad('That answer is not valid');
        return reply(201, { chat: publicChat(findChat(forkChat(db, attachments, findChat(id!).id, upToRunId))) });
      }
      case 'GET chats/:id/files':
        return reply(200, await listFiles(activeWorkspaceOf(findChat(id!)), url.searchParams.get('path')));
      case 'GET chats/:id/file': {
        const { type, data } = await readFileInside(activeWorkspaceOf(findChat(id!)), url.searchParams.get('path'));
        if (type) return void res.writeHead(200, { 'Content-Type': type }).end(data);
        return reply(200, { text: isUtf8(data) && !data.includes(0) ? data.toString('utf8') : null });
      }
      case 'GET chats/:id/preview':
      case 'HEAD chats/:id/preview': {
        const previewPath = url.searchParams.get('path');
        const ext = extname(previewPath ?? '').toLowerCase();
        if (ext === '.html' || ext === '.htm') {
          const { data } = await readFileInside(activeWorkspaceOf(findChat(id!)), previewPath);
          const body = isUtf8(data) && !data.includes(0) ? injectPickerScript(data.toString('utf8')) : data;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': previewPolicy });
          return void (req.method === 'HEAD' ? res.end() : res.end(body));
        }
        if (ext === '.pdf') {
          const { data } = await readFileInside(activeWorkspaceOf(findChat(id!)), previewPath, MAX_PDF);
          if (data.length < 5 || data.subarray(0, 5).toString('latin1') !== '%PDF-') {
            throw new AppError(415, 'unsupported_file', "This kind of file can't be shown here. Open it in Finder.");
          }
          res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Security-Policy': pdfPolicy });
          return void (req.method === 'HEAD' ? res.end() : res.end(data));
        }
        if (OFFICE_PREVIEW_EXTENSIONS.has(ext)) {
          const workspace = activeWorkspaceOf(findChat(id!));
          const { data } = await readFileInside(workspace, previewPath, MAX_OFFICE_PREVIEW);
          const cacheKey = createHash('sha256').update(workspace).update('\0').update(previewPath ?? '').update('\0').update(data).digest('hex');
          const abort = new AbortController();
          const onClose = () => { if (!res.writableEnded) abort.abort(); };
          req.on('close', onClose);
          try {
            const html = await officePreview.convert(ext, data, cacheKey, abort.signal);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': officePreviewPolicy });
            return void (req.method === 'HEAD' ? res.end() : res.end(html));
          } finally {
            req.off('close', onClose);
          }
        }
        throw new AppError(415, 'unsupported_file', "This kind of file can't be shown here. Open it in Finder.");
      }
      case 'GET chats/:id/copy': {
        const chat = findChat(id!);
        if (!chat._copyWorkspace || !chat._copyBaseSnapshot || !['open', 'accepting'].includes(chat.copyStatus ?? '')) {
          return reply(200, {
            copyStatus: chat.copyStatus,
            copyReason: chat.copyReason,
            undoAvailable: chat.undoAvailable,
            added: [],
            changed: [],
            deleted: [],
            conflicts: [],
            skippedLarge: [],
            packageNotice: false,
          });
        }
        if (!existsSync(chat._copyWorkspace)) {
          db.run("UPDATE chats SET copy_status = 'missing', copy_reason = 'The copy folder of this task was not found' WHERE id = ?", chat.id);
          return reply(200, {
            copyStatus: 'missing',
            copyReason: 'The copy folder of this task was not found',
            undoAvailable: chat.undoAvailable,
            added: [],
            changed: [],
            deleted: [],
            conflicts: [],
            skippedLarge: [],
            packageNotice: false,
          });
        }
        const info = await inspectCopy({
          snapshots,
          realWorkspace: chat.workspace,
          copyWorkspace: chat._copyWorkspace,
          baseSnapshot: chat._copyBaseSnapshot,
        });
        return reply(200, {
          copyStatus: chat.copyStatus,
          copyReason: chat.copyReason,
          undoAvailable: chat.undoAvailable,
          added: info.added,
          changed: info.changed,
          deleted: info.deleted,
          conflicts: info.conflicts,
          skippedLarge: info.skippedLarge,
          packageNotice: info.packageNotice,
        });
      }
      case 'GET chats/:id/copy-diff': {
        const chat = findChat(id!);
        const path = url.searchParams.get('path');
        if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..')) throw bad('That file path is not valid');
        if (!chat._copyWorkspace || !chat._copyBaseSnapshot || !existsSync(chat._copyWorkspace)) {
          throw new AppError(404, 'copy_missing', 'The copy folder of this task was not found');
        }
        const copyNow = await snapshots.take(chat._copyWorkspace, chat.workspace);
        const result = await snapshots.diff(chat.workspace, chat._copyBaseSnapshot, copyNow.id, path);
        if (!result) throw new AppError(404, 'not_found', 'This file was not changed in this copy');
        return reply(200, result);
      }
      case 'POST chats/:id/accept': {
        const chat = findChat(id!);
        if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
          throw new AppError(409, 'run_active', 'Wait for this task to finish or stop it before accepting');
        }
        if (!chat._copyWorkspace || !chat._copyBaseSnapshot || !['open', 'accepting'].includes(chat.copyStatus ?? '')) {
          throw new AppError(409, 'no_copy', 'This task has no open copy to accept');
        }
        const body = await readJson(req);
        const choices: Record<string, 'copy' | 'real'> = {};
        if (body.choices !== undefined) {
          if (!body.choices || typeof body.choices !== 'object' || Array.isArray(body.choices)) throw bad('Choices must be an object');
          for (const [key, value] of Object.entries(body.choices as Record<string, unknown>)) {
            if (value !== 'copy' && value !== 'real') throw bad(`Invalid choice for ${key}`);
            choices[key] = value;
          }
        }
        try {
          const result = await runner.withAcceptLock(chat.workspace, async () => {
            let startedWriting = false;
            try {
              const out = await applyCopyChanges({
                snapshots,
                realWorkspace: chat.workspace,
                copyWorkspace: chat._copyWorkspace!,
                baseSnapshot: chat._copyBaseSnapshot!,
                choices,
                rules,
                onBeforeWrite: (realSnapshot) => {
                  startedWriting = true;
                  // After an accept that stopped halfway, the older point is the one from before any of it.
                  const point = chat.copyReason && chat._acceptSnapshot ? chat._acceptSnapshot : realSnapshot;
                  db.run("UPDATE chats SET accept_snapshot = ?, accepted_snapshot = NULL, copy_status = 'accepting', copy_reason = NULL WHERE id = ?", point, chat.id);
                },
              });
              const after = await snapshots.take(chat.workspace);
              db.run(
                "UPDATE chats SET copy_workspace = NULL, copy_base_snapshot = NULL, copy_status = 'accepted', copy_reason = NULL, accepted_snapshot = ?, updated_at = ? WHERE id = ?",
                after.id, Date.now(), chat.id);
              removeFolderCopy(chat._copyWorkspace);
              return out;
            } catch (error) {
              if (startedWriting) {
                const detail = error instanceof Error ? error.message : String(error);
                const after = await snapshots.take(chat.workspace).catch(() => null);
                db.run(
                  "UPDATE chats SET copy_status = 'open', accepted_snapshot = ?, copy_reason = ? WHERE id = ?",
                  after?.id ?? null, `Accept stopped halfway: ${detail}. Use Undo accept to restore the project folder.`, chat.id);
              }
              throw error;
            }
          });
          runner.onCopySettled();
          return reply(200, {
            accepted: result.accepted,
            skippedLarge: result.skippedLarge,
            packageNotice: result.packageNotice,
            undoAvailable: true,
          });
        } catch (error) {
          if (error instanceof MergeConflictError) {
            return reply(409, { error: { code: error.code, message: error.message }, conflicts: error.conflicts });
          }
          throw error;
        }
      }
      case 'POST chats/:id/undo-accept': {
        const chat = findChat(id!);
        if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
          throw new AppError(409, 'run_active', 'Wait for this task to finish or stop it first');
        }
        if (!chat._acceptSnapshot || !await snapshots.exists(chat.workspace, chat._acceptSnapshot)) {
          throw new AppError(404, 'not_found', 'The restore point before accept is gone');
        }
        await runner.withAcceptLock(chat.workspace, async () => {
          if (chat._acceptedSnapshot) await undoAccept({ snapshots, realWorkspace: chat.workspace, before: chat._acceptSnapshot!, after: chat._acceptedSnapshot, rules });
          else { // Protheon closed during the accept, so nothing tells which files it had written.
            recheckWorkspace(chat.workspace, rules);
            await snapshots.restore(chat.workspace, await snapshots.take(chat.workspace), chat._acceptSnapshot!);
          }
          db.run(
            `UPDATE chats SET accept_snapshot = NULL, accepted_snapshot = NULL, updated_at = ?,
               copy_reason = CASE copy_status WHEN 'accepted' THEN 'The accept was undone.' ELSE NULL END,
               copy_status = CASE copy_status WHEN 'accepted' THEN 'discarded' ELSE copy_status END
             WHERE id = ?`, Date.now(), chat.id);
        });
        return reply(200, { undone: true });
      }
      case 'POST chats/:id/discard': {
        const chat = findChat(id!);
        if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
          throw new AppError(409, 'run_active', 'Stop this task before discarding its copy');
        }
        if (chat.copyStatus === 'accepting') throw new AppError(409, 'workspace_busy', 'The changes of this task are being accepted. Wait a moment');
        if (chat._copyWorkspace) removeFolderCopy(chat._copyWorkspace);
        db.run(
          "UPDATE chats SET copy_workspace = NULL, copy_base_snapshot = NULL, copy_status = 'discarded', copy_reason = NULL, updated_at = ? WHERE id = ?",
          Date.now(), chat.id);
        runner.onCopySettled();
        return reply(200, { discarded: true });
      }
      case 'POST chats/:id/redo': {
        const chat = findChat(id!);
        if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
          throw new AppError(409, 'run_active', 'Stop this task before redoing it');
        }
        const body = await readJson(req);
        const lastRun = db.get<{ agent: AgentName }>("SELECT agent FROM runs WHERE chat_id = ? AND kind = 'chat' ORDER BY rowid DESC LIMIT 1", chat.id);
        // The last message alone may be a small follow-up. The agent has the whole chat.
        const prompt = body.prompt === undefined ? 'Your changes were discarded, because the project folder has changed. Do this whole task again, starting from the files as they are now.' : readMessage(body.prompt);
        const agent = body.agent === undefined ? (lastRun?.agent ?? 'codex') : readAgent(body.agent);
        if (chat.copyStatus === 'accepting') throw new AppError(409, 'workspace_busy', 'The changes of this task are being accepted. Wait a moment');
        const setCopy = (path: string | null, base: string | null, status: string | null, reason: string | null, independent: boolean) => db.run(
          'UPDATE chats SET copy_workspace = ?, copy_base_snapshot = ?, copy_status = ?, copy_reason = ?, copy_independent = ? WHERE id = ?',
          path, base, status, reason, independent ? 1 : 0, chat.id);
        setCopy(null, null, null, null, true);
        let runId: string;
        try {
          runId = await runner.send(chat.id, agent, { model: null, effort: null }, { type: 'message', text: prompt, attachmentIds: [] }); // The new copy takes the place of the old one.
        } catch (error) {
          setCopy(chat._copyWorkspace, chat._copyBaseSnapshot, chat.copyStatus, chat.copyReason, chat.independent);
          throw error;
        }
        return reply(202, { runId });
      }
      case 'GET chats/:id/export': {
        const chat = findChat(id!);
        const markdown = exportChatMarkdown(db, chat, (options.now ?? Date.now)());
        return void res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': exportDisposition(chat.title),
        }).end(markdown);
      }
      case 'POST chats/:id/attachments':
        return reply(201, { attachment: await attachments.add(findChat(id!).id, req) });
      case 'POST chats/:id/folders':
        return reply(201, { attachment: await attachments.addFolder(findChat(id!).id, req) });
      case 'DELETE attachments/:id':
        attachments.remove(id!);
        return reply(200, {});
      case 'POST runs/:id/resume-on-reset': {
        const run = db.get<{ id: string; chat_id: string; agent: AgentName; model: string | null; effort: string | null; status: string; kind: string }>(
          'SELECT id, chat_id, agent, model, effort, status, kind FROM runs WHERE id = ?', id!);
        if (!run) throw new AppError(404, 'not_found', 'This task was not found');
        if (run.status !== 'quota_exhausted' || run.kind !== 'chat') {
          throw new AppError(409, 'invalid_state', 'Only a quota-stopped chat task can resume on reset');
        }
        const res = await scheduleQuotaResume(run.chat_id, { id: run.id, agent: run.agent, model: run.model, effort: run.effort });
        if (!res.scheduledAt) throw new AppError(409, 'no_reset_time', res.reason ?? 'Could not schedule resume');
        return reply(200, { scheduledAt: res.scheduledAt });
      }
      case 'POST runs/:id/retry': {
        const body = await readJson(req);
        const run = db.get<{ chat_id: string }>('SELECT chat_id FROM runs WHERE id = ?', id!);
        if (!run) throw new AppError(404, 'not_found', 'This task was not found');
        const agent = readAgent(body.agent);
        return reply(202, { runId: await runner.send(run.chat_id, agent, readOptions(body), { type: 'retry', runId: id! }) });
      }
      case 'POST runs/:id/requests': {
        const body = await readJson(req);
        if (!Array.isArray(body.allow) || body.allow.some((v: unknown) => typeof v !== 'string')) {
          throw bad('Choose which items to allow');
        }
        const run = db.get<{ id: string; chatId: string; agent: AgentName; model: string | null; effort: string | null }>(
          'SELECT id, chat_id AS chatId, agent, model, effort FROM runs WHERE id = ?', id!);
        if (!run) throw new AppError(404, 'not_found', 'This task was not found');
        const now = (options.now ?? Date.now)();
        expireStaleRequests(db, now);
        const rows = db.all<{ id: string; kind: 'file' | 'site'; target: string; detail: string; status: string }>(
          'SELECT id, kind, target, detail, status FROM requests WHERE run_id = ? ORDER BY created_at, rowid', run.id);
        if (!rows.length) throw new AppError(404, 'not_found', 'This request was not found');
        if (rows.some((r) => r.status !== 'pending')) {
          throw new AppError(409, 'already_answered', 'This request has already been answered or expired');
        }
        const byId = new Map(rows.map((r) => [r.id, r]));
        const allowSet = new Set<string>();
        for (const reqId of body.allow as string[]) {
          if (!byId.has(reqId)) throw bad('That request item was not found');
          allowSet.add(reqId);
        }

        if (allowSet.size === 0) {
          db.run("UPDATE requests SET status = 'denied', answered_at = ? WHERE run_id = ? AND status = 'pending'", now, run.id);
          return reply(200, { requests: listChatRequests(db, run.chatId, now).filter((r) => r.runId === run.id) });
        }

        const createdAttachments: string[] = [];
        const allowedFiles: string[] = [];
        const allowedSites: string[] = [];
        const allowedIds: string[] = [];
        const expiredIds: string[] = [];
        const deniedIds: string[] = [];

        try {
          for (const row of rows) {
            if (!allowSet.has(row.id)) {
              deniedIds.push(row.id);
              continue;
            }
            if (row.kind === 'file') {
              const verified = readVerifiedApprovedFile(row.target, JSON.parse(row.detail) as FileRequestDetail, rules);
              if (!verified) {
                expiredIds.push(row.id);
                continue;
              }
              const att = attachments.addBuffer(run.chatId, verified.name, verified.data);
              createdAttachments.push(att.id);
              allowedFiles.push(verified.name);
              allowedIds.push(row.id);
            } else {
              allowedSites.push(row.target);
              allowedIds.push(row.id);
            }
          }

          if (!allowedIds.length) {
            db.transaction(() => {
              for (const rid of expiredIds) db.run("UPDATE requests SET status = 'expired', answered_at = ? WHERE id = ?", now, rid);
              for (const rid of deniedIds) db.run("UPDATE requests SET status = 'denied', answered_at = ? WHERE id = ?", now, rid);
            });
            throw new AppError(409, 'request_expired', 'The file changed before it was allowed, so nothing was shared');
          }

          db.transaction(() => {
            for (const rid of allowedIds) db.run("UPDATE requests SET status = 'allowed', answered_at = ? WHERE id = ?", now, rid);
            for (const rid of expiredIds) db.run("UPDATE requests SET status = 'expired', answered_at = ? WHERE id = ?", now, rid);
            for (const rid of deniedIds) db.run("UPDATE requests SET status = 'denied', answered_at = ? WHERE id = ?", now, rid);
          });

          const parts: string[] = [];
          if (allowedFiles.length) parts.push(`The user allowed you to read ${allowedFiles.join(', ')}. A copy is attached.`);
          if (allowedSites.length) parts.push(`The user allowed you to reach ${allowedSites.join(', ')} for this run.`);
          parts.push('Continue.');
          const prompt = parts.join(' ');
          const runId = await runner.send(
            run.chatId, run.agent, { model: run.model, effort: run.effort },
            { type: 'message', text: prompt, attachmentIds: createdAttachments, allowedHosts: allowedSites },
          );
          return reply(202, { runId, requests: listChatRequests(db, run.chatId, now).filter((r) => r.runId === run.id) });
        } catch (error) {
          for (const attId of createdAttachments) {
            try { attachments.remove(attId); } catch {}
          }
          if (allowedIds.length) {
            db.transaction(() => {
              for (const rid of [...allowedIds, ...expiredIds, ...deniedIds]) {
                db.run("UPDATE requests SET status = 'pending', answered_at = NULL WHERE id = ?", rid);
              }
            });
          }
          throw error;
        }
      }
      case 'POST runs/:id/stop':
        if (!db.get('SELECT 1 FROM runs WHERE id = ?', id!)) throw new AppError(404, 'not_found', 'This task was not found');
        runner.stop(id!);
        return reply(202, {});
      case 'GET runs/:id/changes': {
        const run = db.get<{ workspace: string; before: string | null; after: string | null }>(
          'SELECT workspace, before_snapshot AS before, after_snapshot AS after FROM runs r JOIN chats c ON c.id = chat_id WHERE r.id = ?', id!);
        if (!run) throw new AppError(404, 'not_found', 'The file list of this task is gone');
        const hasBefore = Boolean(run.before && await snapshots.exists(run.workspace, run.before));
        if (hasBefore && run.after && await snapshots.exists(run.workspace, run.after)) {
          return reply(200, { ...await snapshots.changes(run.workspace, run.before!, run.after), restorable: true });
        }
        const rows = db.all<{ path: string; change: 'added' | 'changed' | 'deleted' }>(
          'SELECT path, change FROM run_files WHERE run_id = ? ORDER BY path', id!);
        if (!rows.length) {
          const filesEvent = db.get<{ payload: string }>("SELECT payload FROM run_events WHERE run_id = ? AND type = 'files' ORDER BY id DESC", id!);
          const counts = filesEvent && JSON.parse(filesEvent.payload) as { added: number; changed: number; deleted: number };
          if (!counts || counts.added + counts.changed + counts.deleted > 0) {
            throw new AppError(404, 'not_found', 'The file list of this task is gone');
          }
        }
        const added: string[] = [];
        const changed: string[] = [];
        const deleted: string[] = [];
        for (const row of rows) (row.change === 'added' ? added : row.change === 'changed' ? changed : deleted).push(row.path);
        return reply(200, { added, changed, deleted, skipped: [], restorable: hasBefore });
      }
      case 'GET runs/:id/diff': {
        const path = url.searchParams.get('path');
        if (!path) throw new AppError(404, 'not_found', 'This file was not changed in this task');
        const run = db.get<{ workspace: string; before: string | null; after: string | null }>(
          'SELECT workspace, before_snapshot AS before, after_snapshot AS after FROM runs r JOIN chats c ON c.id = chat_id WHERE r.id = ?', id!);
        if (!run || !run.before || !run.after || !await snapshots.exists(run.workspace, run.before) || !await snapshots.exists(run.workspace, run.after)) {
          throw new AppError(404, 'not_found', 'The file list of this task is gone');
        }
        const result = await snapshots.diff(run.workspace, run.before, run.after, path);
        if (!result) throw new AppError(404, 'not_found', 'This file was not changed in this task');
        return reply(200, result);
      }
      case 'GET runs/:id/restore':
        return reply(200, await runner.restorePoint(id!));
      case 'POST runs/:id/restore': {
        const { undo = false } = await readJson(req);
        if (typeof undo !== 'boolean') throw bad('The restore request is not valid');
        await runner.restore(id!, undo);
        return reply(200, {});
      }
      case 'GET updates':
        return reply(200, updateStatus);
      case 'POST updates/:id':
        if (id !== 'check') throw new AppError(404, 'not_found', 'Not found');
        return reply(200, await runUpdateCheck());
      case 'GET settings': {
        const installed = Boolean(findOfficeTools(options.dataDir));
        const unavailableAgents = installed
          ? agentNames.filter((name) => statuses[name] && !statuses[name]!.problem && statuses[name]!.officeOk === false)
          : [];
        return reply(200, {
          ...await backups.status(),
          officeTools: { installed, command: 'npm run install-office', unavailableAgents },
          defaultModels: readDefaultModels(db),
        });
      }
      case 'PUT settings': {
        const body = await readJson(req);
        if (typeof body.dailyBackup !== 'boolean') throw bad('That setting is not valid');
        await lease.changeFolder(() => backups.setFolder(body.backupFolder, usedPaths()));
        backups.setDaily(body.dailyBackup);
        return reply(200, { ...await backups.status(), defaultModels: readDefaultModels(db) });
      }
      case 'PATCH settings': {
        const body = await readJson(req);
        const { defaultModels: modelPatch, ...lookPatch } = body;
        const changes = Object.entries(lookPatch);
        if (!changes.length && modelPatch === undefined) throw bad('That setting is not valid');
        if (!changes.every(([key, value]) => Object.hasOwn(looks, key) && looks[key]!.includes(value as string))) throw bad('That setting is not valid');
        if (modelPatch !== undefined) saveDefaultModels(db, modelPatch);
        for (const [key, value] of changes) db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', key, value as string);
        return reply(200, readStatus());
      }
      case 'POST backups':
        return reply(201, { backupId: await backups.backUp() });
      case 'POST backups/:id': {
        if (id !== 'restore') throw new AppError(404, 'not_found', 'Not found');
        const { backupId } = await readJson(req);
        await backups.restore(String(backupId), runner.isIdle);
        await lease.restored();
        return reply(200, {});
      }
      case 'POST lease/:id': {
        if (id === 'takeover') await lease.takeOver();
        else if (id === 'keep') await lease.keepLocal();
        else throw new AppError(404, 'not_found', 'Not found');
        return reply(200, readStatus());
      }
      case 'GET calendar/:id': {
        if (id !== 'status') throw new AppError(404, 'not_found', 'Not found');
        const checkStatus = options.calendarStatus ?? defaultCalendarStatus(options.dataDir);
        const { connected, url: savedUrl } = await checkStatus();
        const claudeAvailable = !checking.has('claude') && Boolean(statuses.claude && !statuses.claude.problem);
        return reply(200, { connected, url: savedUrl ?? DEFAULT_KAIROTIC_URL, claudeAvailable });
      }
      case 'POST calendar/:id': {
        if (id === 'connect') {
          lease.assertWritable();
          const body = await readJson(req);
          const token = typeof body.token === 'string' ? body.token.trim() : '';
          if (token.length < 16 || token.length > 256) throw bad('Paste a valid read-only token from Kairotic Day');
          let calendarUrl: string;
          try {
            calendarUrl = normalizeKairoticUrl(body.url, Boolean(options.allowLoopbackCalendar));
          } catch (error) {
            throw bad((error as Error).message);
          }
          const today = localYmd((options.now ?? Date.now)(), Intl.DateTimeFormat().resolvedOptions().timeZone);
          const check = await readKairoticEvents({ url: calendarUrl, token }, today, today, options.calendarFetch ?? fetch);
          if (!check.ok) {
            const status = check.code === 'reconnect' ? 401 : 502;
            throw new AppError(status, `calendar_${check.code}`, check.code === 'reconnect' ? 'That token was rejected by Kairotic Day.' : check.message);
          }
          kairoticCredentials(options.dataDir).write({ url: calendarUrl, token });
          return reply(200, { connected: true, url: calendarUrl });
        }
        if (id === 'disconnect') {
          lease.assertWritable();
          kairoticCredentials(options.dataDir).clear();
          return reply(200, { connected: false, url: DEFAULT_KAIROTIC_URL });
        }
        if (id !== 'ask') throw new AppError(404, 'not_found', 'Not found');
        lease.assertWritable();
        const claudeAvailable = !checking.has('claude') && Boolean(statuses.claude && !statuses.claude.problem);
        if (!claudeAvailable) throw new AppError(503, 'agent_unavailable', 'Claude is not ready yet');
        const body = await readJson(req);
        const result = await askCalendar(
          {
            question: typeof body.question === 'string' ? body.question : '',
            startDate: typeof body.startDate === 'string' && body.startDate ? body.startDate : undefined,
            endDate: typeof body.endDate === 'string' && body.endDate ? body.endDate : undefined,
          },
          {
            dataDir: options.dataDir,
            now: options.now,
            runClaude: options.calendarClaude,
            readCalendar: options.calendarReader ?? defaultCalendarReader(options.dataDir, options.calendarFetch ?? fetch),
          },
        );
        return reply(200, result);
      }
      case 'GET events': {
        const from = req.headers['last-event-id'] ?? url.searchParams.get('after');
        if (from !== null && !/^\d{1,15}$/.test(String(from))) throw bad('The event position is not valid');
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('retry: 1000\n\n');
        if (from !== null) eventsAfter(Number(from)).forEach((event) => writeEvent(res, event));
        streams.add(res);
        res.on('close', () => streams.delete(res));
        return;
      }
      default:
        throw new AppError(404, 'not_found', 'Not found');
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const origin = `http://127.0.0.1:${port}`;
    if (req.headers.host !== `127.0.0.1:${port}`) throw new AppError(403, 'bad_host', 'The address is not valid');
    const url = new URL(req.url ?? '/', origin);
    const file = files[url.pathname];
    if (req.method === 'GET' && file) {
      const body = readFileSync(new URL(`../public/${file[0]}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache' }).end(body);
      return;
    }
    if (url.pathname === '/favicon.ico') return void res.writeHead(204).end();

    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && url.pathname === '/login') {
      const token = url.searchParams.get('t') ?? '';
      const expires = tokens.get(token);
      tokens.delete(token);
      if (expires && Date.now() < expires) {
        res.setHeader('Set-Cookie', `samut_${port}=${session}; HttpOnly; SameSite=Strict; Path=/`);
      }
      res.writeHead(303, { Location: '/' }).end(); // Without a cookie, the page explains how to open Protheon.
      return;
    }
    const cookies = (req.headers.cookie ?? '').split(/;\s*/);
    if (!cookies.includes(`samut_${port}=${session}`)) throw new AppError(401, 'no_session', 'Open Protheon again from Terminal');
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin !== origin) throw new AppError(403, 'bad_origin', 'The request came from another web page');
    if (!ready) throw new AppError(503, 'starting', 'Protheon is starting');
    if (!url.pathname.startsWith('/api/')) throw new AppError(404, 'not_found', 'This page was not found');
    await api(req, res, url);
  }

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    handle(req, res).catch((error) => {
      if (!(error instanceof AppError)) console.error(error);
      if (res.headersSent) return void res.destroy();
      const known = error instanceof AppError ? error : new AppError(500, 'internal', 'Something went wrong in Protheon. See Terminal for details');
      if (known.status === 413) res.setHeader('Connection', 'close');
      res.writeHead(known.status, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: { code: known.code, message: known.message } }));
    });
  });

  let port = options.port;
  const loginUrl = () => {
    const now = Date.now();
    for (const [token, expires] of tokens) if (expires < now) tokens.delete(token);
    const token = randomBytes(32).toString('base64url');
    tokens.set(token, now + TOKEN_LIFE);
    return `http://127.0.0.1:${port}/login?t=${token}`;
  };
  try {
    // The port comes before recovery: if it is taken, no process has been stopped.
    await new Promise<void>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => reject(
        error.code === 'EADDRINUSE' ? new Error(`Port ${options.port} is in use. Close the program that uses it, or set SAMUT_PORT to another number`) : error));
      server.listen(options.port, '127.0.0.1', resolve);
    });
    port = (server.address() as AddressInfo).port;
    options.onListen?.(loginUrl()); // The page shows that Protheon is starting.
    await runner.recover();
    attachments.cleanUp();
    if (options.checkAgentsInBackground) {
      for (const name of Object.keys(options.agents)) checking.add(name as AgentName);
      void checkAgents();
    } else {
      await checkAgents();
    }
    if (options.defaultBackupFolder) backups.useDefaultFolder(options.defaultBackupFolder, usedPaths());
    await lease.start();
    ready = true;
    scheduler.start();
  } catch (error) {
    server.close();
    server.closeAllConnections();
    db.close();
    throw error;
  }

  const hourly = setInterval(() => {
    attachments.cleanUp();
    if (lease.state().state === 'held') void backups.daily();
  }, 60 * 60 * 1000);
  if (options.checkUpdatesInBackground) {
    const timer = setTimeout(() => { void runUpdateCheck(); }, 2_000);
    timer.unref?.();
  }
  let stopping: Promise<void> | undefined;
  return {
    port,
    loginUrl,
    stop: () => stopping ??= (async () => {
      ready = false;
      clearInterval(hourly);
      await scheduler.stop();
      for (const clone of clones.values()) clone.cancel.abort();
      await Promise.all([...clones.values()].map((clone) => clone.ended));
      await runner.stopAll();
      await backups.idle();
      await lease.stop();
      server.close();
      server.closeAllConnections();
      db.close();
    })(),
  };
}

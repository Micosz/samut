import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';
import { cleanAttachmentName, MAX_FOLDER_HEADER, validateFolderPlan } from './folder-path.ts';
import { extractPdfText } from './pdf-text.ts';
import { extractZipToFolder } from './zip.ts';

export type Attachment = { id: string; name: string; size: number; files: number | null; runId: string | null; queuedId: string | null };
export type AttachmentItem = { path: string; files: number | null };

const MAX_SIZE = 25 * 1024 * 1024;
const MAX_PER_MESSAGE = 10;
const DAY = 24 * 60 * 60 * 1000;

function cleanName(header: unknown): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(String(header ?? ''));
  } catch {
    throw new AppError(400, 'invalid_input', "That file name can't be used");
  }
  return cleanAttachmentName(decoded, 'file');
}

/** Files live in attachments/<chat>/<attachment>/<name>, so names never meet each other. */
export function createAttachments(db: Db, dataDir: string) {
  const folderOf = (chatId: string, id = '') => join(dataDir, 'attachments', chatId, id);

  async function add(chatId: string, req: IncomingMessage): Promise<Attachment> {
    const name = cleanName(req.headers['x-file-name']);
    const tooLarge = new AppError(413, 'too_large', 'This file is larger than 25 MB');
    if (Number(req.headers['content-length']) > MAX_SIZE) throw tooLarge;
    const id = randomUUID();
    const folder = folderOf(chatId, id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    let size = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        size += chunk.length;
        next(size > MAX_SIZE ? tooLarge : null, chunk);
      },
    });
    try {
      const target = join(folder, name);
      await pipeline(req, count, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      if (/\.zip$/i.test(name)) {
        const extracted = await extractZipToFolder(target, folder, name);
        rmSync(target, { force: true });
        db.run('INSERT INTO attachments (id, chat_id, name, size, files, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          id, chatId, extracted.name, extracted.totalBytes, extracted.files, Date.now());
        return { id, name: extracted.name, size: extracted.totalBytes, files: extracted.files, runId: null, queuedId: null };
      }
      if (/\.pdf$/i.test(name)) {
        const text = await extractPdfText(target);
        if (text) writeFileSync(join(folder, `${name}.txt`), text, { mode: 0o600 });
      }
      // Fails if the chat was deleted meanwhile.
      db.run('INSERT INTO attachments (id, chat_id, name, size, files, created_at) VALUES (?, ?, ?, ?, NULL, ?)', id, chatId, name, size, Date.now());
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    return { id, name, size, files: null, runId: null, queuedId: null };
  }

  /**
   * Streams one folder attachment from `<JSON line>\n<file1 bytes><file2 bytes>...` directly to disk.
   * Any size mismatch, path error or mid-stream disconnect removes the partial folder and inserts no row.
   */
  async function addFolder(chatId: string, req: IncomingMessage): Promise<Attachment> {
    const id = randomUUID();
    const folder = folderOf(chatId, id);
    let headerBuf = Buffer.alloc(0);
    let plan: ReturnType<typeof validateFolderPlan> | null = null;
    let rootDir = '';
    let index = 0;
    let remaining = 0;
    let handle: FileHandle | null = null;

    const closeHandle = async () => {
      if (!handle) return;
      const current = handle;
      handle = null;
      await current.close();
    };

    const advanceFiles = async () => {
      while (plan && !handle && index < plan.entries.length) {
        const entry = plan.entries[index]!;
        const target = join(rootDir, ...entry.parts);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        handle = await openFile(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        remaining = entry.size;
        if (remaining === 0) {
          await closeHandle();
          index++;
        }
      }
    };

    const writePayload = async (buf: Buffer) => {
      let offset = 0;
      while (offset < buf.length) {
        if (!handle) await advanceFiles();
        if (!handle) throw new AppError(400, 'invalid_input', 'The folder upload has more bytes than declared');
        const take = Math.min(remaining, buf.length - offset);
        const slice = buf.subarray(offset, offset + take);
        let written = 0;
        while (written < slice.length) {
          const res = await handle.write(slice, written, slice.length - written);
          written += res.bytesWritten;
        }
        offset += take;
        remaining -= take;
        if (remaining === 0) {
          await closeHandle();
          index++;
          await advanceFiles();
        }
      }
    };

    try {
      for await (const raw of req) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (!plan) {
          const nl = chunk.indexOf(0x0a);
          if (nl === -1) {
            if (headerBuf.length + chunk.length > MAX_FOLDER_HEADER) {
              throw new AppError(413, 'too_large', 'The folder header is larger than 1 MB');
            }
            headerBuf = Buffer.concat([headerBuf, chunk]);
            continue;
          }
          if (headerBuf.length + nl > MAX_FOLDER_HEADER) {
            throw new AppError(413, 'too_large', 'The folder header is larger than 1 MB');
          }
          const line = Buffer.concat([headerBuf, chunk.subarray(0, nl)]).toString('utf8');
          headerBuf = Buffer.alloc(0);
          let meta: unknown;
          try {
            meta = JSON.parse(line);
          } catch {
            throw new AppError(400, 'invalid_input', 'The folder header is not valid JSON');
          }
          if (!meta || typeof meta !== 'object') throw new AppError(400, 'invalid_input', 'The folder header is not valid');
          const { name, files } = meta as { name?: unknown; files?: unknown };
          plan = validateFolderPlan(name, files);
          rootDir = join(folder, plan.name);
          mkdirSync(rootDir, { recursive: true, mode: 0o700 });
          await advanceFiles();
          const rest = chunk.subarray(nl + 1);
          if (rest.length) await writePayload(rest);
        } else {
          await writePayload(chunk);
        }
      }
      if (!plan) throw new AppError(400, 'invalid_input', 'The folder upload was empty');
      await advanceFiles();
      if (handle || index !== plan.entries.length || remaining !== 0) {
        throw new AppError(400, 'invalid_input', 'The folder upload ended before all files finished');
      }
      db.run('INSERT INTO attachments (id, chat_id, name, size, files, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, chatId, plan.name, plan.totalBytes, plan.entries.length, Date.now());
      return { id, name: plan.name, size: plan.totalBytes, files: plan.entries.length, runId: null, queuedId: null };
    } catch (error) {
      await closeHandle().catch(() => {});
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }

  function remove(id: string) {
    const row = db.get<{ chat_id: string }>('SELECT chat_id FROM attachments WHERE id = ? AND run_id IS NULL AND queued_id IS NULL', id);
    if (!row) throw new AppError(404, 'not_found', 'This attachment was not found');
    db.run('DELETE FROM attachments WHERE id = ?', id);
    rmSync(folderOf(row.chat_id, id), { recursive: true, force: true });
  }

  /** Gives a message its files, and copies of those sent with `fromRunId`. Call inside the transaction that saves the message. */
  function claim(chatId: string, ids: unknown, runId: string, fromRunId?: string) {
    const kept = fromRunId === undefined ? 0 : db.get<{ count: number }>('SELECT count(*) AS count FROM attachments WHERE run_id = ?', fromRunId)!.count;
    if (!Array.isArray(ids) || ids.length + kept > MAX_PER_MESSAGE) throw new AppError(400, 'invalid_input', `A message can have up to ${MAX_PER_MESSAGE} files`);
    for (const id of ids) {
      const { changes } = db.run('UPDATE attachments SET run_id = ? WHERE id = ? AND chat_id = ? AND run_id IS NULL AND queued_id IS NULL', runId, String(id), chatId);
      if (changes !== 1) throw new AppError(400, 'invalid_input', 'An attachment is missing. Attach it again');
    }
    if (fromRunId !== undefined) copy(fromRunId, chatId, runId); // Last, because it can't be rolled back.
  }

  /** Ties draft attachments to a queued message inside the transaction that queues it. */
  function claimForQueue(chatId: string, ids: unknown, queuedId: string) {
    if (!Array.isArray(ids) || ids.length > MAX_PER_MESSAGE) throw new AppError(400, 'invalid_input', `A message can have up to ${MAX_PER_MESSAGE} files`);
    for (const id of ids) {
      const { changes } = db.run('UPDATE attachments SET queued_id = ? WHERE id = ? AND chat_id = ? AND run_id IS NULL AND queued_id IS NULL', queuedId, String(id), chatId);
      if (changes !== 1) throw new AppError(400, 'invalid_input', 'An attachment is missing. Attach it again');
    }
  }

  /** Moves attachments from a queued message to its run inside the dequeue transaction. */
  function claimFromQueue(chatId: string, queuedId: string, runId: string) {
    db.run('UPDATE attachments SET run_id = ?, queued_id = NULL WHERE chat_id = ? AND queued_id = ?', runId, chatId, queuedId);
  }

  /** Removes files on disk for a queued message before its row is deleted. */
  function removeForQueue(chatId: string, queuedId: string) {
    for (const { id } of db.all<{ id: string }>('SELECT id FROM attachments WHERE chat_id = ? AND queued_id = ?', chatId, queuedId)) {
      rmSync(folderOf(chatId, id), { recursive: true, force: true });
    }
  }

  /** Gives another run its own copies of the files sent with a run. Call inside the transaction that saves that run. */
  function copy(fromRunId: string, chatId: string, runId: string) {
    const rows = db.all<{ id: string; chat_id: string; name: string; size: number; files: number | null; created_at: number }>(
      'SELECT id, chat_id, name, size, files, created_at FROM attachments WHERE run_id = ? ORDER BY created_at, rowid', fromRunId);
    const made: string[] = [];
    try {
      for (const row of rows) {
        const id = randomUUID();
        db.run('INSERT INTO attachments (id, chat_id, run_id, name, size, files, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          id, chatId, runId, row.name, row.size, row.files, row.created_at);
        const source = join(folderOf(row.chat_id, row.id), row.name);
        if (!existsSync(source)) continue; // A restored chat has the names, not the files.
        const folder = folderOf(chatId, id);
        made.push(folder);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        if (row.files !== null) cpSync(source, join(folder, row.name), { recursive: true, errorOnExist: true });
        else copyFileSync(source, join(folder, row.name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
    } catch (error) {
      for (const folder of made) rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }

  const items = (chatId: string, promptSeq: number): AttachmentItem[] => db.all<{ id: string; name: string; files: number | null }>(
    `SELECT id, name, files FROM attachments
     WHERE run_id = (SELECT run_id FROM messages WHERE chat_id = ? AND seq = ?) ORDER BY created_at, rowid`, chatId, promptSeq)
    .map(({ id, name, files }) => ({ path: join(folderOf(chatId, id), name), files }))
    .filter(({ path }) => existsSync(path)) // A restored chat has the names, not the files.
    .map(({ path, files }) => ({ path: realpathSync.native(path), files }));

  function addBuffer(chatId: string, rawName: string, data: Buffer): Attachment {
    const name = cleanAttachmentName(rawName, 'file');
    if (data.length > MAX_SIZE) throw new AppError(413, 'too_large', 'This file is larger than 25 MB');
    const id = randomUUID();
    const folder = folderOf(chatId, id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(folder, name), data, { flag: 'wx', mode: 0o600 });
      db.run('INSERT INTO attachments (id, chat_id, name, size, files, created_at) VALUES (?, ?, ?, ?, NULL, ?)', id, chatId, name, data.length, Date.now());
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    return { id, name, size: data.length, files: null, runId: null, queuedId: null };
  }

  return {
    add, addBuffer, addFolder, remove, claim, claimForQueue, claimFromQueue, removeForQueue, copy, items,
    list: (chatId: string) => db.all<Attachment>(
      'SELECT id, name, size, files, run_id AS runId, queued_id AS queuedId FROM attachments WHERE chat_id = ? ORDER BY created_at, rowid', chatId),
    /** Real paths of the files and folders sent with a message. */
    paths: (chatId: string, promptSeq: number) => items(chatId, promptSeq).map(({ path }) => path),
    forgetChat: (chatId: string) => rmSync(folderOf(chatId), { recursive: true, force: true }),
    cleanUp(now = Date.now()) {
      for (const { id } of db.all<{ id: string }>('SELECT id FROM attachments WHERE run_id IS NULL AND queued_id IS NULL AND created_at < ?', now - DAY)) remove(id);
    },
  };
}
export type Attachments = ReturnType<typeof createAttachments>;

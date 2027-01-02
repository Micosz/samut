import { fileWord, matching, quotaWarning, quoted } from './composer.js';
import { findText } from './find.js';
import { formatPickedMessage, pickedChipLabel } from './picker.js';
import { parseQuestionCard, renderText } from './render.js';
import { sumUsage, usageOfRuns } from './usage.js';

let nextPaneId = 0;

/** Clones `#pane-template` into `root` and suffixes all local IDs/references with `-p<n>` so multiple panes never collide. */
function mountTemplate(template, root, suffix) {
  const frag = template.content.cloneNode(true);
  for (const el of frag.querySelectorAll('[data-id]')) {
    el.id = `${el.dataset.id}-${suffix}`;
    delete el.dataset.id;
  }
  const refMap = [
    ['data-for', 'for'],
    ['data-controls', 'aria-controls'],
    ['data-describedby', 'aria-describedby'],
    ['data-labelledby', 'aria-labelledby'],
    ['data-popovertarget', 'popovertarget'],
  ];
  for (const [dataAttr, realAttr] of refMap) {
    for (const el of frag.querySelectorAll(`[${dataAttr}]`)) {
      el.setAttribute(realAttr, `${el.getAttribute(dataAttr)}-${suffix}`);
      el.removeAttribute(dataAttr);
    }
  }
  root.replaceChildren(frag);
}

const activeRun = (run) => run && ['queued', 'running'].includes(run.status);
const isSide = (run) => run?.kind === 'side';
const encode = (path) => encodeURIComponent(path);
const [shortFmt, wholeFmt] = [new Intl.NumberFormat('en', { notation: 'compact' }), new Intl.NumberFormat('en')];
const tokensText = ({ inputTokens, outputTokens }, number = shortFmt, cached = 0) =>
  `${number.format(inputTokens)} read${cached ? ` (${number.format(cached)} from cache)` : ''} · ${number.format(outputTokens)} written`;
const nameOf = ({ family, version }) => `${family} ${version}`.trim();

const SKIP_FOLDER_PARTS = new Set(['node_modules', '__pycache__']);
const skippedPart = (name) => !name || name.startsWith('.') || SKIP_FOLDER_PARTS.has(name.toLowerCase());

function titleFrom(text) {
  const line = text.trim().split('\n')[0].replace(/^[#>*\-\s]+/, '').trim() || 'New chat';
  const letters = [...new Intl.Segmenter('th').segment(line)].map(({ segment }) => segment);
  return letters.length > 60 ? `${letters.slice(0, 60).join('').slice(0, 199).trimEnd()}…` : line.slice(0, 200);
}

function formatRequestBytes(bytes) {
  if (bytes === null || bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function checkFolderEntries(name, entries) {
  if (!entries.length) throw new Error(`Folder “${name}” has no files to attach`);
  if (entries.length > 500) throw new Error('A folder can have up to 500 files');
  let total = 0;
  for (const { path, file } of entries) {
    if (path.split('/').length > 20) throw new Error('This folder is more than 20 levels deep');
    if (new TextEncoder().encode(path).length > 1000) throw new Error('A file path in this folder is longer than 1,000 bytes');
    if (file.size > 25 * 1024 * 1024) throw new Error(`${path} is larger than 25 MB`);
    total += file.size;
    if (total > 100 * 1024 * 1024) throw new Error('This folder is larger than 100 MB');
  }
}

function checkFiles(files, already) {
  if (already + files.length > 10) throw new Error('A message can have up to 10 files');
  for (const file of files) {
    if (file._folder) checkFolderEntries(file.name, file._entries);
    else if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} is larger than 25 MB`);
  }
}

/**
 * Creates a self-contained chat pane inside `root`.
 * Holds all per-chat state in closure and queries only inside `root`.
 */
export function createPane(root, ctx) {
  const paneNum = ++nextPaneId;
  const suffix = `p${paneNum}`;
  root.classList.add('pane');
  root.dataset.pane = suffix;
  mountTemplate(ctx.paneTemplate, root, suffix);

  const q = (role) => root.querySelector(`[data-role="${role}"]`);
  const { element, api, guard, guardQuietly, copyButton, native, names, efforts, when, span, ownFolder, canPreview } = ctx;

  // Per-pane state (zero module-level chat state).
  let current = null;
  let draft = { project: null, folder: '', network: false, files: [] };
  let agent = 'claude';
  const chosen = { claude: { model: '', effort: '' }, codex: { model: '', effort: '' }, gemini: { model: '', effort: '' } };
  let sending = false;
  let loading = 0;
  let livePaint = 0;
  const editors = new Map();
  let found = [];
  let foundAt = -1;
  let picked = null;
  let copyInfo = null;
  let copyInfoChatId = null;
  let copyChoices = {};
  const pendingPermissionPicks = new Map();
  const closedLimits = {};
  let shownLimit = '';
  let skills = null;
  let folders = new Map();
  let entered = '';
  let caret = -1;
  const cleanups = [];

  const onDoc = (type, fn, opts) => {
    document.addEventListener(type, fn, opts);
    cleanups.push(() => document.removeEventListener(type, fn, opts));
  };
  const onWin = (type, fn, opts) => {
    window.addEventListener(type, fn, opts);
    cleanups.push(() => window.removeEventListener(type, fn, opts));
  };

  const mainWork = () => current?.runs.find((run) => !isSide(run) && activeRun(run));
  const sideWork = () => current?.runs.find((run) => isSide(run) && activeRun(run));
  const projectOf = (chat) => ctx.getProjects().find((p) => p.id === chat?.projectId) ?? null;
  const modelName = (id) => {
    const known = Object.values(ctx.getModels()).flat().find((model) => model.id === id);
    return known ? nameOf(known) : id;
  };
  const activeScope = () => (current?.chat.role === 'coordinator' || current?.chat.role === 'task' ? 'coordinator' : 'chat');

  function effectiveDefaultModel(agentName) {
    const offered = ctx.getModels()[agentName] ?? [];
    const standard = offered.find((model) => model.standard) ?? null;
    const savedId = ctx.getDefaultModels()?.[activeScope()]?.[agentName] ?? null;
    if (!savedId) return { model: standard, id: standard?.id ?? null };
    if (offered.length > 0) {
      const foundModel = offered.find((model) => model.id === savedId && !model.locked);
      return foundModel ? { model: foundModel, id: foundModel.id } : { model: standard, id: standard?.id ?? null };
    }
    return { model: null, id: savedId };
  }

  function textNodes(text) {
    const nodes = renderText(text, document);
    for (const pre of nodes.flatMap((node) => [...(node.matches('pre') ? [node] : []), ...node.querySelectorAll('pre')])) {
      const code = pre.textContent;
      const box = element('div', { className: 'code' });
      pre.replaceWith(box);
      box.append(element('header', {}, element('span', { textContent: pre.title || 'Code' }), copyButton(() => code)), pre);
      pre.tabIndex = 0;
      if (nodes.includes(pre)) nodes[nodes.indexOf(pre)] = box;
    }
    for (const table of nodes.flatMap((node) => [...(node.matches('table') ? [node] : []), ...node.querySelectorAll('table')])) {
      const box = element('div', { className: 'table', tabIndex: 0 });
      table.replaceWith(box);
      box.append(table);
      if (nodes.includes(table)) nodes[nodes.indexOf(table)] = box;
    }
    return nodes;
  }

  function commandNode({ command, exitCode, output }) {
    const label = exitCode === undefined ? 'running' : exitCode === 0 ? 'ok' : `exit ${exitCode}`;
    return element('details', { className: 'command' },
      element('summary', {}, element('code', { textContent: command }), element('small', { textContent: label })),
      ...(output ? [element('pre', { textContent: output })] : []));
  }

  const folderLabel = () => {
    const path = current ? current.chat.workspace : draft.folder;
    return !path ? 'New folder' : ownFolder(path) ? 'Its own folder' : path.split('/').at(-1);
  };

  async function loadChanges(run) {
    current.changes ??= new Map();
    if (!current.changes.has(run.id)) current.changes.set(run.id, api('GET', `runs/${run.id}/changes`));
    return current.changes.get(run.id);
  }

  function fileNodes(run, events) {
    const files = events.findLast((event) => event.type === 'files')?.payload ?? run.files;
    if (!files) return [];
    const total = files.added + files.changed + files.deleted;
    if (!total) return [];
    const parts = [files.added && `${files.added} added`, files.changed && `${files.changed} changed`, files.deleted && `${files.deleted} deleted`].filter(Boolean);
    const list = element('ul', { className: 'changed' });
    const cards = element('div', { className: 'cards' });
    const body = element('div', {}, list);
    const restore = element('button', { type: 'button', textContent: 'Restore files', disabled: ctx.getReadOnly() || run.restorable === false });
    const undo = element('button', { type: 'button', textContent: 'Undo restore', hidden: true, disabled: ctx.getReadOnly() });
    const open = (path) => guard(() => ctx.onOpenFile(pane, path, false, run.id));
    const openDiff = (path) => guard(() => ctx.onOpenDiff(pane, run.id, path));
    let loaded = false;
    const fill = guard(async () => {
      if (loaded) return;
      loaded = true;
      const { added, changed, deleted, skipped, restorable } = await loadChanges(run);
      const item = (mark, path, removable) => {
        const diffBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Changes' });
        diffBtn.addEventListener('click', openDiff(path));
        const nameBtn = removable
          ? element('span', { textContent: path })
          : element('button', { type: 'button', className: 'file-name', textContent: path });
        if (!removable) nameBtn.addEventListener('click', open(path));
        return element('li', {}, element('span', { className: 'mark', textContent: mark }), nameBtn, diffBtn);
      };
      list.replaceChildren(
        ...added.map((path) => item('+', path, false)),
        ...changed.map((path) => item('~', path, false)),
        ...deleted.map((path) => item('-', path, true)),
      );
      if (skipped?.length) body.append(element('p', { className: 'notice', textContent: `Skipped: ${skipped.join(', ')}` }));
      restore.disabled = ctx.getReadOnly() || !restorable;
      if (restorable) {
        const point = await api('GET', `runs/${run.id}/restore`);
        restore.disabled = ctx.getReadOnly() || !point.available;
        if (point.otherChats) restore.title = `${point.otherChats} other ${point.otherChats === 1 ? 'chat' : 'chats'} worked in this folder since then`;
      }
      cards.replaceChildren(...[...added, ...changed].filter(canPreview).slice(0, 4).map((path) => {
        const btn = element('button', { type: 'button', className: 'card' },
          element('b', { textContent: path.split('/').at(-1) }),
          element('small', { textContent: path.includes('/') ? path.split('/').slice(0, -1).join('/') : 'Open preview' }));
        btn.addEventListener('click', open(path));
        return btn;
      }));
    });
    const detail = element('details', { className: 'files' },
      element('summary', {}, element('span', { textContent: `${total} ${total === 1 ? 'file' : 'files'} (${parts.join(', ')})` })),
      body);
    detail.addEventListener('toggle', () => { if (detail.open) void fill(); });
    if (events.some((event) => event.type === 'restore')) undo.hidden = false;
    restore.addEventListener('click', guard(async () => {
      const { otherChats } = await api('GET', `runs/${run.id}/restore`);
      const warn = otherChats ? `\n\n${otherChats} other ${otherChats === 1 ? 'chat' : 'chats'} also worked in this folder since then.` : '';
      if (!confirm(`Put the files back to before this answer?${warn}`)) return;
      await api('POST', `runs/${run.id}/restore`, {});
      await reload();
    }));
    undo.addEventListener('click', guard(async () => {
      await api('POST', `runs/${run.id}/restore`, { undo: true });
      await reload();
    }));
    if (!run.inCopy) body.append(element('div', { className: 'restore-actions' }, restore, undo));
    return [detail, cards];
  }

  function workingLabel(run, events) {
    if (run.status === 'queued') {
      const pos = events.findLast((event) => event.type === 'status')?.payload?.queuePosition;
      return pos ? `Waiting in line (#${pos})` : 'Waiting in line';
    }
    const last = events.findLast((event) => ['tool', 'command'].includes(event.type));
    if (!last) return 'Thinking';
    if (last.type === 'command') return last.payload.exitCode === undefined ? `Running ${last.payload.command.split('\n')[0].slice(0, 60)}` : 'Thinking';
    return `${last.payload.name}${last.payload.target ? ` ${last.payload.target.slice(0, 60)}` : ''}`;
  }

  function withoutBlocks(run, text) {
    const made = (list) => (list ?? []).some((item) => item.runId === run.id);
    const blockNames = [...(made(current.proposals) ? ['tasks'] : []), ...(made(current.memoryProposals) ? ['memory'] : [])];
    if (!blockNames.length) return text;
    return text.replace(new RegExp(`\`\`\`(?:${blockNames.join('|')})\\n[\\s\\S]*?\`\`\``, 'gi'), '').trim();
  }

  function proposalCard(proposal) {
    const card = element('section', { className: `proposal ${proposal.status}` });
    const title = element('input', { value: proposal.title, maxlength: 200, disabled: proposal.status !== 'pending' || ctx.getReadOnly(), ariaLabel: 'Task title' });
    const prompt = element('textarea', { rows: 3, value: proposal.prompt, disabled: proposal.status !== 'pending' || ctx.getReadOnly(), ariaLabel: 'Task instructions' });
    const agentSel = element('select', { disabled: proposal.status !== 'pending' || ctx.getReadOnly(), ariaLabel: 'Agent' },
      ...['claude', 'codex', 'gemini'].map((name) => new Option(names[name], name, false, name === proposal.agent)));
    const head = element('header', {}, title, agentSel);
    card.append(head, prompt);
    if (proposal.reason) card.append(element('p', { className: 'notice', textContent: proposal.reason }));
    if (proposal.status === 'pending') {
      const startBtn = element('button', { type: 'button', textContent: 'Start task', disabled: ctx.getReadOnly() });
      const dismissBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Dismiss', disabled: ctx.getReadOnly() });
      startBtn.addEventListener('click', guard(async () => {
        startBtn.disabled = true;
        await api('POST', `proposals/${proposal.id}/start`, { title: title.value, prompt: prompt.value, agent: agentSel.value });
        await reload();
      }));
      dismissBtn.addEventListener('click', guard(async () => {
        dismissBtn.disabled = true;
        await api('PATCH', `proposals/${proposal.id}`, { status: 'dismissed' });
        await reload();
      }));
      card.append(element('footer', {}, dismissBtn, startBtn));
    } else if (proposal.taskChatId) {
      const openBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Open task' });
      openBtn.addEventListener('click', guard(() => open(proposal.taskChatId)));
      card.append(element('footer', {}, element('small', { textContent: 'Started' }), openBtn));
    }
    return card;
  }

  function memoryCard(proposal) {
    const card = element('section', { className: `proposal ${proposal.status}` });
    card.append(element('p', { textContent: proposal.text }));
    if (proposal.status === 'pending') {
      const saveBtn = element('button', { type: 'button', textContent: 'Save to project memory', disabled: ctx.getReadOnly() });
      const dismissBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Dismiss', disabled: ctx.getReadOnly() });
      saveBtn.addEventListener('click', guard(async () => {
        saveBtn.disabled = true;
        await api('POST', `memory-proposals/${proposal.id}/save`, {});
        await reload();
      }));
      dismissBtn.addEventListener('click', guard(async () => {
        dismissBtn.disabled = true;
        await api('POST', `memory-proposals/${proposal.id}/dismiss`, {});
        await reload();
      }));
      card.append(element('footer', {}, dismissBtn, saveBtn));
    } else {
      card.append(element('footer', {}, element('small', { textContent: 'Saved to project memory' })));
    }
    return card;
  }

  function permissionCard(run, items) {
    const pending = items.every((item) => item.status === 'pending');
    const card = element('section', { className: 'permission-card', ariaLabel: 'Permission request' });
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.preventDefault();
    });
    card.append(element('h4', { textContent: 'Claude was stopped from doing this' }));
    const list = element('ul', { className: 'permission-list' });
    const validIds = new Set(items.map((item) => item.id));
    const saved = pending ? pendingPermissionPicks.get(run.id) : null;
    const selected = new Set(saved ? [...saved].filter((id) => validIds.has(id)) : []);
    if (!pending || selected.size === 0) pendingPermissionPicks.delete(run.id);
    else pendingPermissionPicks.set(run.id, selected);
    let allowBtn = null;
    let denyBtn = null;
    const readOnly = ctx.getReadOnly();

    for (const item of items) {
      const title = item.kind === 'file' ? 'Read one file' : 'Reach one site';
      const targetText = item.kind === 'file' ? `${item.target} · ${formatRequestBytes(item.size)}` : item.target;
      const note = item.kind === 'file'
        ? 'Claude gets a copy. Its text is sent to Anthropic.'
        : "Commands may also send this chat's files there.";
      const statusText = item.status === 'allowed' ? 'Allowed for one run'
        : item.status === 'denied' ? 'Not allowed'
        : item.status === 'expired' ? 'Expired' : '';
      const detail = element('div', { className: 'permission-item-body' },
        element('strong', { textContent: title }),
        element('code', { className: 'permission-target', textContent: targetText }),
        element('small', { textContent: note }),
        ...(statusText ? [element('small', { className: `permission-status ${item.status}`, textContent: statusText })] : []));
      if (pending) {
        const box = element('input', { type: 'checkbox', checked: selected.has(item.id), disabled: readOnly });
        box.addEventListener('change', () => {
          if (box.checked) selected.add(item.id);
          else selected.delete(item.id);
          if (selected.size) pendingPermissionPicks.set(run.id, selected);
          else pendingPermissionPicks.delete(run.id);
          if (allowBtn) allowBtn.disabled = readOnly || selected.size === 0;
        });
        list.append(element('li', {}, element('label', { className: 'permission-item' }, box, detail)));
      } else {
        list.append(element('li', { className: 'permission-item answered' }, detail));
      }
    }
    card.append(list);
    if (pending) {
      denyBtn = element('button', { type: 'button', className: 'quiet', textContent: "Don't allow", disabled: readOnly });
      allowBtn = element('button', { type: 'button', textContent: 'Allow selected', disabled: readOnly || selected.size === 0 });
      const submit = (ids) => guard(async () => {
        denyBtn.disabled = true;
        allowBtn.disabled = true;
        try {
          await api('POST', `runs/${run.id}/requests`, { allow: ids });
          pendingPermissionPicks.delete(run.id);
          await reload();
        } catch (error) {
          await reload();
          throw error;
        }
      });
      denyBtn.addEventListener('click', submit([]));
      allowBtn.addEventListener('click', () => submit([...selected])());
      card.append(element('footer', { className: 'permission-actions' },
        element('small', { textContent: 'Only for the next run.' }),
        element('div', { className: 'permission-buttons' }, denyBtn, allowBtn)));
    }
    return card;
  }

  function stopButton(run) {
    const button = element('button', { type: 'button', className: 'quiet', textContent: 'Stop' });
    button.addEventListener('click', guard(async () => {
      button.disabled = true;
      await api('POST', `runs/${run.id}/stop`);
    }));
    return button;
  }

  async function branch(upToRunId) {
    const { chat } = await api('POST', `chats/${current.chat.id}/fork`, { upToRunId });
    await ctx.onBranch(pane, chat.id);
  }

  function branchButton(run) {
    const button = element('button', { type: 'button', className: 'quiet', textContent: 'Branch from here', title: 'Start a new chat with everything up to this answer', disabled: ctx.getReadOnly() });
    button.addEventListener('click', guard(async () => {
      button.disabled = true;
      try {
        await branch(run.id);
      } finally {
        button.disabled = ctx.getReadOnly();
      }
    }));
    return button;
  }

  function reviewButton(run) {
    const available = ctx.getAgents().filter((item) => item.available);
    const defaultAgent = available.find((item) => item.name !== run.agent) ?? available[0] ?? null;
    const disabled = !defaultAgent || Boolean(mainWork()) || ctx.getReadOnly();
    const button = element('button', { type: 'button', className: 'quiet', textContent: defaultAgent ? `Ask ${names[defaultAgent.name]} to review` : 'Review', disabled });
    if (available.length <= 1) {
      button.addEventListener('click', guard(async () => {
        if (!defaultAgent) return;
        button.disabled = true;
        await api('POST', `chats/${current.chat.id}/review`, { agent: defaultAgent.name });
        await reload();
      }));
      return button;
    }
    const select = element('select', { className: 'review-select', ariaLabel: 'Reviewer agent', disabled },
      ...available.map((item) => element('option', { value: item.name, textContent: names[item.name] ?? item.name, selected: item.name === defaultAgent.name })));
    select.addEventListener('change', () => {
      button.textContent = `Ask ${names[select.value] ?? select.value} to review`;
    });
    button.addEventListener('click', guard(async () => {
      button.disabled = true;
      select.disabled = true;
      await api('POST', `chats/${current.chat.id}/review`, { agent: select.value });
      await reload();
    }));
    return element('span', { className: 'review-picker' }, select, button);
  }

  function answerNodes(run, events, messages) {
    const nodes = [];
    const notices = events.filter((event) => event.type === 'notice');
    for (const { payload } of notices) nodes.push(element('p', { className: 'notice', textContent: payload.message }));
    const work = events.filter((event) => event.type === 'command' || event.type === 'tool');
    if (work.length) {
      const done = new Map();
      const ordered = [];
      for (const event of work) {
        if (event.type === 'command') {
          if (done.has(event.payload.id)) Object.assign(done.get(event.payload.id), event.payload);
          else { const entry = { ...event.payload }; done.set(entry.id, entry); ordered.push({ kind: 'command', entry }); }
        } else {
          ordered.push({ kind: 'tool', entry: event.payload });
        }
      }
      nodes.push(element('details', { className: 'steps' },
        element('summary', { textContent: `${ordered.length} ${ordered.length === 1 ? 'step' : 'steps'}` }),
        ...ordered.map((item) => (item.kind === 'command'
          ? commandNode(item.entry)
          : element('p', { className: 'tool' }, element('b', { textContent: item.entry.name }), element('code', { textContent: item.entry.target }))))));
    }
    const textEvents = events.filter((event) => event.type === 'text').map((event) => event.payload.text);
    const saved = messages.filter((m) => m.author !== 'user').map((m) => m.text);
    const bodyText = saved.length ? saved.join('\n\n') : textEvents.join('\n\n');
    const clean = bodyText ? withoutBlocks(run, bodyText) : '';
    if (clean) nodes.push(...textNodes(clean));
    if (activeRun(run)) {
      const liveDiv = element('div', { className: 'live' });
      if (!isSide(run) && current.live) liveDiv.replaceChildren(...textNodes(current.live));
      nodes.push(liveDiv, element('p', { className: 'working' }, element('span', { textContent: workingLabel(run, events) }), ...(isSide(run) ? [stopButton(run)] : [])));
    }
    if (run.errorMessage && !activeRun(run)) {
      const errBox = element('div', { className: 'problem-box' }, element('p', { role: 'alert', textContent: run.errorMessage }));
      const latest = current.runs.findLast((r) => !isSide(r) && !r.replacedAt);
      if (latest?.id === run.id && run.kind === 'chat' && !ctx.getReadOnly()) {
        const retryBtn = element('button', { type: 'button', textContent: 'Try again' });
        retryBtn.addEventListener('click', guard(async () => {
          retryBtn.disabled = true;
          await api('POST', `runs/${run.id}/retry`, { agent: run.agent, model: run.model, effort: run.effort });
          await reload();
        }));
        const actions = [retryBtn];
        if (run.status === 'quota_exhausted') {
          const others = ctx.getAgents().filter((item) => item.available && item.name !== run.agent);
          for (const alt of others) {
            const altBtn = element('button', { type: 'button', className: 'quiet', textContent: `Switch to ${names[alt.name]}` });
            altBtn.addEventListener('click', guard(async () => {
              altBtn.disabled = true;
              await api('POST', `runs/${run.id}/retry`, { agent: alt.name });
              await reload();
            }));
            actions.push(altBtn);
          }
          const resumeBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Resume once when reset' });
          resumeBtn.addEventListener('click', guard(async () => {
            resumeBtn.disabled = true;
            const res = await api('POST', `runs/${run.id}/resume-on-reset`);
            const whenText = res.scheduledAt ? new Date(res.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
            resumeBtn.textContent = whenText ? `Scheduled for ${whenText}` : 'Scheduled to resume';
          }));
          actions.push(resumeBtn);
          const keepBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Keep stopped (Manual)' });
          keepBtn.addEventListener('click', () => {
            keepBtn.disabled = true;
            resumeBtn.disabled = true;
          });
          actions.push(keepBtn);
        }
        errBox.append(element('div', { className: 'retry' }, ...actions));
      }
      nodes.push(errBox);
    }
    nodes.push(...fileNodes(run, events));
    const proposals = (current.proposals ?? []).filter((p) => p.runId === run.id && p.status !== 'dismissed');
    if (proposals.length) nodes.push(element('div', { className: 'proposals' }, ...proposals.map(proposalCard)));
    const memProposals = (current.memoryProposals ?? []).filter((p) => p.runId === run.id && p.status !== 'dismissed');
    if (memProposals.length) nodes.push(element('div', { className: 'proposals' }, ...memProposals.map(memoryCard)));
    const runRequests = (current.requests ?? []).filter((r) => r.runId === run.id);
    if (runRequests.length) nodes.push(permissionCard(run, runRequests));
    const answer = messages.findLast((m) => m.author !== 'user');
    const latest = current.runs.findLast((r) => !isSide(r) && !r.replacedAt)?.id === run.id;
    if (answer && !activeRun(run)) {
      if (isSide(run)) nodes.push(element('p', { className: 'notice', textContent: 'The main task has not seen this. Files may have been changing while it was read.' }));
      const foot = element('footer', {}, copyButton(() => answer.text, 'Copy answer'));
      if (latest && run.kind === 'chat') foot.append(reviewButton(run));
      if (!run.replacedAt && !isSide(run)) foot.append(branchButton(run));
      const used = current.used.get(run.id);
      if (used) foot.append(element('small', { textContent: tokensText(used), title: tokensText(used, wholeFmt) }));
      nodes.push(foot);
      if (latest && run.kind === 'chat' && run.status === 'succeeded' && !current.runs.some(activeRun)) {
        const suggestion = events.findLast((event) => event.type === 'suggestion')?.payload?.text;
        if (typeof suggestion === 'string' && suggestion.trim()) nodes.push(suggestionButton(suggestion.trim()));
      }
      if (latest && run.kind === 'chat' && run.status === 'succeeded' && !current.runs.some(activeRun) && !dismissedQuestions.has(run.id)) {
        const parsed = parseQuestionCard(answer.text);
        if (parsed) nodes.push(questionCard(run.id, parsed));
      }
    }
    return nodes;
  }

  const dismissedQuestions = new Set();

  function questionCard(runId, { question, options }) {
    const card = element('section', { className: 'question-card', ariaLabel: 'Question choices' });
    card.append(element('p', { className: 'question-text', textContent: question }));
    const sendAnswer = async (value) => {
      const text = value.trim();
      if (!text) return;
      dismissedQuestions.add(runId);
      const choice = { agent, ...chosen[agent] };
      await api('POST', `chats/${current.chat.id}/messages`, { ...choice, text, queue: true });
      await reload();
    };
    const choices = element('div', { className: 'question-options' },
      ...options.map((option, idx) => {
        const btn = element('button', { type: 'button', className: 'question-option', textContent: `${String.fromCharCode(65 + idx)}. ${option}`, disabled: ctx.getReadOnly() });
        btn.addEventListener('click', guard(() => sendAnswer(option)));
        return btn;
      }));
    const other = element('input', { type: 'text', placeholder: 'Or type your own answer...', ariaLabel: 'Custom answer', disabled: ctx.getReadOnly() });
    const sendBtn = element('button', { type: 'button', className: 'primary', textContent: 'Send', disabled: ctx.getReadOnly() });
    sendBtn.addEventListener('click', guard(() => sendAnswer(other.value)));
    other.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) guard(() => sendAnswer(other.value))(); });
    const skip = element('button', { type: 'button', className: 'quiet', textContent: 'Skip' });
    skip.addEventListener('click', () => { dismissedQuestions.add(runId); card.remove(); });
    const reply = element('button', { type: 'button', className: 'quiet', textContent: 'Reply in chat' });
    reply.addEventListener('click', () => { dismissedQuestions.add(runId); card.remove(); q('text').focus(); });
    const actions = element('div', { className: 'question-actions' }, other, sendBtn, skip, reply);
    card.append(choices, actions);
    return card;
  }

  function suggestionButton(text) {
    const btn = element('button', { type: 'button', className: 'suggestion', textContent: text });
    btn.addEventListener('click', () => {
      const input = q('text');
      input.value = input.value.trim() ? `${input.value}\n${text}` : text;
      input.focus();
      fit();
      drawComposer();
    });
    return btn;
  }

  function speaker(run, label) {
    const figs = ctx.getFigures();
    const fig = figs && figs(ctx.getFigureOf(run.agent), activeRun(run));
    if (fig) {
      fig.className = 'figure';
      fig.title = label;
      return element('h2', {}, fig, element('span', { className: 'unseen', textContent: label }));
    }
    return element('h2', { className: run.agent, textContent: label });
  }

  function rememberButton(text) {
    const btn = element('button', { type: 'button', className: 'quiet', textContent: 'Remember' });
    btn.addEventListener('click', guard(() => ctx.openMemory(text)));
    return btn;
  }

  function editorNode(run, text) {
    const state = editors.get(run.id);
    const area = state.area;
    const cancelBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
    const saveBtn = element('button', { type: 'button', textContent: 'Send edited message', disabled: ctx.getReadOnly() });
    cancelBtn.addEventListener('click', () => {
      editors.delete(run.id);
      draw();
      q('log').querySelector(`[data-run="${run.id}"] .edit`)?.focus();
    });
    saveBtn.addEventListener('click', guard(async () => {
      const next = area.value;
      if (!next.trim()) return;
      saveBtn.disabled = true;
      await api('POST', `chats/${current.chat.id}/messages`, {
        agent: run.agent, model: run.model, effort: run.effort, text: next, attachmentIds: [], replaces: run.id,
      });
      editors.delete(run.id);
      await reload();
    }));
    return element('div', { className: 'editor' }, area, element('div', { className: 'actions' }, cancelBtn, saveBtn));
  }

  function editButton(run, text) {
    const btn = element('button', { type: 'button', className: 'quiet edit', textContent: 'Edit', disabled: ctx.getReadOnly() || Boolean(mainWork()) });
    btn.addEventListener('click', () => {
      const area = element('textarea', { rows: 2, value: text, maxlength: 200000 });
      editors.set(run.id, { area });
      draw();
      fit(area);
      area.focus();
    });
    return btn;
  }

  function fileBadge(file) {
    if (file.files != null) return { label: 'DIR', kind: 'folder' };
    const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? '';
    if (ext === 'pdf') return { label: 'PDF', kind: 'pdf' };
    if (['doc', 'docx'].includes(ext)) return { label: 'DOC', kind: 'doc' };
    if (['xls', 'xlsx', 'csv'].includes(ext)) return { label: 'XLS', kind: 'sheet' };
    if (['ppt', 'pptx'].includes(ext)) return { label: 'PPT', kind: 'slide' };
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return { label: 'IMG', kind: 'img' };
    if (['js', 'ts', 'py', 'swift', 'json', 'md', 'txt', 'html', 'css'].includes(ext)) return { label: ext.toUpperCase().slice(0, 4), kind: 'code' };
    return { label: 'FILE', kind: 'other' };
  }

  function sentFileChip(file) {
    const badge = fileBadge(file);
    const name = file.files != null ? `${file.name} (${file.files} ${file.files === 1 ? 'file' : 'files'})` : file.name;
    return element('li', { className: 'file-chip', title: name },
      element('span', { className: `file-badge kind-${badge.kind}`, textContent: badge.label }),
      element('span', { className: 'file-chip-name', textContent: name }));
  }

  function runNode(run) {
    const messages = current.messages.filter((m) => m.runId === run.id);
    const events = current.events.filter((e) => e.runId === run.id);
    const userMsg = messages.find((m) => m.author === 'user');
    const attached = current.attachments.filter((a) => a.runId === run.id);
    const label = `${names[run.agent] ?? run.agent}${run.model ? ` · ${modelName(run.model)}` : ''}${run.kind === 'review' ? ' · Review' : isSide(run) ? ' · Aside' : ''}`;
    const parts = [];
    if (userMsg) {
      const isReport = userMsg.text.startsWith('[Sub-task report]');
      if (isReport && !editors.has(run.id)) {
        const title = /Task "([^"]+)"/.exec(userMsg.text)?.[1] ?? 'Sub-task';
        const status = /finished with status:\s*([a-z_]+)/i.exec(userMsg.text)?.[1] ?? 'done';
        parts.push(element('details', { className: 'subtask-report' },
          element('summary', { textContent: `Sub-task finished: ${title} · ${status}` }),
          element('pre', { className: 'subtask-report-body', textContent: userMsg.text })));
      } else {
        const head = element('div', { className: 'time' }, element('span', { textContent: when(run.createdAt) }),
          ...(!run.replacedAt && run.kind === 'chat' ? [editButton(run, userMsg.text), rememberButton(userMsg.text)] : []));
        parts.push(head);
        if (editors.has(run.id)) parts.push(editorNode(run, userMsg.text));
        else parts.push(element('div', { className: 'user', textContent: userMsg.text }));
        if (attached.length) {
          parts.push(element('ul', { className: 'sent-files', ariaLabel: 'Sent attachments' }, ...attached.map(sentFileChip)));
        }
      }
    }
    const article = element('article', { className: isSide(run) ? 'side' : '' }, speaker(run, label), ...answerNodes(run, events, messages));
    article.dataset.run = run.id;
    parts.push(article);
    return element('section', { className: 'turn' }, ...parts);
  }

  function runNodes(runs, inside = null) {
    const out = [];
    let replaced = [];
    const flushReplaced = () => {
      if (!replaced.length) return;
      out.push(element('details', { className: 'replaced' },
        element('summary', { textContent: `${replaced.length} earlier ${replaced.length === 1 ? 'version' : 'versions'}` }),
        ...replaced.map(runNode)));
      replaced = [];
    };
    for (const run of runs) {
      if (run.replacedAt && !inside) replaced.push(run);
      else { flushReplaced(); out.push(runNode(run)); }
    }
    flushReplaced();
    return out;
  }

  function drawUsage() {
    const { runs, used } = current;
    const { agents: users, total, missing } = sumUsage(runs, used);
    const line = (name, one) => element('p', { title: one ? tokensText(one, wholeFmt, one.cachedInputTokens) : '' }, element('b', { textContent: name }),
      element('span', { textContent: one ? tokensText(one, shortFmt, one.cachedInputTokens) : 'not reported' }));
    q('usage').hidden = !users.length;
    q('usage-list').replaceChildren(...users.map((user) => line(names[user.agent] ?? user.agent, user.used)),
      ...(users.filter((user) => user.used).length > 1 ? [line('Total', total)] : []),
      ...(missing ? [element('p', { className: 'notice', textContent: `${missing} ${missing === 1 ? 'task' : 'tasks'} did not report usage` })] : []));
  }

  function drawRail() {
    const rail = q('rail');
    const turns = [...q('log').querySelectorAll('.turn .user')];
    rail.hidden = !current || turns.length < 2;
    if (rail.hidden) return;
    rail.replaceChildren(...turns.map((node, index) => {
      const btn = element('button', { type: 'button', ariaLabel: `Question ${index + 1}` }, element('span', { textContent: node.textContent.slice(0, 80) }));
      btn.addEventListener('click', () => node.scrollIntoView({ behavior: 'smooth', block: 'start' }));
      return btn;
    }));
    markRail();
  }

  function markRail() {
    const rail = q('rail');
    if (rail.hidden) return;
    const log = q('log');
    const turns = [...log.querySelectorAll('.turn .user')];
    const top = log.getBoundingClientRect().top + 80;
    let activeIdx = 0;
    turns.forEach((node, i) => { if (node.getBoundingClientRect().top <= top) activeIdx = i; });
    [...rail.children].forEach((btn, i) => {
      if (i === activeIdx) btn.setAttribute('aria-current', 'true');
      else btn.removeAttribute('aria-current');
    });
  }

  const queueEditors = new Map();
  function drawQueue() {
    const box = q('queue');
    const items = current?.queued ?? [];
    box.hidden = !items.length;
    if (!items.length) {
      queueEditors.clear();
      box.replaceChildren();
      return;
    }
    const ro = ctx.getReadOnly();
    const paused = !mainWork() && items.some((item) => item.paused);
    const head = element('div', { className: 'queue-head' },
      element('span', { textContent: paused ? `Paused (${items.length})` : `Queued (${items.length})` }));
    if (paused) {
      const resume = element('button', { type: 'button', className: 'quiet', textContent: 'Send next', disabled: ro });
      resume.addEventListener('click', guard(async () => {
        const { id } = current.chat;
        resume.disabled = true;
        await api('POST', `chats/${id}/continue`);
        if (current?.chat.id === id) await reload();
      }));
      head.append(resume);
    }
    const list = element('ul', { className: 'queue-list' }, ...items.map((item) => {
      const files = (current.attachments ?? []).filter((f) => f.queuedId === item.id);
      const editingText = queueEditors.get(item.id);
      const row = element('li', {});
      row.append(element('span', { className: 'queue-agent', textContent: names[item.agent] ?? item.agent }));
      if (editingText !== undefined) {
        const area = element('textarea', { rows: 2, value: editingText, ariaLabel: 'Edit queued message' });
        area.dataset.queued = item.id;
        area.addEventListener('input', () => queueEditors.set(item.id, area.value));
        const save = element('button', { type: 'button', className: 'quiet', textContent: 'Save', disabled: ro });
        save.addEventListener('click', guard(async () => {
          const text = area.value.trim();
          if (!text) return;
          const { id } = current.chat;
          await api('PATCH', `queued/${item.id}`, { text });
          queueEditors.delete(item.id);
          if (current?.chat.id === id) await reload();
        }));
        const cancel = element('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
        cancel.addEventListener('click', () => { queueEditors.delete(item.id); drawQueue(); });
        row.append(area, save, cancel);
      } else {
        const label = files.length ? `${item.text} (${files.map((f) => f.name).join(', ')})` : item.text;
        row.append(element('span', { className: 'queue-text', textContent: label, title: label }));
        const edit = element('button', { type: 'button', className: 'quiet', textContent: 'Edit', disabled: ro });
        edit.addEventListener('click', () => { queueEditors.set(item.id, item.text); drawQueue(); });
        const remove = element('button', { type: 'button', className: 'quiet', textContent: 'Remove', disabled: ro });
        remove.addEventListener('click', guard(async () => {
          const { id } = current.chat;
          await api('DELETE', `queued/${item.id}`);
          queueEditors.delete(item.id);
          if (current?.chat.id === id) await reload();
        }));
        row.append(edit, remove);
      }
      if (item.problem) row.append(element('p', { className: 'queue-problem', textContent: item.problem }));
      return row;
    }));
    const writing = box.contains(document.activeElement) && document.activeElement.dataset.queued;
    const caretPos = writing && document.activeElement.selectionStart;
    box.replaceChildren(head, list);
    const area = writing && [...list.querySelectorAll('textarea')].find((node) => node.dataset.queued === writing);
    if (area) { area.focus({ preventScroll: true }); area.setSelectionRange(caretPos, caretPos); }
  }

  function drawPicked() {
    const box = q('picked');
    box.hidden = !picked;
    if (!picked) {
      box.replaceChildren();
      return;
    }
    const head = element('div', { className: 'picked-head' },
      element('span', { textContent: pickedChipLabel(picked.file, picked.data) }));
    const remove = element('button', { type: 'button', className: 'quiet', textContent: '×', ariaLabel: 'Remove picked element' });
    remove.addEventListener('click', () => { picked = null; drawPicked(); });
    head.append(remove);
    const detail = element('details', {},
      element('summary', { textContent: 'Show details' }),
      element('pre', { textContent: JSON.stringify(picked.data, null, 2) }));
    box.replaceChildren(head, detail);
  }

  function drawComposer() {
    drawQueue();
    drawPicked();
    const ro = ctx.getReadOnly();
    const files = current ? current.attachments.filter((f) => !f.runId && !f.queuedId) : draft.files;
    q('attached').replaceChildren(...files.map((file) => {
      const rm = element('button', { type: 'button', textContent: '×', ariaLabel: `Remove ${file.name}`, disabled: ro });
      rm.addEventListener('click', guard(async () => {
        if (current) {
          await api('DELETE', `attachments/${file.id}`);
          current.attachments = current.attachments.filter(({ id }) => id !== file.id);
        } else {
          draft.files = draft.files.filter((other) => other !== file);
        }
        draw();
      }));
      const badge = fileBadge(file);
      const label = file.files != null ? `${file.name} (${file.files} ${file.files === 1 ? 'file' : 'files'})` : file.name;
      return element('li', { title: label },
        element('span', { className: `file-badge kind-${badge.kind}`, textContent: badge.label }),
        element('span', { className: 'file-chip-name', textContent: label }),
        rm);
    }));
    q('pdf-hint').hidden = true;
    if (!files.length) q('left-out').textContent = '';
    const folder = current ? current.chat.workspace : draft.folder;
    q('folder').hidden = Boolean(current ? current.chat.projectId : draft.project);
    q('folder-name').textContent = folderLabel();
    q('folder').title = folder || 'Protheon will make a new folder in ~/Samut. Click to choose one of yours.';
    q('network').checked = current ? current.chat.network : draft.network;
    for (const role of ['network', 'attach', 'attach-folder', 'folder']) q(role).disabled = ro;
    const working = Boolean(mainWork());
    q('stop').hidden = !working;
    q('stop').disabled = false;
    const typed = Boolean(q('text').value.trim());
    q('aside').hidden = !working || !typed;
    q('aside').disabled = sending || ro || Boolean(sideWork()) || !typed;
    q('send').hidden = working && !typed;
    if (working && typed) q('folder').hidden = true;
    q('send').title = working ? 'Queue' : 'Send';
    q('send').setAttribute('aria-label', working ? 'Queue' : 'Send');
    q('send').disabled = sending || ro || Boolean(current?.chat.workspaceMissing) || !typed;
    drawLimit();
  }

  function drawLimit() {
    const warning = quotaWarning({ quotas: ctx.getQuotas(), agents: ctx.getAgents(), agent, closed: closedLimits[agent], now: Date.now() });
    const key = JSON.stringify([agent, warning]);
    if (key === shownLimit) return;
    shownLimit = key;
    const { full, window: win, instead } = warning ?? {};
    const limit = win ? `${span(win.minutes)} limit` : 'limit';
    q('limit-text').textContent = !warning ? '' : [
      full ? `${names[agent]} has reached its ${limit}.` : `${names[agent]} has used ${Math.round(win.usedPercent)}% of its ${limit}.`,
      win?.resetsAt && `It resets on ${when(win.resetsAt)}.`,
    ].filter(Boolean).join(' ');
    q('limit-close').hidden = !warning;
    q('limit-switch').hidden = !instead;
    q('limit-switch').textContent = instead ? `Use ${names[instead.name]} instead${instead.known ? '' : ' (usage unknown)'}` : '';
    q('limit-switch').onclick = () => { agent = instead.name; drawPickers(); q('text').focus(); };
    q('limit-close').onclick = () => { closedLimits[agent] = { until: win?.resetsAt, full }; drawLimit(); q('text').focus(); };
  }

  function drawTuner() {
    const mine = chosen[agent];
    const offered = ctx.getModels()[agent] ?? [];
    if (offered.some((model) => model.locked && model.id === mine.model)) mine.model = '';
    const { model: fallbackModel, id: fallbackId } = effectiveDefaultModel(agent);
    const other = mine.model && !offered.some((model) => model.id === mine.model);
    const using = offered.find((model) => model.id === mine.model) ?? (mine.model ? null : fallbackModel);
    const levels = Object.keys(efforts).filter((level) => !using || using.efforts.includes(level));
    if (!levels.includes(mine.effort)) mine.effort = '';

    const tuner = q('tuner');
    const focused = tuner.contains(document.activeElement) && document.activeElement.id;
    const option = (kind, value, label, disabled = false) => {
      const input = element('input', {
        type: 'radio',
        name: `next-${kind}-${suffix}`,
        id: `${kind}-${value || 'standard'}-${suffix}`,
        value,
        className: 'unseen',
        checked: value === mine[kind],
        disabled,
      });
      input.addEventListener('change', () => { mine[kind] = value; drawTuner(); });
      return element('label', {}, input, label);
    };
    const row = (name, about, ...options) => element('div', { className: 'family' }, element('p', {}, element('b', { textContent: name }), element('small', { textContent: about })), element('div', {}, ...options));
    const custom = element('input', {
      id: `model-name-${suffix}`,
      className: 'pane-model-name',
      ariaLabel: 'Name of another model',
      maxLength: 64,
      placeholder: 'Another model by its full name',
      autocomplete: 'off',
      spellcheck: false,
      value: other ? mine.model : '',
    });
    custom.addEventListener('change', () => { mine.model = custom.value.trim(); drawTuner(); });
    const defaultAbout = fallbackModel ? `Now ${nameOf(fallbackModel)}` : fallbackId ? `Now ${fallbackId}` : `Chosen by ${names[agent]}`;
    q('models').replaceChildren(q('models').querySelector('legend'),
      row('Default', defaultAbout, option('model', '', 'Default')),
      ...[...new Set(offered.map((model) => model.family))].map((family) => {
        const versions = offered.filter((model) => model.family === family);
        return row(family, versions[0].about, ...versions.map(({ id, version, locked }) => option('model', id, version || 'Latest', locked)));
      }), custom);
    q('efforts').hidden = !levels.length;
    q('efforts').replaceChildren(q('efforts').querySelector('legend'), ...['', ...levels].map((level) => option('effort', level, efforts[level] ?? 'Auto')));
    if (focused) root.querySelector(`#${CSS.escape(focused)}`)?.focus();
    const shown = (mine.model ? modelName(mine.model) : fallbackModel ? nameOf(fallbackModel) : fallbackId ?? 'Model').replace(`${names[agent]} `, '');
    q('tuned').textContent = [shown, efforts[mine.effort]].filter(Boolean).join(' · ');
  }

  function placeTuner() {
    const [button, bar] = [q('tune').getBoundingClientRect(), root.getBoundingClientRect()];
    const width = Math.min(400, bar.width - 24);
    Object.assign(q('tuner').style, {
      width: `${width}px`,
      bottom: `${innerHeight - button.top + 10}px`,
      maxHeight: `${button.top - 48}px`,
      left: `${Math.max(bar.left + 12, Math.min(button.right - width, bar.right - 12 - width))}px`,
    });
  }

  function drawPickers() {
    const list = ctx.getAgents();
    if (!list.some((item) => item.name === agent && (item.available || item.checking))) {
      agent = list.find((item) => item.available || item.checking)?.name ?? agent;
    }
    q('agents').replaceChildren(q('agents').querySelector('legend'), ...list.map(({ name, available, checking, problem }) => {
      const input = element('input', { type: 'radio', name: `agent-${suffix}`, value: name, className: 'unseen', checked: name === agent, disabled: !available && !checking });
      input.addEventListener('change', () => { agent = name; drawPickers(); });
      return element('label', { className: name, title: checking ? 'Checking…' : problem?.message ?? '' }, input, names[name]);
    }));
    drawTuner();
    drawLimit();
  }

  async function loadCopyInfo(chatId) {
    try {
      const info = await api('GET', `chats/${chatId}/copy`);
      if (current?.chat.id !== chatId) return;
      copyInfo = info;
      copyInfoChatId = chatId;
      drawCopyReview();
    } catch (error) {
      if (current?.chat.id !== chatId) return;
      copyInfo = { error: error.message };
      copyInfoChatId = chatId;
      drawCopyReview();
    }
  }

  function drawCopyReview() {
    const box = q('copy-review');
    if (!current || current.chat.role !== 'task') { box.hidden = true; return; }
    const { chat, runs } = current;
    const busy = runs.some(activeRun);
    const show = Boolean(chat.copyStatus || chat.undoAvailable);
    box.hidden = !show;
    if (!show) return;
    if (chat.copyStatus === 'open' && !busy && copyInfoChatId !== chat.id) void loadCopyInfo(chat.id);
    const ro = ctx.getReadOnly();
    const nodes = [];
    if (chat.copyStatus === 'copying') nodes.push(element('p', { className: 'notice', textContent: 'Copying the project folder for this task…' }));
    else if (chat.copyStatus === 'fallback') nodes.push(element('p', { className: 'notice', textContent: chat.copyReason || 'Running in the real project folder.' }));
    else if (chat.copyStatus === 'missing') {
      nodes.push(element('p', { className: 'notice', textContent: chat.copyReason || 'This task ran in a copy on another computer.' }));
      const clear = element('button', { type: 'button', className: 'quiet', textContent: 'Dismiss', disabled: ro || busy });
      clear.addEventListener('click', guard(async () => {
        await api('POST', `chats/${chat.id}/discard`, {});
        copyInfo = null; copyInfoChatId = null;
        await reload();
      }));
      nodes.push(element('div', { className: 'copy-actions' }, clear));
    } else if (chat.copyStatus === 'open' || chat.copyStatus === 'accepting') {
      nodes.push(element('h3', { textContent: 'Changes in this task copy' }));
      if (chat.copyReason) nodes.push(element('p', { className: 'notice', textContent: chat.copyReason }));
      if (busy) nodes.push(element('p', { className: 'notice', textContent: 'Wait for this task to finish before accepting or discarding.' }));
      else if (copyInfo?.error) nodes.push(element('p', { className: 'notice', textContent: copyInfo.error }));
      else if (copyInfo && copyInfoChatId === chat.id) {
        const groups = [['Added', copyInfo.added ?? []], ['Changed', copyInfo.changed ?? []], ['Deleted', copyInfo.deleted ?? []]];
        const total = groups.reduce((n, [, list]) => n + list.length, 0);
        if (total === 0) nodes.push(element('p', { className: 'notice', textContent: 'No file changes in this copy.' }));
        else {
          const list = element('ul', { className: 'copy-files' });
          for (const [label, items] of groups) {
            for (const path of items) {
              const btn = element('button', { type: 'button', className: 'copy-file-btn' },
                element('span', { className: `copy-tag ${label.toLowerCase()}`, textContent: label }),
                element('span', { textContent: path }));
              btn.addEventListener('click', guard(() => ctx.onOpenCopyDiff(pane, chat.id, path)));
              list.append(element('li', {}, btn));
            }
          }
          nodes.push(list);
        }
        if (copyInfo.skippedLarge?.length) nodes.push(element('p', { className: 'notice', textContent: `Files over 50 MB can't be accepted: ${copyInfo.skippedLarge.join(', ')}` }));
        if (copyInfo.packageNotice) nodes.push(element('p', { className: 'notice', textContent: 'Package files changed. Install packages again in the project folder.' }));
        const conflicts = copyInfo.conflicts ?? [];
        const acceptBtn = element('button', { type: 'button', textContent: 'Accept' });
        const refreshAccept = () => { acceptBtn.disabled = ro || busy || conflicts.some((c) => !copyChoices[c.path]); };
        if (conflicts.length) {
          nodes.push(element('p', { className: 'notice copy-warn', textContent: 'Some files changed in both the copy and the project folder. Choose a version for each file, or redo from the latest files.' }));
          const clist = element('ul', { className: 'copy-conflicts' });
          for (const c of conflicts) {
            const name = `conflict-${c.path}-${suffix}`;
            const keepCopy = element('input', { type: 'radio', name, value: 'copy', checked: copyChoices[c.path] === 'copy' });
            const keepReal = element('input', { type: 'radio', name, value: 'real', checked: copyChoices[c.path] === 'real' });
            keepCopy.addEventListener('change', () => { copyChoices[c.path] = 'copy'; refreshAccept(); });
            keepReal.addEventListener('change', () => { copyChoices[c.path] = 'real'; refreshAccept(); });
            clist.append(element('li', {},
              element('span', { className: 'conflict-path', textContent: `${c.path} (copy: ${c.copyChange}, project: ${c.realChange})` }),
              element('label', {}, keepCopy, ' Keep copy'),
              element('label', {}, keepReal, ' Keep project')));
          }
          nodes.push(clist);
        }
        refreshAccept();
        acceptBtn.addEventListener('click', guard(async () => {
          try {
            await api('POST', `chats/${chat.id}/accept`, { choices: copyChoices });
            copyInfo = null; copyInfoChatId = null; copyChoices = {};
            await reload();
          } catch (error) {
            if (error.code === 'merge_conflict') { await loadCopyInfo(chat.id); return; }
            throw error;
          }
        }));
        const discardBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Discard copy', disabled: ro || busy });
        discardBtn.addEventListener('click', guard(async () => {
          if (!confirm('Discard unaccepted changes in this copy? The project folder will not be changed.')) return;
          await api('POST', `chats/${chat.id}/discard`, {});
          copyInfo = null; copyInfoChatId = null; copyChoices = {};
          await reload();
        }));
        const actions = [acceptBtn, discardBtn];
        if (conflicts.length) {
          const redoBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Redo from latest files', disabled: ro || busy });
          redoBtn.addEventListener('click', guard(async () => {
            if (!confirm('Discard this copy and redo the task from the latest project files?')) return;
            await api('POST', `chats/${chat.id}/redo`, {});
            copyInfo = null; copyInfoChatId = null; copyChoices = {};
            await reload();
          }));
          actions.push(redoBtn);
        }
        nodes.push(element('div', { className: 'copy-actions' }, ...actions));
      } else {
        nodes.push(element('p', { className: 'notice', textContent: 'Loading copy changes…' }));
      }
    } else if (chat.copyStatus === 'accepted') nodes.push(element('p', { className: 'notice', textContent: 'Changes accepted into the project folder.' }));
    else if (chat.copyStatus === 'discarded') nodes.push(element('p', { className: 'notice', textContent: chat.copyReason || 'Copy discarded.' }));
    if (chat.undoAvailable) {
      const undoBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Undo accept', disabled: ro || busy });
      undoBtn.addEventListener('click', guard(async () => {
        if (!confirm('Take these changes out of the project folder again? Files that have changed since then stop the undo.')) return;
        await api('POST', `chats/${chat.id}/undo-accept`, {});
        copyInfo = null; copyInfoChatId = null;
        await reload();
      }));
      nodes.push(element('div', { className: 'copy-actions' }, undoBtn));
    }
    box.replaceChildren(...nodes);
  }

  function draw() {
    drawComposer();
    if (!current) {
      q('heading').hidden = true;
      q('chat-actions').hidden = true;
      q('log').hidden = true;
      q('rail').hidden = true;
      q('copy-review').hidden = true;
      q('missing').hidden = true;
      root.removeAttribute('aria-label');
      return;
    }
    const { chat, runs } = current;
    root.setAttribute('aria-label', chat.title);
    q('heading').hidden = false;
    q('chat-actions').hidden = false;
    q('log').hidden = false;
    q('title').textContent = chat.title;
    const project = ctx.getProjects().find(({ id }) => id === chat.projectId);
    q('workspace').textContent = (project ? `${project.name} · ` : '') + (ownFolder(chat.workspace) ? `${chat.workspace === project?.workspace ? 'The project folder' : 'Its own folder'} in ~/Samut` : chat.workspace);
    q('workspace').title = chat.workspace;
    q('star').setAttribute('aria-pressed', String(chat.starred));
    q('star').disabled = ctx.getReadOnly();
    const isCoord = chat.role === 'coordinator';
    q('toggle-tasks').hidden = !isCoord;
    q('stop-project').hidden = !isCoord || !chat.projectId;
    if (isCoord) {
      const waitingCount = (current.tasks ?? []).filter((t) => t.group === 'waiting').length;
      q('toggle-tasks').textContent = waitingCount ? `Tasks (${waitingCount})` : 'Tasks';
      const busyCount = (current.tasks ?? []).filter((t) => t.group === 'working' || t.group === 'queued').length;
      q('stop-project').disabled = ctx.getReadOnly() || (!busyCount && !runs.some(activeRun));
    }
    q('reveal').hidden = !native || chat.workspaceMissing;
    q('missing').hidden = !chat.workspaceMissing;
    q('rename').disabled = ctx.getReadOnly();
    q('star').disabled = ctx.getReadOnly();
    q('move').disabled = ctx.getReadOnly();
    q('move').hidden = chat.role !== 'chat';
    q('choose-folder').disabled = ctx.getReadOnly();
    q('branch').disabled = ctx.getReadOnly() || runs.every(activeRun);
    q('delete').disabled = ctx.getReadOnly() || runs.some(activeRun);

    current.used = usageOfRuns(runs, current.events);
    // Preserve open <details> folds across redraws.
    const openFolds = new Set();
    q('log').querySelectorAll('details[open]').forEach((d, idx) => {
      const runId = d.closest('[data-run]')?.dataset.run ?? '';
      openFolds.add(`${runId}:${d.className}:${idx}`);
    });
    const log = q('log');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const writing = root.contains(document.activeElement) && document.activeElement?.closest('.editor, .proposal-card') && document.activeElement;
    log.replaceChildren(...runNodes(runs));
    q('log').querySelectorAll('details').forEach((d, idx) => {
      const runId = d.closest('[data-run]')?.dataset.run ?? '';
      if (openFolds.has(`${runId}:${d.className}:${idx}`)) d.open = true;
    });
    if (writing?.isConnected) writing.focus({ preventScroll: true });
    if (atBottom && !found.length) log.scrollTop = log.scrollHeight;
    if (ctx.getReadOnly()) log.querySelectorAll('.retry button, .files > button').forEach((button) => { button.disabled = true; });

    drawUsage();
    drawRail();
    drawCopyReview();
    if (!q('find').hidden) findAgain();
  }

  function drawLive() {
    if (livePaint) return;
    livePaint = requestAnimationFrame(() => {
      livePaint = 0;
      const run = mainWork();
      if (!run || !current) return;
      const box = q('log').querySelector(`[data-run="${run.id}"] .live`);
      if (!box) return;
      const log = q('log');
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      box.replaceChildren(...textNodes(current.live));
      if (atBottom) log.scrollTop = log.scrollHeight;
    });
  }

  /* In-chat Find */
  function textBlocks() {
    const out = [];
    let last;
    const walker = document.createTreeWalker(q('log'), NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const { parentElement: parent } = walker.currentNode;
      if (parent.closest('button, header, footer, .time, article > h2, .working, .files, .editor, .replaced > summary, [hidden], summary span')) continue;
      const block = parent.closest('p, h3, h4, h5, h6, li, th, td, pre, summary');
      if (block !== last) out.push([]);
      last = block;
      out.at(-1).push(walker.currentNode);
    }
    return out;
  }
  function readFound() {
    const query = q('find-text').value;
    found = textBlocks().flatMap((nodes) => findText(nodes.map((node) => node.data), query).map(([start, end]) => {
      const range = new Range();
      range.setStart(nodes[start[0]], start[1]);
      range.setEnd(nodes[end[0]], end[1]);
      return range;
    }));
  }
  function firstOnScreen() {
    const { top } = q('log').getBoundingClientRect();
    const first = found.findIndex((range) => (range.startContainer.parentElement.closest('details:not([open])') ?? range).getBoundingClientRect().bottom > top);
    return found.length ? Math.max(0, first) : -1;
  }
  function markFound() {
    const count = found.length ? `${foundAt + 1} of ${found.length}` : q('find-text').value.trim() ? 'No matches' : '';
    if (q('find-count').textContent !== count) q('find-count').textContent = count;
    q('find-back').disabled = !found.length;
    q('find-next').disabled = !found.length;
    ctx.updateHighlights?.(suffix, found.filter((_, i) => i !== foundAt), foundAt >= 0 && found[foundAt] ? [found[foundAt]] : []);
  }
  function showFound() {
    const range = found[foundAt];
    if (!range) return;
    for (let fold = range.startContainer.parentElement.closest('details'); fold; fold = fold.parentElement.closest('details')) fold.open = true;
    const bar = q('find').getBoundingClientRect();
    const log = q('log');
    for (let box = range.startContainer.parentElement; ; box = box.parentElement) {
      const [at, view] = [range.getBoundingClientRect(), box.getBoundingClientRect()];
      const covered = box === log && at.right > bar.left && at.top < bar.bottom;
      if (covered || at.top < view.top || at.bottom > view.bottom) box.scrollTop += at.top - view.top - box.clientHeight / 2;
      if (at.left < view.left || at.right > view.right) box.scrollLeft += at.left - view.left - box.clientWidth / 2;
      if (box === log) break;
    }
  }
  function find() {
    readFound();
    foundAt = firstOnScreen();
    markFound();
    showFound();
  }
  function findAgain() {
    if (q('find').hidden) return;
    readFound();
    foundAt = foundAt < 0 ? firstOnScreen() : Math.min(foundAt, found.length - 1);
    markFound();
  }
  function stepFind(by) {
    if (!found.length) return;
    foundAt = (foundAt + by + found.length) % found.length;
    markFound();
    showFound();
    if (!window.CSS?.highlights) getSelection().setBaseAndExtent(found[foundAt].startContainer, found[foundAt].startOffset, found[foundAt].endContainer, found[foundAt].endOffset);
  }
  function closeFind() {
    q('find').hidden = true;
    q('find-text').value = '';
    found = [];
    foundAt = -1;
    markFound();
  }
  function openFind() {
    if (!current) return;
    q('find').hidden = false;
    q('find-text').select();
    q('find-text').focus();
    if (!q('find-text').value) markFound();
  }

  /* Skills & @ file picker */
  const listed = () => [...q('skills').querySelectorAll('[role=option]')];
  function closeList() {
    skills = null;
    folders = new Map();
    entered = '';
    caret = -1;
    q('skills').hidden = true;
    q('text').removeAttribute('aria-activedescendant');
  }
  function markOption(option) {
    for (const other of listed()) other.ariaSelected = String(other === option);
    q('text').setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }
  function pickSkill(name) {
    q('text').value = `/${name} `;
    closeList();
    q('text').focus();
    fit();
    drawComposer();
  }
  function fillList(name, options, notice) {
    q('skills').ariaLabel = name;
    q('skills').replaceChildren(...options.map(({ label, about, pick }, index) => {
      const option = element('li', { id: `skill-${index}-${suffix}`, role: 'option' }, element('b', { textContent: label }), ...(about ? [element('small', { textContent: about })] : []));
      option.addEventListener('pointerdown', (event) => event.preventDefault());
      option.addEventListener('pointermove', () => { if (option.ariaSelected !== 'true') markOption(option); });
      option.addEventListener('click', pick);
      return option;
    }));
    if (notice) q('skills').append(element('li', { className: 'notice', textContent: notice }));
    q('skills').hidden = !q('skills').children.length;
    if (options.length) markOption(listed()[0]);
    else q('text').removeAttribute('aria-activedescendant');
  }
  async function showSkills() {
    const typed = () => /^\/(\S*)$/.exec(q('text').value)?.[1].toLowerCase();
    if (typed() === undefined) return closeList();
    caret = -1;
    skills ??= api('GET', 'skills');
    const { skills: all } = await skills;
    if (caret >= 0) return;
    const word = typed();
    if (word === undefined || document.activeElement !== q('text')) return closeList();
    fillList('Skills', matching(all, word).map(({ name, description }) => ({ label: `/${name}`, about: description, pick: () => pickSkill(name) })),
      all.length ? '' : 'No skills on this computer yet. Run claude in Terminal once while signed in, and it downloads the ones in your Claude account');
  }
  function pickFile({ start, end }, path, isFolder) {
    const box = q('text');
    if (isFolder) entered = `${path}/`;
    else if (box.value[end] === ' ') end++;
    box.setRangeText(isFolder ? `@${path}/` : `${quoted(path)} `, start, end, 'end');
    if (isFolder) suggest();
    else closeList();
    fit();
    drawComposer();
  }
  async function showFiles() {
    const word = fileWord(q('text').value, q('text').selectionStart, entered);
    if (!word) return closeList();
    const now = caret = q('text').selectionStart;
    const { folder, name } = word;
    if (!current) return fillList('Files', [], 'Files can be chosen after the first message');
    if (!folders.has(folder)) folders.set(folder, api('GET', `chats/${current.chat.id}/files?path=${encode(folder)}`));
    const reading = folders.get(folder);
    const answer = await reading.catch(() => null);
    if (caret !== now || folders.get(folder) !== reading) return;
    if (!answer) return closeList();
    const { entries, more } = answer;
    const hits = matching(entries, name);
    fillList('Files', hits.map((entry) => ({ label: entry.name + (entry.folder ? '/' : ''), pick: () => { if (caret === now) pickFile(word, folder ? `${folder}/${entry.name}` : entry.name, entry.folder); } })),
      [!entries.length ? 'This folder is empty' : !hits.length && 'No file has that name', more && `${more} more in this folder are not listed`].filter(Boolean).join('. '));
  }
  const suggest = () => (/^\/\S*$/.test(q('text').value) ? showSkills() : showFiles()).catch(closeList);

  function fit(area = q('text')) {
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight}px`;
  }

  const upload = (id, file) => (file._folder
    ? api('POST', `chats/${id}/folders`, new Blob([`${JSON.stringify({ name: file.name, files: file._entries.map(({ path, file: f }) => ({ path, size: f.size })) })}\n`, ...file._entries.map(({ file: f }) => f)]))
    : api('POST', `chats/${id}/attachments`, file, { 'X-File-Name': encodeURIComponent(file.name) }));

  function sayLeftOut(count) {
    if (count) q('left-out').textContent = `${count} hidden ${count === 1 ? 'file or folder was' : 'files or folders were'} left out`;
  }

  async function attachFiles(files) {
    if (ctx.getReadOnly() || q('composer').hidden) return;
    if (!current) {
      checkFiles(files, draft.files.length);
      draft.files.push(...files);
      return drawComposer();
    }
    const { id } = current.chat;
    checkFiles(files, current.attachments.filter((f) => !f.runId && !f.queuedId).length);
    q('send').disabled = true;
    try {
      for (const file of files) await upload(id, file);
    } finally {
      if (current?.chat.id === id) await reload();
    }
  }

  async function setFolder(path) {
    if (current) {
      const { id } = current.chat;
      await api('PATCH', `chats/${id}`, { workspace: path });
      await reload();
    } else {
      draft.folder = path;
      draw();
    }
  }

  async function chooseFolder() {
    if (!native) return ctx.ask('Choose a folder', 'workspace', current ? '' : draft.folder, setFolder);
    const path = await native.postMessage({ do: 'pickFolder' });
    if (path) await setFolder(path);
  }

  async function open(id) {
    const request = ++loading;
    const data = await api('GET', `chats/${id}`);
    if (request !== loading) return;
    const changed = current?.chat.id !== id;
    const grown = !changed && data.runs.length > current.runs.length;
    data.used = new Map();
    for (const event of data.events) if (event.type === 'usage') data.used.set(event.runId, event.payload);
    current = data;
    if (changed) {
      copyInfo = null;
      copyInfoChatId = null;
      copyChoices = {};
      picked = null;
      closeFind();
      q('log').replaceChildren();
    } else if (data.chat.copyStatus === 'open' && !data.runs.some(activeRun)) {
      copyInfoChatId = null;
    }
    draw();
    if (changed) drawTuner();
    if (changed || grown) {
      const log = q('log');
      log.scrollTop = log.scrollHeight;
      for (const turn of [...log.children].slice(changed ? -4 : -1)) turn.classList.add('arrive');
    }
    ctx.onOpenChat(pane, data, changed);
    ctx.ensureStream(data.latestEventId);
  }

  async function reload() {
    if (current) await open(current.chat.id);
  }

  function showHome(project = null) {
    if (project) Object.assign(draft, { project: project.id, folder: project.workspace });
    else if (draft.project) Object.assign(draft, { project: null, folder: '' });
    if (project?.agent) {
      agent = project.agent;
      drawPickers();
    }
    loading++;
    current = null;
    picked = null;
    closeFind();
    draw();
    drawTuner();
  }

  async function receive(event) {
    if (!current) return false;
    if (event.chatId !== current.chat.id) {
      if (event.type === 'status' && current.chat.role === 'coordinator') await reload();
      return false;
    }
    if (event.type === 'delta') {
      const { at, text } = event.payload;
      if (at > current.live.length) return true;
      current.live = current.live.slice(0, at) + text;
      drawLive();
      return true;
    }
    if (event.type === 'status') {
      const { status } = event.payload;
      ctx.announce({ queued: 'Waiting in line', running: 'The agent started' }[status] ?? 'The agent has stopped');
      if (!['queued', 'running'].includes(status)) {
        guard(ctx.showQuota)();
        ctx.onRefreshPanel(pane);
      }
      await reload();
      return true;
    }
    if (current.events.some((known) => known.id === event.id)) return true;
    if (event.type === 'text' && !isSide(current.runs.find(({ id }) => id === event.runId))) current.live = '';
    if (event.type === 'usage') current.used.set(event.runId, event.payload);
    current.events.push(event);
    draw();
    return true;
  }

  /* Quote reply with optional note as composer chips */
  const quotes = [];
  const quoteBtn = element('button', { type: 'button', className: 'quote-reply', textContent: 'Reply', hidden: true });
  const quotePopover = element('div', { className: 'quote-popover', hidden: true });
  const quotePreview = element('p', { className: 'quote-popover-preview' });
  const quoteNoteInput = element('input', { type: 'text', placeholder: 'Add a note (optional)…', ariaLabel: 'Why did you highlight this?' });
  const quoteAddBtn = element('button', { type: 'button', className: 'primary', textContent: 'Add' });
  const quoteCancelBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
  quotePopover.append(quotePreview, quoteNoteInput, element('div', { className: 'quote-popover-actions' }, quoteCancelBtn, quoteAddBtn));
  let quotedSelection = '';
  let pendingQuote = '';

  function drawQuotes() {
    const box = q('quote-chips');
    if (!box) return;
    box.replaceChildren(...quotes.map((item, idx) => {
      const label = item.note ? `${item.note} · “${item.text}”` : `“${item.text}”`;
      const rm = element('button', { type: 'button', textContent: '×', ariaLabel: 'Remove quote', title: 'Remove quote' });
      rm.addEventListener('click', () => {
        quotes.splice(idx, 1);
        drawQuotes();
      });
      return element('span', { className: 'quote-chip', title: item.note ? `${item.note}\n${item.text}` : item.text }, element('span', { textContent: label }), rm);
    }));
  }

  function closeQuotePopover() {
    quotePopover.hidden = true;
    pendingQuote = '';
    quoteNoteInput.value = '';
  }

  function commitQuote() {
    const selected = pendingQuote.trim();
    if (!selected) return closeQuotePopover();
    quotes.push({ text: selected, note: quoteNoteInput.value.trim() });
    drawQuotes();
    closeQuotePopover();
    q('text').focus();
    drawComposer();
  }

  quoteBtn.addEventListener('pointerdown', (event) => event.preventDefault());
  quoteBtn.addEventListener('click', () => {
    const selected = quotedSelection.trim();
    if (!selected) return;
    pendingQuote = selected;
    quotePreview.textContent = selected.length > 220 ? `${selected.slice(0, 217)}…` : selected;
    quoteNoteInput.value = '';
    quotePopover.style.left = quoteBtn.style.left;
    quotePopover.style.top = quoteBtn.style.top;
    quoteBtn.hidden = true;
    quotePopover.hidden = false;
    window.getSelection()?.removeAllRanges();
    quotedSelection = '';
    quoteNoteInput.focus();
  });
  quoteAddBtn.addEventListener('click', commitQuote);
  quoteCancelBtn.addEventListener('click', closeQuotePopover);
  quoteNoteInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); commitQuote(); }
    if (event.key === 'Escape') { event.preventDefault(); closeQuotePopover(); }
  });
  root.append(quoteBtn, quotePopover);

  function updateQuoteReply() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      quoteBtn.hidden = true;
      quotedSelection = '';
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      quoteBtn.hidden = true;
      quotedSelection = '';
      return;
    }
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    if (!node || !q('log').contains(node) || !node.closest('article:not(.user)') || node.closest('button, input, textarea, select')) {
      quoteBtn.hidden = true;
      quotedSelection = '';
      return;
    }
    const rect = range.getBoundingClientRect();
    const host = root.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      quoteBtn.hidden = true;
      quotedSelection = '';
      return;
    }
    quotedSelection = text;
    quoteBtn.hidden = false;
    const left = Math.max(8, Math.min(rect.right - host.left - quoteBtn.offsetWidth, host.width - quoteBtn.offsetWidth - 8));
    const top = Math.max(8, rect.top - host.top - quoteBtn.offsetHeight - 6);
    quoteBtn.style.left = `${left}px`;
    quoteBtn.style.top = `${top}px`;
  }

  /* Wire pane-local DOM listeners */
  root.addEventListener('pointerdown', () => ctx.onFocus(pane));
  root.addEventListener('focusin', () => ctx.onFocus(pane));
  q('log').addEventListener('scroll', () => {
    markRail();
    quoteBtn.hidden = true;
    ctx.waterScroll(pane, q('log').scrollTop);
  }, { passive: true });
  q('tuner').addEventListener('beforetoggle', (event) => { if (event.newState === 'open') placeTuner(); });
  onWin('resize', () => { if (q('tuner').matches(':popover-open')) placeTuner(); quoteBtn.hidden = true; });
  q('menu').addEventListener('click', (event) => { if (event.target.closest('button')) q('menu').open = false; });
  onDoc('pointerdown', (event) => {
    if (!q('menu').contains(event.target)) q('menu').open = false;
    if (!quoteBtn.contains(event.target)) quoteBtn.hidden = true;
    if (!quotePopover.hidden && !quotePopover.contains(event.target)) closeQuotePopover();
  });
  onDoc('selectionchange', () => {
    if (caret >= 0 && document.activeElement === q('text') && q('text').selectionStart !== caret) suggest();
    updateQuoteReply();
  });
  onDoc('keydown', (event) => {
    if (event.key === 'Escape' && !q('find').hidden && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
      if (root.contains(document.activeElement) || ctx.isActive(pane)) {
        event.preventDefault();
        closeFind();
      }
    }
  });

  if (native) {
    const interactive = 'button, a, input, select, textarea, details, summary, [role=button]';
    q('bar').addEventListener('mousedown', (event) => {
      if (event.button !== 0 || event.detail > 2 || event.target.closest(interactive)) return;
      void native.postMessage({ do: event.detail === 2 ? 'zoom' : 'drag' }).catch(() => {});
    });
  }

  q('open-find').addEventListener('click', openFind);
  q('find-text').addEventListener('input', find);
  q('find-text').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); stepFind(event.shiftKey ? -1 : 1); }
  });
  q('find-back').addEventListener('click', () => stepFind(-1));
  q('find-next').addEventListener('click', () => stepFind(1));
  q('find-close').addEventListener('click', closeFind);

  q('open-beside').addEventListener('click', guard(() => current && ctx.onOpenBeside(pane, current.chat.id)));
  q('pane-close').addEventListener('click', guard(() => ctx.onClose(pane)));
  q('stop-project').addEventListener('click', guard(async () => {
    if (!current?.chat.projectId) return;
    q('stop-project').disabled = true;
    await api('POST', `projects/${current.chat.projectId}/stop`);
    await reload();
  }));
  q('toggle-tasks').addEventListener('click', guard(() => ctx.onToggleTasks(pane)));
  q('toggle-files').addEventListener('click', guard(() => ctx.onToggleFiles(pane)));
  q('choose-folder').addEventListener('click', guard(chooseFolder));
  q('folder').addEventListener('click', guard(async () => {
    if (current?.runs.length) return ctx.onOpenFolder(pane, '');
    await chooseFolder();
  }));
  q('reveal').addEventListener('click', guard(() => current && native.postMessage({ do: 'reveal', path: current.chat.workspace })));
  q('move').addEventListener('click', () => {
    if (!current) return;
    const { id, projectId } = current.chat;
    ctx.askMoveProject(id, projectId, reload);
  });
  q('rename').addEventListener('click', () => {
    if (!current) return;
    const { id, title } = current.chat;
    ctx.ask('Rename chat', 'title', title, async (value) => {
      await api('PATCH', `chats/${id}`, { title: value });
      await reload();
    });
  });
  q('branch').addEventListener('click', guard(() => branch()));
  q('star').addEventListener('click', guard(async () => {
    const { id, starred } = current.chat;
    await api('PATCH', `chats/${id}`, { starred: !starred });
    await reload();
  }));
  q('network').addEventListener('change', guard(async () => {
    if (!current) { draft.network = q('network').checked; return; }
    const { id } = current.chat;
    try {
      await api('PATCH', `chats/${id}`, { network: q('network').checked });
    } finally {
      await reload();
    }
  }));
  q('delete').addEventListener('click', guard(() => current && ctx.onDeleteChat(pane, current.chat)));
  q('export-md').addEventListener('click', () => {
    if (!current) return;
    const link = element('a', { href: `/api/chats/${current.chat.id}/export`, download: '' });
    document.body.append(link);
    link.click();
    link.remove();
  });

  q('text').addEventListener('input', () => {
    fit();
    drawComposer();
    suggest();
    if (!current) ctx.waterNudge(false);
  });
  q('text').addEventListener('blur', closeList);
  q('text').addEventListener('paste', guard(async (event) => {
    const files = [...event.clipboardData.files];
    if (!files.length || event.clipboardData.types.includes('text/plain')) return;
    event.preventDefault();
    await attachFiles(files);
  }));
  q('text').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (!q('skills').hidden) {
      const options = listed();
      const now = options.findIndex((option) => option.ariaSelected === 'true');
      const delta = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (event.key === 'Escape') { event.preventDefault(); return closeList(); }
      if (options.length && delta) { event.preventDefault(); return markOption(options.at((now + delta) % options.length)); }
      if (options.length && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) { event.preventDefault(); return options[now].click(); }
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!q('send').hidden) q('composer').requestSubmit();
  });

  q('attach').addEventListener('click', () => q('files').click());
  q('attach-folder').addEventListener('click', () => q('folder-files').click());
  q('files').addEventListener('change', guard(async () => {
    const files = [...q('files').files];
    q('files').value = '';
    await attachFiles(files);
  }));
  q('folder-files').addEventListener('change', guard(async () => {
    const raw = [...q('folder-files').files];
    q('folder-files').value = '';
    if (!raw.length) return;
    const rootName = (raw[0].webkitRelativePath || 'folder').split('/')[0] || 'folder';
    const entries = [];
    let skipped = 0;
    for (const file of raw) {
      const parts = (file.webkitRelativePath || file.name).split('/').slice(1);
      if (!parts.length || parts.some(skippedPart)) { skipped++; continue; }
      entries.push({ path: parts.join('/'), file });
    }
    await attachFiles([{ _folder: true, name: rootName, files: entries.length, _entries: entries }]);
    sayLeftOut(skipped);
  }));

  q('composer').addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const text = q('text').value;
    if (!text.trim() || sending || q('send').disabled) return;
    ctx.waterNudge(true);
    if (!ctx.getAgents().some((item) => item.name === agent && item.available)) {
      throw new Error('No agent is ready yet. The bottom of the sidebar says what to do');
    }
    const choice = { agent, ...chosen[agent] };
    closeList();
    sending = true;
    drawComposer();
    let id = current?.chat.id;
    const from = id ?? null;
    try {
      let attachmentIds;
      if (id) attachmentIds = current.attachments.filter((file) => !file.runId && !file.queuedId).map((file) => file.id);
      else {
        const { chat } = await api('POST', 'chats', { title: titleFrom(text), workspace: draft.folder, projectId: draft.project });
        id = chat.id;
        const { files, network } = draft;
        draft = { project: null, folder: '', network: false, files: [] };
        if (network) await api('PATCH', `chats/${id}`, { network });
        attachmentIds = [];
        for (const file of files) attachmentIds.push((await upload(id, file)).attachment.id);
      }
      const quoteBlock = quotes.length
        ? `${quotes.map((item) => {
          const lines = item.text.split('\n').map((line) => `> ${line}`).join('\n');
          return item.note ? `Note: ${item.note}\n${lines}` : lines;
        }).join('\n\n')}\n\n`
        : '';
      const baseText = picked ? formatPickedMessage(text, picked.file, picked.data) : text;
      const fullText = quoteBlock + baseText;
      await api('POST', `chats/${id}/messages`, { ...choice, text: fullText, attachmentIds, queue: true });
      picked = null;
      quotes.length = 0;
      drawQuotes();
      drawPicked();
      if (q('text').value === text) q('text').value = '';
      fit();
    } finally {
      sending = false;
      if (id && (current?.chat.id ?? null) === from) await open(id);
      else drawComposer();
    }
  }));

  q('aside').addEventListener('click', guard(async () => {
    const text = q('text').value;
    const { id } = current.chat;
    closeList();
    sending = true;
    drawComposer();
    try {
      await api('POST', `chats/${id}/side`, { agent, ...chosen[agent], text });
      if (q('text').value === text) q('text').value = '';
      fit();
    } finally {
      sending = false;
      if (current?.chat.id === id) await reload();
      else drawComposer();
    }
  }));

  q('stop').addEventListener('click', guard(async () => {
    const run = mainWork();
    if (!run) return;
    q('stop').disabled = true;
    await api('POST', `runs/${run.id}/stop`);
  }));

  const tickTimer = setInterval(() => {
    if (!current) return;
    for (const count of q('log').querySelectorAll('.working b')) {
      const run = current.runs.find(({ id }) => id === count.closest('[data-run]')?.dataset.run);
      count.textContent = run?.startedAt ? String(Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000))).padStart(2, '0') : '';
    }
  }, 1000);
  cleanups.push(() => clearInterval(tickTimer));

  const pane = {
    id: suffix,
    root,
    getChatId: () => current?.chat.id ?? null,
    getCurrent: () => current,
    getDraft: () => draft,
    getAgent: () => agent,
    setAgent(name) { agent = name; drawPickers(); },
    open,
    reload,
    close() {
      loading++;
      current = null;
      picked = null;
      closeFind();
      for (const fn of cleanups) fn();
      cleanups.length = 0;
      root.replaceChildren();
    },
    showHome,
    receive,
    focus() { q('text')?.focus(); },
    openFind,
    closeFind,
    setIdea(idea) { q('text').value = idea; q('text').focus(); fit(); drawComposer(); },
    setFolder,
    chooseFolder,
    attachFiles,
    sayLeftOut,
    setPicked(file, data) { picked = { file, data }; drawPicked(); q('text').focus(); },
    clearPicked() { picked = null; drawPicked(); },
    setPanelExpanded(filesOpen, tasksOpen) {
      q('toggle-files')?.setAttribute('aria-expanded', String(Boolean(filesOpen)));
      q('toggle-tasks')?.setAttribute('aria-expanded', String(Boolean(tasksOpen)));
    },
    setBesideVisible(visible) { q('open-beside').hidden = !visible; },
    setCloseVisible(visible) { q('pane-close').hidden = !visible; },
    setActive(isActive) { root.classList.toggle('active', Boolean(isActive)); },
    setComposerVisible(visible) {
      q('composer').hidden = !visible;
      q('hint').hidden = !visible;
    },
    syncAgents: drawPickers,
    syncModels() { drawTuner(); if (current) draw(); },
    syncQuota: drawLimit,
    syncDefaultModels: drawTuner,
    setReadOnly: draw,
    draw,
  };

  drawPickers();
  return pane;
}

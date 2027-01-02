import { createFigures } from './figures.js';
import { createPane } from './pane.js';
import { sanitizePicked } from './picker.js';
import { renderText } from './render.js';
import { createWater } from './water.js';

const $ = (id) => document.getElementById(id);
const names = { user: 'You', claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const efforts = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };
const native = window.webkit?.messageHandlers?.samut; // Only inside Protheon.app.
const active = (run) => run?.status === 'running' || run?.status === 'queued';
const encode = (path) => encodeURIComponent(path);
const ownFolder = (path) => /\/[0-9a-f-]{36}$/.test(path);
const canPreview = (path) => /\.(md|png|jpe?g|gif|webp)$/i.test(path) || (native && /\.(html?|pdf|docx|xlsx|pptx)$/i.test(path));
const nameOf = ({ family, version }) => `${family} ${version}`.trim();
const whole = new Intl.NumberFormat('en');
const span = (minutes) => (minutes % 1440 ? `${Math.round(minutes / 60)} h` : `${minutes / 1440} d`);
const when = (time) => new Date(time).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const resetLabel = (time) => {
  const date = new Date(time);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const day = sameDay ? '' : `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} `; // Joined here: Safari puts a wide "at" between them.
  return day + date.toLocaleTimeString('en-GB', { timeStyle: 'short' });
};

let models = {}; // What each agent offers. Empty until its CLI has answered.
let defaultModels = { chat: { claude: null, codex: null, gemini: null }, coordinator: { claude: null, codex: null, gemini: null }, schedule: { claude: null, codex: null, gemini: null } };
const defaultModelScopes = [
  ['chat', 'Normal chats'],
  ['coordinator', 'Coordinator & sub-tasks'],
  ['schedule', 'Scheduled tasks'],
];
let chats = [];
let projects = [];
let agents = [];
let quotas = {}; // As last read, by agent. Reading takes seconds, so everything that shows it shares this.
let readOnly = false;
let stream = null;
let lastEvent = 0;

let figures; // Made with the first answer. Null where they can't be drawn, and then the name is written.
let codexFigure = 'codex';
const figureOf = (name) => (name === 'codex' ? codexFigure : name);
const ensureFigures = () => {
  if (figures === undefined) figures = createFigures();
  return figures;
};

const modelName = (id) => {
  const known = Object.values(models).flat().find((model) => model.id === id);
  return known ? nameOf(known) : id;
};
function effectiveDefaultModel(agentName, scope = 'chat') {
  const offered = models[agentName] ?? [];
  const standard = offered.find((model) => model.standard) ?? null;
  const savedId = defaultModels?.[scope]?.[agentName] ?? null;
  if (!savedId) return { model: standard, id: standard?.id ?? null };
  if (offered.length > 0) {
    const found = offered.find((model) => model.id === savedId && !model.locked);
    return found ? { model: found, id: found.id } : { model: standard, id: standard?.id ?? null };
  }
  return { model: null, id: savedId };
}

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function showProblem(message) {
  $('problem').textContent = message;
  $('problem').hidden = !message;
}

async function api(method, path, body, headers) {
  let response;
  try {
    response = await fetch(`/api/${path}`, { method, headers, body: body instanceof Blob ? body : body && JSON.stringify(body) });
  } catch {
    throw new Error("Can't reach Protheon. Check that it is still open");
  }
  const data = await response.json();
  if (response.status === 401) {
    closeStream();
    $('app').hidden = true;
    $('signed-out').hidden = false;
  }
  if (!response.ok) throw Object.assign(new Error(data.error.message), { code: data.error.code });
  return data;
}

/** Runs an action and shows its error, instead of losing it. */
const guard = (action) => async (...args) => {
  showProblem('');
  try {
    await action(...args);
  } catch (error) {
    showProblem(error.message);
  }
};

/** For background work: the next try will do. */
function guardQuietly(action) {
  return () => action().catch(() => {});
}

let toastTimer = 0;
function showToast(message) {
  if (!message) return;
  $('live').textContent = message;
  const node = $('toast');
  if (!node) return;
  node.textContent = message;
  clearTimeout(toastTimer);
  if (typeof node.showPopover === 'function') {
    // Re-open so the toast always stacks above a recently opened modal dialog in the Top Layer.
    try { if (node.matches(':popover-open')) node.hidePopover(); } catch {}
    try { node.showPopover(); } catch {}
  }
  node.classList.add('shown');
  toastTimer = setTimeout(() => {
    node.classList.remove('shown');
    if (typeof node.hidePopover === 'function') {
      try { if (node.matches(':popover-open')) node.hidePopover(); } catch {}
    }
  }, 2600);
}

// Click outside any modal dialog (on its backdrop) closes it safely without interrupting drags.
for (const dialog of document.querySelectorAll('dialog')) {
  let downOnBackdrop = false;
  const outside = (event) => {
    if (event.target !== dialog || (event.clientX === 0 && event.clientY === 0)) return false;
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  dialog.addEventListener('pointerdown', (event) => { downOnBackdrop = outside(event); });
  dialog.addEventListener('click', (event) => {
    if (downOnBackdrop && outside(event)) dialog.close();
    downOnBackdrop = false;
  });
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch { // Not every browser allows it on 127.0.0.1.
    const area = element('textarea', { value: text });
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  showToast('Copied');
}

function copyButton(read, label = 'Copy') {
  const button = element('button', { type: 'button', className: 'quiet', textContent: label });
  button.addEventListener('click', guard(async () => {
    await copy(read());
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 1500);
  }));
  return button;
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

/* Panes & Split View (#85, #86) */

const MIN_PANE_WIDTH = 420;
const panes = [];
let activePane = null;
let panelPane = null;
let splitRatio = 0.5;
const paneHighlights = new Map();

function parseHashChats(hash) {
  const raw = hash.replace(/^#/, '');
  if (!raw || raw === 'work' || raw === 'library') return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 2);
}

function syncHash() {
  if ($('desk').dataset.page !== 'chat') return;
  const ids = panes.map((p) => p.getChatId()).filter(Boolean);
  const next = ids.length ? `#${ids.join(',')}` : '/';
  if (location.hash !== next && (next !== '/' || location.hash)) history.replaceState(null, '', next);
}

const splitter = element('div', {
  id: 'pane-splitter',
  role: 'separator',
  tabIndex: 0,
  ariaOrientation: 'vertical',
  ariaLabel: 'Resize chat panes',
  ariaValueMin: '25',
  ariaValueMax: '75',
  ariaValueNow: '50',
});

function setSplitRatio(next) {
  const avail = $('panes').clientWidth || innerWidth;
  if (avail < MIN_PANE_WIDTH * 2) return;
  const minRatio = MIN_PANE_WIDTH / avail;
  splitRatio = Math.max(minRatio, Math.min(1 - minRatio, next));
  if (panes.length === 2) {
    panes[0].root.style.flex = `0 0 ${(splitRatio * 100).toFixed(2)}%`;
    panes[1].root.style.flex = '1 1 0';
    splitter.setAttribute('aria-valuenow', String(Math.round(splitRatio * 100)));
  }
}

let draggingSplit = false;
splitter.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || panes.length !== 2) return;
  event.preventDefault();
  draggingSplit = true;
  splitter.classList.add('dragging');
  splitter.setPointerCapture(event.pointerId);
});
splitter.addEventListener('pointermove', (event) => {
  if (!draggingSplit || panes.length !== 2) return;
  const rect = $('panes').getBoundingClientRect();
  if (rect.width <= 0) return;
  setSplitRatio((event.clientX - rect.left) / rect.width);
});
const stopSplitDrag = () => {
  if (!draggingSplit) return;
  draggingSplit = false;
  splitter.classList.remove('dragging');
};
splitter.addEventListener('pointerup', stopSplitDrag);
splitter.addEventListener('pointercancel', stopSplitDrag);
splitter.addEventListener('keydown', (event) => {
  if (panes.length !== 2) return;
  const step = event.shiftKey ? 0.1 : 0.05;
  if (event.key === 'ArrowLeft') { event.preventDefault(); setSplitRatio(splitRatio - step); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); setSplitRatio(splitRatio + step); }
  else if (event.key === 'Home') { event.preventDefault(); setSplitRatio(0); }
  else if (event.key === 'End') { event.preventDefault(); setSplitRatio(1); }
  else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSplitRatio(0.5); }
});

function drawPaneTabs() {
  const tabs = $('pane-tabs');
  const isNarrow = $('panes').classList.contains('narrow-split');
  tabs.hidden = !isNarrow || panes.length !== 2;
  if (tabs.hidden) {
    tabs.replaceChildren();
    return;
  }
  tabs.replaceChildren(...panes.map((pane, index) => {
    const title = pane.getCurrent()?.chat.title || `Chat ${index + 1}`;
    const btn = element('button', {
      type: 'button',
      role: 'tab',
      textContent: title,
      title,
      ariaSelected: String(pane === activePane),
    });
    btn.addEventListener('click', () => {
      setActivePane(pane);
      syncSplitLayout();
      pane.focus();
    });
    return btn;
  }));
}

function syncSplitLayout() {
  const split = panes.length === 2;
  const box = $('panes');
  box.classList.toggle('split', split);
  const avail = box.clientWidth || innerWidth;
  const narrowSplit = split && avail < MIN_PANE_WIDTH * 2;
  box.classList.toggle('narrow-split', narrowSplit);
  if (split) {
    if (splitter.parentElement !== box) box.insertBefore(splitter, panes[1].root);
    if (narrowSplit) {
      panes[0].root.style.flex = '';
      panes[1].root.style.flex = '';
    } else {
      setSplitRatio(splitRatio);
    }
  } else {
    splitter.remove();
    if (panes[0]) panes[0].root.style.flex = '';
  }
  for (const p of panes) {
    p.setCloseVisible(split);
    p.setBesideVisible(Boolean(p.getCurrent()));
  }
  $('desk').classList.toggle('panel-overlay', split && !$('panel').hidden && $('desk').clientWidth < 1260);
  drawPaneTabs();
}

if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => syncSplitLayout()).observe($('desk'));
}
window.addEventListener('resize', syncSplitLayout);

function updateHighlights(paneId, allRanges, nowRanges) {
  if (!window.CSS?.highlights) return;
  if (!allRanges.length && !nowRanges.length) paneHighlights.delete(paneId);
  else paneHighlights.set(paneId, { allRanges, nowRanges });
  const all = new Highlight();
  const now = new Highlight();
  for (const entry of paneHighlights.values()) {
    for (const r of entry.allRanges) all.add(r);
    for (const r of entry.nowRanges) now.add(r);
  }
  CSS.highlights.set('found', all);
  CSS.highlights.set('found-now', now);
}

function syncAppProxies() {
  const current = activePane?.getCurrent();
  $('title').textContent = current?.chat.title ?? '';
  if ($('desk').dataset.page === 'chat') {
    document.title = current?.chat.title || 'Protheon';
  }
  const activeAgent = current?.runs.findLast(active)?.agent ?? null;
  if ($('desk').dataset.page === 'chat') water?.aura(activeAgent);
}

function setActivePane(pane) {
  if (!pane) return;
  activePane = pane;
  for (const p of panes) p.setActive(p === pane);
  syncAppProxies();
  drawPaneTabs();
}

const paneCtx = {
  paneTemplate: $('pane-template'),
  element,
  api,
  guard,
  guardQuietly,
  copyButton,
  native,
  names,
  efforts,
  when,
  span,
  ownFolder,
  canPreview,
  getAgents: () => agents,
  getModels: () => models,
  getQuotas: () => quotas,
  getProjects: () => projects,
  getReadOnly: () => readOnly,
  getDefaultModels: () => defaultModels,
  getFigures: ensureFigures,
  getFigureOf: figureOf,
  isActive: (pane) => pane === activePane,
  announce: (text) => { $('live').textContent = text; },
  showQuota: () => showQuota(),
  openMemory: (text) => openMemory(text),
  ask,
  askMoveProject: (id, projectId, onDone) => {
    $('chat-project').replaceChildren(new Option('No project', ''), ...projects.map((project) => new Option(project.name, project.id)));
    ask('Move to a project', 'project', projectId ?? '', async (value) => {
      await api('PATCH', `chats/${id}`, { projectId: value || null });
      await onDone();
    });
  },
  ensureStream: (after) => ensureStream(after),
  updateHighlights,
  waterScroll: (pane, scrollTop) => {
    if (pane === activePane) {
      const log = pane.root.querySelector('[data-role="log"]');
      water?.scroll(scrollTop / Math.max(1, log?.clientHeight || 1));
    }
  },
  waterNudge: (strong) => water?.nudge(strong),
  onFocus: (pane) => setActivePane(pane),
  onOpenChat: (pane, data, changed) => {
    setActivePane(pane);
    showPage('chat');
    syncHash();
    syncSplitLayout();
    if (changed && panelPane === pane) closePanel();
    if (innerWidth <= 860) document.body.classList.remove('nav-open');
    lastEvent = Math.max(lastEvent, data.latestEventId ?? 0);
    syncAppProxies();
    if (!$('panel').hidden && panelPane === pane && shown.tasks && data.chat.role === 'coordinator') drawTasksPanel(pane);
    guardQuietly(loadChats)();
  },
  onBranch: async (pane, chatId) => {
    await pane.open(chatId);
    pane.focus();
  },
  onDeleteChat: async (_pane, chat) => {
    await deleteChat(chat);
  },
  onOpenBeside: async (_pane, _chatId) => {
    await openBeside(null);
  },
  onClose: async (pane) => {
    await closePane(pane);
  },
  onToggleFiles: async (pane) => {
    if (!pane.getCurrent()) return;
    if ($('panel').hidden || panelPane !== pane || shown.tasks) await openFolder('', pane);
    else closePanel();
  },
  onToggleTasks: async (pane) => {
    const cur = pane.getCurrent();
    if (!cur || cur.chat.role !== 'coordinator') return;
    if ($('panel').hidden || panelPane !== pane || !shown.tasks) drawTasksPanel(pane);
    else closePanel();
  },
  onOpenFolder: async (pane, folder) => openFolder(folder, pane),
  onOpenFile: async (pane, path, code = false, runId = null) => openFile(path, code, runId, pane),
  onOpenDiff: async (pane, runId, path) => openDiff(runId, path, pane),
  onOpenCopyDiff: async (pane, chatId, path) => openCopyDiff(chatId, path, pane),
  onRefreshPanel: (pane) => {
    if (!$('panel').hidden && panelPane === pane) guardQuietly(refreshPanel)();
  },
};

function mountPane() {
  const root = element('section', { className: 'pane', role: 'region' });
  $('panes').append(root);
  const pane = createPane(root, paneCtx);
  panes.push(pane);
  if (!activePane) setActivePane(pane);
  return pane;
}

// Mount the initial single chat pane.
mountPane();

// Expose createPane on window so a second pane can be mounted and verified from the console.
window.createPane = (root) => createPane(root, paneCtx);

// Proxy buttons for Protheon.app native menu shortcuts (app/main.swift calls document.getElementById(...).click()).
$('toggle-files').addEventListener('click', guard(async () => {
  if (!activePane?.getCurrent()) return;
  await paneCtx.onToggleFiles(activePane);
}));
$('open-find').addEventListener('click', () => {
  if (!activePane?.getCurrent() || document.querySelector('dialog[open]')) return;
  activePane.openFind();
});

async function openChat(id, pane = activePane) {
  const existing = panes.find((p) => p.getChatId() === id);
  if (existing) {
    setActivePane(existing);
    syncSplitLayout();
    existing.focus();
    return;
  }
  await pane.open(id);
}

async function openBeside(id = null, side = 'right') {
  if (id) {
    const existing = panes.find((p) => p.getChatId() === id);
    if (existing) {
      setActivePane(existing);
      syncSplitLayout();
      existing.focus();
      return;
    }
  }
  if (panes.length === 1) {
    if (!panes[0].getCurrent() && id) {
      await panes[0].open(id);
      return;
    }
    const created = mountPane();
    showPage('chat');
    if (side === 'left') {
      panes.reverse();
      $('panes').prepend(created.root);
    }
    syncSplitLayout();
    if (id) await created.open(id);
    else {
      created.showHome(null);
      setActivePane(created);
      created.focus();
    }
  } else {
    const target = side === 'left' ? panes[0] : panes[1];
    if (id) await target.open(id);
    else {
      setActivePane(target);
      target.focus();
    }
  }
  syncSplitLayout();
  syncHash();
  guardQuietly(loadChats)();
}

async function closePane(pane) {
  if (panes.length <= 1) return;
  const idx = panes.indexOf(pane);
  if (idx < 0) return;
  if (panelPane === pane) closePanel();
  panes.splice(idx, 1);
  pane.close();
  pane.root.remove();
  setActivePane(panes[0]);
  syncSplitLayout();
  if (!panes[0].getCurrent()) {
    await goHome();
    return;
  }
  syncHash();
  guardQuietly(loadChats)();
}

function exitSplit() {
  while (panes.length > 1) {
    const extra = panes.pop();
    if (panelPane === extra) closePanel();
    extra.close();
    extra.root.remove();
  }
  setActivePane(panes[0]);
  syncSplitLayout();
}

/* The list of chats */

const ages = [[0, 'Today'], [1, 'Yesterday'], [7, 'Last 7 days'], [30, 'Last 30 days'], [Infinity, 'Older']];
function groupOf(chat) {
  if (chat.starred) return 'Starred';
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(chat.updatedAt).setHours(0, 0, 0, 0)) / 86_400_000);
  return ages.find(([limit]) => days <= limit)[1];
}

const projectOf = (chat) => projects.find(({ id }) => id === chat.projectId);
const openChatIds = () => new Set(panes.map((p) => p.getChatId()).filter(Boolean));

function chatNode(chat) {
  const button = element('button', { type: 'button' }, element('span', { textContent: chat.title }));
  if (openChatIds().has(chat.id)) button.setAttribute('aria-current', 'true');
  if (chat.active) button.append(workingMark());
  else if (chat.waitingApproval) button.append(approvalMark());
  button.addEventListener('click', guard(async () => {
    await openChat(chat.id);
    if (document.body.classList.contains('nav-peek') && !$('search').hidden) await closeSearch();
  }));
  const beside = iconButton('split-icon', 'Open beside', `Open “${chat.title}” beside`, guard(async () => {
    await openBeside(chat.id);
    if (document.body.classList.contains('nav-peek') && !$('search').hidden) await closeSearch();
  }));
  beside.classList.add('beside');
  beside.disabled = false;
  const remove = iconButton('bin', 'Delete chat', `Delete “${chat.title}”`, guard(() => deleteChat(chat, remove)));
  remove.disabled ||= Boolean(chat.active);
  const item = element('li', { draggable: true }, button, beside, remove);
  item.addEventListener('dragstart', (event) => {
    event.dataTransfer?.setData('application/x-protheon-chat', chat.id);
    event.dataTransfer?.setData('text/plain', chat.title);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  });
  return item;
}
const workingMark = () => element('i', { className: 'status-dot running', title: 'Working', role: 'img', ariaLabel: 'Working' });
const approvalMark = () => element('i', { className: 'status-dot waiting', title: 'Waiting for approval', role: 'img', ariaLabel: 'Waiting for approval' });
function iconButton(icon, title, ariaLabel, action) {
  const button = element('button', { type: 'button', className: 'icon', title, ariaLabel, disabled: readOnly });
  button.append($(icon).content.cloneNode(true));
  button.addEventListener('click', action);
  return button;
}

/** The open project shows its chats. Clicking the project opens its main coordinator chat. */
async function openProjectCoordinator(project) {
  const { chat } = await api('POST', `projects/${project.id}/coordinator`);
  if (project.agent && agents.some(({ name, available }) => name === project.agent && available)) {
    activePane.setAgent(project.agent);
  }
  await openChat(chat.id);
}
function projectsNode() {
  const cur = activePane?.getCurrent();
  const open = cur ? cur.chat.projectId : activePane?.getDraft().project;
  const add = element('button', { type: 'button', className: 'icon add', title: 'New project', ariaLabel: 'New project', textContent: '+', disabled: readOnly });
  add.addEventListener('click', () => editProject(null));
  return element('section', { className: 'projects' }, element('h2', {}, 'Projects', add), element('ul', {}, ...projects.map((project) => {
    const mine = chats.filter((chat) => chat.projectId === project.id && chat.role !== 'coordinator');
    const isCoord = cur?.chat.projectId === project.id && cur.chat.role === 'coordinator';
    const button = element('button', { type: 'button', ariaExpanded: String(project.id === open) }, $('case').content.cloneNode(true), element('span', { textContent: project.name }));
    if ((!cur && project.id === open) || isCoord) button.setAttribute('aria-current', 'true');
    if (project.id !== open && mine.some((chat) => chat.active)) button.append(workingMark());
    else if (project.id !== open && mine.some((chat) => chat.waitingApproval)) button.append(approvalMark());
    button.addEventListener('click', guard(() => (readOnly ? goHome(project) : openProjectCoordinator(project))));
    const start = element('button', { type: 'button', className: 'icon start', title: 'New chat in this project', ariaLabel: `New chat in “${project.name}”`, textContent: '+', disabled: readOnly });
    start.addEventListener('click', guard(() => goHome(project)));
    return element('li', {}, button, start, iconButton('pencil', 'Edit project', `Edit “${project.name}”`, () => editProject(project)),
      ...(project.id === open && mine.length ? [element('ul', {}, ...mine.map(chatNode))] : []));
  })));
}

const deskEl = $('desk');
const clearDragZones = () => deskEl.classList.remove('drag-left', 'drag-right');
deskEl.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types?.includes('application/x-protheon-chat')) return;
  event.preventDefault();
  const rect = deskEl.getBoundingClientRect();
  const side = event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
  deskEl.classList.toggle('drag-left', side === 'left');
  deskEl.classList.toggle('drag-right', side === 'right');
});
deskEl.addEventListener('dragleave', (event) => {
  if (!deskEl.contains(event.relatedTarget)) clearDragZones();
});
deskEl.addEventListener('drop', guard(async (event) => {
  const chatId = event.dataTransfer?.getData('application/x-protheon-chat');
  clearDragZones();
  if (!chatId) return;
  event.preventDefault();
  const rect = deskEl.getBoundingClientRect();
  const side = event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
  await openBeside(chatId, side);
}));

let searches = 0;
async function loadChats() {
  const request = ++searches;
  const query = $('search').value.trim();
  const [{ chats: all }, saved, { chats: found } = { chats: all }] = await Promise.all([api('GET', 'chats'), api('GET', 'projects'), query ? api('GET', `chats?q=${encodeURIComponent(query)}`) : undefined]);
  if (request !== searches) return;
  projects = saved.projects;
  chats = all;
  const listed = query ? found : found.filter((chat) => chat.starred || !chat.projectId); // The others are under their project.
  const groups = new Map();
  for (const chat of [...listed.filter((item) => item.starred), ...listed.filter((item) => !item.starred)]) {
    const name = groupOf(chat);
    groups.set(name, [...groups.get(name) ?? [], chatNode(chat)]);
  }
  $('chats').replaceChildren(...(query ? [] : [projectsNode()]), ...[...groups].map(([name, items]) => element('section', {}, element('h2', { textContent: name }), element('ul', {}, ...items))));
  if (!found.length) $('chats').append(element('p', { className: 'notice', textContent: query ? 'No chat has these words' : 'No chats yet' }));
  if (!activePane?.getCurrent()) drawWelcome();
  drawWork();
}

/* Single page-level EventSource */

function ensureStream(after = null) {
  if (document.hidden) return;
  if (stream && stream.readyState !== EventSource.CLOSED) return;
  const cursor = lastEvent || after;
  stream = new EventSource(cursor ? `/api/events?after=${cursor}` : '/api/events');
  stream.onmessage = guard(async ({ data }) => {
    const event = JSON.parse(data);
    if (event.id) lastEvent = Math.max(lastEvent, event.id);
    if (event.type === 'agents') {
      applyAgentUpdate(event.payload);
      return;
    }
    let handled = false;
    for (const pane of panes) {
      if (await pane.receive(event)) handled = true;
    }
    if (!handled && event.type === 'status') {
      await loadChats();
      if (!$('library').hidden && !['queued', 'running'].includes(event.payload.status)) guardQuietly(refreshLibrary)();
    }
  });
  // The browser reconnects by itself, except when the server refuses the session.
  stream.onerror = guard(async () => { if (stream?.readyState === EventSource.CLOSED) await loadChats(); });
}
function closeStream() {
  stream?.close();
  stream = null;
}

/* Pages, water and startup */

const calm = matchMedia('(prefers-reduced-motion: reduce)');
$('work').addEventListener('scroll', () => {
  water?.scroll($('work').scrollTop / Math.max(1, $('work').clientHeight));
}, { passive: true });
$('library').addEventListener('scroll', () => {
  water?.scroll($('library').scrollTop / Math.max(1, $('library').clientHeight));
}, { passive: true });

setInterval(() => {
  for (const time of $('work').querySelectorAll('[data-since]')) time.textContent = workedFor(time.dataset.since);
}, 1000);

function showPage(page) {
  $('home').hidden = false;
  $('work').hidden = page !== 'work';
  $('library').hidden = page !== 'library';
  const overview = page === 'work' || page === 'library';
  for (const pane of panes) pane.setComposerVisible(!overview);
  for (const [id, name] of [['open-work', 'work'], ['open-library', 'library']]) {
    if (page === name) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  $('desk').dataset.page = page;
  if (page !== 'chat') document.title = 'Protheon';
  if (page === 'home' || page === 'library') water?.aura(null);
  if (page !== 'chat') water?.scroll(0);
  // During startup openApp() owns the ice-melt animation; switching early would race it.
  if (!document.body.classList.contains('entering')) openWater(page);
}

let water = null;
const ideas = ['Make a web page about ', 'Explain what is in this folder', 'Turn my notes into a table: '];
function recentNode(small, text, action) {
  const button = element('button', { type: 'button', title: text }, element('small', { textContent: small }), element('span', { textContent: text }));
  button.addEventListener('click', guard(action));
  return element('li', {}, button);
}
function whenOf(at) {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString() ? date.toTimeString().slice(0, 5) : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
function drawWelcome() {
  const draft = activePane?.getDraft() ?? { project: null };
  const project = projectOf({ projectId: draft.project });
  const latest = project ? chats.filter((chat) => chat.projectId === project.id) : chats;
  $('greeting').textContent = project?.name ?? 'What shall we write today?';
  $('count').textContent = latest.length ? `${latest.length} ${latest.length === 1 ? 'chat' : 'chats'}${project ? ' in this project' : ', kept on this computer'}` : project ? 'No chats in this project yet' : 'Claude, Codex and Gemini in one notebook';
  $('recent').ariaLabel = latest.length ? 'Latest chats' : 'Ideas to start with';
  $('recent').replaceChildren(...latest.length
    ? latest.slice(0, 3).map(({ id, title, updatedAt }) => recentNode(whenOf(updatedAt), title, () => openChat(id)))
    : ideas.map((idea) => recentNode('Try this', idea.trim(), () => activePane.setIdea(idea))));
}
function openWater(page = $('desk').dataset.page || 'home') {
  water ??= createWater($('water'), document.querySelector('.welcome'));
  if (!water) return;
  $('home').classList.add('drawn');
  setTheme();
  guardQuietly(() => water.scene(page))();
}

function openApp() {
  let [ready, shownVal, hurry, last] = [0, 0, false, performance.now()];
  const hasten = () => { hurry = true; };
  document.body.classList.add('entering', 'wide');
  water ??= createWater($('water'), document.querySelector('.welcome'));
  if (water) $('home').classList.add('drawn');
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, hasten);
  let done;
  const drawn = new Promise((resolve) => { done = resolve; });
  const timer = setInterval(() => {
    const dt = (performance.now() - last) / 1000;
    last = performance.now();
    if (ready < 0.7) ready += (0.7 - ready) * (1 - Math.exp(-dt / 0.25));
    const pace = shownVal < 0.7 ? 0.28 : 0.42;
    shownVal = calm.matches || hurry ? ready : Math.min(ready, shownVal + dt / pace);
    $('loading').firstElementChild.textContent = String(Math.floor(shownVal * 99)).padStart(2, '0');
    $('loading').ariaValueNow = Math.floor(shownVal * 100);
    guardQuietly(async () => water?.load(shownVal))();
    if (shownVal === 1) stop();
  }, 16);
  const stop = () => {
    clearInterval(timer);
    for (const type of ['pointerdown', 'keydown']) removeEventListener(type, hasten);
    done();
  };
  const say = (text) => { $('loading').lastElementChild.textContent = text; };
  $('loading').hidden = false;
  say('Starting');
  return {
    step(value, text) { ready = value; say(text); return value === 1 ? drawn : undefined; },
    leave() {
      stop();
      document.body.classList.remove('entering');
      setTimeout(() => { document.body.classList.remove('wide'); $('loading').hidden = true; }, calm.matches ? 0 : 900);
    },
  };
}
async function whenReady() {
  for (;;) {
    try {
      return await api('GET', 'status');
    } catch (error) {
      if (error.code !== 'starting') throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function goHome(project = null) {
  history.replaceState(null, '', '/');
  exitSplit();
  closePanel();
  activePane.showHome(project);
  showPage('home');
  syncAppProxies();
  activePane.focus();
  await loadChats();
  openWater();
  ensureStream();
}

/* The page with all work */

function workedFor(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  return [...(hours ? [hours, String(minutes).padStart(2, '0')] : [minutes]), String(seconds % 60).padStart(2, '0')].join(':');
}
function workNode(chat) {
  const { agent: by, kind, status, errorMessage, startedAt, endedAt } = chat.lastRun;
  const who = `${status === 'stopped' ? 'Stopped · ' : ''}${names[by]}${kind === 'review' ? ' · Review' : ''} · `;
  const about = element('small', { className: 'about' }, who);
  if (status === 'running' && startedAt) {
    const time = element('span', { textContent: workedFor(startedAt) });
    time.dataset.since = startedAt;
    about.append(time);
  } else about.append(active(chat.lastRun) ? 'Waiting in line' : whenOf(endedAt));
  const project = projectOf(chat);
  const button = element('button', { type: 'button' }, element('strong', { textContent: chat.title }), about,
    ...(project ? [element('small', { textContent: project.name })] : []),
    ...(needsYou(chat) ? [element('small', { className: 'problem', textContent: errorMessage ?? 'It did not finish' })] : []));
  button.dataset.chat = chat.id;
  button.dataset.agent = by;
  button.dataset.state = active(chat.lastRun) ? 'working' : needsYou(chat) ? 'waiting' : 'done';
  button.addEventListener('click', guard(() => openChat(chat.id)));
  return element('li', {}, button);
}
const needsYou = ({ lastRun }) => ['failed', 'quota_exhausted'].includes(lastRun?.status);
let workCastKey = '';
function drawWork() {
  const waiting = chats.filter(needsYou);
  $('work-count').hidden = !waiting.length;
  $('work-count').replaceChildren(String(waiting.length), element('span', { className: 'unseen', textContent: waiting.length === 1 ? ' needs you' : ' need you' }));
  if ($('work').hidden) return;
  const week = Date.now() - 7 * 86_400_000;
  const at = ({ lastRun }) => lastRun.endedAt ?? lastRun.startedAt ?? Infinity;
  const working = chats.filter(({ lastRun }) => active(lastRun));
  const finished = chats.filter(({ lastRun }) => ['succeeded', 'stopped'].includes(lastRun?.status) && lastRun.endedAt > week);
  water?.aura(working[0]?.lastRun.agent ?? null);
  const parts = [
    working.length && `${working.length} working`,
    waiting.length && `${waiting.length} ${waiting.length === 1 ? 'needs' : 'need'} you`,
    finished.length && `${finished.length} finished this week`,
  ].filter(Boolean);
  $('work-summary').textContent = parts.length ? parts.join(' · ') : 'Calm water — nothing is running';
  const figs = ensureFigures();
  const busyAgents = new Set(working.map(({ lastRun }) => lastRun.agent));
  const castKey = ['claude', 'codex', 'gemini'].map((name) => `${name}:${busyAgents.has(name)}`).join(',');
  if (figs && castKey !== workCastKey) {
    workCastKey = castKey;
    $('work-cast').replaceChildren(...['claude', 'codex', 'gemini'].flatMap((name) => {
      const node = figs(figureOf(name), busyAgents.has(name));
      if (!node) return [];
      node.title = names[name];
      return [node];
    }));
  }
  const groups = Object.entries({
    Working: working,
    'Needs you': waiting,
    Finished: finished,
  }).filter(([, items]) => items.length);
  const focused = $('work').contains(document.activeElement) && document.activeElement.dataset.chat;
  $('work-groups').replaceChildren(...groups.map(([name, items]) => element('section', {}, element('h2', { textContent: name }),
    element('ul', {}, ...items.sort((a, b) => at(b) - at(a)).map(workNode)))));
  if (!groups.length) {
    const startBtn = element('button', { type: 'button', textContent: 'Start a new chat' });
    startBtn.addEventListener('click', guard(() => goHome()));
    $('work-groups').append(element('div', { className: 'work-empty' },
      element('p', { className: 'notice', textContent: 'Nothing is running' }), startBtn));
  }
  if (focused) $('work').querySelector(`[data-chat="${focused}"]`)?.focus();
}
async function goWork() {
  history.replaceState(null, '', '#work');
  exitSplit();
  closePanel();
  activePane.showHome(null);
  showPage('work');
  $('work').scrollTop = 0;
  if (innerWidth <= 860) document.body.classList.remove('nav-open');
  ensureStream();
  await loadChats();
}
$('open-work').addEventListener('click', guard(goWork));

/* Library of files created by agents */

const libraryTypes = [['all', 'All'], ['pages', 'Pages'], ['documents', 'Documents'], ['images', 'Images'], ['data', 'Data'], ['other', 'Other']];
let libraryState = { q: '', type: 'all', page: 1, more: false, seen: new Set(), items: [] };
let libraryRequest = 0;
let librarySearchTimer = 0;

function drawLibraryTypes() {
  if (!$('library-types').childElementCount) {
    $('library-types').replaceChildren(...libraryTypes.map(([value, label]) => {
      const button = element('button', { type: 'button', textContent: label });
      button.dataset.type = value;
      button.addEventListener('click', guard(() => {
        if (libraryState.type === value) return;
        libraryState.type = value;
        drawLibraryTypes();
        return loadLibrary(true);
      }));
      return button;
    }));
  }
  for (const button of $('library-types').children) {
    button.setAttribute('aria-pressed', libraryState.type === button.dataset.type);
  }
}

function libraryRow(item) {
  const parts = item.path.split('/');
  const name = parts.pop();
  const dir = parts.join('/');
  const project = item.projectId ? projects.find(({ id }) => id === item.projectId)?.name : null;
  const meta = [item.chatTitle, project, names[item.agent] ?? item.agent].filter(Boolean).join(' · ');
  const info = element('span', { className: 'library-info' },
    element('strong', { textContent: name }),
    ...(dir ? [element('small', { className: 'library-dir', textContent: dir })] : []),
    element('small', { className: 'library-meta', textContent: meta }));
  const about = element('span', { className: 'about' },
    element('small', { textContent: whenOf(item.at) }),
    ...(item.missing ? [element('small', { className: 'library-missing', textContent: 'Moved or deleted' })] : []));
  const openBtn = element('button', { type: 'button', className: item.missing ? 'library-open missing' : 'library-open' }, info, about);
  openBtn.dataset.key = `${item.workspace}\0${item.path}`;
  openBtn.addEventListener('click', guard(async () => {
    await openChat(item.chatId);
    if (!item.missing && activePane.getChatId() === item.chatId) await openFile(item.path, false, null, activePane);
  }));
  const row = element('li', { className: 'library-row' }, openBtn);
  if (native && !item.missing) {
    const finder = element('button', { type: 'button', className: 'library-finder', textContent: 'Finder' });
    finder.addEventListener('click', guard(() => native.postMessage({ do: 'reveal', path: `${item.workspace}/${item.path}` })));
    row.append(finder);
  }
  return row;
}

async function refreshLibrary() {
  const request = ++libraryRequest;
  const pages = Math.max(1, libraryState.page);
  const seen = new Set();
  const items = [];
  let more = false;
  let loadedPages = pages;
  try {
    for (let page = 1; page <= pages; page++) {
      const data = await api('GET', `library?q=${encode(libraryState.q)}&type=${encode(libraryState.type)}&page=${page}`);
      if (request !== libraryRequest || $('library').hidden) return;
      for (const item of data.files) {
        const key = `${item.workspace}\0${item.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
      more = data.more;
      if (!more) { loadedPages = page; break; }
    }
    if (request !== libraryRequest || $('library').hidden) return;
    const top = $('library').scrollTop;
    const focused = $('library-list').contains(document.activeElement) && document.activeElement.dataset.key;
    libraryState.page = loadedPages;
    libraryState.seen = seen;
    libraryState.items = items;
    libraryState.more = more;
    $('library-list').replaceChildren(...items.map(libraryRow));
    $('library-more').hidden = !more;
    $('library-empty').hidden = items.length > 0;
    $('library-empty').textContent = libraryState.q || libraryState.type !== 'all'
      ? 'No files match this filter'
      : 'No files created by agents yet';
    $('library').scrollTop = top;
    if (focused) [...$('library-list').querySelectorAll('.library-open')].find((button) => button.dataset.key === focused)?.focus({ preventScroll: true });
  } finally {
    if (request === libraryRequest) $('library-more').disabled = false;
  }
}

async function loadLibrary(reset = false) {
  const request = ++libraryRequest;
  const nextPage = reset ? 1 : libraryState.page + 1;
  if (reset) {
    libraryState.page = 1;
    libraryState.more = false;
    libraryState.seen = new Set();
    libraryState.items = [];
  }
  $('library-more').disabled = true;
  try {
    const { files, more } = await api('GET', `library?q=${encode(libraryState.q)}&type=${encode(libraryState.type)}&page=${nextPage}`);
    if (request !== libraryRequest || $('library').hidden) return;
    const added = [];
    for (const item of files) {
      const key = `${item.workspace}\0${item.path}`;
      if (libraryState.seen.has(key)) continue;
      libraryState.seen.add(key);
      libraryState.items.push(item);
      added.push(item);
    }
    if (reset) $('library-list').replaceChildren(...added.map(libraryRow));
    else $('library-list').append(...added.map(libraryRow));
    libraryState.page = nextPage;
    libraryState.more = more;
    $('library-more').hidden = !more;
    $('library-empty').hidden = libraryState.items.length > 0;
    $('library-empty').textContent = libraryState.q || libraryState.type !== 'all'
      ? 'No files match this filter'
      : 'No files created by agents yet';
  } finally {
    if (request === libraryRequest) $('library-more').disabled = false;
  }
}

async function goLibrary() {
  history.replaceState(null, '', '#library');
  exitSplit();
  closePanel();
  activePane.showHome(null);
  showPage('library');
  $('library').scrollTop = 0;
  if (innerWidth <= 860) document.body.classList.remove('nav-open');
  drawLibraryTypes();
  ensureStream();
  await loadChats();
  if ($('library').hidden) return;
  await loadLibrary(true);
}
$('open-library').addEventListener('click', guard(goLibrary));
$('library-more').addEventListener('click', guard(() => loadLibrary(false)));
$('library-search').addEventListener('input', () => {
  libraryState.q = $('library-search').value;
  clearTimeout(librarySearchTimer);
  librarySearchTimer = setTimeout(guard(() => loadLibrary(true)), 160);
});
$('library-search').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  clearTimeout(librarySearchTimer);
  libraryState.q = $('library-search').value;
  guard(() => loadLibrary(true))();
});

/* The files, diff and tasks panel */

let shown = { folder: '', file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: false };
let picking = false;
let pickTimer = 0;
let previewFrame = null;
let previewAbort = null;

function cancelPreview() {
  if (previewAbort) {
    previewAbort.abort();
    previewAbort = null;
  }
}
function stopPicking(notifyFrame = true) {
  picking = false;
  clearTimeout(pickTimer);
  pickTimer = 0;
  $('panel-pick').setAttribute('aria-pressed', 'false');
  if (notifyFrame && previewFrame?.contentWindow) {
    previewFrame.contentWindow.postMessage({ type: 'protheon-pick', active: false }, '*');
  }
}
window.addEventListener('message', (event) => {
  if (!picking || !previewFrame || event.source !== previewFrame.contentWindow) return;
  const msg = event.data;
  if (msg?.type === 'protheon-pick-ready') {
    clearTimeout(pickTimer);
    pickTimer = 0;
    return;
  }
  if (msg?.type === 'protheon-pick-cancel') {
    stopPicking(false);
    return;
  }
  const clean = sanitizePicked(msg);
  if (!clean || !shown.file) return;
  stopPicking(false);
  (panelPane ?? activePane)?.setPicked(shown.file, clean);
});

function closePanel() {
  stopPicking(true);
  cancelPreview();
  previewFrame = null;
  panelPane = null;
  $('panel').hidden = true;
  $('desk').classList.remove('panel-overlay');
  $('toggle-files').setAttribute('aria-expanded', 'false');
  for (const p of panes) p.setPanelExpanded(false, false);
  shown = { folder: '', file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: false };
}
function showPanel(title, pane) {
  panelPane = pane ?? activePane;
  $('panel').hidden = false;
  $('desk').classList.toggle('panel-overlay', panes.length === 2 && $('desk').clientWidth < 1260);
  $('toggle-files').setAttribute('aria-expanded', String(!shown.tasks));
  for (const p of panes) p.setPanelExpanded(p === panelPane && !shown.tasks, p === panelPane && shown.tasks);
  $('panel-title').textContent = title;
  $('panel-title').title = title;
  $('panel-back').hidden = shown.tasks || (!shown.folder && shown.file === null);
  $('panel-view').hidden = shown.tasks || !shown.runId;
  $('panel-changes').setAttribute('aria-pressed', shown.view === 'changes');
  $('panel-file').setAttribute('aria-pressed', shown.view === 'file');
  $('panel-file').disabled = !shown.fileExists;
  $('panel-reveal').hidden = shown.tasks || !native || (shown.view === 'changes' && !shown.fileExists);
  const htmlPreview = !shown.tasks && shown.view !== 'changes' && !shown.code && native && shown.file !== null && /\.html?$/i.test(shown.file);
  $('panel-pick').hidden = !htmlPreview;
  if (!htmlPreview) stopPicking(false);
  $('panel-code').hidden = shown.tasks || shown.view === 'changes' || shown.file === null || !/\.(md|html?)$/i.test(shown.file) || !canPreview(shown.file);
  $('panel-code').setAttribute('aria-pressed', shown.code);
}

const taskGroupOrder = [
  ['waiting', 'Waiting on you'],
  ['ready', 'Ready for review'],
  ['working', 'Working'],
  ['queued', 'Queued'],
  ['closed', 'Closed'],
];
function drawTasksPanel(pane = panelPane ?? activePane) {
  const cur = pane?.getCurrent();
  shown = { folder: '', file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: true };
  showPanel('Project tasks', pane);
  const tasks = cur?.tasks ?? [];
  const sections = taskGroupOrder.flatMap(([key, label]) => {
    const items = tasks.filter((task) => task.group === key);
    if (!items.length) return [];
    return [element('section', { className: 'task-group' },
      element('h3', { textContent: `${label} (${items.length})` }),
      element('ul', { className: 'task-list' }, ...items.map((task) => {
        const copyLabel = task.copyStatus === 'open' ? 'In copy'
          : task.copyStatus === 'copying' ? 'Copying…'
          : task.copyStatus === 'accepting' ? 'Accepting…'
          : task.copyStatus === 'fallback' ? 'Real folder'
          : task.copyStatus === 'missing' ? 'Copy missing'
          : task.copyStatus === 'accepted' ? 'Accepted'
          : task.copyStatus === 'discarded' ? 'Discarded' : '';
        const waitingText = task.waitingFor?.length ? `Waiting for ${task.waitingFor.map((w) => w.title).join(', ')}` : '';
        const meta = [
          task.lastRun && (names[task.lastRun.agent] ?? task.lastRun.agent),
          copyLabel,
          task.filesChanged ? `${task.filesChanged} ${task.filesChanged === 1 ? 'file' : 'files'}` : '',
          task.queuedCount ? `${task.queuedCount} queued` : '',
        ].filter(Boolean).join(' · ');
        const open = element('button', { type: 'button', className: 'task-open' },
          element('span', { textContent: task.title }),
          element('small', { textContent: meta }),
          ...(waitingText ? [element('small', { className: 'task-wait', textContent: waitingText })] : []),
          ...(task.copyReason ? [element('small', { className: 'task-reason', textContent: task.copyReason })] : []));
        open.addEventListener('click', guard(() => openChat(task.id, pane)));
        const toggle = element('button', { type: 'button', className: 'quiet', textContent: task.closedAt ? 'Reopen' : 'Close', disabled: readOnly });
        toggle.addEventListener('click', guard(async () => {
          const coordId = cur.chat.id;
          await api('PATCH', `chats/${task.id}`, { closed: !task.closedAt });
          if (pane.getChatId() === coordId) await pane.reload();
        }));
        return element('li', {}, open, toggle);
      })))];
  });
  $('panel-body').replaceChildren(...(sections.length ? sections : [element('p', { className: 'notice', textContent: 'No sub-tasks yet' })]));
}

async function openFolder(folder, pane = panelPane ?? activePane) {
  cancelPreview();
  const cur = pane?.getCurrent();
  if (!cur) return;
  const { id, workspace } = cur.chat;
  const { entries, more } = await api('GET', `chats/${id}/files?path=${encode(folder)}`);
  if (pane.getChatId() !== id) return;
  shown = { folder, file: null, code: false, runId: null, view: 'file', fileExists: true, tasks: false };
  showPanel(folder.split('/').at(-1) || (ownFolder(workspace) ? 'Files of this chat' : workspace.split('/').at(-1)), pane);
  $('panel-body').replaceChildren(element('ul', { className: 'entries' }, ...entries.map((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    const size = entry.size === null ? '' : entry.size < 1024 ? `${entry.size} B` : entry.size < 1_048_576 ? `${Math.round(entry.size / 1024)} KB` : `${(entry.size / 1_048_576).toFixed(1)} MB`;
    const button = element('button', { type: 'button', className: entry.folder ? 'folder' : '' }, element('span', { textContent: entry.name }), element('small', { textContent: size }));
    button.addEventListener('click', guard(() => (entry.folder ? openFolder(path, pane) : openFile(path, false, null, pane))));
    return element('li', {}, button);
  })));
  if (!entries.length) $('panel-body').append(element('p', { className: 'notice', textContent: 'This folder is empty' }));
  if (more) $('panel-body').append(element('p', { className: 'notice', textContent: `${more} more. Open the folder in Finder to see them.` }));
}

async function openFile(path, code = false, runId = null, pane = panelPane ?? activePane) {
  cancelPreview();
  const cur = pane?.getCurrent();
  if (!cur) return;
  const { id } = cur.chat;
  const url = `chats/${id}/file?path=${encode(path)}`;
  let nodes;
  previewFrame = null;
  stopPicking(false);
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) nodes = [element('img', { src: `/api/${url}`, alt: path })];
  else if (!code && native && /\.html?$/i.test(path)) {
    const frame = element('iframe', { title: `Preview of ${path}` });
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = `/api/chats/${id}/preview?path=${encode(path)}`;
    previewFrame = frame;
    nodes = [frame];
  } else if (/\.pdf$/i.test(path)) {
    if (!native) {
      nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
    } else {
      const previewUrl = `/api/chats/${id}/preview?path=${encode(path)}&v=${Date.now()}`;
      const head = await fetch(previewUrl, { method: 'HEAD' });
      if (head.ok) {
        const frame = element('iframe', { title: `Preview of ${path}`, src: previewUrl });
        nodes = [frame];
      } else if (head.status === 413) {
        nodes = [element('p', { className: 'notice', textContent: 'This file is too large to show here. Open it in Finder' })];
      } else if (head.status === 415) {
        nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
      } else {
        throw new Error("This file can't be opened. It may have been moved or deleted");
      }
    }
  } else if (/\.(docx|xlsx|pptx)$/i.test(path)) {
    if (!native) {
      nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
    } else {
      shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code, runId, view: 'file', fileExists: true, tasks: false };
      showPanel(path.split('/').at(-1), pane);
      $('panel-body').replaceChildren(element('p', { className: 'notice', textContent: 'Preparing a preview' }));
      const controller = new AbortController();
      previewAbort = controller;
      const previewUrl = `/api/chats/${id}/preview?path=${encode(path)}&v=${Date.now()}`;
      let head;
      try {
        head = await fetch(previewUrl, { method: 'HEAD', signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      } finally {
        if (previewAbort === controller) previewAbort = null;
      }
      if (pane.getChatId() !== id || shown.file !== path) return;
      if (head.ok) {
        const frame = element('iframe', { title: `Preview of ${path}`, src: previewUrl });
        frame.setAttribute('sandbox', '');
        nodes = [
          element('p', { className: 'notice', textContent: 'This is a preview. Open the file in Finder to see it exactly.' }),
          frame,
        ];
      } else if (head.status === 413) {
        nodes = [element('p', { className: 'notice', textContent: 'This file is too large to show here. Open it in Finder' })];
      } else {
        nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
      }
    }
  } else {
    const { text } = await api('GET', url);
    if (text === null) nodes = [element('p', { className: 'notice', textContent: "This kind of file can't be shown here. Open it in Finder." })];
    else if (!code && /\.md$/i.test(path)) nodes = [element('div', { className: 'paper' }, ...textNodes(text))];
    else nodes = [element('div', { className: 'code' }, element('header', {}, element('span', { textContent: `${text.split('\n').length} lines` }), copyButton(() => text)), element('pre', { textContent: text, tabIndex: 0 }))];
  }
  if (pane.getChatId() !== id) return;
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code, runId, view: 'file', fileExists: true, tasks: false };
  showPanel(path.split('/').at(-1), pane);
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

async function fileExistsNow(chatId, path) {
  const parts = path.split('/');
  const name = parts.pop();
  try {
    const { entries, more } = await api('GET', `chats/${chatId}/files?path=${encode(parts.join('/'))}`);
    return more > 0 || entries.some((entry) => !entry.folder && entry.name === name);
  } catch {
    return false;
  }
}

function diffNodes({ kind, lines, more }) {
  if (kind === 'binary') return [element('p', { className: 'notice', textContent: "This kind of file can't be compared" })];
  if (kind === 'large') return [element('p', { className: 'notice', textContent: 'This file is too large to compare here' })];
  if (kind === 'mode') return [element('p', { className: 'notice', textContent: "Only the file's permissions changed" })];
  if (!lines.length) return [element('p', { className: 'notice', textContent: 'No line changes' })];
  const block = element('div', { className: 'diff', role: 'region', ariaLabel: 'Changed lines', tabIndex: 0 }, ...lines.map((line) => {
    if (line.type === 'gap') return element('div', { className: 'diff-gap', textContent: line.text });
    const mark = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
    return element('div', { className: `diff-line ${line.type}` },
      element('span', { className: 'diff-num', textContent: line.old === null ? '' : String(line.old) }),
      element('span', { className: 'diff-num', textContent: line.new === null ? '' : String(line.new) }),
      element('span', { className: 'diff-mark', textContent: mark }),
      element('code', { className: 'diff-text', textContent: line.text }));
  }));
  return more ? [block, element('p', { className: 'notice diff-more', textContent: `${more.toLocaleString('en')} more ${more === 1 ? 'line' : 'lines'} not shown` })] : [block];
}

async function openDiff(runId, path, pane = panelPane ?? activePane) {
  const cur = pane?.getCurrent();
  if (!cur) return;
  const { id } = cur.chat;
  const [result, fileExists] = await Promise.all([
    api('GET', `runs/${runId}/diff?path=${encode(path)}`).catch((error) => {
      if (error.code === 'not_found') return { missing: error.message };
      throw error;
    }),
    fileExistsNow(id, path),
  ]);
  if (pane.getChatId() !== id) return;
  const nodes = result.missing ? [element('p', { className: 'notice', textContent: result.missing })] : diffNodes(result);
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code: false, runId, view: 'changes', fileExists, tasks: false };
  showPanel(path.split('/').at(-1), pane);
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

async function openCopyDiff(chatId, path, pane = panelPane ?? activePane) {
  const result = await api('GET', `chats/${chatId}/copy-diff?path=${encode(path)}`).catch((error) => {
    if (error.code === 'not_found' || error.code === 'copy_missing') return { missing: error.message };
    throw error;
  });
  if (pane.getChatId() !== chatId) return;
  const nodes = result.missing ? [element('p', { className: 'notice', textContent: result.missing })] : diffNodes(result);
  shown = { folder: path.split('/').slice(0, -1).join('/'), file: path, code: false, runId: null, view: 'changes', fileExists: false, tasks: false };
  showPanel(path.split('/').at(-1), pane);
  $('panel-body').replaceChildren(...nodes);
  $('panel-body').scrollTop = 0;
}

const refreshPanel = async () => (
  shown.tasks ? drawTasksPanel(panelPane)
    : shown.file === null ? openFolder(shown.folder, panelPane)
    : shown.view === 'changes' && shown.runId ? openDiff(shown.runId, shown.file, panelPane)
    : openFile(shown.file, shown.code, shown.runId, panelPane)
);
$('panel-close').addEventListener('click', closePanel);
$('panel-back').addEventListener('click', guard(() => openFolder(shown.file === null ? shown.folder.split('/').slice(0, -1).join('/') : shown.folder, panelPane)));
$('panel-changes').addEventListener('click', guard(() => shown.runId && shown.file && openDiff(shown.runId, shown.file, panelPane)));
$('panel-file').addEventListener('click', guard(() => shown.file && openFile(shown.file, false, shown.runId, panelPane)));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && picking && !event.defaultPrevented) { event.preventDefault(); stopPicking(); }
});
$('panel-pick').addEventListener('click', () => {
  if (!previewFrame?.contentWindow) return;
  if (picking) return stopPicking(true);
  picking = true;
  $('panel-pick').setAttribute('aria-pressed', 'true');
  previewFrame.contentWindow.postMessage({ type: 'protheon-pick', active: true }, '*');
  clearTimeout(pickTimer);
  pickTimer = setTimeout(() => {
    if (!picking) return;
    stopPicking(false);
    showProblem("This page doesn't allow picking");
  }, 1000);
});
$('panel-code').addEventListener('click', guard(() => openFile(shown.file, !shown.code, shown.runId, panelPane)));
$('panel-reveal').addEventListener('click', guard(() => {
  const cur = (panelPane ?? activePane)?.getCurrent();
  if (!cur) return;
  native.postMessage({ do: 'reveal', path: [cur.chat.workspace, shown.file ?? shown.folder].filter(Boolean).join('/') });
}));

/* Folders, dialogs and projects */

const readPath = (id) => $(id).value.trim().replace(/^(['"])(.*)\1$/, '$2');

let saveDialog = null;
function ask(heading, field, value, save) {
  saveDialog = save;
  $('dialog-title').textContent = heading;
  $('title-field').hidden = field !== 'title';
  $('workspace-field').hidden = field !== 'workspace';
  $('project-field').hidden = field !== 'project';
  const input = $(`chat-${field}`);
  input.value = value;
  $('dialog-problem').textContent = '';
  $('chat-dialog').showModal();
  if (field === 'project') input.focus();
  else input.select();
}
$('dialog-cancel').addEventListener('click', () => $('chat-dialog').close());
$('chat-dialog').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('chat-dialog').querySelector('[type=submit]');
  submit.disabled = true;
  try {
    await saveDialog(!$('title-field').hidden ? $('chat-title').value : !$('project-field').hidden ? $('chat-project').value : readPath('chat-workspace'));
    $('chat-dialog').close();
  } catch (error) {
    $('dialog-problem').textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

for (const button of document.querySelectorAll('[data-pick]')) {
  button.hidden = !native;
  button.addEventListener('click', async () => {
    const path = await native.postMessage({ do: 'pickFolder' });
    if (path) $(button.dataset.pick).value = path;
  });
}

window.addEventListener('samut-folder', guard(async ({ detail }) => {
  if (readOnly || document.querySelector('dialog[open]')) return;
  if (activePane.getCurrent() || activePane.getDraft().project || !$('work').hidden || !$('library').hidden) await goHome();
  await activePane.setFolder(detail);
  activePane.focus();
}));
window.addEventListener('samut-chat', guard(({ detail }) => openChat(detail)));
$('new-chat').addEventListener('click', guard(() => goHome()));

let editing = null;
let links = [];
let cloning = null;
let wake = () => {};
const repository = () => $('project-repository').value.trim();
function drawLinks() {
  $('project-links').replaceChildren(...links.map((link) => {
    const work = element('input', { type: 'checkbox', checked: Boolean(link.work && !repository()), disabled: Boolean(repository()), ariaLabel: `Agents work here: ${link.path}` });
    work.addEventListener('change', () => {
      for (const other of links) other.work = other === link && work.checked;
      for (const box of $('project-links').querySelectorAll('input')) if (box !== work) box.checked = false;
    });
    const remove = element('button', { type: 'button', textContent: '×', ariaLabel: `Remove ${link.path}` });
    remove.addEventListener('click', () => {
      links = links.filter((other) => other !== link);
      drawLinks();
      $('project-link').focus();
    });
    return element('li', {}, element('span', {}, link.path, ...(link.missing ? [element('small', { textContent: 'Not found. It may have been moved or renamed' })] : [])), element('label', { className: 'check' }, work, 'Agents work here'), remove);
  }));
}
function addLink(path = readPath('project-link')) {
  if (path && !links.some((link) => link.path === path)) links.push({ path });
  $('project-link').value = '';
  drawLinks();
}
$('project-repository').addEventListener('input', drawLinks);
$('add-link').addEventListener('click', () => addLink());
$('project-link').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  addLink();
});
$('pick-link').hidden = !native;
$('pick-link').addEventListener('click', async () => {
  try {
    const path = await native.postMessage({ do: 'pickLink' });
    if (path) addLink(path);
  } catch {
    $('project-problem').textContent = 'Install Protheon.app again to choose here, or paste the full path';
  }
});
async function cloned(id) {
  cloning = id;
  $('project-cancel').disabled = false;
  $('project-busy').textContent = 'Copying the repository. A large one can take minutes.';
  try {
    while (cloning === id) {
      const { state, message, project } = await api('GET', `clones/${id}`);
      if (state === 'failed') throw new Error(message);
      if (state === 'done') return project;
      await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 700); });
    }
    return null;
  } finally {
    if (cloning === id) cloning = null;
    $('project-busy').textContent = '';
  }
}
$('project-dialog').addEventListener('close', guard(async () => {
  const id = cloning;
  cloning = null;
  wake();
  if (id) await api('DELETE', `clones/${id}`);
}));
function editProject(project) {
  editing = project;
  $('project-title').textContent = project ? 'Edit project' : 'New project';
  $('project-name').value = project?.name ?? '';
  $('project-instructions').value = project?.instructions ?? '';
  $('project-memory').value = project?.memory ?? '';
  $('repository-field').hidden = Boolean(project);
  $('project-repository').value = '';
  $('project-link').value = '';
  links = (project?.links ?? []).filter(({ path }) => path !== project.workspace);
  if (project && !ownFolder(project.workspace)) links.unshift({ path: project.workspace, work: true });
  drawLinks();
  $('project-agent').value = project?.agent ?? '';
  $('project-autostart').checked = project ? project.autoStart !== false : true;
  $('project-max-parallel').value = String(project?.maxParallel ?? 2);
  $('project-delete').hidden = !project;
  $('project-problem').textContent = '';
  $('project-dialog').showModal();
}
async function changeProject(action) {
  const buttons = $('project-dialog').querySelectorAll('.actions button');
  buttons.forEach((button) => { button.disabled = true; });
  try {
    await action();
    $('project-dialog').close();
  } catch (error) {
    $('project-problem').textContent = error.message;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}
$('project-cancel').addEventListener('click', () => $('project-dialog').close());
$('project-dialog').addEventListener('submit', (event) => {
  event.preventDefault();
  void changeProject(async () => {
    addLink();
    const folder = repository() ? undefined : links.find(({ work }) => work);
    const saved = await api(editing ? 'PATCH' : 'POST', editing ? `projects/${editing.id}` : 'projects', {
      name: $('project-name').value, instructions: $('project-instructions').value, memory: $('project-memory').value, agent: $('project-agent').value,
      autoStart: $('project-autostart').checked,
      maxParallel: Number($('project-max-parallel').value),
      workspace: folder?.path ?? (editing && ownFolder(editing.workspace) ? undefined : ''),
      repository: editing ? undefined : repository(), links: links.filter((link) => link !== folder).map(({ path }) => path),
    });
    const project = saved.project ?? await cloned(saved.cloneId);
    if (!project) return;
    if (!editing || (!activePane.getCurrent() && activePane.getDraft().project === project.id)) return goHome(project);
    await loadChats();
    for (const p of panes) p.draw();
  });
});
$('project-delete').addEventListener('click', () => {
  if (!confirm(`Delete the project “${editing.name}” and its instructions? Its chats and the files in its folder stay.`)) return;
  void changeProject(async () => {
    try {
      await api('DELETE', `projects/${editing.id}`);
    } catch (error) {
      if (error.code !== 'unaccepted_work') throw error;
      if (!confirm(`${error.message}\n\nDelete project anyway?`)) return;
      await api('DELETE', `projects/${editing.id}?force=1`);
    }
    if (activePane.getCurrent()) await activePane.reload();
    else await goHome();
  });
});

let activeConfirm = null;
function closeConfirm() {
  if (!activeConfirm) return;
  const { node, cleanup, resolve } = activeConfirm;
  activeConfirm = null;
  cleanup();
  node.remove();
  resolve(false);
}

/** Anchored frosted-glass confirmation popover placed directly below (or above) `anchor`. */
function confirmAt(anchor, { title, body, confirmLabel = 'Delete', danger = true }) {
  closeConfirm();
  return new Promise((resolve) => {
    const cancelBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
    const okBtn = element('button', { type: 'button', className: danger ? 'confirm-danger' : 'primary', textContent: confirmLabel });
    const node = element('div', { className: 'confirm-pop', role: 'alertdialog', ariaLabel: title },
      element('p', { className: 'confirm-pop-title', textContent: title }),
      ...(body ? [element('p', { className: 'confirm-pop-body', textContent: body })] : []),
      element('div', { className: 'confirm-pop-actions' }, cancelBtn, okBtn));
    node.setAttribute('popover', 'manual');
    document.body.append(node);

    const finish = (value) => {
      if (!activeConfirm || activeConfirm.node !== node) return;
      activeConfirm = null;
      cleanup();
      node.classList.remove('open');
      setTimeout(() => node.remove(), 180);
      resolve(value);
    };
    const onPointerDown = (event) => {
      if (!node.contains(event.target) && !anchor?.contains(event.target)) finish(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    };
    const onMove = () => finish(false);
    const onScroll = (event) => {
      if (event.target === document || event.target === $('chats')) finish(false);
    };
    const cleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onScroll, true);
    };
    activeConfirm = { node, cleanup, resolve };

    cancelBtn.addEventListener('click', () => finish(false));
    okBtn.addEventListener('click', () => finish(true));
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onScroll, true);

    if (typeof node.showPopover === 'function') node.showPopover();
    const rect = anchor?.getBoundingClientRect?.() ?? new DOMRect(window.innerWidth / 2, window.innerHeight / 2, 0, 0);
    const popRect = node.getBoundingClientRect();
    const margin = 10;
    const fitsBelow = rect.bottom + 8 + popRect.height <= window.innerHeight - margin;
    const top = fitsBelow ? rect.bottom + 8 : Math.max(margin, rect.top - popRect.height - 8);
    const rawLeft = rect.left + rect.width / 2 - 44;
    const left = Math.max(margin, Math.min(rawLeft, window.innerWidth - popRect.width - margin));
    const arrowX = Math.max(18, Math.min(popRect.width - 18, rect.left + rect.width / 2 - left));
    node.classList.toggle('above', !fitsBelow);
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
    node.style.setProperty('--arrow-x', `${arrowX}px`);
    requestAnimationFrame(() => {
      node.classList.add('open');
      cancelBtn.focus();
    });
  });
}

async function deleteChat({ id, title, projectId }, anchor = null) {
  const trigger = anchor?.isConnected ? anchor : activePane?.root?.querySelector?.('[data-role="menu"]') ?? null;
  const ok = await confirmAt(trigger, {
    title: `Delete “${title}”?`,
    body: 'Its chat history will be removed. Files in its folder stay.',
    confirmLabel: 'Delete',
  });
  if (!ok) return;
  try {
    await api('DELETE', `chats/${id}`);
  } catch (error) {
    if (error.code !== 'unaccepted_work') throw error;
    const forced = await confirmAt(trigger, {
      title: 'Delete and discard copy?',
      body: error.message,
      confirmLabel: 'Delete anyway',
    });
    if (!forced) return;
    await api('DELETE', `chats/${id}?force=1`);
  }
  showToast('Chat deleted');
  const owner = panes.find((p) => p.getChatId() === id);
  if (owner && panes.length === 2) await closePane(owner);
  else if (owner) await goHome(projectOf({ projectId }));
  else {
    await loadChats();
    if (!$('library').hidden) await refreshLibrary();
  }
}

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'p' && $('desk').dataset.page !== 'chat') {
    event.preventDefault();
  }
});

/* Drag and drop files into the hovered or active pane */

const SKIP_FOLDER_PARTS = new Set(['node_modules', '__pycache__']);
const skippedPart = (name) => !name || name.startsWith('.') || SKIP_FOLDER_PARTS.has(name.toLowerCase());
async function readAllEntries(reader) {
  const all = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return all;
    all.push(...batch);
  }
}
async function collectFolderEntry(rootEntry) {
  const entries = [];
  let skipped = 0;
  async function walk(entry, prefix) {
    const children = await readAllEntries(entry.createReader());
    for (const child of children) {
      if (skippedPart(child.name)) { skipped++; continue; }
      const path = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isDirectory) await walk(child, path);
      else if (child.isFile) {
        const file = await new Promise((resolve, reject) => child.file(resolve, reject));
        entries.push({ path, file });
      }
    }
  }
  await walk(rootEntry, '');
  return { _folder: true, name: rootEntry.name, files: entries.length, _entries: entries, skipped };
}
const dragsFiles = (event) => event.dataTransfer.types.includes('Files');
document.addEventListener('dragover', (event) => {
  if (!dragsFiles(event)) return;
  event.preventDefault();
  document.body.classList.add('dropping');
  for (const p of panes) p.root.classList.toggle('drop-target', p.root.contains(event.target));
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) {
    document.body.classList.remove('dropping');
    for (const p of panes) p.root.classList.remove('drop-target');
  }
});
document.addEventListener('drop', guard(async (event) => {
  if (!dragsFiles(event)) return;
  event.preventDefault();
  document.body.classList.remove('dropping');
  for (const p of panes) p.root.classList.remove('drop-target');
  const targetPane = panes.find((p) => p.root.contains(event.target)) ?? activePane;
  if (!targetPane) return;
  const items = [...event.dataTransfer.items];
  const entries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.some((entry) => entry.isDirectory)) {
    const collected = [];
    let skipped = 0;
    for (const entry of entries) {
      if (entry.isDirectory) {
        const folder = await collectFolderEntry(entry);
        skipped += folder.skipped;
        collected.push(folder);
      } else if (entry.isFile) {
        collected.push(await new Promise((resolve, reject) => entry.file(resolve, reject)));
      }
    }
    await targetPane.attachFiles(collected);
    return targetPane.sayLeftOut(skipped);
  }
  await targetPane.attachFiles([...event.dataTransfer.files]);
}));

document.addEventListener('visibilitychange', guard(async () => {
  if (document.hidden) closeStream();
  else {
    const openPanes = panes.filter((p) => p.getChatId());
    if (openPanes.length) {
      await Promise.all(openPanes.map((p) => p.reload()));
    } else {
      await loadChats();
      ensureStream();
      if (!$('library').hidden) await refreshLibrary();
    }
  }
}));

/* Search and the side bar */

const narrow = matchMedia('(max-width: 860px)');
$('open-search').addEventListener('click', () => {
  if (narrow.matches) document.body.classList.add('nav-open');
  else if (document.body.classList.contains('nav-closed')) document.body.classList.add('nav-peek');
  $('search').hidden = false;
  $('open-search').hidden = true;
  $('search').focus();
});
const closeSearch = guard(async () => {
  const searched = $('search').value;
  $('search').value = '';
  $('search').hidden = true;
  $('open-search').hidden = false;
  if (searched) await loadChats();
  setTimeout(() => { if (!$('nav').matches(':hover, :focus-within')) document.body.classList.remove('nav-peek'); });
});
let typing;
$('search').addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(guard(loadChats), 150);
});
$('search').addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSearch(); });
$('search').addEventListener('blur', () => { if (!$('search').value) closeSearch(); });
function toggleNav() {
  document.body.classList.remove('nav-peek');
  document.body.classList.toggle(narrow.matches ? 'nav-open' : 'nav-closed');
  if (!narrow.matches) guardQuietly(() => api('PATCH', 'settings', { sidebar: document.body.classList.contains('nav-closed') ? 'closed' : 'open' }))();
}
let hiding;
for (const id of ['edge', 'nav']) {
  $(id).addEventListener('pointerenter', (event) => {
    clearTimeout(hiding);
    if (id === 'edge' && event.pointerType === 'mouse' && !event.buttons) document.body.classList.add('nav-peek');
  });
  $(id).addEventListener('pointerleave', () => { hiding = setTimeout(() => { if ($('search').hidden) document.body.classList.remove('nav-peek'); }, 220); });
}
$('desk').addEventListener('pointerdown', () => {
  document.body.classList.remove('nav-open');
  if (document.body.classList.contains('nav-peek') && !$('search').hidden) closeSearch();
});
$('toggle-nav').addEventListener('click', toggleNav);
document.addEventListener('keydown', (event) => {
  if (native || !event.metaKey || event.ctrlKey || event.shiftKey || document.querySelector('dialog[open]')) return;
  const button = { k: 'open-search', f: 'open-find', j: 'toggle-files', '\\': 'toggle-nav' }[event.key];
  if (!button) return;
  event.preventDefault();
  $(button).click();
});

/* Quota, devices and settings */

async function loadModels() {
  models = await api('GET', 'models');
  drawDefaultModels();
  for (const p of panes) p.syncModels();
}
let quotaReadAt = 0;
async function showQuota() {
  quotaReadAt = Date.now();
  quotas = await api('GET', 'quota');
  for (const p of panes) p.syncQuota();
  $('quota').replaceChildren(...agents.filter((item) => item.available || item.checking).map(({ name, checking }) => {
    if (checking) return element('section', { className: name }, element('h2', { textContent: names[name] }), element('p', { textContent: 'Checking…' }));
    const windows = quotas[name]?.windows ?? [];
    return element('section', { className: name }, element('h2', { textContent: names[name] }),
      ...windows.map(({ minutes, usedPercent, resetsAt }) => {
        const percent = Math.round(usedPercent);
        const meter = element('meter', { min: 0, max: 100, value: percent, ariaLabel: `${percent}% used` });
        return element('p', { title: resetsAt ? `Resets ${when(resetsAt)}` : '' },
          element('span', { textContent: span(minutes) }),
          meter,
          element('span', { className: percent >= 80 ? 'pct high' : 'pct', textContent: `${percent}%` }),
          ...(resetsAt ? [element('small', { className: 'reset' }, element('span', { className: 'unseen', textContent: 'Resets ' }), resetLabel(resetsAt))] : []));
      }),
      ...(windows.length ? [] : [element('p', { textContent: 'Usage unknown' })]));
  }));
}

let shownLease = '';
function showLease(lease) {
  if (JSON.stringify(lease) === shownLease) return;
  shownLease = JSON.stringify(lease);
  readOnly = lease.state === 'locked' || lease.state === 'choose';
  const action = (label, path, body, question) => {
    const button = element('button', { type: 'button', textContent: label });
    button.addEventListener('click', guard(async () => {
      if (question && !confirm(question)) return;
      button.disabled = true;
      try {
        await api('POST', path, body);
        location.reload();
      } finally {
        button.disabled = false;
      }
    }));
    return button;
  };
  let text = '';
  let actions = [];
  if (lease.state === 'locked' && lease.released) {
    text = `Protheon was last used on ${lease.deviceName}, ${when(lease.lastSeen)}, and is closed there.`;
    actions = [action('Use it here', 'lease/takeover', {})];
  } else if (lease.state === 'locked') {
    text = `Protheon is in use on ${lease.deviceName}, last seen ${when(lease.lastSeen)}. You can only read here for now.`;
    actions = [action('Move it here', 'lease/takeover', {}, `The latest work from ${lease.deviceName} may not have arrived yet. If you move now, it may be missing here. Move anyway?`)];
  } else if (lease.state === 'choose') {
    const { type, deviceName, createdAt, backupId } = lease.choice;
    text = {
      restore: `There are newer chats from ${deviceName}, ${when(createdAt)}.`,
      conflict: `This computer and ${deviceName} both have new chats that the other lacks. Choose which set to use. The other is kept as a file.`,
      unreadable: `The latest backup, ${when(createdAt)}, can't be opened. It may still be downloading. Wait and try again, or go on with the chats here.`,
    }[type];
    actions = [
      action(type === 'unreadable' ? 'Try again' : `Use the chats from ${deviceName}`, 'backups/restore', { backupId }),
      action('Use the chats here', 'lease/keep', {}),
    ];
  } else if (lease.state === 'offline') text = "The backup folder can't be opened. You can go on, but Protheon can't tell whether another computer is in use.";
  $('lease').hidden = !text;
  $('lease-text').textContent = text;
  $('lease-actions').replaceChildren(...actions);
  for (const p of panes) p.setReadOnly();
}
setInterval(guardQuietly(async () => { if (!document.hidden && !$('app').hidden) showLease((await api('GET', 'status')).lease); }), 15_000);
const refreshQuota = guardQuietly(async () => { if (!document.hidden && !$('app').hidden && Date.now() - quotaReadAt > 110_000) await showQuota(); });
setInterval(refreshQuota, 120_000);
document.addEventListener('visibilitychange', refreshQuota);

let theme = 'light';
const dusk = matchMedia('(prefers-color-scheme: dark)');
function setTheme(value = theme) {
  theme = value;
  const now = theme === 'auto' ? (dusk.matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = now;
  for (const input of $('theme').querySelectorAll('input')) input.checked = input.value === theme;
  water?.theme(now === 'dark');
}
dusk.addEventListener('change', () => setTheme());
$('theme').addEventListener('change', guard(async (event) => setTheme((await api('PATCH', 'settings', { theme: event.target.value })).theme)));

function setFigure(value) {
  const old = codexFigure;
  codexFigure = value === 'grass' ? 'grass' : 'codex';
  for (const input of $('figure').querySelectorAll('input')) input.checked = input.value === value;
  if (old === codexFigure) return;
  for (const node of document.querySelectorAll(`.figure[data-name=${old}]`)) {
    const next = figures?.(codexFigure, node.dataset.busy === 'true');
    if (next) node.replaceWith(Object.assign(next, { className: node.className, title: node.title }));
  }
}
$('figure').addEventListener('change', guard(async (event) => setFigure((await api('PATCH', 'settings', { figure: event.target.value })).figure)));

function setQuotaMode(value) {
  const mode = ['manual', 'switch', 'resume'].includes(value) ? value : 'manual';
  for (const input of $('quota-mode').querySelectorAll('input')) input.checked = input.value === mode;
}
$('quota-mode').addEventListener('change', guard(async (event) => {
  setQuotaMode((await api('PATCH', 'settings', { quotaMode: event.target.value })).quotaMode);
  showToast('Quota mode saved');
}));

function setDefaultModels(value) {
  if (!value) return;
  defaultModels = value;
  drawDefaultModels();
  for (const p of panes) p.syncDefaultModels();
}
function drawDefaultModels() {
  const box = $('default-models');
  if (!box) return;
  box.replaceChildren(...defaultModelScopes.map(([scope, title]) => {
    const group = element('fieldset', { className: 'default-model-scope' }, element('legend', { textContent: title }));
    for (const agentName of ['claude', 'codex', 'gemini']) {
      const offered = (models[agentName] ?? []).filter((item) => !item.locked);
      const saved = defaultModels?.[scope]?.[agentName] ?? '';
      const selectId = `default-model-${scope}-${agentName}`;
      const select = element('select', { id: selectId });
      select.append(new Option('Auto', ''));
      for (const item of offered) select.append(new Option(nameOf(item), item.id));
      if (saved && !offered.some((item) => item.id === saved)) {
        select.append(new Option(offered.length ? `${saved} (unavailable — using Auto)` : saved, saved));
      }
      select.value = saved;
      select.addEventListener('change', inSettings(async () => {
        const res = await api('PATCH', 'settings', { defaultModels: { [scope]: { [agentName]: select.value || null } } });
        setDefaultModels(res.defaultModels);
        showToast('Default model saved');
      }));
      group.append(element('label', { className: 'default-model-row', htmlFor: selectId },
        element('span', { textContent: names[agentName] }), select));
    }
    return group;
  }));
}

function showSettings(settings) {
  if (settings.defaultModels) setDefaultModels(settings.defaultModels);
  $('backup-folder').value = settings.backupFolder ?? '';
  $('daily').checked = settings.dailyBackup;
  $('backup-now').disabled = !settings.backupFolder;
  $('settings-problem').textContent = settings.problem ?? '';
  $('backups').replaceChildren(...settings.backups.map(({ id, createdAt }) => {
    const button = element('button', { type: 'button', textContent: 'Restore' });
    const time = when(createdAt);
    button.addEventListener('click', inSettings(async () => {
      if (!confirm(`Replace every chat on this computer with the backup from ${time}? Protheon keeps the current chats as a file first.`)) return;
      await api('POST', 'backups/restore', { backupId: id });
      location.reload();
    }));
    return element('li', {}, time, button);
  }));
  if (!settings.backups.length) $('backups').append(element('li', { textContent: 'No backups yet' }));
  if (settings.officeTools) {
    const blocked = (settings.officeTools.unavailableAgents ?? []).map((name) => names[name] ?? name);
    $('office-status').replaceChildren(
      settings.officeTools.installed
        ? `Installed. Agents can read these libraries to create .docx, .xlsx and .pptx files without internet.${blocked.length ? ` Not available in ${blocked.join(', ')} (Node.js could not start inside its sandbox).` : ''}`
        : 'Not installed. To let agents create Word, Excel and PowerPoint files offline, run: ',
      ...(settings.officeTools.installed ? [] : [element('code', { textContent: settings.officeTools.command })]),
    );
  }
}

const inSettings = (action) => async (event) => {
  event?.preventDefault();
  $('settings-problem').textContent = '';
  try {
    await action();
  } catch (error) {
    $('settings-problem').textContent = error.message;
  }
};
const drawMemoryCount = () => {
  const len = $('memory-text').value.length;
  $('memory-count').textContent = `${whole.format(len)} of 8,000`;
};
async function openMemory(appendText = '') {
  const { text } = await api('GET', 'memory');
  $('memory-text').value = appendText ? (text ? `${text}\n${appendText}` : appendText) : text;
  $('memory-problem').textContent = '';
  $('memory-dialog').querySelector('[type=submit]').disabled = readOnly;
  $('memory-text').readOnly = readOnly;
  drawMemoryCount();
  $('memory-dialog').showModal();
  $('memory-text').focus();
}
$('open-memory').addEventListener('click', guard(() => openMemory()));
$('memory-text').addEventListener('input', drawMemoryCount);
$('memory-cancel').addEventListener('click', () => $('memory-dialog').close());
$('memory-dialog').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('memory-dialog').querySelector('[type=submit]');
  submit.disabled = true;
  $('memory-problem').textContent = '';
  try {
    await api('PUT', 'memory', { text: $('memory-text').value });
    $('memory-dialog').close();
    showToast('Memory saved');
  } catch (error) {
    $('memory-problem').textContent = error.message;
  } finally {
    submit.disabled = readOnly;
  }
});

let editingSchedule = null;
const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtDays = (mask) => dayLabels.filter((_, i) => (mask & (1 << i)) !== 0).join(', ');
const fmtMinute = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
async function loadSchedules() {
  const { schedules } = await api('GET', 'schedules');
  $('schedules-list').replaceChildren(...(schedules.length ? schedules.map((item) => {
    const toggle = element('input', { type: 'checkbox', checked: item.enabled, disabled: readOnly, ariaLabel: `Enable ${item.name}` });
    toggle.addEventListener('change', guard(async () => {
      await api('PATCH', `schedules/${item.id}`, { enabled: toggle.checked });
      await loadSchedules();
    }));
    const runBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Run now', disabled: readOnly });
    runBtn.addEventListener('click', guard(async () => {
      runBtn.disabled = true;
      try {
        const { chatId } = await api('POST', `schedules/${item.id}/run`);
        $('schedules-dialog').close();
        await openChat(chatId);
      } finally {
        runBtn.disabled = readOnly;
      }
    }));
    const editBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Edit', disabled: readOnly });
    editBtn.addEventListener('click', () => fillScheduleForm(item));
    const delBtn = element('button', { type: 'button', className: 'quiet', textContent: 'Delete', disabled: readOnly });
    delBtn.addEventListener('click', guard(async () => {
      if (!confirm(`Delete schedule “${item.name}”? Existing chats stay.`)) return;
      await api('DELETE', `schedules/${item.id}`);
      if (editingSchedule === item.id) fillScheduleForm(null);
      await loadSchedules();
    }));
    const meta = [
      `${fmtDays(item.days)} ${fmtMinute(item.minuteOfDay)}`,
      names[item.agent] ?? item.agent,
      item.nextAt ? `Next: ${when(item.nextAt)}` : 'Off',
      item.lastProblem || lastResults[chats.find(({ id }) => id === item.lastChatId)?.lastRun?.status],
    ].filter(Boolean).join(' · ');
    return element('li', {}, toggle, element('strong', { textContent: item.name }), element('small', { textContent: meta }), runBtn, editBtn, delBtn);
  }) : [element('li', { className: 'notice', textContent: 'No schedules yet' })]));
}
function drawScheduleTuner(model, effort) {
  const schedAgent = $('sched-agent').value;
  const offered = (models[schedAgent] ?? []).filter((item) => !item.locked);
  const known = !model || offered.some((item) => item.id === model);
  const { model: defModel, id: defId } = effectiveDefaultModel(schedAgent, 'schedule');
  const defLabel = defModel ? `Default (${nameOf(defModel)})` : defId ? `Default (${defId})` : 'Default';
  $('sched-model').replaceChildren(new Option(defLabel, ''), ...offered.map((item) => new Option(nameOf(item), item.id)), ...(known ? [] : [new Option(modelName(model), model)]));
  $('sched-model').value = model;
  const using = offered.find((item) => (model ? item.id === model : item.id === defId));
  const levels = Object.keys(efforts).filter((level) => !using || using.efforts.includes(level));
  $('sched-effort').replaceChildren(new Option('Auto', ''), ...levels.map((level) => new Option(efforts[level], level)));
  $('sched-effort').value = levels.includes(effort) ? effort : '';
}
$('sched-agent').addEventListener('change', () => drawScheduleTuner('', ''));
$('sched-model').addEventListener('change', () => drawScheduleTuner($('sched-model').value, $('sched-effort').value));
$('sched-project').addEventListener('change', () => {
  const project = projects.find(({ id }) => id === $('sched-project').value);
  if (project) $('sched-workspace').value = project.workspace;
});
const lastResults = { succeeded: 'Last run finished', failed: 'Last run failed', stopped: 'Last run was stopped', quota_exhausted: 'Last run ran out of quota', queued: 'Waiting now', running: 'Working now' };
function fillScheduleForm(item) {
  editingSchedule = item?.id ?? null;
  $('schedule-form-title').textContent = item ? 'Edit schedule' : 'New schedule';
  $('sched-name').value = item?.name ?? '';
  $('sched-text').value = item?.text ?? '';
  $('sched-agent').value = item?.agent ?? activePane?.getAgent() ?? 'claude';
  drawScheduleTuner(item?.model ?? '', item?.effort ?? '');
  $('sched-project').replaceChildren(new Option('No project', ''), ...projects.map(({ id, name }) => new Option(name, id)));
  $('sched-project').value = item?.projectId ?? '';
  $('sched-workspace').value = item?.workspace ?? '';
  $('sched-time').value = item ? fmtMinute(item.minuteOfDay) : '09:00';
  $('sched-network').checked = Boolean(item?.network);
  const mask = item ? item.days : 2;
  for (const input of $('sched-days').querySelectorAll('input')) input.checked = (mask & (1 << Number(input.value))) !== 0;
  $('sched-problem').textContent = '';
}
$('open-schedules').addEventListener('click', guard(async () => {
  fillScheduleForm(null);
  $('sched-save').disabled = readOnly;
  $('schedules-dialog').showModal();
  await loadSchedules();
}));
$('sched-close').addEventListener('click', () => $('schedules-dialog').close());
$('sched-draft-btn').addEventListener('click', guard(async () => {
  const input = $('sched-draft-input').value.trim();
  if (!input) return;
  const { draft } = await api('POST', 'schedules/draft', { text: input });
  $('sched-name').value = draft.name;
  $('sched-text').value = draft.text;
  $('sched-time').value = draft.time;
  if (draft.agent) {
    $('sched-agent').value = draft.agent;
    $('sched-agent').dispatchEvent(new Event('change'));
  }
  const set = new Set(draft.days.map(String));
  for (const box of $('sched-days').querySelectorAll('input[type=checkbox]')) box.checked = set.has(box.value);
  showToast('Form filled — review and save');
}));
$('schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('sched-problem').textContent = '';
  const days = [...$('sched-days').querySelectorAll('input:checked')].reduce((acc, el) => acc | (1 << Number(el.value)), 0);
  const [hh, mm] = $('sched-time').value.split(':').map(Number);
  const payload = {
    name: $('sched-name').value,
    text: $('sched-text').value,
    agent: $('sched-agent').value,
    model: $('sched-model').value,
    effort: $('sched-effort').value,
    projectId: $('sched-project').value || null,
    workspace: $('sched-workspace').value.trim() || undefined,
    days,
    minuteOfDay: (hh || 0) * 60 + (mm || 0),
    network: $('sched-network').checked,
  };
  try {
    const wasEditing = Boolean(editingSchedule);
    if (editingSchedule) await api('PATCH', `schedules/${editingSchedule}`, payload);
    else await api('POST', 'schedules', payload);
    fillScheduleForm(null);
    await loadSchedules();
    showToast(wasEditing ? 'Schedule updated' : 'Schedule saved');
  } catch (error) {
    $('sched-problem').textContent = error.message;
  }
});

/* Temporary Calendar ask dialog (#161) */

let calendarConsented = false;
let calendarConnected = false;
let calendarUrl = 'https://taskflow-ruddy-one.vercel.app';

function drawKairoticSettings() {
  $('kairotic-status').textContent = calendarConnected
    ? `Connected to ${calendarUrl} (read-only).`
    : 'Not connected. Create a read-only token in Kairotic Day → Settings and paste it below.';
  $('kairotic-url').value = calendarUrl;
  $('kairotic-disconnect').hidden = !calendarConnected;
  $('kairotic-connect').disabled = readOnly;
  $('kairotic-disconnect').disabled = readOnly;
}

async function refreshCalendarStatus() {
  try {
    const { connected, url } = await api('GET', 'calendar/status');
    calendarConnected = Boolean(connected);
    if (url) calendarUrl = url;
    $('open-calendar').hidden = !calendarConnected;
  } catch {
    calendarConnected = false;
    $('open-calendar').hidden = true;
  }
  drawKairoticSettings();
}

function drawUpdates(status) {
  const list = $('updates-list');
  const note = $('updates-status');
  const items = status?.updates ?? [];
  if (!status?.checkedAt) {
    note.textContent = 'Not checked yet.';
    list.replaceChildren();
    return;
  }
  if (!items.length) {
    note.textContent = 'Up to date.';
    list.replaceChildren();
    return;
  }
  note.textContent = `${items.length} update${items.length === 1 ? '' : 's'} available. Run the command in Terminal when ready.`;
  list.replaceChildren(...items.map((item) => {
    const copy = element('button', { type: 'button', className: 'quiet', textContent: 'Copy' });
    copy.addEventListener('click', guard(async () => {
      await navigator.clipboard.writeText(item.command);
      showToast('Copied');
    }));
    return element('li', { className: 'update-item' },
      element('strong', { textContent: `${item.name} (${item.current} → ${item.latest})` }),
      element('code', { textContent: item.command }),
      copy);
  }));
}

async function checkUpdatesNow() {
  const button = $('updates-check');
  button.disabled = true;
  try {
    drawUpdates(await api('POST', 'updates/check'));
    showToast('Updates checked');
  } finally {
    button.disabled = false;
  }
}

$('updates-check').addEventListener('click', guard(checkUpdatesNow));

let updatesToastShown = false;
async function loadUpdatesNotice() {
  const status = await api('GET', 'updates').catch(() => null);
  if (!status) return;
  drawUpdates(status);
  if (!updatesToastShown && status.updates?.length) {
    updatesToastShown = true;
    const first = status.updates[0];
    showToast(status.updates.length === 1
      ? `Update available: ${first.name} (${first.latest})`
      : `${status.updates.length} updates available — check Settings`);
  }
}

$('kairotic-connect').addEventListener('click', inSettings(async () => {
  const token = $('kairotic-token').value.trim();
  const url = $('kairotic-url').value.trim();
  $('kairotic-connect').disabled = true;
  try {
    const res = await api('POST', 'calendar/connect', { token, url });
    $('kairotic-token').value = '';
    calendarConnected = Boolean(res.connected);
    calendarUrl = res.url ?? calendarUrl;
    $('open-calendar').hidden = !calendarConnected;
    drawKairoticSettings();
    showToast('Kairotic Day connected');
  } finally {
    $('kairotic-connect').disabled = readOnly;
  }
}));

$('kairotic-disconnect').addEventListener('click', inSettings(async () => {
  $('kairotic-disconnect').disabled = true;
  try {
    const res = await api('POST', 'calendar/disconnect', {});
    calendarConnected = Boolean(res.connected);
    $('open-calendar').hidden = true;
    drawKairoticSettings();
    showToast('Kairotic Day disconnected');
  } finally {
    $('kairotic-disconnect').disabled = readOnly;
  }
}));

function clearCalendarDialog() {
  $('calendar-question').value = '';
  $('calendar-start').value = '';
  $('calendar-end').value = '';
  $('calendar-range').hidden = true;
  $('calendar-meta').textContent = '';
  $('calendar-problem').textContent = '';
  $('calendar-answer').textContent = '';
  $('calendar-answer').hidden = true;
}

function openCalendarDialog() {
  clearCalendarDialog();
  $('calendar-dialog').showModal();
  $('calendar-question').focus();
}

$('open-calendar').addEventListener('click', () => {
  if (!calendarConnected) return;
  if (!calendarConsented) {
    $('calendar-consent-dialog').showModal();
    // Initial focus must start on Cancel before first use.
    $('calendar-consent-cancel').focus();
    return;
  }
  openCalendarDialog();
});

$('calendar-consent-cancel').addEventListener('click', () => $('calendar-consent-dialog').close());
$('calendar-consent-ok').addEventListener('click', () => {
  calendarConsented = true;
  $('calendar-consent-dialog').close();
  openCalendarDialog();
});
$('calendar-close').addEventListener('click', () => $('calendar-dialog').close());
$('calendar-dialog').addEventListener('close', clearCalendarDialog);

async function submitCalendarQuestion(useExplicitRange) {
  const question = $('calendar-question').value.trim();
  if (!question) {
    $('calendar-problem').textContent = 'Type a question about your calendar.';
    return;
  }
  $('calendar-problem').textContent = '';
  $('calendar-meta').textContent = 'Checking your calendar…';
  $('calendar-submit').disabled = true;
  $('calendar-rerun').disabled = true;
  try {
    const payload = { question };
    if (useExplicitRange && $('calendar-start').value && $('calendar-end').value) {
      payload.startDate = $('calendar-start').value;
      payload.endDate = $('calendar-end').value;
    }
    const res = await api('POST', 'calendar/ask', payload);
    $('calendar-start').value = res.startDate;
    $('calendar-end').value = res.endDate;
    $('calendar-range').hidden = false;
    const notes = [`Checked ${res.startDate} to ${res.endDate} (${res.timeZone})`];
    if (res.usedDefault) notes.push('Using default 7-day range.');
    if (res.capped) notes.push('Range capped at 31 days.');
    if (res.truncated) notes.push('List is incomplete (some events were omitted).');
    $('calendar-meta').textContent = notes.join(' · ');
    // Render strictly as plain text — never HTML, links or images.
    $('calendar-answer').textContent = res.answer;
    $('calendar-answer').hidden = false;
  } catch (error) {
    $('calendar-meta').textContent = '';
    $('calendar-problem').textContent = error.message;
    if (error.code === 'calendar_reconnect') {
      calendarConnected = false;
      $('open-calendar').hidden = true;
    }
  } finally {
    $('calendar-submit').disabled = false;
    $('calendar-rerun').disabled = false;
  }
}

$('calendar-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void submitCalendarQuestion(false);
});
$('calendar-rerun').addEventListener('click', () => {
  void submitCalendarQuestion(true);
});

$('open-settings').addEventListener('click', () => {
  $('settings').showModal();
  void inSettings(async () => {
    showSettings(await api('GET', 'settings'));
    await refreshCalendarStatus();
  })();
});
$('settings-close').addEventListener('click', () => $('settings').close());
$('settings').addEventListener('submit', inSettings(async () => {
  const backupFolder = readPath('backup-folder');
  showSettings(await api('PUT', 'settings', { backupFolder, dailyBackup: $('daily').checked }));
  showLease((await api('GET', 'status')).lease);
  showToast('Saved');
}));
$('backup-now').addEventListener('click', inSettings(async () => {
  await api('POST', 'backups');
  showSettings(await api('GET', 'settings'));
  showToast('Backed up');
}));

function showAgents(status) {
  agents = status.agents;
  showLease(status.lease);
  for (const p of panes) p.syncAgents();
  const blocked = agents.filter((item) => item.problem);
  $('setup').hidden = !blocked.length;
  $('agent-problems').replaceChildren(...blocked.map(({ name, problem }) => element('div', {},
    element('strong', { textContent: names[name] }),
    element('p', { textContent: problem.message }),
    ...(problem.command ? [element('pre', { textContent: problem.command, tabIndex: 0 }), copyButton(() => problem.command, 'Copy command')] : []))));
  return agents.filter((item) => item.available);
}

$('check-again').addEventListener('click', guard(async () => {
  $('check-again').disabled = true;
  try {
    showAgents(await api('POST', 'status'));
    guard(showQuota)();
    guardQuietly(loadModels)();
    showToast('Checked');
    for (const p of panes) p.draw();
  } finally {
    $('check-again').disabled = false;
  }
}));

function applyAgentUpdate(status) {
  const readyAgents = showAgents(status);
  guardQuietly(showQuota)();
  guardQuietly(loadModels)();
  guardQuietly(refreshCalendarStatus)();
  if (!agents.some((item) => item.checking) && !readyAgents.length) {
    showProblem('No agent is ready yet. The bottom of the sidebar says what to do');
  } else if (readyAgents.length) {
    showProblem('');
  }
}

async function waitForBackgroundChecks() {
  while (agents.some((item) => item.checking)) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (!agents.some((item) => item.checking)) break;
    try {
      applyAgentUpdate(await api('GET', 'status'));
    } catch {
      break;
    }
  }
}

if (native) {
  document.documentElement.classList.add('native');
  $('workspace-help').textContent = 'Leave this empty and Protheon makes a new folder in ~/Samut.';
}
await guard(async () => {
  showPage('home');
  let opening;
  if (!location.hash) {
    $('app').hidden = false;
    opening = openApp();
  }
  let available;
  try {
    opening?.step(0.25, 'Loading Protheon');
    const status = await whenReady();
    setTheme(status.theme);
    setFigure(status.figure);
    setQuotaMode(status.quotaMode);
    void loadUpdatesNotice();
    setDefaultModels(status.defaultModels);
    document.body.classList.toggle('nav-closed', status.sidebar === 'closed');
    available = showAgents(status);
    opening?.step(0.65, 'Loading your chats');
    await Promise.all([
      loadChats(),
      Promise.race([document.fonts?.ready ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 350))]),
    ]);
    await opening?.step(1, 'Ready');
    $('app').hidden = false;
    const wantedIds = parseHashChats(location.hash).filter((id) => chats.some((chat) => chat.id === id));
    if (wantedIds.length === 2) {
      await openChat(wantedIds[0], panes[0]);
      await openBeside(wantedIds[1]);
    } else if (wantedIds.length === 1) {
      await openChat(wantedIds[0]);
    } else if (location.hash === '#work') {
      await goWork();
    } else if (location.hash === '#library') {
      await goLibrary();
    } else {
      await goHome();
    }
  } finally {
    opening?.leave();
  }
  guardQuietly(showQuota)();
  guardQuietly(loadModels)();
  guardQuietly(refreshCalendarStatus)();
  if (agents.some((item) => item.checking)) void waitForBackgroundChecks();
  else if (!available.length) showProblem('No agent is ready yet. The bottom of the sidebar says what to do');
  await native?.postMessage({ do: 'ready' });
})();

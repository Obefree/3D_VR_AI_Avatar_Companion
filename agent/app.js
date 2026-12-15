const logEl = document.getElementById('log');
const metaEl = document.getElementById('meta');
const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send');
const agentsEl = document.getElementById('agents');
const accessEl = document.getElementById('access');
const verifiedEl = document.getElementById('verified');
const noStubsEl = document.getElementById('nostubs');
const consoleEl = document.getElementById('console');
const cmdEl = document.getElementById('cmd');
const runBtn = document.getElementById('run');
const cwdEl = document.getElementById('cwd');
const history = [];
let snapshot = {};
let profileId = 'scientist';

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function addBubble(role, text, toolsUsed) {
  const div = document.createElement('div');
  div.className = `bubble ${role === 'user' ? 'user' : ''}`;
  const tools = (toolsUsed || []).length
    ? `<div class="tools">tools: ${toolsUsed.map((item) => `${item.name}${item.ok ? '' : ' (ошибка)'}`).join(', ')}</div>`
    : '';
  const images = (toolsUsed || [])
    .filter((item) => item.url)
    .map((item) => `<img src="${escapeHtml(item.url)}" alt="" style="max-width:100%;margin-top:8px;border-radius:8px;border:1px solid #31425a" />`)
    .join('');
  div.innerHTML = `<span class="who">${role === 'user' ? 'ты' : 'агент'}</span>${escapeHtml(text).replace(/\n/g, '<br>')}${tools}${images}`;
  logEl.appendChild(div);
  div.scrollIntoView({ block: 'end' });
  const term = (toolsUsed || []).find((item) => item.name === 'terminal');
  if (term?.preview) appendConsole(`# agent terminal\n${term.preview}`);
}

function appendConsole(text) {
  const block = String(text || '').trim();
  if (!block) return;
  const current = consoleEl.textContent === 'Готова. Команды идут на этот ПК, не в модель.' ? '' : `${consoleEl.textContent}\n\n`;
  consoleEl.textContent = `${current}${block}`.slice(-12000);
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

function fillAgents(data) {
  const rows = data.profiles || [];
  profileId = data.profile || profileId;
  agentsEl.innerHTML = rows.map((item) => (
    `<button type="button" data-id="${escapeHtml(item.id)}" class="${item.id === profileId ? 'on' : ''}" title="${escapeHtml(item.about || '')}">${escapeHtml(item.title)}</button>`
  )).join('');
}

function fillAccess(data) {
  const access = data.access || {};
  const chips = [
    ['shell', 'shell'],
    ['ollama', 'ollama'],
    ['node', 'node'],
    ['npm', 'npm'],
    ['git', 'git'],
    ['gh', 'github'],
    ['vercel', 'vercel'],
    ['gcloud', 'google'],
    ['playwright', 'ui localhost'],
    ['fs', 'fs grep/edit'],
    ['images', 'images'],
  ];
  accessEl.innerHTML = chips.map(([key, label]) => {
    const on = Boolean(access[key]);
    return `<span class="chip ${on ? 'on' : 'off'}">${label}${on ? '' : ' нет'}</span>`;
  }).join('') + `<span class="chip on">тулов ${data.tools?.length || 0}</span>`;
}

function cwdPath() {
  const struct = snapshot.structure || {};
  if (cwdEl.value === 'github') return struct.github || '';
  if (cwdEl.value === 'work') return struct.workAbs || '';
  if (cwdEl.value === 'plugins') return struct.pluginAbs || '';
  return struct.root || '';
}

async function refreshMeta() {
  try {
    const res = await fetch('/api/agent', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    snapshot = data;
    fillAgents(data);
    fillAccess(data);
    verifiedEl.checked = data.verifiedOnly !== false;
    noStubsEl.checked = data.noStubs !== false;
    if (!data.ok) {
      metaEl.textContent = data.error || data.ollama?.error || 'Ollama не запущена.';
      return;
    }
    metaEl.textContent = `мозг ${data.agentModel} · актёр ${data.talkModel} · ${data.profile} · t=${data.temperature} · gpu-слои ${data.numGpu ?? -1} (-1=вся VRAM, 0=RAM) · консоли chat+powershell`;
  } catch (error) {
    metaEl.textContent = error?.message || 'Сервер Nova не отвечает (нужен http://127.0.0.1:4173).';
  }
}

async function send() {
  const message = inputEl.value.trim();
  if (!message) return;
  inputEl.value = '';
  addBubble('user', message);
  history.push({ role: 'user', content: message });
  sendBtn.disabled = true;
  try {
    const res = await fetch('/api/agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        history: history.slice(0, -1).slice(-8),
        profile: profileId,
        verifiedOnly: verifiedEl.checked,
        noStubs: noStubsEl.checked,
      }),
      signal: AbortSignal.timeout(180000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    const reply = data.text || '(пусто)';
    history.push({ role: 'assistant', content: reply });
    addBubble('agent', reply, data.toolsUsed);
    await refreshMeta();
  } catch (error) {
    addBubble('agent', error?.message || String(error));
  } finally {
    sendBtn.disabled = false;
    inputEl.focus();
  }
}

async function runConsole() {
  const command = cmdEl.value.trim();
  if (!command) return;
  runBtn.disabled = true;
  appendConsole(`PS ${cwdEl.value}> ${command}`);
  try {
    const res = await fetch('/api/agent/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'terminal',
        args: { command, cwd: cwdPath() || undefined },
      }),
      signal: AbortSignal.timeout(190000),
    });
    const data = await res.json().catch(() => ({}));
    appendConsole(data.log || data.error || JSON.stringify(data, null, 2));
  } catch (error) {
    appendConsole(error?.message || String(error));
  } finally {
    runBtn.disabled = false;
    cmdEl.focus();
  }
}

agentsEl.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-id]');
  if (!btn) return;
  profileId = btn.dataset.id;
  for (const item of agentsEl.querySelectorAll('button')) item.classList.toggle('on', item === btn);
});

sendBtn.addEventListener('click', send);
runBtn.addEventListener('click', runConsole);
inputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) send();
});
cmdEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') runConsole();
});

void refreshMeta();

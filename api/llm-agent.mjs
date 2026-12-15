/**
 * Isolated home LLM agent — tool loop over local Ollama only (no Groq/cloud brain).
 * Actor speech stays on nova-prince. This brain prefers a stronger pulled chat model.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mammoth from 'mammoth';
import WordExtractor from 'word-extractor';
import { extractText as extractPdfText } from 'unpdf';
import { parseScenario } from '../scenario/parse.mjs';
import { AGENT_PROFILES, resolveProfile } from './agent-profiles.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_PATH = path.join(ROOT, '.local', 'llm-runtime.json');
const WORK_ROOT = path.join(ROOT, '.local', 'work');
const PLUGIN_DIR = path.join(ROOT, 'tools', 'agent-plugins');
const IMAGE_DIR = path.join(ROOT, '.local', 'work', 'images');
const IMAGE_SCRIPT = path.join(ROOT, 'tools', 'image-gen', 'generate.py');
const GITHUB_ROOT = path.resolve(process.env.USERPROFILE || 'C:\\Users\\lev', 'Documents', 'GitHub');
const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const TALK_DEFAULT = process.env.NOVA_OLLAMA_MODEL || 'nova-prince';
const AGENT_PREF = [
  process.env.NOVA_AGENT_MODEL,
  'qwen3:8b',
  'qwen2.5:14b',
  'llama3.1:8b',
  'qwen2.5:7b',
].filter(Boolean);

let state = loadState();

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return {
      talkModel: String(raw.talkModel || '').trim(),
      agentModel: String(raw.agentModel || '').trim(),
      profile: String(raw.profile || 'desk').trim() || 'desk',
      verifiedOnly: raw.verifiedOnly !== false,
      noStubs: raw.noStubs !== false,
      temperature: Number.isFinite(Number(raw.temperature)) ? Number(raw.temperature) : null,
      numGpu: Number.isFinite(Number(raw.numGpu)) ? Number(raw.numGpu) : -1,
    };
  } catch {
    return { talkModel: '', agentModel: '', profile: 'desk', verifiedOnly: true, noStubs: true, temperature: null, numGpu: -1 };
  }
}

function saveState() {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

export function getTalkModel() {
  return state.talkModel || '';
}

function pickFromList(names, want) {
  return names.find((n) => n === want || n.startsWith(`${want}:`) || n.startsWith(`${String(want).split(':')[0]}:`)) || '';
}

function pickAgentModel(names = []) {
  if (state.agentModel && !/^nova-prince/i.test(state.agentModel)) {
    const pinned = pickFromList(names, state.agentModel);
    if (pinned) return pinned;
  }
  for (const want of AGENT_PREF) {
    if (/^nova-prince/i.test(want)) continue;
    const hit = pickFromList(names, want);
    if (hit) return hit;
  }
  return names.find((n) => n && !String(n).toLowerCase().startsWith('nova-prince')) || AGENT_PREF.at(-1) || 'qwen2.5:7b';
}

function getAgentModel(names) {
  if (Array.isArray(names) && names.length) return pickAgentModel(names);
  return state.agentModel || AGENT_PREF[0] || 'qwen2.5:7b';
}

async function ollamaJson(pathname, { method = 'GET', body, timeoutMs = 12000 } = {}) {
  try {
    const response = await fetch(`${OLLAMA_HOST}${pathname}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data?.error || `Ollama HTTP ${response.status} ${pathname}`);
      err.source = 'ollama';
      throw err;
    }
    return data;
  } catch (error) {
    if (!error.source) error.source = 'ollama';
    throw error;
  }
}

async function listModelNames() {
  const data = await ollamaJson('/api/tags');
  return (data.models || []).map((item) => item.name).filter(Boolean);
}

function hasModel(names, want) {
  const key = String(want || '');
  return names.some((n) => n === key || n.startsWith(`${key}:`) || n.startsWith(`${String(key).split(':')[0]}:`));
}

function preview(value, max = 900) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function fn(name, description, properties = {}, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
    },
  };
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function ensureWork() {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
}

function safeWorkPath(rel) {
  ensureWork();
  const clean = String(rel || '').replace(/^[\\/]+/, '').replace(/\\/g, '/');
  if (!clean || clean.includes('..')) throw new Error('Путь вне песочницы .local/work');
  const resolved = path.resolve(WORK_ROOT, clean);
  if (!resolved.startsWith(WORK_ROOT)) throw new Error('Путь вне песочницы .local/work');
  return resolved;
}

function underDir(dir, target) {
  const root = path.resolve(dir).toLowerCase();
  const full = path.resolve(target).toLowerCase();
  return full === root || full.startsWith(`${root}${path.sep.toLowerCase()}`) || full.startsWith(`${root}\\`) || full.startsWith(`${root}/`);
}

function spawnEnv() {
  const extra = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI'),
    'C:\\Program Files\\nodejs',
    'C:\\Program Files\\Git\\cmd',
    'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin',
    path.join(process.env.APPDATA || '', 'npm'),
  ].filter((item) => item && fs.existsSync(item));
  return { ...process.env, PATH: [...extra, process.env.PATH || ''].join(path.delimiter) };
}

function binOnPath(name) {
  const dirs = spawnEnv().PATH.split(path.delimiter);
  const exts = ['.exe', '.cmd', '.bat', '.com', ''];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (dir && fs.existsSync(path.join(dir, `${name}${ext}`))) return true;
    }
  }
  return false;
}

function probeAccess() {
  return {
    shell: true,
    ollama: binOnPath('ollama'),
    node: binOnPath('node'),
    npm: binOnPath('npm'),
    git: binOnPath('git'),
    gh: binOnPath('gh'),
    vercel: binOnPath('vercel'),
    gcloud: binOnPath('gcloud'),
    playwright: fs.existsSync(path.join(ROOT, 'node_modules', 'playwright')),
    fs: true,
    images: fs.existsSync('C:\\Python313\\python.exe') || binOnPath('python'),
    plugins: pluginToolDefs.length,
  };
}

const SECRET_NAMES = /^(?:\.env|\.env\..*|credentials\.json|.*\.pem|.*\.pfx)$/i;
const TEXT_EXTS = new Set(['.txt', '.md', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rs', '.go', '.java', '.css', '.html', '.xml', '.yml', '.yaml', '.toml', '.csv', '.svg', '.sh', '.ps1', '.bat', '.sql', '.vue', '.svelte']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

function resolveInspectPath(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Нужен path.');
  const candidates = path.isAbsolute(raw)
    ? [path.resolve(raw)]
    : [path.resolve(ROOT, raw), path.resolve(WORK_ROOT, raw), path.resolve(GITHUB_ROOT, raw)];
  for (const candidate of candidates) {
    if (SECRET_NAMES.test(path.basename(candidate))) throw new Error('Секретный файл не читаю.');
    if (![ROOT, WORK_ROOT, PLUGIN_DIR, GITHUB_ROOT].some((dir) => underDir(dir, candidate))) continue;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error('Нет файла или путь вне Nova / GitHub / .local/work.');
}

const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'coverage', '.next', '.cache']);

export const TOOL_GROUPS = {
  fs: ['list_dir', 'glob_files', 'grep', 'read_file', 'write_file', 'edit_file', 'inspect_file', 'workspace_list', 'workspace_read', 'workspace_write'],
  shell: ['terminal'],
  net: ['web_search', 'web_fetch', 'wikipedia', 'http_probe'],
  git: ['git_status', 'git_diff', 'git_log', 'gh_status', 'gh_repo'],
  deploy: ['vercel_whoami', 'gcloud_status'],
  ui: ['ui_test'],
  ollama: ['ollama_status', 'list_models', 'running_models', 'show_model', 'set_talk_model', 'set_agent_model', 'chat_test', 'unload_model', 'pull_model'],
  train: ['train_add', 'train_list', 'rebuild_actor_model'],
  plugins: ['plugin_list', 'plugin_reload', 'npm_install'],
  media: ['generate_image'],
  agent: ['list_tools', 'set_profile', 'set_policy', 'parse_text', 'memory_add', 'memory_recall', 'calc', 'datetime_now', 'run_repo_tests'],
};

function assertAllowedPath(target) {
  const resolved = path.resolve(target);
  const norm = resolved.replace(/\\/g, '/').toLowerCase();
  if (SECRET_NAMES.test(path.basename(resolved))) throw new Error('Секретный файл.');
  if (norm.includes('/.git/')) throw new Error('Не трогаю .git/');
  if (![ROOT, WORK_ROOT, PLUGIN_DIR, GITHUB_ROOT].some((dir) => underDir(dir, resolved))) {
    throw new Error('Путь вне Nova / GitHub / .local/work.');
  }
  return resolved;
}

function resolveTreePath(input, fallback = ROOT) {
  const raw = String(input || '').trim();
  const resolved = path.resolve(raw ? (path.isAbsolute(raw) ? raw : path.resolve(fallback, raw)) : fallback);
  return assertAllowedPath(resolved);
}

function expandGlobs(glob) {
  const g = String(glob || '**/*');
  const m = g.match(/\{([^}]+)\}/);
  if (!m) return [g];
  return m[1].split(',').flatMap((part) => expandGlobs(g.replace(m[0], part.trim())));
}

function globToRe(glob) {
  const g = String(glob || '**/*').replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < g.length; i += 1) {
    if (g[i] === '*' && g[i + 1] === '*') {
      out += '.*';
      i += 1;
      if (g[i + 1] === '/') i += 1;
      continue;
    }
    if (g[i] === '*') { out += '[^/]*'; continue; }
    if (g[i] === '?') { out += '.'; continue; }
    if ('+.^${}()|[]'.includes(g[i])) out += `\\${g[i]}`;
    else out += g[i];
  }
  return new RegExp(`^${out}$`, 'i');
}

function walkFiles(start, { glob = '**/*', max = 250 } = {}) {
  const root = resolveTreePath(start);
  const matchers = expandGlobs(glob).map((item) => globToRe(item));
  const files = [];
  const visit = (dir) => {
    if (files.length >= max) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of entries) {
      if (files.length >= max) return;
      if (item.isDirectory()) {
        if (SKIP_DIR.has(item.name)) continue;
        visit(path.join(dir, item.name));
      } else if (item.isFile()) {
        const full = path.join(dir, item.name);
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (matchers.some((re) => re.test(rel) || re.test(item.name))) files.push(full);
      }
    }
  };
  if (fs.existsSync(root) && fs.statSync(root).isFile()) return [root];
  visit(root);
  return files;
}

function readTextFile(file, { offset = 1, limit = 200 } = {}) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, Number(offset) || 1);
  const take = Math.min(400, Math.max(1, Number(limit) || 200));
  const slice = lines.slice(start - 1, start - 1 + take);
  const numbered = slice.map((line, i) => `${String(start + i).padStart(5, ' ')}|${line}`).join('\n');
  return {
    ok: true,
    path: file,
    lines: lines.length,
    offset: start,
    limit: take,
    text: numbered.slice(0, 14000),
  };
}

function xmlToText(xml) {
  return String(xml || '')
    .replace(/<a:t[^>]*>/gi, '')
    .replace(/<\/a:t>/gi, ' ')
    .replace(/<t[^>]*>/gi, '')
    .replace(/<\/t>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function unzipListText(zipPath, matchRe, maxFiles = 40) {
  ensureWork();
  const dir = fs.mkdtempSync(path.join(WORK_ROOT, 'unz-'));
  try {
    const unpacked = await runCli('tar', ['-xf', zipPath, '-C', dir], 20000);
    if (!unpacked.ok) throw new Error(unpacked.error || 'Не разобрать zip (pptx/xlsx/odt). Нужен tar.');
    const chunks = [];
    const walk = (folder) => {
      if (chunks.length >= maxFiles) return;
      for (const name of fs.readdirSync(folder)) {
        const full = path.join(folder, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else if (matchRe.test(full.replace(/\\/g, '/'))) {
          chunks.push(xmlToText(fs.readFileSync(full, 'utf8')));
        }
      }
    };
    walk(dir);
    return chunks.filter(Boolean).join('\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function inspectFile(rel) {
  const file = resolveInspectPath(rel);
  const ext = path.extname(file).toLowerCase();
  const stat = fs.statSync(file);
  if (stat.size > 20_000_000) return { ok: false, path: file, error: 'Файл больше 20 МБ.' };
  if (IMAGE_EXTS.has(ext)) {
    return {
      ok: false,
      kind: 'image',
      path: file,
      bytes: stat.size,
      error: 'qwen3:8b без зрения. Нужна vision-модель (llava / qwen2.5vl) — пока не скачана, картинку не разбираю.',
    };
  }
  let kind = 'text';
  let text = '';
  if (ext === '.pdf') {
    kind = 'pdf';
    const result = await extractPdfText(new Uint8Array(fs.readFileSync(file)), { mergePages: true });
    text = String(result?.text || '').trim();
  } else if (ext === '.docx') {
    kind = 'docx';
    const result = await mammoth.extractRawText({ path: file });
    text = String(result?.value || '').trim();
  } else if (ext === '.doc') {
    kind = 'doc';
    const extracted = await new WordExtractor().extract(fs.readFileSync(file));
    text = String(extracted?.getBody?.() || '').trim();
  } else if (ext === '.pptx' || ext === '.odp' || ext === '.odt') {
    kind = ext.slice(1);
    text = await unzipListText(file, /\/ppt\/slides\/slide\d+\.xml$|\/content\.xml$/i);
  } else if (ext === '.xlsx' || ext === '.ods') {
    kind = ext.slice(1);
    text = await unzipListText(file, /\/xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$|\/content\.xml$/i);
  } else if (TEXT_EXTS.has(ext) || !ext) {
    kind = ext === '.py' || ext === '.js' || ext === '.ts' || ext === '.mjs' ? 'code' : 'text';
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } else {
    return { ok: false, path: file, error: `Тип ${ext} не разбираю. Есть: pdf docx doc pptx xlsx odt/odp/ods + код/текст.` };
  }
  if (!text) return { ok: false, kind, path: file, error: 'Пустой текст (скан PDF или бинарник).' };
  return { ok: true, kind, path: file, chars: text.length, text: text.slice(0, 12000) };
}

function pythonBin() {
  const candidates = [
    'C:\\Python313\\python.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python313', 'python.exe'),
  ].filter(Boolean);
  for (const item of candidates) {
    if (fs.existsSync(item)) return item;
  }
  return binOnPath('python') ? 'python' : '';
}

async function unloadOllamaModels() {
  const data = await ollamaJson('/api/ps').catch(() => ({ models: [] }));
  for (const item of data.models || []) {
    await ollamaJson('/api/generate', {
      method: 'POST',
      body: { model: item.name, keep_alive: 0, prompt: '' },
    }).catch(() => {});
  }
}

function runPythonImage(py, prompt, outFile, width, height, offload) {
  return new Promise((resolve) => {
    const args = [
      IMAGE_SCRIPT,
      '--prompt', prompt,
      '--out', outFile,
      '--width', String(width),
      '--height', String(height),
    ];
    if (offload) args.push('--offload');
    const child = spawn(py, args, { cwd: ROOT, windowsHide: true, env: spawnEnv() });
    let log = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: 'timeout 5min (первый запуск качает SD-Turbo)', log: log.slice(0, 4000) });
    }, 300000);
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = log.trim().split('\n').filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try { parsed = JSON.parse(lines[i]); break; } catch {}
      }
      if (parsed) {
        resolve({ ...parsed, log: log.slice(0, 2500) });
        return;
      }
      resolve({ ok: code === 0, code, log: log.trim().slice(0, 4000) });
    });
  });
}

async function generateImage({ prompt, width, height, offload } = {}) {
  const text = String(prompt || '').trim();
  if (text.length < 3) return { ok: false, error: 'Нужен prompt.' };
  const w = Math.min(768, Math.max(256, Number(width) || 512));
  const h = Math.min(768, Math.max(256, Number(height) || 512));
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const name = `gen-${Date.now()}.png`;
  const outFile = path.join(IMAGE_DIR, name);
  const url = `/.local/work/images/${name}`;

  try {
    const response = await fetch('http://127.0.0.1:7860/sdapi/v1/txt2img', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: text, width: w, height: h, steps: 8 }),
      signal: AbortSignal.timeout(120000),
    });
    if (response.ok) {
      const data = await response.json();
      const b64 = data?.images?.[0];
      if (b64) {
        fs.writeFileSync(outFile, Buffer.from(b64, 'base64'));
        return { ok: true, backend: 'automatic1111', path: outFile, url, prompt: text };
      }
    }
  } catch {}

  const py = pythonBin();
  if (!py) {
    return {
      ok: false,
      error: 'Нет воркера картинок. Ollama /v1/images/generations на этой Windows даёт 404. Automatic1111 :7860 не запущен. Python не найден.',
    };
  }
  await unloadOllamaModels();
  const ran = await runPythonImage(py, text, outFile, w, h, Boolean(offload));
  if (ran.ok && fs.existsSync(outFile)) {
    return { ok: true, backend: 'sd-turbo', path: outFile, url, prompt: text, model: ran.model || 'stabilityai/sd-turbo' };
  }
  return {
    ok: false,
    backend: 'sd-turbo',
    error: ran.error || 'Генерация не вышла. Нужны: pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124 && pip install diffusers transformers accelerate safetensors',
    log: ran.log,
  };
}

function safeCwd(cwd) {
  const resolved = path.resolve(String(cwd || ROOT));
  if (![ROOT, WORK_ROOT, PLUGIN_DIR, GITHUB_ROOT].some((dir) => underDir(dir, resolved))) {
    throw new Error(`cwd только Nova-репо, .local/work, plugins или ${GITHUB_ROOT}`);
  }
  if (!fs.existsSync(resolved)) throw new Error(`Нет каталога ${resolved}`);
  return resolved;
}

function forbiddenCommand(command) {
  return /(shutdown|restart-computer|stop-computer|\bformat\s+[a-z]:|\bdiskpart\b|\bbcdedit\b|cipher\s+\/w|remove-item[\s\S]*-recurse[\s\S]*windows|rm\s+-rf\s+\/($|\s)|del\s+\/s\s+\/q\s+c:\\|reg\s+delete\s+hklm)/i.test(command);
}

let pluginToolDefs = [];
let pluginHandlers = {};
let pluginErrors = [];

function ensurePluginRoot() {
  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  const pkg = path.join(PLUGIN_DIR, 'package.json');
  if (!fs.existsSync(pkg)) {
    fs.writeFileSync(pkg, `${JSON.stringify({ name: 'nova-agent-plugins', private: true, type: 'module' }, null, 2)}\n`);
  }
}

export async function loadPlugins() {
  ensurePluginRoot();
  pluginToolDefs = [];
  pluginHandlers = {};
  pluginErrors = [];
  const files = fs.readdirSync(PLUGIN_DIR).filter((name) => name.endsWith('.mjs'));
  for (const file of files) {
    const full = path.join(PLUGIN_DIR, file);
    const href = `${pathToFileURL(full).href}?t=${fs.statSync(full).mtimeMs}`;
    try {
      const mod = await import(href);
      const spec = mod.plugin || mod.default;
      if (!spec?.name || typeof spec.run !== 'function') {
        pluginErrors.push({ file, error: 'Нужен export plugin = { name, run }' });
        continue;
      }
      pluginToolDefs.push(fn(
        spec.name,
        spec.description || `Плагин ${spec.name}`,
        spec.parameters || {},
        spec.required || [],
      ));
      pluginHandlers[spec.name] = spec.run;
    } catch (error) {
      pluginErrors.push({ file, error: error?.message || String(error) });
    }
  }
  return {
    ok: true,
    dir: 'tools/agent-plugins',
    plugins: pluginToolDefs.map((item) => item.function.name),
    errors: pluginErrors,
  };
}

export function getAgentTools() {
  return [...AGENT_TOOLS, ...pluginToolDefs];
}

async function httpText(url, { timeoutMs = 18000, maxBytes = 80_000 } = {}) {
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Только http/https');
  const response = await fetch(parsed.href, {
    headers: { 'User-Agent': 'NovaHomeAgent/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const buf = Buffer.from(await response.arrayBuffer());
  const slice = buf.subarray(0, maxBytes);
  return { ok: response.ok, status: response.status, url: response.url || parsed.href, body: slice.toString('utf8') };
}

export const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ollama_status',
      description: 'Check if Ollama is up, version, current talk and agent models.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_models',
      description: 'List locally pulled Ollama models (name, size).',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'running_models',
      description: 'List models currently loaded in VRAM/RAM.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'show_model',
      description: 'Show details for one pulled model.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Exact model name, e.g. qwen2.5:7b' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_talk_model',
      description: 'Set the Stage/Prince actor talk model Nova will use for replies.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_agent_model',
      description: 'Set which local model runs THIS agent (not the actor). Prefer qwen3:8b, never nova-prince.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'chat_test',
      description: 'Send one short ping to a model and return its reply. Proves the model actually runs.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Model to ping; default current talk model' },
          prompt: { type: 'string', description: 'Short user line' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'unload_model',
      description: 'Unload a model from memory (keep_alive 0).',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pull_model',
      description: 'Pull a model from the Ollama library onto this PC. Slow. Use exact names like qwen2.5:7b.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  },
  fn('rebuild_actor_model', 'Rebuild nova-prince from tools/train (qwen2.5:7b + scene pairs).'),
  fn('list_tools', 'List this home agent tools and what they do.'),
  fn('datetime_now', 'Local date and time on this PC.'),
  fn('web_search', 'Search the public web (DuckDuckGo). Use for facts, news, pages. Isolated PC still needs internet for this tool.', {
    query: { type: 'string' },
  }, ['query']),
  fn('web_fetch', 'Download a public http(s) page and return visible text. Not JavaScript apps.', {
    url: { type: 'string' },
  }, ['url']),
  fn('wikipedia', 'Get a Wikipedia summary. lang: ru or en.', {
    title: { type: 'string' },
    lang: { type: 'string' },
  }, ['title']),
  fn('parse_text', 'Parse a story/play into character cards (names, roles). Local heuristics, no cloud.', {
    text: { type: 'string' },
  }, ['text']),
  fn('workspace_list', 'List files in the isolated workspace .local/work.'),
  fn('workspace_read', 'Read a UTF-8 file from .local/work.', {
    path: { type: 'string' },
  }, ['path']),
  fn('workspace_write', 'Write a UTF-8 file into .local/work only (notes, drafts, parse dumps).', {
    path: { type: 'string' },
    content: { type: 'string' },
  }, ['path', 'content']),
  fn('inspect_file', 'Extract PDF/Word/PPTX/XLSX/code. Images: no vision on qwen3.', {
    path: { type: 'string' },
  }, ['path']),
  fn('generate_image', 'Local txt2img. A1111 :7860 or Python SD-Turbo. Unloads Ollama first. offload=true: rest of model in RAM if VRAM is tight.', {
    prompt: { type: 'string' },
    width: { type: 'number' },
    height: { type: 'number' },
    offload: { type: 'boolean' },
  }, ['prompt']),
  fn('list_dir', 'List a directory (Nova / GitHub / .local/work). Skip node_modules.', {
    path: { type: 'string' },
  }),
  fn('glob_files', 'Find files by glob, e.g. **/*.mjs or src/*.js', {
    glob: { type: 'string' },
    path: { type: 'string', description: 'Root folder. Default Nova repo.' },
  }, ['glob']),
  fn('grep', 'Search file contents with a JS regex. Not a guess: real hits with path:line.', {
    pattern: { type: 'string' },
    path: { type: 'string' },
    glob: { type: 'string' },
  }, ['pattern']),
  fn('read_file', 'Read a text file with line numbers. Use offset/limit for large files. Like Cursor Read.', {
    path: { type: 'string' },
    offset: { type: 'number' },
    limit: { type: 'number' },
  }, ['path']),
  fn('write_file', 'Write a text file under Nova/GitHub/.local/work. Creates folders. Not .env / .git.', {
    path: { type: 'string' },
    content: { type: 'string' },
  }, ['path', 'content']),
  fn('edit_file', 'Replace exact old_string with new_string in a file. Fails if old_string is missing or not unique (unless replaceAll).', {
    path: { type: 'string' },
    old_string: { type: 'string' },
    new_string: { type: 'string' },
    replaceAll: { type: 'boolean' },
  }, ['path', 'old_string', 'new_string']),
  fn('memory_add', 'Append a short memory line the agent can recall later.', {
    note: { type: 'string' },
  }, ['note']),
  fn('memory_recall', 'Read recent saved memories.'),
  fn('calc', 'Evaluate a simple arithmetic expression like (2+3)*4.', {
    expression: { type: 'string' },
  }, ['expression']),
  fn('set_profile', 'Switch home-agent profile: scientist | coder | ops | writer | desk.', {
    id: { type: 'string' },
  }, ['id']),
  fn('set_policy', 'verifiedOnly, noStubs, temperature 0..1, numGpu: -1 all VRAM, 0 = CPU+RAM (slow), 12–28 = split layers.', {
    verifiedOnly: { type: 'boolean' },
    noStubs: { type: 'boolean' },
    temperature: { type: 'number' },
    numGpu: { type: 'number', description: '-1 GPU, 0 RAM/CPU, or layer count on GPU' },
  }),
  fn('git_status', 'git status in a repo (default Nova). Does not mutate.'),
  fn('git_diff', 'git diff. Read-only.', {
    path: { type: 'string', description: 'Repo folder. Default Nova.' },
  }),
  fn('git_log', 'git log -15 --oneline. Read-only.', {
    path: { type: 'string' },
  }),
  fn('gh_status', 'GitHub CLI auth status. Honest if gh is missing.'),
  fn('gh_repo', 'Current GitHub repo via gh repo view.'),
  fn('vercel_whoami', 'Vercel CLI login name. Honest if vercel is missing.'),
  fn('gcloud_status', 'Google Cloud CLI auth. Honest if gcloud is missing.'),
  fn('http_probe', 'GET a URL and return status + first text. Prefer this over guessing if a server is up.', {
    url: { type: 'string' },
  }, ['url']),
  fn('ui_test', 'Playwright smoke on localhost only: open URL, optional click/type by CSS selector. Not OS mouse.', {
    url: { type: 'string' },
    click: { type: 'string' },
    type: { type: 'string' },
    text: { type: 'string' },
  }, ['url']),
  fn('run_repo_tests', 'Run node tests/llm-agent-smoke.mjs and parse-roles-smoke.mjs in this repo.'),
  fn('train_add', 'Append a training pair for later ollama create / LoRA. mode: ACT | PARSE | TOOL.', {
    mode: { type: 'string' },
    user: { type: 'string' },
    assistant: { type: 'string' },
  }, ['mode', 'user', 'assistant']),
  fn('train_list', 'Count and show last training pairs in tools/train/home-dataset.jsonl.'),
  fn('terminal', 'Real PowerShell on this PC. stdout/stderr come back. cwd: Nova repo, GitHub folder, .local/work, or tools/agent-plugins. Use this instead of pretending a CLI exists.', {
    command: { type: 'string', description: 'PowerShell command, e.g. ollama list; npm install jszip' },
    cwd: { type: 'string', description: 'Working directory. Default: Nova repo root.' },
    timeoutMs: { type: 'number', description: 'Kill after this many ms. Default 60000, max 180000.' },
  }, ['command']),
  fn('plugin_list', 'List loaded agent plugins from tools/agent-plugins/*.mjs'),
  fn('plugin_reload', 'Reload plugin .mjs files after you wrote or npm-installed them.'),
  fn('npm_install', 'npm install a package into tools/agent-plugins (real install, then write a .mjs plugin that imports it).', {
    package: { type: 'string', description: 'npm package name, e.g. jszip' },
  }, ['package']),
];

const TOOL_HANDLERS = {
  async ollama_status() {
    const version = await ollamaJson('/api/version').catch(() => ({}));
    const names = await listModelNames();
    return {
      ok: true,
      host: OLLAMA_HOST,
      version: version.version || '',
      talkModel: getTalkModel() || TALK_DEFAULT,
      agentModel: pickAgentModel(names),
      pulled: names,
    };
  },
  async list_models() {
    const data = await ollamaJson('/api/tags');
    return {
      ok: true,
      models: (data.models || []).map((item) => ({
        name: item.name,
        size: item.size,
        digest: String(item.digest || '').slice(0, 12),
      })),
    };
  },
  async running_models() {
    const data = await ollamaJson('/api/ps');
    return {
      ok: true,
      models: (data.models || []).map((item) => ({
        name: item.name,
        size: item.size,
        processor: item.processor,
        until: item.expires_at,
      })),
    };
  },
  async show_model({ name }) {
    const data = await ollamaJson('/api/show', { method: 'POST', body: { name: String(name || '') } });
    return {
      ok: true,
      name,
      family: data.details?.family || data.model_info?.['general.architecture'] || '',
      parameterSize: data.details?.parameter_size || '',
      quantization: data.details?.quantization_level || '',
      context: data.model_info?.['llama.context_length'] || data.model_info?.['qwen2.context_length'] || '',
    };
  },
  async set_talk_model({ name }) {
    const want = String(name || '').trim();
    const names = await listModelNames();
    if (!hasModel(names, want)) return { ok: false, error: `Модель ${want} не скачана. Сначала pull_model.` };
    state.talkModel = names.find((n) => n === want || n.startsWith(`${want}:`)) || want;
    saveState();
    return { ok: true, talkModel: state.talkModel };
  },
  async set_agent_model({ name }) {
    const want = String(name || '').trim();
    if (/^nova-prince/i.test(want)) {
      return { ok: false, error: 'nova-prince — актёр, не агент. Возьми qwen2.5:7b или другую chat-модель.' };
    }
    const names = await listModelNames();
    if (!hasModel(names, want)) return { ok: false, error: `Модель ${want} не скачана.` };
    state.agentModel = names.find((n) => n === want || n.startsWith(`${want}:`)) || want;
    saveState();
    return { ok: true, agentModel: state.agentModel };
  },
  async chat_test({ name, prompt }) {
    const model = String(name || getTalkModel() || TALK_DEFAULT).trim();
    const data = await ollamaJson('/api/chat', {
      method: 'POST',
      timeoutMs: 45000,
      body: {
        model,
        stream: false,
        messages: [
          { role: 'system', content: 'Reply with one short sentence.' },
          { role: 'user', content: String(prompt || 'ping').slice(0, 200) },
        ],
        options: { num_predict: 32, temperature: 0.2 },
      },
    });
    return { ok: true, model, text: String(data?.message?.content || '').slice(0, 400) };
  },
  async unload_model({ name }) {
    const model = String(name || '').trim();
    await ollamaJson('/api/generate', {
      method: 'POST',
      body: { model, keep_alive: 0, prompt: '' },
    });
    return { ok: true, unloaded: model };
  },
  async pull_model({ name }) {
    const model = String(name || '').trim();
    if (!/^[A-Za-z0-9._:-]{3,80}$/.test(model)) return { ok: false, error: 'Неверное имя модели.' };
    const data = await ollamaJson('/api/pull', {
      method: 'POST',
      timeoutMs: 600000,
      body: { name: model, stream: false },
    });
    return { ok: true, name: model, status: data.status || 'done' };
  },
  async rebuild_actor_model() {
    const script = path.join(ROOT, 'tools', 'train', 'create-model.mjs');
    const output = await runNode(script, 180000);
    return { ok: output.code === 0, code: output.code, log: preview(output.log, 1500) };
  },
  async list_tools() {
    return {
      ok: true,
      isolated: true,
      workspace: '.local/work',
      plugins: 'tools/agent-plugins',
      tools: getAgentTools().map((item) => ({
        name: item.function.name,
        about: item.function.description,
      })),
    };
  },
  async datetime_now() {
    const now = new Date();
    return { ok: true, iso: now.toISOString(), local: now.toString() };
  },
  async web_search({ query }) {
    const q = String(query || '').trim();
    if (q.length < 2) return { ok: false, error: 'Нужен поисковый запрос.' };
    const body = new URLSearchParams({ q });
    const response = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'NovaHomeAgent/1.0',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(18000),
    });
    const html = await response.text();
    const rows = [];
    const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = re.exec(html)) && rows.length < 6) {
      let href = match[1];
      try {
        const u = new URL(href, 'https://duckduckgo.com');
        href = u.searchParams.get('uddg') || href;
      } catch {}
      rows.push({ title: stripHtml(match[2]).slice(0, 160), url: href });
    }
    if (!rows.length) return { ok: false, error: 'Поиск пуст или DuckDuckGo не ответил.' };
    return { ok: true, query: q, results: rows };
  },
  async web_fetch({ url }) {
    const href = String(url || '').trim();
    const got = await httpText(href);
    if (!got.ok) return { ok: false, status: got.status, url: got.url, error: `HTTP ${got.status}` };
    return { ok: true, url: got.url, text: stripHtml(got.body).slice(0, 6000) };
  },
  async wikipedia({ title, lang }) {
    const name = String(title || '').trim();
    const language = /^en$/i.test(String(lang || '')) ? 'en' : 'ru';
    const href = `https://${language}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(name)}`;
    const got = await httpText(href, { maxBytes: 40_000 });
    const json = JSON.parse(got.body || '{}');
    if (!got.ok || json.type === 'https://mediawiki.org/wiki/HyperSwitch/errors/not_found') {
      return { ok: false, error: json.detail || `Нет статьи «${name}»` };
    }
    return {
      ok: true,
      title: json.title || name,
      url: json.content_urls?.desktop?.page || href,
      extract: String(json.extract || '').slice(0, 1800),
    };
  },
  async parse_text({ text }) {
    try {
      const parsed = parseScenario(String(text || ''));
      return {
        ok: true,
        characters: (parsed.characters || []).map((row) => ({
          name: row.name,
          role: row.role || '',
          pronoun: row.pronoun || '',
        })),
        world: parsed.world?.title || parsed.world?.mood || '',
      };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  },
  async workspace_list() {
    ensureWork();
    const names = fs.readdirSync(WORK_ROOT, { withFileTypes: true }).slice(0, 80).map((item) => (
      item.isDirectory() ? `${item.name}/` : item.name
    ));
    return { ok: true, path: '.local/work', files: names };
  },
  async workspace_read({ path: rel }) {
    const file = safeWorkPath(rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { ok: false, error: 'Нет такого файла.' };
    return { ok: true, path: rel, text: fs.readFileSync(file, 'utf8').slice(0, 12000) };
  },
  async workspace_write({ path: rel, content }) {
    const file = safeWorkPath(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(content || '').slice(0, 40_000), 'utf8');
    return { ok: true, path: rel, bytes: Buffer.byteLength(String(content || '')) };
  },
  async inspect_file({ path: rel }) {
    try {
      return await inspectFile(rel);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  },
  async generate_image({ prompt, width, height, offload } = {}) {
    return generateImage({ prompt, width, height, offload });
  },
  async list_dir({ path: rel } = {}) {
    try {
      const dir = resolveTreePath(rel || ROOT);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { ok: false, error: 'Нет каталога.' };
      const names = fs.readdirSync(dir, { withFileTypes: true })
        .filter((item) => !SKIP_DIR.has(item.name))
        .slice(0, 120)
        .map((item) => (item.isDirectory() ? `${item.name}/` : item.name));
      return { ok: true, path: dir, files: names };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async glob_files({ glob, path: rel } = {}) {
    try {
      const files = walkFiles(rel || ROOT, { glob: glob || '**/*', max: 200 });
      return { ok: true, glob, count: files.length, files: files.slice(0, 200) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async grep({ pattern, path: rel, glob } = {}) {
    let re;
    try {
      re = new RegExp(String(pattern || ''), 'i');
    } catch {
      return { ok: false, error: 'Неверная регулярка.' };
    }
    try {
      const files = walkFiles(rel || ROOT, { glob: glob || '**/*.{js,mjs,ts,tsx,json,md,html,css,py}', max: 220 });
      const hits = [];
      for (const file of files) {
        if (hits.length >= 60) break;
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        const lines = text.split(/\r?\n/);
        lines.forEach((line, i) => {
          if (hits.length >= 60) return;
          if (re.test(line)) hits.push({ path: file, line: i + 1, text: line.slice(0, 240) });
        });
      }
      return { ok: true, pattern, count: hits.length, hits };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async read_file({ path: rel, offset, limit } = {}) {
    try {
      const file = resolveInspectPath(rel);
      return readTextFile(file, { offset, limit });
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async write_file({ path: rel, content } = {}) {
    try {
      const raw = String(rel || '').trim();
      const file = assertAllowedPath(path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const body = String(content || '').slice(0, 80_000);
      fs.writeFileSync(file, body, 'utf8');
      return { ok: true, path: file, bytes: Buffer.byteLength(body) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async edit_file({ path: rel, old_string, new_string, replaceAll } = {}) {
    try {
      const file = resolveInspectPath(rel);
      const before = fs.readFileSync(file, 'utf8');
      const old = String(old_string || '');
      const next = String(new_string || '');
      if (!old) return { ok: false, error: 'Нужен old_string.' };
      const count = before.split(old).length - 1;
      if (!count) return { ok: false, error: 'old_string не найден.' };
      if (count > 1 && !replaceAll) return { ok: false, error: `old_string встречается ${count} раз. Уточни или replaceAll.` };
      const after = replaceAll ? before.split(old).join(next) : before.replace(old, next);
      fs.writeFileSync(file, after, 'utf8');
      return { ok: true, path: file, replacements: replaceAll ? count : 1 };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async memory_add({ note }) {
    ensureWork();
    const line = JSON.stringify({ at: new Date().toISOString(), note: String(note || '').slice(0, 500) });
    fs.appendFileSync(path.join(WORK_ROOT, 'memory.jsonl'), `${line}\n`);
    return { ok: true };
  },
  async memory_recall() {
    ensureWork();
    const file = path.join(WORK_ROOT, 'memory.jsonl');
    if (!fs.existsSync(file)) return { ok: true, notes: [] };
    const notes = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).slice(-20).map((row) => {
      try { return JSON.parse(row); } catch { return { note: row }; }
    });
    return { ok: true, notes };
  },
  async calc({ expression }) {
    const expr = String(expression || '').trim();
    if (!/^[0-9+\-*/().\s]+$/.test(expr) || expr.length > 80) {
      return { ok: false, error: 'Только простая арифметика.' };
    }
    const value = Function(`"use strict"; return (${expr})`)();
    if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, error: 'Не число.' };
    return { ok: true, expression: expr, value };
  },
  async set_profile({ id }) {
    const next = AGENT_PROFILES[String(id || '').trim()];
    if (!next) return { ok: false, error: `Нет профиля ${id}. Доступны: ${Object.keys(AGENT_PROFILES).join(', ')}` };
    state.profile = next.id;
    state.verifiedOnly = next.verifiedOnly;
    state.noStubs = next.noStubs;
    state.temperature = next.temperature;
    saveState();
    return { ok: true, profile: next.id, verifiedOnly: state.verifiedOnly, noStubs: state.noStubs, temperature: state.temperature };
  },
  async set_policy({ verifiedOnly, noStubs, temperature, numGpu }) {
    if (typeof verifiedOnly === 'boolean') state.verifiedOnly = verifiedOnly;
    if (typeof noStubs === 'boolean') state.noStubs = noStubs;
    if (Number.isFinite(Number(temperature))) {
      state.temperature = Math.min(1, Math.max(0, Number(temperature)));
    }
    if (Number.isFinite(Number(numGpu))) {
      state.numGpu = Math.min(99, Math.max(-1, Math.round(Number(numGpu))));
    }
    saveState();
    return {
      ok: true,
      profile: state.profile,
      verifiedOnly: state.verifiedOnly,
      noStubs: state.noStubs,
      temperature: policyTemperature(),
      numGpu: policyNumGpu(),
    };
  },
  async git_status({ path: rel } = {}) {
    try {
      const dir = resolveTreePath(rel || ROOT);
      return runCli('git', ['-C', dir, 'status', '-sb', '-uall'], 15000);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async git_diff({ path: rel } = {}) {
    try {
      const dir = resolveTreePath(rel || ROOT);
      return runCli('git', ['-C', dir, 'diff', '--stat', 'HEAD'], 20000);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async git_log({ path: rel } = {}) {
    try {
      const dir = resolveTreePath(rel || ROOT);
      return runCli('git', ['-C', dir, 'log', '-15', '--oneline'], 15000);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  },
  async gh_status() {
    return runCli('gh', ['auth', 'status'], 15000);
  },
  async gh_repo() {
    return runCli('gh', ['repo', 'view', '--json', 'name,url,defaultBranchRef'], 20000);
  },
  async vercel_whoami() {
    return runCli('vercel', ['whoami'], 20000);
  },
  async gcloud_status() {
    return runCli('gcloud', ['auth', 'list', '--format=json'], 20000);
  },
  async http_probe({ url }) {
    const href = String(url || '').trim();
    const got = await httpText(href, { timeoutMs: 12000, maxBytes: 4000 });
    return {
      ok: got.ok,
      status: got.status,
      url: got.url,
      text: stripHtml(got.body).slice(0, 800),
    };
  },
  async ui_test({ url, click, type, text }) {
    const href = String(url || '').trim();
    let parsed;
    try { parsed = new URL(href); } catch { return { ok: false, error: 'Нужен URL.' }; }
    if (!/^https?:$/.test(parsed.protocol) || !/^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname)) {
      return { ok: false, error: 'ui_test только для localhost / 127.0.0.1 — не произвольный экран.' };
    }
    let playwright;
    try {
      playwright = await import('playwright');
    } catch {
      return { ok: false, error: 'Playwright не установлен. В репо: npm i (devDependency playwright).' };
    }
    const browser = await playwright.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const response = await page.goto(parsed.href, { timeout: 20000, waitUntil: 'domcontentloaded' });
      if (click) await page.click(String(click), { timeout: 8000 });
      if (type && text) await page.fill(String(type), String(text).slice(0, 200));
      const title = await page.title();
      return { ok: true, status: response?.status() || 0, title, url: page.url() };
    } finally {
      await browser.close();
    }
  },
  async run_repo_tests() {
    const a = await runNode(path.join(ROOT, 'tests', 'llm-agent-smoke.mjs'), 30000);
    const b = await runNode(path.join(ROOT, 'tests', 'parse-roles-smoke.mjs'), 15000);
    return {
      ok: a.code === 0 && b.code === 0,
      llmAgent: { code: a.code, log: preview(a.log, 600) },
      parseRoles: { code: b.code, log: preview(b.log, 400) },
    };
  },
  async train_add({ mode, user, assistant }) {
    const kind = String(mode || '').trim().toUpperCase();
    if (!['ACT', 'PARSE', 'TOOL'].includes(kind)) return { ok: false, error: 'mode: ACT | PARSE | TOOL' };
    const row = {
      mode: kind,
      profile: state.profile || 'scientist',
      user: String(user || '').slice(0, 2000),
      assistant: String(assistant || '').slice(0, 2000),
      at: new Date().toISOString(),
    };
    const file = path.join(ROOT, 'tools', 'train', 'home-dataset.jsonl');
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    return { ok: true, file: 'tools/train/home-dataset.jsonl' };
  },
  async train_list() {
    const file = path.join(ROOT, 'tools', 'train', 'home-dataset.jsonl');
    if (!fs.existsSync(file)) return { ok: true, count: 0, last: [] };
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    const last = lines.slice(-8).map((row) => {
      try { return JSON.parse(row); } catch { return { raw: row }; }
    });
    return { ok: true, count: lines.length, last };
  },
  async terminal({ command, cwd, timeoutMs }) {
    const line = String(command || '').trim();
    if (!line) return { ok: false, error: 'Нужна команда.' };
    if (line.length > 4000) return { ok: false, error: 'Команда слишком длинная.' };
    if (forbiddenCommand(line)) return { ok: false, error: 'Команда блокирована: разрушение системы / диск.' };
    let dir;
    try {
      dir = safeCwd(cwd);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    const wait = Math.min(180000, Math.max(5000, Number(timeoutMs) || 60000));
    return runShell(line, dir, wait);
  },
  async plugin_list() {
    return {
      ok: true,
      dir: 'tools/agent-plugins',
      plugins: pluginToolDefs.map((item) => item.function.name),
      files: fs.existsSync(PLUGIN_DIR) ? fs.readdirSync(PLUGIN_DIR).filter((name) => name.endsWith('.mjs')) : [],
      errors: pluginErrors,
    };
  },
  async plugin_reload() {
    return loadPlugins();
  },
  async npm_install({ package: pkg }) {
    const name = String(pkg || '').trim();
    if (!/^(@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(name)) {
      return { ok: false, error: 'Неверное имя npm-пакета.' };
    }
    ensurePluginRoot();
    return runCli('npm', ['install', name, '--prefix', PLUGIN_DIR], 180000);
  },
};

function policyTemperature() {
  if (Number.isFinite(state.temperature)) return state.temperature;
  return resolveProfile(state.profile).temperature;
}

function policyNumGpu() {
  if (Number.isFinite(state.numGpu)) return state.numGpu;
  return -1;
}

function runShell(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command', command,
    ], {
      cwd,
      windowsHide: true,
      env: spawnEnv(),
    });
    let log = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({
        ok: false,
        error: `timeout ${timeoutMs}ms`,
        cwd,
        command,
        log: log.slice(0, 8000),
      });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, cwd, command, error: error.message || String(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        cwd,
        command,
        log: log.trim().slice(0, 8000),
      });
    });
  });
}

function runCli(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, cwd: ROOT, env: spawnEnv() });
    let log = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: `timeout ${cmd}`, log: log.slice(0, 1500) });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      const missing = error?.code === 'ENOENT';
      resolve({
        ok: false,
        installed: !missing,
        error: missing ? `Команда ${cmd} не установлена на этом ПК.` : (error.message || String(error)),
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, log: log.trim().slice(0, 2500) });
    });
  });
}

function runNode(script, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      windowsHide: true,
      env: spawnEnv(),
    });
    let log = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: 1, log: `${log}\n(timeout ${timeoutMs}ms)` });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, log });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, log: error.message });
    });
  });
}

export async function runAgentTool(name, args = {}) {
  const handler = TOOL_HANDLERS[name] || pluginHandlers[name];
  if (!handler) return { ok: false, error: `Нет инструмента ${name}` };
  try {
    return await handler(args || {});
  } catch (error) {
    const msg = error?.message || String(error);
    const ollamaDown = error?.source === 'ollama' && /fetch failed|ECONNREFUSED|aborted|TimeoutError|Ollama HTTP/i.test(msg);
    return { ok: false, error: ollamaDown ? 'Ollama не запущена. Открой приложение Ollama и повтори.' : msg };
  }
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function extractToolCalls(message) {
  const official = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (official.length) {
    return official.map((item) => ({
      name: item?.function?.name || item?.name || '',
      arguments: parseArgs(item?.function?.arguments || item?.arguments),
    })).filter((item) => item.name);
  }
  const text = String(message?.content || '');
  const blocks = [...text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)];
  const fromXml = [];
  for (const block of blocks) {
    try {
      const parsed = JSON.parse(block[1]);
      const name = parsed.name || parsed.function;
      if (name) fromXml.push({ name, arguments: parsed.arguments || parsed.parameters || {} });
    } catch {}
  }
  return fromXml;
}

function buildAgentSystem() {
  const profile = resolveProfile(state.profile);
  const verified = state.verifiedOnly !== false;
  const noStubs = state.noStubs !== false;
  return [
    'Ты coding-agent на этом ПК (как Cursor, локально). Мозг — qwen3:8b в Ollama, не облако.',
    'Рабочий цикл: glob/grep → read_file/inspect_file → edit_file/write_file → terminal. Не угадывай файлы.',
    `Профиль: ${profile.title} (${profile.id}).`,
    profile.rules,
    verified
      ? 'Политика verifiedOnly: факты только из tool. Иначе явно «не проверено».'
      : 'Политика verifiedOnly выкл: можно рассуждать, но не выдавай догадку за факт.',
    noStubs
      ? 'Политика noStubs: никаких заглушек, fake success, пустых кнопок.'
      : '',
    'Мышью по Windows не управляешь. Тест UI — ui_test только localhost.',
    'Есть настоящий terminal (PowerShell) и прямая консоль на /agent/. Не имитируй CLI: запусти команду.',
    'Картинка — только generate_image (A1111 или SD-Turbo). Не описывай картинку как будто файл уже есть.',
    'Плагины: tools/agent-plugins/*.mjs (export const plugin). npm_install + plugin_reload.',
    'Обучение: train_add / train_list / rebuild_actor_model.',
    'Отвечай по-русски. После tools — 2–8 предложений.',
  ].filter(Boolean).join('\n');
}

export async function snapshotAgent() {
  const status = await runAgentTool('ollama_status');
  const profile = resolveProfile(state.profile);
  const brain = status.agentModel || pickAgentModel(status.pulled || []);
  const actor = getTalkModel() || TALK_DEFAULT;
  const access = probeAccess();
  return {
    ok: Boolean(status.ok),
    host: OLLAMA_HOST,
    talkModel: actor,
    agentModel: brain,
    profile: profile.id,
    profiles: Object.values(AGENT_PROFILES).map((item) => ({
      id: item.id,
      title: item.title,
      about: item.rules.split('\n')[0],
    })),
    verifiedOnly: state.verifiedOnly !== false,
    noStubs: state.noStubs !== false,
    temperature: policyTemperature(),
    numGpu: policyNumGpu(),
    tools: getAgentTools().map((item) => item.function.name),
    groups: TOOL_GROUPS,
    access,
    structure: {
      brain,
      actor,
      fallback: 'qwen2.5:7b',
      desk: '/agent/',
      stage: '/',
      workshop: '/scenario/',
      work: '.local/work',
      plugins: 'tools/agent-plugins',
      github: GITHUB_ROOT,
      root: ROOT,
      workAbs: WORK_ROOT,
      pluginAbs: PLUGIN_DIR,
      consoles: ['chat', 'powershell'],
    },
    ollama: status,
  };
}

export async function runLlmAgent({ message, history = [], profile, verifiedOnly, noStubs } = {}) {
  const user = String(message || '').trim();
  if (!user) throw new Error('Нужна реплика.');
  if (profile) await runAgentTool('set_profile', { id: profile });
  if (typeof verifiedOnly === 'boolean' || typeof noStubs === 'boolean') {
    await runAgentTool('set_policy', { verifiedOnly, noStubs });
  }
  const names = await listModelNames().catch(() => []);
  if (!names.length) throw new Error('Ollama не отвечает. Запусти Ollama и обнови страницу.');
  const model = pickAgentModel(names);
  if (!model || !hasModel(names, model)) {
    throw new Error('Нет chat-модели для агента. Скачай qwen3:8b.');
  }

  const messages = [
    { role: 'system', content: buildAgentSystem() },
    ...(Array.isArray(history) ? history.slice(-8) : []).map((item) => ({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: String(item.content || '').slice(0, 800),
    })),
    { role: 'user', content: user.slice(0, 2000) },
  ];

  const toolsUsed = [];
  let text = '';
  for (let round = 0; round < 8; round += 1) {
    const data = await ollamaJson('/api/chat', {
      method: 'POST',
      timeoutMs: 90000,
      body: {
        model,
        stream: false,
        tools: getAgentTools(),
        messages,
        options: { temperature: policyTemperature(), num_predict: 420, num_ctx: 8192, num_gpu: policyNumGpu() },
      },
    });
    const msg = data?.message || {};
    const calls = extractToolCalls(msg);
    if (!calls.length) {
      text = String(msg.content || '').replace(/<tool_call>[\s\S]*<\/tool_call>/gi, '').trim();
      break;
    }
    messages.push({
      role: 'assistant',
      content: String(msg.content || ''),
      tool_calls: msg.tool_calls || calls.map((item) => ({
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      })),
    });
    for (const call of calls) {
      const result = await runAgentTool(call.name, call.arguments);
      toolsUsed.push({
        name: call.name,
        ok: Boolean(result.ok),
        preview: preview(result, 400),
        url: result.url || '',
      });
      messages.push({
        role: 'tool',
        content: JSON.stringify(result).slice(0, 4000),
      });
    }
  }
  if (!text) {
    text = toolsUsed.length
      ? `Сделал: ${toolsUsed.map((item) => item.name).join(', ')}.`
      : 'Модель агента не вернула текст. Проверь, что Ollama жива и qwen3:8b скачан.';
  }
  return {
    ok: true,
    text: text.slice(0, 2000),
    model,
    talkModel: getTalkModel() || TALK_DEFAULT,
    profile: resolveProfile(state.profile).id,
    verifiedOnly: state.verifiedOnly !== false,
    noStubs: state.noStubs !== false,
    toolsUsed,
  };
}

await loadPlugins();

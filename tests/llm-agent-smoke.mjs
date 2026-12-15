import assert from 'node:assert/strict';
import { AGENT_TOOLS, runAgentTool } from '../api/llm-agent.mjs';
import { AGENT_PROFILES } from '../api/agent-profiles.mjs';

const names = AGENT_TOOLS.map((item) => item.function.name);
assert.equal(new Set(names).size, names.length, 'duplicate tool names');
for (const need of ['web_search', 'parse_text', 'set_profile', 'git_status', 'gh_status', 'ui_test', 'train_add', 'terminal', 'npm_install', 'plugin_reload', 'inspect_file', 'grep', 'glob_files', 'read_file', 'write_file', 'edit_file', 'git_diff', 'generate_image']) {
  assert.ok(names.includes(need), `missing ${need}`);
}
assert.ok(AGENT_PROFILES.scientist.verifiedOnly);
assert.ok(AGENT_PROFILES.coder.noStubs);

const missing = await runAgentTool('no_such_tool');
assert.equal(missing.ok, false);

const clock = await runAgentTool('datetime_now');
assert.equal(clock.ok, true);

const pigs = await runAgentTool('parse_text', {
  text: 'Жили-были три поросёнка. Ниф-Ниф сказал: солома. Нуф-Нуф сказал: прутья. Наф-Наф сказал: камень. Волк пришёл и сказал: пустите.',
});
assert.equal(pigs.ok, true);
assert.ok((pigs.characters || []).length >= 3, `pigs ${JSON.stringify(pigs.characters)}`);

const badUi = await runAgentTool('ui_test', { url: 'https://example.com' });
assert.equal(badUi.ok, false);

const shell = await runAgentTool('terminal', { command: 'Write-Output nova-shell-ok' });
assert.equal(shell.ok, true, shell.error || shell.log);
assert.ok(/nova-shell-ok/.test(shell.log || ''), shell.log);

const blocked = await runAgentTool('terminal', { command: 'shutdown /s /t 0' });
assert.equal(blocked.ok, false);

const ollamaPath = await runAgentTool('terminal', { command: 'Get-Command ollama | Select-Object -ExpandProperty Source' });
assert.equal(ollamaPath.ok, true, ollamaPath.error || ollamaPath.log);

const inspected = await runAgentTool('inspect_file', { path: 'package.json' });
assert.equal(inspected.ok, true, inspected.error);
assert.ok(/spatial-ai-companion/.test(inspected.text || ''), 'inspect package.json');

const found = await runAgentTool('grep', { pattern: 'AGENT_TOOLS', glob: 'api/*.mjs' });
assert.equal(found.ok, true, found.error);
assert.ok((found.hits || []).length >= 1, 'grep AGENT_TOOLS');

const globbed = await runAgentTool('glob_files', { glob: 'api/*.mjs' });
assert.ok((globbed.files || []).some((item) => /llm-agent\.mjs$/i.test(item)), globbed.error || 'glob api');

const written = await runAgentTool('write_file', { path: '.local/work/pack-smoke.txt', content: 'alpha\n' });
assert.equal(written.ok, true, written.error);
const edited = await runAgentTool('edit_file', { path: '.local/work/pack-smoke.txt', old_string: 'alpha', new_string: 'beta' });
assert.equal(edited.ok, true, edited.error);
const reread = await runAgentTool('read_file', { path: '.local/work/pack-smoke.txt' });
assert.ok(/beta/.test(reread.text || ''), reread.text);

const status = await runAgentTool('ollama_status');
assert.equal(typeof status.ok, 'boolean');
if (!status.ok) assert.ok(status.error, 'down ollama must explain why');

console.log('llm-agent smoke: ok', names.length, 'tools');

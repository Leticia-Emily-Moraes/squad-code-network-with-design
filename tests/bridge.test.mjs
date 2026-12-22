// Bridge integration tests: `node --test tests/`. Uses tests/fake-claude.mjs, so no API calls are made.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import tls from 'node:tls';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4400 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = prefix => mkdtempSync(path.join(tmpdir(), prefix));
const home = tmp('squad-home-');
const workdir = tmp('squad-work-');
// The server's own temp folder (squad-code-*) goes inside this one, so tests can reach it and nothing leaks into %TEMP%.
const tempRoot = tmp('squad-tmp-');
// Per-project folders go here instead of ./projects in the repo.
const projectsRoot = tmp('squad-projects-');
// The SQLite database (squad.db) goes here instead of ./data in the repo.
const dataRoot = tmp('squad-data-');
const extraDirs = [], bridges = [];
let server, token, nextPort = PORT + 1;

/** Starts a bridge on its own port with `dataDir` as the database folder; several starts on one folder test restarts. */
async function startBridge(dataDir, port = nextPort++, extraEnv = {}) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port', String(port)], {
    cwd: workdir,
    env: { ...process.env, TEMP: tempRoot, TMP: tempRoot, TMPDIR: tempRoot, SQUAD_HOME: home, SQUAD_PROJECTS_DIR: projectsRoot, SQUAD_DATA_DIR: dataDir, SQUAD_CLAUDE_BIN: path.join(ROOT, 'tests', 'fake-claude.mjs'), SQUAD_PRINT_TOKEN: '1', SQUAD_ENV_FILE: '', SQUAD_SMTP_USER: '', SQUAD_SMTP_PASS: '', SQUAD_NOTIFY_EMAIL: '', ...extraEnv },
  });
  let out = '';
  const tok = await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { out += d; const m = out.match(/TOKEN=(\w+)/); if (m) resolve(m[1]); });
    proc.stderr.on('data', d => { out += d; });
    proc.on('exit', code => reject(new Error(`server exited ${code}\n${out}`)));
    setTimeout(() => reject(new Error(`server start timeout\n${out}`)), 10000);
  });
  const base = `http://127.0.0.1:${port}`;
  const b = {
    proc, token: tok, base, out: () => out,
    api: (p, init = {}) => fetch(base + p, { ...init, headers: { 'content-type': 'application/json', 'x-squad-token': tok, ...(init.headers || {}) } }),
    // Windows: a hard kill (no shutdown), like closing the terminal.
    stop: async () => { if (proc.exitCode === null) { const exited = new Promise(r => proc.once('exit', r)); proc.kill(); await exited; } },
  };
  bridges.push(b);
  return b;
}

before(async () => {
  const b = await startBridge(dataRoot, PORT);
  server = b.proc; token = b.token;
});
after(async () => {
  for (const b of bridges) await b.stop();
  // Windows may keep the dirs busy for a moment after the process exits.
  for (const dir of [home, workdir, tempRoot, projectsRoot, dataRoot, ...extraDirs]) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
});

const api = (p, init = {}) => fetch(BASE + p, { ...init, headers: { 'content-type': 'application/json', 'x-squad-token': token, ...(init.headers || {}) } });

async function collect(runId, base = BASE, tok = token) {
  const res = await fetch(`${base}/api/runs/${runId}/events?token=${tok}`);
  const text = await res.text();
  return text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
}
const pageTag = (html, id) => JSON.parse(html.match(new RegExp(`<script type="application/json" id="${id}">(.*?)</script>`, 's'))[1]);
const page = async (base = BASE) => (await fetch(base + '/')).text();

test('serves index with injected token', async () => {
  const html = await (await fetch(BASE + '/')).text();
  assert.match(html, new RegExp(`name="squad-bridge-token" content="${token}"`));
});

test('rejects missing token and foreign origin', async () => {
  assert.equal((await fetch(BASE + '/api/health')).status, 401);
  assert.equal((await api('/api/health', { headers: { origin: 'http://evil.example' } })).status, 403);
});

test('health reports fake claude version', async () => {
  const body = await (await api('/api/health')).json();
  assert.equal(body.ok, true);
  assert.match(body.claudeVersion, /9\.9\.9/);
  assert.equal(body.projectsDir, realpathSync.native(projectsRoot));
});

test('project runs get their own folder under the projects root, without the app CLAUDE.md or an enclosing git repo', async () => {
  const folder = 'op-001-atlas-commerce', dir = path.join(projectsRoot, folder);
  assert.equal(existsSync(dir), false);
  // The projects root inside a git repository, like projects/ inside a clone of this app.
  let git = true;
  try { execFileSync('git', ['init', '-q', projectsRoot], { stdio: 'ignore' }); } catch { git = false; }
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'build it GITCHECK', options: { project: folder, cwd: workdir } }) });
  assert.equal(res.status, 201, await res.clone().text());
  const { runId, args, cwd } = await res.json();
  assert.ok(existsSync(dir));
  assert.equal(cwd, realpathSync.native(dir));
  assert.equal(args[args.indexOf('--settings') + 1], '<settings-file>');
  const events = await collect(runId);
  const init = events.find(e => e.type === 'system' && e.subtype === 'init');
  assert.equal(init.cwd, realpathSync.native(dir));
  assert.ok(init.settings.claudeMdExcludes.includes(realpathSync.native(path.join(ROOT, 'CLAUDE.md')).replace(/\\/g, '/')));
  assert.equal(init.settings.permissions.blockReadsOutsideWorkingDirectories, true);
  // Token savings: no auto-memory, compaction at 200k and a 5 minute prompt cache; the project's CLAUDE.md stays (the run has tools).
  assert.equal(init.settings.autoMemoryEnabled, false);
  assert.ok(!init.settings.claudeMdExcludes.includes('**/CLAUDE.md'));
  assert.equal(init.compactWindow, process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '200000');
  assert.equal(init.cacheTtl, process.env.CLAUDE_CODE_PROMPT_CACHE_TTL || '5m');
  // The folder is its own repository and git stops at the projects root: the agents' git commands never reach the enclosing one.
  assert.ok(init.gitCeiling.split(path.delimiter).includes(realpathSync.native(projectsRoot)));
  if (git) {
    assert.ok(existsSync(path.join(dir, '.git')));
    assert.equal(path.resolve(init.gitTop).toLowerCase(), realpathSync.native(dir).toLowerCase());
  }
  rmSync(path.join(projectsRoot, '.git'), { recursive: true, force: true });
  assert.equal(events.at(-1).status, 'done');
  // A run without tools (chats, plan) leaves the project's own CLAUDE.md files out too: its context is all in the prompt.
  const chat = await (await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'oi', options: { project: folder, tools: [] } }) })).json();
  const chatInit = (await collect(chat.runId)).find(e => e.type === 'system' && e.subtype === 'init');
  assert.ok(chatInit.settings.claudeMdExcludes.includes('**/CLAUDE.md'));
  assert.equal(chatInit.settings.autoMemoryEnabled, false);
  // Runs without a project keep the plain cwd, no extra settings and no git ceiling.
  const plain = await (await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: { cwd: workdir } }) })).json();
  assert.ok(!plain.args.includes('--settings'));
  const plainInit = (await collect(plain.runId)).find(e => e.type === 'system' && e.subtype === 'init');
  assert.equal(plainInit.gitCeiling, process.env.GIT_CEILING_DIRECTORIES || null);
  // Neither a project nor a folder: refused, never run in the bridge's own folder.
  const none = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: {} }) });
  assert.equal(none.status, 400);
  assert.match((await none.json()).error, /pasta de projeto/);
});

test('squad colleagues go to claude as an --agents file, with forwarded subagent text on request', async () => {
  const agents = { argus: { description: 'ARGUS, arquiteto. Chame para decisões de arquitetura.', prompt: 'Você é o ARGUS.', tools: ['Read', 'Grep'], model: 'haiku', effort: 'low', color: 'ignored' }, echo: { description: 'ECHO, QA.' } };
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'implement', options: { cwd: workdir, agents, forwardSubagents: true, tools: ['Read', 'Agent'] } }) });
  assert.equal(res.status, 201, await res.clone().text());
  const { runId, args } = await res.json();
  assert.equal(args[args.indexOf('--agents') + 1], '<agents-json>');
  assert.ok(args.includes('--forward-subagent-text'));
  const events = await collect(runId);
  const init = events.find(e => e.type === 'system' && e.subtype === 'init');
  assert.equal(init.foregroundAgents, true, 'colleague calls must run in the foreground');
  assert.deepEqual(init.agents, { argus: { description: agents.argus.description, prompt: 'Você é o ARGUS.', tools: ['Read', 'Grep'], model: 'haiku', effort: 'low' }, echo: { description: 'ECHO, QA.', prompt: '' } });
  const call = events.find(e => e.type === 'assistant' && e.message.content.some(b => b.type === 'tool_use' && b.name === 'Agent'));
  assert.equal(call.message.content.find(b => b.name === 'Agent').input.subagent_type, 'argus');
  assert.ok(events.some(e => e.type === 'assistant' && e.parent_tool_use_id === 'call-1'));
  assert.ok(events.some(e => e.type === 'user' && e.message.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'call-1')));
  assert.equal(events.at(-1).status, 'done');
  // The temp file is removed when the run ends (asynchronously, right after the stream closes).
  const tmp = path.join(tempRoot, readdirSync(tempRoot).find(d => d.startsWith('squad-code-')));
  const left = () => readdirSync(tmp).filter(f => f.endsWith('.agents.json'));
  for (let i = 0; i < 20 && left().length; i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(left(), []);
  // forwardSubagents only with true.
  const plain = await (await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: { cwd: workdir, agents: { argus: agents.argus }, forwardSubagents: 'yes' } }) })).json();
  assert.ok(plain.args.includes('--agents') && !plain.args.includes('--forward-subagent-text'));
  const plainEvents = await collect(plain.runId);
  assert.ok(!plainEvents.some(e => e.parent_tool_use_id));
});

test('rejects invalid squad agent definitions', async () => {
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`a${i}`, { description: 'x' }]));
  for (const agents of [[], 'argus', { 'Bad Key': { description: 'x' } }, { argus: 'x' }, { argus: {} }, { argus: { description: 'x', tools: ['Bash; rm'] } }, { argus: { description: 'x', model: 'a b' } }, { argus: { description: 'x', effort: 'turbo' } }, many]) {
    const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: { cwd: workdir, agents } }) });
    assert.equal(res.status, 400, JSON.stringify(agents).slice(0, 80));
  }
});

test('rejects project folder names that are not plain slugs', async () => {
  for (const project of ['../escape', 'a/b', 'a\\b', 'CON', 'con', 'Op-001', '-x', 'a.b', 'x'.repeat(81)]) {
    const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: { project } }) });
    assert.equal(res.status, 400, project);
  }
  assert.ok(!existsSync(path.join(path.dirname(projectsRoot), 'escape')));
  assert.deepEqual(readdirSync(projectsRoot).filter(d => d !== 'op-001-atlas-commerce'), []);
});

test('run streams events and final result with system prompt and flags', async () => {
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello agent', systemPrompt: 'be brief', options: { cwd: workdir, model: 'haiku', permissionMode: 'acceptEdits', allowedTools: ['Read', 'Bash(git *)'] } }) });
  assert.equal(res.status, 201);
  const { runId, args } = await res.json();
  assert.ok(args.includes('--permission-mode') && args.includes('acceptEdits'));
  const events = await collect(runId);
  const init = events.find(e => e.type === 'system' && e.subtype === 'init');
  assert.equal(init.model, 'haiku');
  assert.equal(init.foregroundAgents, false);
  assert.ok(events.some(e => e.type === 'assistant'));
  const exit = events.at(-1);
  assert.equal(exit.type, 'exit');
  assert.equal(exit.status, 'done');
  assert.equal(exit.result, 'ECHO:hello agent|SYS:be brief');
  assert.equal(exit.costUsd, 0.001);
  // Tokens summed over every model of the run (modelUsage), the one that wrote the most named.
  assert.deepEqual(exit.usage, { input: 15, output: 6, cacheRead: 100, cacheWrite: 20, model: 'claude-fake' });
});

test('partial streams text deltas only when asked (chat runs)', async () => {
  const run = async options => { const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'chat', options: { cwd: workdir, ...options } }) }); assert.equal(res.status, 201); const { runId, args } = await res.json(); return { args, events: await collect(runId) }; };
  const live = await run({ partial: true, tools: [], permissionMode: 'dontAsk' });
  assert.ok(live.args.includes('--include-partial-messages'));
  const deltas = live.events.filter(e => e.type === 'stream_event' && e.event?.delta?.type === 'text_delta').map(e => e.event.delta.text);
  assert.equal(deltas.join(''), 'working');
  assert.equal(live.events.at(-1).status, 'done');
  const plain = await run({ partial: 'yes' });
  assert.ok(!plain.args.includes('--include-partial-messages'));
  assert.ok(!plain.events.some(e => e.type === 'stream_event'));
});

test('recreates its temp folder when it disappears', async () => {
  // OS temp cleanup can remove the (usually empty) folder while the bridge keeps running.
  const dirs = readdirSync(tempRoot).filter(d => d.startsWith('squad-code-'));
  assert.equal(dirs.length, 1);
  rmSync(path.join(tempRoot, dirs[0]), { recursive: true, force: true });
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'still there?', systemPrompt: 'soul of the agent', options: { cwd: workdir } }) });
  assert.equal(res.status, 201, await res.clone().text());
  const exit = (await collect((await res.json()).runId)).at(-1);
  assert.equal(exit.status, 'done');
  assert.equal(exit.result, 'ECHO:still there?|SYS:soul of the agent');
});

test('failed run reports error', async () => {
  const { runId } = await (await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'FAIL please', options: { cwd: workdir } }) })).json();
  const exit = (await collect(runId)).at(-1);
  assert.equal(exit.status, 'error');
  assert.equal(exit.isError, true);
});

test('cancel kills a running process', async () => {
  const { runId } = await (await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'SLEEP', options: { cwd: workdir } }) })).json();
  const pending = collect(runId);
  await new Promise(r => setTimeout(r, 400));
  await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
  const exit = (await pending).at(-1);
  assert.equal(exit.status, 'cancelled');
});

test('rejects invalid options', async () => {
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: { cwd: workdir, permissionMode: 'yolo' } }) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /permissão/);
  const res2 = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'x', options: { cwd: workdir, allowedTools: ['Bash; rm -rf /'] } }) });
  assert.equal(res2.status, 400);
  assert.match((await res2.json()).error, /Ferramenta/);
});

test('settings.json read/write with backup (user and project scope)', async () => {
  const empty = await (await api('/api/claude/settings?scope=user')).json();
  assert.equal(empty.exists, false);
  let res = await api('/api/claude/settings?scope=user', { method: 'PUT', body: JSON.stringify({ text: '{"model":"sonnet"}' }) });
  assert.equal((await res.json()).backup, null);
  res = await api('/api/claude/settings?scope=user', { method: 'PUT', body: JSON.stringify({ text: '{"model":"opus"}' }) });
  const saved = await res.json();
  assert.ok(saved.backup && existsSync(saved.backup));
  assert.deepEqual(JSON.parse(readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')), { model: 'opus' });
  assert.deepEqual(JSON.parse(readFileSync(saved.backup, 'utf8')), { model: 'sonnet' });

  res = await api(`/api/claude/settings?scope=project&cwd=${encodeURIComponent(workdir)}`, { method: 'PUT', body: JSON.stringify({ text: '{"permissions":{"allow":["Read"]}}' }) });
  assert.equal(res.status, 200);
  assert.ok(existsSync(path.join(workdir, '.claude', 'settings.json')));

  // A project folder that has no run yet: reading does not create it, saving does.
  const fresh = await (await api('/api/claude/settings?scope=local&project=op-002-loja')).json();
  assert.equal(fresh.exists, false);
  assert.equal(existsSync(path.join(projectsRoot, 'op-002-loja')), false);
  res = await api('/api/claude/settings?scope=project&project=op-002-loja', { method: 'PUT', body: JSON.stringify({ text: '{"model":"haiku"}' }) });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(path.join(projectsRoot, 'op-002-loja', '.claude', 'settings.json'), 'utf8')), { model: 'haiku' });
  assert.equal((await api('/api/claude/settings?scope=project&project=..%2Fx')).status, 400);

  res = await api('/api/claude/settings?scope=user', { method: 'PUT', body: JSON.stringify({ text: '[1,2]' }) });
  assert.equal(res.status, 400);
  res = await api('/api/claude/settings?scope=user', { method: 'PUT', body: JSON.stringify({ text: '{bad' }) });
  assert.equal(res.status, 400);
});

test('workspace is saved in SQLite, injected into the page and guarded against stale writes', async () => {
  // No database yet: the page is told to ask how to start, and nothing reaches the disk before that.
  let tag = pageTag(await page(), 'squad-disk');
  assert.equal(tag.workspace, null);
  assert.equal(tag.rev, '');
  assert.equal(tag.setup, true);
  assert.equal(path.basename(tag.path), 'squad.db');
  assert.equal((await (await api('/api/workspace')).json()).exists, false);
  assert.equal((await (await api('/api/health')).json()).dbReady, false);
  const ws = { version: 2, agents: [], projects: [{ id: 'p1', name: 'Atlas </script><b>x</b> $& $1' }], squads: [] };
  assert.equal((await api('/api/workspace?base=', { method: 'PUT', body: JSON.stringify(ws) })).status, 503);
  assert.equal((await api('/api/workspace/snapshots')).status, 503);
  assert.equal((await api('/api/setup', { method: 'POST', body: JSON.stringify({ version: 2, agents: [], projects: [] }) })).status, 400);
  assert.equal(existsSync(path.join(dataRoot, 'squad.db')), false);

  // The page creates it with the workspace the person chose; a second setup is refused.
  let res = await api('/api/setup', { method: 'POST', body: JSON.stringify(ws) });
  assert.equal(res.status, 201, await res.clone().text());
  const first = await res.json();
  assert.match(first.rev, /^[0-9a-f]{16}$/);
  assert.equal(path.basename(first.path), 'squad.db');
  assert.ok(existsSync(path.join(dataRoot, 'squad.db')));
  assert.deepEqual((await (await api('/api/workspace')).json()).workspace, ws);
  assert.equal((await api('/api/setup', { method: 'POST', body: JSON.stringify(ws) })).status, 409);
  assert.equal((await (await api('/api/health')).json()).dbReady, true);

  // The page boots from the saved copy; `<` is escaped and replacement patterns are kept verbatim.
  const html = await page();
  assert.ok(!html.includes('</script><b>'));
  tag = pageTag(html, 'squad-disk');
  assert.deepEqual(tag.workspace, ws);
  assert.equal(tag.rev, first.rev);
  assert.equal(tag.setup, false);
  const meta = await (await api('/api/workspace?meta=1')).json();
  assert.equal(meta.rev, first.rev);
  assert.equal('workspace' in meta, false);

  // A write built on an older rev (a stale tab) is refused; the current rev is accepted and only the new row is written.
  const next = { ...ws, projects: [...ws.projects, { id: 'p2', name: 'Nova operação' }] };
  res = await api('/api/workspace?base=0000000000000000', { method: 'PUT', body: JSON.stringify(next) });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).rev, first.rev);
  assert.deepEqual((await (await api('/api/workspace')).json()).workspace, ws);
  res = await api(`/api/workspace?base=${first.rev}`, { method: 'PUT', body: JSON.stringify(next) });
  assert.equal(res.status, 200);
  const second = await res.json();
  assert.notEqual(second.rev, first.rev);
  assert.equal(second.changes, 1);
  assert.deepEqual((await (await api('/api/workspace')).json()).workspace, next);
  // The first overwrite of this bridge start keeps the previous workspace as a version.
  const versions = async () => (await (await api('/api/workspace/snapshots')).json()).snapshots;
  let list = await versions();
  assert.equal(list.length, 1);
  assert.equal(list[0].origin, 'disco');
  assert.deepEqual((await (await api(`/api/workspace/snapshots/${list[0].id}`)).json()).workspace, ws);

  // Same content again: nothing is rewritten and the rev stays.
  res = await (await api(`/api/workspace?base=${second.rev}`, { method: 'PUT', body: JSON.stringify(next) })).json();
  assert.equal(res.unchanged, true);
  assert.equal(res.rev, second.rev);

  // force skips the rev check and keeps the overwritten version.
  res = await api('/api/workspace?force=1', { method: 'PUT', body: JSON.stringify(ws) });
  assert.equal(res.status, 200);
  list = await versions();
  assert.equal(list.length, 2);
  assert.deepEqual((await (await api(`/api/workspace/snapshots/${list[0].id}`)).json()).workspace, next);

  // A browser copy becomes a version without touching the workspace.
  res = await api('/api/workspace/backups', { method: 'POST', body: JSON.stringify(next) });
  assert.equal(res.status, 201);
  const kept = (await res.json()).id;
  list = await versions();
  assert.equal(list.find(s => s.id === kept).origin, 'navegador');
  assert.deepEqual((await (await api(`/api/workspace/snapshots/${kept}`)).json()).workspace, next);
  assert.deepEqual((await (await api('/api/workspace')).json()).workspace, ws);
  assert.equal((await api('/api/workspace/snapshots/99999')).status, 404);

  // Anything that is not a v2 workspace is refused.
  for (const bad of [{}, { version: 1, agents: [], projects: [{}] }, { version: 2, agents: [], projects: [] }, [1]]) {
    res = await api('/api/workspace?force=1', { method: 'PUT', body: JSON.stringify(bad) });
    assert.equal(res.status, 400);
  }
  assert.equal((await fetch(BASE + '/api/workspace')).status, 401);
});

test('workspace rows round-trip byte for byte and diffs touch only what changed', async () => {
  const at = i => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const ws = {
    version: 2, extraTop: { kept: true },
    agents: [{ id: 'a1', name: 'VANGUARD', role: 'commander', tools: ['Read'], hex: { q: 0, r: 0 }, futureField: [1, { x: 2 }] }, { id: 'a1', name: 'DUP', role: 'qa' }, { name: 'SEM ID', role: 'po' }],
    conventionLibrary: { templates: [{ id: 't1', name: 'Base', content: 'x' }], subsets: [] },
    squads: [{ id: 's1', name: 'ALFA', commanderId: 'a1', operatorIds: ['a1'], agentIds: ['a1'] }],
    projects: [
      { id: 'p1', code: 'OP-001', name: 'Um', adrs: [{ title: 'Sem id', content: '## Contexto' }], sprints: [{ id: 'sp1', name: 'Sprint 01' }],
        features: [{ id: 'f1', key: 'F01', title: 'Login', status: 'done', route: ['a1'], outputs: [{ agentId: 'a1', at: at(1), text: 'ok' }, { agentId: 'a1', at: at(1), text: 'mesmo instante' }] }],
        logs: Array.from({ length: 500 }, (_, i) => ({ id: 'event-' + i, at: at(i), agentId: null, type: 'system', message: 'log ' + i, simulated: true })),
        handoffs: [{ id: 'h1', at: at(2), from: 'a1', to: 'a1', featureId: 'f1', context: 'ctx' }], settingsLike: null },
      { id: 'p2', name: 'Sem filhos' },
    ],
    projectId: 'p1', settings: { motion: true, runtime: { mode: 'claude' } },
  };
  const put = async (body, q = 'force=1') => (await api(`/api/workspace?${q}`, { method: 'PUT', body: JSON.stringify(body) })).json();
  const get = async () => (await (await api('/api/workspace')).json()).workspace;
  let res = await put(ws);
  assert.equal(res.ok, true);
  assert.equal(JSON.stringify(await get()), JSON.stringify(ws));

  // A capped log: one entry in, the first one out. Two row changes, not 500.
  const capped = structuredClone(ws);
  capped.projects[0].logs.push({ id: 'event-500', at: at(500), agentId: null, type: 'system', message: 'log 500', simulated: true });
  capped.projects[0].logs.shift();
  res = await put(capped, `base=${res.rev}`);
  assert.equal(res.changes, 2);
  assert.equal(JSON.stringify(await get()), JSON.stringify(capped));

  // Reordering features and editing one field.
  const moved = structuredClone(capped);
  moved.projects.reverse();
  moved.agents[0].name = 'VANGUARD II';
  res = await put(moved, `base=${res.rev}`);
  assert.ok(res.changes >= 3 && res.changes <= 4, `changes=${res.changes}`);
  assert.equal(JSON.stringify(await get()), JSON.stringify(moved));

  // Generated columns make the entities queryable with plain SQL.
  const db = new Database(path.join(dataRoot, 'squad.db'), { readonly: true });
  try {
    assert.deepEqual(db.prepare('SELECT name, role FROM agents ORDER BY pos').all().map(r => `${r.name}/${r.role}`), ['VANGUARD II/commander', 'DUP/qa', 'SEM ID/po']);
    assert.equal(db.prepare("SELECT title FROM features WHERE status = 'done'").pluck().get(), 'Login');
    assert.equal(db.prepare('SELECT count(*) FROM logs').pluck().get(), 500);
    assert.equal(db.prepare('SELECT count(*) FROM feature_outputs').pluck().get(), 2);
  } finally { db.close(); }
});

test('JSON files from the previous version are migrated once and kept in legacy-json', async () => {
  const dir = tmp('squad-legacy-'); extraDirs.push(dir);
  const legacy = { version: 2, agents: [{ id: 'a1', name: 'VANGUARD', role: 'commander' }], projects: [{ id: 'p1', name: 'Legado', logs: [{ id: 'l1', at: '2026-01-01T00:00:00.000Z', message: 'x' }] }], squads: [] };
  const text = JSON.stringify(legacy, null, 2) + '\n';
  writeFileSync(path.join(dir, 'workspace.json'), text);
  writeFileSync(path.join(dir, 'workspace.json.bak'), text);
  mkdirSync(path.join(dir, 'backups'));
  writeFileSync(path.join(dir, 'backups', 'workspace-2026-10-01T10-00-00-000Z-disco.json'), JSON.stringify({ ...legacy, projects: [{ id: 'p0', name: 'Antigo' }] }));
  let b = await startBridge(dir);
  let info = await (await b.api('/api/workspace')).json();
  assert.deepEqual(info.workspace, legacy);
  // Same rev the file-based bridge gave it, so the browsers' copies still match.
  assert.equal(info.rev, createHash('sha1').update(text).digest('hex').slice(0, 16));
  assert.ok(existsSync(path.join(dir, 'legacy-json', 'workspace.json')));
  assert.ok(existsSync(path.join(dir, 'legacy-json', 'backups')));
  assert.equal(existsSync(path.join(dir, 'workspace.json')), false);
  const snaps = (await (await b.api('/api/workspace/snapshots')).json()).snapshots;
  assert.deepEqual(snaps.map(s => s.origin).sort(), ['disco', 'migração']);
  assert.equal(snaps.find(s => s.origin === 'disco').createdAt, '2026-10-01T10:00:00.000Z');
  assert.match(b.out(), /migrado/);
  await b.stop();
  // A workspace.json dropped there later is not imported again.
  writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ ...legacy, projects: [{ id: 'p9', name: 'Outro' }] }));
  b = await startBridge(dir);
  info = await (await b.api('/api/workspace')).json();
  assert.deepEqual(info.workspace, legacy);
  await b.stop();
});

test('a second bridge on a port in use explains it and leaves the database alone', async () => {
  const dir = tmp('squad-busy-'); extraDirs.push(dir);
  // A data/workspace.json would be imported (and moved) as soon as the database opened.
  writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ version: 2, agents: [], projects: [{ id: 'p1', name: 'Ocupada' }], squads: [] }));
  await assert.rejects(startBridge(dir, PORT), err => /server exited 1/.test(err.message) && /porta \d+ já está em uso/.test(err.message));
  assert.ok(existsSync(path.join(dir, 'workspace.json')));
  assert.equal(existsSync(path.join(dir, 'squad.db')), false);
  assert.equal((await api('/api/health')).status, 200);
});

test('run history survives a restart; a run cut by a dead bridge comes back interrupted', async () => {
  const dir = tmp('squad-runs-'); extraDirs.push(dir);
  let b = await startBridge(dir);
  let res = await b.api('/api/setup', { method: 'POST', body: JSON.stringify({ version: 2, agents: [], projects: [{ id: 'p1', name: 'Histórico' }], squads: [] }) });
  assert.equal(res.status, 201);
  res = await b.api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', label: 'passo', options: { cwd: workdir, partial: true }, meta: { projectId: 'p1', agentId: 'agent-x', featureId: 'f1', kind: 'step', other: 'x' } }) });
  assert.equal(res.status, 201);
  const done = (await res.json()).runId;
  const live = await collect(done, b.base, b.token);
  assert.equal(live.at(-1).type, 'exit');
  res = await b.api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'SLEEP', options: { cwd: workdir }, meta: { projectId: 'p1', kind: 'chat' } }) });
  const cut = (await res.json()).runId;
  await new Promise(r => setTimeout(r, 700)); // the first events reach the database
  await b.stop();

  b = await startBridge(dir);
  const list = (await (await b.api('/api/runs?projectId=p1')).json()).runs;
  assert.deepEqual(list.map(r => r.id).sort(), [done, cut].sort());
  const first = list.find(r => r.id === done);
  assert.equal(first.status, 'done');
  assert.equal(first.agentId, 'agent-x');
  assert.equal(first.kind, 'step');
  assert.equal(first.costUsd, 0.001);
  // Tokens per run reach the usage summary (page tag and endpoint), grouped by operation, agent, feature, kind and day.
  const usage = (await (await b.api('/api/usage')).json()).usage;
  assert.equal(usage.length, 1);
  assert.deepEqual({ ...usage[0], d: undefined }, { p: 'p1', a: 'agent-x', f: 'f1', k: 'step', d: undefined, n: 1, i: 15, o: 6, cr: 100, cw: 20, c: 0.001 });
  assert.deepEqual(pageTag(await page(b.base), 'squad-memory').usage, usage);
  assert.equal(list.find(r => r.id === cut).status, 'interrupted');
  // Replay from the database: the same events, without the partial text deltas.
  const replay = await collect(done, b.base, b.token);
  assert.deepEqual(replay.map(e => e.type), live.filter(e => e.type !== 'stream_event').map(e => e.type));
  assert.ok(live.some(e => e.type === 'stream_event'));
  const cutEvents = await collect(cut, b.base, b.token);
  assert.equal(cutEvents.at(-1).type, 'exit');
  assert.equal(cutEvents.at(-1).status, 'interrupted');
  try { process.kill(cutEvents.find(e => e.subtype === 'spawned').pid); } catch {}
  const detail = await (await b.api(`/api/runs/${done}`)).json();
  assert.equal(detail.run.status, 'done');
  assert.equal(detail.result.costUsd, 0.001);
  assert.equal((await b.api('/api/runs/nope')).status, 404);
  await b.stop();
});

test('the plan limits (session and week) of the latest run reach health and the page, also after a restart', async () => {
  const dir = tmp('squad-limits-'); extraDirs.push(dir);
  let b = await startBridge(dir);
  assert.equal(pageTag(await page(b.base), 'squad-memory').limits, null);
  assert.equal((await b.api('/api/setup', { method: 'POST', body: JSON.stringify({ version: 2, agents: [], projects: [{ id: 'p1', name: 'Limites' }], squads: [] }) })).status, 201);
  const res = await b.api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'LIMITS', options: { cwd: workdir }, meta: { projectId: 'p1', kind: 'chat' } }) });
  const events = await collect((await res.json()).runId, b.base, b.token);
  assert.ok(events.some(e => e.type === 'rate_limit_event'));
  const want = { status: 'allowed', session: { used: 0.03, resetsAt: 4102444800, status: 'allowed' }, week: { used: 0.14, resetsAt: 4102963200, status: 'allowed' } };
  const health = await (await b.api('/api/health')).json();
  assert.deepEqual({ ...health.limits, at: undefined }, { ...want, at: undefined });
  assert.ok(health.limits.at > 0);
  await new Promise(r => setTimeout(r, 300)); // the events reach the database
  await b.stop();
  b = await startBridge(dir);
  const tag = pageTag(await page(b.base), 'squad-memory').limits;
  assert.deepEqual({ ...tag, at: undefined }, { ...want, at: undefined });
  await b.stop();
});

test('operation room messages are saved incrementally, trimmed and handed to the page', async () => {
  const ws = { version: 2, agents: [{ id: 'a1', name: 'VANGUARD', role: 'commander' }], projects: [{ id: 'p1', name: 'Um', features: [{ id: 'f1', title: 'Login' }] }], squads: [] };
  assert.equal((await api('/api/workspace?force=1', { method: 'PUT', body: JSON.stringify(ws) })).status, 200);
  const msgs = Array.from({ length: 820 }, (_, i) => ({ id: 'rm' + (i + 1), at: new Date().toISOString(), kind: 'say', agentId: 'a1', text: 'm' + (i + 1) }));
  const room = body => api('/api/rooms/p1', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await room({ seq: 410, upserts: msgs.slice(0, 410) })).status, 200);
  assert.equal((await room({ seq: 820, upserts: msgs.slice(410) })).status, 200);
  // Invalid ids and kinds are ignored; one update, one removal and a long baton (cut to what the room shows).
  assert.equal((await (await room({ upserts: [{ id: 'x1', kind: 'say' }, { id: 'rm9999', kind: 'evil' }] })).json()).saved, 0);
  await room({ seq: 821, upserts: [{ ...msgs[819], text: 'editado' }, { id: 'rm821', at: new Date().toISOString(), kind: 'baton', from: 'a1', to: null, text: 'x'.repeat(20000) }], removes: ['rm819'] });
  assert.equal((await api('/api/rooms/..%2Fx', { method: 'POST', body: '{}' })).status, 400);

  const db = new Database(path.join(dataRoot, 'squad.db'), { readonly: true });
  try { assert.equal(db.prepare("SELECT count(*) FROM room_messages WHERE project_id = 'p1'").pluck().get(), 800); } finally { db.close(); }
  const r = pageTag(await page(), 'squad-memory').rooms.p1;
  assert.equal(r.seq, 821);
  assert.equal(r.messages.length, 200);
  assert.equal(r.messages.at(-1).id, 'rm821');
  assert.equal(r.messages.at(-1).text.length, 8001);
  assert.equal(r.messages.find(m => m.id === 'rm820').text, 'editado');
  assert.equal(r.messages.some(m => m.id === 'rm819'), false);
});

test('chats are saved per kind, capped and swept when their feature is gone', async () => {
  const msgs = n => Array.from({ length: n }, (_, i) => ({ id: 'm' + (i + 1), at: Date.now(), role: i % 2 ? 'agent' : 'user', text: 'msg ' + (i + 1) }));
  const put = (kind, key, data, projectId = 'p1') => api(`/api/chats/${kind}/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ projectId, data }) });
  assert.equal((await put('agent', 'a1', { seq: 310, greeting: 'oi', focus: null, messages: msgs(310) })).status, 200);
  assert.equal((await put('feature', 'f1', { seq: 2, greeting: 'olá', messages: msgs(2) })).status, 200);
  assert.equal((await put('doc', 'p1:kickoff:a1+a2', { seq: 1, greeting: 'bom dia', greetings: { a1: 'oi' }, since: 0, messages: msgs(1) })).status, 200);
  assert.equal((await put('feature', 'gone', { seq: 1, messages: msgs(1) })).status, 200);
  assert.equal((await put('review', 'f1', { seq: 3, greeting: 'li o relatório', messages: msgs(3) })).status, 200);
  assert.equal((await put('review', 'gone', { seq: 1, messages: msgs(1) })).status, 200);
  assert.equal((await put('evil', 'a1', { messages: [] })).status, 400);
  assert.equal((await put('agent', '../a1', { messages: [] })).status, 400);
  assert.equal((await put('agent', 'a1', { greeting: 'sem mensagens' })).status, 400);

  let chats = pageTag(await page(), 'squad-memory').chats;
  assert.equal(chats.agent.a1.messages.length, 300);
  assert.equal(chats.agent.a1.messages[0].id, 'm11');
  assert.equal(chats.agent.a1.greeting, 'oi');
  assert.equal(chats.feature.f1.messages.length, 2);
  assert.deepEqual(chats.doc['p1:kickoff:a1+a2'].greetings, { a1: 'oi' });
  assert.equal(chats.feature.gone, undefined); // no feature 'gone' in the workspace
  assert.equal(chats.review.f1.messages.length, 3); // the delivery review chat of the same feature is its own conversation
  assert.equal(chats.review.gone, undefined);
  assert.equal((await api('/api/chats/agent/a1', { method: 'DELETE' })).status, 200);
  chats = pageTag(await page(), 'squad-memory').chats;
  assert.equal(chats.agent.a1, undefined);
});

test('MCP servers reach the run as --mcp-config, with --strict-mcp-config, and invalid ones are refused', async () => {
  const mcpServers = {
    'figma-desktop': { type: 'http', url: 'http://127.0.0.1:3845/mcp' },
    local: { command: 'node', args: ['server.mjs'], env: { TOKEN: 'x' } },
  };
  let res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', options: { cwd: workdir, mcpServers, allowedTools: ['mcp__figma-desktop'] } }) });
  assert.equal(res.status, 201);
  const { runId, args } = await res.json();
  // The file is a temp file, masked in the response, and --strict-mcp-config keeps the person's own servers out.
  assert.ok(args.includes('--mcp-config'));
  assert.equal(args[args.indexOf('--mcp-config') + 1], '<mcp-file>');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--allowedTools'));
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__figma-desktop');
  const init = (await collect(runId)).find(e => e.subtype === 'init');
  // The bridge normalizes: the transport is spelled out, so the file says exactly what Claude Code will load.
  assert.deepEqual(init.mcp, { mcpServers: {
    'figma-desktop': { type: 'http', url: 'http://127.0.0.1:3845/mcp' },
    local: { type: 'stdio', command: 'node', args: ['server.mjs'], env: { TOKEN: 'x' } },
  } });
  assert.equal(init.strictMcp, true);

  // No servers: no config file, but still --strict-mcp-config, so the person's own servers stay out.
  res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', options: { cwd: workdir } }) });
  const plain = (await res.json()).args;
  assert.ok(!plain.includes('--mcp-config'));
  assert.ok(plain.includes('--strict-mcp-config'));

  for (const bad of [
    { k: { url: 'file:///etc/passwd' } },
    { k: { type: 'ws', url: 'http://127.0.0.1/mcp' } },
    { k: { command: '' } },
    { 'Bad Key': { url: 'http://127.0.0.1/mcp' } },
    { k: { url: 'http://127.0.0.1/mcp', headers: { 'x': 1 } } },
  ]) {
    const r = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', options: { cwd: workdir, mcpServers: bad } }) });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
});

test('built-in MCP server: the bridge supplies the command, the token stays a reference, and ${} from the page is refused', async () => {
  const run = mcpServers => api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', options: { cwd: workdir, mcpServers } }) });
  const res = await run({ 'figma-api': { builtin: 'figma-api' } });
  assert.equal(res.status, 201);
  const init = (await collect((await res.json()).runId)).find(e => e.subtype === 'init');
  const entry = init.mcp.mcpServers['figma-api'];
  assert.equal(entry.type, 'stdio');
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.args[0], path.join(ROOT, 'scripts', 'figma-mcp.mjs'));
  assert.ok(existsSync(entry.args[0]));
  // The file holds a reference, never the value: Claude Code expands it from the bridge's own environment (empty when unset).
  assert.deepEqual(entry.env, { FIGMA_TOKEN: '${FIGMA_TOKEN:-}' });

  // The page cannot ask for a server the bridge does not ship, nor smuggle references to the bridge's environment.
  for (const bad of [
    { k: { builtin: 'nope' } },
    { k: { command: 'node', env: { X: '${ANTHROPIC_API_KEY}' } } },
    { k: { command: 'node', args: ['${HOME}'] } },
    { k: { command: '${HOME}/x' } },
    { k: { url: 'http://127.0.0.1/${ANTHROPIC_API_KEY}' } },
    { k: { url: 'http://127.0.0.1/mcp', headers: { Authorization: 'Bearer ${ANTHROPIC_API_KEY}' } } },
  ]) assert.equal((await run(bad)).status, 400, JSON.stringify(bad));

  assert.equal(typeof (await (await api('/api/health')).json()).figmaToken, 'boolean');
});

test('built-in MCP server source is served for the export, only with the token, and only for known names', async () => {
  const res = await api('/api/mcp/figma-api/source');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.file, 'figma-mcp.mjs');
  assert.equal(body.source, readFileSync(path.join(ROOT, 'scripts', 'figma-mcp.mjs'), 'utf8'));
  assert.equal((await api('/api/mcp/nope/source')).status, 404);
  assert.equal((await api('/api/mcp/__proto__/source')).status, 404);
  assert.notEqual((await fetch(`${BASE}/api/mcp/figma-api/source`)).status, 200);
});

test('MCP tools can be allowed one by one: mcp__<server>__<tool> reaches --allowedTools and malformed names are refused', async () => {
  const allowed = ['Read', 'mcp__figma-remote__whoami', 'mcp__figma-remote__use_figma', 'mcp__figma-api'];
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', options: { cwd: workdir, allowedTools: allowed } }) });
  assert.equal(res.status, 201);
  const { args } = await res.json();
  assert.equal(args[args.indexOf('--allowedTools') + 1], allowed.join(','));
  for (const bad of ['mcp__figma remote__x', 'mcp__figma-remote__a b', 'mcp__figma-remote__x(y)']) {
    const r = await api('/api/runs', { method: 'POST', body: JSON.stringify({ prompt: 'hello', options: { cwd: workdir, allowedTools: [bad] } }) });
    assert.equal(r.status, 400, bad);
  }
});

/* E-mail notifications: a fake SMTP server on loopback (plain, SQUAD_SMTP_TLS=off), so nothing leaves the machine. */
// mode: 'plain' | 'implicit' (TLS from the start) | 'starttls' (AUTH offered only after the upgrade). Certificate in tests/fixtures,
// trusted by the bridge through NODE_EXTRA_CA_CERTS.
const SMTP_TLS = { key: readFileSync(path.join(ROOT, 'tests', 'fixtures', 'smtp-key.pem')), cert: readFileSync(path.join(ROOT, 'tests', 'fixtures', 'smtp-cert.pem')) };
function fakeSmtp({ user, pass, mode = 'plain', offerStarttls = true }) {
  const mails = [], logins = [], secureLogins = [];
  const serve = (sock, secure) => {
    let buf = '', data = null;
    const say = l => sock.write(l + '\r\n');
    if (!secure || mode === 'implicit') say('220 fake ESMTP');
    sock.on('data', d => {
      buf += d.toString('utf8');
      for (;;) {
        if (data !== null) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          data += buf.slice(0, end); buf = buf.slice(end + 5); mails.push(data); data = null; say('250 queued'); continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^EHLO/.test(line)) { say('250-fake'); if (mode === 'starttls' && !secure) say(offerStarttls ? '250 STARTTLS' : '250 SIZE 1000'); else say('250 AUTH PLAIN LOGIN'); }
        else if (line === 'STARTTLS' && mode === 'starttls' && !secure) { say('220 go ahead'); sock.removeAllListeners('data'); serve(new tls.TLSSocket(sock, { isServer: true, ...SMTP_TLS }), true); return; }
        else if (/^AUTH PLAIN /.test(line)) { const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0'); logins.push(u); if (secure) secureLogins.push(u); say(u === user && p === pass ? '235 ok' : '535 5.7.8 Username and Password not accepted'); }
        else if (/^(MAIL|RCPT)/.test(line)) { mails.envelope = [...(mails.envelope || []), line]; say('250 ok'); }
        else if (line === 'DATA') { data = ''; say('354 go'); }
        else if (line === 'QUIT') { say('221 bye'); sock.end(); }
        else say('502 no');
      }
    });
    sock.on('error', () => {});
  };
  const srv = mode === 'implicit' ? tls.createServer(SMTP_TLS, sock => serve(sock, true)) : net.createServer(sock => serve(sock, false));
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, mails, logins, secureLogins })));
}
const decodeMail = raw => {
  const [head, body] = raw.split('\r\n\r\n');
  const subject = head.match(/^Subject: (.*(?:\r\n .*)*)/m)[1].split('\r\n ').map(w => { const m = w.match(/^=\?UTF-8\?B\?(.*)\?=$/); return m ? Buffer.from(m[1], 'base64').toString() : w; }).join('');
  return { head, subject, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString() };
};
const waitFor = async (fn, ms = 5000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };

test('e-mail notifications are off without SMTP settings: health says so and the endpoints answer 503', async () => {
  const health = await (await api('/api/health')).json();
  assert.equal(health.email.configured, false);
  assert.match(health.email.error, /SQUAD_SMTP_USER/);
  assert.equal((await api('/api/notify/email', { method: 'POST', body: JSON.stringify({ items: [{ title: 'x' }] }) })).status, 503);
  assert.equal((await api('/api/notify/email/test', { method: 'POST', body: '{}' })).status, 503);
  assert.equal((await fetch(`${BASE}/api/notify/email`, { method: 'POST', body: '{}' })).status, 401);
});

test('e-mail notifications: test e-mail now, notices grouped into one e-mail to the configured address only', async () => {
  const smtp = await fakeSmtp({ user: 'squad@example.test', pass: 'abcdefghijklmnop' });
  const dir = tmp('squad-data-mail-'); extraDirs.push(dir);
  const b = await startBridge(dir, undefined, { SQUAD_SMTP_HOST: '127.0.0.1', SQUAD_SMTP_PORT: String(smtp.port), SQUAD_SMTP_TLS: 'off', SQUAD_SMTP_USER: 'squad@example.test', SQUAD_SMTP_PASS: 'abcdefghijklmnop', SQUAD_NOTIFY_EMAIL: 'eu@example.test', SQUAD_MAIL_DELAY_MS: '300' });
  try {
    const health = await (await b.api('/api/health')).json();
    assert.equal(health.email.configured, true);
    assert.equal(health.email.to, 'eu@example.test');
    assert.ok(!JSON.stringify(health).includes('abcdefghijklmnop'));

    const t = await b.api('/api/notify/email/test', { method: 'POST', body: '{}' });
    assert.equal(t.status, 200);
    assert.equal(smtp.mails.length, 1);
    assert.deepEqual(smtp.logins, ['squad@example.test']);
    assert.ok(smtp.mails.envelope.includes('RCPT TO:<eu@example.test>'));
    assert.match(decodeMail(smtp.mails[0]).subject, /Teste de notificação/);

    // The page cannot pick the recipient, and a subject cannot inject headers.
    const items = [
      { title: 'F03 Login está pronta para revisão\r\nBcc: x@evil.test', text: 'Aprove a entrega ou peça ajustes.', project: 'OP-001 Loja', action: true, at: new Date().toISOString(), to: 'x@evil.test' },
      { title: 'Sprint 01 fechou a rodada', text: 'F03 aguarda a sua revisão.', project: 'OP-001 Loja' },
    ];
    const q = await b.api('/api/notify/email', { method: 'POST', body: JSON.stringify({ items, to: 'x@evil.test' }) });
    assert.equal(q.status, 202);
    await waitFor(() => smtp.mails.length === 2);
    const mail = decodeMail(smtp.mails[1]);
    assert.match(mail.subject, /^\[SQUAD\/CODE\] 2 avisos: F03 Login está pronta para revisão Bcc: x@evil\.test e mais 1$/);
    assert.ok(!/^Bcc:/m.test(mail.head));
    assert.match(mail.text, /\[AÇÃO\] F03 Login/);
    assert.match(mail.text, /Sprint 01 fechou a rodada/);
    assert.match(mail.text, /OP-001 Loja/);
    assert.equal(smtp.mails.envelope.filter(l => l.startsWith('RCPT')).every(l => l === 'RCPT TO:<eu@example.test>'), true);

    assert.equal((await b.api('/api/notify/email', { method: 'POST', body: JSON.stringify({ items: [] }) })).status, 400);
    assert.equal((await b.api('/api/notify/email', { method: 'POST', body: JSON.stringify({ items: Array.from({ length: 21 }, () => ({ title: 'x' })) }) })).status, 400);
    assert.equal((await b.api('/api/notify/email', { method: 'POST', body: JSON.stringify({ items: [{ text: 'sem título' }] }) })).status, 400);
  } finally { await b.stop(); smtp.srv.close(); }
});

test('e-mail notifications: a refused login is reported without the password', async () => {
  const smtp = await fakeSmtp({ user: 'squad@example.test', pass: 'right' });
  const dir = tmp('squad-data-mail-'); extraDirs.push(dir);
  const b = await startBridge(dir, undefined, { SQUAD_SMTP_HOST: '127.0.0.1', SQUAD_SMTP_PORT: String(smtp.port), SQUAD_SMTP_TLS: 'off', SQUAD_SMTP_USER: 'squad@example.test', SQUAD_SMTP_PASS: 'wrong-secret' });
  try {
    const res = await b.api('/api/notify/email/test', { method: 'POST', body: '{}' });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error, /senha de app/);
    assert.ok(!body.error.includes('wrong-secret'));
    const health = await (await b.api('/api/health')).json();
    assert.match(health.email.lastError, /senha de app/);
    assert.equal(health.email.to, 'squad@example.test');
  } finally { await b.stop(); smtp.srv.close(); }
});

test('e-mail notifications: plain SMTP is refused for a host that is not loopback', async () => {
  const { mailConfig } = await import('../mailer.js');
  const cfg = mailConfig({ SQUAD_SMTP_HOST: 'smtp.gmail.com', SQUAD_SMTP_TLS: 'off', SQUAD_SMTP_USER: 'a@b.test', SQUAD_SMTP_PASS: 'x' });
  assert.equal(cfg.configured, false);
  assert.match(cfg.error, /SQUAD_SMTP_TLS=off/);
  const gmail = mailConfig({ SQUAD_SMTP_USER: 'a@gmail.com', SQUAD_SMTP_PASS: 'abcd efgh ijkl mnop' });
  assert.equal(gmail.configured, true);
  assert.equal(gmail.pass, 'abcdefghijklmnop');
  assert.equal(gmail.tls, 'implicit');
  assert.equal(gmail.to, 'a@gmail.com');
  assert.equal(mailConfig({ SQUAD_SMTP_USER: 'a@gmail.com', SQUAD_SMTP_PASS: 'x', SQUAD_SMTP_PORT: '587' }).tls, 'starttls');
});

test('e-mail notifications go over TLS: implicit TLS (Gmail 465) and STARTTLS (587), login only after encryption', async () => {
  for (const mode of ['implicit', 'starttls']) {
    const smtp = await fakeSmtp({ user: 'squad@example.test', pass: 'segredo', mode });
    const dir = tmp('squad-data-mail-'); extraDirs.push(dir);
    const b = await startBridge(dir, undefined, { NODE_EXTRA_CA_CERTS: path.join(ROOT, 'tests', 'fixtures', 'smtp-cert.pem'), SQUAD_SMTP_HOST: '127.0.0.1', SQUAD_SMTP_PORT: String(smtp.port), SQUAD_SMTP_TLS: mode, SQUAD_SMTP_USER: 'squad@example.test', SQUAD_SMTP_PASS: 'segredo' });
    try {
      const res = await b.api('/api/notify/email/test', { method: 'POST', body: '{}' });
      assert.equal(res.status, 200, `${mode}: ${JSON.stringify(await res.json())}`);
      assert.equal(smtp.mails.length, 1, mode);
      assert.deepEqual(smtp.secureLogins, ['squad@example.test'], mode);
      assert.match(decodeMail(smtp.mails[0]).text, /avisos importantes/);
    } finally { await b.stop(); smtp.srv.close(); }
  }
});

test('e-mail notifications: a server without STARTTLS on 587 is refused before the login, and an untrusted certificate fails', async () => {
  const smtp = await fakeSmtp({ user: 'squad@example.test', pass: 'segredo', mode: 'starttls', offerStarttls: false });
  const dir = tmp('squad-data-mail-'); extraDirs.push(dir);
  const b = await startBridge(dir, undefined, { SQUAD_SMTP_HOST: '127.0.0.1', SQUAD_SMTP_PORT: String(smtp.port), SQUAD_SMTP_TLS: 'starttls', SQUAD_SMTP_USER: 'squad@example.test', SQUAD_SMTP_PASS: 'segredo' });
  try {
    const res = await b.api('/api/notify/email/test', { method: 'POST', body: '{}' });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /STARTTLS/);
    assert.deepEqual(smtp.logins, []);
  } finally { await b.stop(); smtp.srv.close(); }

  // Without NODE_EXTRA_CA_CERTS the self-signed certificate is not trusted: nothing is sent and the password never leaves.
  const tlsSmtp = await fakeSmtp({ user: 'squad@example.test', pass: 'segredo', mode: 'implicit' });
  const dir2 = tmp('squad-data-mail-'); extraDirs.push(dir2);
  const b2 = await startBridge(dir2, undefined, { SQUAD_SMTP_HOST: '127.0.0.1', SQUAD_SMTP_PORT: String(tlsSmtp.port), SQUAD_SMTP_TLS: 'implicit', SQUAD_SMTP_USER: 'squad@example.test', SQUAD_SMTP_PASS: 'segredo' });
  try {
    const res = await b2.api('/api/notify/email/test', { method: 'POST', body: '{}' });
    assert.equal(res.status, 502);
    assert.ok(!(await res.json()).error.includes('segredo'));
    assert.deepEqual(tlsSmtp.logins, []);
  } finally { await b2.stop(); tlsSmtp.srv.close(); }
});

test('automatic PRs: a branch per feature (stacked on unmerged dependencies), pending work kept, PR opened and updated with gh', async () => {
  const dir = tmp('squad-git-'); extraDirs.push(dir);
  const remote = path.join(dir, 'remote.git'), ghState = path.join(dir, 'gh.json'), ghLog = path.join(dir, 'gh.log');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
  const b = await startBridge(tmp('squad-git-data-'), undefined, { SQUAD_GH_BIN: path.join(ROOT, 'tests', 'fake-gh.mjs'), SQUAD_GIT_LOCAL_REMOTE: '1', FAKE_GH_STATE: ghState, FAKE_GH_LOG: ghLog });
  const post = async (route, body) => { const r = await b.api('/api/git/' + route, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const folder = path.join(projectsRoot, 'pr-auto'), g = (...a) => execFileSync('git', a, { cwd: folder, encoding: 'utf8' }).trim();
  mkdirSync(folder, { recursive: true }); writeFileSync(path.join(folder, 'antes.txt'), 'trabalho de antes da PR automática\n');
  const health = await (await b.api('/api/health')).json();
  assert.deepEqual(health.git, { available: true, gh: true });

  let r = await post('branch', { project: 'pr-auto', branch: 'feat/f00-setup', base: 'main', remote });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual([r.created, r.base, r.stacked], [true, 'main', false]);
  assert.equal(g('branch', '--show-current'), 'feat/f00-setup');
  assert.equal(g('log', '--format=%s', 'main'), 'Início do repositório');
  assert.equal(g('ls-tree', '--name-only', 'main'), 'antes.txt');
  assert.equal(g('remote', 'get-url', 'origin'), remote);
  writeFileSync(path.join(folder, 'setup.txt'), 'setup\n');

  r = await post('pr', { project: 'pr-auto', branch: 'feat/f00-setup', base: 'main', defaultBase: 'main', title: 'F00: Setup do projeto', body: '## Relatório\nfeito', draft: true, remote });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual([r.committed, r.pushed, r.url, r.number, r.draft, r.updated], [true, true, 'https://github.com/squad/teste/pull/1', 1, true, false]);
  assert.equal(g('log', '-1', '--format=%s', 'feat/f00-setup'), 'F00: Setup do projeto');
  // The empty remote got its base too, so the PR has somewhere to point.
  assert.match(execFileSync('git', ['branch', '--list'], { cwd: remote, encoding: 'utf8' }), /feat\/f00-setup[\s\S]*main/);
  let gh = JSON.parse(readFileSync(ghState, 'utf8'));
  assert.deepEqual([gh.prs['feat/f00-setup'].base, gh.prs['feat/f00-setup'].body, gh.prs['feat/f00-setup'].isDraft], ['main', '## Relatório\nfeito', true]);

  // F01 depends on F00, whose PR is not merged: it stacks on F00's branch.
  r = await post('branch', { project: 'pr-auto', branch: 'feat/f01-login', base: 'main', deps: ['feat/f00-setup'], remote });
  assert.deepEqual([r.created, r.base, r.stacked], [true, 'feat/f00-setup', true]);
  assert.ok(existsSync(path.join(folder, 'setup.txt')));
  writeFileSync(path.join(folder, 'login.txt'), 'login\n');
  // F02 starts while F01 waits for review: F01's work is committed on F01's branch first, and F02 does not see it.
  r = await post('branch', { project: 'pr-auto', branch: 'feat/f02-busca', base: 'main', deps: ['feat/f00-setup'], remote });
  assert.deepEqual([r.saved, r.base], ['feat/f01-login', 'feat/f00-setup']);
  assert.match(g('log', '-1', '--format=%s', 'feat/f01-login'), /^wip: trabalho pendente em feat\/f01-login/);
  assert.ok(!existsSync(path.join(folder, 'login.txt')));
  // Once F00 is merged on GitHub, new branches start from the base again.
  gh.prs['feat/f00-setup'].state = 'MERGED'; writeFileSync(ghState, JSON.stringify(gh));
  r = await post('branch', { project: 'pr-auto', branch: 'feat/f03-perfil', base: 'main', deps: ['feat/f00-setup'], remote });
  assert.deepEqual([r.base, r.stacked], ['main', false]);
  // Back to an existing branch: no new base.
  r = await post('branch', { project: 'pr-auto', branch: 'feat/f01-login', base: 'main', remote });
  assert.equal(r.created, false);
  assert.equal(g('branch', '--show-current'), 'feat/f01-login');
  await post('branch', { project: 'pr-auto', branch: 'feat/f03-perfil', base: 'main', remote });

  // F01 approved while another branch is checked out: nothing in the folder changes, the PR goes to F00's branch.
  writeFileSync(path.join(folder, 'perfil.txt'), 'em andamento\n');
  r = await post('pr', { project: 'pr-auto', branch: 'feat/f01-login', base: 'feat/f00-setup', defaultBase: 'main', title: 'F01: Login', body: 'corpo', draft: false, remote });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual([r.committed, r.number, r.draft], [false, 2, false]);
  assert.equal(g('branch', '--show-current'), 'feat/f03-perfil');
  assert.match(g('status', '--porcelain'), /perfil\.txt/);
  gh = JSON.parse(readFileSync(ghState, 'utf8'));
  assert.equal(gh.prs['feat/f01-login'].base, 'feat/f00-setup');
  // A second approval (after rework) updates the open PR.
  r = await post('pr', { project: 'pr-auto', branch: 'feat/f01-login', base: 'feat/f00-setup', defaultBase: 'main', title: 'F01: Login', body: 'corpo novo', remote });
  assert.deepEqual([r.updated, r.number], [true, 2]);
  assert.equal(JSON.parse(readFileSync(ghState, 'utf8')).prs['feat/f01-login'].body, 'corpo novo');
  assert.ok(readFileSync(ghLog, 'utf8').trim().split('\n').map(JSON.parse).every(c => c.prompt === '1'));

  // Without a remote the delivery is only committed.
  await post('branch', { project: 'pr-local', branch: 'feat/f00-setup', base: 'main' });
  writeFileSync(path.join(projectsRoot, 'pr-local', 'a.txt'), 'a\n');
  r = await post('pr', { project: 'pr-local', branch: 'feat/f00-setup', base: 'main', defaultBase: 'main', title: 'F00' });
  assert.deepEqual([r.status, r.committed, r.pushed, r.url], [200, true, false, null]);
  r = await post('pr', { project: 'pr-local', branch: 'feat/f09-nada', base: 'main', title: 'F09' });
  assert.equal(r.status, 409);
  await post('branch', { project: 'pr-local', branch: 'feat/f01-vazia', base: 'main' });
  r = await post('pr', { project: 'pr-local', branch: 'feat/f01-vazia', base: 'main', title: 'F01' });
  assert.equal(r.status, 409);
  assert.match(r.error, /não tem commits além de main/);

  // Validation: branch names, GitHub-only remotes and plain project folders.
  assert.equal((await post('branch', { project: 'pr-auto', branch: '-x', base: 'main' })).status, 400);
  assert.equal((await post('branch', { project: 'pr-auto', branch: 'feat/a..b', base: 'main' })).status, 400);
  assert.equal((await post('branch', { project: 'pr-auto', branch: 'feat/ok', base: 'main', remote: 'https://evil.example/x/y' })).status, 400);
  assert.equal((await post('branch', { project: '../fora', branch: 'feat/ok', base: 'main' })).status, 400);
});

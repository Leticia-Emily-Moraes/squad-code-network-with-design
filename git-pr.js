'use strict';
/*
 * Automatic pull requests for the per-project git repositories (server.js wires it to /api/git/*).
 *
 * - startBranch: before a feature's first step, switch the project folder to the feature's branch. Pending changes of the branch
 *   that was checked out are committed there first, so nothing is lost or carried over. A new branch starts from the most recent
 *   dependency whose branch is not merged yet (stacked PRs), otherwise from the base branch (origin/<base> when there is a remote).
 * - openPr: when the person approves the delivery, commit what is left (only when the feature's branch is the one checked out, so a
 *   step of another feature running in the folder is never disturbed), push and open the PR with `gh` (or update the open one).
 *   Without a remote it only commits.
 *
 * git and gh never prompt (GIT_TERMINAL_PROMPT=0, GH_PROMPT_DISABLED=1), arguments go through execFile/spawn (no shell), and every
 * branch name, base and remote is validated before use.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const REMOTE_RE = /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?\/?|git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?)$/;
const AUTHOR = { name: 'SQUAD/CODE', email: 'squad-code@localhost' };

function validBranch(v, label = 'Branch') {
  const s = String(v || '').trim();
  if (!BRANCH_RE.test(s) || s.includes('..') || s.includes('//') || s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock') || s.includes('@{'))
    throw Object.assign(new Error(`${label} inválida: ${s.slice(0, 100)}`), { status: 400 });
  return s;
}
function validRemote(v, allowLocal) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (REMOTE_RE.test(s)) return s;
  if (allowLocal && path.isAbsolute(s)) return s; // tests: a bare repository on disk
  throw Object.assign(new Error('O repositório precisa ser do GitHub: https://github.com/<dono>/<repo> ou git@github.com:<dono>/<repo>.git.'), { status: 400 });
}
const oneLine = (v, n) => String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);

function createGitPr({ spawnBin, resolveBin, ghBin, ceiling, tmpDir, allowLocalRemote = false }) {
  const env = () => ({ ...process.env, GIT_CEILING_DIRECTORIES: ceiling(), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_EDITOR: 'true', LC_ALL: 'C' });

  function exec(bin, args, cwd, spawner = spawn) {
    return new Promise(resolve => {
      let child;
      try { child = spawner(bin, args, { cwd, env: env(), windowsHide: true }); } catch (e) { return resolve({ code: -1, out: '', err: e.message, missing: e.code === 'ENOENT' }); }
      let out = '', err = '';
      const timer = setTimeout(() => child.kill(), 120000);
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: e.message, missing: e.code === 'ENOENT' }); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, out: out.trim(), err: err.trim() }); });
    });
  }
  const fail = (msg, status = 500) => { throw Object.assign(new Error(msg), { status }); };
  async function git(cwd, args, what) {
    const r = await exec('git', args, cwd);
    if (r.missing) fail('git não encontrado. Instale o Git para usar a PR automática.', 503);
    if (r.code !== 0 && what) fail(`${what}: ${(r.err || r.out).split('\n').slice(-3).join(' ').replace(/\s+/g, ' ').slice(0, 400)}`);
    return r;
  }
  const ok = async (cwd, args) => (await git(cwd, args)).code === 0;
  let ghResolved;
  async function gh(cwd, args, what) {
    if (ghResolved === undefined) ghResolved = await resolveBin(ghBin);
    if (!ghResolved) fail('GitHub CLI (gh) não encontrado. Instale o gh e rode "gh auth login" para abrir as PRs.', 503);
    const r = await exec(ghResolved, args, cwd, spawnBin);
    if (r.code !== 0 && what) fail(`${what}: ${(r.err || r.out).split('\n').slice(-3).join(' ').replace(/\s+/g, ' ').slice(0, 400)}`, 502);
    return r;
  }
  async function ghStatus() {
    if (ghResolved === undefined) ghResolved = await resolveBin(ghBin);
    return { gh: Boolean(ghResolved) };
  }

  // git commit needs an identity: the person's own (git config) when there is one, else a neutral one for this app.
  async function identity(cwd) {
    const email = (await git(cwd, ['config', 'user.email'])).out, name = (await git(cwd, ['config', 'user.name'])).out;
    return [...(email ? [] : ['-c', `user.email=${AUTHOR.email}`]), ...(name ? [] : ['-c', `user.name=${AUTHOR.name}`])];
  }
  async function commitAll(cwd, message) {
    if (!(await git(cwd, ['status', '--porcelain'], 'git status')).out) return false;
    await git(cwd, ['add', '-A'], 'git add');
    await git(cwd, [...await identity(cwd), 'commit', '-q', '--no-verify', '-m', message], 'git commit');
    return true;
  }
  const hasRef = (cwd, ref) => ok(cwd, ['rev-parse', '--verify', '-q', ref]);
  const current = async cwd => (await git(cwd, ['branch', '--show-current'])).out;
  const ahead = async (cwd, from, to) => Number((await git(cwd, ['rev-list', '--count', `${from}..${to}`])).out) || 0;

  async function setRemote(cwd, remote) {
    if (!remote) return (await git(cwd, ['remote', 'get-url', 'origin'])).code === 0;
    const now = await git(cwd, ['remote', 'get-url', 'origin']);
    if (now.code !== 0) await git(cwd, ['remote', 'add', 'origin', remote], 'git remote add');
    else if (now.out !== remote) await git(cwd, ['remote', 'set-url', 'origin', remote], 'git remote set-url');
    return true;
  }
  // The ref a new branch starts from: origin/<base> after a fetch when there is a remote (a failed fetch is not fatal), else <base>.
  async function baseRef(cwd, base, remote) {
    if (remote) {
      await git(cwd, ['fetch', '-q', 'origin', base]);
      if (await hasRef(cwd, `refs/remotes/origin/${base}`)) return `origin/${base}`;
    }
    if (!(await hasRef(cwd, `refs/heads/${base}`))) await git(cwd, ['branch', base, 'HEAD'], `git branch ${base}`);
    return base;
  }
  async function merged(cwd, dep, from, remote) {
    if (!(await ahead(cwd, from, dep))) return true;
    if (!remote) return false;
    const r = await gh(cwd, ['pr', 'list', '--head', dep, '--state', 'merged', '--json', 'number', '--limit', '1']).catch(() => null);
    try { return JSON.parse(r?.out || '[]').length > 0; } catch { return false; }
  }

  async function startBranch(cwd, body) {
    const branch = validBranch(body.branch), base = validBranch(body.base || 'main', 'Branch base');
    const deps = (Array.isArray(body.deps) ? body.deps : []).slice(0, 50).map(d => validBranch(d, 'Branch de dependência')).filter(d => d !== branch && d !== base);
    if (!fs.existsSync(path.join(cwd, '.git'))) fail('A pasta do projeto não é um repositório git.', 409);
    const remote = await setRemote(cwd, validRemote(body.remote, allowLocalRemote));
    let saved = '';
    if (!(await hasRef(cwd, 'HEAD'))) {
      // A repository without commits: its first commit goes on <base> with whatever the folder already holds (work from before the
      // automatic PRs), so the feature branches start from it and no PR carries older features.
      await git(cwd, ['symbolic-ref', 'HEAD', `refs/heads/${base}`], 'git symbolic-ref');
      await git(cwd, ['add', '-A'], 'git add');
      await git(cwd, [...await identity(cwd), 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'Início do repositório'], 'git commit');
    } else {
      const cur = await current(cwd);
      if (cur !== branch && await commitAll(cwd, `wip: trabalho pendente em ${cur || 'HEAD'} antes de ${branch}`)) saved = cur || 'HEAD';
    }
    if (await hasRef(cwd, `refs/heads/${branch}`)) {
      if (await current(cwd) !== branch) await git(cwd, ['switch', '-q', branch], `git switch ${branch}`);
      return { branch, created: false, saved, remote };
    }
    const from = await baseRef(cwd, base, remote);
    let stackOn = '';
    for (const dep of deps) if (await hasRef(cwd, `refs/heads/${dep}`) && !(await merged(cwd, dep, from, remote))) { stackOn = dep; break; }
    await git(cwd, ['switch', '-q', '--no-track', '-c', branch, stackOn || from], `git switch -c ${branch}`);
    return { branch, base: stackOn || base, stacked: Boolean(stackOn), created: true, saved, remote };
  }

  async function openPr(cwd, body) {
    const branch = validBranch(body.branch), base = validBranch(body.base || 'main', 'Branch base');
    const title = oneLine(body.title, 200) || branch, text = String(body.body || '').slice(0, 60000), draft = body.draft === true;
    if (!fs.existsSync(path.join(cwd, '.git'))) fail('A pasta do projeto não é um repositório git.', 409);
    if (!(await hasRef(cwd, `refs/heads/${branch}`))) fail(`A branch ${branch} não existe na pasta do projeto.`, 409);
    const remote = await setRemote(cwd, validRemote(body.remote, allowLocalRemote));
    const committed = await current(cwd) === branch ? await commitAll(cwd, title) : false;
    const from = await hasRef(cwd, `refs/heads/${base}`) ? base : remote && await hasRef(cwd, `refs/remotes/origin/${base}`) ? `origin/${base}` : '';
    if (!from) fail(`A branch base ${base} não existe na pasta do projeto.`, 409);
    const commits = await ahead(cwd, from, branch);
    if (!commits) fail(`A branch ${branch} não tem commits além de ${base}: não há o que abrir na PR.`, 409);
    if (!remote) return { ok: true, branch, base, committed, commits, pushed: false, url: null };
    // A stacked base (another feature's branch) must be on GitHub too; the default base is never pushed from here.
    // An empty GitHub repository has no base yet: the local one (the first commit) goes up once, or gh cannot open the PR.
    const stacked = body.defaultBase && base !== validBranch(body.defaultBase, 'Branch base');
    const baseUp = stacked || (await git(cwd, ['ls-remote', '--exit-code', '--heads', 'origin', base])).code === 2;
    await git(cwd, ['push', '-q', '-u', 'origin', branch, ...(baseUp && await hasRef(cwd, `refs/heads/${base}`) ? [base] : [])],'git push (confira o acesso ao repositório; "gh auth setup-git" configura a senha do git)');
    const view = await gh(cwd, ['pr', 'view', branch, '--json', 'url,number,state,isDraft']);
    let pr = null; try { pr = view.code === 0 ? JSON.parse(view.out) : null; } catch {}
    const file = path.join(tmpDir, `pr-${crypto.randomUUID()}.md`);
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(file, text || title, { mode: 0o600 });
    try {
      if (pr && pr.state === 'OPEN') {
        await gh(cwd, ['pr', 'edit', branch, '--title', title, '--body-file', file], 'gh pr edit');
        return { ok: true, branch, base, committed, commits, pushed: true, url: pr.url, number: pr.number, draft: !!pr.isDraft, updated: true };
      }
      const r = await gh(cwd, ['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body-file', file, ...(draft ? ['--draft'] : [])], 'gh pr create');
      const url = r.out.split('\n').map(s => s.trim()).filter(s => /^https?:\/\//.test(s)).pop() || null;
      return { ok: true, branch, base, committed, commits, pushed: true, url, number: Number(url?.match(/\/pull\/(\d+)/)?.[1]) || null, draft, updated: false };
    } finally { fsp.rm(file, { force: true }).catch(() => {}); }
  }

  return { startBranch, openPr, ghStatus };
}

module.exports = { createGitPr, validBranch, validRemote };

#!/usr/bin/env node
// Fake GitHub CLI for the bridge tests: keeps the PRs in FAKE_GH_STATE (JSON) and logs every call to FAKE_GH_LOG.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_GH_STATE, logFile = process.env.FAKE_GH_LOG;
const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { prs: {}, next: 1 };
const opt = name => { const i = args.indexOf(name); return i > -1 ? args[i + 1] : undefined; };
if (logFile) appendFileSync(logFile, JSON.stringify({ args, cwd: process.cwd(), prompt: process.env.GH_PROMPT_DISABLED }) + '\n');
const save = () => stateFile && writeFileSync(stateFile, JSON.stringify(state));
const [cmd, sub] = args;

if (cmd === 'pr' && sub === 'view') {
  const pr = state.prs[args[2]];
  if (!pr) { process.stderr.write(`no pull requests found for branch "${args[2]}"\n`); process.exit(1); }
  process.stdout.write(JSON.stringify({ url: pr.url, number: pr.number, state: pr.state, isDraft: pr.isDraft }));
} else if (cmd === 'pr' && sub === 'create') {
  const head = opt('--head'), number = state.next++;
  const url = `https://github.com/squad/teste/pull/${number}`;
  state.prs[head] = { url, number, state: 'OPEN', isDraft: args.includes('--draft'), base: opt('--base'), title: opt('--title'), body: readFileSync(opt('--body-file'), 'utf8') };
  save();
  process.stdout.write(`Creating pull request for ${head} into ${opt('--base')}\n\n${url}\n`);
} else if (cmd === 'pr' && sub === 'edit') {
  const pr = state.prs[args[2]];
  if (!pr) process.exit(1);
  Object.assign(pr, { title: opt('--title'), body: readFileSync(opt('--body-file'), 'utf8') });
  save();
  process.stdout.write(pr.url + '\n');
} else if (cmd === 'pr' && sub === 'list') {
  const pr = state.prs[opt('--head')];
  process.stdout.write(JSON.stringify(pr && pr.state === opt('--state')?.toUpperCase() ? [{ number: pr.number }] : []));
} else {
  process.stderr.write(`fake gh: unknown command ${args.join(' ')}\n`);
  process.exit(1);
}

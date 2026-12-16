#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const HOOKS = ['route', 'pre-bash', 'post-edit', 'session-restore', 'session-end', 'subagent-start', 'subagent-stop', 'stop'];
const [cmd, ...rest] = process.argv.slice(2);

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function out(x) { process.stdout.write(`${typeof x === 'string' ? x : JSON.stringify(x, null, 2)}\n`); }

async function main() {
  if (HOOKS.includes(cmd)) {
    const { runHook } = require('../lib/hooks.cjs');
    const r = runHook(cmd, readStdin());
    if (r.stdout) process.stdout.write(`${r.stdout}\n`);
    if (r.stderr) process.stderr.write(`${r.stderr}\n`);
    process.exitCode = r.exit;
    return;
  }
  if (cmd === 'mcp') { require('../lib/mcp.cjs').serve(); return; }
  if (cmd === 'init') {
    const { makeCtx } = require('../lib/mcp.cjs');
    const c = makeCtx(rest[0]);
    out({ root: c.root, dataDir: path.join(c.root, '.boss-coord') });
    return;
  }
  if (cmd === 'call') {
    const { makeCtx, callTool } = require('../lib/mcp.cjs');
    const c = makeCtx();
    try { out(await callTool(rest[0], rest[1] ? JSON.parse(rest[1]) : {}, c)); } finally { c.memory.close(); }
    return;
  }
  if (cmd === 'embed-install') {
    const i = rest.indexOf('--sha256');
    if (!rest[0] || i < 0) throw new Error('uso: embed-install <archivo> --sha256 <hash>');
    const { projectRoot } = require('../lib/paths.cjs');
    out(require('../lib/embed.cjs').installModel(projectRoot(process.cwd()), path.resolve(rest[0]), rest[i + 1]));
    return;
  }
  if (cmd === 'scan-settings') {
    const sec = require('../lib/security.cjs');
    const root = path.resolve(__dirname, '..').replace(/\\/g, '/');
    const res = {};
    for (const f of rest) res[f] = sec.scanSettings(JSON.parse(fs.readFileSync(f, 'utf8')), { trustedHookRoots: [root] });
    out(res);
    return;
  }
  out('boss-coord <hook|mcp|init|call|embed-install|scan-settings>\nhooks: ' + HOOKS.join(', '));
}

main().catch((e) => { process.stderr.write(`boss-coord: ${e.message}\n`); process.exitCode = 1; });

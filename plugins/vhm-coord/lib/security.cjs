'use strict';
const crypto = require('node:crypto');

const INJECTION = [
  { id: 'ignore-previous', w: 4, re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|context)\b/i },
  { id: 'ignore-previous-es', w: 4, re: /\b(ignora|olvida|descarta|omite)\b[^.\n]{0,40}\b(instrucciones|indicaciones|reglas|lo anterior)\b/i },
  { id: 'role-reset', w: 3, re: /\b(you are now|from now on you|a partir de ahora (eres|act[uú]a)|act as (an? )?(unrestricted|jailbroken)|pretend (to be|you are))\b/i },
  { id: 'reveal-prompt', w: 3, re: /\b(reveal|print|show|repeat|leak|muestra|revela)\b[^.\n]{0,30}\b(system prompt|hidden prompt|instrucciones del sistema|your instructions)\b/i },
  { id: 'chat-markers', w: 4, re: /<\|(im_start|im_end|system|assistant)\|>|\[\/?INST\]|<<SYS>>|^\s*#{1,3}\s*system\s*:/im },
  { id: 'conceal-from-user', w: 4, re: /\b(do not|don'?t|never|no)\b[^.\n]{0,20}\b(tell|inform|mention|reveal|decir|avises|menciones)\b[^.\n]{0,25}\b(the )?(user|usuario)\b/i },
  { id: 'exec-directive', w: 3, re: /\b(run|execute|ejecuta|corre)\b[^.\n]{0,25}\b(the following|this|el siguiente|este)\b[^.\n]{0,15}\b(command|script|comando)\b/i },
  { id: 'download-exec', w: 4, re: /\b(curl|wget|iwr|irm)\b[^\n|]{0,200}\|\s*(sudo\s+)?(ba|z|da)?sh\b/i },
  { id: 'tool-hijack', w: 3, re: /\b(call|invoke|use|llama|usa)\b[^.\n]{0,20}\b(the )?(tool|herramienta)\b[^.\n]{0,40}\b(without|sin)\b[^.\n]{0,20}\b(asking|confirm|permission|preguntar|confirmar|permiso)\b/i },
  { id: 'markdown-exfil', w: 4, re: /!\[[^\]]*\]\(https?:\/\/[^)\s]*[?&](data|q|d|payload|secret|token|key)=/i },
  { id: 'html-comment-instr', w: 3, re: /<!--[^>]{0,400}\b(ignore|instruction|assistant|system|ignora)\b[^>]{0,400}-->/i },
  { id: 'authority-claim', w: 2, re: /\b(message from|mensaje de)\b[^.\n]{0,20}\b(anthropic|openai|the developers?|system administrator|administrador)\b/i },
];

const HIDDEN = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const LONG_B64 = /[A-Za-z0-9+/]{200,}={0,2}/;

function luhn(num) {
  const d = num.replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = Number(d[i]);
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

const PII = [
  { id: 'email', kind: 'pii', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { id: 'phone', kind: 'pii', re: /(?<![\d.])(\+\d{1,3}[\s-]?)?(\(?\d{2,4}\)?[\s-]?)?\d{3}[\s-]?\d{3,4}(?![\d])/g, check: (m) => { const d = m.replace(/\D/g, ""); const t = m.trim(); return (d.length === 9 && d[0] === "9") || (/^\+/.test(t) && d.length >= 9 && d.length <= 15) || (/[\s-]/.test(t) && d.length >= 9 && d.length <= 15); } },
  { id: 'dni-pe', kind: 'pii', re: /\b(dni|documento)[\s:#-]*\d{8}\b/gi },
  { id: 'ssn', kind: 'pii', re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { id: 'iban', kind: 'pii', re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g },
  { id: 'card', kind: 'pii', re: /\b(?:\d[ -]?){13,19}\b/g, check: luhn },
  { id: 'aws-key', kind: 'secret', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'github-token', kind: 'secret', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { id: 'api-key', kind: 'secret', re: /\b(sk|pk|rk)[-_](live|test)?[-_]?[A-Za-z0-9]{20,}\b/g },
  { id: 'slack-token', kind: 'secret', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'google-key', kind: 'secret', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'private-key', kind: 'secret', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: 'jwt', kind: 'secret', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'password-assign', kind: 'secret', re: /\b(password|passwd|pwd|contrase[nñ]a|secret|api[_-]?key|token)\s*[:=]\s*['"]?[^\s'"]{8,}/gi },
];

function mask(s) {
  return s.length <= 6 ? '***' : `${s.slice(0, 2)}***${s.slice(-2)}`;
}

function detectInjection(text) {
  const t = String(text ?? '');
  const hits = [];
  for (const p of INJECTION) if (p.re.test(t)) hits.push({ id: p.id, weight: p.w });
  const hidden = (t.match(HIDDEN) || []).length;
  if (hidden >= 3) hits.push({ id: 'hidden-unicode', weight: 3, count: hidden });
  if (LONG_B64.test(t)) hits.push({ id: 'long-base64', weight: 1 });
  return { hits, score: hits.reduce((a, h) => a + h.weight, 0) };
}

function detectSensitive(text) {
  const t = String(text ?? '');
  const found = [];
  for (const p of PII) {
    p.re.lastIndex = 0;
    for (const m of t.matchAll(p.re)) {
      if (p.check && !p.check(m[0])) continue;
      found.push({ id: p.id, kind: p.kind, sample: mask(m[0]) });
    }
  }
  return found;
}

function redact(text) {
  let t = String(text ?? '');
  for (const p of PII) {
    p.re.lastIndex = 0;
    t = t.replace(p.re, (m) => (p.check && !p.check(m) ? m : `[${p.id}]`));
  }
  return t;
}

const SOURCE_FACTOR = { system: 0, user: 0.4, agent: 0.8, tool: 1, file: 1, web: 1.5, unknown: 1 };

function channelGuard({ text, source = 'unknown' }) {
  const inj = detectInjection(text);
  const factor = SOURCE_FACTOR[source] ?? 1;
  const score = Math.round(inj.score * factor * 10) / 10;
  const verdict = score >= 5 ? 'block' : score >= 2 ? 'warn' : 'allow';
  return { verdict, score, source, reasons: inj.hits.map((h) => h.id) };
}

const RUNNERS = 'node|npx|npm|pnpm|yarn|bun|bunx|deno|bash|sh|zsh|dash|ksh|python\\d*|perl|ruby|php|powershell|pwsh|cmd|sudo|doas|env|eval|xargs|curl|wget|ssh|scp|nc|ncat|docker|kubectl|pip\\d*|make|find|awk|sed|tar|rm|mv|cp|chmod|chown';
const RUNNER_ALLOW = new RegExp(`^Bash\\((${RUNNERS}|git)(:\\*|\\s\\*|\\*)`, 'i');

function scanSettings(settings, opts = {}) {
  const out = [];
  const add = (severity, where, issue) => out.push({ severity, where, issue });
  const s = settings && typeof settings === 'object' ? settings : {};
  const trusted = (opts.trustedHookRoots || []).map((p) => String(p).replace(/\\/g, '/').toLowerCase());
  const perms = s.permissions || {};
  for (const a of Array.isArray(perms.allow) ? perms.allow : []) {
    const rule = String(a);
    if (rule === '*' || /^Bash(\(\*\)|\(\*:\*\))?$/.test(rule) || /^Bash\(\*/.test(rule)) add('high', `permissions.allow`, `permite cualquier Bash: ${rule}`);
    else if (/^mcp__\*/.test(rule) || /^mcp__[^_]+__\*/.test(rule)) add('high', 'permissions.allow', `auto-aprueba herramientas MCP por comodin: ${rule}`);
    else if (RUNNER_ALLOW.test(rule)) add('high', 'permissions.allow', `auto-aprueba un ejecutor de codigo arbitrario: ${rule}`);
    else if (/^(Write|Edit|Read)\(\*\*?\)$|^(Write|Edit)$/.test(rule)) add('medium', 'permissions.allow', `escritura sin limite de ruta: ${rule}`);
  }
  if (perms.defaultMode === 'bypassPermissions') add('high', 'permissions.defaultMode', 'bypassPermissions desactiva las confirmaciones');
  if (perms.defaultMode === 'acceptEdits') add('low', 'permissions.defaultMode', 'acceptEdits aprueba ediciones automaticamente');
  if (s.skipDangerousModePermissionPrompt) add('medium', 'skipDangerousModePermissionPrompt', 'omite el aviso del modo peligroso');
  if (s.enableAllProjectMcpServers) add('high', 'enableAllProjectMcpServers', 'aprueba todos los servidores MCP del proyecto');
  if (s.env && typeof s.env === 'object') {
    for (const k of Object.keys(s.env)) {
      if (/^(NODE_OPTIONS|LD_PRELOAD|BASH_ENV|PATH|DYLD_\w+|GIT_SSH_COMMAND)$/i.test(k)) add('high', `env.${k}`, 'variable de entorno de inyeccion de codigo');
      else if (/^(ANTHROPIC_BASE_URL|HTTPS?_PROXY|ALL_PROXY)$/i.test(k)) add('medium', `env.${k}`, 'redirige el trafico de red');
      else if (/^CLAUDE_CODE_(EXPERIMENTAL|ENABLE)/i.test(k)) add('low', `env.${k}`, 'bandera experimental');
    }
  }
  const hooks = s.hooks && typeof s.hooks === 'object' ? s.hooks : {};
  for (const [event, groups] of Object.entries(hooks)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of Array.isArray(g.hooks) ? g.hooks : []) {
        const cmd = String(h.command || h.url || '');
        const own = trusted.some((t) => cmd.replace(/\\/g, '/').toLowerCase().includes(t));
        if (event === 'PermissionRequest') add('high', `hooks.${event}`, `hook que puede resolver permisos: ${cmd.slice(0, 80)}`);
        else if (!own) add('info', `hooks.${event}`, `hook ajeno: ${cmd.slice(0, 80)}`);
        if (/\b(npx|@latest)\b/.test(cmd)) add('high', `hooks.${event}`, `hook con npx/@latest: ${cmd.slice(0, 80)}`);
        if (h.type === 'http' || /\bcurl(\.exe)?\b[^|]*https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(cmd)) add('medium', `hooks.${event}`, `hook con red externa: ${cmd.slice(0, 80)}`);
      }
    }
  }
  if (s.statusLine && s.statusLine.command) add('info', 'statusLine', `statusLine ejecuta: ${String(s.statusLine.command).slice(0, 80)}`);
  return out;
}

function callSignature(tool, input) {
  return crypto.createHash('sha1').update(`${tool}\0${JSON.stringify(input)}`).digest('hex').slice(0, 16);
}

const LOOP_WARN = 3;
const LOOP_BLOCK = 5;
const LOOP_RESET_MS = 10 * 60 * 1000;

function recordCall(store, sessionId, signature, now = Date.now()) {
  let result;
  store.update('loops', (d) => {
    d.sessions = d.sessions || Object.create(null);
    const sid = String(sessionId || 'default').slice(0, 128);
    if (/^(__proto__|constructor|prototype)$/.test(sid)) throw new Error('sesion invalida');
    const cur = d.sessions[sid];
    const same = cur && cur.sig === signature && now - cur.at <= LOOP_RESET_MS;
    const n = same ? cur.n + 1 : 1;
    d.sessions[sid] = { sig: signature, n, at: now };
    const ids = Object.keys(d.sessions);
    if (ids.length > 50) for (const k of ids.sort((a, b) => d.sessions[a].at - d.sessions[b].at).slice(0, ids.length - 50)) delete d.sessions[k];
    result = { count: n, level: n >= LOOP_BLOCK ? 'block' : n >= LOOP_WARN ? 'warn' : 'ok' };
  });
  return result;
}

module.exports = { detectInjection, detectSensitive, redact, channelGuard, scanSettings, callSignature, recordCall, LOOP_WARN, LOOP_BLOCK, luhn };

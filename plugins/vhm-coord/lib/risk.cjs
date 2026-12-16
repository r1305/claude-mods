'use strict';
const os = require('node:os');
const path = require('node:path');
const { isForbiddenEnv } = require('./validate.cjs');
const { within } = require('./paths.cjs');

const MAX_LEN = 50000;
const DYN = '\u0001';
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'busybox']);
const PS_SHELLS = new Set(['powershell', 'pwsh']);
const DOWNLOADERS = new Set(['curl', 'wget', 'fetch', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'aria2c']);
const NET_TOOLS = new Set([...DOWNLOADERS, 'nc', 'ncat', 'netcat', 'socat', 'scp', 'sftp', 'rsync', 'ssh', 'ftp', 'telnet']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'perl', 'ruby', 'php', 'deno', 'bun', 'pwsh', 'powershell', 'iex', 'invoke-expression']);
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'mycli', 'pgcli', 'mongosh', 'mongo', 'redis-cli']);
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'command', 'builtin', 'exec', 'nice', 'ionice', 'timeout', 'xargs', 'stdbuf', 'setsid', 'chrt', 'unbuffer', 'watch', 'then', 'do', 'else', '!', '{', 'if', 'while', 'until']);
const SYSTEM_TOP = new Set(['usr', 'etc', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'boot', 'dev', 'proc', 'sys', 'var', 'root', 'home', 'opt', 'srv', 'mnt', 'media', 'windows', 'program files', 'program files (x86)', 'programdata', 'users', 'system', 'library', 'applications', 'private']);
const SECRET_PATH = /(^|[\\/])(\.env(\.[\w-]+)?|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pgpass|credentials|\.git-credentials|[^\\/]*\.(pem|key|ppk|p12|pfx|kdbx))$|[\\/]\.(ssh|aws|gnupg|kube)[\\/]/i;
const SECRET_OK = /\.(example|sample|template|dist)$/i;
const SECRET_TEXT = [
  /AKIA[0-9A-Z]{16}/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bsk-[A-Za-z0-9_-]{20,}/, /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAIza[0-9A-Za-z_-]{35}/, /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/i,
];
const FORK_BOMB = /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:?\s*&/;

function finding(level, code, reason) { return { level, code, reason }; }

function parseShell(cmd, ps = false, depth = 0) {
  if (depth > 6) throw new Error('anidacion excesiva');
  const segments = [];
  const nested = [];
  let words = [];
  let cur = '';
  let has = false;
  let op = '';
  let pipeNext = false;
  const flushWord = () => { if (has) { words.push(cur); cur = ''; has = false; } };
  const flushSeg = (nextOp) => {
    flushWord();
    if (words.length) segments.push({ words, op, pipedFrom: pipeNext });
    words = [];
    pipeNext = nextOp === '|';
    op = nextOp;
  };
  const readSub = (i, open, close) => {
    let d = 1;
    let j = i;
    while (j < cmd.length) {
      const c = cmd[j];
      if (c === open) d++;
      else if (c === close && --d === 0) return j;
      j++;
    }
    throw new Error('sustitucion sin cerrar');
  };
  const heredocs = [];
  const bodyNested = (text) => {
    let k = 0;
    while (k < text.length) {
      if (text[k] === '\\') { k += 2; continue; }
      if (text[k] === '$' && text[k + 1] === '(') {
        let d = 1;
        let j = k + 2;
        while (j < text.length && d > 0) { if (text[j] === '(') d++; else if (text[j] === ')') d--; j++; }
        nested.push(text.slice(k + 2, j - 1));
        k = j;
        continue;
      }
      if (text[k] === '`') {
        const e = text.indexOf('`', k + 1);
        if (e < 0) break;
        nested.push(text.slice(k + 1, e));
        k = e + 1;
        continue;
      }
      k++;
    }
  };
  const consumeHeredocs = (from) => {
    let p = from;
    for (const h of heredocs.splice(0)) {
      const lines = [];
      while (p < cmd.length) {
        let e = cmd.indexOf('\n', p);
        if (e < 0) e = cmd.length;
        const line = cmd.slice(p, e).replace(/\r$/, '');
        p = Math.min(e + 1, cmd.length);
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
        lines.push(line);
      }
      if (!h.quoted) bodyNested(lines.join('\n'));
    }
    return p;
  };
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && cmd[i + 2] !== '(') {
      let j = i + 2;
      const strip = cmd[j] === '-';
      if (strip) j++;
      while (cmd[j] === ' ' || cmd[j] === '\t') j++;
      let delim = '';
      let quoted = false;
      while (j < cmd.length && !/[\s;&|<>()]/.test(cmd[j])) {
        const ch = cmd[j];
        if (ch === "'" || ch === '"' || ch === '\\') { quoted = true; j++; continue; }
        delim += ch;
        j++;
      }
      if (delim) {
        flushWord();
        words.push(strip ? '<<-' : '<<');
        heredocs.push({ delim, quoted, strip });
        i = j;
        continue;
      }
    }
    if (c === '\n' && heredocs.length) {
      flushSeg(';');
      i = consumeHeredocs(i + 1);
      continue;
    }
    if (c === "'" ) {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) throw new Error('comilla simple sin cerrar');
      cur += cmd.slice(i + 1, j); has = true; i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < cmd.length) {
        const d = cmd[j];
        if (d === '"') { closed = true; break; }
        if (d === '\\' && !ps) { cur += cmd[j + 1] ?? ''; j += 2; continue; }
        if (d === '`' && ps) { cur += cmd[j + 1] ?? ''; j += 2; continue; }
        if (d === '$' && cmd[j + 1] === '(') {
          const e = readSub(j + 2, '(', ')');
          nested.push(cmd.slice(j + 2, e)); cur += DYN; j = e + 1; continue;
        }
        if (d === '`') {
          const e = cmd.indexOf('`', j + 1);
          if (e < 0) throw new Error('backtick sin cerrar');
          nested.push(cmd.slice(j + 1, e)); cur += DYN; j = e + 1; continue;
        }
        cur += d; j++;
      }
      if (!closed) throw new Error('comilla doble sin cerrar');
      has = true; i = j + 1; continue;
    }
    if (c === '\\' && !ps) { if (cmd[i + 1] === '\n') { i += 2; continue; } cur += cmd[i + 1] ?? ''; has = true; i += 2; continue; }
    if (c === '`') {
      if (ps) { cur += cmd[i + 1] ?? ''; has = true; i += 2; continue; }
      const e = cmd.indexOf('`', i + 1);
      if (e < 0) throw new Error('backtick sin cerrar');
      nested.push(cmd.slice(i + 1, e)); cur += DYN; has = true; i = e + 1; continue;
    }
    if (c === '$' && cmd[i + 1] === '(') {
      const e = readSub(i + 2, '(', ')');
      nested.push(cmd.slice(i + 2, e)); cur += DYN; has = true; i = e + 1; continue;
    }
    if ((c === '<' || c === '>') && cmd[i + 1] === '(') {
      const e = readSub(i + 2, '(', ')');
      nested.push(cmd.slice(i + 2, e)); cur += DYN; has = true; i = e + 1; continue;
    }
    if (c === '#' && !has && (i === 0 || /\s/.test(cmd[i - 1]))) {
      const e = cmd.indexOf('\n', i);
      i = e < 0 ? cmd.length : e; continue;
    }
    if (c === ';' || c === '\n' || c === '(' || c === ')') { flushSeg(';'); i++; continue; }
    if (c === '&' || c === '|') {
      const two = cmd[i + 1] === c;
      if (c === '&' && !two && (cmd[i - 1] === '>' || cmd[i + 1] === '>')) { cur += c; has = true; i++; continue; }
      flushSeg(c === '|' && !two ? '|' : (two ? c + c : '&'));
      i += two ? 2 : 1; continue;
    }
    if (c === '>' || c === '<') {
      flushWord();
      let r = c; i++;
      while (cmd[i] === c) { r += c; i++; }
      words.push(r); continue;
    }
    if (/\s/.test(c)) { flushWord(); i++; continue; }
    cur += c; has = true; i++;
  }
  flushSeg(';');
  return { segments, nested };
}

function baseName(w) {
  return String(w).replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '');
}

function toMsys(p) {
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:${m[2] || '/'}` : p;
}

function classifyTarget(raw, ctx) {
  let t = String(raw);
  if (t.includes(DYN)) return 'dynamic';
  if (/^\$\{?HOME\}?\/?\*?$/.test(t) || /^\$\{?(USERPROFILE|HOMEPATH)\}?\/?\*?$/.test(t)) return 'catastrophic';
  if (t.includes('$')) return 'dynamic';
  if (/^~[^/\\]*$/.test(t) || /^~[/\\]\*?$/.test(t)) return 'catastrophic';
  if (t.startsWith('~')) return 'outside';
  t = t.replace(/\/\*$|\\\*$|\/\.\*$/, '');
  if (t === '') return 'catastrophic';
  if (t === '*' || t === '.*' || t === './*' || t === '.' || t === './') return 'wide';
  if (t === '..' || t === '../' || /^(\.\.[\\/])+\.?\.?$/.test(t)) return 'catastrophic';
  const msys = toMsys(t.replace(/\\/g, '/'));
  const isAbs = path.isAbsolute(msys) || /^[a-zA-Z]:[\\/]?/.test(msys) || msys.startsWith('/');
  if (!isAbs) {
    const abs = path.resolve(ctx.cwd, msys);
    if (abs === path.resolve(ctx.root)) return 'wide';
    return within(ctx.root, abs) ? 'inside' : 'outside';
  }
  const parts = msys.replace(/^[a-zA-Z]:/, (m) => m.toLowerCase()).split('/').filter(Boolean);
  if (parts.length === 0) return 'catastrophic';
  const drive = /^[a-z]:$/.test(parts[0]);
  if (drive && parts.length <= 1) return 'catastrophic';
  const top = (drive ? parts[1] : parts[0]).toLowerCase();
  const depth = drive ? parts.length - 1 : parts.length;
  if (SYSTEM_TOP.has(top) && depth <= 2) return 'catastrophic';
  const abs = path.resolve(msys);
  const home = path.resolve(os.homedir());
  const nz = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (nz(home) === nz(abs) || within(abs, home)) return 'catastrophic';
  if (nz(abs) === nz(path.resolve(ctx.root))) return 'wide';
  return within(ctx.root, abs) ? 'inside' : 'outside';
}

function stripWrappers(words, out) {
  let w = words.slice();
  for (let guard = 0; guard < 8 && w.length; guard++) {
    const name = baseName(w[0]);
    if (!WRAPPERS.has(name)) break;
    if (name === 'sudo' || name === 'doas') {
      out.elevated = true;
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) k += (/^-[ugCpTrt]$/.test(w[k]) ? 2 : 1);
      w = w.slice(k);
    } else if (name === 'env') {
      let k = 1;
      while (k < w.length && (w[k].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[k]))) {
        if (/^[A-Za-z_]\w*=/.test(w[k])) out.assign.push(w[k].split('=')[0]);
        k += (/^-[uCS]$/.test(w[k]) ? 2 : 1);
      }
      w = w.slice(k);
    } else if (name === 'timeout') {
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) k += (/^-[sk]$/.test(w[k]) ? 2 : 1);
      w = w.slice(k + 1);
    } else if (name === 'nice' || name === 'ionice' || name === 'chrt') {
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) k += (/^-n$/.test(w[k]) ? 2 : 1);
      w = w.slice(k);
    } else if (name === 'xargs') {
      out.xargs = true;
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) k += (/^-[IiLnPsdE]$/.test(w[k]) ? 2 : 1);
      w = w.slice(k);
    } else {
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) k++;
      w = w.slice(k);
    }
  }
  return w;
}

function evalRm(name, args, ctx, f) {
  let recursive = false;
  const targets = [];
  let endOpts = false;
  for (const a of args) {
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && /^--no-preserve-root$/i.test(a)) { f.push(finding('block', 'rm-no-preserve-root', 'rm --no-preserve-root')); continue; }
    if (!endOpts && /^--recursive$/i.test(a)) { recursive = true; continue; }
    if (!endOpts && /^-[a-zA-Z]+$/.test(a)) {
      if (name === 'remove-item' || name === 'ri') { if (/^-r(ecurse)?$/i.test(a)) recursive = true; continue; }
      if (/[rR]/.test(a)) recursive = true;
      continue;
    }
    if (!endOpts && /^\/[sS]$/.test(a)) { recursive = true; continue; }
    if (!endOpts && /^\/[a-zA-Z]$/.test(a) && (name === 'rd' || name === 'rmdir' || name === 'del' || name === 'erase')) continue;
    if (!endOpts && a.startsWith('--')) continue;
    targets.push(a);
  }
  if (name === 'rmdir' || name === 'rd') recursive = recursive || false;
  if (ctx.xargsFlag && targets.length === 0 && recursive) f.push(finding('ask', 'rm-xargs', 'rm recursivo con objetivos desde xargs'));
  for (const t of targets) {
    const k = classifyTarget(t, ctx);
    if (k === 'catastrophic') f.push(finding('block', 'rm-catastrophic', `${name} sobre ${t}`));
    else if (!recursive) continue;
    else if (k === 'wide') f.push(finding('ask', 'rm-wide', `${name} recursivo sobre ${t} (borra todo el directorio)`));
    else if (k === 'dynamic') f.push(finding('ask', 'rm-dynamic', `${name} recursivo con objetivo dinamico ${String(t).replace(DYN, '$(...)')}`));
    else if (k === 'outside') f.push(finding('ask', 'rm-outside', `${name} recursivo fuera del proyecto: ${t}`));
    else if (/(^|[\\/])\.git([\\/]|$)/.test(String(t))) f.push(finding('ask', 'rm-git', `${name} recursivo sobre .git`));
    else f.push(finding('warn', 'rm-recursive-inside', `${name} recursivo dentro del proyecto: ${t}`));
  }
}

function gitSub(args) {
  const g = [];
  let k = 0;
  while (k < args.length && args[k].startsWith('-')) {
    const a = args[k];
    if (a === '-c') { g.push(args[k + 1] || ''); k += 2; continue; }
    if (/^-c.+=/.test(a)) { g.push(a.slice(2)); k++; continue; }
    if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path') k += 2;
    else k++;
  }
  return { sub: (args[k] || '').toLowerCase(), rest: args.slice(k + 1), configs: g };
}

function evalGit(args, f) {
  const { sub, rest, configs } = gitSub(args);
  for (const c of configs) {
    if (/(sshcommand|hookspath|fsmonitor|pager|editor|askpass|proxy|credential\.helper|^alias\.|core\.gitproxy|diff\.external|textconv|uploadpack|receivepack|protocol\.ext)/i.test(c)) f.push(finding('block', 'git-config-exec', `git -c ${c.split('=')[0]} ejecuta codigo arbitrario`));
  }
  const has = (re) => rest.some((a) => re.test(a));
  if (sub === 'push') {
    if (has(/^(--force(-with-lease(=.*)?)?(-if-includes)?|-f|-[a-zA-Z]*f[a-zA-Z]*|--mirror|--delete|-d)$/) && !has(/^--(dry-run)$/)) f.push(finding('block', 'git-push-force', 'git push --force/--mirror/--delete'));
    else if (has(/^\+.+|^:[^:]+$/)) f.push(finding('block', 'git-push-force', 'git push con refspec forzado (+ref o :ref)'));
    if (has(/^--no-verify$/)) f.push(finding('block', 'git-no-verify', 'git push --no-verify'));
  } else if (sub === 'commit') {
    if (has(/^(--no-verify|-n)$/)) f.push(finding('block', 'git-no-verify', 'git commit --no-verify'));
  } else if (sub === 'reset') {
    if (has(/^--hard$/)) f.push(finding('ask', 'git-reset-hard', 'git reset --hard descarta cambios'));
  } else if (sub === 'clean') {
    if (has(/^(-[a-zA-Z]*[fdx][a-zA-Z]*|--force)$/)) f.push(finding('ask', 'git-clean', 'git clean elimina archivos sin seguimiento'));
  } else if (sub === 'checkout' || sub === 'restore' || sub === 'switch') {
    if ((sub === 'checkout' && has(/^--$/)) || has(/^(\.|:\/|\*)$/) || has(/^(-f|--force|--discard-changes)$/)) f.push(finding('ask', 'git-discard', `git ${sub} descarta cambios locales`));
  } else if (sub === 'stash') {
    if (/^(drop|clear)$/.test(rest[0] || '')) f.push(finding('ask', 'git-stash-drop', 'git stash drop/clear'));
  } else if (sub === 'branch') {
    if (has(/^(-D|--delete|-d|-[a-zA-Z]*D)$/)) f.push(finding('ask', 'git-branch-delete', 'git branch -D'));
  } else if (sub === 'filter-branch' || sub === 'filter-repo' || sub === 'update-ref' || sub === 'replace') {
    f.push(finding('block', 'git-rewrite', `git ${sub} reescribe historial`));
  } else if (sub === 'reflog' && /^(expire|delete)$/.test(rest[0] || '')) {
    f.push(finding('ask', 'git-reflog', 'git reflog expire/delete'));
  } else if (sub === 'gc' && has(/^--prune/)) {
    f.push(finding('ask', 'git-gc-prune', 'git gc --prune'));
  } else if (sub === 'rebase' && has(/^--(root|onto)$/)) {
    f.push(finding('ask', 'git-rebase-rewrite', 'git rebase reescribe historial'));
  }
}

function scanSql(text, f) {
  const t = text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  if (/\bDROP\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW|USER|ROLE|TRIGGER|FUNCTION)\b/i.test(t)) f.push(finding('ask', 'sql-drop', 'sentencia DROP'));
  if (/\bTRUNCATE\b/i.test(t)) f.push(finding('ask', 'sql-truncate', 'sentencia TRUNCATE'));
  for (const m of t.matchAll(/\bDELETE\s+FROM\s+[^;]*?(;|$)/gi)) {
    if (!/\bWHERE\b/i.test(m[0])) f.push(finding('ask', 'sql-delete-no-where', 'DELETE sin WHERE'));
  }
  for (const m of t.matchAll(/\bUPDATE\s+\S+\s+SET\s+[^;]*?(;|$)/gi)) {
    if (!/\bWHERE\b/i.test(m[0])) f.push(finding('ask', 'sql-update-no-where', 'UPDATE sin WHERE'));
  }
}

function evalSegment(seg, ctx, f, segs, idx, depth) {
  const info = { elevated: false, assign: [], xargs: false };
  let words = seg.words.slice();
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) { info.assign.push(words[0].split('=')[0]); words.shift(); }
  words = stripWrappers(words, info);
  for (const name of info.assign) {
    if (isForbiddenEnv(name)) f.push(finding('block', 'env-forbidden', `variable de entorno prohibida ${name}`));
  }
  if (!words.length) return;
  const name = baseName(words[0]);
  const args = words.slice(1);
  const ctx2 = { ...ctx, xargsFlag: info.xargs };
  if (info.elevated) f.push(finding('ask', 'elevated', 'elevacion de privilegios (sudo/doas)'));

  if (words.some((w) => w === '>' || w === '>>' )) {
    for (let k = 0; k < words.length - 1; k++) {
      if ((words[k] === '>' || words[k] === '>>') && /^\/dev\/(sd|nvme|hd|disk|mmcblk|vd|xvd)/i.test(words[k + 1])) f.push(finding('block', 'redirect-device', `redireccion a ${words[k + 1]}`));
    }
  }
  if (SHELLS.has(name) || PS_SHELLS.has(name) || name === 'cmd') {
    const idx2 = args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a) || /^-command$/i.test(a) || /^\/c$/i.test(a) || /^-encodedcommand$/i.test(a));
    if (idx2 >= 0) {
      if (/^-encodedcommand$/i.test(args[idx2])) f.push(finding('block', 'encoded-command', 'powershell -EncodedCommand no evaluable'));
      else if (args[idx2 + 1] !== undefined) analyze(args.slice(idx2 + 1).join(' '), { ...ctx, ps: PS_SHELLS.has(name) || name === 'cmd' }, f, depth + 1);
    }
  }
  if (name === 'eval') analyze(args.join(' '), ctx, f, depth + 1);
  if (name === 'rm' || name === 'unlink' || name === 'shred' || name === 'rmdir' || name === 'rd' || name === 'del' || name === 'erase' || name === 'remove-item' || name === 'ri') evalRm(name, args, ctx2, f);
  else if (name === 'git') evalGit(args, f);
  else if (name === 'find') {
    if (args.includes('-delete') || args.some((a, k) => a === '-exec' && /^(rm|shred|unlink)$/.test(baseName(args[k + 1] || '')))) {
      const start = args.find((a) => !a.startsWith('-') && a !== '(' && a !== '!');
      const k = start ? classifyTarget(start, ctx) : 'wide';
      if (k === 'catastrophic') f.push(finding('block', 'find-delete', `find ${start} con borrado`));
      else if (k === 'outside' || k === 'dynamic') f.push(finding('ask', 'find-delete', `find ${start} con borrado fuera del proyecto`));
    }
  } else if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
    const rec = args.some((a) => /^-[a-zA-Z]*R[a-zA-Z]*$|^--recursive$/.test(a));
    if (rec) for (const t of args.filter((a) => !a.startsWith('-'))) if (classifyTarget(t, ctx) === 'catastrophic') f.push(finding('block', 'chmod-catastrophic', `${name} -R sobre ${t}`));
  } else if (name === 'dd') {
    if (args.some((a) => /^of=\/dev\//i.test(a))) f.push(finding('block', 'dd-device', 'dd hacia un dispositivo'));
  } else if (/^mkfs(\..+)?$|^(fdisk|parted|wipefs|diskpart|format|sfdisk|cfdisk|mklabel)$/.test(name)) {
    f.push(finding('block', 'disk-tool', `${name} modifica discos`));
  } else if (/^(shutdown|reboot|halt|poweroff|init|telinit)$/.test(name)) {
    f.push(finding('block', 'power', `${name} apaga/reinicia el equipo`));
  } else if (name === 'mv' || name === 'cp') {
    if (args.some((a) => /^\/dev\/(sd|nvme|hd|disk)/i.test(a))) f.push(finding('block', 'device-write', `${name} hacia un dispositivo`));
  }
  if (SQL_CLIENTS.has(name)) scanSql(words.join(' '), f);
  if (seg.pipedFrom && idx > 0) {
    const prev = segs[idx - 1];
    const prevName = baseName(stripWrappers(prev.words.filter((w) => !/^[A-Za-z_]\w*=/.test(w)), { assign: [] })[0] || '');
    if (DOWNLOADERS.has(prevName) && (SHELLS.has(name) || INTERPRETERS.has(name) || name === 'iex' || name === 'invoke-expression')) f.push(finding('block', 'pipe-to-shell', `${prevName} canalizado a ${name}`));
  }
  if (name === 'iex' || name === 'invoke-expression') {
    if (segs.some((s) => DOWNLOADERS.has(baseName(s.words[0] || '')))) f.push(finding('block', 'pipe-to-shell', 'descarga ejecutada con iex'));
  }
}

function analyze(command, ctx, f, depth) {
  if (depth > 6) { f.push(finding('block', 'depth', 'anidacion excesiva')); return; }
  let parsed;
  try { parsed = parseShell(command, ctx.ps, depth); } catch (e) {
    f.push(finding('block', 'unparseable', `comando no evaluable (${e.message})`)); return;
  }
  const { segments, nested } = parsed;
  segments.forEach((seg, i) => evalSegment(seg, ctx, f, segments, i, depth));
  for (const n of nested) analyze(n, ctx, f, depth + 1);

  const names = segments.map((s) => baseName(stripWrappers(s.words.filter((w) => !/^[A-Za-z_]\w*=/.test(w)), { assign: [] })[0] || ''));
  if (names.some((n) => NET_TOOLS.has(n))) {
    const secretWord = segments.flatMap((s) => s.words).find((w) => SECRET_PATH.test(w.replace(/^@/, '').replace(/^[A-Za-z-]+=/, '')) && !SECRET_OK.test(w));
    if (secretWord) f.push(finding('block', 'secret-exfil', `archivo secreto (${secretWord}) junto a herramienta de red`));
  }
  if (names.some((n) => SQL_CLIENTS.has(n))) scanSql(command, f);
}

function evaluateCommand(command, opts = {}) {
  const findings = [];
  const root = opts.root || process.cwd();
  const ctx = { root, cwd: opts.cwd || root, ps: !!opts.powershell };
  if (typeof command !== 'string' || command.length === 0) {
    findings.push(finding('block', 'empty', 'comando vacio o no textual'));
  } else if (command.length > MAX_LEN) {
    findings.push(finding('block', 'too-long', `comando de mas de ${MAX_LEN} caracteres, no evaluable`));
  } else {
    if (FORK_BOMB.test(command)) findings.push(finding('block', 'fork-bomb', 'fork bomb'));
    if (SECRET_TEXT.some((re) => re.test(command))) findings.push(finding('ask', 'secret-literal', 'posible secreto literal en el comando'));
    analyze(command, ctx, findings, 0);
  }
  const noAsk = opts.permissionMode === 'bypassPermissions' || opts.permissionMode === 'dontAsk';
  let decision = 'allow';
  if (findings.some((x) => x.level === 'block')) decision = 'block';
  else if (findings.some((x) => x.level === 'ask')) decision = noAsk ? 'block' : 'ask';
  const seen = new Set();
  const uniq = findings.filter((x) => { const k = x.code + x.reason; if (seen.has(k)) return false; seen.add(k); return true; });
  return { decision, findings: uniq, escalated: decision === 'block' && !findings.some((x) => x.level === 'block') };
}

module.exports = { evaluateCommand, parseShell, classifyTarget, baseName };

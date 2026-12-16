'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validPath, ValidationError } = require('./validate.cjs');

const DATA_DIR = '.boss-coord';

const SYSTEM_DIRS_POSIX = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/sbin', '/sys', '/usr', '/var', '/opt', '/home', '/Users', '/System', '/Library', '/Applications'];

function norm(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function isRoot(p) {
  return path.parse(p).root === p;
}

function isForbiddenRoot(dir) {
  const d = norm(dir);
  if (isRoot(path.resolve(dir))) return 'raiz del sistema';
  const home = norm(os.homedir());
  if (d === home) return 'directorio home';
  if (path.dirname(path.resolve(dir)) === path.resolve(dir)) return 'raiz del sistema';
  if (process.platform === 'win32') {
    const sys = [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, path.join(os.homedir(), '..'), path.join(os.homedir(), 'AppData')]
      .filter(Boolean).map(norm);
    if (sys.includes(d)) return 'directorio de sistema';
  } else if (SYSTEM_DIRS_POSIX.some((s) => d === s)) {
    return 'directorio de sistema';
  }
  return null;
}

function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  const origin = dir;
  for (;;) {
    if (fs.existsSync(path.join(dir, DATA_DIR)) || fs.existsSync(path.join(dir, '.git'))) break;
    const up = path.dirname(dir);
    if (up === dir) { dir = origin; break; }
    dir = up;
  }
  return dir;
}

function projectRoot(start) {
  const root = findProjectRoot(start);
  const bad = isForbiddenRoot(root);
  if (bad) throw new ValidationError(`raiz de proyecto rechazada (${bad}): ${root}`);
  return root;
}

function within(root, target) {
  const rel = path.relative(norm(root), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realpathDeepest(p) {
  let cur = p;
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail.reverse()); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const up = path.dirname(cur);
      if (up === cur) return p;
      tail.push(path.basename(cur));
      cur = up;
    }
  }
}

function resolveInside(root, input, opts = {}) {
  validPath(input);
  const abs = path.resolve(root, input);
  if (!within(root, abs)) throw new ValidationError('ruta fuera de la raiz del proyecto');
  const rel = path.relative(root, abs);
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts[0] === '.git' && !opts.allowGit) throw new ValidationError('ruta dentro de .git');
  let cur = path.resolve(root);
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) throw new ValidationError('symlink no permitido');
  }
  const realRoot = fs.realpathSync.native(root);
  if (!within(realRoot, realpathDeepest(abs))) throw new ValidationError('realpath fuera de la raiz del proyecto');
  return abs;
}

function dataDir(root) {
  return path.join(root, DATA_DIR);
}

function ensureDataDir(root, sub) {
  const dir = sub ? path.join(dataDir(root), sub) : dataDir(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const guard = path.join(dataDir(root), '.gitignore');
  if (!fs.existsSync(guard)) {
    try { fs.writeFileSync(guard, '*\n', { flag: 'wx', mode: 0o600 }); } catch { /* otra instancia lo creo */ }
  }
  return dir;
}

function inClaudeHome(file, base) { return within(path.join(os.homedir(), '.claude'), path.resolve(base, file)); }

module.exports = { inClaudeHome, DATA_DIR, projectRoot, findProjectRoot, isForbiddenRoot, resolveInside, within, dataDir, ensureDataDir };

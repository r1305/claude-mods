'use strict';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_\-.:]{0,127}$/;
const TEXT_MAX = 10000;
const PATH_MAX = 4096;
const SHELL_META = /[;|&`$<>(){}*?"'\n\r\0]/;

const ENV_DENY_EXACT = new Set([
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'PATH', 'PATHEXT', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'PS4', 'IFS', 'CDPATH', 'PROMPT_COMMAND',
  'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_ASKPASS', 'GIT_EXEC_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
  'GIT_PROXY_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'EDITOR', 'VISUAL', 'PAGER',
  'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYOPT', 'RUBYLIB', 'PERL5OPT', 'PERL5LIB', 'JAVA_TOOL_OPTIONS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'COMSPEC', 'SYSTEMROOT', 'WINDIR',
]);
const ENV_DENY_PREFIX = ['DYLD_', 'LD_', 'NPM_CONFIG_', 'BASH_FUNC_'];

class ValidationError extends Error {
  constructor(message) { super(message); this.name = 'ValidationError'; }
}

function fail(msg) { throw new ValidationError(msg); }

function validId(v, label = 'id') {
  if (typeof v !== 'string' || !ID_RE.test(v)) fail(`${label} invalido (regex ${ID_RE})`);
  if (FORBIDDEN_KEYS.has(v)) fail(`${label} reservado: ${v}`);
  return v;
}

function validText(v, label = 'texto', max = TEXT_MAX) {
  if (typeof v !== 'string') fail(`${label} debe ser texto`);
  if (v.length > max) fail(`${label} excede ${max} caracteres`);
  if (v.includes('\0')) fail(`${label} contiene NUL`);
  return v;
}

function validPath(v, label = 'ruta') {
  if (typeof v !== 'string' || v.length === 0) fail(`${label} vacia`);
  if (v.length > PATH_MAX) fail(`${label} excede ${PATH_MAX}`);
  if (SHELL_META.test(v)) fail(`${label} contiene metacaracteres de shell`);
  if (v.split(/[\\/]+/).includes('..')) fail(`${label} contiene ..`);
  if (v.startsWith('~')) fail(`${label} empieza con ~`);
  return v;
}

function isForbiddenEnv(name) {
  const n = String(name).toUpperCase();
  return ENV_DENY_EXACT.has(n) || ENV_DENY_PREFIX.some((p) => n.startsWith(p));
}

function validEnv(env, label = 'env') {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) fail(`${label} debe ser objeto`);
  const out = Object.create(null);
  for (const k of Object.keys(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) fail(`${label}: nombre invalido ${k}`);
    if (isForbiddenEnv(k)) fail(`${label}: variable prohibida ${k}`);
    out[k] = validText(String(env[k]), `${label}.${k}`, 4096);
  }
  return out;
}

function assertSafeKeys(value, depth = 0) {
  if (depth > 32) fail('estructura demasiado profunda');
  if (Array.isArray(value)) { for (const v of value) assertSafeKeys(v, depth + 1); return; }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(k)) fail(`clave prohibida: ${k}`);
      assertSafeKeys(value[k], depth + 1);
    }
  }
}

function nullProto(value, depth = 0) {
  if (depth > 32) fail('estructura demasiado profunda');
  if (Array.isArray(value)) return value.map((v) => nullProto(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = Object.create(null);
    for (const k of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(k)) fail(`clave prohibida: ${k}`);
      out[k] = nullProto(value[k], depth + 1);
    }
    return out;
  }
  return value;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function num(v, label, min, max, def) {
  if (v === undefined || v === null) {
    if (def !== undefined) return def;
    fail(`${label} requerido`);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) fail(`${label} fuera de rango [${min}, ${max}]`);
  return n;
}

module.exports = {
  ID_RE, TEXT_MAX, PATH_MAX, FORBIDDEN_KEYS, ValidationError,
  validId, validText, validPath, validEnv, isForbiddenEnv, assertSafeKeys, nullProto, plain, num,
};

'use strict';
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { validEnv, validText, ValidationError } = require('./validate.cjs');

const MAX_BODY = 1024 * 1024;
const BLOCKED_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'set-cookie']);

function isPrivateIp(ip) {
  let addr = String(ip);
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (v4mapped) addr = v4mapped[1];
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(addr)) {
    const l = addr.toLowerCase();
    return l === '::' || l === '::1' || l.startsWith('fc') || l.startsWith('fd') || /^fe[89ab]/.test(l) || l.startsWith('ff') || l.startsWith('64:ff9b');
  }
  return true;
}

function guardedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: 4 }];
    const bad = list.find((a) => isPrivateIp(a.address));
    if (bad) return cb(new Error(`direccion privada bloqueada: ${bad.address}`));
    if (options && options.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

function request(url, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new ValidationError('URL invalida')); }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && opts.allowHttp)) return reject(new ValidationError('solo https (http requiere allowHttp)'));
    if (u.username || u.password) return reject(new ValidationError('credenciales en la URL no permitidas'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isPrivateIp(host)) return reject(new ValidationError('direccion privada bloqueada: ' + host));
    const method = String(opts.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(method)) return reject(new ValidationError('metodo no permitido'));
    const headers = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (BLOCKED_HEADERS.has(k.toLowerCase())) return reject(new ValidationError(`cabecera prohibida: ${k}`));
      headers[k] = validText(String(v), `cabecera ${k}`, 2048);
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers, lookup: guardedLookup, timeout: opts.timeoutMs || 10000, agent: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(new Error('respuesta demasiado grande')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, redirect: res.headers.location || null, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (opts.body && method === 'POST') req.write(validText(String(opts.body), 'cuerpo', MAX_BODY));
    req.end();
  });
}

const DEFAULT_EXEC_ALLOW = {
  git: ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files'],
  node: ['--check'],
};
const ARG_OK = /^[\w@%+=:,./\\-]{1,512}$/;
const ARG_DENY = /^(-c|--exec-path.*|--output.*|-o|--ext-diff|--textconv|--upload-pack.*|--receive-pack.*|--config.*|--git-dir.*|--work-tree.*|-C|--eval|-e|-p|--print|--require|-r|--import|--loader|--input-type.*)$/;

function safeExec(root, argv, opts = {}) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32) throw new ValidationError('argv invalido');
  const allow = opts.allow || DEFAULT_EXEC_ALLOW;
  const [bin, sub, ...rest] = argv.map(String);
  if (!Object.prototype.hasOwnProperty.call(allow, bin)) throw new ValidationError(`ejecutable fuera de la lista blanca: ${bin}`);
  if (!allow[bin].includes(sub)) throw new ValidationError(`subcomando fuera de la lista blanca: ${bin} ${sub}`);
  for (const a of rest) {
    if (!ARG_OK.test(a) || ARG_DENY.test(a)) throw new ValidationError(`argumento rechazado: ${a.slice(0, 40)}`);
  }
  const env = { ...(opts.baseEnv || {}), ...validEnv(opts.env || {}) };
  const safeBase = ['PATH', 'SystemRoot', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'LANG'].reduce((o, k) => { if (process.env[k] !== undefined) o[k] = process.env[k]; return o; }, {});
  const r = spawnSync(bin, [sub, ...rest], {
    cwd: root, shell: false, env: { ...safeBase, ...env, GIT_TERMINAL_PROMPT: '0' },
    timeout: opts.timeoutMs || 30000, maxBuffer: MAX_BODY, encoding: 'utf8', windowsHide: true,
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? String(r.error.message) : null };
}

module.exports = { isPrivateIp, guardedLookup, request, safeExec, DEFAULT_EXEC_ALLOW };

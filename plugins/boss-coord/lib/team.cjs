'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validId, validText, ValidationError } = require('./validate.cjs');
const { ensureDataDir, dataDir } = require('./paths.cjs');
const { channelGuard } = require('./security.cjs');

const MAX_INBOX = 1000;

function boxDir(root, team, who) {
  return path.join(dataDir(root), 'teams', validId(team, 'team'), 'inbox', validId(who, 'recipient'));
}

function teamSend(root, { team, from, to, text, subject }) {
  validId(from, 'from');
  const body = validText(text, 'text');
  const dir = boxDir(root, team, to);
  ensureDataDir(root, path.join('teams', team, 'inbox', to));
  if (fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length >= MAX_INBOX) throw new ValidationError('buzon lleno');
  const name = `${String(Date.now()).padStart(15, '0')}-${crypto.randomBytes(4).toString('hex')}.json`;
  const msg = { id: name.replace(/\.json$/, ''), team, from, to, subject: subject ? validText(subject, 'subject', 256) : null, text: body, at: Date.now() };
  fs.writeFileSync(path.join(dir, name), JSON.stringify(msg), { flag: 'wx', mode: 0o600 });
  return { id: msg.id };
}

function teamInbox(root, { team, recipient, limit = 50 }) {
  const dir = boxDir(root, team, recipient);
  if (!fs.existsSync(dir)) return [];
  const archive = path.join(dir, '..', '..', 'archive', recipient);
  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().slice(0, Math.min(Math.max(1, limit), 200))) {
    const from = path.join(dir, f);
    let raw;
    try { raw = fs.readFileSync(from, 'utf8'); } catch { continue; }
    try {
      fs.renameSync(from, path.join(archive, f));
    } catch { continue; }
    try {
      const m = JSON.parse(raw);
      out.push({ ...m, guard: channelGuard({ text: m.text, source: 'agent' }) });
    } catch { /* archivo corrupto queda archivado */ }
  }
  return out;
}

module.exports = { teamSend, teamInbox };

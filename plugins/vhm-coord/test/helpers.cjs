'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function tmpRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vhmc-'));
  const root = path.join(base, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'));
  return { base, root, home: path.join(base, 'home'), clean: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(dir, p).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out.sort();
}

function makeModel(dir, groups) {
  const vectors = {};
  groups.forEach((words, gi) => {
    for (const w of words) {
      const v = new Float32Array(384);
      v[gi] = 1;
      vectors[w] = Buffer.from(v.buffer).toString('base64');
    }
  });
  const file = path.join(dir, 'model.json');
  const text = JSON.stringify({ format: 'vhm-static-v1', dims: 384, vectors });
  fs.writeFileSync(file, text);
  return { file, sha: crypto.createHash('sha256').update(text).digest('hex') };
}

module.exports = { tmpRoot, snapshot, makeModel };

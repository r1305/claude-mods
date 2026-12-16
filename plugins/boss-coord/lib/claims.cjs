'use strict';
const { JsonStore } = require('./store.cjs');
const { validId, validText, num, ValidationError } = require('./validate.cjs');

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const PROGRESS_GRACE_MS = 10 * 60 * 1000;

function state(c, now) {
  if (c.status === 'disputed') return 'disputed';
  if (now <= c.expiresAt) return 'active';
  if (c.progress > 0 && now - c.lastProgressAt < PROGRESS_GRACE_MS) return 'protected';
  return 'expired';
}

class Claims {
  constructor(root) { this.store = new JsonStore(root); }

  claim(issueId, claimant, ttlMs = DEFAULT_TTL_MS, now = Date.now()) {
    validId(issueId, 'issueId'); validId(claimant, 'claimant');
    const ttl = num(ttlMs, 'ttlMs', 1, MAX_TTL_MS);
    let out;
    this.store.update('claims', (d) => {
      d.claims = d.claims || Object.create(null);
      const cur = d.claims[issueId];
      if (cur && cur.claimant !== claimant) {
        const st = state(cur, now);
        if (st !== 'expired') throw new ValidationError(`issue ${issueId} reclamado por ${cur.claimant} (${st})`);
      }
      const keep = cur && cur.claimant === claimant && cur.status !== 'disputed';
      out = d.claims[issueId] = {
        issueId, claimant, status: cur && cur.status === 'disputed' && cur.claimant === claimant ? 'disputed' : 'active',
        claimedAt: keep ? cur.claimedAt : now, expiresAt: now + ttl, ttlMs: ttl,
        progress: keep ? cur.progress : 0, lastProgressAt: keep ? cur.lastProgressAt : now,
        previousClaimant: cur && cur.claimant !== claimant ? cur.claimant : (cur && cur.previousClaimant) || null,
      };
    });
    return out;
  }

  get(issueId, now = Date.now()) {
    const c = (this.store.read('claims').claims || {})[validId(issueId, 'issueId')];
    return c ? { ...c, effective: state(c, now) } : null;
  }

  list(now = Date.now()) {
    return Object.values(this.store.read('claims').claims || {}).map((c) => ({ ...c, effective: state(c, now) }));
  }

  progress(issueId, claimant, pct, now = Date.now()) {
    validId(issueId, 'issueId'); validId(claimant, 'claimant');
    const p = num(pct, 'progress', 0, 100);
    let out;
    this.store.update('claims', (d) => {
      const c = (d.claims || {})[issueId];
      if (!c || c.claimant !== claimant) throw new ValidationError('no eres el titular del claim');
      if (state(c, now) === 'expired') throw new ValidationError('claim expirado; vuelve a reclamar');
      c.progress = p; c.lastProgressAt = now; c.expiresAt = Math.max(c.expiresAt, now + c.ttlMs);
      out = { ...c };
    });
    return out;
  }

  release(issueId, claimant, now = Date.now()) {
    validId(issueId, 'issueId'); validId(claimant, 'claimant');
    this.store.update('claims', (d) => {
      const c = (d.claims || {})[issueId];
      if (!c) throw new ValidationError('claim inexistente');
      if (c.claimant !== claimant && state(c, now) !== 'expired') throw new ValidationError('no eres el titular del claim');
      delete d.claims[issueId];
    });
    return { issueId, released: true };
  }

  dispute(issueId, by, reason, now = Date.now()) {
    validId(issueId, 'issueId'); validId(by, 'by');
    const r = validText(reason, 'reason', 1000);
    let out;
    this.store.update('claims', (d) => {
      const c = (d.claims || {})[issueId];
      if (!c) throw new ValidationError('claim inexistente');
      if (c.claimant === by) throw new ValidationError('el titular no puede disputar su propio claim');
      c.status = 'disputed'; c.dispute = { by, reason: r, at: now };
      out = { ...c };
    });
    return out;
  }

  resolve(issueId, resolver, decision) {
    validId(issueId, 'issueId'); validId(resolver, 'resolver');
    if (!['keep', 'release'].includes(decision)) throw new ValidationError('decision: keep|release');
    this.store.update('claims', (d) => {
      const c = (d.claims || {})[issueId];
      if (!c || c.status !== 'disputed') throw new ValidationError('no hay disputa abierta');
      if (c.dispute && c.dispute.by === resolver) throw new ValidationError('quien disputa no puede resolver');
      if (decision === 'release') delete d.claims[issueId];
      else { c.status = 'active'; c.resolvedBy = resolver; delete c.dispute; }
    });
    return { issueId, decision };
  }
}

module.exports = { Claims, DEFAULT_TTL_MS, MAX_TTL_MS, PROGRESS_GRACE_MS };

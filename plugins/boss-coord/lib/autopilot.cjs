'use strict';
const { JsonStore } = require('./store.cjs');
const { Coord } = require('./coord.cjs');
const { num } = require('./validate.cjs');

const MAX_ITERATIONS = 50;
const MAX_MINUTES = 240;
const STALL_LIMIT = 3;

function enable(root, { maxIterations = MAX_ITERATIONS, maxMinutes = MAX_MINUTES } = {}) {
  const st = {
    enabled: true, startedAt: Date.now(), iterations: 0, lastSig: null, stalled: 0,
    maxIterations: num(maxIterations, 'maxIterations', 1, MAX_ITERATIONS),
    maxMinutes: num(maxMinutes, 'maxMinutes', 1, MAX_MINUTES),
  };
  new JsonStore(root).update('autopilot', (d) => { for (const k of Object.keys(d)) delete d[k]; Object.assign(d, st); });
  return st;
}

function disable(root, reason = 'manual') {
  new JsonStore(root).update('autopilot', (d) => { d.enabled = false; d.stoppedAt = Date.now(); d.reason = reason; });
  return { enabled: false, reason };
}

function status(root) {
  return new JsonStore(root).read('autopilot');
}

function onStop(root, now = Date.now()) {
  const store = new JsonStore(root);
  const st = store.read('autopilot');
  if (!st.enabled) return null;
  const stop = (reason) => { disable(root, reason); return null; };
  if (now - st.startedAt > st.maxMinutes * 60000) return stop(`tope de ${st.maxMinutes} min`);
  if (st.iterations >= st.maxIterations) return stop(`tope de ${st.maxIterations} iteraciones`);
  const pending = new Coord(root).pending();
  if (!pending.length) return stop('sin tareas pendientes');
  const sig = pending.map((t) => `${t.id}:${t.status}:${t.progress}`).sort().join('|');
  let stalled = sig === st.lastSig ? st.stalled + 1 : 0;
  if (stalled >= STALL_LIMIT) return stop(`sin progreso en ${STALL_LIMIT} iteraciones`);
  store.update('autopilot', (d) => { d.iterations += 1; d.lastSig = sig; d.stalled = stalled; });
  const list = pending.slice(0, 5).map((t) => `- ${t.id} [${t.status}] ${t.description.slice(0, 100)}`).join('\n');
  return { decision: 'block', reason: `boss-coord autopilot (${st.iterations + 1}/${st.maxIterations}): quedan ${pending.length} tarea(s) sin cerrar.\n${list}\nContinua con la siguiente y marca cada una con task_complete (o cancelala).` };
}

module.exports = { enable, disable, status, onStop, MAX_ITERATIONS, MAX_MINUTES, STALL_LIMIT };

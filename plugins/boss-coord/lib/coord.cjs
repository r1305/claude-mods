'use strict';
const crypto = require('node:crypto');
const { JsonStore } = require('./store.cjs');
const { validId, validText, num, ValidationError } = require('./validate.cjs');
const router = require('./router.cjs');

const TOPOLOGIES = ['hierarchical', 'mesh', 'hierarchical-mesh', 'ring', 'star', 'adaptive'];
const PRIORITIES = ['low', 'normal', 'high', 'critical'];
const HEALTH_WINDOW = 20;
const MAX_RETRIES = 3;
const MAX_TASKS = 5000;
const LIVE = ['pending', 'assigned', 'in_progress'];

const rid = (p) => `${p}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

class Coord {
  constructor(root) {
    this.root = root;
    this.store = new JsonStore(root);
  }

  config() { return this.store.read('config', () => ({})); }

  swarmInit({ id, topology = 'hierarchical', maxAgents = 8 } = {}) {
    if (!TOPOLOGIES.includes(topology)) throw new ValidationError(`topologia invalida (${TOPOLOGIES.join('|')})`);
    const max = num(maxAgents, 'maxAgents', 1, 50);
    const sid = id ? validId(id, 'swarmId') : rid('swarm');
    let out;
    this.store.update('swarms', (d) => {
      d.swarms = d.swarms || Object.create(null);
      if (d.swarms[sid] && d.swarms[sid].status === 'running') throw new ValidationError(`swarm ya activo: ${sid}`);
      out = d.swarms[sid] = { id: sid, topology, maxAgents: max, status: 'running', createdAt: Date.now() };
    });
    return out;
  }

  swarmStatus(id) {
    const swarms = this.store.read('swarms').swarms || {};
    const agents = Object.values(this.store.read('agents').agents || {});
    const list = id ? [swarms[validId(id, 'swarmId')]].filter(Boolean) : Object.values(swarms);
    if (id && !list.length) throw new ValidationError(`swarm no existe: ${id}`);
    return list.map((s) => {
      const mine = agents.filter((a) => a.swarmId === s.id && a.status !== 'terminated');
      return { ...s, agents: mine.length, busy: mine.filter((a) => a.status === 'busy').length };
    });
  }

  swarmShutdown(id) {
    validId(id, 'swarmId');
    this.store.update('swarms', (d) => {
      const s = (d.swarms || {})[id];
      if (!s) throw new ValidationError(`swarm no existe: ${id}`);
      s.status = 'shutdown';
      s.shutdownAt = Date.now();
    });
    const freed = [];
    this.store.update('agents', (d) => {
      for (const a of Object.values(d.agents || {})) {
        if (a.swarmId === id && a.status !== 'terminated') { if (a.currentTaskId) freed.push(a.currentTaskId); a.status = 'terminated'; a.currentTaskId = null; a.updatedAt = Date.now(); }
      }
    });
    for (const tid of freed) this._requeue(tid);
    return { id, terminated: true, requeued: freed.length };
  }

  agentSpawn({ type, name, swarmId } = {}) {
    const t = validId(type, 'type');
    const model = (this.config().agentModels || {})[t] || null;
    let max = 50;
    if (swarmId) {
      const s = (this.store.read('swarms').swarms || {})[validId(swarmId, 'swarmId')];
      if (!s || s.status !== 'running') throw new ValidationError(`swarm no activo: ${swarmId}`);
      max = s.maxAgents;
    }
    const id = rid('agent');
    let out;
    this.store.update('agents', (d) => {
      d.agents = d.agents || Object.create(null);
      const n = Object.values(d.agents).filter((a) => a.swarmId === (swarmId || null) && a.status !== 'terminated').length;
      if (n >= max) throw new ValidationError(`tope de agentes alcanzado (${max})`);
      out = d.agents[id] = { id, type: t, name: name ? validText(name, 'name', 128) : id, swarmId: swarmId || null, status: 'idle', model, currentTaskId: null, health: [], createdAt: Date.now(), updatedAt: Date.now() };
    });
    return out;
  }

  agentGet(id) {
    const a = (this.store.read('agents').agents || {})[validId(id, 'agentId')];
    if (!a) throw new ValidationError(`agente no existe: ${id}`);
    return a;
  }

  agentList({ swarmId, status } = {}) {
    return Object.values(this.store.read('agents').agents || {}).filter((a) => (!swarmId || a.swarmId === swarmId) && (!status || a.status === status));
  }

  agentUpdate(id, patch = {}) {
    validId(id, 'agentId');
    let out;
    this.store.update('agents', (d) => {
      const a = (d.agents || {})[id];
      if (!a) throw new ValidationError(`agente no existe: ${id}`);
      if (patch.name !== undefined) a.name = validText(patch.name, 'name', 128);
      if (patch.type !== undefined) { a.type = validId(patch.type, 'type'); a.model = (this.config().agentModels || {})[a.type] || null; }
      a.updatedAt = Date.now();
      out = a;
    });
    return out;
  }

  agentTerminate(id) {
    validId(id, 'agentId');
    let tid = null;
    this.store.update('agents', (d) => {
      const a = (d.agents || {})[id];
      if (!a) throw new ValidationError(`agente no existe: ${id}`);
      tid = a.currentTaskId;
      a.status = 'terminated'; a.currentTaskId = null; a.updatedAt = Date.now();
    });
    if (tid) this._requeue(tid);
    return { id, terminated: true, requeued: tid };
  }

  agentDelete(id) {
    validId(id, 'agentId');
    this.store.update('agents', (d) => {
      const a = (d.agents || {})[id];
      if (!a) throw new ValidationError(`agente no existe: ${id}`);
      if (a.status !== 'terminated') throw new ValidationError('solo se borra un agente terminated');
      delete d.agents[id];
    });
    return { id, deleted: true };
  }

  agentHealth(id) {
    const a = this.agentGet(id);
    const w = a.health.slice(-HEALTH_WINDOW);
    const rate = w.length ? w.filter(Boolean).length / w.length : null;
    return { id, window: w.length, successRate: rate, state: rate === null ? 'unknown' : rate >= 0.8 ? 'healthy' : rate >= 0.5 ? 'degraded' : 'unhealthy' };
  }

  taskCreate({ description, priority = 'normal', type, swarmId } = {}) {
    const desc = validText(description, 'description');
    if (!desc.trim()) throw new ValidationError('description vacia');
    if (!PRIORITIES.includes(priority)) throw new ValidationError(`priority invalida (${PRIORITIES.join('|')})`);
    const route = router.routeAgent(desc, router.learnedMap(this.store));
    const id = rid('task');
    let out;
    this.store.update('tasks', (d) => {
      d.tasks = d.tasks || Object.create(null);
      if (Object.keys(d.tasks).length >= MAX_TASKS) throw new ValidationError(`maximo de ${MAX_TASKS} tareas; cancela o purga antiguas`);
      out = d.tasks[id] = { id, description: desc, priority, type: type ? validId(type, 'type') : (route.type || null), swarmId: swarmId || null, status: 'pending', assignee: null, retries: 0, progress: 0, suggested: route.type, createdAt: Date.now(), updatedAt: Date.now() };
    });
    return out;
  }

  taskGet(id) {
    const t = (this.store.read('tasks').tasks || {})[validId(id, 'taskId')];
    if (!t) throw new ValidationError(`tarea no existe: ${id}`);
    return t;
  }

  taskList({ status, assignee, limit = 50 } = {}) {
    const order = { critical: 0, high: 1, normal: 2, low: 3 };
    return Object.values(this.store.read('tasks').tasks || {})
      .filter((t) => (!status || t.status === status) && (!assignee || t.assignee === assignee))
      .sort((a, b) => order[a.priority] - order[b.priority] || a.createdAt - b.createdAt)
      .slice(0, num(limit, 'limit', 1, 500));
  }

  taskUpdate(id, patch = {}) {
    validId(id, 'taskId');
    let out;
    this.store.update('tasks', (d) => {
      const t = (d.tasks || {})[id];
      if (!t) throw new ValidationError(`tarea no existe: ${id}`);
      if (!LIVE.includes(t.status)) throw new ValidationError(`tarea ${t.status}; no editable`);
      if (patch.description !== undefined) t.description = validText(patch.description, 'description');
      if (patch.priority !== undefined) { if (!PRIORITIES.includes(patch.priority)) throw new ValidationError('priority invalida'); t.priority = patch.priority; }
      if (patch.progress !== undefined) t.progress = num(patch.progress, 'progress', 0, 100);
      if (patch.status === 'in_progress') { if (t.status !== 'assigned' && t.status !== 'in_progress') throw new ValidationError('solo una tarea asignada pasa a in_progress'); t.status = 'in_progress'; }
      t.updatedAt = Date.now();
      out = t;
    });
    return out;
  }

  taskAssign(id, agentId) {
    validId(id, 'taskId'); validId(agentId, 'agentId');
    const agent = this.agentGet(agentId);
    if (agent.status !== 'idle') throw new ValidationError(`agente no disponible (${agent.status})`);
    this.store.update('tasks', (d) => {
      const t = (d.tasks || {})[id];
      if (!t) throw new ValidationError(`tarea no existe: ${id}`);
      if (t.status !== 'pending') throw new ValidationError(`solo se asigna una tarea pending (esta: ${t.status})`);
      t.status = 'assigned'; t.assignee = agentId; t.updatedAt = Date.now();
    });
    try {
      this.store.update('agents', (d) => {
        const a = (d.agents || {})[agentId];
        if (!a || a.status !== 'idle') throw new ValidationError('el agente dejo de estar disponible');
        a.status = 'busy'; a.currentTaskId = id; a.updatedAt = Date.now();
      });
    } catch (e) {
      this.store.update('tasks', (d) => {
        const t = (d.tasks || {})[id];
        if (t && t.assignee === agentId && t.status === 'assigned') { t.status = 'pending'; t.assignee = null; t.updatedAt = Date.now(); }
      });
      throw e;
    }
    return this.taskGet(id);
  }

  _finish(id, status, extra = {}) {
    validId(id, 'taskId');
    let task;
    this.store.update('tasks', (d) => {
      const t = (d.tasks || {})[id];
      if (!t) throw new ValidationError(`tarea no existe: ${id}`);
      if (!LIVE.includes(t.status)) throw new ValidationError(`tarea ya ${t.status}`);
      Object.assign(t, extra, { status, completedAt: Date.now(), updatedAt: Date.now() });
      if (status === 'completed') t.progress = 100;
      task = { ...t };
    });
    if (task.assignee) this._free(task.assignee, id, status === 'completed' ? true : status === 'failed' ? false : null);
    return task;
  }

  _free(agentId, taskId, success) {
    this.store.update('agents', (d) => {
      const a = (d.agents || {})[agentId];
      if (!a || a.currentTaskId !== taskId) return;
      if (a.status !== 'terminated') a.status = 'idle';
      a.currentTaskId = null; a.updatedAt = Date.now();
      if (success !== null) a.health = [...a.health, success].slice(-HEALTH_WINDOW);
    });
  }

  _requeue(taskId) {
    this.store.update('tasks', (d) => {
      const t = (d.tasks || {})[taskId];
      if (t && (t.status === 'assigned' || t.status === 'in_progress')) { t.status = 'pending'; t.assignee = null; t.updatedAt = Date.now(); }
    });
  }

  taskComplete(id, { success = true, result, quality } = {}) {
    const extra = {};
    if (result !== undefined) extra.result = validText(String(result), 'result');
    if (quality !== undefined) extra.quality = num(quality, 'quality', 0, 1);
    const task = this._finish(id, success ? 'completed' : 'failed', extra);
    if (task.quality !== undefined && task.assignee) {
      const agent = (this.store.read('agents').agents || {})[task.assignee];
      router.recordOutcome(this.store, task.description, (agent && agent.type) || task.type, task.quality);
    }
    return task;
  }

  taskCancel(id) { return this._finish(id, 'cancelled'); }

  taskRetry(id) {
    validId(id, 'taskId');
    let out;
    this.store.update('tasks', (d) => {
      const t = (d.tasks || {})[id];
      if (!t) throw new ValidationError(`tarea no existe: ${id}`);
      if (t.status !== 'failed' && t.status !== 'cancelled') throw new ValidationError(`solo se reintenta failed/cancelled (esta: ${t.status})`);
      if (t.retries >= MAX_RETRIES) throw new ValidationError(`maximo de ${MAX_RETRIES} reintentos`);
      t.retries += 1; t.status = 'pending'; t.assignee = null; delete t.completedAt; t.updatedAt = Date.now();
      out = t;
    });
    return out;
  }

  reconcile() {
    const fixes = [];
    const tasks = this.store.read('tasks').tasks || {};
    const agents = this.store.read('agents').agents || {};
    for (const a of Object.values(agents)) {
      if (a.status === 'busy') {
        const t = tasks[a.currentTaskId];
        if (!t || t.assignee !== a.id || !LIVE.includes(t.status)) fixes.push({ agent: a.id });
      }
    }
    for (const t of Object.values(tasks)) {
      if (t.status === 'assigned' || t.status === 'in_progress') {
        const a = agents[t.assignee];
        if (!a || a.status === 'terminated' || a.currentTaskId !== t.id) fixes.push({ task: t.id });
      }
    }
    for (const f of fixes) {
      if (f.agent) this.store.update('agents', (d) => { const a = d.agents[f.agent]; if (a && a.status === 'busy') { a.status = 'idle'; a.currentTaskId = null; } });
      if (f.task) this._requeue(f.task);
    }
    return { fixed: fixes.length };
  }

  pending() {
    return Object.values(this.store.read('tasks').tasks || {}).filter((t) => LIVE.includes(t.status));
  }
}

module.exports = { Coord, TOPOLOGIES, PRIORITIES, HEALTH_WINDOW, LIVE };

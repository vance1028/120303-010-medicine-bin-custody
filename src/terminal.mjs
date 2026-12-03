// 资料所述的本地终端 TCP 协议客户端：
// 一行一个 UTF-8 JSON；poll 分页读取来件流；command 发送办理/控制命令并收 transport-ack。
// 本模块把轮询到的记录直接送入同一个领域账本，与 HTTP /packets 走同一投影。

import net from 'node:net';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { newId } from './domain.mjs';

function openConnection(host, port, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => { socket.destroy(new Error('连接终端超时')); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

// 发送一帧并收集到满足条件的行（poll 收到 end；command 收到同 id 的 ack）
async function requestFrames(host, port, payload, { want, timeoutMs = 10000 } = {}) {
  const socket = await openConnection(host, port, { timeoutMs });
  const lines = createLines(socket);
  const frames = [];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('终端响应超时')); }, timeoutMs);
    function cleanup() { clearTimeout(timer); lines.close(); socket.destroy(); }
    lines.on('line', (line) => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      frames.push(frame);
      if (want(frame, frames)) { cleanup(); resolve(frames); }
    });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  socket.write(JSON.stringify(payload) + '\n');
  return done;
}

function createLines(socket) {
  return readline.createInterface({ input: socket, crlfDelay: Infinity });
}

export async function pollPage(host, port, stream, offset, limit = 1000) {
  const frames = await requestFrames(host, port, { op: 'poll', stream, offset, limit }, {
    want: (f) => f.kind === 'end',
  });
  const inputs = frames.filter((f) => f.kind === 'input');
  const end = frames.find((f) => f.kind === 'end');
  if (!end) throw new Error('终端未返回 end 页尾');
  if (frames.some((f) => f.kind === 'error')) {
    throw new Error('终端返回错误: ' + JSON.stringify(frames.find((f) => f.kind === 'error')));
  }
  return { inputs, next: end.next, complete: !!end.complete };
}

export async function pollStreamOnce(host, port, stream, store, { source = 'tcp' } = {}) {
  let offset = 0;
  let ingested = 0;
  let pages = 0;
  for (;;) {
    const page = await pollPage(host, port, stream, offset, 1000);
    pages += 1;
    for (const item of page.inputs) {
      const r = store.append(stream, item.record, { source, extra: { tcpOffset: item.offset } });
      if (!r.duplicate) ingested += 1;
    }
    offset = page.next;
    if (page.complete) break;
    if (pages > 1000) throw new Error('分页异常过多，停止轮询');
  }
  return { stream, offset, ingested, pages };
}

export async function pollPeerOnce({ host = '127.0.0.1', port, streams, store }) {
  const results = [];
  for (const stream of streams) {
    results.push(await pollStreamOnce(host, port, stream, store));
  }
  return results;
}

export async function sendTerminalCommand(host, port, data, { id = randomUUID(), timeoutMs = 8000 } = {}) {
  const frames = await requestFrames(host, port, { op: 'command', id, data }, {
    want: (f) => f.kind === 'transport-ack' && f.id === id,
    timeoutMs,
  });
  const ack = frames.find((f) => f.kind === 'transport-ack' && f.id === id);
  if (!ack) throw new Error('未收到匹配的 transport-ack');
  return ack;
}

// 运行期终端连接管理：可由 HTTP API 动态挂载，也可由 server 启动参数挂载。
export class TerminalManager {
  constructor(store) {
    this.store = store;
    this.terminals = new Map();
    this.timers = new Map();
  }

  list() {
    return [...this.terminals.values()].map((t) => ({
      id: t.id, host: t.host, port: t.port, streams: t.streams,
      status: t.status, lastPollAt: t.lastPollAt, results: t.results, error: t.error,
      watchMs: t.watchMs, commands: t.commands.length,
    }));
  }

  async attach({ id = newId('term'), host = '127.0.0.1', port, streams = [], watchMs = 0 }) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('终端端口无效');
    if (this.terminals.has(id)) throw new Error(`终端 ${id} 已挂载`);
    const term = { id, host, port, streams, watchMs, status: 'connecting', results: [], error: null, lastPollAt: null, commands: [] };
    this.terminals.set(id, term);
    await this.pollNow(id);
    if (watchMs > 0) {
      const timer = setInterval(() => { this.pollNow(id).catch(() => {}); }, watchMs);
      timer.unref?.();
      this.timers.set(id, timer);
    }
    return this.get(id);
  }

  async pollNow(id) {
    const term = this.terminals.get(id);
    if (!term) throw new Error(`终端 ${id} 不存在`);
    term.status = 'polling';
    try {
      term.results = await pollPeerOnce({ host: term.host, port: term.port, streams: term.streams, store: this.store });
      term.status = 'attached';
      term.error = null;
      term.lastPollAt = new Date().toISOString();
    } catch (err) {
      term.status = 'error';
      term.error = err.message;
    }
    return this.get(id);
  }

  async sendCommand(id, data, { requestId } = {}) {
    const term = this.terminals.get(id);
    if (!term) throw new Error(`终端 ${id} 不存在`);
    const cid = requestId ?? randomUUID();
    const ack = await sendTerminalCommand(term.host, term.port, data, { id: cid });
    const record = { id: newId('tcmd'), kind: 'terminal-command', terminalId: id, requestId: cid, data, ack: { kind: ack.kind, id: ack.id } };
    this.store.append('actions', record, { source: 'tcp-command' });
    term.commands.push({ requestId: cid, at: new Date().toISOString(), ack });
    return { requestId: cid, ack, recorded: record.id };
  }

  stop(id) {
    const timer = this.timers.get(id);
    if (timer) { clearInterval(timer); this.timers.delete(id); }
    this.terminals.delete(id);
    return { ok: true, id, stopped: true };
  }

  get(id) {
    const t = this.terminals.get(id);
    if (!t) return null;
    return { ...t, commands: [...t.commands] };
  }
}

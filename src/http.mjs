// HTTP 接入与办理层。
// 设备发送端 tools/device-feed.mjs 向任意本机地址 POST {stream, record}；
// 本服务在 /packets（以及任意形似来件的 POST 路径）接收。
// 业务办理 API 见 README「HTTP API」一节。

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DomainError } from './domain.mjs';
import * as ops from './operations.mjs';

const INDEX_HTML = fileURLToPath(new URL('../public/index.html', import.meta.url));
let indexCache = null;

async function readIndex() {
  if (!indexCache) indexCache = await readFile(INDEX_HTML, 'utf8');
  return indexCache;
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new DomainError(413, 'BODY_TOO_LARGE', '请求体超过 4MB');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch { throw new DomainError(400, 'INVALID_JSON', '请求体不是合法 JSON'); }
}

// 极简路由表：[method, pattern, handlerName]，pattern 中 :param 为路径参数
const ROUTES = [
  ['GET', '/healthz', 'health'],
  ['GET', '/api', 'apiIndex'],
  ['GET', '/api/state', 'state'],
  ['GET', '/api/overview', 'overview'],
  ['GET', '/api/dashboard', 'dashboard'],
  ['GET', '/api/cabinets', 'cabinets'],
  ['GET', '/api/cabinets/:cabinet', 'cabinet'],
  ['POST', '/api/cabinets/:cabinet/assess', 'cabinetAssess'],
  ['POST', '/api/cabinets/:cabinet/door', 'cabinetDoor'],
  ['POST', '/api/cabinets/:cabinet/replace-bin', 'replaceBin'],
  ['GET', '/api/bins', 'bins'],
  ['GET', '/api/scales', 'scales'],
  ['GET', '/api/events', 'events'],
  ['POST', '/packets', 'ingestPacket'],
  ['POST', '/api/packets', 'ingestPacket'],
  ['POST', '/api/ingest', 'ingestPacket'],
  ['POST', '/ingest', 'ingestPacket'],
  ['POST', '/api/admin/load-inputs', 'loadInputs'],
  ['POST', '/api/admin/reset', 'reset'],
  ['GET', '/api/orders', 'orders'],
  ['GET', '/api/orders/:id', 'order'],
  ['POST', '/api/dispatch', 'dispatch'],
  ['POST', '/api/dispatch-orders', 'dispatchOrder'],
  ['POST', '/api/dispatch-orders/:id/release', 'releaseOrder'],
  ['POST', '/api/dispatch-orders/:id/cancel', 'cancelOrder'],
  ['POST', '/api/recoveries/dispatch', 'recoveryDispatch'],
  ['GET', '/api/batches', 'batches'],
  ['GET', '/api/batches/:id', 'batch'],
  ['GET', '/api/seals/:seal', 'seal'],
  ['GET', '/api/transit', 'transit'],
  ['GET', '/api/trucks', 'trucks'],
  ['POST', '/api/transit/handover', 'transitHandover'],
  ['POST', '/api/transit/reseal', 'reseal'],
  ['POST', '/api/vehicle-receipts', 'vehicleReceipt'],
  ['POST', '/api/vehicle-scales', 'vehicleScale'],
  ['GET', '/api/arrivals', 'arrivals'],
  ['POST', '/api/arrivals', 'createArrival'],
  ['GET', '/api/receptions', 'receptions'],
  ['POST', '/api/receptions/receive', 'receive'],
  ['POST', '/api/receptions/:seal/reprocess', 'reprocess'],
  ['POST', '/api/receptions/:seal/clear', 'clear'],
  ['GET', '/api/disputes', 'disputes'],
  ['GET', '/api/disputes/:id', 'dispute'],
  ['POST', '/api/disputes', 'createDispute'],
  ['POST', '/api/disputes/:id/reweigh', 'reweigh'],
  ['POST', '/api/disputes/:id/recheck-seal', 'recheckSeal'],
  ['GET', '/api/settlements', 'settlements'],
  ['GET', '/api/settlements/:id', 'settlement'],
  ['POST', '/api/settlements', 'createSettlement'],
  ['POST', '/api/settlements/:id/confirm', 'confirmSettlement'],
  ['POST', '/api/settlements/:id/reopen', 'reopenSettlement'],
  ['POST', '/api/settlements/:id/credential', 'credential'],
  ['GET', '/api/weights', 'weights'],
  ['POST', '/api/weights', 'submitWeight'],
  ['POST', '/api/scale-checks', 'scaleCheck'],
  ['GET', '/api/board/schedule', 'board'],
  ['GET', '/api/workqueue', 'workqueue'],
  ['GET', '/api/terminals', 'terminalsList'],
  ['POST', '/api/terminals', 'terminalAttach'],
  ['POST', '/api/terminals/:id/command', 'terminalCommand'],
  ['POST', '/api/terminals/:id/stop', 'terminalStop'],
];

function compilePattern(pattern) {
  const names = [];
  const regex = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, (m) => (m === ':' ? ':' : '\\' + m))
    .replace(/:([A-Za-z0-9_]+)/g, (_, name) => { names.push(name); return '([^/]+)'; }) + '$');
  return { regex, names };
}
const COMPILED = ROUTES.map(([method, pattern, name]) => ({ method, pattern, name, ...compilePattern(pattern) }));

function matchRoute(method, pathname) {
  for (const r of COMPILED) {
    if (r.method !== method) continue;
    const m = pathname.match(r.regex);
    if (m) {
      const params = {};
      r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); });
      return { name: r.name, params };
    }
  }
  return null;
}

export function createApp(store, deps = {}) {
  const terminalManager = deps.terminalManager ?? null;
  const inputsFile = deps.inputsFile ?? null;
  const persist = typeof deps.persist === 'function' ? deps.persist : null;

  return async function app(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type,x-actor,x-role',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        sendHtml(res, await readIndex());
        return;
      }

      const route = matchRoute(req.method, pathname);
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const actor = body.actor ?? req.headers['x-actor'] ?? null;
      const role = body.role ?? req.headers['x-role'] ?? null;
      const q = (k) => url.searchParams.get(k);
      const S = () => store.snapshot();

      const ctx = { req, res, url, pathname, query: url.searchParams, q, body, actor, role, params: route?.params ?? {}, store, S, terminalManager, inputsFile, persist, cors };

      if (route) {
        await handleRoute(route.name, ctx, sendJson);
        return;
      }

      // 兼容 device-feed 传任意接收路径：只要请求体是 {stream, record} 就接入
      if (req.method === 'POST' && isPacketShape(body)) {
        await handleIngest(body, ctx, sendJson);
        return;
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `无此路径 ${req.method} ${pathname}` } }, cors);
    } catch (err) {
      if (err instanceof DomainError) {
        sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message, details: err.details } }, cors);
        return;
      }
      console.error('[http] 未处理错误:', err);
      sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: err.message || '内部错误' } }, cors);
    }
  };
}

function isPacketShape(body) {
  return body && typeof body === 'object' && !Array.isArray(body) &&
    typeof body.stream === 'string' && body.record && typeof body.record === 'object';
}

async function handleIngest(body, ctx, sendJson) {
  const { store, actor, role, cors } = ctx;
  const packets = [];
  if (Array.isArray(body.packets)) packets.push(...body.packets);
  else if (Array.isArray(body)) packets.push(...body);
  else if (isPacketShape(body)) packets.push(body);
  else if (body && Array.isArray(body.records) && typeof body.stream === 'string') {
    for (const record of body.records) packets.push({ stream: body.stream, record });
  } else {
    throw new DomainError(400, 'BAD_PACKET', '来件须为 {stream, record}，或 {packets:[...]} / {stream, records:[...]}');
  }
  const results = [];
  for (const packet of packets) {
    const r = store.ingestPacket(packet, { source: 'http', actor, role });
    results.push({ stream: packet.stream, seq: r.seq, duplicate: r.duplicate });
  }
  sendJson(ctx.res, 200, { ok: true, accepted: results.length, results }, cors);
}

async function handleRoute(name, ctx, sendJson) {
  const { res, body, params, query, q, store, S, actor, role, terminalManager, inputsFile, persist, cors } = ctx;
  const json = (status, obj) => sendJson(res, status, obj, cors);
  const metaInput = (extra = {}) => ({ ...body, ...extra, actor: body.actor ?? actor, role: body.role ?? role });

  switch (name) {
    case 'health':
      json(200, { ok: true, service: 'medicine-bin-custody', time: new Date().toISOString(), node: process.version });
      return;
    case 'apiIndex':
      json(200, {
        ok: true, service: 'medicine-bin-custody',
        ingest: 'POST /packets  body: {stream, record}',
        keyEndpoints: ['/api/overview', '/api/board/schedule', '/api/cabinets', '/api/batches', '/api/orders', '/api/transit', '/api/disputes', '/api/settlements', '/api/workqueue'],
        operations: ['POST /api/dispatch', 'POST /api/dispatch-orders/:id/cancel', 'POST /api/recoveries/dispatch', 'POST /api/transit/handover', 'POST /api/transit/reseal', 'POST /api/receptions/receive', 'POST /api/disputes/:id/reweigh', 'POST /api/settlements/:id/confirm', 'POST /api/settlements/:id/reopen'],
      });
      return;

    case 'state':
      json(200, S());
      return;
    case 'overview': {
      const s = S();
      json(200, { ok: true, overview: s.overview, board: s.board, workqueue: s.workqueue });
      return;
    }
    case 'dashboard': {
      const s = S();
      json(200, { ok: true, overview: s.overview, board: s.board, workqueue: s.workqueue, cabinets: Object.values(s.cabinetViews), settlements: Object.values(s.settlements), disputes: Object.values(s.disputes) });
      return;
    }
    case 'cabinets':
      json(200, { ok: true, items: Object.values(S().cabinetViews) });
      return;
    case 'cabinet': {
      const v = S().cabinetViews[params.cabinet];
      if (!v) throw new DomainError(404, 'CABINET_NOT_FOUND', `未知柜机 ${params.cabinet}`);
      json(200, { ok: true, cabinet: v });
      return;
    }
    case 'cabinetAssess':
      json(200, ops.assessCabinet(store, params.cabinet));
      return;
    case 'cabinetDoor':
      json(200, ops.cabinetDoor(store, params.cabinet, metaInput()));
      return;
    case 'replaceBin':
      json(200, ops.replaceBin(store, params.cabinet, metaInput()));
      return;
    case 'bins':
      json(200, { ok: true, items: Object.values(S().bins) });
      return;
    case 'scales':
      json(200, { ok: true, items: Object.values(S().scales) });
      return;
    case 'events': {
      const s = S();
      let items = Object.values(s.rawStreams).flat();
      const stream = q('stream');
      const seal = q('seal');
      if (stream) items = items.filter((e) => e.record && e.record.stream === stream || (e.key || '').startsWith(stream + ':'));
      if (seal) items = items.filter((e) => JSON.stringify(e.record).includes(seal));
      const limit = Math.min(Number(q('limit') ?? 500) || 500, 5000);
      json(200, { ok: true, items: items.slice(-limit), total: items.length });
      return;
    }
    case 'ingestPacket':
      await handleIngest(body, ctx, sendJson);
      return;
    case 'loadInputs': {
      const file = body.file ?? inputsFile;
      if (!file) throw new DomainError(400, 'NO_INPUTS_FILE', '未配置 inputs.json 路径');
      const result = await ops.loadInputsFile(store, file, { actor, role });
      persist?.();
      json(200, result);
      return;
    }
    case 'reset':
      json(200, ops.resetStore(store));
      persist?.();
      return;

    case 'orders':
      json(200, { ok: true, items: Object.values(S().orders) });
      return;
    case 'order': {
      const o = S().orders[params.id];
      if (!o) throw new DomainError(404, 'ORDER_NOT_FOUND', `运单 ${params.id} 不存在`);
      json(200, { ok: true, order: o });
      return;
    }
    case 'dispatch':
      json(201, ops.createDispatchOrder(store, metaInput({ release: body.release ?? true })));
      persist?.();
      return;
    case 'dispatchOrder':
      json(201, ops.createDispatchOrder(store, metaInput({ release: body.release ?? true })));
      persist?.();
      return;
    case 'releaseOrder':
      json(200, ops.releaseOrder(store, params.id, metaInput()));
      persist?.();
      return;
    case 'cancelOrder':
      json(200, ops.cancelOrder(store, params.id, metaInput()));
      persist?.();
      return;
    case 'recoveryDispatch':
      json(201, ops.dispatchRecovery(store, metaInput()));
      persist?.();
      return;

    case 'batches':
      json(200, { ok: true, items: Object.values(S().batches) });
      return;
    case 'batch':
    case 'seal': {
      const id = params.id ?? params.seal;
      const s = S();
      const b = s.batches[id] ?? s.batches[s.sealIndex[id]];
      if (!b) throw new DomainError(404, 'BATCH_NOT_FOUND', `封签/批次 ${id} 不存在`);
      json(200, { ok: true, batch: b, sealIndex: Object.fromEntries(Object.entries(s.sealIndex).filter(([, v]) => v === b.id)) });
      return;
    }

    case 'transit': {
      const s = S();
      json(200, { ok: true, transfers: s.transfers, trucks: s.trucks, events: s.transit });
      return;
    }
    case 'trucks':
      json(200, { ok: true, items: Object.values(S().trucks) });
      return;
    case 'transitHandover':
      json(201, ops.transitHandover(store, metaInput()));
      persist?.();
      return;
    case 'reseal':
      json(201, ops.resealBox(store, metaInput()));
      persist?.();
      return;
    case 'vehicleReceipt':
      json(201, ops.recordVehicleReceipt(store, metaInput()));
      persist?.();
      return;
    case 'vehicleScale':
      json(201, ops.submitBedWeight(store, metaInput()));
      persist?.();
      return;

    case 'arrivals':
      json(200, { ok: true, items: S().arrivals });
      return;
    case 'createArrival':
      json(201, ops.createArrival(store, metaInput()));
      persist?.();
      return;
    case 'receptions': {
      const s = S();
      json(200, { ok: true, items: Object.values(s.batches).map((b) => ({ batchId: b.id, rootSeal: b.rootSeal, reception: b.reception, stage: b.stage })) });
      return;
    }
    case 'receive':
      json(200, ops.receiveBox(store, metaInput()));
      persist?.();
      return;
    case 'reprocess':
      json(200, ops.reprocessReception(store, params.seal, metaInput()));
      persist?.();
      return;
    case 'clear':
      json(200, ops.clearBox(store, metaInput({ seal: params.seal })));
      persist?.();
      return;

    case 'disputes':
      json(200, { ok: true, items: Object.values(S().disputes) });
      return;
    case 'dispute': {
      const d = S().disputes[params.id];
      if (!d) throw new DomainError(404, 'DISPUTE_NOT_FOUND', `争议 ${params.id} 不存在`);
      json(200, { ok: true, dispute: d });
      return;
    }
    case 'createDispute':
      json(201, ops.createDispute(store, metaInput()));
      persist?.();
      return;
    case 'reweigh':
      json(200, ops.submitReweigh(store, params.id, metaInput()));
      persist?.();
      return;
    case 'recheckSeal':
      json(200, ops.recheckSeal(store, params.id, metaInput()));
      persist?.();
      return;

    case 'settlements':
      json(200, { ok: true, items: Object.values(S().settlements) });
      return;
    case 'settlement': {
      const st = S().settlements[params.id];
      if (!st) throw new DomainError(404, 'SETTLEMENT_NOT_FOUND', `结算 ${params.id} 不存在`);
      json(200, { ok: true, settlement: st });
      return;
    }
    case 'createSettlement':
      json(201, ops.createSettlement(store, metaInput()));
      persist?.();
      return;
    case 'confirmSettlement':
      json(200, ops.confirmSettlement(store, params.id, metaInput()));
      persist?.();
      return;
    case 'reopenSettlement':
      json(200, ops.reopenSettlement(store, params.id, metaInput()));
      persist?.();
      return;
    case 'credential':
      json(200, ops.correctSettlementCredential(store, params.id, metaInput()));
      persist?.();
      return;

    case 'weights': {
      const s = S();
      json(200, { ok: true, weighings: s.weighings, groups: Object.values(s.groups), bedWeights: s.bedWeights, scales: s.scales });
      return;
    }
    case 'submitWeight':
      json(201, ops.submitWeight(store, metaInput()));
      persist?.();
      return;
    case 'scaleCheck':
      json(200, ops.submitScaleCheck(store, metaInput()));
      persist?.();
      return;

    case 'board':
      json(200, { ok: true, board: S().board });
      return;
    case 'workqueue': {
      let items = S().workqueue;
      const role = q('role');
      if (role) items = items.filter((t) => t.role === role);
      json(200, { ok: true, items });
      return;
    }

    case 'terminalsList':
      json(200, { ok: true, items: terminalManager ? terminalManager.list() : [] });
      return;
    case 'terminalAttach': {
      if (!terminalManager) throw new DomainError(503, 'TCP_DISABLED', '终端管理器未启用');
      const t = await terminalManager.attach(metaInput());
      json(201, { ok: true, terminal: t });
      return;
    }
    case 'terminalCommand': {
      if (!terminalManager) throw new DomainError(503, 'TCP_DISABLED', '终端管理器未启用');
      const result = await terminalManager.sendCommand(params.id, body.data ?? {}, { requestId: body.id });
      persist?.();
      json(200, { ok: true, ...result });
      return;
    }
    case 'terminalStop':
      if (!terminalManager) throw new DomainError(503, 'TCP_DISABLED', '终端管理器未启用');
      json(200, terminalManager.stop(params.id));
      return;

    default:
      throw new DomainError(404, 'NO_HANDLER', `未实现的路由 ${name}`);
  }
}

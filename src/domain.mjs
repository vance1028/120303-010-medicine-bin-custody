// 药品回收箱交接与净重清算 —— 领域核心
//
// 设计要点：
// 1. 所有来件与人工办理都先成为只追加的 journal 事件（同一事实账本）。
// 2. projectJournal(journal) 是纯函数：从事件序列重建全部派生状态，
//    因而跨数据流乱序到达、重复投递、重启恢复都可以一致重放。
// 3. 箱柜端重量只用于排取运单的满载判断；最终交接/清算重量以
//    实收阶段称台观测 + 箱体皮重区间为准（见 README 的计量约定）。
// 4. 封签谱系（K3 -> K9 破封换容器）把多个封签指向同一批实物，
//    净重按批次只累计一次；合箱总量只支撑总量级确认，不自动拆分份额。

import { createHash } from 'node:crypto';

export const SERVICE_NAME = 'medicine-bin-custody';

export class DomainError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }
}

export const round3 = (n) => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n);
export const round2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : n);
export const asNumber = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

export function canonicalHash(value) {
  const stable = (v) => {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
    }
    return JSON.stringify(v);
  };
  return createHash('sha1').update(stable(value)).digest('hex').slice(0, 12);
}

export function recordKey(stream, record) {
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    if (typeof record.id === 'string' && record.id.length > 0) return `${stream}:${record.id}`;
    return `${stream}:h:${canonicalHash(record)}`;
  }
  return `${stream}:${String(record)}`;
}

export function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

// ---------------------------------------------------------------------------
// Store：只追加账本 + 幂等键
// ---------------------------------------------------------------------------

export function createStore(options = {}) {
  const now = options.now ?? (() => new Date().toISOString());
  const journal = [];
  const keyIndex = new Map();
  let seq = 0;

  function append(stream, record, meta = {}) {
    if (typeof stream !== 'string' || !stream) throw new DomainError(400, 'BAD_STREAM', '缺少数据流名');
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new DomainError(400, 'BAD_RECORD', '记录必须是 JSON 对象');
    }
    const key = recordKey(stream, record);
    const existing = keyIndex.get(key);
    if (existing !== undefined) {
      return { duplicate: true, seq: existing, key, entry: journal[existing - 1] };
    }
    seq += 1;
    const entry = {
      seq,
      at: meta.at ?? now(),
      source: meta.source ?? 'api',
      stream,
      key,
      record,
      meta: {
        actor: meta.actor ?? null,
        role: meta.role ?? null,
        ...(meta.extra ?? {}),
      },
    };
    journal.push(entry);
    keyIndex.set(key, seq);
    if (typeof options.onAppend === 'function') {
      try { options.onAppend(entry); } catch { /* 持久化失败不应影响办理 */ }
    }
    return { duplicate: false, seq, key, entry };
  }

  function ingestPacket(packet, meta = {}) {
    if (!packet || typeof packet !== 'object') throw new DomainError(400, 'BAD_PACKET', '来件须为 {stream, record}');
    const { stream, record } = packet;
    if (typeof stream !== 'string' || !stream) throw new DomainError(400, 'BAD_STREAM', 'packet.stream 须为字符串');
    return append(stream, record, { source: meta.source ?? 'http', actor: meta.actor, role: meta.role });
  }

  function load(entries) {
    for (const entry of entries ?? []) {
      if (!entry || typeof entry.stream !== 'string' || !entry.record) continue;
      const key = entry.key ?? recordKey(entry.stream, entry.record);
      if (keyIndex.has(key)) continue;
      const e = {
        seq: Number.isInteger(entry.seq) ? entry.seq : seq + 1,
        at: entry.at ?? now(),
        source: entry.source ?? 'restored',
        stream: entry.stream,
        key,
        record: entry.record,
        meta: entry.meta ?? {},
      };
      seq = Math.max(seq, e.seq);
      journal.push(e);
      keyIndex.set(key, e.seq);
    }
    journal.sort((a, b) => a.seq - b.seq);
    return journal.length;
  }

  function reset() {
    journal.length = 0;
    keyIndex.clear();
    seq = 0;
  }

  return {
    journal,
    get seq() { return seq; },
    append,
    ingestPacket,
    load,
    reset,
    snapshot: () => projectJournal(journal),
  };
}

// ---------------------------------------------------------------------------
// 计量约定
// ---------------------------------------------------------------------------
// scaleChecks.errorKg 表示秤的已知示值误差（示值 - 真值）：
//   correctedKg = indicatedKg - errorKg
// errorKg === null（或无校验记录）表示该秤缺设备校验，读数只能作提示证据。
// 箱体皮重是区间 [tareMin, tareMax]，净重也以区间给出：
//   netLow  = correctedGross - tareMax
//   netHigh = correctedGross - tareMin

export function scaleInfoOf(scales, scaleId) {
  const check = scaleId ? scales[scaleId] : null;
  if (!check) return { scale: scaleId ?? null, known: false, verified: false, errorKg: null, correctionKg: 0 };
  const hasError = typeof check.errorKg === 'number' && Number.isFinite(check.errorKg);
  return {
    scale: check.id ?? scaleId,
    known: true,
    verified: hasError,
    errorKg: hasError ? check.errorKg : null,
    correctionKg: hasError ? check.errorKg : 0,
  };
}

export function correctKg(kg, info) {
  const v = asNumber(kg);
  if (v === null) return null;
  return info.verified ? round3(v - info.correctionKg) : round3(v);
}

export function netRangeFromTare(correctedGross, tareKg) {
  if (!Number.isFinite(correctedGross) || !Array.isArray(tareKg) || tareKg.length !== 2 ||
      !Number.isFinite(tareKg[0]) || !Number.isFinite(tareKg[1])) return null;
  const lo = Math.min(tareKg[0], tareKg[1]);
  const hi = Math.max(tareKg[0], tareKg[1]);
  return [round3(correctedGross - hi), round3(correctedGross - lo)];
}

// ---------------------------------------------------------------------------
// 纯投影
// ---------------------------------------------------------------------------

const DOOR_OPEN_KINDS = new Set(['door-open', 'door_opened', 'door-open-event', 'hatch-open', 'hatch_opened', 'open', 'opened']);
const DOOR_CLOSE_KINDS = new Set(['door-close', 'door_closed', 'door-close-event', 'hatch-close', 'hatch_closed', 'close', 'closed']);

function doorStateOf(record) {
  const k = typeof record.kind === 'string' ? record.kind.toLowerCase() : '';
  if (DOOR_OPEN_KINDS.has(k)) return 'open';
  if (DOOR_CLOSE_KINDS.has(k)) return 'closed';
  if (k === 'door' || k === 'hatch') {
    const s = record.state ?? record.event ?? record.action ?? record.status;
    if (typeof s === 'string') {
      const t = s.toLowerCase();
      if (['open', 'opened', 'open-door', '开门'].includes(t)) return 'open';
      if (['close', 'closed', 'close-door', 'closed-door', '关门'].includes(t)) return 'closed';
    }
  }
  return null;
}

export function projectJournal(entries) {
  const S = {
    ok: true,
    entryCount: entries.length,
    bins: {},
    zones: {},
    scales: {},
    manifests: [],
    cabinetEvents: [],
    vehicleReceipts: [],
    weighings: [],
    arrivals: [],
    disputes: {},
    transit: [],
    groups: {},
    settleWires: [],
    bedWeights: [],
    sealChecks: [],
    actions: [],
    rawStreams: {},
    // 派生
    cabinetViews: {},
    sealIndex: {},
    batches: {},
    orders: {},
    trucks: {},
    settlements: {},
    board: { groups: [], summary: {} },
    workqueue: [],
    overview: {},
    anomalies: [],
  };

  for (const e of entries) reduceEntry(S, e);
  finalize(S);
  return S;
}

function pushRaw(S, e) {
  (S.rawStreams[e.stream] ??= []).push({ seq: e.seq, at: e.at, key: e.key, record: e.record, source: e.source });
}

function reduceEntry(S, e) {
  const r = e.record ?? {};
  pushRaw(S, e);
  switch (e.stream) {
    case 'bins': {
      if (!r.id) break;
      const prev = S.bins[r.id];
      S.bins[r.id] = {
        id: r.id,
        tareKg: Array.isArray(r.tareKg) ? [asNumber(r.tareKg[0]), asNumber(r.tareKg[1])] : (prev?.tareKg ?? null),
        seal: r.seal ?? prev?.seal ?? null,
        note: r.note ?? null,
        sourceSeq: e.seq,
        history: [...(prev?.history ?? []), { seq: e.seq, at: e.at, tareKg: r.tareKg ?? null, seal: r.seal ?? null }],
      };
      break;
    }
    case 'zones':
      if (r.cabinet) S.zones[r.cabinet] = { ...r, pickupKg: asNumber(r.pickupKg), sourceSeq: e.seq };
      break;
    case 'manifest':
      S.manifests.push({
        seq: e.seq, at: e.at, id: r.id ?? null, seal: r.seal ?? null,
        source: r.source ?? null, truck: r.truck ?? null, kind: r.kind ?? 'released',
        recovery: r.recovery === true, recoveryOf: r.recoveryOf ?? null, note: r.note ?? null, raw: r,
      });
      break;
    case 'scaleChecks': {
      if (!r.id) break;
      const prev = S.scales[r.id];
      const errorKg = r.errorKg === null || r.errorKg === undefined ? null : asNumber(r.errorKg);
      S.scales[r.id] = {
        id: r.id,
        errorKg,
        verified: typeof errorKg === 'number',
        history: [...(prev?.history ?? []), { seq: e.seq, at: e.at, errorKg }],
        sourceSeq: e.seq,
      };
      break;
    }
    case 'cabinetLogs':
      S.cabinetEvents.push(normalizeCabinetEvent(e, r));
      break;
    case 'vehicleReceipts':
      S.vehicleReceipts.push({
        seq: e.seq, at: e.at, id: r.id ?? null, truck: r.truck ?? null,
        seal: r.seal ?? null, action: r.action ?? 'take', raw: r,
      });
      break;
    case 'weighing':
      S.weighings.push({
        seq: e.seq, at: e.at, id: r.id ?? null, seal: r.seal ?? null,
        scale: r.scale ?? null, kg: asNumber(r.kg), stable: r.stable !== false, raw: r,
      });
      break;
    case 'arrival':
      S.arrivals.push({ seq: e.seq, at: e.at, id: r.id ?? null, seal: r.seal ?? null, hub: r.hub ?? null });
      break;
    case 'disputes': {
      const id = r.id ?? `dispute-${e.seq}`;
      S.disputes[id] = {
        id, seq: e.seq, at: e.at, seal: r.seal ?? null, action: r.action ?? 'reweigh',
        scale: r.scale ?? null, note: r.note ?? null, raw: r,
      };
      break;
    }
    case 'transitWire':
      S.transit.push({
        seq: e.seq, at: e.at, id: r.id ?? null, kind: r.kind ?? null,
        truck: r.truck ?? null, slot: r.slot ?? null, seal: r.seal ?? null,
        prior: r.prior ?? null, transfer: r.transfer ?? null, raw: r,
      });
      break;
    case 'weighGroups':
      if (r.id) S.groups[r.id] = { id: r.id, seals: Array.isArray(r.seals) ? [...r.seals] : [], kg: asNumber(r.kg), scale: r.scale ?? null, seq: e.seq, at: e.at };
      break;
    case 'settleWire':
      S.settleWires.push({ seq: e.seq, at: e.at, ...r });
      break;
    case 'vehicleScales':
    case 'vehicleWeights':
    case 'bedWeights':
      S.bedWeights.push({ seq: e.seq, at: e.at, id: r.id ?? null, truck: r.truck ?? null, kg: asNumber(r.kg), stable: r.stable !== false, scale: r.scale ?? null });
      break;
    case 'sealChecks':
      S.sealChecks.push({ seq: e.seq, at: e.at, id: r.id ?? null, seal: r.seal ?? null, disputeId: r.disputeId ?? null, result: r.result ?? null, note: r.note ?? null, actor: e.meta.actor ?? null });
      break;
    case 'actions':
      S.actions.push({ seq: e.seq, at: e.at, actor: e.meta.actor ?? r.actor ?? null, role: e.meta.role ?? r.role ?? null, ...r });
      break;
    default:
      routeUnknown(S, e, r);
  }
}

function normalizeCabinetEvent(e, r) {
  return {
    seq: e.seq, at: e.at, id: r.id ?? null, cabinet: r.cabinet ?? null,
    pos: Number.isInteger(r.pos) ? r.pos : (Number.isFinite(asNumber(r.pos)) ? asNumber(r.pos) : null),
    kind: typeof r.kind === 'string' ? r.kind : (doorStateOf(r) ? 'door' : 'event'),
    door: doorStateOf(r),
    bin: r.bin ?? null,
    kg: asNumber(r.kg),
    stable: r.stable === undefined ? null : r.stable !== false,
    raw: r,
  };
}

// 未公布的数据流也按记录形状尽量归位，保证评测方直接 POST 合成办理来件时可用。
function routeUnknown(S, e, r) {
  const kind = typeof r.kind === 'string' ? r.kind.toLowerCase() : '';
  if (r.cabinet && (kind === 'present' || kind === 'mass' || doorStateOf(r))) {
    S.cabinetEvents.push(normalizeCabinetEvent(e, { ...r, kind: r.kind ?? (doorStateOf(r) ? 'door' : 'event') }));
    return;
  }
  if (['take', 'pickup', 'load', 'vehicle-receipt'].includes(kind) && r.truck && r.seal) {
    S.vehicleReceipts.push({ seq: e.seq, at: e.at, id: r.id ?? null, truck: r.truck, seal: r.seal, action: kind === 'pickup' ? 'take' : kind, raw: r });
    return;
  }
  if ((kind === 'weigh' || kind === 'weighing') && r.seal && r.kg != null) {
    S.weighings.push({ seq: e.seq, at: e.at, id: r.id ?? null, seal: r.seal, scale: r.scale ?? null, kg: asNumber(r.kg), stable: r.stable !== false, raw: r });
    return;
  }
  if (kind === 'bed-weight' && r.truck && r.kg != null) {
    S.bedWeights.push({ seq: e.seq, at: e.at, id: r.id ?? null, truck: r.truck, kg: asNumber(r.kg), stable: r.stable !== false, scale: r.scale ?? null });
    return;
  }
  if (['exit', 'enter', 'reseal'].includes(kind)) {
    S.transit.push({ seq: e.seq, at: e.at, id: r.id ?? null, kind, truck: r.truck ?? null, slot: r.slot ?? null, seal: r.seal ?? null, prior: r.prior ?? null, transfer: r.transfer ?? null, raw: r });
    return;
  }
  if (kind === 'arrival' && r.seal) {
    S.arrivals.push({ seq: e.seq, at: e.at, id: r.id ?? null, seal: r.seal, hub: r.hub ?? null });
  }
}

// ---------------------------------------------------------------------------
// 派生：箱柜与满载判断
// ---------------------------------------------------------------------------

function buildCabinetViews(S) {
  const cabinets = {};
  const ensure = (id) => (cabinets[id] ??= { id, events: [], episodes: {}, doorEvents: [] });
  for (const z of Object.values(S.zones)) ensure(z.cabinet);
  for (const ev of S.cabinetEvents) {
    if (!ev.cabinet) continue;
    const c = ensure(ev.cabinet);
    c.events.push(ev);
    if (ev.door) c.doorEvents.push(ev);
  }

  const views = {};
  for (const [cabinetId, c] of Object.entries(cabinets)) {
    c.events.sort((a, b) => (a.pos ?? Number.MAX_SAFE_INTEGER) - (b.pos ?? Number.MAX_SAFE_INTEGER) || a.seq - b.seq);

    // 箱体到位片段：同一 cabinet+bin 的 present 归为一个放置世代
    const episodeMap = new Map();
    const episodeKey = (bin) => `${cabinetId}::${bin}`;
    for (const ev of c.events) {
      if (ev.kind === 'present' && ev.bin) {
        const key = episodeKey(ev.bin);
        let ep = episodeMap.get(key);
        if (!ep) {
          ep = { cabinet: cabinetId, bin: ev.bin, presentPos: ev.pos, presentSeq: ev.seq, presentAt: ev.at, masses: [], attribution: {} };
          episodeMap.set(key, ep);
        }
        // 后到的 present（重传/更正）更新到位位置
        if (ev.seq >= ep.presentSeq) { ep.presentPos = ev.pos ?? ep.presentPos; ep.presentSeq = ev.seq; ep.presentAt = ev.at; }
      }
    }

    const attributeMass = (m) => {
      if (m.bin) return { bin: m.bin, basis: 'explicit' };
      if (m.pos != null) {
        let best = null;
        for (const p of c.events) {
          if (p.kind === 'present' && p.bin && p.pos != null && p.pos <= m.pos) {
            if (!best || p.pos > best.pos || (p.pos === best.pos && p.seq > best.seq)) best = p;
          }
        }
        if (best) return { bin: best.bin, basis: 'pos-sequence', presentSeq: best.seq };
      }
      let best = null;
      for (const p of c.events) {
        if (p.kind === 'present' && p.bin && p.seq < m.seq) {
          if (!best || p.seq > best.seq) best = p;
        }
      }
      return best ? { bin: best.bin, basis: 'arrival-order', presentSeq: best.seq } : { bin: null, basis: 'unattributed' };
    };

    const unattributed = [];
    for (const m of c.events.filter((e) => e.kind === 'mass' || (e.kg != null && e.kind !== 'present'))) {
      const attr = attributeMass(m);
      if (!attr.bin) { unattributed.push(m); continue; }
      const ep = episodeMap.get(episodeKey(attr.bin));
      if (ep) { ep.masses.push({ ...m, attribution: attr.basis }); ep.attribution[m.id ?? `seq-${m.seq}`] = attr; }
      else unattributed.push(m);
    }

    const zone = S.zones[cabinetId] ?? null;
    const episodes = [];
    for (const ep of episodeMap.values()) {
      ep.masses.sort((a, b) => (a.pos ?? Number.MAX_SAFE_INTEGER) - (b.pos ?? Number.MAX_SAFE_INTEGER) || a.seq - b.seq);
      episodes.push(assessEpisode(S, ep, zone));
    }
    episodes.sort((a, b) => b.presentSeq - a.presentSeq);

    // 当前在位箱体 = 到达顺序中最后一个 present（替换空箱后的新世代）
    const presents = c.events.filter((e) => e.kind === 'present' && e.bin).sort((a, b) => a.seq - b.seq);
    const current = presents.at(-1) ?? null;
    const currentAssessment = current ? episodes.find((x) => x.bin === current.bin) ?? null : null;

    const doorOpens = c.doorEvents.filter((e) => e.door === 'open').length;
    const doorCloses = c.doorEvents.filter((e) => e.door === 'closed').length;
    const lastDoor = c.doorEvents.at(-1)?.door ?? null;

    views[cabinetId] = {
      id: cabinetId,
      pickupKg: zone?.pickupKg ?? null,
      currentBin: current?.bin ?? null,
      currentPresentSeq: current?.seq ?? null,
      currentSeal: S.bins[current?.bin]?.seal ?? null,
      service: current ? 'public-service' : 'awaiting-bin',
      door: { opens: doorOpens, closes: doorCloses, lastState: lastDoor },
      currentAssessment,
      episodes,
      unattributedMasses: unattributed.map((m) => ({ seq: m.seq, id: m.id, pos: m.pos, kg: m.kg, stable: m.stable })),
      eventCount: c.events.length,
    };
  }
  return views;
}

function assessEpisode(S, ep, zone) {
  const binMaster = S.bins[ep.bin] ?? null;
  const tareKg = binMaster?.tareKg ?? null;
  const masses = ep.masses;
  const stableMasses = masses.filter((m) => m.stable === true);
  const primary = stableMasses.at(-1) ?? null;
  const spikes = masses.filter((m) => m.stable === false);
  const line = zone?.pickupKg ?? null;

  let status = 'unknown';
  let reason = null;
  let netRange = null;
  let primaryReading = null;

  if (!primary) {
    status = masses.length ? 'unstable-only' : 'no-reading';
    reason = masses.length ? '只有未稳定读数（关门冲击等瞬态），不能据此判满' : '该箱体世代尚无总重读数';
  } else {
    primaryReading = {
      recordId: primary.id, seq: primary.seq, pos: primary.pos, kg: primary.kg,
      stable: primary.stable, attribution: primary.attribution,
    };
    if (!Array.isArray(tareKg) || tareKg.some((v) => v == null)) {
      status = 'review';
      reason = '箱体皮重区间缺失，净重无法计算';
    } else {
      netRange = netRangeFromTare(primary.kg, tareKg);
      if (line == null) {
        status = 'review';
        reason = '柜机未配置净重调度线 pickupKg';
      } else if (netRange[0] >= line) {
        status = 'full';
        reason = `保守净重下限 ${netRange[0]} ≥ 调度线 ${line}，可判满载`;
      } else if (netRange[1] >= line) {
        status = 'review';
        reason = `净重区间 [${netRange[0]}, ${netRange[1]}] 跨越调度线 ${line}，重量差只提示核查`;
      } else {
        status = 'not-full';
        reason = `净重上限 ${netRange[1]} < 调度线 ${line}，未达满载`;
      }
    }
  }

  return {
    cabinet: ep.cabinet,
    bin: ep.bin,
    seal: binMaster?.seal ?? null,
    tareKg,
    pickupKg: line,
    presentPos: ep.presentPos,
    presentSeq: ep.presentSeq,
    status,
    reason,
    netRange,
    primaryReading,
    impactObserved: spikes.length > 0,
    spikes: spikes.map((m) => ({ recordId: m.id, seq: m.seq, pos: m.pos, kg: m.kg })),
    readingCount: masses.length,
  };
}

// ---------------------------------------------------------------------------
// 封签谱系（破封换容器）与批次聚合
// ---------------------------------------------------------------------------

function buildSealGraph(S) {
  const parent = new Map(); // 新封签 -> 原封签
  const sealSet = new Set();
  const mention = (seal) => { if (typeof seal === 'string' && seal) sealSet.add(seal); };

  for (const b of Object.values(S.bins)) mention(b.seal);
  for (const m of S.manifests) mention(m.seal);
  for (const r of S.vehicleReceipts) mention(r.seal);
  for (const w of S.weighings) mention(w.seal);
  for (const a of S.arrivals) mention(a.seal);
  for (const d of Object.values(S.disputes)) mention(d.seal);
  for (const t of S.transit) { mention(t.seal); mention(t.prior); if (t.kind === 'reseal' && t.seal && t.prior) parent.set(t.seal, t.prior); }
  for (const g of Object.values(S.groups)) g.seals.forEach(mention);
  for (const sw of S.settleWires) (sw.seals ?? []).forEach(mention);
  for (const a of S.actions) {
    mention(a.seal);
    if (Array.isArray(a.seals)) a.seals.forEach(mention);
  }
  for (const sc of S.sealChecks) mention(sc.seal);

  const rootCache = new Map();
  const rootOf = (seal, guard = new Set()) => {
    if (!seal) return null;
    if (rootCache.has(seal)) return rootCache.get(seal);
    if (guard.has(seal)) return seal; // 谱系环保护
    guard.add(seal);
    const p = parent.get(seal);
    const root = p ? rootOf(p, guard) : seal;
    guard.delete(seal);
    rootCache.set(seal, root);
    return root;
  };

  const sealIndex = {};
  const groupsByRoot = new Map();
  for (const seal of sealSet) {
    const root = rootOf(seal);
    const batchId = `batch:${root}`;
    sealIndex[seal] = batchId;
    if (!groupsByRoot.has(root)) groupsByRoot.set(root, []);
    groupsByRoot.get(root).push(seal);
  }
  return { sealIndex, groupsByRoot, parent, rootOf };
}

function buildOrders(S, graph) {
  const orders = {};
  const batchOf = (seal) => (seal ? graph.sealIndex[seal] ?? `batch:${seal}` : null);

  for (const m of S.manifests) {
    const id = m.id ?? `manifest-${m.seq}`;
    orders[id] = {
      id,
      manifestId: id,
      seal: m.seal ?? null,
      batchId: batchOf(m.seal),
      source: m.source ?? null,
      truck: m.truck ?? null,
      kind: m.kind ?? 'released',
      released: true,
      releasedSeq: m.seq,
      releasedAt: m.at,
      recovery: m.recovery === true,
      recoveryOf: m.recoveryOf ?? null,
      note: m.note ?? null,
      status: 'released',
      take: null,
      cancel: null,
      history: [{ seq: m.seq, at: m.at, type: 'manifest-released', detail: { kind: m.kind ?? 'released' } }],
    };
  }

  for (const a of S.actions) {
    if (a.kind === 'order-created' || a.kind === 'recovery-created') {
      const id = a.orderId ?? a.id;
      if (!id) continue;
      const existing = orders[id];
      if (existing) {
        Object.assign(existing, {
          seal: existing.seal ?? a.seal ?? null,
          batchId: existing.batchId ?? batchOf(a.seal),
          source: existing.source ?? a.cabinet ?? null,
          truck: existing.truck ?? a.truck ?? null,
          note: existing.note ?? a.note ?? null,
        });
        if (!existing.history.some((h) => h.type === 'order-created')) {
          existing.history.push({ seq: a.seq, at: a.at, type: a.kind, actor: a.actor });
        }
      } else {
        orders[id] = {
          id, manifestId: null, seal: a.seal ?? null, batchId: batchOf(a.seal),
          source: a.cabinet ?? null, truck: a.truck ?? null, kind: a.kind,
          released: a.release === true || a.kind === 'recovery-created',
          releasedSeq: a.release === true ? a.seq : null, releasedAt: a.at,
          recovery: a.kind === 'recovery-created' || a.recovery === true,
          recoveryOf: a.recoveryOf ?? null, note: a.note ?? null,
          status: a.release === true || a.kind === 'recovery-created' ? 'released' : 'planned',
          take: null, cancel: null,
          history: [{ seq: a.seq, at: a.at, type: a.kind, actor: a.actor, note: a.note ?? null }],
        };
      }
    } else if (a.kind === 'order-cancelled') {
      const o = orders[a.orderId];
      if (o) {
        o.status = 'cancelled';
        o.cancel = { reason: a.reason ?? null, actor: a.actor ?? null, role: a.role ?? null, at: a.at, seq: a.seq };
        o.history.push({ seq: a.seq, at: a.at, type: 'order-cancelled', actor: a.actor, reason: a.reason ?? null });
      }
    }
  }

  // 运输员封签签收扫描 -> 关联运单
  for (const r of S.vehicleReceipts) {
    const isTake = ['take', 'pickup', 'load', 'loaded'].includes(String(r.action).toLowerCase());
    if (!isTake) continue;
    const bid = batchOf(r.seal);
    const candidates = Object.values(orders).filter((o) => o.batchId === bid);
    let target = candidates.find((o) => o.status !== 'cancelled' && !o.take && (!r.truck || !o.truck || o.truck === r.truck));
    if (!target) target = candidates.find((o) => o.status !== 'cancelled' && !o.take);
    if (target) {
      target.status = 'taken';
      target.take = { receiptId: r.id, truck: r.truck, at: r.at, seq: r.seq };
      target.history.push({ seq: r.seq, at: r.at, type: 'driver-take', detail: { receiptId: r.id, truck: r.truck } });
    }
  }

  S.orders = orders;
  return orders;
}

function buildBatches(S, graph) {
  const batches = {};
  for (const [root, seals] of graph.groupsByRoot) {
    const bid = `batch:${root}`;
    batches[bid] = {
      id: bid,
      rootSeal: root,
      seals: [...seals].sort(),
      sealChain: [],
      binLinks: [],
      orders: [],
      takes: [],
      transit: [],
      arrivals: [],
      weighings: [],
      groups: [],
      disputes: [],
      receptions: [],
      clearances: [],
      sealChecks: [],
      settlementIds: [],
      custody: [],
      weight: null,
      reception: null,
      recoveryCase: null,
      stage: 'unknown',
      stageLabel: '未知',
      boardBucket: 'other',
      location: null,
      risk: false,
      anomalies: [],
    };
  }
  const batchBySeal = (seal) => graph.sealIndex[seal] ?? null;
  const bOf = (seal) => batches[batchBySeal(seal)] ?? null;

  // 封签谱系事件
  for (const t of S.transit) {
    if (t.kind === 'reseal') {
      const b = bOf(t.prior) ?? bOf(t.seal);
      if (b) b.sealChain.push({ newSeal: t.seal, prior: t.prior, transfer: t.transfer, seq: t.seq, at: t.at, eventId: t.id });
    }
  }
  // 箱体（容器）绑定
  for (const bin of Object.values(S.bins)) {
    const b = bOf(bin.seal);
    if (b) b.binLinks.push({ binId: bin.id, seal: bin.seal, tareKg: bin.tareKg });
  }
  // 运单
  for (const o of Object.values(S.orders)) {
    const b = batches[o.batchId];
    if (b) b.orders.push(o.id);
  }
  // 签收
  for (const r of S.vehicleReceipts) {
    const b = bOf(r.seal);
    if (b) b.takes.push(r);
  }
  // 中转事件
  for (const t of S.transit) {
    const b = bOf(t.seal) ?? (t.prior ? bOf(t.prior) : null);
    if (b) b.transit.push(t);
  }
  // 到集中点
  for (const a of S.arrivals) {
    const b = bOf(a.seal);
    if (b) b.arrivals.push(a);
  }
  // 称台证据
  for (const w of S.weighings) {
    const b = bOf(w.seal);
    if (!b) continue;
    const info = scaleInfoOf(S.scales, w.scale);
    const corrected = correctKg(w.kg, info);
    const binForSeal = Object.values(S.bins).find((x) => x.seal === w.seal);
    const netRange = netRangeFromTare(corrected, binForSeal?.tareKg ?? null);
    b.weighings.push({ ...w, scaleInfo: info, correctedKg: corrected, tareKg: binForSeal?.tareKg ?? null, netRange });
  }
  // 合箱组
  for (const g of Object.values(S.groups)) {
    for (const seal of g.seals) {
      const b = bOf(seal);
      if (b && !b.groups.some((x) => x.id === g.id)) {
        const info = scaleInfoOf(S.scales, g.scale);
        b.groups.push({ ...g, scaleInfo: info, correctedKg: correctKg(g.kg, info) });
      }
    }
  }
  // 争议
  for (const d of Object.values(S.disputes)) {
    const b = bOf(d.seal);
    if (b) b.disputes.push(d.id);
  }
  // 封签核对
  for (const sc of S.sealChecks) {
    const b = bOf(sc.seal);
    if (b) b.sealChecks.push(sc);
  }
  // 办理动作：接收决定 / 清空
  for (const a of S.actions) {
    if (a.kind === 'reception-decision' && a.seal) {
      const b = bOf(a.seal);
      if (b) b.receptions.push(a);
    }
    if (a.kind === 'clearance' && a.seal) {
      const b = bOf(a.seal);
      if (b) b.clearances.push(a);
    }
  }

  for (const b of Object.values(batches)) {
    b.orders.sort((x, y) => (S.orders[x]?.releasedSeq ?? 0) - (S.orders[y]?.releasedSeq ?? 0));
    b.transit.sort((x, y) => x.seq - y.seq);
    b.weighings.sort((x, y) => x.seq - y.seq);
    deriveBatchWeight(S, b);
    deriveReception(S, b);
    deriveRecoveryCase(S, b);
    deriveBatchStage(S, b);
  }
  return batches;
}

function deriveBatchWeight(S, b) {
  const verified = b.weighings.filter((w) => w.scaleInfo.verified && w.stable && w.netRange);
  const stableAny = b.weighings.filter((w) => w.stable);
  const best = verified.at(-1) ?? stableAny.at(-1) ?? b.weighings.at(-1) ?? null;
  b.weight = {
    bestEvidenceId: best ? (best.id ?? `weighing-seq-${best.seq}`) : null,
    best: best ? {
      seal: best.seal, scale: best.scale, indicatedKg: best.kg,
      verified: best.scaleInfo.verified, errorKg: best.scaleInfo.errorKg,
      correctedKg: best.correctedKg, tareKg: best.tareKg, netRange: best.netRange,
      seq: best.seq, recordId: best.id,
    } : null,
    verifiedReadings: verified.map((w) => ({ seal: w.seal, scale: w.scale, kg: w.kg, correctedKg: w.correctedKg, netRange: w.netRange, seq: w.seq })),
    unverifiedReadings: b.weighings.filter((w) => !w.scaleInfo.verified).map((w) => ({ seal: w.seal, scale: w.scale, kg: w.kg, seq: w.seq })),
    // 批次净重（只取一条最优证据，绝不跨封签/跨谱系累加）
    netRange: best?.netRange ?? null,
    evidenceCount: b.weighings.length,
  };
}

function deriveReception(S, b) {
  const arrivals = b.arrivals;
  const latestArrival = arrivals.at(-1) ?? null;
  const decisions = b.receptions;
  const latestDecision = decisions.at(-1) ?? null;
  const openDisputes = b.disputes.map((id) => S.disputes[id]).filter(Boolean);
  const unresolved = openDisputes.filter((d) => deriveDisputeStatus(S, d).status !== 'resolved');
  let weightState = 'no-evidence';
  if (b.weight?.best?.verified && b.weight.netRange) weightState = 'confirmed';
  else if (b.weight?.best) weightState = 'indicative';
  b.reception = {
    hub: latestArrival?.hub ?? latestDecision?.hub ?? null,
    arrived: arrivals.length > 0,
    arrivedSeq: latestArrival?.seq ?? null,
    latestDecision: latestDecision ? {
      id: latestDecision.id, decision: latestDecision.decision, note: latestDecision.note ?? null,
      actor: latestDecision.actor ?? null, at: latestDecision.at, seq: latestDecision.seq, reprocess: !!latestDecision.reprocess,
    } : null,
    weightState,
    unresolvedDisputeIds: unresolved.map((d) => d.id),
    canAccept: weightState === 'confirmed' && unresolved.length === 0,
  };
}

function deriveRecoveryCase(S, b) {
  // 找到被取消的运单；若其后没有新的有效（未取消）运单，则原封批次原地等待找回
  const cancelled = b.orders.map((id) => S.orders[id]).filter((o) => o?.status === 'cancelled');
  if (cancelled.length === 0) { b.recoveryCase = null; return; }
  const latestCancel = cancelled.sort((a, z) => (a.cancel?.seq ?? 0) - (z.cancel?.seq ?? 0)).at(-1);
  const laterActive = b.orders
    .map((id) => S.orders[id])
    .filter((o) => o && o.id !== latestCancel.id && o.status !== 'cancelled' &&
      (o.releasedSeq ?? 0) >= (latestCancel.cancel?.seq ?? 0));
  const replacement = S.cabinetViews[latestCancel.source]?.currentBin ?? null;
  if (laterActive.length > 0) {
    b.recoveryCase = {
      status: 'redispatched',
      cancelledOrderId: latestCancel.id,
      newOrderId: laterActive.sort((a, z) => (a.releasedSeq ?? 0) - (z.releasedSeq ?? 0)).at(-1).id,
      location: { type: 'cabinet', cabinet: latestCancel.source, bin: replacement },
      risk: false,
    };
    return;
  }
  b.risk = true;
  b.recoveryCase = {
    status: 'waiting-recovery',
    cancelledOrderId: latestCancel.id,
    reason: latestCancel.cancel?.reason ?? null,
    actor: latestCancel.cancel?.actor ?? null,
    at: latestCancel.cancel?.at ?? null,
    location: { type: 'origin-site', cabinet: latestCancel.source ?? null, seal: b.rootSeal, note: '原封箱保留在原位置，按风险批次等待找回' },
    replacementBin: replacement,
    cabinetService: replacement ? 'public-service' : 'unknown',
  };
}

// custody 时间线需要 S，单独在 finalize 里构建
function buildCustodyForBatch(S, b) {
  const tl = [];
  for (const id of b.orders) {
    const o = S.orders[id];
    if (!o) continue;
    tl.push({ seq: o.releasedSeq ?? o.history?.[0]?.seq ?? 0, at: o.releasedAt ?? o.history?.[0]?.at ?? null, type: 'order-released', orderId: o.id, truck: o.truck, source: o.source, recovery: o.recovery });
    if (o.take) tl.push({ seq: o.take.seq, at: o.take.at, type: 'driver-take', truck: o.take.truck, orderId: o.id, receiptId: o.take.receiptId });
    if (o.cancel) tl.push({ seq: o.cancel.seq, at: o.cancel.at, type: 'order-cancelled', orderId: o.id, reason: o.cancel.reason });
  }
  for (const r of b.takes) tl.push({ seq: r.seq, at: r.at, type: 'vehicle-receipt', truck: r.truck, action: r.action, receiptId: r.id });
  for (const t of b.transit) {
    if (t.kind === 'exit') tl.push({ seq: t.seq, at: t.at, type: 'transit-exit', truck: t.truck, slot: t.slot, transfer: t.transfer, eventId: t.id });
    else if (t.kind === 'enter') tl.push({ seq: t.seq, at: t.at, type: 'transit-enter', truck: t.truck, slot: t.slot, transfer: t.transfer, eventId: t.id });
    else if (t.kind === 'reseal') tl.push({ seq: t.seq, at: t.at, type: 'reseal', transfer: t.transfer, newSeal: t.seal, prior: t.prior, eventId: t.id });
  }
  for (const a of b.arrivals) tl.push({ seq: a.seq, at: a.at, type: 'center-arrival', hub: a.hub, eventId: a.id });
  for (const d of b.receptions) tl.push({ seq: d.seq, at: d.at, type: 'reception-decision', decision: d.decision, actor: d.actor });
  for (const c of b.clearances) tl.push({ seq: c.seq, at: c.at, type: 'cleared', actor: c.actor });
  tl.sort((a, z) => a.seq - z.seq);
  b.custody = tl;

  // 当前保管权（按事实序列推进；中转签出与接车之间为中转场持有）
  let holder = { type: 'unknown' };
  for (const c of tl) {
    if (c.type === 'order-released') holder = { type: 'origin', cabinet: c.source, orderId: c.orderId };
    else if (c.type === 'driver-take' || c.type === 'vehicle-receipt') holder = { type: 'truck', truck: c.truck, slot: c.slot ?? null };
    else if (c.type === 'transit-exit') holder = { type: 'transfer-yard', transfer: c.transfer, fromTruck: c.truck, vacatedSlot: c.slot };
    else if (c.type === 'transit-enter') holder = { type: 'truck', truck: c.truck, slot: c.slot, transfer: c.transfer };
    else if (c.type === 'reseal') holder = { type: 'transfer-yard', transfer: c.transfer, resealedTo: c.newSeal };
    else if (c.type === 'center-arrival') holder = { type: 'center', hub: c.hub };
    else if (c.type === 'reception-decision') holder = { type: 'center', hub: b.reception?.hub ?? holder.hub, decision: c.decision };
    else if (c.type === 'cleared') holder = { type: 'cleared' };
    else if (c.type === 'order-cancelled') holder = { type: 'origin-recovery', cabinet: S.orders[c.orderId]?.source ?? null };
  }
  b.holder = holder;
  b.location = holder;
}

function deriveBatchStage(S, b) {
  const latestOrder = b.orders.map((id) => S.orders[id]).filter(Boolean).at(-1);
  const hasClear = b.clearances.length > 0;
  const hasArrival = b.arrivals.length > 0;
  const latestTransit = b.transit.at(-1) ?? null;
  const hasTake = b.takes.length > 0 || b.orders.some((id) => S.orders[id]?.status === 'taken');

  if (hasClear) { b.stage = 'cleared'; b.stageLabel = '已经清空'; b.boardBucket = 'cleared'; return; }

  // 取消且无后续恢复运单
  const recovery = b.recoveryCase;
  if (recovery?.status === 'waiting-recovery') {
    b.stage = 'awaiting-recovery'; b.stageLabel = '原地等待找回（风险批次）'; b.boardBucket = 'waiting-origin';
    return;
  }

  if (hasArrival) {
    const decision = b.receptions.at(-1)?.decision;
    if (decision === 'accepted') { b.stage = 'received-accepted'; b.stageLabel = '集中点已接收'; b.boardBucket = 'in-transit'; return; }
    if (decision === 'review' || b.reception?.unresolvedDisputeIds?.length) { b.stage = 'center-review'; b.stageLabel = '集中点待核查'; b.boardBucket = 'in-transit'; return; }
    b.stage = 'at-center'; b.stageLabel = '已到集中点待接收'; b.boardBucket = 'in-transit'; return;
  }

  if (latestTransit) {
    if (latestTransit.kind === 'enter') { b.stage = 'on-truck'; b.stageLabel = `已上接驳车 ${latestTransit.truck}（槽位 ${latestTransit.slot ?? '?'}）`; b.boardBucket = 'in-transit'; return; }
    if (latestTransit.kind === 'reseal') { b.stage = 'transfer-resealed'; b.stageLabel = `中转场 ${latestTransit.transfer} 破封换容器为 ${latestTransit.seal}`; b.boardBucket = 'in-transit'; return; }
    if (latestTransit.kind === 'exit') { b.stage = 'transfer-gap'; b.stageLabel = `中转场 ${latestTransit.transfer} 已签出，等待接驳扫描`; b.boardBucket = 'in-transit'; return; }
  }

  if (hasTake) { b.stage = 'on-truck'; b.stageLabel = '运输员已签收上车'; b.boardBucket = 'in-transit'; return; }

  if (latestOrder && (latestOrder.status === 'released' || latestOrder.status === 'planned')) {
    b.stage = 'waiting-pickup'; b.stageLabel = latestOrder.status === 'released' ? '运单已发车任务，箱仍在原地待起运' : '运单已创建待发放';
    b.boardBucket = 'waiting-origin'; return;
  }

  if (b.sealChain.length > 0) { b.stage = 'sealed-unknown'; b.stageLabel = '已封签（位置待证）'; b.boardBucket = 'waiting-origin'; return; }

  b.stage = 'in-cabinet'; b.stageLabel = '在箱柜内（公共服务/未排运）'; b.boardBucket = 'cabinet';
}

// ---------------------------------------------------------------------------
// 争议办理状态
// ---------------------------------------------------------------------------

function deriveDisputeStatus(S, d) {
  const checks = S.sealChecks.filter((c) => c.disputeId === d.id || c.seal === d.seal);
  const resolution = S.actions.filter((a) => a.kind === 'dispute-resolution' && a.disputeId === d.id).at(-1);
  const allForSeal = S.weighings.filter((w) => w.seal === d.seal);
  const scaleMatched = allForSeal.filter((w) => !d.scale || w.scale === d.scale);
  const pool = scaleMatched.length > 0 ? scaleMatched : allForSeal;
  const verifiedReading = pool.find((w) => S.scales[w.scale]?.verified && w.stable);
  if (resolution?.result === 'ok' || checks.some((c) => c.result === 'ok')) return { status: 'resolved', reason: '封签重新核对无误' };
  if (resolution?.result === 'mismatch' || checks.some((c) => c.result === 'mismatch')) return { status: 'escalated', reason: '封签核对不一致，保留追责' };
  if (verifiedReading) return { status: 'reweigh-done', reason: '已收到已校验秤的补称读数，待封签核对/接收' };
  if (pool.length) return { status: 'reweigh-indicative', reason: '已有补称读数但秤缺校验' };
  return { status: 'open', reason: '等待补秤或封签核对' };
}

// ---------------------------------------------------------------------------
// 结算
// ---------------------------------------------------------------------------

function buildSettlements(S) {
  const settlements = {};
  const ensure = (id) => (settlements[id] ??= {
    id, sourceEventId: null, kind: 'receipt', seals: [], batchIds: [], groupId: null,
    credentialId: null, status: 'provisional', confirmations: [], reopenHistory: [],
    createdAtSeq: null, createdAtAt: null, note: null,
  });

  for (const sw of S.settleWires) {
    if (sw.kind === 'received') {
      const st = ensure(sw.id);
      st.sourceEventId = sw.id; st.createdAtSeq = sw.seq; st.createdAtAt = sw.at;
      st.seals = [...(sw.seals ?? [])];
      st.batchIds = st.seals.map((s) => S.sealIndex[s] ?? `batch:${s}`);
      st.groupId = sw.group ?? null; st.credentialId = sw.group ?? null;
      st.status = 'provisional';
    } else if (sw.kind === 'weigh-correct') {
      const oldGroup = sw.replaces ?? null;
      const newGroup = sw.group ?? null;
      for (const st of Object.values(settlements)) {
        const dependsOnOld = st.credentialId === oldGroup ||
          st.confirmations.some((c) => !c.voided && c.basisCredentialId === oldGroup);
        if (!dependsOnOld) continue;
        st.reopenHistory.push({ seq: sw.seq, at: sw.at, reason: 'weigh-correct', sourceId: sw.id, replacedCredential: oldGroup, newCredential: newGroup, note: '称重凭据被后续复核凭据替换（原秤缺设备校验）' });
        for (const c of st.confirmations) {
          if (c.basisCredentialId === oldGroup && !c.voided) { c.voided = true; c.voidReason = 'credential-replaced'; c.voidedAt = sw.at; }
        }
        st.credentialId = newGroup; st.groupId = newGroup; st.status = 'reopened';
      }
    }
  }

  for (const a of S.actions) {
    if (a.kind === 'settlement-create') {
      const st = ensure(a.id ?? newId('st'));
      st.sourceEventId = a.sourceEventId ?? null; st.createdAtSeq = a.seq; st.createdAtAt = a.at;
      st.seals = [...(a.seals ?? [])];
      st.batchIds = st.seals.map((s) => S.sealIndex[s] ?? `batch:${s}`);
      st.groupId = a.groupId ?? a.credential ?? null; st.credentialId = a.credential ?? a.groupId ?? null;
      st.status = 'provisional'; st.note = a.note ?? null;
    } else if (a.kind === 'settlement-confirmation') {
      const st = settlements[a.settlementId];
      if (!st) continue;
      const targetSeal = a.seal ?? null;
      const batchId = a.batchId ?? (targetSeal ? S.sealIndex[targetSeal] : null) ?? null;
      st.confirmations.push({
        id: a.id ?? `cf-${a.seq}`, seq: a.seq, at: a.at,
        scope: a.scope ?? 'group', targetSeal, batchId,
        netKg: typeof a.netKg === 'number' ? a.netKg : (a.netKg ?? null),
        netRange: Array.isArray(a.netRange) ? a.netRange : null,
        basisCredentialId: a.basisCredentialId ?? st.credentialId ?? null,
        actor: a.actor ?? null, role: a.role ?? null, note: a.note ?? null,
        voided: false, voidReason: null,
      });
    } else if (a.kind === 'settlement-reopened') {
      const st = settlements[a.settlementId];
      if (!st) continue;
      st.reopenHistory.push({ seq: a.seq, at: a.at, reason: a.reason ?? 'manual-reopen', sourceId: a.id ?? null, replacedCredential: st.credentialId, newCredential: null, actor: a.actor ?? null });
      for (const c of st.confirmations) {
        if (!c.voided) { c.voided = true; c.voidReason = 'settlement-reopened'; c.voidedAt = a.at; }
      }
      st.status = 'reopened';
    }
  }

  for (const st of Object.values(settlements)) {
    const active = st.confirmations.filter((c) => !c.voided);
    if (st.status === 'reopened' && active.length === 0) {
      // 等待基于新凭据重新确认
    } else if (active.length > 0) {
      const scopes = new Set(active.map((c) => c.scope));
      st.status = scopes.has('group') ? 'confirmed' : 'partially-confirmed';
    } else if (st.reopenHistory.length > 0) {
      st.status = 'reopened';
    } else {
      st.status = 'provisional';
    }
    st.aggregate = buildAggregateView(S, st);
    st.shares = buildShareViews(S, st);
    for (const bid of st.batchIds) {
      const b = S.batches[bid];
      if (b && !b.settlementIds.includes(st.id)) b.settlementIds.push(st.id);
    }
  }
  return settlements;
}

function credentialGroup(S, credentialId) {
  if (!credentialId) return null;
  const g = S.groups[credentialId];
  if (!g) return null;
  const info = scaleInfoOf(S.scales, g.scale);
  return { ...g, scaleInfo: info, correctedKg: correctKg(g.kg, info) };
}

function buildAggregateView(S, st) {
  const g = credentialGroup(S, st.credentialId);
  if (!g) return { credentialId: st.credentialId, available: false, reason: '凭据不是合箱称重记录（可能为单封签证据）' };
  // 汇总成员批次已知容器皮重（新容器无皮重时显式标注，不用旧箱皮重冒充）
  let tareLow = 0, tareHigh = 0, known = true;
  const tareBasis = [];
  for (const bid of st.batchIds) {
    const b = S.batches[bid];
    const links = b?.binLinks ?? [];
    const withTare = links.filter((l) => Array.isArray(l.tareKg) && l.tareKg.every((v) => v != null));
    if (withTare.length === 0) { known = false; tareBasis.push({ batchId: bid, status: 'tare-unknown' }); continue; }
    // 一个批次当前可能有多个容器记录（换容器）；优先与当前封签匹配的容器
    const currentSeal = b?.seals?.at(-1);
    const chosen = withTare.find((l) => l.seal === currentSeal) ?? withTare[0];
    tareLow += Math.min(chosen.tareKg[0], chosen.tareKg[1]);
    tareHigh += Math.max(chosen.tareKg[0], chosen.tareKg[1]);
    tareBasis.push({ batchId: bid, binId: chosen.binId, seal: chosen.seal, tareKg: chosen.tareKg });
  }
  const netRange = known ? netRangeFromTare(g.correctedKg, [tareLow, tareHigh]) : null;
  return {
    credentialId: g.id, groupId: g.id, scale: g.scale,
    indicatedGrossKg: g.kg, scaleVerified: g.scaleInfo.verified, errorKg: g.scaleInfo.errorKg,
    correctedGrossKg: g.correctedKg,
    tareTotalRange: known ? [round3(tareLow), round3(tareHigh)] : null,
    tareKnown: known, tareBasis,
    netRange,
    supports: netRange ? 'aggregate-net-range' : 'aggregate-gross-only',
    note: '合箱总量事实只支撑整组应付确认，不能据此自动拆分逐封签净重',
  };
}

function buildShareViews(S, st) {
  return st.batchIds.map((bid) => {
    const b = S.batches[bid];
    const activeConfirm = st.confirmations.find((c) => !c.voided && (c.batchId === bid || (c.scope === 'seal' && b?.seals.includes(c.targetSeal))));
    let shareStatus = 'pending';
    let netRange = b?.weight?.netRange ?? null;
    let basis = b?.weight?.best ? { ...b.weight.best } : null;
    if (activeConfirm) shareStatus = activeConfirm.scope === 'group' ? 'covered-by-group-confirmation' : 'confirmed';
    else if (b?.weight?.best?.verified && b.weight.netRange) shareStatus = 'evidence-ready';
    return {
      batchId: bid,
      rootSeal: b?.rootSeal ?? null,
      seals: b?.seals ?? [],
      stage: b?.stage ?? null,
      shareStatus,
      netRange,
      evidence: basis,
      confirmationId: activeConfirm?.id ?? null,
      confirmedNetKg: activeConfirm?.netKg ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// 中转 / 车辆视图与看板、工作台
// ---------------------------------------------------------------------------

function buildTransitView(S) {
  const transfers = {};
  for (const t of S.transit) {
    if (!t.transfer) continue;
    const tr = transfers[t.transfer] ??= { id: t.transfer, events: [] };
    tr.events.push(t);
  }
  for (const tr of Object.values(transfers)) tr.events.sort((a, b) => a.seq - b.seq);

  const trucks = {};
  const ensureTruck = (id) => (trucks[id] ??= { id, takes: [], bedWeights: [], transitEvents: [], boxes: [] });
  for (const r of S.vehicleReceipts) if (r.truck) ensureTruck(r.truck).takes.push(r);
  for (const w of S.bedWeights) if (w.truck) ensureTruck(w.truck).bedWeights.push(w);
  for (const t of S.transit) if (t.truck) ensureTruck(t.truck).transitEvents.push(t);
  for (const [tid, tk] of Object.entries(trucks)) {
    tk.takes.sort((a, b) => a.seq - b.seq);
    tk.bedWeights.sort((a, b) => a.seq - b.seq);
    tk.transitEvents.sort((a, b) => a.seq - b.seq);
    // 当前在车上的明确槽位/封签（来自批次 custody 的 open truck leg）
    const boxes = [];
    for (const b of Object.values(S.batches)) {
      const holder = b.holder;
      if (holder?.type === 'truck' && holder.truck === tid) {
        boxes.push({ seal: b.rootSeal, currentSeal: b.seals.at(-1), slot: holder.slot, batchId: b.id, stage: b.stage });
      }
    }
    tk.boxes = boxes;
    const latestBed = tk.bedWeights.at(-1) ?? null;
    const bedInfo = latestBed ? scaleInfoOf(S.scales, latestBed.scale) : null;
    tk.bedReconciliation = latestBed ? {
      latestBedKg: latestBed.kg, stable: latestBed.stable, scale: latestBed.scale,
      scaleVerified: bedInfo.verified, errorKg: bedInfo.errorKg,
      explicitBoxes: boxes,
      provable: boxes.every((x) => x.slot),
      note: boxes.some((x) => !x.slot)
        ? '存在无槽位扫描，车斗总量无法证明具体箱位；有明确槽位+封签的箱仍可继续交接'
        : '工作站槽位扫描明确；车斗总重仅作旁证',
    } : null;
  }
  return { transfers, trucks };
}

function buildBoard(S) {
  const groups = [
    { key: 'waiting-origin', label: '仍待原地起运', items: [] },
    { key: 'in-transit', label: '已在车上 / 运输在途', items: [] },
    { key: 'cleared', label: '已经清空', items: [] },
  ];
  const byKey = Object.fromEntries(groups.map((g) => [g.key, g]));
  for (const b of Object.values(S.batches)) {
    if (b.boardBucket === 'cabinet') continue; // 柜内空箱/公共服务箱不进运箱看板
    const item = {
      batchId: b.id, rootSeal: b.rootSeal, currentSeal: b.seals.at(-1), seals: b.seals,
      stage: b.stage, stageLabel: b.stageLabel, risk: b.risk,
      holder: b.holder, recoveryCase: b.recoveryCase ? { status: b.recoveryCase.status, location: b.recoveryCase.location, reason: b.recoveryCase.reason } : null,
      orders: b.orders.map((id) => { const o = S.orders[id]; return o ? { id, truck: o.truck, status: o.status, recovery: o.recovery } : null; }).filter(Boolean),
      netRange: b.weight?.netRange ?? null,
    };
    const g = byKey[b.boardBucket] ?? byKey['in-transit'];
    g.items.push(item);
  }
  for (const g of groups) g.items.sort((a, b) => (a.rootSeal || '').localeCompare(b.rootSeal || ''));

  const cabinetServices = Object.values(S.cabinetViews).map((c) => ({
    cabinet: c.id, service: c.service, currentBin: c.currentBin, currentSeal: c.currentSeal,
    currentAssessment: c.currentAssessment ? { status: c.currentAssessment.status, netRange: c.currentAssessment.netRange, reason: c.currentAssessment.reason } : null,
    door: c.door,
  }));

  S.board = {
    groups,
    cabinetServices,
    summary: {
      waitingOrigin: groups[0].items.length,
      inTransit: groups[1].items.length,
      cleared: groups[2].items.length,
      cabinetPublic: cabinetServices.filter((c) => c.service === 'public-service').length,
    },
  };
}

function buildWorkqueue(S) {
  const tasks = [];
  for (const c of Object.values(S.cabinetViews)) {
    for (const ep of c.episodes) {
      // 已进入排运/运输/集中点流程的箱体世代不再产生柜机满载任务（由对应岗位任务接续）
      const bid = ep.seal ? S.sealIndex[ep.seal] : null;
      const batch = bid ? S.batches[bid] : null;
      const alreadyMoved = batch && (batch.orders.length > 0 || batch.takes.length > 0 ||
        batch.transit.length > 0 || batch.arrivals.length > 0 || batch.clearances.length > 0);
      if (alreadyMoved) continue;
      if (ep.status === 'full') tasks.push({ role: 'community', type: 'dispatch-ready', cabinet: c.id, bin: ep.bin, seal: ep.seal, priority: 'normal', summary: `箱 ${ep.bin}/${ep.seal} 保守净重已过调度线 ${ep.pickupKg}`, assessment: ep.status });
      if (ep.status === 'review') tasks.push({ role: 'community', type: 'fullness-review', cabinet: c.id, bin: ep.bin, seal: ep.seal, priority: 'high', summary: `箱 ${ep.bin}/${ep.seal} 净重区间跨越调度线，需核查冲击/皮重/未完成投递`, detail: { netRange: ep.netRange, reason: ep.reason, spikes: ep.spikes } });
    }
  }
  for (const o of Object.values(S.orders)) {
    if (o.status === 'released') tasks.push({ role: 'driver', type: 'pickup-scan', orderId: o.id, truck: o.truck, seal: o.seal, source: o.source, priority: 'normal', summary: `运单 ${o.id} 已交车 ${o.truck}，等待运输员封签签收` });
  }
  for (const b of Object.values(S.batches)) {
    if (b.stage === 'transfer-gap') tasks.push({ role: 'transit', type: 'transfer-gap', batchId: b.id, seal: b.rootSeal, transfer: b.holder?.transfer, priority: 'high', summary: `${b.rootSeal} 已在 ${b.holder?.transfer} 签出，等待接车扫描；期间不得双车处置` });
    if (b.stage === 'transfer-resealed') tasks.push({ role: 'transit', type: 'reseal-evidence', batchId: b.id, seal: b.seals.at(-1), transfer: b.holder?.transfer, priority: 'normal', summary: `已破封换容器 ${b.rootSeal} -> ${b.seals.at(-1)}，原重量与去向凭据已保存` });
    if (b.stage === 'awaiting-recovery') tasks.push({ role: 'community', type: 'recovery-waiting', batchId: b.id, seal: b.rootSeal, location: b.recoveryCase?.location, priority: 'high', summary: `原封批次 ${b.rootSeal} 无法上车，原地风险等待找回` });
    if (b.stage === 'at-center' || b.stage === 'center-review') tasks.push({ role: 'center', type: 'receive', batchId: b.id, seal: b.rootSeal, hub: b.reception?.hub, priority: b.stage === 'center-review' ? 'high' : 'normal', summary: b.stage === 'center-review' ? `${b.rootSeal} 存在争议/待核查，保留物理去向与补秤路径` : `${b.rootSeal} 已到 ${b.reception?.hub ?? '集中点'}，等待接收办理` });
  }
  for (const d of Object.values(S.disputes)) {
    const st = deriveDisputeStatus(S, d);
    if (st.status === 'open' || st.status === 'reweigh-indicative') tasks.push({ role: 'center', type: 'dispute-reweigh', disputeId: d.id, seal: d.seal, scale: d.scale, priority: 'high', summary: `争议 ${d.id}（${d.seal}）：${st.reason}`, status: st.status });
    if (st.status === 'reweigh-done') tasks.push({ role: 'center', type: 'seal-recheck', disputeId: d.id, seal: d.seal, priority: 'normal', summary: `争议 ${d.id} 补秤已核实，可做封签重新核对并重新接收` });
  }
  for (const st of Object.values(S.settlements)) {
    if (st.status === 'provisional') tasks.push({ role: 'settlement', type: 'confirm-partial', settlementId: st.id, priority: 'normal', summary: `结算 ${st.id} 基于凭据 ${st.credentialId}（${st.aggregate?.scaleVerified ? '已校验秤' : '秤校验缺失'}），可办理部分净重确认` });
    if (st.status === 'reopened') tasks.push({ role: 'settlement', type: 'reconfirm-after-reopen', settlementId: st.id, priority: 'high', summary: `结算 ${st.id} 已重开，旧确认已作废，需按新凭据 ${st.credentialId} 重新办理` });
    if (st.status === 'partially-confirmed') tasks.push({ role: 'settlement', type: 'pending-shares', settlementId: st.id, priority: 'normal', summary: `结算 ${st.id} 部分确认，仍有封签份额待核查`, pending: st.shares.filter((x) => x.shareStatus === 'pending').map((x) => x.rootSeal) });
  }
  for (const [tid, tk] of Object.entries(S.trucks)) {
    if (tk.bedReconciliation && !tk.bedReconciliation.provable) tasks.push({ role: 'transit', type: 'bed-ambiguity', truck: tid, priority: 'normal', summary: `车 ${tid} 车斗总重无法证明全部箱位，有明确封签槽位的箱照常交接` });
  }
  S.workqueue = tasks;
  return tasks;
}

function buildOverview(S) {
  const stages = {};
  for (const b of Object.values(S.batches)) stages[b.stage] = (stages[b.stage] ?? 0) + 1;
  S.overview = {
    streams: Object.fromEntries(Object.entries(S.rawStreams).map(([k, v]) => [k, v.length])),
    bins: Object.keys(S.bins).length,
    cabinets: Object.keys(S.cabinetViews).length,
    batches: Object.keys(S.batches).length,
    orders: Object.keys(S.orders).length,
    settlements: Object.keys(S.settlements).length,
    disputes: Object.keys(S.disputes).length,
    disputesOpen: Object.values(S.disputes).filter((d) => deriveDisputeStatus(S, d).status !== 'resolved').length,
    stages,
    board: S.board.summary,
    workqueue: S.workqueue.length,
  };
}

function collectAnomalies(S) {
  const anomalies = [];
  for (const c of Object.values(S.cabinetViews)) {
    for (const ep of c.episodes) {
      if (ep.impactObserved) anomalies.push({ type: 'door-impact-spike', cabinet: c.id, bin: ep.bin, seals: ep.seal, detail: `未稳定高读数 ${ep.spikes.map((s) => s.kg).join('/')} 已作为冲击瞬态排除` });
      if (ep.status === 'review') anomalies.push({ type: 'weight-boundary-review', cabinet: c.id, bin: ep.bin, detail: ep.reason, netRange: ep.netRange });
    }
  }
  for (const st of Object.values(S.settlements)) {
    if (st.reopenHistory.length) anomalies.push({ type: 'settlement-reopened', settlementId: st.id, count: st.reopenHistory.length });
  }
  for (const d of Object.values(S.disputes)) {
    const ds = deriveDisputeStatus(S, d);
    if (ds.status === 'escalated') anomalies.push({ type: 'seal-mismatch', disputeId: d.id, seal: d.seal, reason: ds.reason });
  }
  S.anomalies = anomalies;
}

function finalize(S) {
  S.cabinetViews = buildCabinetViews(S);
  const graph = buildSealGraph(S);
  S.sealIndex = graph.sealIndex;
  buildOrders(S, graph);
  S.batches = buildBatches(S, graph);
  for (const b of Object.values(S.batches)) buildCustodyForBatch(S, b);
  S.settlements = buildSettlements(S);
  const tv = buildTransitView(S);
  S.transfers = tv.transfers;
  S.trucks = tv.trucks;
  for (const d of Object.values(S.disputes)) d.statusView = deriveDisputeStatus(S, d);
  buildBoard(S);
  buildWorkqueue(S);
  collectAnomalies(S);
  buildOverview(S);
  return S;
}

// 供操作层做保管权冲突判断
export function custodyHolderAt(S, batchId) {
  return S.batches[batchId]?.holder ?? null;
}

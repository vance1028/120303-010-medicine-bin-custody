// 人工办理操作层：所有操作先做业务校验，再把规范事实写入同一账本，
// 状态统一由 domain.projectJournal 重放得出。HTTP 与 CLI/测试共用。

import { readFile } from 'node:fs/promises';
import { DomainError, newId } from './domain.mjs';

const ACTOR_META = (input = {}) => ({ source: 'api', actor: input.actor ?? null, role: input.role ?? null });

function batchOfSeal(S, sealOrBatchId) {
  if (!sealOrBatchId) throw new DomainError(400, 'SEAL_REQUIRED', '需要封签号 seal');
  if (typeof sealOrBatchId === 'string' && sealOrBatchId.startsWith('batch:')) {
    const b = S.batches[sealOrBatchId];
    if (!b) throw new DomainError(404, 'BATCH_NOT_FOUND', `批次 ${sealOrBatchId} 不存在`);
    return b;
  }
  const bid = S.sealIndex[sealOrBatchId];
  const b = bid ? S.batches[bid] : null;
  if (!b) throw new DomainError(404, 'SEAL_NOT_FOUND', `封签 ${sealOrBatchId} 尚未在任何来件中出现`);
  return b;
}

function originalSigning(S, b) {
  const orders = b.orders.map((id) => S.orders[id]).filter(Boolean);
  const released = orders.find((o) => o.released) ?? orders[0] ?? null;
  const take = released?.take ?? b.takes.at(-1) ?? null;
  return {
    batchId: b.id,
    rootSeal: b.rootSeal,
    sealChain: b.sealChain,
    manifest: released ? {
      orderId: released.id, seal: released.seal, source: released.source, truck: released.truck,
      status: released.status, releasedAt: released.releasedAt, recovery: released.recovery,
    } : null,
    driverTake: take ? {
      receiptId: take.receiptId ?? take.id ?? null, truck: take.truck ?? null,
      at: take.at ?? null, action: take.action ?? 'take',
    } : null,
    allVehicleReceipts: b.takes.map((r) => ({ id: r.id, truck: r.truck, seal: r.seal, action: r.action, at: r.at })),
  };
}

function clearingSummary(S, b) {
  return b.settlementIds.map((id) => {
    const st = S.settlements[id];
    if (!st) return null;
    return {
      settlementId: st.id, status: st.status, credentialId: st.credentialId,
      aggregateNetRange: st.aggregate?.netRange ?? null,
      scaleVerified: st.aggregate?.scaleVerified ?? null,
      activeConfirmations: st.confirmations.filter((c) => !c.voided).map((c) => ({
        id: c.id, scope: c.scope, targetSeal: c.targetSeal, netKg: c.netKg,
        netRange: c.netRange, basisCredentialId: c.basisCredentialId, actor: c.actor, role: c.role, at: c.at,
      })),
      reopenCount: st.reopenHistory.length,
    };
  }).filter(Boolean);
}

// ---------------------------------------------------------------------------
// 箱柜 / 排车
// ---------------------------------------------------------------------------

export function assessCabinet(store, cabinet) {
  const S = store.snapshot();
  const view = S.cabinetViews[cabinet];
  if (!view) throw new DomainError(404, 'CABINET_NOT_FOUND', `未知柜机 ${cabinet}（尚无该柜机来件）`);
  return { cabinet: view };
}

export function createDispatchOrder(store, input = {}) {
  const S = store.snapshot();
  const meta = ACTOR_META(input);
  const release = input.release !== false;
  let { seal, cabinet, bin } = input;

  if (!seal && cabinet) {
    const cv = S.cabinetViews[cabinet];
    if (!cv) throw new DomainError(404, 'CABINET_NOT_FOUND', `未知柜机 ${cabinet}`);
    bin = bin ?? cv.currentBin;
    if (!bin) throw new DomainError(409, 'NO_BIN_PRESENT', `柜机 ${cabinet} 当前没有到位箱体`);
    seal = S.bins[bin]?.seal ?? cv.currentSeal;
    // 显式指定 bin 时取该箱体世代自己的判定（可能是已被替换的旧箱）；
    // 未指定 bin 时才用当前在位世代。
    const ep = cv.episodes.find((e) => e.bin === bin) ?? cv.currentAssessment;
    if (ep && ep.status !== 'full' && !input.force) {
      const code = ep.status === 'review' ? 'FULLNESS_REVIEW_REQUIRED' : 'NOT_FULL';
      throw new DomainError(422, code,
        `当前箱体 ${bin}/${seal} 满载判定为「${ep.status}」：${ep.reason ?? '未达满载'}。请先核查读数，或由值班人员带 force=true 并填写 note 确认排单。`,
        { assessment: ep });
    }
  }
  if (!seal) throw new DomainError(400, 'SEAL_REQUIRED', '需要 seal，或提供 cabinet 以定位当前在位箱体');
  if (!input.truck) throw new DomainError(400, 'TRUCK_REQUIRED', '排取运单需要车辆号 truck');

  const bid = S.sealIndex[seal] ?? `batch:${seal}`;
  const batch = S.batches[bid];
  const active = batch
    ? batch.orders.map((id) => S.orders[id]).filter((o) => o && ['planned', 'released', 'taken'].includes(o.status))
    : [];
  if (active.length > 0) {
    const o = active[0];
    throw new DomainError(409, 'BATCH_ALREADY_DISPATCHED',
      `封签 ${seal} 的批次已有进行中运单 ${o.id}（车辆 ${o.truck ?? '?'}，状态 ${o.status}）；该批次不能又发给另一辆车。`,
      { existingOrder: o });
  }
  const orderId = input.orderId ?? newId('ORD');
  if (S.orders[orderId]) throw new DomainError(409, 'ORDER_EXISTS', `运单号 ${orderId} 已存在`);

  store.append('actions', {
    id: newId('act'), kind: 'order-created', orderId, seal, batchId: bid,
    cabinet: cabinet ?? null, bin: bin ?? null, truck: input.truck,
    note: input.note ?? null, force: input.force === true, release,
  }, meta);

  if (release) {
    store.append('manifest', {
      id: orderId, seal, source: cabinet ?? input.source ?? null,
      truck: input.truck, kind: 'released', note: input.note ?? null,
    }, meta);
  }

  const S2 = store.snapshot();
  return {
    ok: true,
    order: S2.orders[orderId],
    batch: S2.batches[bid] ?? null,
    assessment: cabinet ? S2.cabinetViews[cabinet]?.currentAssessment ?? null : null,
    message: release ? '满载取运单已发放给车辆，批次封签已锁定' : '运单已创建为 planned，可随后发放',
  };
}

export function releaseOrder(store, orderId, input = {}) {
  const S = store.snapshot();
  const o = S.orders[orderId];
  if (!o) throw new DomainError(404, 'ORDER_NOT_FOUND', `运单 ${orderId} 不存在`);
  if (o.status === 'cancelled') throw new DomainError(409, 'ORDER_CANCELLED', `运单 ${orderId} 已取消，不能发放`);
  const meta = ACTOR_META(input);
  if (!o.manifestId) {
    store.append('manifest', { id: orderId, seal: o.seal, source: o.source, truck: o.truck, kind: 'released', note: input.note ?? null }, meta);
  }
  const S2 = store.snapshot();
  return { ok: true, order: S2.orders[orderId], message: '运单已交给车辆（manifest released 事实已入账）' };
}

export function cancelOrder(store, orderId, input = {}) {
  const S = store.snapshot();
  const o = S.orders[orderId];
  if (!o) throw new DomainError(404, 'ORDER_NOT_FOUND', `运单 ${orderId} 不存在`);
  if (o.status === 'taken') {
    throw new DomainError(409, 'ORDER_ALREADY_LOADED',
      `运单 ${orderId} 的封签 ${o.seal} 已由司机签收上车，不能按「预定取货前无法上车」取消；请走中转/异常路径。`,
      { take: o.take });
  }
  if (o.status === 'cancelled') {
    const S2 = store.snapshot();
    return { ok: true, duplicate: true, order: S2.orders[orderId], recoveryCase: S2.batches[o.batchId]?.recoveryCase ?? null };
  }
  const reason = input.reason ?? '现场在预定取货前确认原箱无法上车';
  store.append('actions', {
    id: newId('act'), kind: 'order-cancelled', orderId, seal: o.seal, batchId: o.batchId, reason,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  const b = S2.batches[o.batchId];
  return {
    ok: true,
    order: S2.orders[orderId],
    recoveryCase: b?.recoveryCase ?? null,
    cabinet: o.source ? S2.cabinetViews[o.source] ?? null : null,
    message: '运单已取消：替换空箱恢复公共服务，原封批次按原位置与风险状态等待找回',
  };
}

export function dispatchRecovery(store, input = {}) {
  const S = store.snapshot();
  let cancelledOrder = null;
  let b = null;
  if (input.cancelledOrderId || input.orderId) {
    const id = input.cancelledOrderId ?? input.orderId;
    cancelledOrder = S.orders[id];
    if (!cancelledOrder) throw new DomainError(404, 'ORDER_NOT_FOUND', `取消的运单 ${id} 不存在`);
    b = S.batches[cancelledOrder.batchId];
  } else {
    b = Object.values(S.batches).find((x) => x.recoveryCase?.status === 'waiting-recovery' &&
      (!input.seal || x.rootSeal === input.seal || x.seals.includes(input.seal)));
    if (!b) throw new DomainError(404, 'NO_RECOVERY_CASE', '没有等待找回的原封批次');
    cancelledOrder = S.orders[b.recoveryCase.cancelledOrderId];
  }
  if (!b || !cancelledOrder) throw new DomainError(404, 'RECOVERY_NOT_FOUND', '找回案例不存在');
  if (!input.truck) throw new DomainError(400, 'TRUCK_REQUIRED', '找回排车需要车辆号 truck');

  const active = b.orders.map((id) => S.orders[id]).filter((o) => o && ['planned', 'released', 'taken'].includes(o.status));
  if (active.length) throw new DomainError(409, 'BATCH_ALREADY_DISPATCHED', `批次 ${b.rootSeal} 已有进行中运单 ${active[0].id}`);

  const orderId = input.orderId ?? newId('REC');
  const source = cancelledOrder.source ?? b.recoveryCase?.location?.cabinet ?? null;
  const seal = b.rootSeal; // 原封批次仍用原封签，保持实物与风险位置可追溯
  const meta = ACTOR_META(input);
  store.append('actions', {
    id: newId('act'), kind: 'recovery-created', orderId, seal, batchId: b.id,
    cabinet: source, truck: input.truck, recoveryOf: cancelledOrder.id, note: input.note ?? '找回批次重新排车',
    release: true,
  }, meta);
  store.append('manifest', {
    id: orderId, seal, source, truck: input.truck, kind: 'released',
    recovery: true, recoveryOf: cancelledOrder.id, note: input.note ?? '原位置风险批次找回运输',
  }, meta);
  const S2 = store.snapshot();
  return { ok: true, order: S2.orders[orderId], batch: S2.batches[b.id], message: '找回运单已发放，原封批次重新进入起运流程' };
}

// ---------------------------------------------------------------------------
// 运输员 / 中转
// ---------------------------------------------------------------------------

export function recordVehicleReceipt(store, input = {}) {
  if (!input.truck || !input.seal) throw new DomainError(400, 'FIELDS_REQUIRED', '需要 truck 与 seal');
  const id = input.id ?? newId('v');
  const result = store.append('vehicleReceipts', { id, truck: input.truck, seal: input.seal, action: input.action ?? 'take' }, ACTOR_META(input));
  const S2 = store.snapshot();
  const bid = S2.sealIndex[input.seal] ?? `batch:${input.seal}`;
  const linkedOrder = Object.values(S2.orders).find((o) => o.batchId === bid && o.status === 'taken') ?? null;
  return { ok: true, duplicate: result.duplicate, receipt: S2.vehicleReceipts.find((r) => r.id === id) ?? null, order: linkedOrder };
}

export function transitHandover(store, input = {}) {
  const S = store.snapshot();
  const kind = input.kind;
  if (!['exit', 'enter'].includes(kind)) throw new DomainError(400, 'BAD_KIND', '中转交接 kind 须为 exit 或 enter（破封换容器请用 /transit/reseal）');
  if (!input.seal || !input.transfer) throw new DomainError(400, 'FIELDS_REQUIRED', '需要 seal 与 transfer 中转场');
  const b = batchOfSeal(S, input.seal);
  const holder = b.holder ?? { type: 'unknown' };

  if (kind === 'exit' && holder.type === 'truck' && input.truck && holder.truck !== input.truck) {
    throw new DomainError(409, 'CUSTODY_CONFLICT',
      `封签 ${b.rootSeal} 当前保管权在车辆 ${holder.truck}（槽位 ${holder.slot ?? '?'}），不能由 ${input.truck} 签出；同一箱不能被两车同时处置。`,
      { currentHolder: holder });
  }
  if (kind === 'enter' && holder.type === 'truck') {
    throw new DomainError(409, 'CUSTODY_CONFLICT',
      `封签 ${b.rootSeal} 仍在车辆 ${holder.truck} 上（槽位 ${holder.slot ?? '?'}）；中转签出与接车扫描之间的空档由中转场持有，须先有 exit 才能由 ${input.truck} 接入。`,
      { currentHolder: holder });
  }

  const id = input.id ?? newId('tr');
  const result = store.append('transitWire', {
    id, kind, truck: input.truck ?? null, slot: input.slot ?? null,
    seal: input.seal, transfer: input.transfer,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, duplicate: result.duplicate, event: S2.transit.find((t) => t.id === id) ?? null, batch: S2.batches[b.id] };
}

export function resealBox(store, input = {}) {
  const S = store.snapshot();
  const { transfer, prior, seal: newSeal } = input;
  if (!transfer || !prior || !newSeal) throw new DomainError(400, 'FIELDS_REQUIRED', '破封换容器需要 transfer、prior（原封签）、seal（新封签）');
  const b = batchOfSeal(S, prior);
  if (S.sealIndex[newSeal] && S.sealIndex[newSeal] !== b.id) {
    throw new DomainError(409, 'SEAL_ALREADY_USED', `新封签 ${newSeal} 已指向另一个批次`);
  }
  const meta = ACTOR_META(input);
  if (input.newBinId && Array.isArray(input.tareKg) && input.tareKg.length === 2) {
    store.append('bins', { id: input.newBinId, seal: newSeal, tareKg: input.tareKg.map(Number) }, meta);
  }
  const id = input.id ?? newId('tr');
  store.append('transitWire', { id, kind: 'reseal', seal: newSeal, prior, transfer }, meta);
  const S2 = store.snapshot();
  const b2 = S2.batches[b.id];
  return {
    ok: true,
    event: S2.transit.find((t) => t.id === id) ?? null,
    batch: b2,
    originalEvidence: {
      priorSeal: prior,
      transfer,
      exitFacts: b2.transit.filter((t) => t.kind === 'exit' && t.transfer === transfer && (t.seal === prior || t.prior === prior)),
      weightFacts: b2.weighings.map((w) => ({ seal: w.seal, scale: w.scale, kg: w.kg, correctedKg: w.correctedKg, verified: w.scaleInfo.verified, netRange: w.netRange, seq: w.seq })),
      note: '破封后的原重量与去向凭据已随批次保存；新封签指向同一批实物，净重不重复累计',
    },
    message: '已登记现场破封换容器：新封签与原批次谱系关联，原重量/去向凭据保留',
  };
}

export function submitBedWeight(store, input = {}) {
  if (!input.truck || input.kg == null) throw new DomainError(400, 'FIELDS_REQUIRED', '车载称车斗总重需要 truck 与 kg');
  const id = input.id ?? newId('bw');
  store.append('vehicleScales', { id, truck: input.truck, kg: Number(input.kg), stable: input.stable !== false, scale: input.scale ?? null }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, bedReconciliation: S2.trucks[input.truck]?.bedReconciliation ?? null };
}

export function submitWeight(store, input = {}) {
  if (!input.seal || !input.scale || input.kg == null) throw new DomainError(400, 'FIELDS_REQUIRED', '称台来件需要 seal、scale、kg');
  const id = input.id ?? newId('w');
  store.append('weighing', { id, seal: input.seal, scale: input.scale, kg: Number(input.kg), stable: input.stable !== false }, ACTOR_META(input));
  const S2 = store.snapshot();
  const bid = S2.sealIndex[input.seal] ?? `batch:${input.seal}`;
  return { ok: true, reading: S2.weighings.find((w) => w.id === id) ?? null, batch: S2.batches[bid] ?? null };
}

export function submitScaleCheck(store, input = {}) {
  if (!input.id) throw new DomainError(400, 'FIELDS_REQUIRED', '校验记录需要秤 id');
  const errorKg = input.errorKg === null || input.errorKg === undefined ? null : Number(input.errorKg);
  store.append('scaleChecks', { id: input.id, errorKg }, ACTOR_META(input));
  return { ok: true, scale: store.snapshot().scales[input.id] };
}

// ---------------------------------------------------------------------------
// 箱柜终端办理
// ---------------------------------------------------------------------------

export function cabinetDoor(store, cabinet, input = {}) {
  if (!cabinet) throw new DomainError(400, 'CABINET_REQUIRED', '需要柜机编号');
  const state = input.state ?? (input.open ? 'open' : 'close');
  const kind = state === 'open' || state === 'opened' ? 'door-open' : 'door-close';
  const id = input.id ?? newId('door');
  store.append('cabinetLogs', { id, cabinet, pos: Number.isInteger(input.pos) ? input.pos : null, kind }, ACTOR_META(input));
  return { ok: true, cabinet: store.snapshot().cabinetViews[cabinet] ?? null };
}

export function replaceBin(store, cabinet, input = {}) {
  if (!cabinet || !input.bin) throw new DomainError(400, 'FIELDS_REQUIRED', '换箱需要 cabinet 与新箱体 bin');
  const meta = ACTOR_META(input);
  if (input.seal && Array.isArray(input.tareKg) && input.tareKg.length === 2) {
    store.append('bins', { id: input.bin, seal: input.seal, tareKg: input.tareKg.map(Number) }, meta);
  }
  const id = input.id ?? newId('pres');
  store.append('cabinetLogs', { id, cabinet, pos: Number.isInteger(input.pos) ? input.pos : null, kind: 'present', bin: input.bin }, meta);
  const S2 = store.snapshot();
  return { ok: true, cabinet: S2.cabinetViews[cabinet] ?? null, message: '空箱到位，柜机恢复公共投递服务；旧箱世代的迟到重量按设备时序归属，不会判到新箱' };
}

// ---------------------------------------------------------------------------
// 集中点接收 / 争议 / 补秤
// ---------------------------------------------------------------------------

export function createArrival(store, input = {}) {
  if (!input.seal) throw new DomainError(400, 'SEAL_REQUIRED', '到件需要 seal');
  const id = input.id ?? newId('arr');
  store.append('arrival', { id, seal: input.seal, hub: input.hub ?? null }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, arrival: S2.arrivals.find((a) => a.id === id) ?? null };
}

export function createDispute(store, input = {}) {
  if (!input.seal) throw new DomainError(400, 'SEAL_REQUIRED', '争议需要 seal');
  const id = input.id ?? newId('w');
  store.append('disputes', { id, seal: input.seal, action: input.action ?? 'reweigh', scale: input.scale ?? null, note: input.note ?? null }, ACTOR_META(input));
  return { ok: true, dispute: store.snapshot().disputes[id] };
}

export function submitReweigh(store, disputeId, input = {}) {
  const S = store.snapshot();
  const d = S.disputes[disputeId];
  if (!d) throw new DomainError(404, 'DISPUTE_NOT_FOUND', `补秤办理 ${disputeId} 不存在`);
  if (input.kg == null || !Number.isFinite(Number(input.kg))) throw new DomainError(400, 'KG_REQUIRED', '补秤读数需要 kg');
  const scale = input.scale ?? d.scale;
  if (!scale) throw new DomainError(400, 'SCALE_REQUIRED', '需要补秤秤号 scale（或争议单已指定）');
  const readingId = input.readingId ?? newId('w');
  store.append('weighing', {
    id: readingId, seal: d.seal, scale, kg: Number(input.kg), stable: input.stable !== false,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  return {
    ok: true,
    reading: S2.weighings.find((w) => w.id === readingId) ?? null,
    dispute: S2.disputes[disputeId],
    batch: S2.batches[S2.sealIndex[d.seal] ?? `batch:${d.seal}`] ?? null,
    message: '独立秤读数已入账并关联争议；若该秤有校验记录，争议转为补秤已核实，可继续封签核对与重新接收',
  };
}

export function recheckSeal(store, disputeId, input = {}) {
  const S = store.snapshot();
  const d = S.disputes[disputeId];
  if (!d) throw new DomainError(404, 'DISPUTE_NOT_FOUND', `争议 ${disputeId} 不存在`);
  const result = input.result === 'mismatch' ? 'mismatch' : 'ok';
  const meta = ACTOR_META(input);
  const checkId = input.checkId ?? newId('sc');
  store.append('sealChecks', { id: checkId, seal: d.seal, disputeId, result, note: input.note ?? null }, meta);
  store.append('actions', { id: newId('act'), kind: 'dispute-resolution', disputeId, seal: d.seal, result, note: input.note ?? null }, meta);
  const S2 = store.snapshot();
  return { ok: true, dispute: S2.disputes[disputeId], message: result === 'ok' ? '封签重新核对一致，争议可关闭并重新办理接收' : '封签不一致，批次升级保留追责与物理去向' };
}

export function receiveBox(store, input = {}) {
  const S = store.snapshot();
  const b = batchOfSeal(S, input.seal ?? input.batchId);
  const hub = input.hub ?? b.reception?.hub ?? b.arrivals.at(-1)?.hub;
  if (!hub && input.requireHub !== false) throw new DomainError(400, 'HUB_REQUIRED', '接收需要集中点 hub（到件记录或请求中提供）');
  let decision = input.decision;
  if (!['accepted', 'review', 'disputed'].includes(decision)) {
    decision = b.reception?.unresolvedDisputeIds?.length ? 'review' : 'accepted';
  }
  const id = input.id ?? newId('rcv');
  store.append('actions', {
    id, kind: 'reception-decision', seal: input.seal ?? b.rootSeal, batchId: b.id,
    hub: hub ?? null, decision, note: input.note ?? null, reprocess: input.reprocess === true,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  const b2 = S2.batches[b.id];
  return {
    ok: true,
    reception: b2.reception,
    originalSigning: originalSigning(S2, b2),
    currentClearing: clearingSummary(S2, b2),
    batch: b2,
    message: decision === 'accepted' ? '证据充分的封箱已办理接收' : '争议箱已登记物理去向并保留补秤/核对路径',
  };
}

export function reprocessReception(store, seal, input = {}) {
  return receiveBox(store, { ...input, seal, reprocess: true });
}

export function clearBox(store, input = {}) {
  const S = store.snapshot();
  const b = batchOfSeal(S, input.seal ?? input.batchId);
  const id = input.id ?? newId('cl');
  store.append('actions', { id, kind: 'clearance', seal: input.seal ?? b.rootSeal, batchId: b.id, note: input.note ?? null }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, batch: S2.batches[b.id], message: '集中点已清空该箱，下一次排车看板归入「已经清空」' };
}

// ---------------------------------------------------------------------------
// 中心结算
// ---------------------------------------------------------------------------

export function createSettlement(store, input = {}) {
  if (!Array.isArray(input.seals) || input.seals.length === 0) throw new DomainError(400, 'SEALS_REQUIRED', '结算单需要 seals 数组');
  const id = input.id ?? newId('ST');
  store.append('actions', {
    id, kind: 'settlement-create', seals: input.seals,
    groupId: input.group ?? null, credential: input.credential ?? input.group ?? null,
    hub: input.hub ?? null, note: input.note ?? null,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, settlement: S2.settlements[id] ?? null };
}

export function confirmSettlement(store, settlementId, input = {}) {
  const S = store.snapshot();
  const st = S.settlements[settlementId];
  if (!st) throw new DomainError(404, 'SETTLEMENT_NOT_FOUND', `结算单 ${settlementId} 不存在`);
  const scope = ['group', 'batch', 'seal'].includes(input.scope) ? input.scope : 'group';
  let targetSeal = input.seal ?? null;
  let batchId = input.batchId ?? null;
  if (scope === 'seal') {
    if (!targetSeal) throw new DomainError(400, 'SEAL_REQUIRED', '按封签确认需要 seal');
    batchId = S.sealIndex[targetSeal] ?? null;
    if (!st.seals.includes(targetSeal) && !(st.batchIds.includes(batchId))) {
      throw new DomainError(409, 'SCOPE_NOT_MEMBER', `封签 ${targetSeal} 不属于结算 ${settlementId}`);
    }
  } else if (scope === 'batch' && input.batchId) {
    if (!st.batchIds.includes(input.batchId)) throw new DomainError(409, 'SCOPE_NOT_MEMBER', '批次不属于该结算单');
    batchId = input.batchId;
  }
  const netKg = input.netKg === null || input.netKg === undefined || input.netKg === '' ? null : Number(input.netKg);
  if (netKg !== null && !Number.isFinite(netKg)) throw new DomainError(400, 'BAD_NET_KG', 'netKg 须为数字');

  store.append('actions', {
    id: newId('cf'), kind: 'settlement-confirmation', settlementId, scope,
    seal: targetSeal, batchId, netKg,
    basisCredentialId: input.basisCredentialId ?? st.credentialId ?? null,
    note: input.note ?? null,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, settlement: S2.settlements[settlementId], message: '净重确认已入账（允许一张收货单分次、分封签办理）' };
}

export function reopenSettlement(store, settlementId, input = {}) {
  const S = store.snapshot();
  const st = S.settlements[settlementId];
  if (!st) throw new DomainError(404, 'SETTLEMENT_NOT_FOUND', `结算单 ${settlementId} 不存在`);
  store.append('actions', {
    id: newId('act'), kind: 'settlement-reopened', settlementId,
    reason: input.reason ?? '发现称重凭据所依赖的秤缺设备校验，重开只依赖该重量的结算',
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, settlement: S2.settlements[settlementId], message: '结算已实际重开：依赖旧凭据的确认全部作废，可按新凭据重新确认' };
}

export function correctSettlementCredential(store, settlementId, input = {}) {
  const S = store.snapshot();
  const st = S.settlements[settlementId];
  if (!st) throw new DomainError(404, 'SETTLEMENT_NOT_FOUND', `结算单 ${settlementId} 不存在`);
  if (!input.group) throw new DomainError(400, 'GROUP_REQUIRED', '复核凭据需要新的 weighGroups id（group）');
  const oldGroup = st.credentialId;
  const id = input.id ?? newId('s');
  store.append('settleWire', {
    id, kind: 'weigh-correct', replaces: input.replaces ?? oldGroup, group: input.group,
    note: input.note ?? null,
  }, ACTOR_META(input));
  const S2 = store.snapshot();
  return { ok: true, settlement: S2.settlements[settlementId], message: `已收到复核凭据 ${input.group} 替换 ${oldGroup}，相关结算自动重开` };
}

// ---------------------------------------------------------------------------
// 资料导入 / 重置
// ---------------------------------------------------------------------------

export async function loadInputsFile(store, file, meta = {}) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  const loaded = {};
  let total = 0;
  for (const [stream, records] of Object.entries(data)) {
    if (!Array.isArray(records)) continue;
    let count = 0;
    for (const record of records) {
      const r = store.append(stream, record, { source: 'admin-inputs', ...meta });
      if (!r.duplicate) count += 1;
    }
    loaded[stream] = { records: records.length, accepted: count };
    total += count;
  }
  return { ok: true, file, loaded, total };
}

export function resetStore(store) {
  store.reset();
  return { ok: true, reset: true };
}

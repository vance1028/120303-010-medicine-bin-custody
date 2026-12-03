import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/domain.mjs';
import { createApp } from '../src/http.mjs';
import { TerminalManager } from '../src/terminal.mjs';
import { send } from '../tools/device-feed.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const INPUTS = fileURLToPath(new URL('../inputs.json', import.meta.url));
const SERVER = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const PEER = fileURLToPath(new URL('../tools/fixture-peer.mjs', import.meta.url));
const input = JSON.parse(await readFile(INPUTS, 'utf8'));
const STREAMS = Object.keys(input).filter((k) => Array.isArray(input[k]));

async function startHarness(t, { terminalManager = null } = {}) {
  const store = createStore();
  const app = createApp(store, { terminalManager, inputsFile: INPUTS });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { store, server, base };
}

async function call(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

const post = (base, path, body) => call(base, 'POST', path, body ?? {});
const get = (base, path) => call(base, 'GET', path);

test('资料全量经 device-feed 按流送达：满载判定、迟到重量归属、谱系、中转、结算重开全部成立', async (t) => {
  const { store, base } = await startHarness(t);
  for (const stream of STREAMS) {
    await send(INPUTS, stream, `${base}/packets`);
  }
  const S = store.snapshot();
  assert.equal(S.entryCount, 32, '32 条资料记录全部入账');

  // 箱柜满载判定
  const mu = S.cabinetViews.mu;
  assert.equal(mu.currentBin, 'c2', '替换后当前在位是空箱 c2');
  const c1 = mu.episodes.find((e) => e.bin === 'c1');
  const c2 = mu.episodes.find((e) => e.bin === 'c2');
  assert.equal(c1.status, 'full');
  assert.deepEqual(c1.netRange, [9.5, 9.7], 'c1 稳定毛重 12.7 对皮重 [3,3.2] 的保守净重区间');
  assert.equal(c1.spikes.length, 1, 'pos13 的 18kg 未稳定冲击尖峰归到旧箱 c1 世代');
  assert.equal(c1.readingCount, 2, 'c1 世代含稳定读数与冲击读数');
  assert.equal(c2.status, 'not-full');
  assert.deepEqual(c2.netRange, [-0.1, 0.1], 'c2 的 3.5 只是替换空箱皮重');
  assert.equal(c2.readingCount, 1, '迟到的旧箱高重量不得计入新箱 c2');
  const mx = S.cabinetViews.mx;
  const c3 = mx.currentAssessment;
  assert.equal(c3.status, 'review');
  assert.deepEqual(c3.netRange, [5.9, 6.1], 'c3 净重区间跨越调度线 6，只能提示核查');

  // 幂等：整目录重发 cabinetLogs（记录均有 id）不产生重复事件
  await send(INPUTS, 'cabinetLogs', `${base}/packets`);
  assert.equal(store.snapshot().entryCount, 32);

  // 运单与司机签收
  assert.equal(S.orders.p4.status, 'taken');
  assert.equal(S.orders.p4.take.truck, 'V5');
  assert.equal(S.orders.p5.status, 'taken');

  // K1 中转：exit V5/left/L5 -> enter V8/front/L5
  const k1 = S.batches['batch:K1'];
  assert.equal(k1.holder.type, 'truck');
  assert.equal(k1.holder.truck, 'V8');
  assert.equal(k1.holder.slot, 'front');
  assert.equal(k1.weight.netRange[0], 9.12, 'K1 采用已校验 A 秤 12.4-0.08 与 c1 皮重区间');

  // K3 -> K9 破封换容器谱系
  const k3 = S.batches['batch:K3'];
  assert.deepEqual(k3.seals, ['K3', 'K9']);
  assert.equal(k3.sealChain[0].newSeal, 'K9');
  assert.equal(k3.sealChain[0].prior, 'K3');
  assert.equal(k3.holder.type, 'transfer-yard');
  assert.equal(k3.holder.transfer, 'L6');
  assert.equal(k3.weight.netRange[0], 6.52, 'K3 原封 A 秤补称证据保留到同一批次');

  // 争议 w9 与 seeded A 秤读数自动关联
  assert.equal(S.disputes.w9.statusView.status, 'reweigh-done');

  // 结算 s84 按 wg-1（B 秤无校验）接收，s85 以 wg-2（A 已校验）替换 -> 实际重开
  const s84 = S.settlements.s84;
  assert.equal(s84.status, 'reopened');
  assert.equal(s84.credentialId, 'wg-2');
  assert.equal(s84.reopenHistory.length, 1);
  assert.equal(s84.aggregate.scaleVerified, true);
  assert.deepEqual(s84.aggregate.netRange, [14.02, 14.42], '合箱总量校正后减两批已知皮重的区间');
  assert.equal(s84.shares.length, 2);
  assert.ok(s84.shares.every((x) => x.shareStatus !== 'confirmed'), '尚无逐封签确认时份额不得自动落实');

  // 看板三类
  const board = (await get(base, '/api/board/schedule')).data.board;
  assert.equal(board.summary.inTransit, 2);
  assert.equal(board.summary.waitingOrigin, 0);
  assert.equal(board.summary.cleared, 0);

  // HTTP 查询面可用
  const ov = await get(base, '/api/overview');
  assert.equal(ov.status, 200);
  assert.ok(ov.data.workqueue.some((t) => t.settlementId === 's84' && t.type === 'reconfirm-after-reopen'));
});

test('排单唯一性、迟到重量隔离、取消恢复、中转保管权与槽位交接', async (t) => {
  const { base } = await startHarness(t);

  const packets = [
    { stream: 'bins', record: { id: 'c4', tareKg: [2, 2.2], seal: 'K4' } },
    { stream: 'bins', record: { id: 'c5', tareKg: [2.5, 2.7], seal: 'K5' } },
    { stream: 'bins', record: { id: 'c6', tareKg: [2, 2.2], seal: 'K6' } },
    { stream: 'zones', record: { cabinet: 'mu2', pickupKg: 5 } },
    { stream: 'cabinetLogs', record: { id: 'p41', cabinet: 'mu2', pos: 10, kind: 'present', bin: 'c4' } },
    { stream: 'cabinetLogs', record: { id: 'm41', cabinet: 'mu2', pos: 11, kind: 'mass', kg: 8, stable: true } },
    { stream: 'cabinetLogs', record: { id: 'p42', cabinet: 'mu2', pos: 13, kind: 'present', bin: 'c5' } },
    { stream: 'cabinetLogs', record: { id: 'm51', cabinet: 'mu2', pos: 14, kind: 'mass', kg: 2.6, stable: true } },
    // 替换之后才到达的旧箱高重量冲击（pos 落在旧箱世代区间）
    { stream: 'cabinetLogs', record: { id: 'late41', cabinet: 'mu2', pos: 12, kind: 'mass', kg: 19, stable: false } },
  ];
  const ing = await post(base, '/api/ingest', { packets });
  assert.equal(ing.status, 200);
  assert.equal(ing.data.accepted, 9);

  const cab = (await get(base, '/api/cabinets/mu2')).data.cabinet;
  assert.equal(cab.currentBin, 'c5');
  assert.equal(cab.currentAssessment.status, 'not-full');
  assert.deepEqual(cab.currentAssessment.netRange, [-0.1, 0.1]);
  const oldEp = cab.episodes.find((e) => e.bin === 'c4');
  assert.equal(oldEp.status, 'full');
  assert.equal(oldEp.spikes.length, 1);

  // 空箱 c5 不能直接排单
  const blocked = await post(base, '/api/dispatch', { cabinet: 'mu2', bin: 'c5', truck: 'V9' });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.data.error.code, 'NOT_FULL');

  // 旧满箱 c4 排单并交车
  const dispatch = await post(base, '/api/dispatch', { cabinet: 'mu2', bin: 'c4', truck: 'V9', actor: '社区小王' });
  assert.equal(dispatch.status, 201, JSON.stringify(dispatch.data));
  const orderId = dispatch.data.order.id;
  assert.equal(dispatch.data.order.status, 'released');
  assert.equal(dispatch.data.order.truck, 'V9');

  // 同批次不能发给另一辆车
  const dup = await post(base, '/api/dispatch', { seal: 'K4', truck: 'V10' });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error.code, 'BATCH_ALREADY_DISPATCHED');

  // 预定取货前确认原箱无法上车 -> 取消
  const cancel = await post(base, `/api/dispatch-orders/${orderId}/cancel`, { reason: '车辆故障无法装原箱' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.data));
  assert.equal(cancel.data.order.status, 'cancelled');
  assert.equal(cancel.data.recoveryCase.status, 'waiting-recovery');
  assert.equal(cancel.data.recoveryCase.location.cabinet, 'mu2');
  assert.equal(cancel.data.recoveryCase.replacementBin, 'c5');
  assert.equal(cancel.data.cabinet.service, 'public-service');
  assert.equal(cancel.data.cabinet.currentBin, 'c5');

  let board = (await get(base, '/api/board/schedule')).data.board;
  const waitingK4 = board.groups.find((g) => g.key === 'waiting-origin').items.find((i) => i.rootSeal === 'K4');
  assert.ok(waitingK4, '取消的原封批次出现在待原地起运');
  assert.equal(waitingK4.risk, true);
  assert.equal(waitingK4.recoveryCase.status, 'waiting-recovery');

  // 找回排车（新车），原批次重新进入流程
  const recovery = await post(base, '/api/recoveries/dispatch', { cancelledOrderId: orderId, truck: 'V11' });
  assert.equal(recovery.status, 201, JSON.stringify(recovery.data));
  assert.equal(recovery.data.order.recovery, true);
  assert.equal(recovery.data.order.truck, 'V11');
  const again = await post(base, '/api/dispatch', { seal: 'K4', truck: 'V9' });
  assert.equal(again.status, 409, '找回运单生效后仍禁止重复派车');

  // 司机签收 -> 已在车上
  const take = await post(base, '/api/vehicle-receipts', { truck: 'V11', seal: 'K4' });
  assert.equal(take.status, 201);
  board = (await get(base, '/api/board/schedule')).data.board;
  assert.ok(board.groups.find((g) => g.key === 'in-transit').items.some((i) => i.rootSeal === 'K4'));

  // 中转签出/接车与保管权互斥
  const exit = await post(base, '/api/transit/handover', { kind: 'exit', transfer: 'L7', truck: 'V11', slot: 'left', seal: 'K4' });
  assert.equal(exit.status, 201);
  const enter = await post(base, '/api/transit/handover', { kind: 'enter', transfer: 'L7', truck: 'V12', slot: 'right', seal: 'K4' });
  assert.equal(enter.status, 201);
  const conflict = await post(base, '/api/transit/handover', { kind: 'enter', transfer: 'L7', truck: 'V13', slot: 'mid', seal: 'K4' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, 'CUSTODY_CONFLICT');

  // 同车另一箱只有封签扫描、无槽位；车斗总重无法证明全部箱位
  await post(base, '/api/vehicle-receipts', { truck: 'V12', seal: 'K6', action: 'take' });
  await post(base, '/api/vehicle-scales', { truck: 'V12', kg: 31.2, scale: 'B' });
  const transit = (await get(base, '/api/transit')).data;
  const v12 = transit.trucks.V12;
  assert.equal(v12.bedReconciliation.provable, false);
  assert.match(v12.bedReconciliation.note, /槽位/);

  // 即使车斗总量存疑，有明确槽位+封签的 K4 仍可继续交接
  const nextExit = await post(base, '/api/transit/handover', { kind: 'exit', transfer: 'L8', truck: 'V12', slot: 'right', seal: 'K4' });
  assert.equal(nextExit.status, 201, JSON.stringify(nextExit.data));
});

test('集中点争议补秤/封签核对/重新接收，结算重开与部分份额确认', async (t) => {
  const { base } = await startHarness(t);
  const packets = [
    { stream: 'scaleChecks', record: { id: 'A', errorKg: 0.08 } },
    { stream: 'scaleChecks', record: { id: 'C', errorKg: null } },
    { stream: 'bins', record: { id: 'c7', tareKg: [3, 3.2], seal: 'K7' } },
    { stream: 'bins', record: { id: 'c8', tareKg: [3.4, 3.6], seal: 'K8' } },
    { stream: 'weighGroups', record: { id: 'wg-x', seals: ['K7', 'K8'], kg: 30, scale: 'C' } },
    { stream: 'weighGroups', record: { id: 'wg-y', seals: ['K7', 'K8'], kg: 29.6, scale: 'A' } },
    { stream: 'settleWire', record: { id: 'sX', kind: 'received', seals: ['K7', 'K8'], group: 'wg-x' } },
  ];
  assert.equal((await post(base, '/api/ingest', { packets })).status, 200);

  let st = (await get(base, '/api/settlements/sX')).data.settlement;
  assert.equal(st.status, 'provisional');
  assert.equal(st.aggregate.scaleVerified, false, 'C 秤 errorKg=null 属缺校验');

  // 总量支撑的整组应付确认
  const cfGroup = await post(base, '/api/settlements/sX/confirm', { scope: 'group', actor: '结算岗李' });
  assert.equal(cfGroup.status, 200);
  st = (await get(base, '/api/settlements/sX')).data.settlement;
  assert.equal(st.status, 'confirmed');
  assert.equal(st.confirmations.filter((c) => !c.voided).length, 1);

  // 发现中转段秤缺校验 -> 实际重开，旧确认作废
  const reopen = await post(base, '/api/settlements/sX/reopen', { reason: '车载秤中转段缺设备校验', actor: '结算岗李' });
  assert.equal(reopen.status, 200);
  st = reopen.data.settlement;
  assert.equal(st.status, 'reopened');
  assert.ok(st.confirmations[0].voided);

  // 收到复核凭据 wg-y（A 已校验）自动重开并切换凭据
  const corr = await post(base, '/api/settlements/sX/credential', { group: 'wg-y' });
  assert.equal(corr.status, 200);
  st = corr.data.settlement;
  assert.equal(st.credentialId, 'wg-y');
  assert.ok(st.reopenHistory.length >= 2);
  assert.equal(st.aggregate.scaleVerified, true);

  // 独立秤逐件读数
  const w7 = await post(base, '/api/weights', { seal: 'K7', scale: 'A', kg: 12.4, stable: true });
  assert.equal(w7.status, 201);
  assert.deepEqual(w7.data.batch.weight.netRange, [9.12, 9.32]);

  // K8 争议 -> 补交 A 秤读数 -> 封签核对一致 -> 重新接收
  assert.equal((await post(base, '/api/disputes', { id: 'd8', seal: 'K8', scale: 'A' })).status, 201);
  const rw = await post(base, '/api/disputes/d8/reweigh', { kg: 10.2, scale: 'A' });
  assert.equal(rw.data.dispute.statusView.status, 'reweigh-done');
  const rc = await post(base, '/api/disputes/d8/recheck-seal', { result: 'ok' });
  assert.equal(rc.data.dispute.statusView.status, 'resolved');

  const recv7 = await post(base, '/api/receptions/receive', { seal: 'K7', hub: 'N', actor: '集中点赵' });
  assert.equal(recv7.status, 200);
  assert.equal(recv7.data.reception.latestDecision.decision, 'accepted');
  assert.ok(recv7.data.originalSigning, '返回最初签收事实结构');
  assert.ok(Array.isArray(recv7.data.currentClearing));

  const recv8 = await post(base, '/api/receptions/receive', { seal: 'K8', hub: 'N' });
  assert.equal(recv8.data.reception.latestDecision.decision, 'accepted');

  // 补交读数 + 封签核对后，可对同一封签重新办理接收，且保留重办标记
  const repro8 = await post(base, '/api/receptions/K8/reprocess', { actor: '集中点赵' });
  assert.equal(repro8.status, 200);
  assert.equal(repro8.data.reception.latestDecision.decision, 'accepted');
  assert.equal(repro8.data.reception.latestDecision.reprocess, true);
  assert.ok(repro8.data.originalSigning && repro8.data.currentClearing);

  // 不同岗位接续：只确认 K7 封签份额（具体净重），K8 份额仍待核查
  const cf7 = await post(base, '/api/settlements/sX/confirm', { scope: 'seal', seal: 'K7', netKg: 9.2, actor: '结算岗钱', role: 'settlement' });
  assert.equal(cf7.status, 200);
  st = (await get(base, '/api/settlements/sX')).data.settlement;
  assert.equal(st.status, 'partially-confirmed');
  const k7Share = st.shares.find((x) => x.rootSeal === 'K7');
  const k8Share = st.shares.find((x) => x.rootSeal === 'K8');
  assert.equal(k7Share.shareStatus, 'confirmed');
  assert.equal(k7Share.confirmedNetKg, 9.2);
  assert.notEqual(k8Share.shareStatus, 'confirmed');
  assert.ok(k8Share.netRange, 'K8 已有可参考的逐件证据区间但份额未确认');

  // 清空 K7 -> 看板归入已经清空
  const clr = await post(base, '/api/receptions/K7/clear', { actor: '集中点赵' });
  assert.equal(clr.status, 200);
  const board = (await get(base, '/api/board/schedule')).data.board;
  assert.ok(board.groups.find((g) => g.key === 'cleared').items.some((i) => i.rootSeal === 'K7'));
  assert.equal(board.summary.cleared, 1);
});

test('TCP 终端协议：轮询 fixture-peer 入账且 command 仅得收讫回执', async (t) => {
  const store = createStore();
  const manager = new TerminalManager(store);
  const child = spawn(process.execPath, [PEER, INPUTS, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const stdout = createInterface({ input: child.stdout });
  const first = JSON.parse((await once(stdout, 'line'))[0]);
  assert.ok(Number.isInteger(first.port));

  const term = await manager.attach({ id: 't1', host: '127.0.0.1', port: first.port, streams: ['transitWire'] });
  assert.equal(term.status, 'attached');
  assert.equal(term.results[0].ingested, 4);
  assert.equal(store.snapshot().transit.length, 4);

  const cmd = await manager.sendCommand('t1', { kind: 'sample', biz: 'dispatch-ack' });
  assert.equal(cmd.ack.kind, 'transport-ack');
  assert.ok(store.snapshot().actions.some((a) => a.kind === 'terminal-command' && a.requestId === cmd.requestId));
});

test('npm 启动入口 server.mjs 可监听、健康检查与 /packets 接入', async (t) => {
  const child = spawn(process.execPath, [SERVER, '--port', '0'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill('SIGTERM'); await exited; });
  const stdout = createInterface({ input: child.stdout });
  const ready = JSON.parse((await once(stdout, 'line'))[0]);
  assert.equal(ready.kind, 'server-ready');
  const health = await fetch(`http://127.0.0.1:${ready.port}/healthz`);
  assert.equal(health.status, 200);
  const h = await health.json();
  assert.equal(h.ok, true);
  const pkt = await fetch(`http://127.0.0.1:${ready.port}/packets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: 'zones', record: { cabinet: 'smoke', pickupKg: 3 } }),
  });
  assert.equal(pkt.status, 200);
  const idx = await fetch(`http://127.0.0.1:${ready.port}/`);
  assert.equal(idx.status, 200);
  assert.match(await idx.text(), /回收箱/);
});

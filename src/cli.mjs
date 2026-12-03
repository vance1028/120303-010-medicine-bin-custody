// 命令行工具：
//   node src/cli.mjs replay [inputs.json] [--stream a,b] [--json]
//       按资料文件顺序把各数据流送入同一引擎并打印业务核对报告。
//   node src/cli.mjs poll --host 127.0.0.1 --port 4100 --stream cabinetLogs,weighing
//       作为 TCP 客户端轮询 fixture-peer（与服务端 TerminalManager 同一协议实现）。

import { readFile } from 'node:fs/promises';
import { createStore } from './domain.mjs';
import { pollPeerOnce } from './terminal.mjs';

function parseArgs(argv) {
  const opts = { _: [], streams: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--stream') opts.streams = argv[i + 1]?.split(',').map((s) => s.trim()).filter(Boolean), i += 1;
    else if (a === '--host') opts.host = argv[i + 1], i += 1;
    else if (a === '--port') opts.port = Number(argv[i + 1]), i += 1;
    else opts._.push(a);
  }
  return opts;
}

function printReport(S) {
  const line = (s = '') => console.log(s);
  line('================ 回收箱交接与净重清算 · 回放报告 ================');
  line(`事件数 ${S.entryCount}｜柜机 ${S.overview.cabinets}｜箱体主数据 ${S.overview.bins}｜批次 ${S.overview.batches}｜运单 ${S.overview.orders}｜结算 ${S.overview.settlements}｜争议 ${S.overview.disputes}`);
  line('');
  line('— 箱柜满载判定（箱柜端重量仅用于排取运单）—');
  for (const c of Object.values(S.cabinetViews)) {
    line(`柜机 ${c.id} 调度线 ${c.pickupKg}｜当前在位 ${c.currentBin ?? '-'}（封签 ${c.currentSeal ?? '-'}）服务=${c.service}｜门 ${JSON.stringify(c.door)}`);
    for (const ep of c.episodes) {
      line(`   · 世代 ${ep.bin}/${ep.seal} pos=${ep.presentPos} 判定=${ep.status} 净重区间=${ep.netRange ? `[${ep.netRange[0]}, ${ep.netRange[1]}]` : '—'} 稳定读数=${ep.readingCount} 冲击尖峰=${ep.spikes.length}`);
      if (ep.reason) line(`     依据：${ep.reason}`);
    }
  }
  line('');
  line('— 运单（排车发放与司机签收）—');
  for (const o of Object.values(S.orders)) {
    line(`运单 ${o.id} 封签 ${o.seal} 来源 ${o.source ?? '-'} 车辆 ${o.truck ?? '-'} 状态=${o.status}${o.recovery ? ' [找回]' : ''}${o.take ? ` 签收@${o.take.truck}` : ''}${o.cancel ? ` 取消原因:${o.cancel.reason}` : ''}`);
  }
  line('');
  line('— 批次/封签谱系与当前阶段 —');
  for (const b of Object.values(S.batches)) {
    const chain = b.sealChain.length ? ` 谱系 ${b.rootSeal} -> ${b.sealChain.map((c) => `${c.newSeal}@${c.transfer}`).join(' -> ')}` : '';
    line(`批次 ${b.id} 封签 [${b.seals.join(',')}] 阶段=${b.stageLabel}${chain}`);
    line(`   保管权=${JSON.stringify(b.holder)} 批次净重区间=${b.weight.netRange ? `[${b.weight.netRange[0]}, ${b.weight.netRange[1]}]（最优证据 ${b.weight.best?.scale ?? '-'}${b.weight.best?.verified ? '/已校验' : '/未校验'}）` : '无可用净重'}`);
    if (b.recoveryCase) line(`   找回案例=${b.recoveryCase.status} @ ${JSON.stringify(b.recoveryCase.location)}`);
    if (b.reception) line(`   集中接收：hub=${b.reception.hub ?? '-'} 重量证据=${b.reception.weightState} 未决争议=${b.reception.unresolvedDisputeIds.join(',') || '无'} 最新决定=${b.reception.latestDecision?.decision ?? '未办理'}`);
  }
  line('');
  line('— 中转/车辆 —');
  for (const [id, tr] of Object.entries(S.transfers)) line(`中转场 ${id}：${tr.events.map((e) => `${e.kind}:${e.seal}${e.truck ? '@' + e.truck : ''}${e.slot ? '#' + e.slot : ''}`).join(' / ')}`);
  for (const [id, tk] of Object.entries(S.trucks)) {
    line(`车辆 ${id}：明确在车箱 ${tk.boxes.map((x) => `${x.currentSeal}#${x.slot ?? '无槽位'}`).join(',') || '无'}` + (tk.bedReconciliation ? `｜车斗总重 ${tk.bedReconciliation.latestBedKg}（provable=${tk.bedReconciliation.provable}）` : ''));
  }
  line('');
  line('— 争议与补秤 —');
  for (const d of Object.values(S.disputes)) line(`争议 ${d.id} 封签 ${d.seal} 指定秤 ${d.scale ?? '-'} 状态=${d.statusView.status}（${d.statusView.reason}）`);
  line('');
  line('— 结算与净重确认 —');
  for (const st of Object.values(S.settlements)) {
    line(`结算 ${st.id} 状态=${st.status} 当前凭据=${st.credentialId}（${st.aggregate?.scaleVerified === undefined ? '-' : st.aggregate.scaleVerified ? '秤已校验' : '秤校验缺失'}）重开次数=${st.reopenHistory.length}`);
    if (st.aggregate?.netRange) line(`   总量支撑净额区间 [${st.aggregate.netRange[0]}, ${st.aggregate.netRange[1]}]（校正毛重 ${st.aggregate.correctedGrossKg}）`);
    for (const c of st.confirmations) line(`   确认 ${c.id} scope=${c.scope} target=${c.targetSeal ?? c.batchId ?? 'group'} netKg=${c.netKg ?? c.netRange ?? '区间'} ${c.voided ? '【已作废:' + c.voidReason + '】' : ''} ${c.actor ? 'by ' + c.actor : ''}`);
    line(`   份额：${st.shares.map((x) => `${x.rootSeal}=${x.shareStatus}`).join('，')}`);
  }
  line('');
  line('— 下一次排车看板 —');
  for (const g of S.board.groups) line(`${g.label}（${g.items.length}）：${g.items.map((i) => `${i.rootSeal}${i.risk ? '[风险]' : ''}`).join('、') || '无'}`);
  line(`柜机公共服务：${S.board.cabinetServices.map((c) => `${c.cabinet}:${c.currentBin ?? '空'}/${c.service}`).join('；')}`);
  line('');
  line(`— 岗位工作台（${S.workqueue.length} 项）—`);
  for (const t of S.workqueue) line(`[${t.role}] ${t.type}：${t.summary}`);
  line('================================================================');
}

async function replay(file, opts) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  const store = createStore();
  const streams = opts.streams ?? Object.keys(data).filter((k) => Array.isArray(data[k]));
  for (const stream of streams) {
    const records = data[stream];
    if (!Array.isArray(records)) { console.error(`跳过非数组流 ${stream}`); continue; }
    for (const record of records) store.append(stream, record, { source: 'cli-replay' });
  }
  const S = store.snapshot();
  if (opts.json) { console.log(JSON.stringify(S, null, 2)); return; }
  printReport(S);
}

async function poll(opts) {
  if (!opts.port) throw new Error('poll 需要 --port');
  const streams = opts.streams ?? ['cabinetLogs', 'weighing', 'transitWire'];
  const store = createStore();
  const results = await pollPeerOnce({ host: opts.host ?? '127.0.0.1', port: opts.port, streams, store });
  console.log(JSON.stringify({ ok: true, results }, null, 2));
  console.log('--- 投影摘要 ---');
  printReport(store.snapshot());
}

const opts = parseArgs(process.argv.slice(2));
const command = opts._[0] === 'poll' ? 'poll' : 'replay';
if (command === 'poll') {
  poll(opts).catch((err) => { console.error(err.message); process.exitCode = 1; });
} else {
  const file = opts._[0] && opts._[0] !== 'replay' ? opts._[0] : new URL('../inputs.json', import.meta.url).pathname;
  replay(file, opts).catch((err) => { console.error(err.message); process.exitCode = 1; });
}

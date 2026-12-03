// 本地服务入口：node src/server.mjs [--port 8787] [--host 127.0.0.1]
//   [--data-dir ./data] [--inputs ./inputs.json]
//   [--peer 127.0.0.1:4100:cabinetLogs,weighing] [--peer ...]
// 零第三方依赖；默认只监听回环地址。

import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './domain.mjs';
import { createApp } from './http.mjs';
import { TerminalManager } from './terminal.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALL_STREAMS = [
  'bins', 'zones', 'cabinetLogs', 'vehicleReceipts', 'weighing', 'scaleChecks',
  'manifest', 'arrival', 'disputes', 'transitWire', 'weighGroups', 'settleWire',
];

function parseArgs(argv) {
  const args = { peers: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { i += 1; return argv[i]; };
    if (a === '--port') args.port = Number(next());
    else if (a === '--host') args.host = next();
    else if (a === '--data-dir') args.dataDir = next();
    else if (a === '--inputs') args.inputsFile = next();
    else if (a === '--peer') args.peers.push(parsePeerSpec(next()));
    else if (a.startsWith('--port=')) args.port = Number(a.slice(7));
    else if (a.startsWith('--host=')) args.host = a.slice(7);
    else if (a.startsWith('--data-dir=')) args.dataDir = a.slice(11);
    else if (a.startsWith('--inputs=')) args.inputsFile = a.slice(9);
    else if (a.startsWith('--peer=')) args.peers.push(parsePeerSpec(a.slice(7)));
    else if (a === '--help' || a === '-h') args.help = true;
  }
  args.port = args.port ?? Number(process.env.PORT) ?? 8787;
  args.host = args.host ?? process.env.HOST ?? '127.0.0.1';
  args.dataDir = args.dataDir ?? process.env.DATA_DIR ?? null;
  args.inputsFile = args.inputsFile ?? process.env.INPUTS_FILE ?? path.join(ROOT, 'inputs.json');
  return args;
}

function parsePeerSpec(spec) {
  // spec 形如 host:port 或 host:port:stream1,stream2
  const parts = spec.split(':');
  const host = parts[0] || '127.0.0.1';
  const port = Number(parts[1]);
  const streams = parts[2] ? parts[2].split(',').map((s) => s.trim()).filter(Boolean) : ALL_STREAMS;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--peer 规格无效：${spec}（应为 host:port 或 host:port:stream1,stream2）`);
  }
  return { host, port, streams };
}

async function createPersistentStore(dataDir) {
  let journalPath = null;
  if (dataDir) {
    await mkdir(dataDir, { recursive: true });
    journalPath = path.join(dataDir, 'journal.json');
  }
  let saveChain = Promise.resolve();
  let saveQueued = false;
  const writeNow = () => {
    if (!journalPath) return Promise.resolve();
    const tmp = journalPath + '.tmp';
    return writeFile(tmp, JSON.stringify(store.journal))
      .then(() => rename(tmp, journalPath))
      .catch((err) => console.error('[store] 持久化失败:', err.message));
  };
  // 合并高频追加：一个微任务窗口内的多次事件只落盘一次
  const persist = () => {
    if (!journalPath || saveQueued) return;
    saveQueued = true;
    saveChain = saveChain.then(async () => {
      saveQueued = false;
      await writeNow();
    });
  };
  const flush = async () => { await saveChain; await writeNow(); };

  const store = createStore({ onAppend: () => persist() });
  if (journalPath && existsSync(journalPath)) {
    try {
      const entries = JSON.parse(await readFile(journalPath, 'utf8'));
      const n = store.load(entries);
      console.log(`[store] 已恢复本地账本 ${n} 条事件：${journalPath}`);
    } catch (err) {
      console.error('[store] 账本恢复失败，将以空账本启动:', err.message);
    }
  }
  return { store, persist, flush, journalPath };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`药品回收箱封箱交接与净重清算服务

用法: node src/server.mjs [选项]
  --port <端口>          默认 8787（或 PORT 环境变量），端口 0 由系统分配
  --host <地址>          默认 127.0.0.1（或 HOST）
  --data-dir <目录>      启用本地 JSON 账本持久化（DATA_DIR）
  --inputs <文件>        管理端“导入资料”按钮使用的 inputs.json
  --peer <host:port[:s1,s2]>
                         挂载一个 TCP 终端替身并立即轮询（可重复）
`);
    return;
  }

  const { store, persist, flush } = await createPersistentStore(args.dataDir);

  const terminalManager = new TerminalManager(store);
  const app = createApp(store, { terminalManager, inputsFile: args.inputsFile, persist });
  const server = createServer(app);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`端口 ${args.port} 已被占用，请用 --port 或 PORT 指定其他端口`);
    } else {
      console.error('服务启动失败:', err);
    }
    process.exitCode = 1;
  });

  server.listen(args.port, args.host, async () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : args.port;
    console.log(JSON.stringify({ kind: 'server-ready', host: args.host, port: actualPort, url: `http://${args.host === '0.0.0.0' ? '127.0.0.1' : args.host}:${actualPort}/`, dataDir: args.dataDir ?? null }));
    console.log(`药品回收箱交接服务已启动：http://127.0.0.1:${actualPort}/ （控制台）`);
    console.log(`设备来件接入：POST http://127.0.0.1:${actualPort}/packets  body: {stream, record}`);
    for (const peer of args.peers) {
      terminalManager.attach({ host: peer.host, port: peer.port, streams: peer.streams }).then((t) => {
        console.log(`[terminal] 已挂载 ${peer.host}:${peer.port} 流=[${peer.streams.join(',')}] 状态=${t.status} 结果=${JSON.stringify(t.results)}`);
      }).catch((err) => console.error(`[terminal] 挂载 ${peer.host}:${peer.port} 失败:`, err.message));
    }
  });

  const shutdown = () => {
    server.close(async () => {
      try { await flush(); } catch { /* 退出时尽力落盘 */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => { console.error(err); process.exit(1); });

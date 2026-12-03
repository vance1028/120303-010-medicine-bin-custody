import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { packets, send } from '../tools/device-feed.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

const stream = "cabinetLogs";

test('现场来件包含用于联调的字段关系', () => {
  assert.ok(input.cabinetLogs.some((row, index) => index > 0 && row.pos < input.cabinetLogs[index - 1].pos));
  assert.ok(input.cabinetLogs.some(row => row.kind === 'mass' && !row.stable));
  assert.equal(new Set(input.vehicleReceipts.map(row => row.truck)).size, 1);
  assert.ok(input.weighing.some(row => input.scaleChecks.some(scale => scale.id === row.scale && scale.errorKg === null)));
  assert.ok(input.transitWire.some(row=>row.kind==='reseal' && input.bins.some(bin=>bin.seal===row.prior)));
  assert.ok(input.settleWire.some(row=>row.kind==='weigh-correct' && input.weighGroups.some(group=>group.id===row.group && group.seals.length>1)));
});

test('消息保持资料顺序并原样送达本机接收端', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204).end();
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await send(file, stream, 'http://127.0.0.1:' + server.address().port + '/packets');
  assert.deepEqual(received, input[stream].map(record => ({ stream, record })));
});

test('未公布的数据流会给出错误', async () => {
  await assert.rejects(packets(file, 'toString'), /对象数组/);
});

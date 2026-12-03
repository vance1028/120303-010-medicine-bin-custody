# 药品回收箱的封箱交接与净重清算（本地 Node.js 项目）

社区智能回收箱收集**合成的**过期药品载荷。本项目是部署在社区/场站本机的 Node.js 服务：
接收箱柜、运输员、中转场、集中点与称台终端的来件，办理排车、签收、中转交接、破封换容器、
集中接收、争议补秤与中心结算重开/部分确认，并给出下一次排车看板与岗位待办。

**边界**：系统只处理回收箱、封签、合成载荷与重量/交接凭据；不记录居民身份、不记录药物品种与数量。
所有示例数据均来自 `inputs.json` 的合成资料。

- 运行时：Node.js `>=24 <25`（开发机为 v24.22）
- 依赖：**零第三方 npm 包**，仅使用 Node 内置模块
- 测试：`npm test`（含资料工具基线测试与 `test/scenario.test.mjs` 全业务链路测试，共 9 项）

---

## 1. 快速开始

```bash
npm test                 # 运行全部测试（基线工具测试 + 业务场景测试）
npm start                # 启动 HTTP 服务，默认 http://127.0.0.1:8787/
npm run replay           # 用 inputs.json 回放并打印中文业务核对报告
node src/cli.mjs replay inputs.json --json   # 输出完整派生状态 JSON
```

启动参数（也可用环境变量 `PORT` / `HOST` / `DATA_DIR` / `INPUTS_FILE`）：

```bash
node src/server.mjs --port 8787 --host 127.0.0.1
node src/server.mjs --data-dir ./data                 # 启用本地 JSON 账本持久化
node src/server.mjs --peer 127.0.0.1:4100:cabinetLogs,weighing,transitWire
```

启动后浏览器打开 `http://127.0.0.1:8787/` 即是中文本地工作台（单文件控制台 `public/index.html`，
无外部资源）。`GET /healthz` 返回健康检查。

### 把资料送进服务（与评测/联调相同的路径）

`tools/device-feed.mjs send` 逐条 POST `{stream, record}` 到本机接收地址，接收端非 2xx 会停止：

```bash
# 单个数据流
node tools/device-feed.mjs send inputs.json cabinetLogs http://127.0.0.1:8787/packets
# 依次送达全部资料流（bash）
for s in bins zones cabinetLogs scaleChecks weighing vehicleReceipts manifest \
         arrival disputes transitWire weighGroups settleWire; do
  node tools/device-feed.mjs send inputs.json "$s" http://127.0.0.1:8787/packets
done
```

也可以在工作台点「导入 inputs.json」（`POST /api/admin/load-inputs`，默认读取项目根的
`inputs.json`），或直接 `POST /packets` 发送任意单条/批量来件。重复发送同一资料（记录有 `id`
时按 `数据流:id` 幂等；无 `id` 按内容哈希）不会重复入账。

---

## 2. 现场资料与终端协议（随仓库提供的联调工具）

### 现场资料（`inputs.json`）

设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和
不同终端的时序字段各自保留。

- `bins`：可替换箱体与皮重区间 `tareKg:[min,max]`、主封签 `seal`。
- `cabinetLogs`：投递口设备导出；`present` 为箱体到位，`mass` 为总重与 `stable` 标志；
  其余消息（如 `j5`）缺少箱体号，靠 `cabinet` + 设备时序字段 `pos` 归属。
- `weighing`：称台、毛重、稳定标志；`scaleChecks` 给已知误差 `errorKg` 或 `null`（缺校验）。
- `zones.pickupKg`：装入物净重调度线；`manifest` 记录车单发放事实；`vehicleReceipts` 是车辆封签扫描。
- `arrival`：集中点接手的实物封签；`disputes`：集中点发起的补秤办理。
- `transitWire`：车斗位与封签；`exit`/`enter` 来自不同现场，`reseal` 为现场破封换容器。
- `weighGroups`：只有整组毛重事实，不能直接证明逐件净重；`settleWire` 是中心结算凭据与复核来件。

不同设备时钟没有全局顺序，因此引擎不依赖跨流的到达先后推断物理阶段，而是保留全部事实并按
封签谱系/保管权/证据重建状态。

### HTTP 发送端（`tools/device-feed.mjs`）

```bash
node tools/device-feed.mjs show inputs.json cabinetLogs          # 查看来件
node tools/device-feed.mjs send inputs.json cabinetLogs <本机地址> # 逐条发送
```

### TCP 本地终端通讯（`tools/fixture-peer.mjs` 设备替身）

设备替身监听本机回环，`node tools/fixture-peer.mjs inputs.json [port]`，端口 0 时输出系统分配端口。
通讯为 TCP、一行一个 UTF-8 JSON：

- 轮询：`{op:'poll', stream, offset, limit}`；逐行返回 `kind=input`（含 `stream/offset/record`），
  页尾返回 `{kind:'end', next, complete}`。相同偏移重复读取得到相同记录；偏移只是传输位置，
  消息身份以资料字段为准。
- 命令：`{op:'command', id, data}`；替身把原命令写到自身标准输出，并回复同一 `id` 的
  `{kind:'transport-ack', id}`。**收讫回执只表示终端收到字节**，业务状态以现场来件为准。

本项目提供两种消费方式：

1. 启动参数 `--peer host:port:流1,流2`，服务启动后自动分页轮询并入账；
2. 运行期 `POST /api/terminals` 挂载，`POST /api/terminals/:id/command` 下发命令，
   `GET /api/terminals` 查看连接与轮询计数。

另有独立 CLI：`node src/cli.mjs poll --host 127.0.0.1 --port 4100 --stream cabinetLogs,weighing`。

---

## 3. 领域规则如何落地（与现场诉求逐条对应）

实现位于 `src/domain.mjs`（纯投影）与 `src/operations.mjs`（办理校验）。所有来件与办理都先
进入只追加账本 `journal`，`projectJournal()` 从事件序列重建全部状态；HTTP/CLI/测试共用同一引擎。

### 3.1 箱柜端：断网续记与满载判断

- 投递口开合（`door-open/door-close` 或 `kind=door` + `state`）、箱体到位 `present`、总重 `mass`
  都原样保留；服务不依赖设备在线，消息到达即入账。
- **关门冲击**：`stable:false` 的高读数（如 `j5=18kg`）视为瞬态尖峰，不参与满载判定，只记入
  `spikes/impactObserved`。
- **迟到重量归属**：缺少 `bin` 的 mass 按 `cabinet` + 设备时序 `pos` 归属到
  `pos ≤ 该读数 pos` 的最近一次 `present` 箱体世代（`basis:'pos-sequence'`）；无 `pos` 时退化为
  到达顺序归属。因此文件中最后到达、`pos=13` 的旧箱冲击归到 `c1/K1` 世代，而替换后在位的
  `c2/K2`（`present pos=14`，稳定读数 3.5kg≈皮重 [3.4,3.6]）不会被旧箱高重量判满。
- **皮重差与净重区间**：`netRange = [gross − tareMax, gross − tareMin]`；判定：
  - `netLow ≥ pickupKg` → `full`（最保守口径也过线，如 c1：[9.5,9.7] ≥ 9）；
  - 区间跨越调度线 → `review`（如 c3：[5.9,6.1] 跨 6），重量差只提示核查，**不**据此断言漏投；
  - `netHigh < pickupKg` → `not-full`（如 c2：[-0.1,0.1]）。
- 箱柜重量只用于排取运单；最终交接/清算采用实收阶段称台观测与皮重区间（见 3.5）。

### 3.2 排车唯一性与“原箱无法上车”

- `POST /api/dispatch`（或先 `POST /api/dispatch-orders` 建 planned 再 `:id/release`）执行排单；
  柜机评估非 `full` 时默认 422，`review/not-full` 需 `force:true` + `note` 由值班人员确认（留痕）。
- 一个封签批次存在 `planned/released/taken` 运单时，再次派车返回 **409 `BATCH_ALREADY_DISPATCHED`**，
  杜绝“满载取运单已交给车辆，同批次又发给另一辆车”。
- `POST /api/dispatch-orders/:id/cancel` 仅允许在司机签收前取消（已 `taken` 返回 409
  `ORDER_ALREADY_LOADED`，应走中转异常路径）。取消后：
  - 运单 `cancelled`；批次进入 `awaiting-recovery`，`risk:true`，`recoveryCase.location` 保留
    原柜机/原封签/原位置与原因；
  - 柜机当前替换空箱仍为 `public-service`（看板 `cabinetServices` 可见）；
  - `POST /api/recoveries/dispatch` 用**原封签**生成 `recovery:true` 找回运单（可换车），
    原位置风险批次重新进入起运流程；取消单不占用派车唯一性。

### 3.3 运输签收与中转保管权

- `vehicleReceipts` 的 `take` 扫描自动关联对应运单为 `taken`（按批次谱系 + 车辆匹配），
  保留“最初签收事实”（manifest 发放 + 司机扫描），可在批次详情/接收响应中查看。
- `transitWire` 的 `exit/enter` 构建按事实推进的保管权链：
  `origin → truck（含 slot）→ transfer-yard（exit 后、enter 前的空档由中转场持有）→ truck（新车/新槽位）→ center → cleared`。
- 办理接口做**保管权互斥校验**：箱仍在某车上时不能由另一辆车 `enter`；`exit` 车辆与当前保管车
  不一致返回 409 `CUSTODY_CONFLICT`。资料流直接来件只记录事实并在视图中标注，不丢弃原始证据。
- **车斗总重 vs 槽位扫描**：`vehicleScales`（车载秤车斗总重）与逐封签槽位扫描分开存储；
  `GET /api/transit` 的 `trucks.<id>.bedReconciliation` 给出明确在车箱与 `provable` 标志。
  无法证明哪只箱在车上时（有无槽位扫描），有明确 `slot+seal` 的箱仍可正常 `exit/enter`。

### 3.4 中转两条合法路径与破封换容器

- **原封交接**：`exit` + `enter` 同一封签（K1：V5/left@L5 → V8/front@L5），封签不变。
- **破封换容器**：`POST /api/transit/reseal`（或接入 `kind=reseal` 来件）登记
  `{transfer, prior:K3, seal:K9}`，可选新容器皮重。引擎建立封签谱系并把 K3/K9 解析为同一
  `batch:K3`：
  - 原重量证据（K3 在 B/A 秤的读数与校正净值）与同场 `exit` 去向凭据保存在批次与响应
    `originalEvidence` 中；
  - 所有重量/合箱/结算按批次聚合，证据按 id 去重，**净重只累计一次**；
  - 合箱组 `[K1,K9]` 中的 K9 自动指向 K3 批次，不会重复累计。

### 3.5 集中点接收、争议与补秤

- `arrival` 登记实物到 hub；`POST /api/receptions/receive` 按证据自动判定：
  - 无未决争议且有可用重量证据 → `accepted`（重量状态 `confirmed`：已校验秤 + 皮重区间；
    仅缺校验秤读数为 `indicative`，仍可接收实物但重量留痕）；
  - 存在未解决争议 → `review`：物理去向（hub/批次保管链）与补秤路径保留，不阻断其它证据充分
    封箱先行接收。
- `disputes` 生成争议单；`POST /api/disputes/:id/reweigh` 提交独立秤读数（写入 `weighing` 并
  自动关联封签/争议秤；秤 `scaleChecks.errorKg` 为数字即已校验，`null` 为缺校验）；
  `POST /api/disputes/:id/recheck-seal {result:'ok'|'mismatch'}` 做封签重新核对：
  ok → `resolved`，mismatch → `escalated` 保留追责。
- 之后 `POST /api/receptions/:seal/reprocess` 可重新办理接收；接收响应与批次详情始终返回
  `originalSigning`（最初发放/签收事实）和 `currentClearing`（当前结算与确认）。
- 重量计量约定（已在 API 响应中给出原始值与校正值）：
  `correctedKg = indicatedKg − errorKg`（`errorKg` 为已知示值误差 示值−真值）；
  缺校验（`errorKg:null`/无记录）时不校正并标记 `verified:false`；
  净重以皮重区间输出 `[corrected − tareMax, corrected − tareMin]`。

### 3.6 中心结算：按凭据接收、实际重开、部分确认

- `settleWire kind=received`（如 `s84` 按 `wg-1`）创建结算单，记录凭据与成员封签/批次。
  `wg-1` 使用 B 秤且 `scaleChecks.B.errorKg=null` → 凭据 `scaleVerified:false`，结算为
  `provisional`；`GET /api/settlements/:id` 的 `aggregate` 给出总量校正毛重、皮重合计区间与
  总量净额区间，`shares` 给出每个封签的份额状态。
- 收到 `kind=weigh-correct`（`s85` 用 `wg-2` 替换 `wg-1`，A 秤误差 0.08 已校验）时，引擎
  **实际重开**所有只依赖旧凭据的结算：写入 `reopenHistory`、把依赖旧凭据的有效确认置
  `voided`（`voidReason:'credential-replaced'`）、切换当前凭据、状态变 `reopened`。
  人工 `POST /api/settlements/:id/reopen` 等价（原因可填“车载秤中转段缺设备校验”）；
  `POST /api/settlements/:id/credential {group}` 提交新复核组并触发同一流程。
- `POST /api/settlements/:id/confirm` 支持一张收货单多次、分范围办理：
  - `scope:'group'`：由合箱总量支撑**整组应付确认**（可带 `netKg` 精确值，或留空记录证据区间）；
    合箱总量**不会**被自动拆成逐件净重；
  - `scope:'seal'|'batch'`：确认单个封签/批次份额（可带 `netKg` 或依据已校验逐件证据）；
  - 状态随确认变为 `confirmed`（整组）或 `partially-confirmed`（部分份额）；作废确认保留审计。
- 司机已签收的一箱与称重待复核箱不互斥：所有办理带 `actor/role`（或 `x-actor/x-role` 头），
  工作台 `/api/workqueue?role=settlement|center|transit|driver|community` 按岗位派任务，
  不同岗位可接续同一结算。

### 3.7 下一次排车看板

`GET /api/board/schedule` 返回三个互斥分组（外加柜机公共服务视图）：

- `waiting-origin` 仍待原地起运：已封签/已排单但无司机签收的箱，以及取消后 `risk:true`
  原地等待找回的原封批次（`recoveryCase` 带原位置/原因/替换箱）；
- `in-transit` 已在车上/运输在途：含 `on-truck`、`transfer-gap`（中转空档）、
  `transfer-resealed`、`at-center/center-review` 等子状态与保管权；
- `cleared` 已经清空：`POST /api/receptions/:seal/clear` 确认清空后归入。

`GET /api/workqueue` 汇总五类岗位待办（满载核查、排单就绪、司机扫描、中转空档/床重歧义、
集中接收/争议、结算确认/重开/待分份额）。

---

## 4. HTTP API 摘要

所有响应为 JSON；错误形如 `{ok:false, error:{code,message,details}}`，状态码语义：
400 参数/报文错误、404 实体不存在、409 业务冲突（重复派车/保管权冲突/封签占用等）、
422 业务校验未通过（如满载证据不足且未强制）、413 报文过大、503 TCP 终端未启用。

### 接入

| 方法路径 | 说明 |
| --- | --- |
| `POST /packets`（亦接受 `/api/packets`、`/api/ingest`、`/ingest` 及任意形似来件的 POST 路径） | body `{stream, record}`；批量 `{packets:[...]}` 或 `{stream, records:[...]}` |
| `POST /api/admin/load-inputs` | 读取 `inputs.json`（或 body.file）全量导入 |
| `POST /api/admin/reset` | 清空内存账本（持久化模式下同时清空落盘文件） |
| `GET /api/terminals` / `POST /api/terminals` / `POST /api/terminals/:id/command` / `POST /api/terminals/:id/stop` | TCP 终端挂载/列表/命令/停止 |

### 查询

`GET /healthz`、`GET /api`（端点索引）、`GET /api/state`（完整投影）、`GET /api/overview`、
`GET /api/dashboard`（控制台聚合）、`GET /api/cabinets[/:cabinet]`、`GET /api/bins`、
`GET /api/scales`、`GET /api/events?stream=&seal=&limit=`、`GET /api/orders[/:id]`、
`GET /api/batches[/:id]`（id 可为 `K3` 或 `batch:K3`）、`GET /api/seals/:seal`、
`GET /api/transit`、`GET /api/trucks`、`GET /api/arrivals`、`GET /api/receptions`、
`GET /api/disputes[/:id]`、`GET /api/settlements[/:id]`、`GET /api/weights`、
`GET /api/board/schedule`、`GET /api/workqueue?role=`。

### 办理（均接受 `actor`/`role`/`note`）

| 路径 | 关键 body | 规则 |
| --- | --- | --- |
| `POST /api/cabinets/:c/assess` | — | 重新读取当前判定（查询型） |
| `POST /api/cabinets/:c/door` | `{state:'open'|'close', pos?}` | 记录投递口开合 |
| `POST /api/cabinets/:c/replace-bin` | `{bin, seal, tareKg:[lo,hi], pos?}` | 换空箱并登记新皮重 |
| `POST /api/dispatch` | `{cabinet?, bin?, seal?, truck, force?, note?}` | 评估+建单+发放，唯一性锁定 |
| `POST /api/dispatch-orders` | 同上，`release:false` 可只建计划单 | 建运单 |
| `POST /api/dispatch-orders/:id/release` | — | 发放交车（写 manifest 事实） |
| `POST /api/dispatch-orders/:id/cancel` | `{reason}` | 签收前取消→原批次原地风险待找回 |
| `POST /api/recoveries/dispatch` | `{cancelledOrderId?|seal?, truck}` | 找回批次重新排车 |
| `POST /api/vehicle-receipts` | `{truck, seal, action?}` | 司机封签签收扫描 |
| `POST /api/transit/handover` | `{kind:'exit'|'enter', transfer, truck, slot, seal}` | 中转交接+保管权校验 |
| `POST /api/transit/reseal` | `{transfer, prior, seal, newBinId?, tareKg?}` | 破封换容器+谱系与原证据 |
| `POST /api/vehicle-scales` | `{truck, kg, scale?, stable?}` | 车载称车斗总重 |
| `POST /api/weights` | `{seal, scale, kg, stable?}` | 场地/中心/独立秤读数 |
| `POST /api/scale-checks` | `{id, errorKg}`（null=缺校验） | 秤校验登记 |
| `POST /api/arrivals` | `{seal, hub}` | 集中点到件扫描 |
| `POST /api/disputes` | `{seal, action?, scale?}` | 发起补秤争议 |
| `POST /api/disputes/:id/reweigh` | `{kg, scale?}` | 补交独立秤读数 |
| `POST /api/disputes/:id/recheck-seal` | `{result:'ok'|'mismatch', note?}` | 封签重新核对 |
| `POST /api/receptions/receive` | `{seal, hub?, decision?}` | 办理接收（返回最初签收+当前清算） |
| `POST /api/receptions/:seal/reprocess` | — | 新证据后重新接收 |
| `POST /api/receptions/:seal/clear` | — | 清空确认→看板“已经清空” |
| `POST /api/settlements` | `{seals:[...], group?}` | 手工建结算单 |
| `POST /api/settlements/:id/confirm` | `{scope:'group'|'seal'|'batch', seal?, batchId?, netKg?}` | 部分/分封签净重确认 |
| `POST /api/settlements/:id/reopen` | `{reason?}` | 实际重开并作废依赖确认 |
| `POST /api/settlements/:id/credential` | `{group}` | 换新复核凭据并自动重开 |

### 调用示例

```bash
# 为 mu 柜机当前满箱排车（服务端按皮重区间与调度线判定）
curl -X POST http://127.0.0.1:8787/api/dispatch \
  -H 'content-type: application/json' \
  -d '{"cabinet":"mu","bin":"c1","truck":"V5","actor":"社区值班员"}'

# 集中点接收 K1，并查看最初签收与当前清算
curl -X POST http://127.0.0.1:8787/api/receptions/receive \
  -H 'content-type: application/json' -d '{"seal":"K1","hub":"N"}'

# 结算 s84 按新凭据 wg-2 重新确认整组总量
curl -X POST http://127.0.0.1:8787/api/settlements/s84/confirm \
  -H 'content-type: application/json' -d '{"scope":"group","actor":"结算岗"}'
```

---

## 5. 持久化与部署

- 默认**纯内存**账本：每次启动状态为空，适合评测/联调一次性喂料，也避免跨场景串状态。
- `--data-dir ./data`（或 `DATA_DIR`）启用 `journal.json` 原子落盘（追加事件合并写入、
  临时文件+rename），启动自动重放恢复；`data/` 已在 `.gitignore`。
- 服务默认只绑定 `127.0.0.1`；如需局域网终端接入，用 `--host 0.0.0.0` 并自行评估网络边界。
  HTTP 层对本机联调工具放开了 CORS（`*`），未实现登录鉴权——定位为社区/场站本地可信网络内部系统。
- 项目不监听/不依赖任何外部服务、数据库或 npm 包；进程异常退出后可用同一 `DATA_DIR` 恢复。

## 6. 测试

```bash
npm test
```

- `test/inputs.test.mjs`、`test/peer.test.mjs`：仓库自带资料关系与 TCP/HTTP 工具基线测试（保持不变）。
- `test/scenario.test.mjs`：用真实 `tools/device-feed.mjs send` 把 `inputs.json` 全流送入
  进程内 HTTP 服务，并覆盖：满载判定与迟到重量归属、幂等重发、排单唯一/409、空箱禁排、
  取消→风险待找回→找回排车、司机签收、中转互斥与槽位/车斗歧义、TCP 轮询与 command 回执、
  `server.mjs` 启动与控制台首页、争议补秤/封签核对/重新接收、结算重开与部分份额确认、看板三分类。

## 7. 目录

```
src/domain.mjs       账本、幂等接入、纯投影、满载/谱系/保管权/争议/结算/看板推导
src/operations.mjs   人工办理操作与业务校验（DomainError 状态码/错误码）
src/http.mjs         HTTP 路由、/packets 接入、JSON API、静态控制台
src/server.mjs       启动入口、参数、持久化、--peer 挂载
src/terminal.mjs     TCP poll/command 客户端与 TerminalManager
src/cli.mjs          replay 报告 / poll 命令
public/index.html    中文本地工作台（原生 JS，零依赖）
tools/               资料查看/HTTP 发送端与 TCP 设备替身（随仓库提供）
test/                基线测试与 scenario.test.mjs 业务场景测试
inputs.json          合成联调资料
```

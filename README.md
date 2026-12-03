# 药品回收箱的封箱交接与净重清算

## 现场资料

这里的设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和不同终端的时序字段各自保留。

`bins` 为可替换箱体和皮重区间。`cabinetLogs` 从投递口设备导出，`present` 为箱体到位，其余消息有些缺少箱体号。`weighing` 给称台、毛重和稳定标志。`vehicleReceipts` 是车辆封签扫描，和称重分开记录；`scaleChecks` 给已知误差或缺失的校验。不同设备时钟没有全局顺序。
`zones.pickupKg` 为装入物的净重调度线，`manifest` 记录车单的发放事实。`arrival` 为集中点接手的实物封签，`disputes` 是集中点发起的补秤办理。如有已校验独立秤，中心净重采用实收阶段的观测及箱体皮重区间。

`transitWire` 含车斗位与封签，`exit` 和 `enter` 分别来自不同现场，`reseal` 为现场将一批实物换到新容器。`weighGroups` 只有整组毛重事实，不能直接证明逐件净重。`settleWire` 表示中心持有的结算凭据与后续称台复核来件。对一张收货单可以办理部分净重确认。

## 运行

使用 Node.js 24 与 npm，无需安装第三方服务或 npm 包。用以下命令查看设备来件并检查资料和联调发送端。

    npm test
    node tools/device-feed.mjs show inputs.json cabinetLogs

发送端接收 JSON 文件中的对象数组。每次请求向提供的本机地址发送一个 `{stream, record}` JSON。使用 `send` 动作，并在流名后传入本机接收地址，即可将来件依文件顺序逐条送达。接收端的非 2xx 响应会停止发送。

## 本地终端通讯

设备替身监听本机回环地址。可在不同终端分别运行，端口 0 时输出系统分配的端口。

    node tools/fixture-peer.mjs inputs.json

通讯使用 TCP，一行一个 UTF-8 JSON 对象。来件流可按记录偏移读取，相同偏移重复读取得到相同记录。发给替身的请求包含 `op`、`stream`、`offset`、`limit`。读取用 `op=poll`，`offset` 从 0 开始，`limit` 是本次最大记录数。设备逐行返回 `kind=input`、`stream`、`offset` 与原 `record`。一页最后以 `kind=end` 返回 `next` 与 `complete`。偏移只是传输位置，各现场设备的消息身份以资料字段为准。

发出控制或办理送达命令时使用 `op=command`，附请求 `id` 与业务 `data`。终端把收到的原命令写到标准输出，并回复同一 `id` 的 `kind=transport-ack`。该收讫回执仅表示终端收到字节。业务状态、动作结果或实物证明仍以对应现场来件为准。

可把不同时间到达的记录放在一个文件的不同数据流中，也可为各设备进程提供不同资料文件。替身只交换所给来件，不推导设备动作或业务结果。基线测试会启动本机 TCP 及 HTTP。

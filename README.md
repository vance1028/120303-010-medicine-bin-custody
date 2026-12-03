# 药品回收箱的封箱交接与净重清算

## 现场资料

这里的设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和不同终端的时序字段各自保留。

`bins` 为可替换箱体和皮重区间。`cabinetLogs` 从投递口设备导出，`present` 为箱体到位，其余消息有些缺少箱体号。`weighing` 给称台、毛重和稳定标志。`vehicleReceipts` 是车辆封签扫描，和称重分开记录；`scaleChecks` 给已知误差或缺失的校验。不同设备时钟没有全局顺序。
`zones.pickupKg` 为装入物的净重调度线，`manifest` 记录车单的发放事实。`arrival` 为集中点接手的实物封签，`disputes` 是集中点发起的补秤办理。如有已校验独立秤，中心净重采用实收阶段的观测及箱体皮重区间。

## 运行

使用 Node.js 24 与 npm，无需安装第三方服务或 npm 包。用以下命令查看设备来件并检查资料和联调发送端。

    npm test
    node tools/device-feed.mjs show inputs.json cabinetLogs

发送端接收 JSON 文件中的对象数组。每次请求向提供的本机地址发送一个 `{stream, record}` JSON。使用 `send` 动作，并在流名后传入本机接收地址，即可将来件依文件顺序逐条送达。接收端的非 2xx 响应会停止发送。

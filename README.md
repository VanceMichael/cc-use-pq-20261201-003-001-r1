# 场馆翻台与入场服务

这是一套同一场馆内协调展会、演出和赛事的服务端程序。排期考虑布展、开放和撤展三个时段，以及不同区域共用的人员、电力和卸货口。临近换场时，运营人员可以看到下一场为什么还不能入场、哪辆车还未离场、哪些检测尚未完成。

## 运行

使用 Node.js 22.13 或更新的 22.x 版本，服务使用 Node 自带的 SQLite。开发依赖由锁文件锁定。运行环境预装依赖后使用 npm run build 编译，npm test 执行测试，npm run acceptance 启动一个临时服务并走完交接和恢复场景。

无参数 npm start 会在本机环回地址启动一个合成场馆，使用内存数据库。演示不会创建正式数据，也不会输出操作员令牌。

启动正式入口时，提供站点配置和数据库文件。用 VENUE_OPERATORS_FILE 指定仓库之外的操作员 JSON 文件。文件结构为 operators 数组，每项包含 id、role、token。token 应是独立生成的、至少 24 个字符的随机令牌。操作角色可取 organizer、logistics、facilities、electrical、inspector、gate。测试与示例会在运行时为合成账户生成临时令牌。

运行 npm start -- SITE_JSON DATABASE_FILE。默认监听 127.0.0.1:8080，HOST 和 PORT 可在部署环境配置。把服务暴露给远程客户端时，在部署层配置 TLS。修改站点拓扑需要新数据库或单独的数据迁移，已有数据库会校验站点配置指纹。

站点配置包含 zones、docks、crewPools、powerBuses。后三项的元素为 id 和 capacity。每个 zone 提供 id、name、kind、personLimit、dock、crewPool、powerBus，最后三项引用相应资源的 id。kind 取 hall、outdoor 或 court。

同一展厅还可以声明可选的分区拓扑，用于东、西分区错峰交接；不配置这些字段时，服务完全保持原来的整厅工作方式：

- `sections`：分区数组，每项含 `id`、`zoneId`（所属展厅）、`name`，可选 `personLimit`、`places`、`directEntry`（直达该分区的车辆入口 id）。
- `corridors`：两区共用通道数组，每项含 `id`、`name`、`sectionIds`（通道两侧的两个分区 id），可选 `zoneId`。
- `entrances`：车辆入口数组，每项含 `id`、`name`，以及 `sectionId`（直达入口）或 `corridorId`（经共用通道）。

配置解析同时接受 `partitions/areas`、`passages/aisles/walkways`、`entries/vehicleGates` 等别名键。修改站点拓扑需要新数据库或单独的数据迁移，已有数据库会校验站点配置指纹。

## 接口

所有写入走 POST /v1/commands。请求包含 commandId、type、data 和可选的 expectedVersion。写命令与运营查询携带 Authorization 请求头，格式为 Bearer 和该操作员的令牌。时间采用整数 UTC 分钟。工作时段使用左闭右开区间，操作时间由服务时钟给出。

- 排期使用 schedule、revise、cancel、close-zone。修改活动时须带活动修订号。成功改期会迁移尚未核销的票、撤下旧车辆预约，并形成新版通知。
- 物流使用 dock-reserve、dock-withdraw、dock-arrive、dock-depart 和 dock-expire。到达必须校验车辆和预约。预约时间过了仍未离场的车辆继续占用卸货位。
- 交场使用 handoff-start、handoff-sign、handoff-block、handoff-resolve、handoff-release。清运签收后可签保洁与断电，验收需看到两者的凭据。新发现的障碍会撤掉验收签收。清场时仍有登记车辆或未退出观众会拦住放行。
- 接场使用 fitout-start、fitout-measure 和 fitout-accept。用电、布置和通道测量按职责登记。同类结果以最新记录为准，历史结果保留。设施交场和入场前检测由不同人员负责。
- 入场使用 ticket-issue、ticket-void、gate-open、gate-close、gate-hold、gate-lift、gate-scan、gate-exit。放行需要有效排期、接场验收、上场交场和开放时段。临时暂停只拦入场，离场仍可登记。
- 公开查询 GET /v1/public/schedule 与 GET /v1/public/notices 提供活动和变更动态。运营查询 GET /v1/operations、/v1/events/:id、/v1/zones/:id、/v1/docks/:id、/v1/gates/:id 显示当前操作所需资料。/v1/inbox 展示角色待办，notice-acknowledge 确认可见回执。/v1/audit 按事务版本读审计明细。
- 分区交接使用 section-register 登记分区用途与区间，section-start、section-sign（clear/clean/isolate/inspect 四步）、section-clear（一次性清场结果）、section-block、section-resolve、section-release 管理每个分区各自的清场与交付。handoff-start/sign/block/resolve/release 携带可选 `sectionId` 时等价于对应分区操作。
- 共用通道使用 corridor-register、corridor-inspect（带 receipt 与 pass）、corridor-block（登记障碍）、corridor-resolve、corridor-open（放行）、corridor-close。通道在通过检查、无未处理障碍并放行后才可供车辆路线使用；新障碍会使既有检查失效，重新放行前必须处理障碍并重新检查。
- 分时凭证使用 access-grant（kind 为 passage 或 door，带 start/end 窗口，可绑定 bookingId/vehicle/section）与 access-revoke。进车时校验匹配的通行凭证，gate-open 携带 grantId 时校验开门凭证窗口。
- 分区能力复用既有命令的可选字段：dock-reserve 的 data 可带 `sectionId` 与 `route`（`{via:'direct', entryId}` 或 `{via:'corridor', corridorId}`，也接受扁平 corridorId/entryId）；ticket-issue 可带 `sectionId`；fitout-start/measure/accept 与 gate-open/close/hold/lift/scan 可带 `sectionId`，按分区记录测量、通道确认与开门。
- 分区查询 GET /v1/sections（别名 /v1/partitions、/v1/areas）、GET /v1/sections/next（下一个可能放行的区域）、GET /v1/sections/:id、GET /v1/corridors（别名 /v1/passages、/v1/aisles）、GET /v1/corridors/:id（含通道两侧作业 affected.sides）、GET /v1/grants。/v1/operations 响应新增 sectionBoard，内含 sections、corridors、blockedCorridors、nextReleasable、grants 与 bindings（已放行预约/票绑定到的分区、通道和入口）。

## 分区错峰交接规则

同一展厅的东、西分区可以分别交付：前一场某分区完成清场并 section-release 后，下一场绑定该分区的直达车辆即可进车、该分区可开始接场；未交付分区继续保留前一场的登记车辆与观众占用，绑定该分区的进车与接场仍被 TURNOVER_PENDING 拦住。分区放行时按该分区绑定的 inside 车辆和 inside 观众计数，未绑定分区的整厅占用仍由原 handoff 流程处理。

经共用通道的车辆除分区已交付外，还要求通道处于 open（已检查、无未解决障碍）状态；直达东门的车辆只要求目标分区已交付。通道障碍登记后，GET /v1/corridors/:id 的 affected 会列出通道两侧各活动的分区流程、测量、闸门、车辆与在场观众。

下一场在同一张活动排期内可分区开放：每个分区各自完成 power/layout/egress 测量并 fitout-accept、完成 section-channel-confirm 后，该分区的 section gate 才能 gate-open 并 gate-scan 观众。票与车辆在登记/首次分区扫码时绑定 sectionId，此后任何另一分区的签放都不会改写其归属。观众总人数仍按活动 audienceLimit（不超过整个展厅 zone.personLimit）统一计算，各分区入场之和不得超过该承诺。

同一个 commandId 和相同业务内容在重启后重发，返回第一次的结果。换人或改参数须使用新编号。修改前可用 expectedVersion 校验自己读到的整体版本。动作执行、审计和通知一起提交。业务校验失败时不会留下部分修改。审计分页以事务为单位，单页不会截断同一事务的事件。


# pcie-aer-error-recovery-validator

用 Node.js 24.16.0 对 PCIe AER 恢复流程做**确定性仿真与验证**：输入 correctable / non-fatal / fatal AER、root port、设备 reset、DMA 映射、hotplug 与驱动事件，计算每个设备的可用状态和重初始化顺序，识别“reset 后旧 DMA 请求仍指向旧内存”“热插拔后上层队列仍访问旧 BAR”等边界问题，并输出错误访问、残留映射与恢复动作。

> **安全与边界声明：本项目是纯软件的事件回放 / 策略校验器，不访问任何真实 PCIe 设备。**
> 它不打开 `/sys/bus/pci`、不发起 ioctl、不读写配置空间或 BAR 寄存器、不加载内核模块，也不依赖任何硬件或特权。所有设备、BDF、BAR、DMA 地址与内存页都是场景 JSON 中的模拟数据。

## 背景：要验证的故障链

真实事故中典型的恢复缺口被建模为可判定的状态问题：

1. 设备先上报 correctable AER（如 Receiver Error / Replay Timer Timeout），随后上报 non-fatal（如 Bad TLP / Unsupported Request）或 fatal（如 Data Link Protocol Error）。
2. Root port 转发 AER，驱动执行 reset（FLR；失败时升级为 Secondary Bus Reset，再失败升级为 hotplug replug / driver reload）。
3. Reset / 热插成功后设备进入新的 **epoch（代次）**：BAR 代次递增，旧 DMA 映射属于旧 epoch。
4. 部分 reset 前入队的 DMA 请求在恢复后才执行，仍引用旧映射 / 旧内存 → `stale_dma_generation` 或 `stale_dma_use_after_unmap`。
5. 上层队列缓存了旧 BAR 指针/代次，热插拔完成后继续访问 → `stale_bar_generation` 或 `bar_access_removed`。
6. 驱动未 unmap 的旧映射成为**残留映射**；规划器据此生成 teardown / remap / BAR 刷新 / 队列重启 / 晚到请求排空等恢复动作，并给出父设备优先的重初始化顺序。

## 环境与运行

- Node.js **24.16.0**（开发与测试均在该版本验证；`package.json` 声明 `engines.node >=24.0.0`）
- 零第三方依赖，仅使用 Node 内置模块（`node:test`、`node:assert`、`node:child_process`、`node:fs` 等）

```bash
# 运行全部测试（等价于 npm test）
node --test

# 运行内置头条场景的人类可读报告
node src/cli.js --demo --format text

# 校验任意场景 JSON，输出 JSON 报告
node src/cli.js scenarios/02-nonfatal-stale-dma.json

# 文本格式 + 严格模式：verdict=fail 时退出码为 1（可用于 CI）
node src/cli.js scenarios/06-reset-failure-unresolved.json --format text --strict
```

也可以 `npm test`、`npm run demo`、`npm run validate -- scenarios/02-nonfatal-stale-dma.json`。

## 内置场景

| 文件 | 覆盖点 | 期望 verdict |
| --- | --- | --- |
| `scenarios/01-correctable-only.json` | 仅 correctable AER；不 reset、不重初始化；正常 DMA/BAR 访问 | `pass`，端点 `degraded` |
| `scenarios/02-nonfatal-stale-dma.json` | correctable+non-fatal；FLR 成功；晚到旧 DMA（含 unmap 后 + 旧内存被回收）；旧 BAR 访问；完整清理恢复弧 | `warn`，4 条错误访问，2 条残留均已解决 |
| `scenarios/03-fatal-reset-failure-escalation.json` | fatal；两次 FLR 失败（failed/timeout）→ Secondary Bus Reset 成功；晚到 DMA；完整恢复 | `warn`，升级链与重置历史可追溯 |
| `scenarios/04-hotplug-old-bar.json` | 热拔后旧 BAR/旧 DMA 访问；重插（新 BDF、BAR 基址迁移）；缓存刷新与映射重建 | `warn`，含 `bar_access_removed` / `dma_to_removed_device` |
| `scenarios/05-driver-reload.json` | non-fatal + FLR + 驱动 remove/reload；driverGeneration 递增；映射与队列重建 | `warn` |
| `scenarios/06-reset-failure-unresolved.json` | fatal + 两次 FLR 失败且无升级；设备不可用；推荐 SBR 升级 | `fail`，`--strict` 退出 1 |

## 场景 Schema

顶层字段：

- `name` / `description`：场景标识与说明。
- `policy.resetRetryLimit`：reset 重试上限（默认 2，仅用于策略记录）。
- `devices[]`：拓扑节点。字段 `id`（必填且唯一）、`bdf`、`type`（`root-port` / `switch` / `endpoint` 等）、`parentId`（构成树，root port 可为 `null`）、`driver`、`bars[]`（`{ index, size, base }`）。
- `queues[]`：上层队列。`{ id, deviceId, name, running?, cachedBar: { index } }`；队列初始 BAR 缓存代次为 0。
- `mappings[]`：初始 DMA 映射。`{ id, deviceId, dmaAddress, size, direction, backingId }`，代次为设备初始 epoch 0。
- `backingMemory[]`：模拟内存页 `{ id, recycled }`。
- `events[]`：按数组顺序回放（顺序即因果序，`t` 仅为时间戳标签）。

事件类型：

| `type` | 关键字段 | 引擎行为 |
| --- | --- | --- |
| `aer_error`（别名 `aer`） | `deviceId`, `severity: correctable\|non_fatal\|fatal`（也接受 `nonfatal`/`non-fatal` 等）, `code`, `rootPortId/source?` | 分类计数、更新设备严重度与状态；未知 code 给 warning |
| `root_port`（别名 `rootport`） | `deviceId`, `action: aer_forward\|link_down\|link_up\|bus_reset` | 记录 root port 动作；`link_down/up` 切换链路；`bus_reset` 成功时推进其全部下游设备 epoch |
| `reset`（别名 `device_reset`） | `deviceId`, `method: flr\|warm_reset\|cold_reset\|secondary_bus_reset\|hotplug_replug\|driver_reload`, `outcome: succeeded\|failed\|timeout`, `attempt?`, `error?`, `issuedBy?` | 成功则推进 epoch 并使旧映射成为残留；SBR 会连带推进父桥下游总线上的全部设备（含兄弟）；失败记录失败计数与最终失败状态 |
| `hotplug` | `deviceId`, `action: unplug/remove` 或 `plug/add`（别名 `disconnect/eject/connect/insert/replug`）, `slot?`, `bdf?`, `bars?` | 拔：设备移除、BAR 撤销、活动映射记残留；插：新实例、epoch+1、可带新 BDF/BAR |
| `driver_event`（别名 `driver`） | `deviceId`, `action: probe\|remove\|reload\|resume\|suspend\|reset_prepare\|device_enable\|device_disable\|queue_stop\|queue_start\|queue_drain\|bar_cache_refresh\|quarantine_request`, `queueId?`, `bar?` | 维护驱动绑定/代次、BAR 使能、队列运行态与 BAR 缓存刷新 |
| `queue_event`（别名 `queue`） | `queueId`, `action: stop\|start\|drain\|refresh_bar` | 同上，面向单个队列 |
| `dma_map` | `deviceId`, `mappingId`, `dmaAddress?`, `size?`, `direction?`, `backingId?` | 以当前 epoch 建立活动映射 |
| `dma_unmap` | `mappingId` | 标记 unmapped 并解决对应残留记录 |
| `dma_request`（别名 `dma`） | `requestId`, `phase: enqueue\|execute`, `mappingId?`, `dmaAddress?`, `queueId?`, `deviceId?` | enqueue 记录快照；execute 时按当前 epoch/映射状态/BAR 上下文判定；跨 reset 的请求标记 `late`/`crossedReset` |
| `bar_access`（别名 `bar`） | `queueId`, `bar?`, `offset?`, `width?`, `direction?` | 用队列缓存的 BAR 代次与当前 BAR 代次比对 |
| `memory_recycle` | `backingId` | 标记旧内存页已回收复用，用于增强 use-after-unmap 证据 |

AER code 目录见 `src/aer-catalog.js`，覆盖 Receiver Error、BadDLLP、Replay Timer Timeout、Advisory Non-Fatal、Malformed/Bad TLP、Unsupported Request、Poisoned TLP、Data Link Protocol Error、Surprise Down 等常见名称；场景的 `severity` 是权威分类（真实硬件中 Uncorrectable Severity 寄存器可配置），目录里的 `defaultSeverity` 仅作提示。

## 判定模型与报告

每个设备输出 `availability`：

- `available`：AER/reset/hotplug 恢复完成，epoch、BAR 缓存、DMA 映射、驱动与队列一致。
- `degraded`：仅 correctable AER，硬件已纠正，无需 reset。
- `recovering`：恢复已开始但软件上下文未闭环（残留映射、陈旧 BAR 缓存、队列未走 stop→start、晚到请求未排空等）。
- `unavailable`：致命错误未恢复、最终 reset 失败且无升级、驱动 remove 后未 rebind。
- `removed`：热拔后没有活动替换实例。

报告顶层字段：

- `verdict.status`：`pass`（无错误访问/残留且所有设备可用或降级）、`warn`（检测到错误访问但最终恢复闭环）、`fail`（存在不可用/移除设备、未解决残留或失败步骤）。
- `devices[]`：每设备的 BDF、类型、驱动绑定与 `driverGeneration`、`epoch`/`instance`、状态与原因、AER 计数、reset 历史、BAR、队列缓存、映射。
- `reinitializationOrder[]`：按拓扑父先子后排序的恢复设备（root port/bridge 为 `root-port-infrastructure`，故障设备为 `recovery-target`），每设备带 11 个标准步骤及 `done/missing/failed/not_required` 状态。
- `erroneousAccesses[]`：错误访问，常见 kind：
  - DMA：`stale_dma_generation`（旧 epoch 映射仍被使用）、`stale_dma_use_after_unmap`（unmap 后仍访问，含内存回收证据）、`dma_to_removed_device`、`unknown_dma_address`、`dma_unknown_device`。
  - BAR/队列：`stale_bar_generation`（队列缓存代次落后）、`bar_access_removed`、`bar_access_revoked`、`bar_pointer_uninitialized`、`access_on_stopped_queue`、`bar_access_unknown_queue`。
- `residualMappings[]`：残留映射记录（`stale_generation_after_reset` / `stale_generation_after_hotplug` / `active_mapping_on_removed_device`），带 `resolved` 与解决序号。
- `recoveryActions[]`：按回放顺序归一化的全部观测恢复动作（AER、root port、reset、hotplug、驱动/队列事件、DMA map/unmap、内存回收）。
- `requiredRecoveryActions[]`：规划器认为仍需补充的动作，含 `suggestedEvent`（可直接拼成场景事件）与升级链建议。
- `aerEvents[]`、`queues[]`、`warnings[]`、`summary`。

Reset 失败升级链由规划器自动推导：`flr/warm/cold` 失败 → 建议 `secondary_bus_reset`（经 root port/bridge）；SBR 失败 → 建议 `hotplug_replug`；hotplug 失败 → 建议 `driver_reload`；driver reload 仍失败 → `declare_permanent_failure`，设备判为 `unavailable`。

## 作为库使用

```js
import { validateScenario } from './src/index.js';
import { readFileSync } from 'node:fs';

const scenario = JSON.parse(readFileSync('./my-scenario.json', 'utf8'));
const report = validateScenario(scenario);

console.log(report.verdict.status);
for (const access of report.erroneousAccesses) {
  console.log(access.id, access.kind, access.detail);
}
```

导出还包括 `replay`（拿到带内部状态的 ctx）、`buildRecoveryPlan`、`formatText`、`AER_CATALOG` 与拓扑工具 `buildTopology/topoOrder/rootPortOf`。

## 测试覆盖

`test/` 下使用 `node:test`：

- `aer-catalog.test.js`：严重度别名、目录完整性、场景 01 correctable-only、未知 code 告警。
- `dma-stale.test.js`：场景 02 的晚到请求相关性（`late/crossedReset`）、unmap 后访问与内存回收证据、残留映射生命周期、不完整恢复时的必备动作。
- `recovery-order.test.js`：场景 03 失败升级成功、场景 06 失败判定与 SBR 建议、完整升级链参数化用例、SBR 影响整棵下游子树的顺序、拓扑排序与环检测。
- `hotplug.test.js`：场景 04 热拔/重插全链、仅热拔的 `removed` 判定、hotplug 动作别名。
- `driver-reload.test.js`：场景 05 驱动重载代次与映射/队列重建、remove 后未 rebind 的不可用判定。
- `cli.test.js`：六个场景经子进程 CLI 输出 JSON、`--demo`、`--format text`、`--help`、`--strict` 退出码、缺文件错误。

运行：

```bash
node --test          # 或 npm test
```

## 非目标

- 不模拟真实 AER 寄存器位定义、TLB/IOMMU 页表或 PCIe 链路训练时序；`t` 是逻辑标签，顺序由事件数组决定。
- 不替代内核 AER 驱动或硬件诊断工具；它验证的是恢复编排与状态一致性策略，可作为回归测试 / 场景文档 / 故障复盘夹具。

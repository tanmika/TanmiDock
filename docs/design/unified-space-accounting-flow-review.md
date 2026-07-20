# 统一空间计算能力规划与流转核查

## 一、规划目标

当前空间相关功能分别使用磁盘目录扫描、`StoreEntry.size`、`LibraryInfo.size` 和固定估算值。它们描述的对象、采集时间和完整程度不同，却在界面中共同显示为“占用空间”“释放空间”或“节省空间”，造成以下系统性问题：

- `td clean` 清理前遗漏 `_shared`，清理完成后再追加 `_shared`，同一操作前后数值不一致。
- `dashboard` 使用磁盘扫描，`status --all` 使用注册记录，当前机器分别显示约 70.2 GB 和 64.2 GB。
- `LibraryInfo.size` 的生成方式不统一，当前合计约 55.9 GB，无法与前两者比较。
- capacity、manual、link 内置清理分别理解待删除内容，磁盘删除和注册记录更新可能不同步。
- 项目容量与共享收益遗漏 `_shared`，健康检查也无法解释磁盘与注册记录的全部差额。

本规划建立统一空间计算能力，使所有模块基于同一组空间事实工作，同时明确区分以下指标：

1. **磁盘实际占用**：指定目录在测量时实际占用的空间。
2. **注册记录容量**：注册记录中保存的历史测量值。
3. **预计释放容量**：清理计划中将删除的物理目录在执行前的测量值。
4. **项目依赖容量**：项目引用的各平台内容和共享内容按版本去重后的容量。
5. **共享收益估算**：集中存储相对于每个项目独立保存一份内容所减少的容量。
6. **下载或复制需求估算**：未来操作可能新增的容量，必须标记为估算值。

统一能力不把不同指标合并成一个数字。每个结果必须携带来源、测量依据、完整程度和采集时间。

### 1.1 实施状态（2026-07-16）

当前实现完成以下内容：

- `SpaceService`、`SpaceMeter`、版本级清单、项目归属、共享收益和两类容量估算投入使用。
- dashboard、status、check、clean、link、reset、unlink 和 migrate 接入统一能力。
- 所有 Store 永久删除由 `CleanupExecutor` 执行，命令目录不再直接组合文件删除与 StoreEntry 删除。
- Config、Registry、清理日志和迁移日志使用刷新临时文件后原子替换的保存方式。
- audit 以最多 4 个版本并发检查；summary 仍只测量一次 Store 根目录。
- check 报告磁盘差异、待恢复清理或迁移日志，以及损坏日志。
- 软件包版本、配置版本、注册文件结构和 `gitLightweightDownload` 保持不变。

实施中明确采用两项细化规则：

- 迁移“当前实际占用”使用 `allocated + preserve`；迁移“目标需求估算”使用 `logical + preserve`，与复制普通文件和保留符号链接的行为一致。
- 平台库存在未知内容时自动保留 `_shared`；General 库可以删除已登记的 `_shared` 段，同时保留同版本未知内容。

## 二、变更边界

### 2.1 纳入范围

| 模块 | 调整内容 |
|---|---|
| `src/core/space/types.ts` | 定义统一空间值、Store 空间单元、快照、差异、清理计划和执行结果 |
| `src/core/space/meter.ts` | 统一目录测量、符号链接规则和平台回退行为 |
| `src/core/space/inventory.ts` | 将磁盘目录、StoreEntry、LibraryInfo 和项目引用组织为版本级空间清单 |
| `src/core/space/cleanup-planner.ts` | 按版本生成清理候选和不可变清理计划 |
| `src/core/space/cleanup-executor.ts` | 在全局锁内执行删除、验证结果并同步注册记录 |
| `src/core/space/cleanup-journal.ts` | 记录不可逆删除的执行状态，中断后进行前向恢复 |
| `src/core/space/estimator.ts` | 为下载和迁移返回带依据、完整程度和未知状态的容量估算 |
| `src/core/space/service.ts` | 对命令层提供统一查询和规划入口 |
| `src/core/registry.ts` | 保留注册数据存取；移出空间统计；注册文件改为原子替换保存 |
| `src/core/store.ts` | 保留 Store 目录和吸收能力；删除操作转由统一执行器调用 |
| `src/commands/clean.ts` | 使用清理候选、清理计划和统一执行器 |
| `src/commands/link.ts` | capacity 提示与内置清理复用统一能力；下载前使用明确的估算结果 |
| `src/commands/dashboard.ts` | 使用统一摘要展示磁盘实际占用、可回收容量和差异状态 |
| `src/commands/status.ts` | 使用统一摘要和项目归属报告，不再读取 LibraryInfo.size |
| `src/commands/check.ts` | 使用审计清单报告未登记目录、失效记录、容量变化和部分扫描 |
| `src/commands/migrate.ts` | 按实际复制规则计算目标容量并验证符号链接处理方式 |
| `src/commands/unlink.ts` | `--remove` 使用统一版本删除计划 |
| `src/commands/reset.ts` | Store 删除和注册记录同步使用统一执行器 |
| 测试目录 | 增加核心单元测试、命令集成测试、中断恢复测试和真实目录验收脚本 |

### 2.2 保持不变

- `package.json` 和 `package-lock.json` 的软件包版本保持不变。
- `CURRENT_CONFIG_VERSION`、配置迁移函数和现有配置字段保持不变。
- `gitLightweightDownload` 及其配置入口、命令行为、文档和测试保持不变。
- Store 的物理目录结构继续使用 `libName/commit/platform` 与 `libName/commit/_shared`。
- `StoreEntry.size` 字段继续保留，含义统一为“该 StoreEntry 最近一次采集的登记容量”。
- `LibraryInfo.size` 暂时保留原字段，不再参与任何空间计算。本规划不增加旧数据兼容分支，也不修改注册文件版本。
- 下载实现、平台判断和依赖解析不在本次重构中改变；下载容量估算只调整数据来源和结果表达。

### 2.3 明确排除

- 不建设长期空间历史数据库。
- 不增加后台定时扫描服务。
- 不加入磁盘配额、云端容量或网络流量统计。
- 不自动修复所有历史注册记录。完整审计先报告差异，修改动作由显式命令触发。
- 不把项目目录中的普通业务文件纳入 Store 空间统计。

## 三、当前架构与目标架构差异

### 3.1 当前组件关系

```mermaid
flowchart TD
    Dashboard["dashboard"] --> DiskTotal["store.getTotalSize<br/>磁盘 du"]
    Status["status"] --> RegistryStats["registry.getSpaceStats<br/>StoreEntry 求和"]
    StatusTree["status tree"] --> LegacySize["LibraryInfo.size 求和"]
    Clean["clean"] --> Unref["getUnreferencedStores<br/>排除 _shared"]
    Link["link capacity"] --> Unref
    Check["check"] --> OwnScan["自有递归扫描"]
    Migrate["migrate"] --> DiskTotal

    Clean --> OwnDelete1["命令内删除与计数"]
    Link --> OwnDelete2["另一套删除与计数"]
    Check --> OwnDelete3["另一套修复删除"]
    Reset["reset"] --> OwnDelete4["另一套 Store 删除"]
    Unlink["unlink"] --> OwnDelete5["另一套 Store 删除"]
```

当前结构有三个明显问题：

1. 统计来源由调用模块自行选择。
2. `_shared` 的生命周期属于版本，但清理选择以单个 StoreEntry 为单位。
3. 文件删除和注册记录更新散落在五条命令链路中。

### 3.2 目标组件关系

```mermaid
flowchart TD
    Commands["dashboard / status / clean / link / check / migrate / reset / unlink"] --> Service["SpaceService 统一入口"]

    Service --> Meter["SpaceMeter<br/>目录测量"]
    Service --> Inventory["SpaceInventory<br/>版本级空间清单"]
    Service --> Planner["CleanupPlanner<br/>纯计算清理计划"]
    Service --> Attribution["ProjectAttribution<br/>项目归属与共享收益"]

    Inventory --> Registry["RegistryManager<br/>只负责数据存取"]
    Inventory --> Meter
    Planner --> Inventory

    Commands --> Executor["CleanupExecutor<br/>统一删除执行"]
    Executor --> Journal["CleanupJournal<br/>前向恢复日志"]
    Executor --> Meter
    Executor --> Registry
    Executor --> Filesystem["Store 文件系统"]
```

目标结构中，命令层只负责：

- 收集用户参数。
- 调用统一查询或规划接口。
- 展示统一结果。
- 获取用户确认。
- 在全局锁内调用执行器。

命令层不再自行拼接目录、累加容量或直接组合 StoreEntry 删除逻辑。

## 四、领域模型

### 4.1 空间值

```typescript
export type SpaceBasis =
  | 'allocated'   // 文件系统报告的实际占用
  | 'logical'     // 文件长度求和
  | 'recorded'    // 注册记录中的历史值
  | 'estimated';  // 未来操作估算

export type SpaceQuality =
  | 'exact'
  | 'approximate'
  | 'partial'
  | 'stale';

export interface SpaceAmount {
  bytes: number;
  basis: SpaceBasis;
  quality: SpaceQuality;
  observedAt: number;
  capturedAt?: number;
  reason?: string;
}
```

约束：

- `bytes` 必须是有限的非负整数。
- `exact` 只用于本次调用成功测得且扫描完整的结果。
- 回退到文件长度统计时使用 `logical + approximate`。
- 部分目录读取失败时使用 `partial`，并在 `reason` 中保留失败摘要。
- 注册记录只使用 `recorded`，不能伪装成磁盘实际占用。
- `observedAt` 表示本次结果生成时间；只有能够证明原始采集时间时才填写 `capturedAt`。
- 历史 StoreEntry 没有独立测量时间，不能用 lastAccess 或本次读取时间伪造 capturedAt。
- 固定值或历史推导只使用 `estimated`。

### 4.2 版本级空间单元

```typescript
export interface StoreCommitId {
  libName: string;
  commit: string;
}

export type StoreLayout = 'platformed' | 'general' | 'unknown';

export interface StoreSegmentSpace {
  kind: 'platform' | 'shared';
  platform?: string;
  physicalPath: string;
  registryKeys: string[];
  registered?: SpaceAmount;
  measured?: SpaceAmount;
  projectRefs: string[];
  state: 'consistent' | 'unregistered' | 'missing' | 'changed';
}

export interface StoreCommitSpace {
  id: StoreCommitId;
  layout: StoreLayout;
  segments: StoreSegmentSpace[];
  libraryRecordPresent: boolean;
  state: 'consistent' | 'unregistered' | 'missing' | 'changed' | 'partial';
}
```

关键规则：

- 平台库由若干 `platform` 段和至多一个 `shared` 段组成。
- General 库的物理内容仍位于 `_shared`，在清单中只形成一个 `shared` 段，避免重复统计。
- `_shared` 的项目引用来自同版本所有平台 StoreEntry 的项目引用并集。
- 同一项目、同一版本、同一平台只计算一次，忽略不同 scope 或 linkedPath 造成的重复依赖记录。

### 4.3 Store 空间快照

```typescript
export interface StoreSpaceTotals {
  physical: SpaceAmount;
  registered: SpaceAmount;
  differenceBytes: number;
  reclaimable?: SpaceAmount;
}

export interface StoreSpaceSnapshot {
  id: string;
  storePath: string;
  mode: 'summary' | 'targeted' | 'audit';
  createdAt: number;
  commits: StoreCommitSpace[];
  totals: StoreSpaceTotals;
  issues: SpaceIssue[];
}
```

三种扫描模式用于控制性能：

| 模式 | 行为 | 使用者 |
|---|---|---|
| `summary` | 测量 Store 根目录总占用；按注册记录构建版本分组；不逐目录测量 | dashboard、status |
| `targeted` | 在 summary 基础上精确测量选中的版本或平台目录 | clean、capacity、reset、unlink |
| `audit` | 枚举磁盘和注册记录，逐项核对存在性与容量 | check、发布验收 |

**警告：不能让 dashboard 每次逐项执行数百次 `du`。** 当前机器有数百个 StoreEntry，普通展示必须使用 `summary`；完整差异分析只由 `check` 或显式审计触发。

summary 中的可回收容量只能来自登记值，因此必须标记为 `recorded`，界面显示“约可回收”。用户进入 clean 后，targeted 模式测量实际目标，再生成可确认的预计释放容量。

## 五、统一接口

### 5.1 测量接口

```typescript
export interface MeasureOptions {
  preferredBasis: 'allocated' | 'logical';
  symlinkPolicy: 'preserve' | 'follow';
  timeoutMs?: number;
}

export interface SpaceMeter {
  measureDirectory(path: string, options: MeasureOptions): Promise<SpaceAmount>;
}
```

规则：

- Store 实际占用使用 `allocated + preserve`。
- 项目独立副本估算使用 `logical + follow`。
- Store 迁移必须采用与复制实现相同的符号链接规则。
- 系统命令失败时允许回退，但返回结果必须标记为 `approximate` 或 `partial`。

### 5.2 清单接口

```typescript
export interface BuildSnapshotOptions {
  mode: 'summary' | 'targeted' | 'audit';
  targets?: StoreCommitId[];
}

export interface SpaceInventoryService {
  buildSnapshot(options: BuildSnapshotOptions): Promise<StoreSpaceSnapshot>;
  getProjectReport(projectHash: string): Promise<ProjectSpaceReport>;
  getSharingReport(): Promise<SharingSpaceReport>;
}
```

### 5.3 清理规划接口

```typescript
export type CleanupReason =
  | 'unreferenced'
  | 'unused'
  | 'capacity'
  | 'manual'
  | 'reset'
  | 'unlink'
  | 'repair';

export interface CleanupSelection {
  id: StoreCommitId;
  platforms: string[] | 'all';
}

export interface BuildCleanupPlanRequest {
  reason: CleanupReason;
  selections: CleanupSelection[];
  requireUnreferenced: boolean;
}

export interface CleanupGroupPlan {
  id: StoreCommitId;
  deleteKind: 'commit' | 'platforms' | 'registry-only';
  paths: string[];
  storeKeys: string[];
  libraryKey?: string;
  expectedRelease: SpaceAmount;
  preconditions: CleanupPrecondition[];
}

export interface CleanupPlan {
  id: string;
  reason: CleanupReason;
  createdAt: number;
  groups: CleanupGroupPlan[];
  expectedRelease: SpaceAmount;
  warnings: string[];
}

export interface CleanupPlanner {
  buildPlan(
    request: BuildCleanupPlanRequest,
    snapshot: StoreSpaceSnapshot
  ): CleanupPlan;
}
```

计划生成规则：

1. 选择 General 库时删除整个版本目录。
2. 选择一个平台库的全部平台时删除整个版本目录，`_shared` 只测量和计算一次。
3. 只选择部分平台时删除对应平台目录，保留 `_shared`。
4. `_shared` 不能作为独立选择项。
5. 只有注册记录、没有磁盘目录时生成 `registry-only`，预计释放为精确的 0 B。
6. 只有磁盘目录、没有注册记录时生成版本级删除计划并标记警告。
7. `requireUnreferenced=true` 时，任一目标仍有项目引用都拒绝生成可执行计划。
8. `reset`、`unlink` 和 `repair` 需要由调用方先完成项目引用处理，再使用 `requireUnreferenced=false` 的显式计划。
9. 计划生成器只消费 targeted 快照，不直接读取文件系统或注册文件，保证相同输入必然得到相同计划。
10. 版本目录包含未识别子目录时，自动清理不得生成整个版本删除组；计划保留 shared 和未知内容，并报告需要 audit。manual、reset 或 repair 只有在界面明确展示未知内容后才能选择整个版本。
11. 所有删除目标必须经过目录包含关系校验，规范化后仍位于当前 Store 根目录内；库名、commit 或注册键不能直接拼接成未经验证的删除目标。

capacity 的候选和排序规则：

- 可回收总量由所有无引用平台段组成；某版本全部平台均无引用时，再加入该版本 shared。
- “清理一半”以完整可回收总量的一半为目标，按候选段进入无引用状态的时间升序选择。
- 版本全部平台同时进入候选时，shared 随最后一个被选平台加入，不独立参与排序。
- 一个版本各平台的无引用时间不同时，平台可以分别进入候选；只有计划最终覆盖全部剩余平台时才能包含 shared。
- 没有 unlinkedAt 的从未引用内容使用 createdAt；时间无效时放在最后并产生 warning。

### 5.4 执行接口

```typescript
export interface CleanupExecutionResult {
  planId: string;
  status: 'completed' | 'partial' | 'failed';
  released: SpaceAmount;
  succeeded: CleanupGroupResult[];
  failed: CleanupGroupFailure[];
}

export interface CleanupExecutor {
  execute(plan: CleanupPlan): Promise<CleanupExecutionResult>;
  recoverPending(): Promise<CleanupRecoveryResult[]>;
}
```

执行器只能在全局锁内调用。执行器必须重新验证计划前置条件，不能盲目信任确认前生成的清理计划。

## 六、关键数据流

### 6.1 Store 摘要查询

```mermaid
sequenceDiagram
    participant Command as "dashboard / status"
    participant Space as "SpaceService"
    participant Registry as "RegistryManager"
    participant Meter as "SpaceMeter"

    Command->>Space: "请求 summary 快照"
    Space->>Registry: "读取 StoreEntry、项目与 LibraryInfo"
    Registry-->>Space: "注册数据"
    Space->>Meter: "测量 Store 根目录"
    Meter-->>Space: "实际占用与测量质量"
    Space->>Space: "按版本分组并计算登记容量、差额、项目归属"
    Space-->>Command: "同一结构的空间摘要"
    Command->>Command: "按字段语义展示"
```

执行前后差异：

| 内容 | 当前 | 调整后 |
|---|---|---|
| dashboard 总占用 | 磁盘扫描 | summary.physical |
| status 总占用 | StoreEntry 求和 | summary.physical |
| 登记容量 | 未展示或混入总占用 | summary.registered，名称明确 |
| 两者差额 | 无法解释 | summary.differenceBytes + issues |
| 项目容量 | 平台 StoreEntry 直接求和 | 平台去重 + 版本共享内容一次 |
| 共享收益 | `_shared` 引用数恒为零 | 采用同版本项目引用并集 |

### 6.2 清理预览与执行

```mermaid
sequenceDiagram
    participant User as "用户"
    participant Command as "clean / link capacity"
    participant Service as "SpaceService"
    participant Planner as "CleanupPlanner"
    participant Executor as "CleanupExecutor"
    participant Journal as "CleanupJournal"
    participant Registry as "RegistryManager"
    participant FS as "Store 文件系统"

    User->>Command: "选择策略或清理项"
    Command->>Service: "获取清理候选"
    Service-->>Command: "版本级候选，shared 为附属内容"
    Command->>Service: "请求生成清理计划"
    Service->>FS: "只测量计划目标"
    Service->>Planner: "传入选择和 targeted 快照"
    Planner-->>Service: "不可变计划与预计释放容量"
    Service-->>Command: "返回清理计划"
    Command->>User: "展示并确认同一份计划"
    User-->>Command: "确认"
    Command->>Executor: "在全局锁内执行计划"
    Executor->>Executor: "重新验证引用与目录状态"
    Executor->>Journal: "写 prepared 状态"
    loop 每个版本组
        Executor->>FS: "删除版本目录或选中平台目录"
        FS-->>Executor: "删除结果"
        Executor->>FS: "验证目标是否消失"
        Executor->>Registry: "删除对应 StoreEntry 与 LibraryInfo"
        Registry-->>Executor: "原子保存结果"
        Executor->>Journal: "记录组完成"
    end
    Executor->>Journal: "标记 completed 并清除日志"
    Executor-->>Command: "实际成功组、失败组和释放容量"
    Command-->>User: "显示完成或部分完成"
```

清理输出规则：

- 预览显示 `CleanupPlan.expectedRelease`。
- 执行完成显示成功删除组在删除前测得的容量之和。
- 目录不存在但注册记录存在时显示“清理失效记录，释放 0 B”。
- 测量失败但删除成功时，完成信息显示“释放容量未知”，不能将登记容量冒充实际释放。
- 任一组失败时状态为 `partial`，失败组注册记录保持不变。

### 6.3 中断恢复

现有 `Transaction` 以回滚为主，适合链接、移动和可恢复操作。Store 删除不可逆，不能加入同一回滚模型。

```mermaid
stateDiagram-v2
    [*] --> Prepared: "计划确认后写日志"
    Prepared --> Deleting: "开始处理版本组"
    Deleting --> FilesRemoved: "目录删除并验证不存在"
    FilesRemoved --> RegistrySaved: "注册记录原子保存"
    RegistrySaved --> Prepared: "继续下一组"
    Prepared --> Completed: "全部组完成"
    Completed --> [*]: "删除恢复日志"

    Deleting --> Failed: "删除失败"
    FilesRemoved --> RecoveryNeeded: "保存注册记录失败或进程中断"
    RecoveryNeeded --> RegistrySaved: "下次启动按磁盘状态前向补齐"
    Failed --> [*]: "保留磁盘与注册记录，报告失败"
```

恢复规则：

1. 目标目录仍存在：保留注册记录，不自动继续删除，记录失败状态。
2. 目标目录已经不存在：按日志删除对应注册记录并原子保存。
3. 日志与当前 Store 根目录不一致：停止恢复并报告，禁止修改其他目录。
4. 日志损坏：保留文件并报告，禁止猜测恢复动作。
5. 恢复完成后输出计划编号、目标版本、磁盘状态、注册记录修改和最终状态。
6. 恢复前再次验证所有目标位于日志记录的 Store 根目录内，任何越界目标都会使整份日志停止执行。

**警告：注册文件当前使用直接覆盖写入。** 清理执行器需要依赖原子保存，否则进程中断可能同时损坏注册文件和留下不完整恢复状态。原子保存应使用同目录临时文件、刷新写入并重命名替换，不改变注册文件结构。

## 七、各模块调整后的职责

### 7.1 RegistryManager

保留：

- 加载、查询、更新和保存注册数据。
- StoreEntry、LibraryInfo 和项目引用的基本增删改查。
- 注册文件锁和原子保存。

移出：

- `getSpaceStats()`。
- `getProjectSize()`。
- `getStoresForHalfClean()`。
- 所有基于 `size` 的业务统计。

`getUnreferencedStores()` 可以保留为底层引用查询，但命令层不能再直接用它计算容量或形成删除集合。

### 7.2 SpaceService

负责：

- 将注册数据和文件系统映射为统一版本级清单。
- 提供 summary、targeted、audit 三种快照。
- 提供项目依赖容量和共享收益报告。
- 提供清理候选和清理计划。
- 提供复制或下载需求估算的统一结果类型。

不负责：

- 用户交互。
- 命令文案。
- 依赖解析和下载。
- 修改配置。

### 7.3 CleanupExecutor

负责：

- 检查全局锁调用条件。
- 重新验证引用和目标目录。
- 写入前向恢复日志。
- 删除物理目录。
- 验证删除结果。
- 同步 StoreEntry 和 LibraryInfo。
- 原子保存注册文件。
- 返回部分成功的结构化结果。

所有 Store 永久删除入口最终都应调用该执行器，禁止命令模块直接 `fs.rm(commitPath)` 后自行删除注册记录。

### 7.4 命令层

| 命令 | 调整后的行为 |
|---|---|
| dashboard | 展示实际占用、登记容量差异、完整可回收容量摘要 |
| status | 使用同一实际占用；项目容量和共享收益从统一归属报告读取 |
| clean | 版本级候选；manual 不允许单独选择 `_shared`；预览和执行共享计划 |
| link | capacity 使用完整可回收容量；内置清理调用统一执行器 |
| check | audit 模式列出未登记、缺失、变化和部分测量；显式修复使用执行器 |
| migrate | 使用复制需求估算；复制规则与测量的符号链接策略一致 |
| reset | 清理项目引用后生成显式版本删除计划 |
| unlink | `--remove` 在引用移除后生成显式版本删除计划 |

## 八、结构性风险警告

### 8.1 手动清理交互对象发生变化

当前 manual 直接展示 StoreEntry，导致 `_shared` 作为独立项默认勾选。调整后交互对象改为版本级候选，可在版本内选择平台，但 `_shared` 只作为附属容量展示。

**警告：这是用户可见的交互结构变化。** 现有命令参数不变，但选项层级和数量会改变，必须增加命令级输出测试和人工终端复测。

### 8.2 status 的数值会发生明显变化

项目依赖容量加入 `_shared` 后会增加，共享收益也会增加；总占用改用磁盘测量后将与 dashboard 一致。

**警告：数值变化代表语义修正，不应通过保留旧算法维持历史显示。** 文档需要同步解释“实际占用、登记容量、项目依赖容量、共享收益估算”的区别。

### 8.3 完整审计可能较慢

当前机器有数百个 StoreEntry。audit 模式若逐项执行系统命令，耗时会明显增加。

控制方式：

- summary 只测量 Store 根目录。
- targeted 只测量清理目标。
- audit 以版本目录为并发单元，使用有上限的并发数。
- 日志记录扫描数量和耗时，不逐文件输出正常信息。

### 8.4 删除无法真正回滚

删除后的二进制内容不能从事务日志恢复，因此只能采用前向恢复。

**警告：禁止把 Store 删除加入现有 Transaction.rollback。** 该做法会形成看似受事务保护、实际无法恢复文件的错误安全感。

### 8.5 符号链接测量必须与实际操作一致

Store 占用、项目副本估算和迁移复制需要不同的符号链接策略。

**警告：统一能力不是统一使用同一个 symlink 参数。** 每种指标必须显式声明 `preserve` 或 `follow`，并由类型和测试防止调用方省略。

### 8.6 注册记录容量不能自动当作实际值

注册记录可能滞后、目录可能缺失，历史 StoreEntry 也可能来自不同测量阶段。

**警告：任何以 registry 为来源的容量都必须标记为 recorded。** 页面可以展示登记容量，但不能称为磁盘实际占用或实际释放。

### 8.7 未登记内容不能随版本静默删除

版本目录可能包含手工放入的文件、旧平台目录或注册失败留下的内容。只根据 StoreEntry 判断“全部平台已经选中”并删除整个版本，会扩大用户确认的删除范围。

**警告：targeted 快照必须枚举目标版本的直接子项。** 平台库自动清理发现未知内容时只删除明确选择的平台并保留 shared；General 库只删除已登记的 `_shared` 并保留未知内容。显式整版本删除需要在确认信息中展示未知内容及其测量容量。

### 8.8 主要设计取舍

| 设计点 | 采用方式 | 选择依据 |
|---|---|---|
| 普通页面性能 | summary 只测量 Store 根目录 | 保持页面响应速度，不随 StoreEntry 数量增加系统命令调用 |
| 精确清理容量 | targeted 只测量计划目标 | 清理前获得实际目标容量，同时避免全 Store 审计成本 |
| 完整差异检查 | audit 显式执行 | 逐项核对属于健康检查职责，不应隐含在每个命令中 |
| 清理规划 | 纯计算 Planner | 相同选择和快照生成相同计划，便于测试和复核 |
| 删除一致性 | Executor + 前向恢复日志 | 文件删除不可逆，现有回滚事务无法恢复二进制内容 |
| 持久数据 | 不新增空间数据库和注册字段 | 当前需求可以由内存快照完成，避免无必要的数据迁移 |
| 历史 LibraryInfo.size | 保留字段但停止用于统计 | 避免继续传播不一致语义，同时不扩大到注册格式变更 |

## 九、实施阶段

### 阶段 1：空间类型、测量器和纯计算清单

内容：

- 新增 `core/space` 类型和 `SpaceMeter`。
- 将 StoreEntry、LibraryInfo、项目引用归一为版本级内存清单。
- 实现 summary、targeted、audit 三种模式。
- 保持所有现有命令行为不变。

验证：

- `[cmd] npm test -- tests/core/space-meter.test.ts tests/core/space-inventory.test.ts`
- `[cmd] npm run build`
- `[check] LibraryInfo.size 不参与新清单容量计算`

回退：删除新增模块和新增测试即可，现有命令尚未接入。

### 阶段 2：统一只读展示

内容：

- dashboard 和 status 使用同一 summary 接口。
- 项目依赖容量按平台和共享内容去重。
- 共享收益使用版本内项目引用并集。
- check 使用 audit 报告磁盘与注册记录差异，暂不自动修复。

验证：

- `[cmd] npm test -- tests/commands/dashboard-space.test.ts tests/integration/tc019-status-command.test.ts tests/commands/check-integrity.test.ts`
- `[cmd] npm test`
- `[manual] 在真实 Store 连续运行 td 与 td status --all，实际占用一致`
- `[manual] 运行 td check --json，differenceBytes 能解释磁盘与登记容量差额`

回退：命令层恢复旧查询入口，新核心模块继续保留，不影响写操作。

### 阶段 3：清理计划与 manual 交互

内容：

- 实现版本级清理候选和纯计算 `CleanupPlanner`。
- clean 的 unreferenced、unused、capacity、manual 全部生成同一种计划。
- `_shared` 只作为版本附属内容，不能单独选择。
- dry-run、确认文案和实际执行使用同一计划编号和容量。
- 自动清理遇到未知子目录时保留该版本的 shared 和未知内容，并提示运行 audit。

验证：

- `[cmd] npm test -- tests/core/cleanup-planner.test.ts tests/integration/tc016-clean-command.test.ts`
- `[manual] 验证单平台、多平台部分选择、多平台全部选择、General、孤立目录和失效记录`
- `[check] 清理预览容量等于计划组容量之和`

回退：clean 恢复旧入口；该阶段尚未统一其他删除命令。

### 阶段 4：统一执行器、恢复日志和原子保存

内容：

- 实现 `CleanupExecutor` 和 `CleanupJournal`。
- Registry 保存改为同目录临时文件原子替换。
- clean 和 link capacity 切换到统一执行器。
- 模拟中断后按磁盘事实前向补齐注册记录。

验证：

- `[cmd] npm test -- tests/core/cleanup-executor.test.ts tests/core/cleanup-journal.test.ts tests/core/registry.test.ts`
- `[cmd] npm test -- tests/integration/tc016-clean-command.test.ts tests/integration/tc024-space-cleanup-recovery.test.ts`
- `[manual] 在测试 Store 删除期间终止进程，重新运行命令后注册记录与磁盘一致`
- `[check] 删除失败的组不修改注册记录`

回退：执行器保留，命令层恢复旧调用；原子保存可以独立保留。已经完成的删除不尝试回滚，只通过日志完成注册记录同步。

### 阶段 5：接入其余永久删除入口

内容：

- check 修复、reset、unlink --remove 使用统一执行器。
- 移除命令层重复的 commit 删除和 StoreEntry 清理代码。
- 删除 Registry 中不再使用的空间统计方法。

验证：

- `[cmd] npm test -- tests/commands/check-integrity.test.ts tests/integration/tc018-unlink-command.test.ts tests/integration/tc025-reset-command.test.ts`
- `[cmd] npm test`
- `[check] commands 目录不再直接组合 Store commit 删除与 registry.removeStore`

回退：按命令逐个恢复调用，不回退已通过验证的核心模块。

### 阶段 6：迁移容量与下载需求估算

内容：

- migrate 保留符号链接对象，容量需求估算使用 `logical + preserve`，当前磁盘占用继续使用 `allocated + preserve`。
- migrate 先复制到专用暂存目录并验证，再提升为目标 Store；配置切换、项目链接更新和旧目录处理通过持久日志前向恢复。
- 目标提升时持久记录目标目录的设备号和目录编号；源目录删除后的恢复必须同时验证目标身份和当前配置。
- 旧目录处理明确区分 `sourcePreserved` 与 `sourceRemoved`；完成迁移前逐项验证目标身份、配置指向和旧目录保留或删除结果。
- 相对符号链接原样复制；指向旧 Store 内部的绝对符号链接改写到新 Store；指向 Store 外部的绝对符号链接保持不变并产生 warning。
- 下载估算优先使用同一 libName、commit 和请求平台的登记容量，其次使用同一库相同平台的最大历史登记容量。
- 没有可靠历史值时返回 unknown，不构造看似精确的字节数；磁盘预检只验证安全余量并明确警告容量未知。
- 下载和迁移估算都返回独立的 SpaceEstimate，不能把 unknown 转成 0 B。

估算结果：

```typescript
export interface SpaceEstimate {
  amount?: SpaceAmount;
  status: 'available' | 'unknown';
  evidence: string[];
  warnings: string[];
}
```

验证：

- `[cmd] npm test -- tests/core/space-estimator.test.ts tests/integration/tc-migrate-space.test.ts tests/commands/link-helpers.test.ts`
- `[manual] 使用包含符号链接的测试 Store 迁移，目标实际增加量不超过计划值允许误差`
- `[manual] 使用单个容量超过 500 MB 的测试库验证下载前检查`

回退：保留空间值类型，恢复 migrate 和 link 的旧估算调用。

### 阶段 7：文档、全量验证和真实 Store 验收

内容：

- 更新 README、CLI、API 和 CHANGELOG。
- 记录所有容量指标的名称和含义。
- 在真实 Store 上执行只读审计、dry-run 和受控测试目录清理。
- 核对软件包版本、配置版本和受保护的 `gitLightweightDownload` 功能。

验证：

- `[cmd] npm run build`
- `[cmd] npm test`
- `[cmd] npm run lint`
- `[cmd] npm run format:check`
- `[manual] 真实 Store 验收清单全部通过`
- `[check] package.json、package-lock.json、CURRENT_CONFIG_VERSION 均未变化`
- `[check] gitLightweightDownload 的实现、配置、README、CHANGELOG 和测试保持完整`

## 十、测试设计

### 10.1 P0 核心用例

| 编号 | 场景 | 给定 | 操作 | 预期 |
|---|---|---|---|---|
| SP-001 | 单平台带 shared | 一个无引用平台和一个 `_shared` | 生成全部清理计划 | 预计释放等于平台与 shared 之和，shared 只出现一次 |
| SP-002 | 多平台全部删除 | 同版本三个平台和 shared | 选择全部平台 | 只生成一个 commit 删除组 |
| SP-003 | 多平台部分删除 | 同版本三个平台和 shared | 选择其中一个平台 | 只计算并删除该平台，保留 shared |
| SP-004 | General | General 记录映射到 `_shared` | 生成清理计划 | `_shared` 只作为 General 内容计算一次 |
| SP-005 | manual 安全 | 被引用平台和 shared | 使用默认选择 | shared 不能独立选择，也不能绕过引用警告 |
| SP-006 | 预览执行一致 | 多个不同布局的版本 | 预览后执行 | 成功组释放容量等于同一计划中的测量值之和 |
| SP-007 | 删除失败 | 一个目标目录拒绝删除 | 执行计划 | 结果为 partial，失败组注册记录保留 |
| SP-008 | 保存失败恢复 | 文件删除后注册保存失败 | 重启并恢复 | 根据日志删除失效注册记录，最终一致 |
| SP-009 | summary 一致 | 同一 Store | 运行 dashboard 与 status | 两者实际占用来自同一接口且含义一致 |
| SP-010 | 审计差异 | 未登记目录、失效记录、容量变化同时存在 | 运行 check audit | 三类差异分别列出，差额可以解释 |
| SP-011 | 项目共享归属 | 两个项目引用同版本不同平台 | 计算项目报告和共享收益 | 每个项目包含 shared 一次，共享收益按引用并集计算 |
| SP-012 | 中断日志目录校验 | 恢复日志记录 Store A，当前配置指向 Store B | 尝试恢复 | 停止修改并输出错误 |
| SP-013 | 未识别子目录 | 无引用版本含一个未登记目录 | 自动生成清理计划 | 不生成整版本删除，未知目录和 shared 保留并产生警告 |
| SP-014 | 删除目标越界 | 注册数据中的库名包含父目录跳转内容 | 生成或执行计划 | 拒绝计划，Store 外部文件保持不变 |
| SP-015 | 迁移中断恢复 | 复制、配置切换或链接更新时中断 | 再次执行 migrate | 从持久阶段继续，专用暂存目录可安全重建，旧 Store 在链接完成前保留 |
| SP-016 | dry-run 无写入 | 存在待恢复事务或旧 Registry 数据 | clean/link/check dry-run | 不执行恢复、不创建事务日志、不保存 Registry |
| SP-017 | 旧 Store 删除后中断 | `linksUpdated` 后旧目录已删除 | 再次执行 migrate | 目标身份与配置均有效时继续；配置仍指向旧目录时保留日志并停止 |
| SP-018 | 保留旧 Store 承诺 | `sourcePreserved` 后旧目录被移除 | 再次执行 migrate | 保留日志并报告旧目录缺失，不能报告迁移完成 |
| SP-019 | 迁移目标被替换 | 已记录目标身份后目标路径被新目录替换 | 再次执行 migrate | 设备号或目录编号不符时保留日志和现场并停止 |
| SP-020 | 校准 dry-run | 存在容量、缺失和重复登记差异 | 运行 calibrate --dry-run | 不获取写锁、不迁移、不恢复日志、不保存数据 |
| SP-021 | 未登记平台引用保护 | 项目依赖或符号链接指向未登记平台 | 选择删除无引用内容 | 被引用平台保留，引用来源写入详细日志 |
| SP-022 | 校准期间状态变化 | 扫描后目录容量或项目引用变化 | 确认执行旧计划 | 拒绝执行并要求重新扫描 |
| SP-023 | 平台边界保护 | 某版本全部平台均未登记且存在 `_shared` | 删除无引用内容 | 只生成平台删除组，保留 `_shared` |
| SP-024 | Registry 保存失败 | 校准元数据批量保存失败 | 执行校准 | 磁盘文件和当前进程内存均保持原值 |

### 10.2 P1 边界用例

| 编号 | 场景 | 预期 |
|---|---|---|
| SP-101 | 空 Store | 所有容量为 0，质量为 exact，无异常 |
| SP-102 | 只有注册记录 | 标记 missing，可生成 registry-only 计划 |
| SP-103 | 只有磁盘目录 | 标记 unregistered，audit 可展示完整目录容量 |
| SP-104 | LibraryInfo 存在但 StoreEntry 缺失 | 不因 LibraryInfo 存在而隐藏磁盘差异 |
| SP-105 | 同一依赖重复 scope | 项目容量按 Store 段去重 |
| SP-106 | StoreEntry 容量过期 | 标记 changed，登记值和测量值分别保留 |
| SP-107 | 目录名包含冒号 | 使用结构化 ID，不通过字符串拆分身份 |
| SP-108 | 测量超时 | 返回 partial 或 approximate，保留错误摘要 |
| SP-109 | 符号链接 preserve | Store 占用不展开目标目录 |
| SP-110 | 符号链接 follow | 复制需求包含目标内容 |
| SP-111 | 孤立 LibraryInfo | 登记清理释放 0 B，不删除无关目录 |
| SP-112 | 容量阈值边界 | 等于阈值不触发，超过阈值触发，规则在测试中固定 |
| SP-113 | capacity 多平台时间 | 同版本平台具有不同 unlinkedAt | 清理一半 | 按平台时间选择，只有覆盖全部剩余平台时才加入 shared |
| SP-114 | 未知下载容量 | 没有同版本或同库历史容量 | 下载预检 | 返回 unknown，界面不显示 0 B 或虚假精确值 |

### 10.3 P2 展示与性能用例

| 编号 | 场景 | 预期 |
|---|---|---|
| SP-201 | 大量版本 summary | 只进行一次 Store 根目录测量，不逐项调用系统命令 |
| SP-202 | targeted 清理 | 只测量计划目标，不扫描无关版本容量 |
| SP-203 | audit 并发限制 | 并发数受控，失败项不影响其他版本报告 |
| SP-204 | 空间格式化 | 所有页面继续使用 1024 进制和一位小数 |
| SP-205 | JSON 输出 | 包含 basis、quality、observedAt、可选 capturedAt 和 issues，可被程序判断 |

### 10.4 原问题回归验收

使用包含平台目录和大体积 `_shared` 的测试 Store：

1. 运行 `td clean --dry-run`。
2. 记录版本级候选、平台容量、shared 容量和总预计释放。
3. 运行正式清理。
4. 核对成功组、失败组和完成容量。
5. 再运行 `td check --json`。

预期：

- dry-run 和确认信息引用同一个计划编号。
- 预计释放包含 `_shared`，但只计算一次。
- 完成容量只累计成功删除组。
- 清理完成后不存在对应 StoreEntry、LibraryInfo 和物理目录。
- check 不报告本次清理制造的失效记录。
- 不再出现“预览 2.4 GB、完成 21.9 GB”这类统计范围变化。

## 十一、日志设计

所有关键日志使用结构化字段表达，普通 info 保持简洁，完整上下文写入 debug。

| 链路 | 必须记录的内容 | 级别 |
|---|---|---|
| summary 扫描开始 | Store 目录、扫描模式、请求来源、快照编号 | debug |
| summary 扫描完成 | 实际占用、登记容量、差额、版本数、耗时、测量依据与质量 | debug |
| audit 版本检查 | 库名、commit、物理段、注册键、状态变化、测量值 | debug |
| 测量回退 | 目标目录、首选方式、失败原因、回退方式、结果质量 | warn/debug |
| 清理候选生成 | 策略、时间阈值或容量阈值、候选版本、引用状态 | debug |
| 清理计划生成 | 计划编号、输入选择、删除组、平台容量、shared 容量、总容量、警告 | info/debug |
| 执行状态切换 | prepared、deleting、filesRemoved、registrySaved、completed | debug |
| 文件删除 | 计划编号、版本、目标目录、删除前容量、删除返回值、删除后存在性 | info/debug |
| 注册更新 | 删除的 Store keys、LibraryInfo key、保存结果 | debug |
| 空间校准 | 命令输入、审计编号、分类数量与容量、元数据原值和新值、未登记平台引用来源与保护原因、最终复查结果 | debug |
| 失败分支 | 当前状态、输入、目标、异常类型、异常信息、保留状态、恢复建议 | error |
| 中断恢复 | 日志编号、Store 目录校验、磁盘状态、注册状态、执行动作、最终状态 | warn/info |
| 项目归属 | 项目 hash、依赖数、去重段数、shared 引用来源、最终容量 | debug |
| 下载或迁移估算 | 输入来源、历史值、符号链接规则、估算依据、质量、最终需求 | debug |
| 迁移恢复完成检查 | 日志阶段、源目录身份、目标目录身份、配置指向、旧目录处理结果、日志是否保留 | debug/error |

日志必须能够回答：当前处于哪个状态、收到什么输入、调用哪个模块、返回什么结果、写入什么注册状态、磁盘内容最终变成什么。

## 十二、验收标准

### 12.1 功能验收

- dashboard 与 status 对“实际占用”采用相同计算能力和相同语义。
- 登记容量与磁盘实际占用分开表达，差额可由 audit 问题项解释。
- clean、link capacity、manual 使用同一种清理候选和清理计划。
- `_shared` 不可独立删除；全部平台删除时只计算一次。
- 清理预览、确认和完成信息共享同一计划；失败组不会被计入释放容量。
- check、reset、unlink 不再自行维护另一套 Store 删除流程。
- 项目依赖容量包含版本共享内容且避免重复。
- 共享收益包含 `_shared` 的项目引用并集。
- migrate 容量检查与实际符号链接复制规则一致。

### 12.2 可靠性验收

- 删除失败不修改对应注册记录。
- 文件删除后注册保存失败能够通过日志前向恢复。
- 注册文件保存采用原子替换，失败时保留原文件或完整新文件。
- audit 遇到权限错误、超时和损坏目录时返回 partial，不静默返回 0 B。
- 所有永久删除操作都在全局锁内执行。

### 12.3 性能验收

- summary 模式只进行一次 Store 根目录容量测量。
- targeted 模式测量次数不超过计划中的物理删除目标数。
- audit 模式并发数受控，并在日志中输出总耗时。
- dashboard 和 status 的普通执行时间不因版本数量线性增加系统命令调用次数。

### 12.4 发布保护验收

- 软件包版本不变。
- 配置版本不变。
- 注册文件结构不变。
- `gitLightweightDownload` 的实现、配置入口、默认值、文档、测试和配置迁移保持完整。
- README、CLI、API 和 CHANGELOG 对空间指标的描述与实际行为一致。

## 十三、最终计划核查

本计划引入的是核心架构调整，不是局部统计修正。实施顺序必须保持“只读事实模型优先、展示接入其次、清理计划再次、永久删除最后”的依赖关系。

```mermaid
flowchart LR
    P1["阶段 1<br/>类型、测量、清单"] --> P2["阶段 2<br/>只读展示与审计"]
    P2 --> P3["阶段 3<br/>清理计划"]
    P3 --> P4["阶段 4<br/>执行器与恢复"]
    P4 --> P5["阶段 5<br/>全部删除入口"]
    P5 --> P6["阶段 6<br/>迁移与下载估算"]
    P6 --> P7["阶段 7<br/>文档与真实验收"]
```

必须避免以下实施方式：

- 只修改 `td clean` 的 totalSize，而不建立版本级清理计划。
- 只增加一个 `calculateTotalSize()`，继续让命令层决定是否包含 shared。
- 用 LibraryInfo.size 填补 StoreEntry 缺失。
- 为维持历史显示而保留两套“总占用”。
- 在执行后用登记值冒充实际释放。
- 把不可逆删除放入现有回滚事务。
- 在没有恢复日志和原子保存前一次性切换所有删除命令。

按照本规划实施后，空间事实由 SpaceService 统一生成，删除集合由 CleanupPlanner 统一决定，磁盘与注册记录由 CleanupExecutor 统一修改，各命令只消费结构化结果。这样可以从结构上避免各模块再次形成彼此冲突的空间计算方式。

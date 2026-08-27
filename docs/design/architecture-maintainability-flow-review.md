# TanmiDock 架构可维护性优化流程审查

## 一、文档用途

本文记录 `v1.0.3` 至当前版本持续修复后形成的架构问题、模块分级、目标边界、实施顺序和逐阶段复核状态。

本文同时作为代理实施的范围约束。每个阶段必须遵循以下流程：

1. 代理只修改该阶段列出的模块。
2. 代理提交修改摘要、接口变化、日志变化和测试结果。
3. 主代理核对代码差异、模块职责、行为范围和测试结果。
4. 独立代理复核修改是否完整，是否扩大或缩小范围。
5. 文档记录复核结果后，才能进入下一阶段。

本文不代替功能需求。结构调整期间，现有用户行为、Store 数据格式、配置版本和发布功能均以当前需求为准。

## 二、当前状态

- 当前分支：`develop`
- 当前基准提交：`f42251d`
- 软件包版本：`1.1.0-beta`
- 配置版本：`1.2.0`
- `v1.0.3..f42251d`：30 个提交，198 个文件发生变化
- 当前生产代码：约 54,048 行
- 当前测试代码：约 66,993 行
- 最近验证：116 个测试文件，1,885 项通过，2 项按设计跳过
- 本轮开始时工作区存在三份未跟踪本地文档和 `log.txt`，共四项，实施过程不得删除或覆盖

## 三、总体判断

整体属于中量架构问题，关键链路局部需要重构。空间计算体系已经形成合理分层，主要问题集中在：

- 项目链接命令承担过多业务职责。
- Store 变更与恢复状态集中在单个服务。
- Registry 读取隐含恢复和迁移写入。
- 同一项目的依赖图由多个命令分别生成。
- 命令内部直接结束进程，可能绕过事务回滚。
- 项目目录操作失败后，部分命令仍可能继续修改登记或 Store。
- 多类持久日志重复实现文件读写和安全校验。
- 测试通过公开命令内部函数接触实现细节。

## 四、模块分级

| 模块 | 评价 | 主要问题 |
|---|---|---|
| CLI 入口、`dashboard`、`update` | 正常 | 职责清楚 |
| `config`、`init` | 少量问题 | 配置损坏与文件缺失的结果区分不足 |
| `link` | 需要重构 | 下载、解析、交互、布局转换、事务和登记混合 |
| `check` | 需要重构 | 检查、报告、修复、校准和兼容入口混合 |
| `migrate` | 需要重构 | 恢复状态机位于命令模块 |
| `status` | 中量问题 | 重复依赖遍历，异常可能产生不完整结果 |
| `reset`、`unlink` | 中量问题 | 失败后的提交条件不完整 |
| `unavailable` | 中量问题 | 命令模块直接依赖 `link` 命令模块 |
| `clean`、`calibrate` | 少量问题 | 与 `check` 重复部分展示和执行编排 |
| `parser`、项目依赖解析 | 中量问题 | 缺少统一的全项目依赖图服务 |
| `codepac`、下载能力 | 需要重构 | 环境检查、进程执行、Git 下载和产物分析混合 |
| `RegistryManager` | 需要重构 | 读取、迁移、恢复、项目、引用和 Store 登记集中 |
| `StoreImportService` | 需要重构 | 普通导入、替换、双向布局转换和恢复集中 |
| `Transaction` | 需要重构 | 日志、校验、执行、回滚和历史隔离混合 |
| `store.ts` | 中量问题 | 查询、旧导入、完整性和结构识别并存 |
| `linker`、写入保护 | 中量问题 | 状态识别、物化执行、事务记录和恢复交织 |
| Store 持久日志 | 中量问题 | 状态模型合理，基础文件能力重复 |
| 空间清单与引用修复 | 中量问题 | 扫描、判断、问题生成和登记修复集中 |
| 空间计划、执行、测量 | 正常 | 快照、计划、执行和恢复边界明确 |
| 全局锁、文件锁、原子写入 | 正常 | 所有权和异常行为清楚 |
| 日志、进度和交互工具 | 中量问题 | 进程全局日志状态影响并发任务 |
| 公共类型 | 少量问题 | 历史 `LibraryInfo` 与当前 `StoreEntry` 长期并存 |
| 测试体系 | 中量问题 | 覆盖充分，部分测试依赖命令内部实现 |

## 五、当前组件关系

```mermaid
flowchart TD
    C[命令层] --> L[link]
    C --> H[check]
    C --> S[status/reset/unlink/unavailable]
    C --> M[migrate]

    L --> P[Parser]
    L --> D[CodePac 与 Git 下载]
    L --> I[StoreImportService]
    L --> T[项目 Transaction]
    L --> R[RegistryManager]
    L --> SP[SpaceService]

    H --> R
    H --> SP
    H --> T
    S --> P
    S --> R
    S --> SP
    M --> R

    R -->|加载时恢复| T
    R -->|动态导入恢复| I
    I --> R

    I --> J[四类 Store 日志]
    I --> FS[Store 文件]
    T --> PF[项目目录]
    SP --> FS
    SP --> R
```

### 当前关键数据流

1. CodePac 配置由各命令分别解析。
2. `link` 同时生成依赖计划、执行下载、修改 Store、修改项目目录并保存 Registry。
3. `RegistryManager.load()` 根据参数决定读取、恢复和迁移，默认调用可能写入磁盘。
4. Store 导入、替换和布局转换分别使用不同日志保存中断状态。
5. 项目目录修改由 `Transaction` 保存中断状态。
6. 空间模块读取 Store、项目链接和 Registry，生成快照、清理计划和校准计划。

## 六、目标组件关系

```mermaid
flowchart TD
    CLI[命令层：参数、确认、展示] --> APP[应用协调层]

    APP --> PD[统一项目依赖图]
    APP --> LC[链接协调器]
    APP --> HC[健康检查与修复协调器]
    APP --> SC[Store 变更协调器]
    APP --> MC[迁移协调器]

    PD --> PARSER[配置解析器]
    LC --> PT[项目事务引擎]
    LC --> DL[下载客户端]
    LC --> SC
    LC --> RR[Registry 仓库]

    SC --> SO[Store 操作处理器]
    SC --> JR[持久日志仓库]
    SC --> RR

    HC --> SPACE[空间服务]
    HC --> RR
    MC --> RR
    MC --> JR

    PT --> PROJECT[项目目录]
    SO --> STORE[Store 文件]
    SPACE --> STORE
    SPACE --> RR
```

目标结构只调整职责归属，不改变当前业务规则。Git 轻量下载、配置迁移、未知完整性版本保护、损坏日志停止恢复、Store 与项目事务独立提交均须保留。

## 七、统一实施规则

### 7.1 允许的结构变化

- 从大型命令或服务中提取已有逻辑。
- 为已有流程定义明确的输入、输出和错误类型。
- 将重复依赖遍历统一为单一服务。
- 将恢复入口从普通读取入口分离。
- 提取持久日志的共享文件基础能力。
- 将测试迁移到稳定的应用服务接口。

### 7.2 禁止的范围扩大

- 不改变命令名称、参数和交互文案，阶段需求明确要求的错误提示除外。
- 不改变 Store 目录布局和 Registry 文件格式。
- 不修改软件包版本、配置版本和发布标签。
- 不删除 `gitLightweightDownload`、配置迁移、命令入口、文档和测试。
- 不改变 General 与平台布局转换规则。
- 不合并 Store 内容事务与项目事务。
- 不把四类 Store 日志合并为一个通用状态机。
- 不顺带修复本阶段之外的问题。
- 不删除旧公开接口；是否停止兼容必须单独核对。
- 不修改 `.gitignore`。

### 7.3 禁止的范围缩小

- 每个阶段必须覆盖正常流程、边界条件和失败恢复。
- 涉及多命令共享行为时必须增加交叉一致性测试。
- 涉及事务时必须测试开始前失败、执行中失败、登记保存失败和提交后清理失败。
- 涉及关键链路时，日志必须包含输入来源、关键参数、状态变化、跨模块返回值、异常处理和最终结果。
- 结构提取后必须保留现有测试场景，不以删除测试减少工作量。

## 八、实施阶段与进度

状态取值：`未开始`、`设计待核对`、`执行中`、`待复核`、`复核未通过`、`完成`。

| 阶段 | 内容 | 状态 | 实施代理 | 独立复核 | 主代理把关 |
|---|---|---|---|---|---|
| 0 | 记录架构评审、范围和验收条件 | 完成 | 主代理 | 主代理交叉核对 | 通过 |
| 1 | 事务错误传播与失败提交条件 | 完成 | `phase1_integrity_fixes` 等 | `phase1_final_arch_review` | 通过 |
| 2 | 统一项目依赖图 | 完成 | `phase2_core_review_tests`、`phase2_status_unavailable`、主代理 | `phase2_final_arch_review` 等三轮复核 | 通过 |
| 3 | 分离 Registry 读取、迁移与恢复 | 完成 | `phase3_registry_core`、`phase3_check_workflow`、`phase3_write_command_tests`、主代理 | `phase3_final_arch_review` | 通过 |
| 4 | 拆分 Store 变更协调与操作处理 | 完成 | 主代理、`phase4_test_structure` | `phase4_final_quality_review`、`phase4_replacement_regression_review` | 通过 |
| 5 | 拆分 `link`、`check`、`migrate` 应用协调 | 完成 | `phase5_link_investigation`、`phase5_check_investigation`、主代理 | `phase5_planning_cancel_final`、`phase5_store_git_final` 及交叉复核 | 通过 |
| 6 | 拆分 CodePac 客户端与下载执行 | 完成 | `stage6_codepac_download_review`、`stage6_git_features_review`、`stage6_architecture_scope_review`、主代理 | `stage6_batch1_review`、`stage6_batch2_review`、`stage6_batch4_review`、`stage6_batch5_review`、`stage6_batch6_review` | 六批通过 |
| 7 | 整理日志基础能力、类型和测试接口 | 完成 | `stage7_logging_context_v2`、`stage7_batch1_repo`、主代理 | `stage7_batch1_review`、`stage7_batch2_final_review`、`stage7_final_review` | 六批通过 |
| 8 | 完整回归与最终架构复核 | 完成 | 三项独立复核、主代理 | 结构化规则身份与发布保护 | 高等级 0 项、中等级 0 项、低等级 2 项兼容接口保留 |

## 九、阶段一：事务错误传播与失败提交条件

### 9.1 目标

- 业务流程通过错误返回退出码，由命令入口统一结束进程。
- `link` 事务开始后的任何失败都进入统一回滚或提交后处理。
- `reset` 和 `unlink` 只有在项目目录操作全部成功后，才修改 Registry 和执行 Store 清理。

### 9.2 允许修改

- `src/commands/link.ts`
- `src/commands/reset.ts`
- `src/commands/unlink.ts`
- `src/utils/exit-codes.ts`
- `src/core/transaction.ts` 和 `src/core/linker.ts` 中项目目录事务所需的窄范围接口
- 对应的单元测试和集成测试

只有在错误类型或项目目录事务操作需要独立归属时，允许新增一个窄职责模块。禁止在本阶段移动依赖图解析、Store 导入或 Registry 实现。项目目录与 Registry 文件使用现有 `Transaction` 保护；Store 删除继续使用独立的 `CleanupExecutor` 和清理日志，不得并入项目事务。

实施期间补充的必要边界文件：

- `src/core/guard.ts`：命令入口初始化失败通过 `CommandFailure` 返回。
- `src/utils/global-lock.ts`：锁竞争由锁模块明确返回 `LOCK_HELD`，命令层无需依赖错误文字判断。
- `src/core/space/cleanup-executor.ts` 与 `cleanup-journal.ts`：项目事务提交前持久化 Store 清理意图，提交后独立执行并支持中断恢复。

上述补充均直接服务阶段一的错误返回和两段提交，没有移动依赖解析、Store 导入、Registry 结构或命令入口。

### 9.3 接口要求

```ts
interface CommandFailureOptions {
  exitCode: number;
  message: string;
  cause?: unknown;
}

class CommandFailure extends Error {
  readonly exitCode: number;
}
```

命令入口负责：

- 将 `CommandFailure.exitCode` 转换为进程退出码。
- 输出一次最终错误。
- 保证全局锁由既有 `finally` 释放。

业务流程负责：

- 抛出包含业务上下文的错误。
- 事务开始后统一进入回滚。
- 提交完成后的辅助失败只记录并保留恢复信息，不回滚已提交业务。

### 9.4 验证与日志

| 验证项 | 优先级 | 方法 | 期望 |
|---|---|---|---|
| `linkScope` 深层失败 | P0 | 集成测试 | 外层事务执行回滚，日志保留失败阶段 |
| 平台参数错误 | P0 | 单元测试 | 返回明确退出码，业务层不结束进程 |
| `reset` 项目目录清理失败 | P0 | 集成测试 | Registry 和 Store 保持原样 |
| `unlink` 单个依赖还原失败 | P0 | 集成测试 | 项目登记和全部 Store 内容保持原样 |
| 成功流程 | P0 | 现有集成测试 | 用户可见行为保持一致 |
| 提交后空间展示失败 | P1 | 现有集成测试 | 保留已提交结果并记录后处理失败 |

关键日志必须包含：命令、项目目录、事务编号、当前阶段、失败操作、回滚结果、Registry 是否写入、Store 是否处理和最终退出码。

## 十、阶段二：统一项目依赖图

### 10.1 目标

建立核心层项目依赖图服务，统一处理：

- 主配置。
- 已选择的可选配置。
- 已选择的子模块及其可选配置。
- 嵌套 action。
- 平台继承。
- 循环检测。
- 解析诊断。

`link`、`status`、`reset`、`unavailable` 只选择解析策略并消费统一结果。

### 10.2 现有差异

| 命令 | 可选配置 | 子模块 | 嵌套 action | 失败处理 |
|---|---|---|---|---|
| `link` | 使用当次用户选择，同名库由后选配置覆盖 | 使用当次用户选择 | 在父依赖完成后逐层解析 | 按现有业务阶段停止或警告 |
| `status` | 使用 Registry 记忆的选择 | 使用 Registry 记忆的选择 | 递归解析 | 部分 action 错误被静默跳过 |
| `reset` | 登记命中时直接使用登记；配置补查时未统一选择 | 配置补查时扫描所有已发现子模块 | 广度遍历 | 配置和 action 错误被静默跳过 |
| `unavailable` | 只解析主配置 | 扫描所有已发现子模块 | 广度遍历 | 配置和 action 错误被静默跳过 |

当前有四份独立遍历：`linkScope/processAction`、`status` 的状态依赖收集、`reset` 的配置补查，以及 `link` 为 `unavailable` 公开的 `collectProjectDependencyGraph()`。`link` 内部还有一份用于 Store 布局转换的 `resolveProjectLayoutDependencies()`，其路径、平台、可选配置和子模块选择信息更完整。

独立行为调查确认了以下实际错误：

- `reset` 和 `unavailable` 在 action 只指定部分库时，递归入队会再次读取整个子配置，把未指定的兄弟库一并加入。
- `status` 没有使用 `link` 的可选配置覆盖规则，主配置和可选配置声明同名不同 commit 时会同时显示两项。
- `unavailable` 只用配置路径判断重复访问，同一配置从不同目标目录或不同继承平台进入时可能遗漏依赖。
- `link` 已经取得准确主配置路径后，仍从两级父目录重新查找；主配置位于项目根目录时存在读取错误目录的风险。
- 四条链路对主配置、可选配置、子模块配置和嵌套配置失败的处理不一致，`reset` 和 `unavailable` 可能静默返回不完整集合。

依赖图表示当前选中配置的“声明依赖”。Registry 中的 `ProjectInfo.dependencies` 表示最后一次成功链接的“真实依赖”。`link` 在跳过 action 或嵌套配置暂时不可访问时会保留仍然有效的旧链接，因此两个集合需要分开表示。

嵌套 action 存在一个实施约束：子配置可能位于父库内，只有父库下载并链接后才能读取。统一能力因此需要共享同一解析内核，同时提供：

- 完整遍历：供 `status`、`reset` 和 `unavailable` 解析当前磁盘上已存在的全部选中配置。
- 分步遍历：供 `link` 在父依赖处理完成后继续解析子 action。

两种调用共享依赖身份、目标路径、平台继承、可选配置、子模块范围、循环判断和诊断结果。下载、Store 导入、链接和交互仍属于各命令的应用协调，不进入依赖图服务。

### 10.3 输入与输出模型

```ts
interface ProjectDependencyGraphRequest {
  projectRoot: string;
  mainConfigPath: string;
  platforms: string[];
  selection: {
    optionalConfigs: string[];
    submodules: Array<{
      relativePath: string;
      optionalConfigs: string[];
    }>;
    skipActionNames?: string[];
  };
}
```

`platforms` 使用项目平台名称，解析服务在内部统一转换为 CodePac 平台分组。`selection` 只描述已经由命令或 Registry 决定的选择，解析服务不执行交互。

```ts
interface ProjectDependencyGraph {
  projectRoot: string;
  nodes: ProjectDependencyNode[];
  diagnostics: DependencyDiagnostic[];
}

interface ProjectDependencyNode {
  dependency: ParsedDependency;
  source: 'direct' | 'optional' | 'nested' | 'submodule';
  configPath: string;
  targetDir: string;
  scope?: string;
  linkedPath: string;
  effectiveCodepacPlatforms: string[];
  effectiveLinkPlatforms: string[];
  effectiveVars: Record<string, string>;
}

interface DependencyDiagnostic {
  code:
    | 'selected-config-missing'
    | 'selected-submodule-missing'
    | 'config-unreadable'
    | 'config-invalid'
    | 'action-invalid'
    | 'action-cycle'
    | 'dependency-request-conflict';
  severity: 'warning' | 'error';
  message: string;
  configPath?: string;
  actionName?: string;
  scope?: string;
}
```

### 10.4 模块接口

```ts
resolveProjectDependencyGraph(
  request: ProjectDependencyGraphRequest
): Promise<ProjectDependencyGraph>

resolveDependencyScope(
  request: DependencyScopeRequest
): Promise<DependencyScopeResult>

resolveDependencyAction(
  request: DependencyActionRequest
): Promise<DependencyActionResult>

class DependencyRequestTracker {
  register(node: ProjectDependencyNode): DependencyDiagnostic | undefined
  registerAll(nodes: ProjectDependencyNode[]): DependencyDiagnostic[]
}
```

`resolveProjectDependencyGraph()` 使用后两个分步接口完成全遍历。`link` 在现有链接流程中调用后两个接口，并在每个 action 父依赖就绪后继续解析。其他命令调用完整遍历接口。三个接口使用同一个内部遍历上下文，保证节点唯一性和循环判断一致。

节点身份由库名、commit、目标目录和子模块范围组成。配置文件和来源用于诊断，不参与真实依赖身份。平台作为节点请求信息保留，Registry 仍按实际链接平台拆分 `DependencyRef`。

节点身份表示项目中的链接位置。Store 内容身份由库名和 commit 表示；同一 Store 内容位于不同目标目录或不同子模块范围时，也必须使用相同的 `sparse` 和有效变量。完整图与 `link` 分步解析共用 `DependencyRequestTracker`。冲突诊断记录前后配置、项目位置、范围和两侧请求身份。

### 10.5 调用关系

```mermaid
sequenceDiagram
    participant Command as 命令
    participant Graph as 依赖图服务
    participant Parser as 配置解析器
    participant Git as 子模块发现

    Command->>Graph: 项目路径、平台和已选范围
    Graph->>Parser: 解析主配置和可选配置
    Parser-->>Graph: 直接依赖与 action 计划
    Graph->>Git: 发现子模块配置
    Git-->>Graph: 子模块与可选配置
    Graph->>Parser: 逐层解析嵌套 action
    Parser-->>Graph: 子依赖、平台继承与诊断
    Graph-->>Command: 节点、诊断和选中范围
```

### 10.6 修改范围

- 新增 `src/core/project-dependency-graph.ts`，归属统一遍历、节点标准化和诊断。
- `src/core/parser.ts` 保留单文件解析、平台过滤和 action 计划原语。
- `src/utils/git.ts` 保留子模块发现，依赖图服务负责根据选择过滤。
- `src/commands/link.ts`、`status.ts`、`reset.ts`、`unavailable.ts` 删除各自的重复遍历，保留命令选择、业务执行和展示。
- 新增依赖图单元测试，并在现有 `link`、`status`、`reset`、`unavailable` 集成测试中增加跨命令一致性场景。

本阶段保持命令参数、交互、下载顺序、Store 布局、Registry 格式、项目事务、配置版本和发布功能不变。

### 10.7 验证与日志

- 同一 Registry 项目在 `link`、`status`、`reset`、`unavailable` 中得到相同依赖身份集合。
- 可选配置和子模块选择严格采用 Registry 已登记选择。
- 嵌套 action 的多级 `targetdir` 和平台继承保持当前正确行为。
- 配置损坏、循环和目录不可访问形成诊断结果，命令不得静默丢失依赖。
- action 指定部分库时，未指定的兄弟库不进入图。
- 主配置与多个可选配置中的同名库按选择顺序覆盖。
- 同一配置从不同目标目录或不同继承平台进入时分别解析。
- 递归调用栈识别真循环，合法的共享配置重复引用不误报为循环。
- 项目根目录主配置与 `3rdparty` 主配置使用相同的准确路径。
- 父库链接后才出现的 action 配置可以通过分步遍历继续展开。
- 声明依赖图不会把 `link` 保留的历史真实链接误当成当前配置声明。
- `[cmd] npm test -- tests/core/project-dependency-graph.test.ts`：验证节点身份、选择、循环、路径和诊断。
- `[cmd] npm test -- tests/integration/multi-config.test.ts tests/integration/tc017-link-command.test.ts tests/integration/tc019-status-command.test.ts tests/integration/tc025-reset-command.test.ts tests/integration/tc026-unavailable-command.test.ts`：验证五条消费链路。
- `[cmd] npm run build && npm run lint && npm test`：验证类型、代码规范和完整回归。
- `[check] git diff --check`：验证差异格式。

依赖图日志覆盖请求输入、已选配置、已选子模块、平台转换、配置进入与返回、action 展开、循环判断、诊断、节点数和最终结果。命令日志记录其采用的选择来源和对诊断的处理结果。

## 十一、阶段三：分离 Registry 生命周期

### 11.1 目标

将 Registry 生命周期拆为明确动作：

- 只读加载。
- 写入前恢复。
- 历史数据迁移。
- 原子修改与保存。

普通读取不得隐含恢复或迁移写入。恢复协调器负责按固定顺序调用项目事务恢复、Store 变更恢复和 Registry 加载。

### 11.2 验证

- `dashboard`、`status` 和只读 `check` 不写入 Registry、事务目录或 Store。
- 写命令在持有全局锁后执行恢复。
- 损坏日志阻止写命令并保留现场，只读检查仍能报告损坏日志。
- 删除 Registry 与 `StoreImportService` 之间为解除循环而存在的动态导入。

### 11.3 设计调查

`RegistryManager.load()` 当前同时承担以下动作：

1. 检查或恢复项目事务。
2. 读取并解析 Registry 文件。
3. 恢复普通 Store 导入、双向布局转换和旧 Store 替换。
4. 迁移历史引用登记。
5. 扫描 `_shared` 目录并补充登记。

`loaded`、`migrationsApplied` 和 `storeImportsRecovered` 共同决定同一进程中后续
`load()` 是否补做写入动作。调用方无法根据当前调用判断是否会修改项目目录、Store、
Registry 或恢复日志；Registry 还通过动态导入调用 `Transaction` 和
`StoreImportService`，而 Store 导入服务反向依赖 Registry 的查询与原子保存能力。

两个独立调查均确认，写命令的固定准备顺序必须为：

1. 恢复项目事务。
2. 从磁盘重新读取 Registry。
3. 恢复 Store 变更。
4. 执行历史 Registry 迁移。

项目事务可能暂时移动 Registry 文件，因此 Registry 必须在项目事务恢复后重新读取；
Store 恢复依赖已经加载的 Registry；历史迁移只能在 Store 恢复成功后执行。任一步骤失败
都停止后续步骤并保留对应恢复现场。

空间清理日志继续由现有命令在 Registry 生命周期完成后恢复。本阶段不把空间清理恢复
并入统一生命周期，也不改变哪些命令会恢复空间清理日志。Store 目录迁移恢复继续由
`migrate` 命令负责，其状态机移动属于阶段五。

### 11.4 阶段边界

允许修改：

- `src/core/registry.ts`：保留纯 Registry 文件读取、内存快照、查询、文件锁、原子保存和
  未知完整性版本保护；移出事务恢复、Store 恢复和历史迁移。
- 新增 `src/core/registry-lifecycle.ts`：协调只读打开和写入前准备。
- 新增 `src/core/registry-migration.ts`：在完整草案上执行历史引用与 `_shared` 登记迁移，
  保证扫描或保存失败时内存与磁盘状态一致。
- `dashboard`、`status`、`check`、`link`、`reset`、`unlink`、`clean`、`calibrate`、
  `unavailable`、`migrate` 和 `src/core/space/service.ts`：改为调用明确的只读或写入准备入口。
- `docs/API.md`：同步 `RegistryManager.load()` 的纯读取语义和新的生命周期入口。
- 对应核心测试、命令测试和集成测试；`check` 补齐全部 Store 变更日志的只读报告，
  继续使用各日志现有的独立检查接口。

本阶段明确排除：

- 不拆分 `StoreImportService` 内部的导入、替换和双向布局转换，留到阶段四。
- 不修改 `Transaction`、Store 变更日志和空间清理执行器的内部状态规则。
- 不统一空间清理恢复，不改变各命令现有的空间清理恢复行为。
- 不移动 Store 目录迁移状态机，留到阶段五。
- 不拆分 Registry 的项目、引用和 Store 登记方法。
- 不改变 Registry 格式、Store 布局、General 转换规则、配置迁移、版本号或发布功能。

接口语义已经确认：`RegistryManager.load(options)` 停止旧参数语义，`load()` 重新定义为
无写入副作用的纯读取。恢复和迁移全部由新的生命周期协调器显式调用，不保留旧参数兼容
分支。

### 11.5 接口设计

Registry 文件与内存状态：

```ts
class RegistryManager {
  /** 懒加载 Registry 文件；只读取、解析和更新内存状态。 */
  async load(): Promise<void>;

  /** 强制重新读取 Registry 文件；只读取、解析和更新内存状态。 */
  async reload(): Promise<void>;

  /** 在完整草案上执行同步或异步修改，保存成功后才替换内存状态。 */
  async mutateAtomically(
    mutator: (draft: Registry) => void | Promise<void>,
    authorization?: RegistryMutationAuthorization
  ): Promise<void>;
}
```

`load()` 和 `reload()` 不检查或恢复事务，不调用 Store 服务，不执行历史迁移。读取内容先
解析到局部变量；完整解析成功后才同时替换 `registry`、`persistedRegistry` 和 `loaded`。
Registry 文件缺失时读取为空登记；格式损坏、字段无效或权限错误继续保持原错误行为，
并保留调用前的内存状态。

历史 Registry 迁移：

```ts
export interface RegistryMigrationResult {
  referencesAdded: number;
  referenceFieldsCleared: number;
  sharedStoresAdded: number;
  changed: boolean;
}

export async function migrateLegacyRegistry(
  registry: RegistryManager,
  storeRoot: string
): Promise<RegistryMigrationResult>;
```

迁移在 `mutateAtomically()` 提供的完整草案上处理历史引用和 `_shared` 登记。
`changed` 覆盖任何草案变化，包括只清空旧 `referencedBy`、没有新增 `usedBy` 的情况。
目录访问、容量计算或保存失败时不采用草案；未知完整性版本继续按现有规则跳过并记录。

Registry 生命周期协调：

```ts
export interface RegistryReadOptions {
  command: string;
}

export interface RegistryWritePreparationOptions {
  command: string;
  storeRoot: string;
  transactionRecovery?: TransactionRecoveryOptions;
}

export interface RegistryWritePreparationResult {
  registry: RegistryManager;
  recoveredProjectTransactions: number;
  recoveredStoreChanges: number;
  migration: RegistryMigrationResult;
}

export async function openRegistryReadOnly(
  options: RegistryReadOptions
): Promise<RegistryManager>;

export async function prepareRegistryForWrite(
  options: RegistryWritePreparationOptions
): Promise<RegistryWritePreparationResult>;
```

`openRegistryReadOnly()` 固定执行项目事务只读检查和 Registry 懒加载，全程不写磁盘。
`check` 需要展示恢复日志时直接调用纯 `registry.load()`，并使用各日志现有检查接口形成
报告，不为只读入口增加允许跳过检查的布尔参数。

`prepareRegistryForWrite()` 要求调用方已经持有全局锁，固定执行项目事务恢复、Registry
强制重新读取、Store 变更恢复和历史迁移。`storeRoot` 由命令显式传入，生命周期模块不
读取配置；`migrate` 因此能够使用迁移前的 Store 目录。`transactionRecovery` 原样传给
现有项目事务恢复接口，用于保留 `link` 的恢复提示。任一步骤失败立即抛出并停止后续步骤。

调用关系：

- `dashboard`、`status`、`unavailable list` 使用只读入口。
- `link`、`clean`、`calibrate` 的预演模式使用只读入口，普通模式使用写入准备入口。
- `reset`、`unlink`、`migrate`、`unavailable add/remove` 使用写入准备入口。
- `src/core/space/service.ts` 的通用创建函数使用只读入口，因为该函数无法保证调用方持有
  全局锁。
- `check` 扫描阶段使用纯读取并报告恢复日志；普通检查的前置准备在锁内调用写入准备。
- `check` 等待用户确认后重新取得全局锁时，再次执行写入准备并重新检查待修复内容；
  独立的损坏 Store 修复入口遵循相同规则。

依赖方向固定为：`registry-lifecycle.ts` 依赖 `transaction`、`store-import`、
`registry-migration` 和 `registry`；`registry-migration.ts` 依赖 `registry`、公共类型、
平台常量和文件工具；`registry.ts` 不再依赖项目事务或 Store 导入服务。

### 11.6 数据结构与状态规则

生命周期协调器不保存内部状态。每次调用只使用显式输入、当前磁盘状态和各恢复模块的
返回值生成结果，不缓存“已经恢复”或“已经迁移”等标志。

`RegistryManager` 只保留以下加载状态：

```ts
interface RegistryRuntimeState {
  registry: Registry;
  persistedRegistry: Registry;
  loaded: boolean;
}
```

- `registry` 是当前进程使用的完整内存副本。
- `persistedRegistry` 是最近一次成功读取或保存后的磁盘副本，用于原子修改和未知完整性
  版本保护。
- `loaded` 只表示是否完成过一次成功读取或保存，不代表恢复或迁移状态。
- `load()` 在 `loaded=true` 时保持懒加载行为；`reload()` 始终重新读取磁盘。
- 读取先构造完整局部副本。解析或校验失败时，三个字段均保持调用前状态。
- Registry 文件缺失属于有效空状态，成功读取后 `registry` 与 `persistedRegistry` 同时设为
  `EMPTY_REGISTRY` 的独立副本，`loaded=true`。

写入准备结果只描述本次调用：

```ts
interface RegistryWritePreparationResult {
  registry: RegistryManager;
  recoveredProjectTransactions: number;
  recoveredStoreChanges: number;
  migration: RegistryMigrationResult;
}

interface RegistryMigrationResult {
  referencesAdded: number;
  referenceFieldsCleared: number;
  sharedStoresAdded: number;
  changed: boolean;
}
```

- 三个数量字段均为本次实际完成的非负整数。
- `referencesAdded` 统计新增到 `StoreEntry.usedBy` 的项目引用数量。
- `referenceFieldsCleared` 统计完成迁移并清空旧 `LibraryInfo.referencedBy` 的库数量。
- `sharedStoresAdded` 统计新增的 `_shared` StoreEntry 数量。
- `changed` 等于上述迁移对 Registry 草案是否产生任何变化，不能只由新增引用数量决定。
- 这些字段不写入 Registry，也不新增生命周期日志文件；恢复现场继续由现有事务日志负责。

输入约束：

- `command` 是非空命令来源名称，只用于运行日志，不参与业务判断。
- `storeRoot` 是配置或迁移命令解析完成后的绝对 Store 目录；生命周期模块不得重新读取配置
  或替换该值。
- `transactionRecovery` 仅转交现有项目事务恢复接口。回调只负责提示和日志，不修改
  Registry、Store 或事务状态，也不得用回调异常改变恢复流程。
- 历史迁移只读取 Registry 草案、传入的 Store 目录和目录容量；不读取项目配置，不触发
  下载，不创建 Store 内容。

原子状态更新：

1. 项目事务恢复完成前，不读取或修改 Registry 内存状态。
2. `reload()` 成功后，内存 Registry 与磁盘 Registry 一致。
3. Store 变更恢复通过现有 Registry 原子接口更新内存和磁盘。
4. 历史迁移在一个完整草案中完成引用迁移和 `_shared` 登记补充，只保存一次。
5. 草案计算、目录访问或保存失败时，迁移前的 Registry 内存与磁盘状态保持不变。
6. 写入准备不恢复空间清理日志，也不写入 Store 目录迁移状态。

### 11.7 实施、验证与日志计划

实施顺序：

1. 将 `RegistryManager.load()` 和 `reload()` 改为纯读取，迁出恢复与迁移逻辑；验证读取失败
   不改变内存状态，旧参数调用全部消失。
2. 新增原子历史迁移模块；验证引用迁移、`_shared` 登记、未知完整性版本、扫描失败和保存
   失败。
3. 新增 Registry 生命周期协调器；验证只读顺序、写入准备顺序、强制重新读取和任一步骤
   失败后停止。
4. 接入全部命令和空间服务；验证只读命令零写入，写命令在锁内准备，原有空间清理恢复
   时机不变。
5. 补齐 `check` 对四类 Store 变更日志的只读报告，并在用户确认后重新准备写入和重新检查
   修复目标。
6. 同步公共接口文档，执行定向测试、完整测试、构建、代码检查和独立架构复核。

验证要求：

| 实施项 | 验证方式 | 预期 |
|---|---|---|
| Registry 纯读取 | `tests/core/registry.test.ts` | 旧引用、`_shared` 和恢复日志均不触发写入 |
| 历史迁移 | `tests/core/registry-migration.test.ts` | 完整草案一次保存，失败时内存与磁盘不变 |
| 生命周期顺序 | `tests/core/registry-lifecycle.test.ts` | 项目事务、重新读取、Store 恢复、迁移严格有序 |
| 只读命令 | dashboard、status、check、unavailable 测试 | Registry、事务目录和 Store 零写入 |
| 写命令 | link、reset、unlink、clean、calibrate、migrate、unavailable 测试 | 持锁后准备，失败阻止业务修改 |
| check 二次准备 | `tests/commands/check-workflow.test.ts` | 用户确认后重新准备并使用最新问题集合 |
| 恢复日志报告 | check 工作流测试 | 四类 Store 变更日志均能报告待恢复和损坏状态 |
| 整体回归 | `npm run build`、`npm run lint`、`npm test` | 无类型、规范或行为回归 |
| 差异格式 | `git diff --check` | 无空白错误 |

关键日志：

- Registry 读取记录文件位置、读取模式、文件状态、项目数、Store 数、异常阶段和最终内存
  状态；生命周期协调器记录命令来源。
- 生命周期记录命令、Store 目录、当前阶段、项目事务恢复数量、Registry 重新读取结果、
  Store 变更恢复数量、迁移统计、失败模块、现场保留状态和最终输出。
- 历史引用迁移记录候选库、跳过原因、新增引用数、清空旧字段数和保存结果。
- `_shared` 迁移记录候选库、目录、容量、跳过原因、新增登记数和保存结果。
- `check` 记录四类 Store 日志的类型、文件、事务编号、状态、损坏原因和报告结果；修复前
  二次准备记录首次扫描标识、重新准备结果、重新检查结果和最终执行数量。
- 日志只使用现有日志工具，不新增持久日志，不改变用户可见成功文案。

## 十二、阶段四至阶段七边界

### 阶段四：Store 变更

- 保留 `StoreImportService` 作为阶段内入口。
- 内部分离普通导入、替换、平台转 General、General 转平台和恢复协调。
- 各操作共享 Store 根目录校验、内容身份和 Registry 访问能力。
- 各日志继续保留自身状态规则。

#### 12.1 调查范围与现状

本阶段已完成三组独立只读调查：

- 普通导入与已登记内容替换。
- 平台转 General 与 General 转平台。
- 四类 Store 变更日志的恢复协调、状态规则和测试覆盖。

调查确认 `StoreImportService` 当前共 3,253 行，同时承担以下职责：

- 平台导入、General 导入和本地嵌套库导入的入口协调。
- 父库预检、嵌套依赖处理、循环检查和同库同版本串行。
- 普通导入来源规划、暂存、提升、Registry 提交和前向恢复。
- 历史完整性内容及显式损坏目标的整项替换、旧快照恢复和提交后清理。
- 两个方向的布局转换规划、执行、外层项目事务协作、恢复和清理。
- 四类 Store 变更日志的检查、固定顺序恢复和数量汇总。
- Store 实体根目录、写入边界、内容身份和 Registry 快照比较。

四个日志模块合计 1,614 行。它们虽然存在重复的文件读写和路径校验，但分别维护不同的
阶段、目标状态和恢复判断。本阶段不统一日志文件基础设施，也不合并日志状态模型。

当前直接调用关系保持清楚：

```mermaid
flowchart TD
    LINK[link 项目事务] --> FACADE[StoreImportService]
    LIFE[Registry 写入准备] --> FACADE
    CHECK[check 只读报告] --> J1[普通导入日志]
    CHECK --> J2[替换日志]
    CHECK --> J3[平台转 General 日志]
    CHECK --> J4[General 转平台日志]

    FACADE --> IMPORT[普通导入]
    FACADE --> REPLACE[内容替换]
    FACADE --> P2G[平台转 General]
    FACADE --> G2P[General 转平台]
    FACADE --> RECOVERY[恢复协调]

    RECOVERY --> P2G
    RECOVERY --> G2P
    RECOVERY --> REPLACE
    RECOVERY --> IMPORT
```

#### 12.2 必须保持的业务语义

普通导入继续采用前向恢复：

- 父库在嵌套依赖前完成第一次预检。
- 嵌套依赖在父库取得串行队列前处理，避免交叉依赖互相等待。
- 父库进入同库同版本队列后再次预检，识别排队期间的 Store 和 Registry 变化。
- `prepared` 或 `staging` 中断放弃未提升内容；`staged` 或 `promoting` 中断继续提升；
  `promoted` 补充 Registry；`registry-saved` 核验后清理日志。
- Registry 保存失败时保留已经验证的缓存，由后续恢复补充登记。

已登记内容替换继续采用旧快照恢复：

- 同批包含缺失平台和替换平台时，先提交缺失平台，再开始替换旧内容。
- 所有新内容暂存并验证完成后，才逐项备份旧内容。
- `_shared` 作为整目录替换，旧文件不会混入新内容。
- 新 Registry、新库级登记和磁盘内容全部匹配时完成清理；其他可确认状态恢复旧目录和旧
  Registry；快照之外的变化保留现场并停止。

两个布局转换继续采用各自的独立协议：

- 平台转 General 逐项备份旧平台及已有 `_shared`，提升单一 General 内容。
- General 转平台整体备份旧 `_shared`，再逐项提升平台内容和新的 `_shared`。
- 转换只处理父库，不重复导入嵌套依赖。
- Registry 的完整旧快照或完整新快照决定恢复方向，日志阶段只表示操作进度。
- 外层项目事务提交后执行 `finalize()`；外层 Registry 恢复后再根据日志恢复 Store。
- 新旧混合登记、无项目登记依据的新增引用、重复引用、异常 `unlinkedAt`、库级登记变化或
  外部磁盘内容变化均保留日志和备份并停止。

四类操作共同保持以下保护：

- Store 配置根目录可以是符号链接；进入实体根目录后的待写入父级必须是实体目录。
- 日志记录的 Store 实体目录必须与当前 Store 一致。
- 同一库版本出现未知完整性版本时保护整个版本。
- 下载来源保留同文件系统移动和跨文件系统复制行为；本地来源始终保留。
- 自定义日志目录的现有位置规则保持不变。
- 现有命令参数、用户交互、Store 布局、Registry 格式和恢复数量含义保持不变。

#### 12.3 恢复协调问题

当前 `recoverPending()` 按以下固定顺序处理：

1. 平台转 General。
2. General 转平台。
3. 已登记内容替换。
4. 普通导入。

该顺序符合现有目录转换与内容恢复关系，需要保持。同一类型内部继续按日志创建时间处理，
不增加跨类型全局时间排序规则。

现有实现会完成前一类恢复后才检查下一类日志。如果后一类存在损坏日志，前一类可能已经修改
Store 或 Registry，最终命令虽然失败，系统状态已经部分变化。阶段四需要把恢复协调分为两段：

1. 只读检查全部四类日志，汇总损坏文件，并验证 Store 实体目录、恢复路径和未知完整性版本
   等执行前条件。任一类型无法安全处理时，不开始任何 Store 恢复。
2. 全部检查通过后按现有固定顺序恢复。每项执行前重新核验 Registry 快照和磁盘内容，避免
   使用检查阶段的过期判断；执行中断继续由该操作自己的日志规则处理。

这项变化只修正恢复入口的部分执行问题，不改变任何单类日志的恢复方向和状态规则。

#### 12.4 修改边界

允许修改：

- `src/core/store-import.ts`：保留公开入口，移出具体操作和恢复实现。
- 新增阶段四内部模块，分别承接普通导入、替换、两个布局方向、恢复协调和 Store 变更共享
  能力。
- 四个现有 Store 日志模块只补充操作模块需要的窄接口、注释和日志；不改变数据格式、版本、
  阶段和目标状态。
- `tests/core/store-import.test.ts` 保留公开入口回归，并将具体操作测试迁移到对应模块。
- 新增恢复协调顺序、全量检查和零恢复保护测试。
- `tests/integration/tc017-link-command.test.ts`、`tc022-store-integrity.test.ts` 只补充阶段四行为
  回归，不拆分命令流程。

保持不变：

- `link` 的依赖计划、下载、项目目录预检、项目事务、Registry 保存、项目事务提交、转换清理
  和结果展示顺序。
- `check` 的问题模型、交互和修复流程。
- `RegistryManager` 已有原子导入、替换恢复和双向布局转换接口。
- 项目事务与 Store 事务的独立提交边界。
- 日志文件通用仓库、日志目录枚举基础能力和进程日志状态，留到阶段七。
- 软件包版本、配置版本、发布内容和 `gitLightweightDownload`。

#### 12.5 范围核对结果

三组调查均确认，阶段四可以在上述范围内完成职责拆分，不需要进入阶段五的命令应用协调，
也不需要修改 Registry 或日志持久化架构。当前需要用户核对的边界只有两项：

- `StoreImportService` 继续作为唯一公开入口，现有调用方保持不变。
- 四类恢复增加“全部只读检查通过后再开始执行”的统一准备阶段。

#### 12.6 内部模块与接口

阶段四使用七个内部模块，不增加新的命令层或 Registry 包装层：

| 模块 | 职责 |
|---|---|
| `store-mutation-support.ts` | Store 实体根目录、写入边界、内容身份、快照比较和来源复制核验 |
| `store-import-planner.ts` | 将下载或本地来源解释为平台目标、共享目标和跳过目标 |
| `store-import-operation.ts` | 普通导入的暂存、提升、Registry 提交、结束处理和前向恢复 |
| `store-replacement-operation.ts` | 已登记内容替换、旧快照恢复、提交判断、结束处理和恢复 |
| `store-platform-to-general-conversion.ts` | 平台转 General 的规划、执行、回滚、结束处理和恢复 |
| `store-general-to-platform-conversion.ts` | General 转平台的规划、执行、回滚、结束处理和恢复 |
| `store-recovery-coordinator.ts` | 四类日志统一只读检查、固定顺序执行、数量汇总和整体日志 |

`store-import.ts` 继续导出当前公开类型和 `StoreImportService`。公开方法的参数、返回值和异常
语义保持不变，内部通过以下窄接口协作：

```ts
interface StoreImportPlanner {
  validateLibraryRequest(
    options: StoreImportOptions,
    platforms: string[]
  ): Promise<Set<string>>;
  validateGeneralRequest(options: StoreImportOptions): Promise<GeneralImportValidation>;
  plan(
    options: StoreImportOptions,
    platforms: string[],
    includeExisting: boolean,
    includeShared: boolean
  ): Promise<PlannedImport>;
}

interface OrdinaryStoreImportOperation {
  execute(request: OrdinaryStoreImportRequest): Promise<PlannedTarget[]>;
  inspectPending(): Promise<StoreImportRecoveryInspection>;
  validatePending(inspection: StoreImportRecoveryInspection): Promise<void>;
  recoverPending(inspection: StoreImportRecoveryInspection): Promise<number>;
}

interface StoreReplacementOperation {
  execute(request: StoreReplacementRequest): Promise<void>;
  inspectPending(): Promise<StoreReplacementRecoveryInspection>;
  validatePending(inspection: StoreReplacementRecoveryInspection): Promise<void>;
  recoverPending(inspection: StoreReplacementRecoveryInspection): Promise<number>;
}

interface StoreLayoutConversionOperation<TOptions> {
  validate(options: TOptions): Promise<void>;
  convert(options: TOptions): Promise<StoreLayoutConversionResult>;
  inspectPending(): Promise<StoreLayoutRecoveryInspection>;
  validatePending(inspection: StoreLayoutRecoveryInspection): Promise<void>;
  recoverPending(inspection: StoreLayoutRecoveryInspection): Promise<number>;
}
```

上述接口为职责约束，实施时允许根据 TypeScript 类型推导减少重复声明，但不得把具体恢复状态
判断移入恢复协调器，也不得让操作模块反向依赖 `StoreImportService`。

恢复协调器显式保存四类固定顺序，不建立动态插件机制：

```ts
class StoreRecoveryCoordinator {
  async recoverPending(): Promise<number>;
}
```

`recoverPending()` 先取得四类检查结果并完成只读验证，再依次调用两个转换方向、替换和普通
导入的恢复接口。任一只读验证失败时，四类执行接口均不调用。执行阶段任一项失败时停止后续
恢复，保留已经完成的独立事务和失败事务日志，并记录各类完成数量。

#### 12.7 实施顺序

1. 提取 Store 变更共享安全能力和来源规划，保持现有调用结果；先运行普通导入和双向转换
   规划测试。
2. 提取普通导入操作和替换操作，保留 `StoreImportService` 的策略判断及两类操作顺序；运行
   导入、替换、嵌套依赖和并发测试。
3. 分别提取两个布局转换方向，保留现有 `StoreLayoutConversionResult` 及外层项目事务协作；
   运行两个方向的核心和 `link` 集成测试。
4. 新增恢复协调器，先检查四类日志再按固定顺序执行；运行恢复顺序、损坏日志零恢复和
   Registry 生命周期测试。
5. 补齐关键日志、接口注释和测试分层，删除 `store-import.ts` 中已经迁出的重复实现。
6. 执行独立架构复核、完整测试、构建、代码检查和差异检查；复核通过后更新阶段状态。

每一步只迁移一组完整职责及其测试。不得通过保留旧实现分支维持两套实现，也不得在同一步
顺带调整 `link`、`check` 或 Registry 的应用流程。

#### 12.8 验证与日志要求

| 验证项 | 方法 | 预期 |
|---|---|---|
| 公开入口 | `tests/core/store-import.test.ts` | 参数、返回值、异常和调用顺序保持不变 |
| 普通导入 | 操作模块测试 | 六个日志阶段、前向恢复、来源变化和 Registry 失败行为保持 |
| 内容替换 | 操作模块测试 | 暂存、备份、提升、回滚、提交后清理和快照保护保持 |
| 双向转换 | 两个方向的模块测试 | 规划、执行、旧/新快照判断、外部内容和再次中断全部覆盖 |
| 恢复协调 | 协调器测试 | 四类先检查、固定顺序、后一类损坏时零恢复、失败后停止 |
| 外层事务 | `tc017-link-command.test.ts` | 项目提交后结束处理，项目恢复后恢复 Store，第二项失败可恢复 |
| 完整性 | `tc022-store-integrity.test.ts` | 未知完整性版本、损坏日志和 Store 目录边界保持保护 |
| 生命周期 | `registry-lifecycle.test.ts` | 项目事务恢复、重新读取 Registry、Store 恢复顺序保持 |
| 整体回归 | 构建、代码检查、完整测试 | 无类型、规范和行为变化 |
| 差异检查 | `git diff --check` | 无空白错误和无关文件修改 |

操作模块日志继续使用现有四类名称，并覆盖请求来源、库、版本、平台、事务编号、当前阶段、
暂存与目标、内容身份、Registry 调用及返回、恢复方向、现场保留状态和最终结果。

恢复协调器新增以下整体日志：

- 开始时记录 Store、日志目录和固定处理顺序。
- 只读检查完成时记录每类待处理数、损坏数和阻止执行的类型。
- 每类执行前后记录输入数量、完成数量和累计完成数量。
- 失败时记录类型、事务、阶段、已完成数量、现场保留状态和停止后续处理。
- 成功时记录四类完成数量和总数。

不增加新的持久日志文件，不修改用户可见成功文案。

### 阶段五：应用协调

- `link` 分为计划、下载、Store 处理、项目目录处理、登记提交和结果展示。
- `check` 分为问题收集、统一结果模型、修复计划、修复执行和报告展示。
- `migrate` 的恢复状态机进入迁移协调器。

#### 12.9 调查结果与范围

阶段五开始前由三个独立调查任务分别检查 `link`、`check` 和 `migrate`。调查确认当前三个
命令文件合计超过一万行，应用顺序、业务操作、终端展示和测试入口混合在命令层。其中
`link.ts` 约 7,200 行，`check.ts` 约 2,600 行，`migrate.ts` 约 470 行。

本阶段只拆分应用协调，不改变命令名称、参数、交互顺序、用户文案、退出码、Store 布局、
Registry 格式、配置格式、软件包版本和配置版本。阶段六的 CodePac、Git 轻量下载、下载
产物分析、Git sparse、Git LFS 和 minisize 保持不变；阶段七的日志基础设施、公共类型整理、
测试接口清理和持久日志公共仓库保持不变。

`gitLightweightDownload` 的实现、配置迁移、命令入口、README、CHANGELOG 和测试继续作为
发布功能保护项，阶段五不得删除、回退或隐藏。

#### 12.10 目标调用关系

```mermaid
flowchart TD
    LC[link 命令] --> LP[link 展示]
    LC --> LCO[链接协调器]
    LCO --> LPL[链接计划]
    LCO --> LD[下载协调]
    LCO --> LS[Store 协调]
    LCO --> LPR[项目目录协调]
    LCO --> LR[登记提交]

    CC[check 命令] --> CP[check 展示]
    CC --> CCO[检查协调器]
    CCO --> COL[问题收集]
    CCO --> RPL[修复计划]
    CCO --> REX[修复执行]

    MC[migrate 命令] --> MCO[迁移协调器]
    MCO --> MJ[迁移日志]
    MCO --> FS[复制与链接工具]
    MCO --> CFG[配置]
    MCO --> REG[Registry]
```

命令模块只保留参数解析、全局锁入口、交互和结果展示。核心协调器拥有业务阶段顺序、失败
传播和提交条件。核心模块不得导入命令模块；展示模块不得修改 Registry、Store 或项目目录。

#### 12.11 `link` 设计

`link` 保留以下顺序和提交条件：

1. 普通模式执行 Registry 写入准备，预演模式只读取；平台、配置和子模块选择行为保持不变。
2. 在项目事务开始前完成静态依赖请求冲突、已知下载容量和输入范围检查。
3. 项目事务开始后，先处理主项目，再依次处理子模块；父依赖就绪后继续展开嵌套 action。
4. 每个依赖按“下载、Store 处理、项目目录处理”顺序完成。普通下载失败可以按现有规则跳过，
   完整性修复下载失败、Store 处理失败和项目目录处理失败必须停止。
5. 并行下载出现致命失败时等待同批任务全部结束，再进入项目事务回滚。
6. 合并真实依赖和隐式引用，保存 Registry，随后提交项目事务。Registry 保存成功是项目事务
   提交的前置条件。
7. 项目事务提交后再完成 Store 布局转换清理、空间统计、容量清理和更新检查；这些操作失败时
   保留对应恢复日志，不回滚已经提交的项目结果。

计划能力采用“初始计划加运行中展开”，因为嵌套配置可能在父库链接后才出现在项目目录中。
不得把整个项目改成一次性静态计划，也不得改变 action 的继承平台、跳过和循环诊断规则。

目标模块与接口：

```ts
interface LinkPlanningService {
  prepare(request: LinkPlanningRequest): Promise<LinkProjectPlan>;
  prepareScope(request: LinkScopePlanningRequest): Promise<LinkScopePlan>;
  expandAction(request: LinkActionPlanningRequest): Promise<LinkActionPlan>;
}

interface LinkDownloadCoordinator {
  execute(requests: LinkDownloadRequest[]): Promise<LinkDownloadOutcome[]>;
}

interface LinkStoreCoordinator {
  apply(request: LinkStoreRequest): Promise<LinkStoreOutcome>;
  applyPendingConversions(request: LinkConversionRequest): Promise<LinkConversionOutcome>;
}

interface LinkProjectCoordinator {
  apply(request: LinkProjectMutationRequest): Promise<LinkProjectMutationOutcome>;
}

interface LinkRegistryCommitter {
  commit(request: LinkRegistryCommitRequest): Promise<LinkRegistryCommitResult>;
}

interface LinkCoordinator {
  execute(request: LinkExecutionRequest): Promise<LinkExecutionResult>;
}
```

内部结果必须明确区分完成、取消、跳过和失败。现有命令文件公开的辅助接口在本阶段通过重新
导出保持可用；是否删除测试接口属于阶段七。

#### 12.12 `check` 设计

`check` 形成一份权威的 `CheckResult` 类型，现有 JSON 字段和嵌套结构保持不变。目标模块为：

- `core/check/types.ts`：检查结果、问题、修复请求、修复计划和执行结果。
- `core/check/collector.ts`：只读协调环境、数据一致性、空间和恢复日志检查。
- `core/check/integrity-inspector.ts`：项目、链接、孤立库、引用和 Store 完整性检查。
- `core/check/recovery-inspector.ts`：项目事务、清理、迁移和四类 Store 变更日志检查。
- `core/check/repair-planner.ts`：把首次结果与用户选择转换为不可变修复计划。
- `core/check/repair-executor.ts`：锁内重新检查确认范围并调用现有修复和空间执行器。
- `core/check/coordinator.ts`：协调扫描前准备、只读收集、修复计划和修复执行。
- `commands/check-presentation.ts`：进度、报告、详情、选择和确认，只返回用户选择。

扫描边界保持为：普通扫描先在全局锁内完成现有写入准备，再执行纯只读收集；`dry-run` 直接
执行纯只读收集。用户确认发生在锁外；修复时重新取得全局锁，再次执行写入准备并重新检查
首次确认的精确目标。新出现的问题不得附带处理，已经消失的问题可以从计划中移除。

本地未缓存依赖继续作为允许状态，只报告并提示按需运行 `td link`，不进入修复计划，也不触发
下载。未知完整性版本继续保护整个库版本。未登记平台继续只提供“暂不处理”和“删除无项目
引用内容”两个整体选项，不展示版本列表。`--json`、`--dry-run`、`--fix` 和 `--force` 的组合
优先级及现有输出保持不变。

问题收集器不得取得全局锁、恢复事务、迁移配置、保存 Registry 或修改 Store。修复计划器只
接收协调器提供的当前数据并生成深层只读、可序列化的计划，不读取 Registry、扫描 Store 或
创建服务。协调器在计划生成前统一完成项目事务、Store 变更、清理日志和登记迁移的写入准备，
修复执行器只消费确认计划并调用空间、引用和数据执行能力。本阶段不新建跨越所有资源的总事务。

#### 12.13 `migrate` 设计

迁移继续采用单向前向恢复。配置切换后发生失败时，配置保持指向目标 Store，迁移日志保留；
下一次恢复重新遍历全部登记项目并继续状态机，不自动回退配置、链接或目标目录。

```ts
interface StoreMigrationCoordinatorOptions {
  source: string;
  onProgress?: (event: StoreMigrationProgressEvent) => void;
}

interface StartStoreMigrationRequest {
  sourcePath: string;
  destinationPath: string;
  keepOld: boolean;
  requiredSize: number;
}

class StoreMigrationCoordinator {
  constructor(registry: RegistryManager, options: StoreMigrationCoordinatorOptions);
  inspectPending(): Promise<MigrationPendingInspection>;
  recoverPending(): Promise<number>;
  start(request: StartStoreMigrationRequest): Promise<MigrationExecutionResult>;
}
```

`start()` 创建日志后进入与恢复相同的状态机。`MigrationJournalData` 的版本、字段、目录和文件名
保持不变。迁移协调器不得调用 Registry 生命周期准备；命令必须先使用当前配置中的 Store
执行 `prepareRegistryForWrite()`，再让迁移协调器恢复待处理迁移，随后重新取得当前 Store
作为新迁移来源。`inspectPending()` 返回日志数据的只读快照，`recoverPending()` 与该接口共用
一次日志读取规则，不向调用方暴露可以修改持久状态的 `MigrationJournal` 对象。

状态机继续保持以下规则：`prepared/copying` 重新完整复制；`copied/promoting` 验证并提升；
`promoted` 切换配置；`configSwitched/linksUpdating` 重新更新全部登记项目链接；`linksUpdated`
验证目标、源和配置后处理旧目录；`sourcePreserved/sourceRemoved` 验证完成条件后删除日志。
删除源目录后、记录 `sourceRemoved` 前中断时，只有目标身份和配置均匹配才补记完成阶段。

#### 12.14 核对结果

调查发现两项现有行为需要在代码搬移前明确。用户确认均按建议处理：

1. `link` 在项目事务开始后显示额外平台选择。用户取消时，当前实现返回一个空作用域结果，
   外层仍可能继续子模块、重新生成项目登记并提交事务。本阶段将该状态定义为整个 `link` 取消，
   回滚本次项目事务，不保存空结果。
2. `check` 修复时先执行数据问题修复，再重新生成并核对空间计划。空间计划出现未经确认的
   新增或变化动作时，当前实现会停止空间校准，但前面的数据修复可能已经完成。本阶段在任何
   本次修复业务动作前完成数据目标和空间计划的全部复核。复核失败时，本次修复业务动作尚未
   开始；此前写入准备可能已经恢复历史事务、Store 变更或清理日志，也可能完成登记迁移，日志
   和结果必须如实记录这些状态变化。

这两项只修正取消与复核失败时的提交条件，不扩大用户选择范围，不新增兼容分支。

#### 12.15 实施顺序

1. 为两项已经核对的行为和三个命令的现有公开行为补充特征测试。
2. 提取迁移协调器并迁移完整状态机；保留命令文件的恢复函数重新导出，完成迁移专项复核。
3. 提取 `check` 统一模型、只读收集器和恢复日志检查器，保持 JSON 与报告结果。
4. 提取 `check` 修复计划器、执行器和展示模块，完成参数组合、授权范围和失败顺序测试。
5. 提取 `link` 计划与结果模型，保持初始计划和运行中 action 展开。
6. 提取 `link` 下载、Store、项目目录和 Registry 提交协调器，每迁移一组职责即运行对应测试。
7. 接入 `link` 总协调器并缩减命令文件，验证事务前、事务中、Registry 保存和提交后失败。
8. 补齐关键日志、删除已迁出的重复实现，执行独立架构复核、完整验证和保护项检查。

三条链路依次实施；单条链路内部按可独立测试的完整职责迁移。不得用旧实现与新实现双分支
维持两套流程，也不得在同一批修改中进入下一阶段。

#### 12.16 验证与日志

| 模块 | 重点验证 |
|---|---|
| `link` 计划 | 主项目、子模块、可选配置、额外平台、预演、静态冲突和动态 action 展开 |
| `link` 执行 | 并发等待、普通下载失败、修复下载失败、Store 与目录失败、临时目录处理 |
| `link` 提交 | 历史真实链接、隐式引用、重复登记、Registry 保存失败、事务提交后失败 |
| `check` 收集 | 三阶段进度、JSON 结构、未缓存依赖、恢复日志、只读零写入、完整性开关 |
| `check` 计划 | 全修复、选择性修复、未知版本、未登记平台整体动作、确认范围 |
| `check` 执行 | 锁内准备、目标交集、新问题排除、空间变化、引用身份和部分失败 |
| `migrate` | 每个持久阶段、复制与提升失败、配置切换、链接部分失败和源删除窗口 |
| 整体回归 | 构建、代码检查、完整测试、差异检查和发布功能保护项 |

日志继续使用现有日志工具，必须覆盖：命令输入与模式；计划来源和目标数；跨模块调用参数与
返回；事务、迁移和修复阶段切换；Registry 保存前后状态；Store 与项目目录实际变化；异常
发生时已经完成和仍保留的状态；取消、跳过、失败或完成的最终结果。迁移日志另需记录源、
目标、暂存目录、设备与 inode 校验、配置切换前后值、每个项目的登记依赖数和实际改写数。

本阶段不新增持久日志类型，也不调整日志抑制基础设施。

### 阶段六：CodePac 与下载

#### 目标与现状

阶段六分离环境检查、外部命令执行、CodePac 客户端、Git 轻量下载、下载产物分析和下载方式选择。
当前 `src/core/codepac.ts` 共 1,368 行，集中承担以上职责；对应测试文件共 2,257 行，也通过整模块模拟
耦合所有场景。阶段五已经建立 `LinkDownloadCoordinator`，负责链接业务中的批次等待、失败等级、产物
满足度和临时目录消费。阶段六继续使用该应用层边界，只替换其底层下载端口。

三组独立调查同时确认以下现存问题：

1. Git 失败后删除半成品目录失败仍会继续运行 CodePac，可能形成来源混合的临时产物。
2. 下载库目录缺失、不可访问或枚举失败会被解释为空产物，上层可能把下载失败登记为平台不可用。
3. 修复类下载的严格清理失败会覆盖主要下载异常，并使并行批次提前结束等待。
4. Git 轻量下载只清理已有子模块的 Git 载荷，没有初始化递归子模块，也没有拉取和验证子模块 LFS。
5. 嵌套 action 已解析 `fullgit`、`unshallow`、`disable_sparse`，执行下载时没有传递，配置声明没有生效。
6. CodePac、Git 和环境检测使用三套进程执行方式，错误、保活、代理和输出处理不一致。
7. 下载链缺少下载方式、回退原因、外部返回、产物检查和清理结果日志，用户复测后无法判断失败位置。
8. 代理状态为进程内共享状态；无代理配置的链接请求没有主动清空前一请求设置。
9. 平台名称规范化后再拼接删除路径，在大小写敏感文件系统中可能删除不到实际平台目录。
10. `td config` 将关闭 Git 轻量下载描述为“完整拉取”，与 CodePac 默认 minisize 行为不一致。

其中子模块、三项 action 参数和 sparse 路径校验已经由
`docs/design/codepac-source-adaptation-flow-review.md` 明确要求，属于既定能力尚未完整实现。阶段六将这些问题
放回各自职责模块修正，不增加迁移状态、延期记录或新旧并行流程。

#### 修改边界

允许修改：

- `src/core/codepac.ts`：保留现有公开导出和默认导出，改为委托唯一的新实现。
- 新增 `src/core/download/`：承载下载类型、命令执行、环境检查、CodePac 客户端、Git 轻量下载、产物分析和下载服务。
- `src/core/check/collector.ts`：继续消费原有环境检查结果，只调整实现来源。
- `src/core/link/download-coordinator.ts` 与下载相关类型：接入明确的下载端口，修正批次等待、错误保留和真实临时目录所有权。
- `src/core/link/scope-executor.ts`：只移除产物判定和临时目录清理所构造的假下载请求，改用窄输入接口。
- `src/core/link/coordinator.ts`：每次链接均传入本次代理设置，包含显式清空无代理状态。
- `src/core/parser.ts`、`src/core/project-dependency-graph.ts`、`src/core/link/nested-dependency-coordinator.ts`、`src/types/index.ts`：只补齐三项 action 下载参数的计划构造、继承和传递。
- `src/commands/config.ts`、README、CLI、CHANGELOG：只修正关闭轻量下载的行为描述，不改变配置名称和默认值。
- 对应单元测试、链接交叉测试和集成测试。

保持不变：

- `LinkDownloadCoordinator` 继续决定普通失败跳过、完整性修复和布局扩展失败停止，以及同批任务全部结束后汇总。
- Store 导入、布局转换、项目事务、Registry、空间计算和配置迁移不进入本阶段。
- `utils/git.ts` 继续负责项目本地提交识别和项目子模块配置发现。
- `codepac-cache.ts` 继续负责项目 `.cache` 的事务同步。
- `DownloadResult` 字段及字段含义、Store 布局和 Registry 格式保持不变。
- 空平台目录继续按共享内容处理；隐藏文件继续不用于认定平台目录包含业务内容。
- `gitLightweightDownload` 配置项、默认值、`1.1.0` 至 `1.2.0` 迁移、命令入口和开关含义保持不变。
- 软件包版本保持 `1.1.0-beta`，配置版本保持 `1.2.0`。
- 阶段七的持久日志基础设施、公共类型整理和测试专用接口清理不提前实施。

#### 目标调用关系

```mermaid
flowchart LR
    CHECK[健康检查收集器] --> ENV[环境检查器]
    LINK[LinkDownloadCoordinator] --> SERVICE[依赖下载服务]
    SERVICE --> GIT[Git 轻量下载器]
    SERVICE --> CP[CodePac 客户端]
    SERVICE --> ART[下载产物分析器]
    GIT --> RUN[外部命令执行器]
    CP --> RUN
    ENV --> RUN
    FACADE[core/codepac.ts 公开入口] --> ENV
    FACADE --> CP
    FACADE --> SERVICE
```

`core/codepac.ts` 只保留历史公开入口的委托，不保留第二套 Git、CodePac 或产物分析算法。

#### 核心接口

```ts
interface ProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  mode: 'argv' | 'shell-probe';
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  onStdoutLine?: (line: string) => void;
}

interface ProcessResult {
  started: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  startError?: Error;
}

interface DependencyDownloader {
  download(request: DependencyDownloadRequest): Promise<DownloadResult>;
}

interface DependencyDownloadRequest {
  requestId: string;
  url: string;
  commit: string;
  branch: string;
  libName: string;
  platforms: string[];
  sparse?: object | string;
  vars?: Record<string, string>;
  behavior: DownloadBehavior;
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  onTempDirCreated?: (tempDir: string, libDir: string) => void;
}

interface DownloadBehavior {
  gitLightweightDownload: boolean;
  fullGit: boolean;
  unshallow: boolean;
  disableSparse: boolean;
}

interface DownloadedPlatformEntry {
  actualName: string;
  normalizedName: string;
}

interface DownloadFailureCleanup {
  status: 'not-created' | 'completed' | 'failed';
  tempDir?: string;
  error?: unknown;
}

class DependencyDownloadError extends Error {
  readonly stage: 'prepare' | 'git' | 'fallback-cleanup' | 'codepac' | 'artifact' | 'final-cleanup';
  readonly backend: 'none' | 'git' | 'codepac';
  readonly primaryError: unknown;
  readonly attempts: Array<{ backend: 'git' | 'codepac'; stage: string; error: unknown }>;
  readonly cleanup: DownloadFailureCleanup;
}
```

接口约束：

- 外部命令执行器只返回结构化执行事实；环境检查器、Git 下载器和 CodePac 客户端分别解释业务含义。
- 每次命令启动取得本次代理环境副本，日志只记录是否配置，不记录代理地址和变量值。
- 默认下载服务持有唯一代理环境提供器；`setProxyConfig()` 更新其配置，`LinkCoordinator` 每次请求均调用该入口，下载服务开始处理请求时取得不可变环境副本。并行下载共享同一次请求配置，不读取后续变化中的对象。
- 进度回调继续流式接收输出；标准输出和标准错误只保留有限尾部。`git ls-tree` 与 `git lfs ls-files` 等需要完整列表的命令通过逐行回调形成结构化结果，不在内存中保留整段原始输出。
- Git 下载器返回“完成、条件不适用、失败”三种结果及明确原因；只有依赖下载服务决定是否改用 CodePac。
- 产物分析器保存实际目录名与规范平台名的对应关系，删除实际目录，严格区分空目录、目录缺失和读取失败。
- 下载服务唯一拥有临时根目录、Git 至 CodePac 的切换顺序和失败清理；`attempts` 保留 Git 与 CodePac 每次尝试的失败阶段，`primaryError` 保留最终导致请求失败的异常，`cleanup` 独立保留清理事实。
- 下载服务成功返回时，临时目录所有权交给 `LinkDownloadCoordinator`；后者立即表达为 `consumer` 或 `conversion-queue`。失败清理完成时表达为 `released`，失败清理未完成时表达为 `retained-after-cleanup-failure`，并保留目录位置和清理异常。
- `fullgit`、`unshallow`、`disable_sparse` 由 action 计划逐层继承。任一参数要求 CodePac 原生行为时，跳过自有 Git 轻量下载，并把对应参数交给 CodePac。
- 三项 action 参数只作用于该 action 产生的依赖及其后代 action，不传播到同级或父级依赖；父级值与当前 action 显式值合并后写入执行计划和嵌套上下文。
- `DownloadOptions` 在保留现有字段的基础上增加三项可选下载行为，默认均为 `false`；内部请求统一转换为必填的 `DownloadBehavior`。
- CodePac 平台列表为空时不生成 `-p` 参数，避免形成缺少参数值的命令。
- `setProxyConfig`、`isCodepacInstalled`、`checkCodepacEnvironment`、`getVersion`、`install`、`installSingle`、`update`、`downloadToTemp`、相关公开类型和默认导出继续存在，统一委托新模块。
- 下载业务和公开 CodePac 客户端的 `onProgress`、`onHeartbeat`、`onTempDirCreated` 均为观察回调。回调异常只记录调试日志，不改变外部命令、下载结果或临时目录状态。

外部行为保持项：

- Git 轻量下载资格仍为平台列表非空、commit 格式有效、sparse 配置能够解析；任一条件不满足时直接使用 CodePac。
- 十秒保活间隔和“仍在处理中，可能在同步大文件，期间无新日志”文案保持；每个并行命令使用独立计时器。
- 外部命令失败仍优先使用标准错误作为错误信息；没有标准错误时再使用退出码、信号或启动错误。
- `install` 的静默模式、CodePac 与 Git 参数数组、包含空格或特殊字符的目录行为保持。
- `CodepacEnvironmentCheck`、`CommandProbeResult` 和健康检查展示结构保持。

#### 下载顺序与失败规则

```mermaid
sequenceDiagram
    participant Link as LinkDownloadCoordinator
    participant Service as 依赖下载服务
    participant Git as Git轻量下载器
    participant CP as CodePac客户端
    participant Artifact as 产物分析器

    Link->>Service: 依赖、平台、变量、下载行为、请求编号
    Service->>Service: 创建本次临时目录和配置
    alt 允许自有Git轻量下载
        Service->>Git: clone、sparse、checkout、LFS、submodule、minisize
        alt Git失败
            Git-->>Service: 失败阶段和原因
            Service->>Service: 严格删除Git半成品
            Service->>CP: CodePac install
        end
    else 使用CodePac原生行为
        Service->>CP: CodePac install及action参数
    end
    Service->>Artifact: 严格检查并筛选实际下载内容
    Artifact-->>Service: DownloadResult
    Service-->>Link: 成功产物或保留原因链的错误
```

失败规则：

1. Git 半成品清理成功后才能运行 CodePac；清理失败立即返回同时包含 Git 失败和清理失败的错误。
2. 外部命令退出成功但库目录缺失、不是目录、不可读取或没有任何业务内容时，按下载失败处理。
3. 未请求平台清理后再次检查实际结果；清理失败或目标仍存在时按产物处理失败，不返回成功结果。
4. `LinkDownloadCoordinator.executeOne()` 捕获下载和清理异常并返回失败结果，失败所有权按实际清理结果记录；`execute()` 始终等待同批任务结束。
5. 普通下载失败继续由上层跳过；完整性修复、平台修复和布局扩展失败继续由上层停止。
6. 成功临时目录继续保留到 Store 或布局转换消费完成；下载服务只清理失败请求创建的临时目录。

#### Git 轻量下载完整行为

- 使用浅克隆、指定分支、关闭自动 LFS和稀疏检出；不使用 `blob:none`，避免 checkout 阶段逐文件向远端请求普通 Blob。
- 保持目标提交直接检出失败后按提交浅拉取并重试。
- 保持按 sparse 和请求平台选择主仓库 LFS 内容，未解析 LFS 指针触发 CodePac 切换。
- 补齐 `git submodule update --init --recursive`。主仓库继续按请求平台和 sparse 选择 LFS；各递归子模块没有独立平台映射，按 CodePac 的递归 submodule 行为拉取该子模块全部 LFS，并验证子模块已经初始化且工作区内没有未解析 LFS 指针。
- minisize 在主仓库和全部子模块验证完成后清理 Git 载荷，最后写入主仓库 `commit_hash`，该标记继续代表完整下载。
- sparse 路径继续拒绝空值、绝对路径和 `..`，并补齐前导 `-` 与 Git 路径参数不能安全表达的字符校验。
- 任一 Git、LFS、子模块、验证或 minisize 阶段失败均返回明确阶段，由下载服务执行一次严格切换。

#### 六批实施顺序

1. 外部命令执行与环境检查：提取统一执行器、代理环境副本和环境检查器；同批切换 `setProxyConfig`、`isCodepacInstalled`、`checkCodepacEnvironment` 及环境检查内部的 CodePac 版本探针并删除原实现，修正无代理请求未清空状态及 CodePac 存在性误判。公开 `getVersion` 归第三批迁移。
2. 下载产物分析：提取平台与共享内容识别；同批让现有 `downloadToTemp` 委托新分析器并删除原分析实现，修正缺失目录误判、实际平台目录删除和清理后验证。
3. CodePac 客户端：提取安装、单库安装、更新、版本和临时配置参数；同批切换对应公开入口并删除原实现，保留公开参数与错误含义。
4. Git 轻量下载：提取 clone、sparse、LFS 和 minisize；同批让现有 `downloadToTemp` 委托新下载器并删除原 Git 实现，同时补齐递归子模块、子模块 LFS 和路径校验。
5. 依赖下载服务与链接接入：提取唯一的方式选择、严格切换、临时目录和错误原因链；同批让 `downloadToTemp` 与 `LinkDownloadCoordinator` 委托该服务，删除原下载编排，修正并行批次清理异常覆盖主要错误并移除假请求。
6. action 参数贯通与公开入口核对：在 action 计划和嵌套上下文贯通三项参数，核对所有公开导出只委托新模块，修正文档与配置帮助。

每批完成后进行专项测试、构建、代码规范检查和差异检查。每批只提交该批职责，发现跨批问题先记录到
本节，不在当前批次扩大修改。每批提取一个职责时必须在同批切换全部对应入口并删除原实现，任何提交均不得
同时保留可执行的新旧两套实现。

#### 验证矩阵

| 批次 | 必须验证的场景 | 验证方式 |
|---|---|---|
| 1 | 命令成功、非零退出、信号退出、启动失败、分段输出、并行保活、回调异常、代理设置与清空、四项环境结果 | `npm test -- tests/core/process-runner.test.ts tests/core/codepac-environment.test.ts tests/commands/check-environment.test.ts` |
| 2 | 普通平台、平台变体、纯 General、空平台目录、隐藏内容、缺失或不可读目录、大小写目录、未请求平台清理及清理失败 | `npm test -- tests/core/downloaded-artifact-analyzer.test.ts` |
| 3 | 安装、单库安装、更新、版本、空平台参数、变量、sparse、代理、静默模式、特殊字符目录、标准错误和启动失败 | `npm test -- tests/core/codepac-client.test.ts` |
| 4 | Git 成功、提交补拉、sparse 推导、LFS 选择与指针、递归子模块、子模块 LFS、危险路径、minisize 标记顺序 | `npm test -- tests/core/git-lightweight-downloader.test.ts` |
| 5 | Git 成功、直接 CodePac、Git 切换 CodePac、切换清理失败、空产物、并行等待、主要异常与清理异常、临时目录消费 | `npm test -- tests/core/dependency-download-service.test.ts tests/core/link-download-coordinator.test.ts` |
| 6 | 三项 action 参数继承与执行、七类链接下载阶段、配置开关传递、全部公开入口与类型委托及用户帮助 | `npm test -- tests/core/project-dependency-graph.test.ts tests/core/link-nested-dependency-coordinator.test.ts tests/integration/tc017-link-command.test.ts tests/commands/config-command.test.ts` |
| 完整 | 健康检查、Store 完整性、配置迁移、全部链接流程和发布保护 | `npm run build`、`npm run lint`、`npm test`、`git diff --check` |

新增测试文件名可以按现有测试目录调整，但每项场景必须有明确归属。原 `tests/core/codepac.test.ts` 的场景按职责迁移，
不得通过删除断言减少覆盖。

七类真实链接下载阶段逐项验收：`layout-expansion`、`link-new`、`missing-batch`、`supplement`、
`nested-supplement`、`nested-general-supplement`、`nested-missing`。当前 `integrity-repair` 阶段只服务假清理请求，
第五批移除假请求时同步从 `LinkDownloadStage` 删除；修复语义继续由用途表达。四种用途分别核对
`normal`、`integrity-repair`、`platform-repair`、`layout-expansion` 的失败等级和清理行为。

第五批接入验证必须同时运行 `link-scope-executor`、`link-nested-dependency-coordinator`、
`link-layout-conversion-coordinator`、`link-platform-supplement-coordinator`、`link-download-coordinator` 和
`tc017-link-command` 测试。第一至第五批每次切换公开入口后均运行仍保留在 `tests/core/codepac.test.ts` 的相关场景，
直到这些场景按职责迁移完成，防止测试模拟旧模块后失去生产覆盖。

#### 日志要求

- 外部命令：请求编号、命令种类、参数摘要、工作目录、开始、结束、时长、退出码、信号和错误摘要。
- 环境检查：CodePac 命令、Git 版本、两种 Git LFS 检查和 CodePac 版本的输入及结构化结果。
- 下载服务：库、提交、请求平台、开关、action 下载参数、选择方式、切换原因、清理结果和最终结果。
- Git 下载：clone、过滤能力、sparse、checkout、补拉、主仓库 LFS、子模块、子模块 LFS、验证和 minisize 各阶段返回。
- CodePac：调用参数类别、平台键、临时配置位置、外部返回和失败类别。
- 产物分析：实际平台、规范平台、保留平台、清理平台、共享文件数量、读取异常和清理后检查结果。
- 链接层：继续记录业务失败等级、批次汇总和临时目录消费方，避免重复输出同一用户错误。
- 所有日志隐藏代理地址、带身份信息的仓库地址、配置变量值和可能含凭据的环境变量。

### 阶段七：基础能力

- 持久日志共享原子 JSON 文件仓库、目录枚举和文件位置校验。
- 日志抑制改为调用上下文状态，避免并发任务互相影响。
- 测试改为调用稳定服务接口，移除仅为测试公开的命令内部接口。
- 历史 `LibraryInfo` 与旧 Store 导入接口的去留必须在实施前单独核对。

#### 12.17 阶段七调查结果

当前共有七类持久 JSON 日志：四类 Store 变更日志、空间清理日志、Store 迁移日志和项目
`Transaction` 日志。它们分别重复实现目录枚举、文件读取、JSON 解析、文件名核对、原子保存和
完成后删除。各日志的数据版本、状态机、恢复方向和损坏处理具有独立业务含义，继续保留在各自
模块中，不合并为通用状态机。

调查确认以下结构问题：

- 多数日志直接读取日志目录内的 `.json` 路径，没有统一核对该路径是否为目录中的直接普通
  文件；单个日志文件为符号链接时，读取位置可以离开日志目录。
- `MigrationJournal.listPending()` 把所有目录读取异常解释为“没有待恢复迁移”，权限错误和
  路径类型错误可能因此被隐藏，后续写操作仍会继续。
- 原子文件临时名只有进程号与毫秒时间，同一目标在同一毫秒并发写入时可能冲突；各日志实例
  之间也没有统一的文件级写入顺序。
- `logger.ts` 使用进程全局 `stdoutSuppressionDepth`。`td check --json` 等待异步操作期间，
  同进程的无关任务也会被抑制标准输出。
- `commands/check.ts` 仍公开四个仅供测试使用的接口；`commands/link.ts` 仍重新导出多个核心
  辅助接口。测试因此依赖命令内部结构。
- `LibraryInfo` 仍是 Registry 的历史字段和多个恢复日志的新旧快照类型。当前阶段删除它会同时
  改变 Registry 格式和恢复协议，超出阶段七边界。
- `StoreImportService` 的导入、转换和恢复入口仍被生产协调器调用，应继续作为稳定服务入口。
  `storeImportContentsEqual` 的门面重新导出只有测试使用，可以让测试改为直接使用其所属核心模块。

#### 12.18 目标边界与调用关系

新增一个持久日志文件仓库，只负责安全文件事实：

```ts
interface JournalFileRepository {
  list(directory: string): Promise<JournalFileEntry[]>;
  readJson<T>(entry: JournalFileEntry): Promise<T>;
  writeJson(filePath: string, value: unknown): Promise<void>;
  remove(filePath: string, options?: { removeEmptyDirectory?: boolean }): Promise<void>;
}
```

仓库负责单段 `.json` 文件名、目录直接子文件位置、普通文件类型、JSON 解析、缺失目录、同一
日志目录的变更串行执行、原子写入、幂等删除和可选空目录清理。目录级串行保证文件写入、删除
与空目录生命周期不会交错，不同日志目录仍可并行。错误保留操作、目录、文件和原始异常。

各 Journal 继续负责数据版本、字段与业务路径校验、状态转换、创建时间排序、损坏文件保留、
恢复方向和用户可见错误。Registry 与 config 属于单文档仓库，继续使用现有原子文件能力，不接入
阶段七的持久日志仓库。

日志抑制使用 `AsyncLocalStorage` 保存当前异步调用上下文。标准错误、日志级别、JSON 结果的
直接输出和现有日志函数保持不变。

```mermaid
sequenceDiagram
    participant Command as 命令调用
    participant Context as 日志调用上下文
    participant Journal as 业务日志模块
    participant Repository as 持久日志文件仓库
    participant Disk as 文件系统

    Command->>Context: 建立当前调用的标准输出抑制状态
    Command->>Journal: 检查或更新业务日志
    Journal->>Repository: 枚举、读取、原子保存或删除
    Repository->>Disk: 核对直接普通文件并执行文件操作
    Disk-->>Repository: 返回目录、文件或异常事实
    Repository-->>Journal: 返回结构化结果或保留原始异常
    Journal-->>Command: 按本类状态机决定恢复、保留或停止
    Context-->>Command: 仅影响当前异步调用链的日志输出
```

#### 12.19 实施批次

1. 新增持久日志文件仓库及专项测试，接入四类 Store Journal。保持日志版本、默认目录、自定义
   目录子结构、恢复排序、损坏文件保留和错误语义。
2. 接入空间清理与迁移日志。清理日志继续保留完成后的空目录；迁移日志区分目录缺失和目录
   不可检查，并补齐文件名与日志编号一致性校验。
3. 接入项目 `Transaction` 日志。保留历史零字节日志隔离、恢复顺序、公开事务接口和业务状态；
   共享仓库只替代重复文件能力。
4. 将标准输出抑制改为异步调用上下文，补充嵌套、异常和并发隔离测试。
5. 测试分别改为调用 `core/check`、`core/link` 和 Store 支持模块的稳定接口，删除命令模块的
   `ForTest` 导出、链接命令辅助重新导出和 Store 内容比较的门面重新导出。命令入口本身继续
   通过集成测试验证。
6. 完成专项验证、完整测试、构建、代码检查和差异检查，再由独立代理核对范围和架构。

#### 12.20 验证与日志要求

| 范围 | 验证重点 |
|---|---|
| 文件仓库 | 缺失目录、权限错误、路径类型错误、非 JSON 文件、符号链接、非普通文件、并发同文件写入、原子写失败、幂等删除和空目录选项 |
| 四类 Store 日志 | 字段损坏、文件名与编号不一致、自定义目录、创建时间排序、保存失败和四类固定恢复顺序 |
| 清理与迁移 | 清理目录保留、迁移目录异常停止、迁移编号校验、恢复阶段与目标身份保持 |
| 项目事务 | 并发保存最新快照、损坏日志、历史零字节隔离、提交与回滚恢复顺序 |
| 日志上下文 | 当前调用抑制、嵌套抑制、异常后恢复、普通并发任务继续输出、标准错误继续输出 |
| 测试接口 | 命令模块只保留生产入口；核心测试使用所属稳定服务；用户命令行为和退出码保持 |
| 整体回归 | Store 恢复、迁移、清理、事务、check JSON、命令依赖关系、完整测试、构建、代码检查和差异检查 |

关键日志覆盖仓库操作、目录或文件、文件类型、调用 Journal、读取或写入结果、异常类别和最终
动作；各业务 Journal 继续记录事务编号、当前状态、输入、跨模块结果、恢复方向和现场保留状态。
日志不得输出带身份信息的仓库地址、代理地址、配置变量值或环境变量值。

#### 12.21 实施前待核对边界

- 项目 `Transaction` 一并接入共享日志文件仓库；其恢复状态机和历史隔离保持独立。
- 迁移日志目录出现权限错误或路径类型错误时记录并停止，只有目录不存在表示没有待恢复迁移。
- 拒绝目录中的单个 `.json` 符号链接或其他非普通文件；日志目录本身继续使用现有默认位置和
  自定义位置规则。
- 本阶段保留 `LibraryInfo`、Registry `libraries` 字段、Store 日志快照和 `StoreImportService`
  生产入口；只移除仅供测试使用的命令导出与 `storeImportContentsEqual` 门面重新导出。

### 阶段八：完整回归与最终架构复核

#### 12.22 验证范围与优先级

阶段八先验证、后判断，不预设新的结构调整。发现问题时只修改问题所属模块、对应日志和测试，
不得以最终复核名义扩大到版本、配置格式、Store 布局或已经确认保留的发布能力。

- P0：命令依赖图一致性；项目事务、Registry 与 Store 的失败恢复；只读命令不产生磁盘写入；
  Store 双向布局转换及中断恢复；损坏日志停止恢复；完整测试、构建和代码检查。
- P1：`link`、`check`、`migrate`、`status`、`reset`、`unlink`、`unavailable`、`clean` 和
  `calibrate` 的应用层与核心层边界；JSON 输出完整性；日志能否单独判断输入、阶段、跨模块返回、
  状态写入和最终结果。
- P2：重复实现、遗留测试接口、未完成标记、循环依赖、无生产调用方导出、文档状态与源码不一致。

#### 12.23 验证用例

1. 正常业务链：使用现有集成测试覆盖多平台、General、嵌套 action、版本升级、状态、解除链接、
   重置、清理、校准、检查修复和 Store 迁移，结果与当前业务规则一致。
2. 事务失败链：分别验证事务开始前失败、项目目录修改中失败、Registry 保存失败、Store 登记变化后
   失败和提交后清理失败；项目目录、Registry、Store 和持久日志状态与各自提交边界一致。
3. 恢复链：验证项目事务、四类 Store 事务、空间清理和迁移日志的损坏、权限、身份变化、中断恢复和
   重复恢复；现场保留与停止条件符合各状态机。
4. 只读链：验证 `dashboard`、`status`、`check` 只读模式和预演模式不会触发迁移、恢复或 Registry
   保存；待迁移配置和待恢复日志通过结构化结果展示。
5. 输出链：验证 `check --json` 与 `status --json` 的标准输出均为单一完整 JSON；调试日志、进度和
   普通并发任务不污染结果，标准错误继续表达异常。
6. 下载与发布保护：验证 Git 轻量下载开关、三项 action 下载参数、配置迁移和公开命令入口完整；
   软件包版本、配置版本、README、CHANGELOG 和 `.gitignore` 保持不变。
7. 静态架构：检查命令间依赖、核心到命令的反向依赖、循环依赖、测试专用导出、未完成标记和无调用方
   包装；发现项按高、中、低等级记录，不以格式偏好作为问题。

#### 12.24 验收步骤

1. 保存提交 `aec3277` 的工作区状态、版本字段和发布保护文件清单；四份本地未跟踪资料继续保留。
2. 三个独立代理分别检查应用与依赖关系、事务与恢复、日志与测试完整性，主代理逐项复核证据。
3. 运行 P0 专项测试和命令交叉测试；发现失败时先确认测试是否真实覆盖生产入口，再判断源码问题。
4. 对确认的问题补充运行时日志和回归测试，再在所属模块完成结构化修正；每项修正复核范围是否扩大或不足。
5. 运行完整测试、TypeScript 构建、全项目 ESLint 和 `git diff --check`。
6. 逐项核对版本、配置迁移、命令入口、README、CHANGELOG、`.gitignore`、Git 轻量下载和四份本地资料。
7. 独立代理完成最终复核后记录高、中、低等级问题数量；全部阻断问题解决后才能把阶段八标记为完成。

验证只使用临时测试目录和测试替身；清理范围限于测试自身创建的临时内容，不操作真实 Store、真实项目
或全局安装。

#### 12.25 实施结果

- 统一写入恢复：新增 `WriteRecoveryCoordinator`，由 `link`、`check` 修复、`migrate`、`clean`、
  `calibrate`、`reset`、`unlink` 和 `unavailable` 共八类写入口使用。固定顺序为项目事务恢复、
  Registry 重新读取、Store 变更恢复、Cleanup 恢复、Store 迁移恢复、最终 Store 重新读取、
  Registry 再次读取和历史登记迁移。任一阶段失败时停止后续恢复和业务写入，并保留已经确认的恢复数量。
- 最终 Store 传递：Store 迁移可能将目录从 A 切换为 B，协调器在迁移后重新读取配置并返回 B。
  交叉集成测试使用真实迁移日志、真实 Registry 和真实链接流程，确认历史链接、Registry 引用、
  `_shared` 登记、空间服务和新事务日志全部使用 B，A 删除后仍能完成登记补充。
- Cleanup 所有权：统一恢复只处理历史 Cleanup；当前命令创建的计划继续由对应应用协调器负责。
  删除前继续核对引用、空间状态、未知完整性版本和计划后的内容变化，失败时保留恢复日志。
- 应用职责：`status` 的状态计算迁入只读收集服务；`reset` 和 `unlink` 的目标解析、项目事务、
  Registry 提交、可选 Cleanup 与失败恢复迁入各自核心协调器。命令模块只保留参数、确认、展示、
  全局锁和退出码。
- 项目事务提交：`reset` 与 `unlink` 通过统一提交状态判断读取持久状态。`commit()` 抛出但状态已经是
  `committed` 时保留提交事实并继续 Cleanup；状态仍为 `pending` 时才进入回滚。提交与 Store 清理
  完成后的展示异常会记录事件、事务、Registry 状态、Store 状态和业务结果，不再误报业务失败。
- 结构化规则身份：手动不可用平台规则新增 `manualUnavailableRules` 结构化字段，以库名和可选提交号
  表达身份；公开 `key` 使用可逆 JSON 元组。旧字段继续按历史含义读取，首次增删规则时在同一次
  Registry 原子保存中完成转换，新旧版本之间不双写。只读状态与规则列表不会转换数据或修改文件。
- 规则统一归属：旧字段解析、新旧同身份合并、重复结构化身份整理、平台去重排序、输入校验、增删和
  转换均由 Registry 负责；`status` 和 `unavailable` 只消费库名、提交号和平台集合。保存成功后才更新
  内存，配置目录创建、文件锁或原子替换失败时，内存和磁盘继续保持原状态。
- 项目目录安全：`reset` 与 `unlink` 共用项目依赖目录安全检查，统一拒绝项目根目录和越界目录，
  两个命令各自的业务计划继续保持独立。
- 静态结构：新增生产模块依赖测试，持续检查核心模块不引用命令模块、用户命令模块不互相引用、
  生产运行依赖没有循环。测试专用命令导出继续保持删除状态。
- 完整性修复测试：旧测试曾继续替换 Registry 写入准备模块，使完整性修复测试意外读取用户配置。
  测试已经改为替换统一写入恢复协调器，生产实现保持不变，15 项完整性命令专项通过。
- 验证结果：结构化规则身份专项 3 个测试文件、137 项通过；最终完整测试 116 个测试文件、1,885 项
  通过、2 项按设计跳过；TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。
- 发布保护：软件包版本保持 `1.1.0-beta`，配置版本保持 `1.2.0`。`package.json`、
  `package-lock.json`、README、CHANGELOG、`.gitignore` 均无变化；`gitLightweightDownload` 的配置、
  默认值、迁移、命令入口、下载实现和测试保持完整；四份历史未跟踪资料仍在原处。
- 首轮最终复核修正：Registry 对 `@scope/lib` 通用规则与 `@scope/lib@commit` 精确规则的解析已经修正；
  `status` 与 `unavailable` 改为使用 Registry 返回的库名和提交字段。状态收集将目录缺失与访问失败分开，
  `ENOENT`、`ENOTDIR` 表示缺失，权限、磁盘和程序异常停止输出；命令入口将文件访问异常映射为 `IOERR`。
  日志覆盖检查阶段、目录、调用模块、错误编号、错误消息和最终结果。
- 第二轮最终独立复核与修正：复核发现字符串持久键无法区分 `foo@bar` 通用规则和 `foo`、提交 `bar`
  的精确规则，并发现重复结构化身份删除、修改输入校验、状态异常分类、配置目录创建失败日志和边界测试
  五类问题。修正后，结构化身份能够分别查询和删除；增删前统一整理重复身份；保存前校验完整文档；
  状态收集依据 Node 文件系统异常结构区分文件访问错误与程序错误；关键失败阶段均有完整日志和测试。
- 最终独立复核：规则身份复核结果为高等级 0 项、中等级 0 项、低等级 0 项；发布功能保护复核确认实现、
  命令、配置、迁移、README、CHANGELOG、软件包文件和测试保持一致。`prepareRegistryForWrite()` 与
  `recoverPendingMigrations()` 仍是无生产调用方的历史兼容接口，依据公开接口保护规则继续保留，记为
  2 项非阻断低等级遗留项，删除前需要另行确认。
- 当前状态：阶段八完成。完整测试、构建、代码检查、差异检查、发布保护和两项最终独立复核均通过。
  本阶段尚未提交、发布或推送。

## 十三、代理交付要求

每个实施代理必须提交以下内容：

1. 修改范围和实际修改文件。
2. 修改前后的调用关系。
3. 新增或变化的接口。
4. 关键失败链路与日志字段。
5. 新增测试、原有测试和完整测试结果。
6. 明确列出未修改内容。
7. 自查是否存在范围扩大、范围缩小、重复实现或临时分支。

独立复核代理必须检查：

- 实现是否满足该阶段全部目标。
- 是否改变用户行为、配置、Store 布局或 Registry 格式。
- 是否遗漏调用方。
- 是否保留事务恢复和未知完整性保护。
- 是否形成新的循环依赖或命令间依赖。
- 日志能否独立判断输入、阶段、跨模块结果、写入状态和最终输出。
- 测试是否包含失败流程和跨模块协作。

## 十四、复核记录

### 阶段 0

- 状态：完成
- 记录：完成整体架构分级、当前与目标组件关系、实施边界和验收条件。
- 主代理复核：已核对当前提交、版本字段、代码和测试规模、组件调用关系、禁止修改项及各阶段验收条件，与当前代码一致。
- 验证结果：文档共 418 行，包含当前与目标组件图、阶段范围、接口要求、测试要求、日志要求和逐阶段状态表。

### 阶段 1

- 状态：完成
- 实施记录：首轮实现新增 `CommandFailure`，移除 `link`、`reset`、`unlink` 业务流程中的 `process.exit()`；深层 `linkScope` 失败能够返回既有事务回滚；`reset` 和 `unlink` 在首个项目目录操作失败时停止 Registry 和 Store 后续处理，并增加失败阶段日志与集成测试。
- 主代理复核：`link` 错误传播符合阶段目标。`reset` 和 `unlink` 仍直接逐项修改项目目录，后续项目目录、历史清理恢复、Registry 保存或 Store 清理失败时没有恢复已完成的目录操作；当前 `transaction=none`、`rollback=not-applicable` 与磁盘事实不符。阶段一要求只覆盖到首个目录操作失败，存在范围缩小。
- 独立代理复核：不通过。确认 `reset` 多路径中途失败、Registry 保存失败和 Store 多组部分失败会留下部分状态；确认 `unlink` 复制失败、多依赖中途失败、标记移除失败、Registry 保存失败和清理恢复失败会造成项目目录与登记不一致。现有新增测试没有覆盖这些失败阶段。
- 首轮验证结果：相关 3 个集成测试文件共 84 项通过，`git diff --check` 通过。测试结果证明退出传播和首个操作失败行为，不能证明完整状态一致性。
- 修正要求：所有当前操作开始前先恢复历史项目事务与清理日志；使用现有 `Transaction` 保护全部受影响项目路径和 Registry 文件，失败时统一回滚并恢复 Registry 内存状态；项目事务提交后再调用独立 `CleanupExecutor`，清理失败保留前向恢复日志并明确记录项目事务已经提交。
- 必须补测：`reset` 多项目第二项失败、Registry 保存失败、Store 多组部分失败及恢复；`unlink` 单依赖复制失败后恢复原链接、第二依赖失败后全部恢复、Registry 保存失败、`--remove` 清理失败的提交后状态、历史清理日志恢复失败；命令入口最终错误次数、全局锁释放和日志状态真实性。
- 修正实施：`link`、`reset`、`unlink` 的业务失败统一返回命令入口；项目目录与 Registry 共用一个 `Transaction`；`reset` 和 `unlink --remove` 在项目提交前持久化 Store 清理计划，提交后独立执行；项目回滚时取消未执行计划，项目提交后的清理失败保留日志继续恢复。
- 清理日志：新日志保存 `deleteKind`、`requireUnreferenced`、`expectedRelease` 和 `deferredUntilProjectReferencesRemoved`；恢复前重新检查 Store 目录边界、计划容量、显式引用、隐式引用和完整性版本。旧 `prepared` 日志缺少完整删除条件时保留 Store 和登记，已开始操作按既有恢复规则继续。
- 链接身份：`unlink` 复制和 `reset` 删除前核对库、提交和平台身份；保留普通目录、Store 外链接和异构 Store 链接；单平台顶层链接仅匹配登记平台，多平台登记必须使用项目目录内的逐平台链接，General 顶层链接仅匹配 `_shared`。
- 错误与日志：`CommandFailure` 保留调用方指定的退出码，全局锁竞争明确返回 `LOCK_HELD`。命令日志覆盖输入、配置、恢复、Registry、平台、项目事务、Store 清理、回滚结果和最终退出码。
- 独立复核：确认两段提交、恢复条件、隐式引用保护、退出码和日志修正有效。复核建议拒绝所有顶层链接；主代理核对 `linkLibrary()` 公开行为、现有登记和本文“保留旧公开接口”边界后，保留身份一致的单平台和 General 顶层链接，仅拒绝丢失平台身份的多平台顶层链接。
- 主代理复核：阶段一的修改范围与失败语义符合计划；项目事务和 Store 清理继续保持独立；依赖图、Store 导入、Registry 格式、配置和发布功能保持原有职责。完整隐式依赖统一处理属于阶段二，本阶段只实施删除保护。
- 最终验证：`npm run build` 通过，`npm run lint` 通过，`git diff --check` 通过，完整 `npm test` 共 72 个测试文件通过、1,209 项通过、2 项跳过。
- 阶段边界：阶段二“统一项目依赖图”仍为未开始。

### 阶段 2

- 状态：完成
- 调查记录：确认四个命令和 `link` 布局转换共存四份依赖遍历，在可选配置、子模块选择、访问键、目标路径和错误报告上存在差异。
- 设计记录：拟新增核心层依赖图服务，同时提供完整遍历和分步遍历；命令传入已经决定的平台、可选配置和子模块范围，解析服务返回标准节点与诊断。
- 主代理复核：确认嵌套配置可能在父库链接后才出现，分步遍历是保留 `link` 正确顺序的必要边界。确认声明图与 Registry 真实链接集合需要分开表示。
- 独立代理调查：`phase2_behavior_matrix` 完成只读调查，确认 action 库集合扩大、可选配置覆盖不一致、访问键缺少上下文、根目录配置重新查找和静默丢失诊断五类问题。
- 核心服务实施：新增 `src/core/project-dependency-graph.ts`，提供范围解析、action 分步展开和完整项目声明图三层接口；节点同时保存 CodePac 配置分组平台与真实链接平台。action 未显式指定平台时继承真实链接平台，显式指定时按 action 平台重新计算，避免 `macOS-asan` 退化为 `macOS`。
- 核心循环语义：调用栈身份包含嵌套配置、目标目录、CodePac 平台、真实链接平台和库选择；同一配置在不同目标目录或平台下可以展开，重复进入同一身份时形成错误诊断。`disable_action` 阻止后续 action 展开，命名跳过只由本次调用的 `skipActionNames` 控制。
- 核心诊断与日志：主配置、可选配置、action 命令、action 配置访问、配置解析、循环、缺失选择均返回结构化诊断，包含 `action-config-missing` 等明确类型；日志包含阶段、配置、目标、范围、平台、库选择、异常消息和输出节点数。
- 核心测试：新增 `tests/core/project-dependency-graph.test.ts` 共 19 项，覆盖可选配置顺序覆盖、错误配置保留有效结果、action 局部库选择、平台变体继承、显式平台、合法平台重复、父依赖准备后的分步展开、空父 action 停止、`disable_action`、命名跳过、真实循环、空平台全分组、子模块全选与指定选择、缺失选择、无效 action、损坏子模块配置，以及同路径、不同目标目录、不同子模块范围、变量差异和 `sparse` 差异的 Store 内容请求冲突。
- `link` 接入：顶层范围、可选配置和 action 分步展开改为使用统一服务；嵌套配置内容损坏时停止并回滚，父依赖尚未生成嵌套配置时保留最后一次真实链接；Store 布局转换改为读取完整声明图，旧的独立遍历和循环状态已经删除。
- `status` 接入：状态依赖来自当前声明图，Registry 继续提供平台、可选配置和子模块选择；文本输出展示诊断，结构化输出增加 `diagnostics`；Registry 中历史真实链接不会进入当前声明统计。
- `reset` 接入：Registry 命中时继续使用最后一次真实链接，配置补查改为统一声明图；action 局部库选择不会扩大到兄弟库，补查遇错误诊断会在项目目录和 Registry 修改前停止。
- `unavailable` 接入：移除对 `link` 命令内部函数的反向依赖；登记项目使用 Registry 选择，未登记项目读取全部平台分组和全部子模块；`add/remove` 遇错误诊断时保持 Registry 不变并返回数据错误码，`list` 展示诊断和仍可读取的规则。命令入口统一负责初始化检查、全局锁、最终错误和退出码。
- 子模块诊断：`findSubmoduleConfigs()` 保留已经发现但内容损坏的配置，由统一图形成结构化错误，修改类命令不会再基于不完整依赖集合继续处理。
- 首轮独立复核：不通过。完整图会展开父 action 未命中依赖的后代；同一项目位置的不同 `sparse` 或有效变量被节点合并，布局转换可能遗漏内容冲突。修正后，空父 action 分支与真实 `link` 一致停止，节点合并只在内容请求一致时进行，冲突形成错误诊断并阻止修改类命令。
- 第二轮独立复核：不通过。节点位置身份仍不能代表 Store 内容身份；同一库和 commit 位于不同目标目录或不同子模块范围时，内容请求差异不会形成诊断，普通 `link` 分步解析也没有跨 action 累计请求身份。冲突日志同时缺少第一份配置和两侧请求身份。
- 第二轮修正：新增统一 `DependencyRequestTracker`，按库名和 commit 核对 Store 内容请求，位置节点继续分别保留。完整图跨目标目录和范围形成诊断；`link` 在事务开始前预检当前可访问配置，并在事务内继续核对运行中才生成的嵌套配置。预检只提前阻止内容请求冲突，配置损坏、循环和其他 action 错误仍按原有业务阶段处理和回滚。冲突日志记录前后配置、链接位置、范围和两侧请求身份。
- 回归修正：旧 `reset` 二级 `targetdir` 测试使用了父 action 未命中依赖却继续展开的无效构造；测试数据补充真实父依赖后继续验证二级目标目录。首次内容预检曾提前阻止全部图错误，导致深层配置损坏不再进入事务回滚；预检范围随后限定为 `dependency-request-conflict`，原事务错误传播测试恢复通过。
- 最终独立复核：通过。第三轮只读复核确认项目位置身份、Store 内容身份和下载请求身份已经分开表达；事务前预检与事务内动态解析使用相同冲突规则；`status`、`reset`、`unavailable` 和 General 转平台布局转换均消费统一图。复核未发现高或中严重度问题。
- 最终补测：独立复核提出的两项低严重度测试缺口均已补齐。新增 `sparse` 独立冲突测试；新增循环 action 集成测试，确认事务前预检继续执行、事务启动后发现循环并完整恢复 Registry、项目目录和 Store。
- 主代理复核：阶段二实现保持声明依赖与最后一次真实链接分离，覆盖静态可见配置和父库就绪后动态出现配置两种处理时机；四个命令、布局转换和普通 `link` 没有保留重复的依赖遍历规则。修改范围没有进入 Registry 生命周期、Store 协调器、配置版本或发布功能。
- 最终验证：`npm run build`、`npm run lint` 和 `git diff --check` 通过。阶段二依赖图、`link`、多配置、`status`、Store 完整性、`reset`、`unavailable` 和 Git 工具共 55 个测试套件、235 项全部通过。完整测试共 405 个测试套件、1,243 项通过、2 项按设计跳过，没有失败。

### 阶段 3

- 状态：完成
- 调查记录：`phase3_registry_lifecycle` 与 `phase3_command_matrix` 完成独立只读调查，确认
  Registry 加载、项目事务恢复、Store 变更恢复和两类历史迁移混合；确认单例快速分支
  可能跳过后续项目事务检查，并确认动态导入掩盖 Registry 与 Store 导入之间的职责循环。
- 主代理复核：采用“项目事务恢复 -> Registry 重新读取 -> Store 变更恢复 -> 历史迁移”
  的固定顺序。空间清理恢复和 Store 目录迁移保持现有命令归属，避免阶段三扩大行为范围。
  用户确认 `RegistryManager.load(options)` 停止旧参数语义并改为纯读取。接口交叉检查补充
  `check` 在用户确认后重新取得锁时必须再次准备写入并重新检查待修复内容。
- 实施计划：分为 Registry 纯读取与历史迁移、生命周期与命令接入、`check` 恢复日志报告
  三组实施任务。每组完成后执行定向测试，整合后由高强度独立代理复核，再执行完整验证。
- Registry 核心实施：`load()` 和 `reload()` 只负责文件读取、解析和内存更新，删除恢复与
  迁移状态字段以及对项目事务、Store 导入服务的动态依赖。读取失败保留原内存状态；文件
  缺失生成独立空副本。异步 `mutateAtomically()` 在完整草案计算和原子保存均成功后才更新
  内存，草案无变化时跳过保存。
- 历史迁移实施：新增独立迁移模块，在同一草案中迁移旧 `referencedBy`、补充 `_shared`
  登记并重新推导库级数据。Store 登记缺失、项目登记缺失和未知完整性版本继续按既有规则
  保留；目录扫描、容量计算或保存失败时 Registry 内存与文件保持不变。
- 生命周期实施：新增无内部状态的协调器。只读入口固定检查项目事务后懒加载 Registry；
  写入入口固定执行项目事务恢复、Registry 强制重新读取、Store 变更恢复和历史迁移，并
  返回本次恢复与迁移统计。
- 命令接入：`dashboard`、`status`、`unavailable list` 和通用空间服务使用只读入口；
  `link`、`clean`、`calibrate` 的预演模式使用只读入口，普通模式以及 `reset`、`unlink`、
  `migrate`、`unavailable add/remove` 使用写入入口。生产代码中的旧 `load(options)` 调用和
  Registry 内部恢复入口已经清除。空间清理日志和 Store 目录迁移继续由原命令负责。
- `check` 实施：普通扫描前在锁内准备写入；四类 Store 变更日志和项目事务日志均可只读
  报告待恢复或损坏状态。Store 日志损坏时只恢复独立项目事务并强制重新读取 Registry，
  保留 Store 现场。用户确认修复后重新取得锁、再次准备写入并重新检查数据问题；独立损坏
  Store 修复入口也重新核实目标，只处理仍然损坏的内容。
- `check` 确认范围：首次扫描的空间计划作为本次处理范围。锁内重新扫描只允许原动作保持
  不变或减少；新增登记动作和属性变化在任何本次业务修改前停止。用户选择删除未登记平台
  时，同样核对目录、容量和引用身份；用户选择保留时，未登记平台不属于执行范围，其变化
  不阻止独立的登记校准。真实链接引用通过库、版本、平台、项目和链接位置五项身份限定，
  只补充首次确认的目标，并根据实际修复结果准确报告剩余差异。
- 预演入口：`link --dry-run`、`clean --dry-run` 和 `calibrate --dry-run` 均直接进入只读流程，
  不获取全局写锁，不创建锁文件、事务目录或清理日志目录。
- 测试修正：命令测试改为模拟生命周期边界。`reset` 失败夹具使用当前 Registry 引用格式，
  继续逐字节验证失败后的 Registry 文件一致。损坏 Store 集成场景改为真实破坏文件并通过
  完整性检查产生修复目标，同时保留过期修复结果不得误删完整内容的测试。
- 公共文档：`docs/API.md` 已记录 `load()`、`reload()` 的纯读取语义、生命周期接口、全局锁
  前提、固定写入顺序和空间清理与 Store 迁移的职责边界。
- 保护项核对：软件包版本保持 `1.1.0-beta`，配置版本保持 `1.2.0`；`package.json`、
  `package-lock.json`、`README.md`、`CHANGELOG.md`、`.gitignore`、配置实现和配置命令均未
  修改，`gitLightweightDownload` 的实现、命令、文档和测试保持完整。
- 首轮独立复核：发现 `check` 在用户确认后重新生成全量空间计划，可能处理确认后新增的登记
  动作或未登记平台；同时发现 `link` 和 `clean` 的预演入口仍会创建全局锁文件。修正后，
  空间计划增加确认范围比较，两个预演入口跳过写锁，并通过真实命令入口验证零写入。
- 第二轮独立复核：发现空间范围比较前仍会全量补充项目引用，使新增引用差异可能先于范围
  检查写入 Registry。修正后，计划存在性和范围检查位于本次业务修改之前；引用修复接口改为
  接收结构化目标并返回实际修复目标，确认后新增的项目引用不会附带处理。
- 最终独立复核：未发现新的高风险或中风险实现问题。确认 Registry 读取、迁移、恢复职责已经
  分离；写命令顺序统一；`check` 形成“写入准备、范围复核、限定引用修复、执行器再次验证”
  的完整流程；预演入口保持只读。
- 补充测试：四类 Store 变更日志分别覆盖待恢复和损坏报告；只读项目事务检查失败后不读取
  Registry；多候选迁移在后一个 `_shared` 扫描失败时放弃整个草案；空间计划子集继续执行；
  保留未登记内容时其变化不阻止登记动作；引用目标身份缺失时保持 Registry 不变。
- 最终验证：`npm run build`、`npm run lint` 和 `git diff --check` 通过。完整 `npm test` 共
  75 个测试文件、1,279 项通过、2 项按设计跳过，没有失败。

### 阶段 4

- 状态：完成。
- 职责拆分：`StoreImportService` 从 3,253 行降至 931 行，继续作为唯一生产入口，保留嵌套
  依赖处理、同库同版本串行和公开类型。普通导入、内容替换、平台转 General、General 转平台、
  来源规划、共享安全能力和恢复协调分别进入七个内部模块，没有保留第二套实现。
- 恢复协调：四类日志先全部检查并完成只读验证，全部通过后再按“平台转 General、General 转
  平台、内容替换、普通导入”的固定顺序执行。每类实际执行前重新验证；损坏日志和验证失败
  日志均包含操作类型、事务编号、阶段、累计完成数量和现场状态。
- 内容安全：内容替换和双向布局转换在回滚或结束处理删除任何正式目录、备份或暂存目录前，
  都验证路径归属与内容身份。备份变化、正式位置出现外部内容、Registry 新旧快照混合、未知
  完整性版本及非空事务暂存目录均保留现场和日志并停止。
- Registry 提交快照：高风险集成测试发现库级预览的 `lastAccess` 会被导入条目或待删除旧条目
  覆盖，导致成功替换被误判为未提交。Registry 原子导入在内存和磁盘分支统一采用“显式库级
  预览、新导入条目、待删除旧条目”的元数据优先级；内容替换在生成新条目时确定无引用时间
  标记，使事务日志、库级预览和真实写入使用同一完整快照。严格的新旧快照判断、外部变化
  保护和 Registry 格式保持不变。
- 测试职责：`store-import.test.ts` 只保留公开入口、嵌套依赖、串行和跨模块行为；普通导入、
  内容替换、两个布局方向及恢复协调分别使用独立测试文件。迁移前 111 项相关测试完整保留，
  并增加只读验证后状态再次变化、Registry 快照回调失败、项目平台引用分配和分类日志检查
  失败、普通合并多删除失败原子性及无引用时间标记一致性测试，共 123 项。
- 独立复核：首轮高强度复核发现内容替换回滚、三个结束处理、事务暂存目录及恢复协调失败
  日志存在保护缺口；修正后补充备份身份、正式目录归属、完整 Registry 快照和分类日志测试。
  测试拆分代理确认没有遗漏或重复。真实 Registry 复核随后发现并定位上述提交快照偏差，修正
  后 10 项失败全部恢复通过。
- 第二轮独立复核：发现双向转换测试替身在 Registry 快照回调失败时会留下部分状态，且没有
  按项目实际平台分配引用；同时发现内容替换快照不一致日志无法指出完整字段差异，恢复协调的
  分类日志检查异常缺少类型信息。修正后，测试替身使用临时草案并在回调成功后一次替换状态，
  按项目直接依赖和隐式引用分配平台引用；内容替换日志输出完整 StoreEntry 和 LibraryInfo
  差异字段，分类日志检查记录操作类型、异常和未修改状态。
- 测试替身复核：普通合并分别生成当前内存与持久化结果，保留两边原有引用和时间信息；双向
  转换同时验证持久化旧 Store 快照与当前项目迁移状态，只把参与迁移的项目快照写入持久化
  项目。快照回调、多个删除目标或项目预检任一失败时，当前状态与持久化状态均保持不变。
- 主代理复核：生产调用方仍只依赖 `StoreImportService`；四类日志格式、状态规则、Store 布局、
  Registry 格式、命令流程和用户交互保持不变。`package.json`、`package-lock.json`、`README.md`、
  `CHANGELOG.md`、`.gitignore`、软件包版本、配置版本和 `gitLightweightDownload` 均未修改。
- 最终验证：`npm run build`、`npm run lint` 和 `git diff --check` 通过；`tc017-link-command` 与
  `tc022-store-integrity` 共 132 项通过；完整测试共 80 个测试文件、1,308 项通过、2 项按设计
  跳过，没有失败。`format:check` 仍报告仓库既有的 114 个文件格式差异，本阶段没有执行全项目
  格式化。

### 阶段 5

- 状态：完成。`migrate`、`check`、空间校准、清理恢复、Registry 生命周期和 `link` 应用协调的
  实施、独立复核与复核修正均已完成。阶段五八项实施顺序全部完成，命令层与核心层职责、失败
  恢复归属、日志覆盖、完整测试和发布保护项均按本阶段设计核对通过；阶段六至阶段八尚未开始。
- 独立调查：分别完成 `link`、`check` 和 `migrate` 的职责、调用关系、事务边界、恢复规则、
  日志和测试调查；三项调查均未修改代码。
- 设计记录：确定命令层只保留参数、交互和展示；核心协调器分别承担链接阶段顺序、检查计划
  与执行、迁移前向恢复状态机。模块依赖、接口、八批实施顺序和验证矩阵记录在 12.9 至
  12.16 节。
- 核对结果：额外平台选择取消时取消整个 `link` 并回滚项目事务；空间计划复核失败时在全部
  业务修改前停止。
- 迁移协调器实施：新增 `StoreMigrationCoordinator`，新迁移与中断恢复使用同一状态机；命令
  层保留 Registry 写入准备、目标检查、容量展示、确认和进度展示。迁移日志版本、字段、目录、
  前向恢复顺序和配置切换后的行为保持不变。命令文件由 469 行降至 202 行，旧状态机实现已经
  删除。
- 迁移批次验证：迁移恢复 29 项、迁移日志 3 项和迁移复制规则 3 项，共 35 项通过；
  TypeScript 构建、代码检查、涉及文件格式检查和 `git diff --check` 通过。完整测试共 80 个
  测试文件、1,330 项通过、2 项按设计跳过，没有失败。
- `check` 第一批实施：新增统一检查结果类型、只读收集器、完整性检查器和恢复日志检查器；
  `check` 命令继续负责参数、写入准备、修复、空间校准、交互和展示。核心收集器固定使用
  `config.load({ migrate: false })`，不取得锁、不恢复事务、不保存 Registry，也不修改 Store。
  命令文件由约 2,618 行降至 1,687 行，原收集、完整性和恢复日志实现已经删除。
- `check` 行为保护：现有 JSON 字段及顺序保持不变；普通扫描仍先在锁内完成写入准备，
  `dry-run` 跳过全部写入准备；本地未缓存依赖只进入提示，未知完整性版本保护整个库版本，
  共享平台冲突继续独立于 `--integrity`。四类 Store 变更日志和项目、清理、迁移日志均通过
  只读接口形成原有 `recovery-log` 空间问题。
- `check` 第一批验证：命令、环境、完整性、验证和修复专项 5 个测试文件共 70 项通过；链接与
  Store 完整性 2 个集成测试文件共 132 项通过。完整测试共 80 个测试文件、1,339 项通过、
  2 项按设计跳过，没有失败；TypeScript 构建、代码检查、涉及文件格式检查和
  `git diff --check` 通过。
- `check` 第一批独立复核：首轮发现只读收集器虽然使用只读配置加载，后续 Store 路径读取仍会
  间接触发默认配置加载。修正后，收集器只加载一次只读配置，并将同一 Store 根目录显式传给
  完整性检查和空间服务；新增 `existsAt()` 与 `fullVerifyAt()` 分离物理 Store 检查和配置读取。
  最终复核没有发现功能阻断，无关格式差异已经清除。
- `check` 第二批实施：新增修复计划器、修复执行器和检查协调器；报告、详情、进度、菜单、
  复选、未登记整体动作和确认输入迁入独立展示模块，命令层保留参数和流程分派。修复协调器
  在用户确认后重新取得全局锁，完成 Registry 写入准备和清理日志恢复，再重新读取 Registry，
  随后依次完成数据复核、空间复核、空间执行、引用执行和数据执行。
- `check` 第二批首轮独立复核：不通过。发现确认计划生成后仍有两次清理日志恢复；数据和引用
  先执行会使生产空间执行器拒绝旧签名；保留未登记内容时没有检查状态变化；引用新增和身份
  变化会被忽略；重复数据键没有数量限制；计划携带服务实例且可以修改；规划器承担 Registry
  读取、Store 扫描和服务创建；阶段错误与部分完成日志不准确；交互职责没有按设计迁移；测试
  替身省略生产空间执行器的重新审计。复核结论为两项阻断、四项高严重度和一项中严重度问题。
- `check` 第二批首轮修正：清理恢复统一进入锁内写入准备并且只调用一次；计划生成后不再恢复、
  迁移或准备。执行顺序调整为写入准备、数据复核、完整空间复核、空间登记及未登记清理、仍
  匹配的引用修复、数据修复，最后重新审计真实空间结果。全部未登记目标均参与状态变化检查，
  用户选择只决定是否删除；引用新增或身份变化停止本次全部修复，消失目标允许从计划移除；
  数据交集采用按数量消费的多重集合比较。
- `check` 第二批计划与职责修正：确认计划、空间计划和修复结果统一进入 `core/check/types.ts`；
  计划只保存 Store 根目录和可序列化数据，在生成时独立克隆并递归冻结。规划器恢复为纯计算，
  当前完整性检查、Store 快照、Registry 和空间服务均由协调器负责。执行器需要可变参数时在
  边界创建副本。协调结果明确区分准备、数据复核、空间复核、空间执行、引用执行、数据执行、
  部分完成和失败，并如实记录准备阶段产生的历史恢复或迁移变化。
- `check` 第二批确认范围：数据目标取“用户确认目标与锁内现存问题”的按数量交集，确认后新增
  问题不进入本次修复，已经消失的问题从计划移除。空间登记动作、全部未登记目标和引用修复
  目标均参与范围比较；新增目标及容量、路径、引用状态、项目身份或证据路径变化会在本次修复
  业务动作开始前停止。写入准备造成的历史状态变化单独记录，不表述为整个状态没有变化。
- `check` 第二批行为保护：普通扫描、`--json`、`--dry-run`、`--fix`、`--force` 和
  `--integrity` 的分支顺序保持；本地未缓存依赖、未知完整性版本和未登记平台整体处理规则
  保持；Registry、Store 布局、命令文案、JSON 字段及顺序保持。旧公开测试入口继续由
  `commands/check.ts` 转发，核心模块没有反向导入命令模块。
- `check` 第二批首轮修正验证：新增清理恢复时序、数据与空间组合、引用与登记组合、保留未
  登记内容变化、引用新增及身份变化、重复键数量、计划冻结和序列化、阶段错误分类、空间与
  数据部分失败日志测试；空间测试替身在执行前重新审计并比较计划。专项、相关集成、构建、
  代码检查和差异检查结果在本批完成后记录。当前状态等待第二轮独立复核，不预先标记通过。
- `check` 第二批第二轮独立复核：不通过。发现未登记平台清理返回失败、部分完成或在删除开始
  后抛错时仍会继续引用和数据修复；空间执行后的引用目标只取单向交集，会忽略新增目标和
  身份变化；最终空间审计及引用、数据 Registry 保存失败会丢失此前真实执行结果。旧
  `fixCorruptedStores` 入口仍会重新读取 Store 配置、把严格复核异常当作目标消失并丢弃实际
  清理结果。删除选择后的最终可删除未登记目标没有参与部分完成判断，纯空间修复还会输出
  数据状态变化提示。复核结论为两项阻断、两项高严重度、两项中严重度和一项低严重度问题。
- `check` 第二批第二轮修正：清理失败、部分完成和删除开始后的异常统一携带登记动作、成功与
  失败清理组、最后可用快照和清理日志保留状态，并停止引用、数据和最终审计阶段。空间执行后
  再次使用完整身份和重复数量比较引用目标；确认目标消失时缩减范围，出现新增、身份变化或
  缺少身份字段时记录目标并停止后续阶段。引用修复调用、引用 Registry 保存、数据 Registry
  保存和独立最终空间审计均保留此前阶段的结构化结果；最终审计失败归入
  `final-space-audit`，返回最后可用快照。删除选择下最终仍有可删除未登记目标时标记部分完成，
  保留选择继续把保留数量作为预期结果；纯空间修复不再输出数据状态变化提示。
- `check` 兼容入口修正：`fixCorruptedStores` 的准备、严格复核和执行显式使用同一个 Store 根
  目录；Registry 或 Store 复核异常向上传递，目标真正消失时才输出无需处理。协调结果返回
  保留目标数以及修复成功、失败、保护和 Registry 保存状态，部分失败设置失败退出状态并记录
  实际输出。
- `check` 第二批第二轮补测：工作流空间执行替身改为比较生产计划完整签名，新增清理停止后续
  阶段、空间执行后引用新增、最终审计失败、数据 Registry 保存失败、删除选择最终新增目标、
  纯空间提示和兼容入口严格失败及部分清理结果测试。新增真实 Registry、真实
  `CalibrationExecutor` 和真实文件目录的组合测试，覆盖登记保存、未登记平台清理、引用修复、
  Registry 保存和最终空间审计的生产顺序；清理执行器测试同时核对删除开始后异常携带的成功
  组、失败组和日志保留状态。
- `check` 第二批第二轮修正验证：定向验证共 7 个测试文件、114 项通过；新增真实组合测试单独
  通过。完整测试共 81 个测试文件、1,363 项通过、2 项按设计跳过，没有失败；TypeScript
  构建、完整代码检查和差异检查通过。随后进入修正后的独立复核。
- `check` 第二批最终边界复核：连续两轮独立复核发现展示观察接口、引用 Registry 保存失败后
  的内存状态、清理中断原因链、清理生命周期日志、迁移完成通知、扫描协调职责和核心展示职责
  仍有不一致。阶段进度、校准进度、检查进度、空间复核进度和迁移进度统一定义为展示观察
  接口；回调异常只记录诊断日志，不改变已经形成的业务结果。引用保存失败后强制重新读取
  Registry，并明确返回 `reloaded` 或 `uncertain`；保存和重新读取异常按发生顺序保留。
- `check` 第二批职责边界修正：检查协调器统一执行“写入准备后只读收集”，命令层不再自行串联
  两项业务阶段。修复执行器和协调器返回结构化展示事件，展示模块统一输出修复文案；核心模块
  不再设置进程退出状态，命令层根据协调结果设置退出状态。完整性检查的用户提示改为安全的
  展示观察事件，JSON 字段和顺序保持不变。
- 清理与迁移最终边界修正：清理计划创建、取消、恢复状态推进、文件删除、Registry 修改和日志
  完成后的结果日志全部安全隔离；库级登记协调分支使用同一规则。迁移协调器的全部进度通知和
  失败诊断日志使用安全观察边界，迁移日志删除后的完成通知异常仍返回真实成功结果。
- `check` 第二批最终补测：新增检查提示与进度回调异常、扫描准备顺序、清理计划准备与取消、
  清理恢复生命周期日志、库级登记协调日志、迁移全过程进度异常和结构化修复展示测试。该批
  8 个定向测试文件共 181 项通过；TypeScript 构建、完整代码检查和差异检查通过，随后进入
  最终高强度独立复核。
- 清理恢复统一修正：清理日志创建、保存、读取和损坏分类统一使用同一份结构检查结果，覆盖
  JSON 解析、文件名与计划编号、目标路径、Store 键和状态条件五类损坏。恢复执行前先验证整份
  计划，后续组不安全时不会先修改前序组；延期计划已经确认无法执行时保留 Store 与 Registry，
  并结束对应日志，避免每次写命令重复处理同一份确定失败的计划。
- 清理与 Registry 结果隔离：清理计划预检、组执行、Registry 保存、日志推进和恢复中断均保留
  原始异常、实际失败组编号、累计完成组和日志状态。Registry 生命周期的调试与错误日志通过
  安全结果日志边界输出，日志函数异常不会改变 Registry 的业务返回值或覆盖原始业务异常。
- 清理恢复数量语义：`CleanupExecutor.recoverPending()` 只统计本次调用实际补齐的组；日志中原有
  `registrySaved` 组继续作为业务成功现场返回，不再重复计入恢复数量。相关命令显示的恢复数量
  因此与本次实际写入一致。
- `check` 恢复展示：成功准备存在恢复记录时，统一展示项目事务、Store 变更和清理组数量。清理
  恢复中断时同时展示计划编号、执行阶段、组编号、Registry 状态、恢复日志状态和本次恢复组数。
  项目事务恢复或 Registry 重新读取失败时，Store 变更恢复明确记录为尚未开始的 0；Store 变更
  恢复执行中途失败时继续记录为无法确认的 `unknown`。
- 本批独立复核：发现清理恢复数量重复计算、`check` 终端遗漏恢复详情、Registry 准备早期失败
  的 Store 恢复进度不准确三项问题。三项均在清理执行器和检查协调器职责内修正，并补充原有
  成功组与本次恢复组并存、三类写入准备失败阶段、成功恢复展示和清理中断现场展示测试。
- 本批最终验证：定向清理与检查测试共 134 项通过；TypeScript 构建、完整代码检查、
  `git diff --check` 和发布保护项差异检查通过。完整测试使用单工作进程避免测试文件争用同一
  全局锁，共 81 个测试文件、1,457 项通过、2 项按设计跳过。初始化测试固定在用户主目录创建
  临时目录，沙盒内因权限限制失败，在沙盒外单独运行 13 项全部通过。
- 保护项核对：软件包版本、配置版本、命令参数、用户文案、Store 布局、Registry 格式、
  `gitLightweightDownload`、README、CHANGELOG、`.gitignore` 和四份本地资料均未修改。
- `link` 第一批计划能力：新增 `LinkPlanningService`，统一完整项目、单个范围和运行中 action
  展开。初始计划与运行中计划共用依赖图规则；缓存记录全部配置文件修订信息，命中前重新核对，
  文件变化、并发变化或修订读取失败均重新解析。修订读取失败日志记录计划类型、具体文件、错误
  码、异常和处理动作，计划结果使用深层副本隔离调用方修改。
- `link` 取消恢复：额外平台选择取消形成结构化取消结果，并由取消恢复协调器依次执行项目事务
  回滚、Registry 内存恢复、General 临时目录清理和平台临时目录清理。单项恢复失败不会遮蔽
  其他恢复结果；最终结果记录取消范围、阶段、事务、各参与者数量和项目提交状态。
- General 与历史引用处理：General 受管项目副本支持同库跨版本切换。历史登记对应目录已经消失
  或指向其他 Store 版本时按失效登记处理，只记录诊断日志并移除旧登记；权限、I/O 和程序异常
  继续停止链接。最终用户可见错误仍由命令入口统一输出，成功链接不再提前显示误导性错误。
- 临时目录处理：平台布局转换第一次清理旧下载目录失败时，将新旧目录共同保留到最终严格清理；
  最终阶段再次清理并报告真实结果，避免已完成 Store 转换遗留下载目录。
- 根 Git 元数据修正：根 `.git` 从共享业务内容比较中分离，只用于提交身份核对。普通平台导入
  和 General 转平台均在嵌套处理前及进入同库串行队列后核对来源与 Store 两侧身份；支持完整
  哈希和至少七位短哈希，并拒绝相同短前缀对应的不同完整提交。`dependencies/.git` 继续作为
  普通共享业务内容严格比较。
- 根 Git 元数据保持规则：Registry 中同库同提交的 Store 记录或真实平台目录均可证明版本已经
  形成。版本形成后保持首次根 `.git` 的存在或缺失状态；明确整体替换 `_shared` 时按来源增加、
  删除或替换根 `.git`。没有新增 Registry 字段、标记文件或其他持久状态，`_shared` Registry
  登记只由实际写入或已经存在的共享内容形成。
- 根 Git 双轮复核：第一轮身份检查失败时，父库、嵌套 Store 和 Registry 均未写入；第二轮重新
  读取等待期间形成的 Store 状态，并据此在导入和保留模式之间重新选择。General 两轮预检日志
  分别记录 `before-nested` 和 `after-queue`，失败动作与当时真实业务阶段一致。
- 第一批专项验证：计划、取消、链接辅助、Store 导入、写保护和相关集成测试共 271 项通过；
  Store 导入与 General 转平台最终专项共 74 项通过。独立复核发现并修正 General 转平台身份
  检查遗漏、第二轮预检日志阶段偏差和计划修订读取日志上下文不足，修正后的两轮交叉复核通过。
- 第一批最终验证：TypeScript 构建、完整 ESLint、`git diff --check` 和发布保护项差异检查通过；
  完整测试共 83 个测试文件、1,515 项通过、2 项按设计跳过，没有失败。软件包版本、配置版本、
  `package.json`、`package-lock.json`、README、CHANGELOG、`.gitignore`、`gitLightweightDownload`、
  Git sparse、Git LFS、CodePac minisize 和四份本地资料均保持原状。
- 阶段五第二批范围确认：本批只提取 `link` 的下载协调能力，覆盖布局扩展、`LINK_NEW`、并行缺失
  下载、平台补充、嵌套 General 补充和嵌套缺失六类入口。Store 导入、项目事务、Registry 提交、
  布局转换状态机和总协调器保持在原模块，未扩大到下一批职责。
- 阶段五第二批实现：新增 `LinkDownloadCoordinator` 和下载类型，统一 CodePac 下载参数、产物判定、
  普通失败与修复失败的 `fatal` 语义、进度与心跳回调异常隔离，以及临时目录的消费方和转换队列所有权。
  下载成功后临时目录由 Store 或布局调用方显式清理，避免协调器在产物消费前提前删除；旧的
  `assessDownloadResult` 和 `cleanupDownloadTempDir` 测试入口继续委托核心实现。
- 阶段五第二批独立复核：复核代理检查六类入口覆盖、参数透传、临时目录生命周期、回调异常和日志阶段，
  发现的提前清理、所有权误标记、阶段缺失、回调异常遮蔽结果和清理日志上下文问题均已修正。Store、
  Transaction、Registry、版本字段、`gitLightweightDownload`、Git sparse、Git LFS、CodePac minisize、
  README、CHANGELOG、`.gitignore` 及四份本地资料保持原状。
- 阶段五第二批验证：下载协调器、链接辅助和 `tc017-link-command` 定向测试共 131 项通过；TypeScript
  构建、相关 ESLint 和 `git diff --check` 通过。此前单工作进程完整测试记录为 81 个测试文件、1,457 项
  通过、2 项按设计跳过；本批新增代码未改变其结果。阶段五仍处于执行中，下一批职责为 Store 协调。
- 阶段五第三批状态：完成。新增 `LinkStoreCoordinator`，统一请求平台映射、物理内容与
  Registry 登记检查、当前完整性校验、历史物理缓存补登记、普通内容导入选择和导入后确认。协调器显式
  接收 Registry 与 Store 根目录，覆盖顶层与嵌套的本地、General、具体平台、补平台和完整性替换入口。
- 阶段五第三批边界：嵌套递归、双轮预检、同库串行、原子替换和持久恢复继续由 `StoreImportService`
  负责；General 与具体平台转换继续使用原有两个队列和两个 `applyPending` 流程。全项目目录检查、目录
  备份、链接重建、项目登记迁移、隐式引用、Registry 保存、项目事务提交和转换结束处理均保持原状。
- 阶段五第三批接口：`inspect()` 返回物理平台、登记缺失、完整性状态、请求满足情况和去重后的修复目标；
  `backfill()` 只补充缺失的 StoreEntry 与 LibraryInfo，保留既有完整性登记；`apply()` 统一调用 General、
  平台或本地自动识别导入，并在不重复计算内容身份的前提下确认物理内容与登记结果。未知完整性版本在
  检查、补登记和普通导入前统一停止；Store 失败保留原异常向上传递。`backfill()` 先完成全部物理状态、
  共享目录和完整性读取，再连续修改 StoreEntry 与 LibraryInfo，后一项读取失败不会留下部分 Registry 修改。
- 阶段五第三批复核修正：命令层的共享修复、General 下载兼容判断和可用平台提示均改为消费协调器检查
  结果；普通 Store 导入沿用下载请求标识，顶层补平台与嵌套补平台采用独立阶段。平台导入必须完整兑现
  全部请求平台，自动识别导入不得形成空平台结果。`_shared` 目录存在性与可链接业务内容分别表达，只有
  隐藏 Git 元数据时仍可进行完整性核对，同时不会被识别为 General。命令层无人使用的 StoreEntry 构造
  入口已经移除；项目事务、项目登记和双向布局转换状态机保持原状。
- 阶段五第三批验证：协调器专项 29 项、Store 导入与替换、双向转换和恢复 148 项、协调器与链接辅助及
  两个长集成测试 211 项全部通过；TypeScript 构建、涉及文件 ESLint 和 `git diff --check` 通过。迁移中
  发现并修正逐平台完整性日志遗漏，实际内容损坏、纯容量变化、未知版本和历史记录继续保留原有可观察
  行为。普通 Store 导入已经统一进入协调器，命令层只保留两个布局转换实例和静态恢复调用。完整测试为
  85 个测试文件、1,549 项通过、2 项按设计跳过，没有失败。
- 阶段五第三批最终文件系统边界修正：协调器内部不再使用会把全部异常解释为内容缺失的
  `store.existsAt()`。具体平台、General 和共享内容统一通过严格物理检查读取；只有路径不存在、路径类型
  不成立、空目录、仅空子目录和仅隐藏内容表示不可用。权限、磁盘读写及程序异常保留原异常并停止处理，
  日志同时记录请求编号、业务阶段、检查环节、库与提交、平台、目录、错误码、异常和最终动作。
  `_shared` 目录存在性继续与可链接业务内容分开，使用不跟随符号链接的目录检查，保证隐藏 Git 元数据
  可以参与登记完整性判断且不会形成 General 内容。全局 `store.existsAt()` 的既有接口没有改动。
- 阶段五第三批最终补测：协调器专项增加路径缺失、路径类型错误、空内容、隐藏内容、权限错误、磁盘读写
  错误和 `_shared` 目录读取失败场景，并确认读取失败发生在任何导入调用与 Registry 修改之前。General
  导入开始日志改为准确记录 `platforms=general`，自动识别模式继续记录 `auto`。测试替身同步使用严格
  内容接口，避免旧的宽松存在性模拟掩盖文件系统错误。
- 阶段五第三批最终独立复核：首轮发现已登记自定义平台没有进入物理平台集合，以及专项测试的内存
  Registry 没有复用生产库级派生规则。修正后，标准平台目录与已登记具体平台合并执行严格物理检查，
  平台转 General 判断可以继续识别有效的自定义平台；未登记自定义目录仍保持原有处理方式。测试替身
  改为复用 `deriveLibraryInfoFromStores()`，并明确验证 `_shared` 容量、既有分支、地址、项目引用、不可用
  平台和创建时间均被保留。修正后的高强度独立复核未发现高等级或中等级问题，确认项目事务、项目目录
  协调、Registry 持久化和布局转换状态机均未进入本批修改范围。
- 阶段五第四批范围确认：本批提取项目依赖目录的检查、事务准备、物化执行和真实来源核对。普通平台
  链接、General 受管副本、额外平台清理、历史空目录清理、嵌套旧目录删除、当前真实链接核对，以及
  双向布局转换中的批量项目目录预检、事务备份和转换后重建统一进入 `LinkProjectCoordinator`。下载、
  Store 检查与导入、项目登记组装、引用替换、Registry 保存、事务开始与提交、转换状态机和提交后清理
  保持原有归属。
- 阶段五第四批目录模型：General 项目继续使用带来源标记的隔离副本；相同来源副本保持原样，旧链接、
  旧版本受管副本和缺失目录可以经事务替换，未受管目录继续保留并停止。本地 General 吸收使用明确的
  `verified-local-absorb` 授权，不能被普通链接复用。平台结果继续以真实符号链接和 Store 实体目录为准，
  请求平台为空时在任何项目修改前停止。
- 阶段五第四批事务与并发：协调器不创建新的恢复日志，只调用现有 `Transaction`。普通下载和 Store
  导入继续并行；同一项目事务中的目录备份、删除和链接操作通过协调器顺序执行，避免并行缺失依赖交叉
  修改事务操作表。布局转换采用“全部目标只读检查通过后，再统一扩展项目范围并备份”的两段处理，
  Store 转换仍位于备份与项目重建之间。
- 阶段五第四批接口边界：`classifyLinkStatus()` 与 `resolveLinkedPlatforms()` 的实现迁入协调器，命令模块
  继续重新导出原测试入口，阶段七再处理测试接口。`retainExistingLinkedDependencies()` 继续决定旧登记
  的保留与移除，`recordLinkedDependency()` 继续组装 `DependencyRef`；两者只消费协调器返回的真实目录
  结果。`prepareWritableDirectory()` 和 `syncCodepacCache()` 已经是独立写入保护能力，本批保持其现有调用。
- 阶段五第四批验证计划：新增项目目录协调器专项测试，覆盖平台与 General 的保留、创建、替换、阻止、
  空平台、权限和磁盘异常、批量预检零写入、事务准备失败、链接器失败、额外平台与空目录清理、嵌套旧
  目录删除、并行请求顺序和完整日志。继续复跑链接辅助、linker、Transaction、General、RELINK、REPLACE、
  嵌套 action、双向布局转换、Store 恢复和完整 `link` 集成测试。日志必须包含请求编号、阶段、项目根目录、
  目标、Store 来源、库与提交、布局、平台、目录状态、替换授权、事务编号、跨模块调用、异常环节和结果。
- 阶段五第四批状态：完成。新增 `LinkProjectCoordinator`，同一实例贯穿主项目、子模块、嵌套 action、
  并行缺失依赖和双向布局转换。命令模块不再直接创建平台链接、General 副本或删除项目依赖目录；Store、
  Registry 和事务生命周期仍保持原有归属。
- 阶段五第四批复核修正：批量 General 转平台会在目录检查和事务备份前拒绝空平台；批量执行会在创建
  项目目录前全量核对转换来源与预检 Store 身份；General 本地吸收必须传入 `verified-local-absorb` 明确
  授权。单目标开始和失败日志补齐 Store 来源、请求平台和替换授权，最终用户错误继续由命令入口统一输出。
- 阶段五第四批验证：项目协调器专项 24 项、命令辅助与关键 `link`/General 集成 131 项、双向 Store
  转换与恢复 46 项均通过；完整测试为 86 个测试文件、1573 项通过、2 项按既有设计跳过。TypeScript
  构建、全项目 ESLint 和差异格式检查均通过。修正后的高强度独立复核未发现剩余高等级或中等级问题。
- 阶段五第五批范围确认：本批统一项目登记形成、双向布局转换编排、Registry 持久化、项目事务提交和
  登记阶段失败恢复。新增 `LinkRegistryCommitter`、`LinkLayoutConversionCoordinator` 和独立转换队列模块；
  提交器拥有登记提交窗口，布局协调器承接现有全项目转换编排，队列模块负责下载内容一致性与临时目录
  所有权。Store 转换算法、项目目录算法、下载算法、事务原语和提交后 `conversion.finalize()`、临时目录
  清理、空间报告、容量清理及更新检查保持原有职责和执行顺序。
- 阶段五第五批提交边界：登记提交开始时使用 `snapshotPersistedState()` 取得最近磁盘状态，并在任何
  Registry 内存修改前通过项目事务为 `registry.json` 创建文件快照。快照时点位于本轮独立 Store 导入
  之后，因此项目提交失败时继续保留合法无引用缓存；取消快照仍保留为作用域执行前的独立快照，二者
  不合并。文件继续使用快照方式，布局转换期间仍可按原规则读取、加锁和原子保存 Registry。
- 阶段五第五批登记模型：提交器统一合并主项目、子模块和嵌套依赖，按库、提交、平台、链接位置和
  作用域去重；本轮没有重新发现的历史依赖必须通过项目协调器核对真实 Store 来源。有效链接继续保留，
  缺失、断链或指向旧版本的登记移除，权限、磁盘读写和程序异常停止提交。隐式引用只保留活跃来源且
  Store 条目仍存在的记录，历史无来源但仍存在的 `usedBy` 继续按既有规则保留。
- 阶段五第五批布局边界：`LinkLayoutConversionCoordinator` 拥有两个转换请求队列、其他项目声明图解析、
  历史平台补充下载、项目迁移草案、项目目录批量准备与重建，以及调用现有 Store 转换服务的顺序。它
  返回当前项目的最终依赖、隐式引用和待完成转换，不保存 Registry、不提交项目事务，也不执行提交后
  清理。`LinkRegistryCommitter` 在同一文件快照后依次调用平台转 General、General 转平台，再写入当前
  项目并用最终依赖与隐式引用形成唯一的完整 Store 引用集合。
- 阶段五第五批接口：`LinkRegistryCommitRequest` 显式携带请求编号、项目哈希、项目元数据、既有项目、
  待替换登记和各作用域真实引用；`LinkRegistryCommitResult` 返回最终项目、引用差异、历史保留数量和
  待完成布局转换。`LinkRegistryCommitError` 返回失败阶段、具体操作、Registry 内存与文件状态、事务
  真实状态、回滚结果、Store 恢复结果和原始异常。提交器内部完成必要恢复后再抛结构化失败，外层只
  展示恢复结果和决定是否进入提交后处理，不再自行重复回滚。
- 阶段五第五批事务状态：`registry.save()` 成功仍是 `tx.commit()` 的前置条件。`tx.commit()` 抛出后必须
  立即读取 `tx.getStatus()`；状态为 `pending` 时执行项目事务回滚，只有状态确认变为 `rolledback` 才恢复
  Registry 持久快照并调用现有 Store 转换恢复。回滚后仍为 `pending` 时重新读取磁盘 Registry，保留项目
  与转换日志等待后续恢复；磁盘读取失败时明确标记状态无法确认。状态为 `committed` 时返回已经提交的
  结果并记录延期结束处理异常，继续执行 `conversion.finalize()` 和其他提交后流程，禁止回滚或恢复内存。
  该规则覆盖提交状态已经持久化、后续日志或提交产物清理异常的边界，不增加事务日志字段和兼容分支。
- 阶段五第五批验证计划：新增 Registry 提交器和布局转换协调器专项测试，覆盖作用域合并去重、平台与
  General 历史链接保留、陈旧引用移除、权限/磁盘/程序异常、隐式引用合并、规范化和重复登记、缺失
  Store key 零部分更新、文件快照顺序、Registry 保存失败、事务提交前失败、事务状态已提交后抛出、
  回滚部分失败、两个转换方向及其组合、未知完整性版本保护和提交后清理失败。继续复跑 `tc017`、项目
  事务、Registry、双向转换、Store 恢复、嵌套 action、子模块和完整测试。
- 阶段五第五批日志要求：日志必须覆盖请求编号、项目与事务身份、输入作用域及引用数量、快照来源、
  文件快照调用、旧登记替换原因、历史依赖核对分类、隐式引用分类、转换方向及涉及项目、跨模块调用与
  返回、最终 Store key、引用新增/移除/保留、Registry 保存、事务提交调用与真实状态、失败阶段、回滚
  每项结果、内存恢复、Store 恢复和最终输出。日志观察异常不得改变已经形成的业务状态。
- 阶段五第五批复核修正：事务回滚的项目内容恢复完成后，只有回滚状态成功持久化才进入 Registry 与 Store
  恢复；状态文件保存失败时内存回到 `pending`，事务日志继续保留，提交器不会提前恢复 Store。登记提交器
  通过窄范围恢复事件通知命令层展示回滚开始、回滚结果和 Store 恢复结果，观察回调异常被安全隔离；最终
  结构化错误只补充尚未展示的逐项失败和现场提示，不重复回滚或重复输出。
- 阶段五第五批最终验证：Registry 提交器、布局转换协调器、事务恢复、命令恢复展示和 `tc017` 关联测试
  通过；本批专项及关联测试通过，TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。完整测试中
  其余测试通过，初始化测试在沙盒外复跑通过；沙盒内的失败来自测试写入用户主目录被系统拒绝，未发现代码
  行为失败。独立高强度复核提出的事务状态、恢复展示和测试缺口均已处理。
- 阶段五 Link 交互与展示边界：新增 `core/link/interaction.ts` 定义平台、可选配置、额外平台、下载确认和
  容量清理的结构化请求与结果；新增 `commands/link-presentation.ts` 将现有 prompt 文案和取消语义统一适配。
  适配器只接受项目、作用域、阶段和选项，不读取或修改 Registry、Store、项目目录，也不改变 linkScope 的业务顺序。
  观察回调异常通过安全日志隔离，交互回调异常继续作为业务失败传播；日志记录请求来源、选项数量、用户返回、取消和失败。
- 本批实际接入平台选择、可选配置、额外平台、下载确认和容量清理五个入口；子模块可选配置使用同一适配器。
  依赖解析、作用域协调、下载算法、Store 导入与布局转换、Registry 提交、项目事务、恢复和提交后清理均未迁移。
  专项交互测试 3 项、`link-helpers` 与 `tc017` 共 127 项通过；TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。
- 阶段五 Link 作用域协调边界：新增 `LinkScopeCoordinator`，统一主项目、子模块的有序执行、主项目最终平台传递、
  预演分支、取消终止条件和结果汇总。命令层只构造作用域请求，并注入单作用域执行、子模块展示和取消恢复能力；
  原主项目与子模块循环已经移除，没有保留新旧两套执行分支。下载、Store、项目目录、Registry 提交、事务原语和嵌套
  action 实现均未迁移。
- 作用域取消使用结构化上下文传递取消位置、已经完成的子模块和剩余子模块。主项目或任一子模块取消时，协调器等待
  既有事务与 Registry 恢复完成，再停止剩余作用域并跳过 Registry 提交；取消恢复失败继续交给外层既有失败处理。
  日志记录请求、项目、事务、作用域、最终平台、有序作用域、取消进度、恢复返回和最终登记提交状态。
- 本批独立复核发现并修正子模块中途取消测试、子模块结果顺序保护和固定取消状态日志三项缺口，同时补充主作用域、
  子模块、取消恢复和展示异常传播测试。协调器专项 8 项与完整 `tc017` 87 项通过；完整测试 91 个文件通过、1600 项
  通过、2 项按设计跳过；TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。二次独立复核确认范围与行为符合
  阶段五设计。
- 阶段五 Link 提交后协调边界：新增 `LinkPostCommitCoordinator`，统一项目事务与 Registry 已经提交后的布局转换
  `finalize()`、两个布局下载队列清理、作用域完成统计、空间快照、无引用候选、capacity 策略、清理计划准备与执行、
  更新检查顺序。协调器只接收既有布局、空间、交互和配置读取能力，不导入命令模块，也不修改下载、Store 导入、
  项目目录、Registry 提交或事务原语。
- 提交后展示新增结构化事件和命令展示适配器。完成统计、空间容量、阈值警告、清理计划提示及清理结果继续使用原有
  中文文案、空行和分隔线；容量选项改由交互适配器根据半量与全部容量形成原有选项。ESC 继续表示跳过，`--yes` 与
  非交互模式继续只提示 `td clean`，配置仍在确认存在无引用候选后读取，容量阈值只在 capacity 策略下读取。
- 提交后失败统一为 `LinkPostCommitError`，明确记录失败阶段、操作、布局状态、容量清理状态和
  `projectTransaction=committed`。布局结束处理失败和容量清理执行中断分别保留既有恢复提示；计划准备失败和空间
  展示失败保留已提交项目，容量清理部分完成继续返回 `IOERR`。命令层只把结构化状态转换为最终日志和提示，不再
  重新执行提交后业务。
- 本批验证覆盖提交后完整顺序、作用域统计、条件配置读取、ESC、`--yes`、非交互模式、布局结束处理失败、两个
  下载队列的异常顺序、容量计划准备失败、执行中断、部分完成、完成后展示失败、全部现有文案和半量候选选择；
  容量交互结果限制为 `skip`、`half`、`all` 三种明确状态。`tc017` 同时核对项目提交后的结构化状态、回滚禁止条件和
  容量恢复提示条件。完整测试首次发现布局结束处理日志丢失具体转换方向，命令层已经恢复
  `finalizing-platform-to-general` 与 `finalizing-general-to-platform` 两种准确阶段。
- 第一轮独立高强度复核发现 5 项中等级和 2 项低等级问题，涉及空间展示顺序、队列异常传播、核心取消标记、交互
  依赖范围、跨模块日志及边界测试，均已修正。第二轮独立复核确认高等级与中等级问题均为 0；随后补齐“清理完成
  展示失败”的事件日志断言和命令层禁止误报容量恢复两项低等级保护。最终验证为 93 个测试文件通过，1618 项通过、
  2 项按设计跳过；`tc017` 88 项、提交后及布局关联测试 98 项通过；TypeScript 构建、全项目 ESLint 和
  `git diff --check` 通过。
- 阶段五 Link 单作用域执行范围：本批只迁移主项目与子模块共同使用的单作用域业务执行。命令层继续负责参数、
  终端交互、中文展示、项目事务生命周期、Registry 提交和提交后处理；`LinkScopeExecutor` 负责固定阶段顺序与
  顶层依赖批次；`LinkDependencyClassifier` 负责组合 Store 物理状态、登记状态、完整性、本地目录和项目链接状态；
  `NestedDependencyCoordinator` 负责 action 展开、本地吸收、平台与变量继承、递归、嵌套依赖处理和嵌套实际登记。
  三层只保留一条生产执行链，原命令内 `linkScope()`、旧分类实现和旧嵌套实现均已移除。
- 单作用域显式依赖：`LinkScopeRequest` 传入 Registry、Store 根目录、本地未验证策略、项目目录协调器、项目事务、
  两个布局转换队列、计划服务、依赖请求跟踪器、交互端口、展示端口和进度端口。命令层创建一个
  `LinkScopeExecutor` 实例供主项目与全部子模块复用；分类器与嵌套协调器通过明确操作端口复用下载、Store 检查、
  完整性修复、项目目录修改和登记能力，没有读取全局 Registry、配置 Store 路径或命令终端状态。
- 单作用域固定顺序：执行器按解析作用域、分类、预演、下载容量检查、额外平台选择、下载确认、顶层依赖处理、
  缺失依赖批次、嵌套 action、项目 cache 同步、真实登记汇总十一段执行。预演在分类后返回；额外平台取消形成
  结构化取消结果；普通下载失败继续处理其他依赖，完整性修复失败和 Store 导入或项目处理失败继续终止并交给
  外层项目事务恢复。并行致命失败等待同批任务全部结束后再传播，进度对象均在 `finally` 中停止。
- 单作用域展示边界：核心只保留 `debug` 业务诊断日志。命令层展示适配器负责 `error`、`warn`、`info`、
  `success`、`hint`、空行、分隔线和全部中文排版；并行下载通过同一个语义事件端口写入多进度管理器。
  `LinkScopePresentationEvent` 按具体 action 形成严格判别联合，每个动作的必要字段在编译阶段受约束，没有使用
  通用消息包装。历史完整性预演继续保留信息级“更新完整性记录”文案。
- 单作用域行为保护：Store 普通导入与项目事务继续独立；双向布局转换、Registry 文件快照与保存、项目事务提交、
  提交后转换结束和空间处理顺序均未改变。General 与平台转换、未知完整性版本、轻量下载、嵌套 skip、循环诊断、
  cache 同步、真实登记及回滚行为继续由既有协调器与集成测试保护。软件包版本、配置版本、配置迁移和发布能力
  未进入本批修改范围。
- 单作用域专项验证：新增分类器、嵌套协调器、执行器和命令展示适配器专项测试。分类器覆盖显式 Registry 与 Store、
  本地提交策略、General 历史修复、共享内容修复、不可用平台清理和下载修复判定；嵌套协调器覆盖平台与变量继承、
  skip、循环诊断、General 实际链接和结果累计；执行器覆盖十一段顺序、额外平台取消、下载确认取消、展示异常和
  进度异常传播；展示适配器覆盖四类事件、错误对象、并行通道、空行、分隔线和必要字段文案。
- 单作用域独立复核：首轮复核指出核心仍包含用户展示、执行器职责密度过高、事件字段过度可选、缺少公开执行器
  专项测试和命令层进度实现强制类型转换。修正后，展示全部迁入命令层，分类和嵌套职责形成独立模块，事件按 action
  严格约束，专项测试覆盖公开端口，命令层通过实例映射复用具体多进度实现。下一步仍为总 `LinkCoordinator` 接入，
  本批不提前移动 Registry 提交、项目事务和提交后处理。
- 单作用域日志复核：`LinkDependencyClassifier` 补齐分类开始、逐依赖组合状态与结果、整体完成、
  单依赖异常和整体异常日志。日志包含配置来源、Store 目录、平台与变量、修复开关、库与提交、物理状态、
  登记缺失、完整性、本地链接状态、最终分类和异常处理。展示专项同时增加“下载后没有可链接平台”只输出一次
  警告的精确断言。
- 单作用域高强度复核复议：此前记录的“高等级问题 0、中等级问题 0”不准确。后续高强度复核发现高等级问题
  1 项：缺失依赖并行批次在展示异常时可能提前传播，外层回滚与同批剩余任务并发发生；并且并行展示适配在
  进度管理器创建后抛出时不会停止管理器。发现中等级问题 1 项：顶层和嵌套平台补充仍由执行器中的同一大函数
  间接复用，`NestedDependencyCoordinator` 同层注入近三十项操作，职责边界与文档描述不一致。
- 单作用域复议修正：并行批次改为收集全部任务结果后传播首个原始异常，展示异常通过身份集合与业务失败分离；
  并行展示适配进入进度管理器的统一 `finally` 生命周期。新增 `LinkPlatformSupplementCoordinator`，统一顶层和
  嵌套请求的平台状态、下载评估、不可用登记、Store 导入、布局转换与临时目录所有权；嵌套协调器的操作端口按
  文件系统、身份、Store、Registry 和下载五类职责分组，不再接收散列操作列表。原执行器内补平台实现已经移除。
- 单作用域复议验证：新增并行剩余任务结束后传播、展示异常原对象、展示适配异常停止管理器，以及平台补充协调器
  的 Store 已满足、下载关闭、平台导入、General 转换、下载失败、完整性修复失败和展示异常专项测试。
- 单作用域复议最终结果：单次执行复用同一个 `LinkStoreCoordinator`、`LinkDownloadCoordinator` 和
  `LinkPlatformSupplementCoordinator`，顶层、并行批次和嵌套流程使用同一组 Store 与下载状态来源；隐式引用累加
  类型统一到核心类型模块。并行批次等待全部已登记任务结束后传播首个主要异常，进度停止失败保留完整日志且不会
  覆盖主要异常。修正后的高强度独立复核确认高等级和中等级问题均为 0。最终完整测试为 98 个测试文件通过，
  1654 项通过、2 项按设计跳过；TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。
- 阶段五 Link 总协调器状态：完成。总 `LinkCoordinator` 接管原
  `executeLinkProjectFlow` 的完整业务顺序，包括项目与配置解析、运行配置加载、Registry 写入准备或预演只读打开、
  平台与配置及子模块选择、事务前依赖请求预检、项目事务、作用域执行、取消恢复、登记提交和提交后处理。命令模块
  只保留 Commander 参数、初始化检查、全局锁、终端交互与展示适配器、退出码设置和阶段七前的历史辅助重新导出。
  `check`、`migrate`、各子协调器算法、数据格式、版本与发布配置不进入本批。
- 总协调器接口设计：`LinkCoordinatorRequest` 只携带请求编号、项目输入、结构化执行选项，以及按交互、总流程展示、
  单作用域展示与进度、提交后展示、Registry 恢复观察和更新检查分组的端口；`LinkCoordinatorResult` 明确区分
  `completed`、`dry-run-completed` 和 `cancelled`。失败使用 `LinkCoordinatorError` 携带阶段、操作、项目事务真实状态、
  Registry 与 Store 恢复状态和原始异常。事务事实继续以 `Transaction.getStatus()`、`LinkRegistryCommitError` 和
  `LinkPostCommitError` 为依据，不增加持久状态、Registry 副本或第二套恢复流程。
- 总协调器内部顺序：先完成事务前发现、选择和预检，再创建一次项目事务、项目目录协调器、布局转换协调器、依赖请求
  跟踪器、单作用域执行器；随后依次调用作用域协调器、登记提交器和提交后协调器。作用域协调器改为返回结构化取消
  上下文，由总协调器执行一次取消恢复，不再通过回调反向控制外层。登记提交器已经处理的恢复不得重复执行；项目事务
  真实状态为 `committed` 后，所有后续异常均保留项目与 Registry 结果。
- 总协调器实现计划：新增核心总协调器和严格的总流程展示事件；补充子模块结构化选择；删除命令模块旧总编排、影子
  事务状态和重复队列清理；保留单一生产执行链与历史测试辅助转发。新增总协调器专项测试验证阶段顺序、预演、事务前
  取消、事务内取消、恢复参与者部分失败、普通失败、登记提交失败、提交调用异常但真实完成、布局应用失败和提交后失败。
  继续执行 `tc017`、事务、取消、作用域、登记、布局和提交后关联测试及完整测试。
- 总协调器日志要求：以请求编号、项目目录和事务编号关联，覆盖输入来源、配置、阶段切换、Registry 准备、计划统计、
  事务状态、作用域结果、取消参与者、登记提交、布局与容量状态、异常分支和最终结果。核心记录业务状态，命令展示中文
  结果；同一异常只产生一次用户错误输出。发布保护继续逐项核对软件包版本、配置版本与迁移、README、CHANGELOG、
  `.gitignore` 和 `gitLightweightDownload` 的配置、命令、传递与测试。
- 总协调器实施结果：新增 `core/link/coordinator.ts` 作为唯一生产总流程，新增命令层总流程展示适配器；命令模块只创建并
  调用一次协调器，保留参数、全局锁、退出码和阶段七前的历史辅助导出。`commands/link.ts` 从 1,148 行降至 227 行，
  旧总编排、影子事务状态和重复失败清理已经移除。预演不创建项目事务；普通失败、取消、登记提交失败和已提交后失败
  分别消费现有事务、登记提交器与提交后协调器的真实状态，没有增加持久状态或第二套恢复流程。
- 总协调器恢复与日志结果：项目登记状态拆分为准备、提交、Store 登记变化和提交恢复四组事实；两类布局下载队列独立
  清理，清理异常与展示异常均不会覆盖主要异常。提交后失败只由提交后协调器清理，外层不重复处理。子模块选择取消继续
  主项目，子模块可选配置取消继续当前及后续子模块，保持既有行为。Registry 提交和提交后处理均记录返回摘要，失败日志
  包含阶段、操作、事务真实状态、项目登记状态、Store 恢复和最终结果。
- 总协调器复核结果：首轮高强度复核发现高等级 2 项、中等级 2 项；第二轮发现高等级 1 项、中等级 3 项、低等级 1 项，
  涉及失败清理异常优先级、取消恢复参与者隔离、登记状态表达、Store 恢复未知结果、提交后重复清理和展示测试覆盖，均已
  修正。最终独立高强度复核结果为高等级 0、中等级 0、低等级 0。完整测试首次发现一项旧日志断言仍匹配迁移前的混合
  状态字段；实际项目事务、Registry 和 Store 均已恢复，断言改为核对 `transactionStatus=rolledback`、
  `projectRegistration=not-started`、`storeRecovery=completed-no-pending` 和 `rollback=completed` 后通过。提交前附加复核又
  发现低等级 1 项：子模块列表取消已经转换为空选择并继续主项目，返回类型和外层仍保留不可到达的整体取消分支；删除
  该联合类型和死分支后，最终高等级、中等级和低等级问题均为 0。
- 总协调器最终验证：10 个直接关联测试文件共 164 项通过；完整测试 100 个测试文件通过、1,682 项通过、2 项按设计
  跳过。TypeScript 构建、全项目 ESLint、`git diff --check` 和暂存差异检查通过。软件包版本保持 `1.1.0-beta`，配置版本
  保持 `1.2.0`；配置迁移、README、CHANGELOG、`.gitignore`、`gitLightweightDownload` 及四份本地资料保持原状。

### 阶段 6

- 状态：完成。六批实现、专项复核和完整验收已完成。
- 调查范围：三个独立调查任务分别核对 CodePac 与下载全链、Git 轻量下载和 action 参数、阶段五与阶段六职责边界。
  调查均为只读，没有修改生产代码和测试。
- 架构判断：`codepac.ts` 仍属于“需要重构”；阶段五的 `LinkDownloadCoordinator` 边界可以保留。目标结构为唯一的
  依赖下载服务依次调用 Git 或 CodePac，再调用严格产物分析器；历史公开入口只委托该服务。
- 行为完整性：递归子模块、子模块 LFS、三项 action 参数和 sparse 路径约束属于既有 CodePac 源码适配计划，当前实现
  已全部兑现。失败清理、空产物、批次等待、平台实际目录和代理清空属于本次调查发现的下载链缺陷，分别在所属模块
  修正，不建立附加状态。
- 实施计划：按外部命令与环境、产物分析、CodePac 客户端、Git 轻量下载、统一下载服务、action 参数与公开入口六批推进。
  每批均有专项测试、日志要求、构建、代码规范和差异检查；第六批后运行完整测试和发布保护核对。
- 发布保护：软件包版本保持 `1.1.0-beta`，配置版本保持 `1.2.0`；配置迁移、README、CHANGELOG、`.gitignore`、
  `gitLightweightDownload` 配置与命令入口以及四份本地资料保持完整。

#### 阶段六第一批：外部命令执行与环境检查

- 状态：完成。新增 `src/core/download/process-runner.ts`、`proxy-environment.ts` 和
  `codepac-environment.ts`，统一处理外部命令事实、代理环境快照和 CodePac/Git/Git LFS 环境检测。
- 公开入口：`codepac.ts` 的 `setProxyConfig`、`isCodepacInstalled`、`checkCodepacEnvironment` 已委托新模块；
  `getVersion`、`install`、`installSingle`、`update`、`downloadToTemp` 和 Git/CodePac 下载算法保持原实现，留待后续批次。
  原环境探针、旧代理缓存和相关辅助函数已删除，没有保留第二套环境检查流程。
- 执行器事实：`ProcessRunner` 返回启动状态、退出码、信号、耗时、有限 stdout/stderr 尾部和启动错误；支持 argv 与
  shell probe、分段输出、跨数据块逐行输出、十秒独立保活、回调异常隔离和同步启动失败转结构化结果。
- 代理与安全：每次命令取得不可变环境副本；显式无代理会清空本模块配置；日志统一隐藏 URL、SSH/scp 仓库地址、
  带身份参数、敏感字段值、标准错误和启动错误中的凭据，不记录代理地址、环境变量值或配置变量值。
- 环境结果：继续提供 `CommandProbeResult`、`CodepacEnvironmentCheck` 四项结果和既有健康检查展示；
  `isCodepacInstalled` 改为检查 `command -v codepac`，不再把 Git 或 Git LFS 异常误报为 CodePac 未安装。
- 测试：新增 `tests/core/process-runner.test.ts` 8 项、`tests/core/codepac-environment.test.ts` 3 项，覆盖启动失败、
  非零退出、信号、输出上限、并行保活、代理设置与清空、回调异常、日志脱敏和环境结果分项；与既有 CodePac、健康检查
  专项合计 85 项通过、1 项按设计跳过。`npm run build`、`npm run lint`、`git diff --check` 通过。
- 范围核对：未修改下载算法、Link、Store、Registry、配置版本、软件包版本、README、CHANGELOG、`.gitignore` 或四份
  历史未跟踪资料。独立复核任务 `stage6_batch1_review` 已核对职责、行为、日志安全和边界测试，最终结果为高等级 0、中等级 0、低等级 0。

#### 阶段六第二批：下载产物分析

- 状态：完成。独立复核高等级 0、中等级 0；深度目录边界已改为真实目录超限即明确失败。
- 新增 `src/core/download/downloaded-artifact-analyzer.ts`，统一执行下载目录读取、平台目录识别、共享内容识别、General
  空业务校验、未请求平台清理和清理后目录验证；`codepac.ts` 的 `downloadToTemp` 与 Git 下载结果校验均委托该模块，旧的
  产物分析实现已删除，没有保留两套平台识别流程。
- 识别规则：平台目录按大小写不敏感名称标准化，保留实际目录名用于删除；空平台目录作为共享条目处理；隐藏业务文件计入
  内容；`.git`、`.gitmodules`、`commit_hash` 和 `commit_message` 只作为下载元数据，不单独构成业务内容。库目录缺失、不可读取、
  只有元数据或真实目录为空时返回明确下载失败。
- 清理规则：未请求平台使用实际目录路径删除，删除后再次读取验证；删除失败或目录仍存在会中止本次下载并保留错误原因。
  分析日志覆盖输入目录、请求平台、识别结果、清理对象、验证结果和最终产物摘要。
- 测试：新增 `tests/core/downloaded-artifact-analyzer.test.ts` 9 项，覆盖普通平台、平台变体、纯 General、空平台目录、空共享目录、隐藏内容、
  元数据-only 产物、缺失目录和非目录路径；与既有 `tests/core/codepac.test.ts` 合计 81 项通过、1 项按设计跳过。定向构建、ESLint 和差异检查通过。
  完整测试主体 103 个文件中 102 个文件通过、1692 项通过、2 项按设计跳过；10 项失败均为既有初始化测试在全量运行时共同使用
  `~/.tanmi-dock-test-tmp` 产生的 EPERM，单独运行 `tc022-init-command.test.ts` 的 13 项全部通过，未发现本批代码相关失败。
- 范围核对：未修改 CodePac 安装、更新、Git 下载算法、Link、Store、Registry、配置版本、软件包版本、README、CHANGELOG、
  `.gitignore` 或四份历史未跟踪资料。

#### 阶段六第三批：CodePac 客户端

- 状态：完成。独立复核发现的信号错误信息、临时配置并发命名和空白进度回调问题已经修正并补测。
- 新增 `src/core/download/codepac-client.ts`，统一处理 CodePac 版本读取、完整配置安装、单库临时配置安装和更新；`codepac.ts`
  继续保留原公开入口与类型导出，但只负责委托，不再保留第二套安装、更新和版本执行实现。
- 命令执行：安装、更新和版本读取统一使用 `ProcessRunner`，保留工作目录、平台参数、静默输出、进度回调、启动失败、退出码和标准错误；
  临时单库配置在成功和失败后均尝试清理，清理异常只记录调试信息，不覆盖主要命令错误。
- 测试：新增 `tests/core/codepac-client.test.ts` 6 项；与既有 CodePac、环境检查和执行器专项合计 89 项通过、1 项按设计跳过。
  `npm run lint`、`npm run build` 和 `git diff --check` 通过。
- 范围核对：未修改 Git 轻量下载、下载产物分析规则、Link、Store、Registry、配置版本、软件包版本、README、CHANGELOG、
  `.gitignore` 或四份历史未跟踪资料。

#### 阶段六第四批：Git 轻量下载

- 状态：完成。新增 `src/core/download/git-lightweight-downloader.ts`，`downloadToTemp` 委托该模块，旧 Git 下载实现已删除，
  没有保留第二套可执行流程。
- 下载链：统一经过 `ProcessRunner` 执行轻量 clone、过滤能力核验、sparse、提交检出与补拉、主仓库 LFS、递归 submodule、
  子模块 LFS、产物验证和 minisize。主仓库按请求平台选择 LFS，子模块按完整 LFS 内容处理；未解析指针、缺失平台和命令失败
  均返回明确错误，由 `downloadToTemp` 清理半成品后再决定是否切换 CodePac。
- 安全与兼容：sparse 路径拒绝空值、绝对路径和 `..`；`.gitmodules` 中的危险路径只记录警告并跳过清理，安全路径继续处理，
  保持既有行为并避免删除仓库外内容。收尾日志保留 Git 目录、仓库数量、子模块路径、标记写入顺序和最终提交摘要。
- 测试与验证：新增 Git 下载器专项测试，并与既有 `codepac.test.ts`、CodePac 客户端和执行器测试合计 90 项通过、1 项按设计跳过。
  `npm run build`、`npm run lint` 和 `git diff --check` 均通过；独立复核完成后才进入下一批。
- 范围核对：未修改依赖下载服务、Link、Store、Registry、配置版本、软件包版本、README、CHANGELOG、`.gitignore` 或四份历史
  未跟踪资料。

#### 阶段六第五批：统一依赖下载服务与链接接入

- 状态：完成。新增 `src/core/download/dependency-download-service.ts`，统一负责临时目录、Git/CodePac 选择、严格切换、产物分析、
  失败清理和错误原因链；`codepac.ts` 已精简为公开门面，`LinkDownloadCoordinator` 继续通过该门面调用唯一下载实现，没有保留
  第二套下载编排。
- 切换与清理：Git 失败后先清理半成品，清理失败立即停止并保留 Git 与清理错误；CodePac、产物分析和最终临时目录清理失败均保留
  阶段、后端、主要错误和全部清理事实，`DependencyDownloadError.cleanupAttempts` 同时记录多次清理失败。成功目录继续交给 Store 或布局转换消费；链接层清理失败表达为
  `retained-after-cleanup-failure`，批次继续等待其余请求完成。
- 链接接入：普通下载失败继续返回可跳过结果，完整性修复、平台修复和布局扩展保持致命等级；`onTempDirCreated`、进度和保活回调
  均作为观察通知，异常记录调试信息后继续业务流程。CodePac 安装支持多平台参数，空平台不生成 `-p`。
- 测试与验证：新增下载服务专项测试 6 项，协调器专项 8 项；与 CodePac、Git 下载器和客户端专项合计 97 项通过、1 项按设计跳过。
  `npm run build`、`npm run lint` 和 `git diff --check` 均通过，独立复核确认高等级问题为 0。
- 范围核对：`fullGit`、`unshallow`、`disableSparse` 到 action 参数的贯通留待第六批；本批未修改 Store、Registry、配置版本、软件包
  版本、README、CHANGELOG、`.gitignore` 或四份历史未跟踪资料。

#### 阶段六第六批：action 参数贯通与公开入口核对

- 状态：完成。`fullGit`、`unshallow`、`disableSparse` 从 action 解析、`ActionExecutionPlan`、依赖图节点和
  `NestedContext` 传递到嵌套下载、平台补充和布局扩展请求；父级值与当前 action 显式值合并，仅影响当前 action 及后代，
  同级 action 保持独立。
- 下载执行：三项参数进入统一下载服务和 CodePac 客户端；任一参数启用时跳过 Git 轻量下载，CodePac 安装命令收到对应参数。
  规划缓存键、action 访问键和平台布局转换队列均包含或保留这些参数，历史平台扩展下载不会丢失行为要求。
- 公开入口与日志：`codepac.ts`、下载服务和链接协调器只保留薄委托；action 日志记录继承值与有效值，布局扩展日志记录三项下载行为。
  `gitLightweightDownload` 配置、默认值、配置迁移和命令入口保持原状。
- 测试与验证：parser、依赖图、规划服务、嵌套协调器、平台补充、布局转换、下载服务、CodePac 客户端和既有 CodePac 测试共
  188 项通过、1 项按设计跳过；构建、ESLint 和 `git diff --check` 通过。独立复核确认此前发现的缓存键、递归上下文和布局扩展
  参数丢失问题均已修正。
- 范围核对：未修改 Store、Registry、配置版本、软件包版本、README、CHANGELOG、`.gitignore` 或四份历史未跟踪资料。

### 阶段 7 至阶段 8

- 阶段七状态：完成。持久日志、日志调用上下文、公共类型和测试接口的调查、六批实施、主复核和最终独立复核均已完成；设计记录见 12.17 至 12.21 节。
- 第一批完成：新增共享持久日志文件仓库并接入四类 Store Journal。仓库统一目录枚举、直接普通文件和符号链接校验、同目录变更队列、原子 JSON 写入、幂等删除和空目录清理诊断；各 Journal 的版本、状态机、目录、排序和恢复规则保持独立。
- 第一批状态一致性：四类 Journal 均采用“构造并校验下一状态、持久化成功、再替换内存状态”。文件保存失败时，当前对象保持原阶段、目标状态和登记快照。
- 第一批复核修正：首次复核发现同文件写入与删除未共用队列、两类布局日志缺少结构化错误字段；修正后继续发现同目录不同文件的写入与空目录删除竞争。最终使用目录级变更队列覆盖目录创建、原子写入、文件删除和空目录清理，同时保持不同目录并行。
- 第一批验证：实施专项 7 个测试文件、111 项通过；独立复核专项 40 项通过；跨文件竞争压力验证 1,000 次无写入失败或目标缺失；构建、ESLint 和 `git diff --check` 通过。最终复核未发现新的高等级或中等级问题。
- 第二批完成：空间清理日志和 Store 迁移日志接入共享持久日志文件仓库。清理日志完成后继续保留空目录；迁移日志完成后继续清理空目录。两类日志的保存均采用“构造下一状态、持久化成功、再替换内存状态”，`getData()` 返回隔离快照；清理恢复执行器在每次持久状态推进后同步更新本轮快照。
- 第二批迁移安全：迁移日志目录只有缺失时返回空，权限和路径类型错误记录原因并停止恢复；单个 `.json` 符号链接和非普通文件保留现场并停止。迁移日志校验覆盖编号与文件名、源与目标路径、暂存路径、源与目标目录身份、阶段、时间和旧目录保留策略，失败日志列出具体字段。
- 第二批历史日志处理：早期 `version=1` 日志可能保存相对暂存路径。当前工作目录能够将其严格解析到目标目录旁的预期暂存路径时允许父级跳转；跨工作目录恢复只接受无父级跳转且能由绝对目标路径尾部证明的表示。归一化后的恢复始终使用由目标路径和迁移编号推导出的绝对暂存路径，错位记录继续拒绝。
- 第二批复核修正：首轮独立复核发现旧版相对暂存路径被拒绝、字段失败日志缺少具体原因；第二轮继续发现合法父级相对路径未覆盖，以及前置字段无效时派生失败项会重复误导。修正后，关系校验只在基础字段有效时执行，旧路径只在能够证明最终位置等于预期暂存目录时归一化。
- 第二批验证：清理、迁移、共享文件仓库、清理执行器和迁移恢复专项共 153 项通过；构建、ESLint 和 `git diff --check` 通过。第三轮独立复核结果为高等级 0、中等级 0、低等级 0。
- 第三批调查：项目 `Transaction` 的生产调用方继续依赖既有公开接口，生产修改范围可以限制在 `transaction.ts`。共享仓库只接管事务日志枚举、直接普通文件读取、JSON 解析、原子写入、同目录变更顺序和幂等删除；事务字段校验、物理路径复核、状态机、恢复顺序、项目文件操作和历史零字节日志隔离继续由 `Transaction` 负责。
- 第三批行为边界：只读检查不隔离零字节日志或清理已完成日志；写入恢复先检查全部日志，再统一隔离确认的零字节历史文件。`commit` 和 `rollback` 继续先保存最终状态，再清理产物并删除日志；事务目录完成后继续保留。并发保存必须保持调用时快照和调用顺序，结束后的删除不能被已排队保存重新创建。
- 第三批完成：项目事务日志接入共享文件仓库。历史零字节日志保存读取完成时的设备号、文件节点号、大小和修改时间，隔离前在源目录变更队列内重新核对；日志已被替换、源文件不是普通文件或目标已存在时保留现场并停止。JSON 解析错误对外使用固定消息，原始解析异常只作为内部原因保存，运行日志和上层异常不包含损坏日志内容。
- 第三批事务生命周期：`commit`、`rollback` 和结构修改采用实例级互斥。公开结构修改从入口覆盖到全部文件动作和最终状态保存，内部步骤使用私有实现避免重复登记；存在活动修改时，终态操作在设置终态前拒绝并保持内存与磁盘 `pending`。终态状态保存失败会解除终态标记并允许重试；原有 committed 禁止回滚和 rolledback 重复回滚行为保持。
- 第三批复核修正：首轮复核发现读取后替换的空日志会被误隔离、提交删除期间保存会重建日志、解析异常会泄露损坏内容；修正后继续真实复现结构修改尚未完成时提交会清理备份并丢失项目文件。最终以完整公开修改流程登记活动状态，`preparePathReplacement`、`prepareFileSnapshot` 和修改失败后三类真实时序均保持项目文件、备份、日志与事务状态一致。独立复核未发现新的高等级或中等级问题。
- 第三批验证：共享文件仓库、项目事务和真实事务恢复专项共 102 项通过；完整测试 108 个测试文件、1786 项通过、2 项按设计跳过；构建、ESLint 和 `git diff --check` 通过。未修改日志版本、Registry、Store、命令入口、配置、软件包版本或历史未跟踪资料。
- 第四批完成：`logger.ts` 使用 `AsyncLocalStorage<number>` 保存当前异步调用链的标准输出抑制深度，替代进程全局计数。嵌套调用继续保持抑制，正常返回、同步抛错和异步拒绝后自动恢复调用方上下文；抑制上下文内创建的异步后代继续继承状态，同进程中从外部启动的普通并发任务可以正常输出。
- 第四批输出边界：全部日志标准输出函数继续通过同一个判断；`error()` 和标准错误保持可见，日志级别与现有函数签名不变。`check --json` 继续由日志上下文抑制业务日志，并通过直接标准输出生成唯一 JSON，不修改检查命令流程或展示接口。
- 第四批复核修正：首轮独立复核发现命令组合测试只使用真实抑制器，其余日志函数仍为替身，因此可能产生假通过。修正后，JSON 测试在启用调试日志时让必经的 `debug` 调用进入真实日志函数，确认调试调用已经发生且标准输出仍只有一个可解析 JSON。最终独立复核结果为高等级 0、中等级 0、低等级 0。
- 第四批验证：日志、配置迁移静默和检查工作流 3 个测试文件共 122 项通过；TypeScript 构建、相关 ESLint 和 `git diff --check` 通过。另行发现 `status --json` 当前测试只解析最后一段 JSON，不能证明完整标准输出纯净；该问题属于状态命令输出链，不并入本批日志上下文修改，等待单独安排。
- 第五批完成：`commands/check.ts` 删除四个仅供测试使用的 `ForTest` 导出；`commands/link.ts` 删除核心辅助重新导出和隐藏全局 Registry、Store 路径的包装；`core/store-import.ts` 删除 `storeImportContentsEqual` 的门面重新导出。正式检查、链接、兼容命令和 `StoreImportService` 入口保持完整，生产执行顺序与数据格式未改变。
- 第五批测试归属：检查收集、修复状态机和链接辅助测试改为调用所属核心模块，命令行为通过 `createCheckCommand().parseAsync()` 验证。真实交互命令覆盖成功、取消、失败、部分完成、`--integrity` 在首次检查与锁内复核的传递、未缓存依赖提示和退出码；详细核心场景直接核对协调结果，展示专项直接核对展示接口，没有在测试中重建缩减版命令流程。
- 第五批显式依赖验证：链接辅助测试使用带 `satisfies` 校验的测试端口和单一 `RegistryManager` 适配边界；全局 Registry 调用会主动失败。双 Store 根目录测试让文件存在性和完整性结果随显式根目录相反变化，并确认全局 Store 路径零调用，因此能够识别核心实现重新依赖全局状态的回归。
- 第五批复核修正：首轮独立复核发现交互测试绕过真实命令编排、链接测试的全局依赖与显式依赖值相同；修正后继续发现 Store 文件检查模拟忽略根目录，仍可能假通过。最终使用真实命令代表场景、全局 Registry 报错和双 Store 根目录反证消除三处验证缺口。最终独立复核结果为高等级 0、中等级 0、低等级 0。
- 第五批验证：修正前完整测试 1796 项通过、2 项按设计跳过；最终修正后完整测试 1799 项通过、2 项按设计跳过。最终复核专项 4 个文件共 143 项通过；TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。软件包版本、配置版本与迁移、README、CHANGELOG、`.gitignore`、下载能力和四份本地资料保持原状。
- 第六批事务并发复核：真实并发执行两个 `preparePathReplacement` 时，原实现会在文件动作尚未完成前分配相同操作编号，两个操作因此使用同一备份名称，并产生无法完整恢复的事务日志。`Transaction` 新增实例级结构修改队列，操作编号分配、备份生成、文件动作和最终状态保存均按调用顺序执行；等待执行和正在执行的修改共同阻止提交或回滚。并发测试确认两个备份分别使用编号 0 和 1，日志中的两项操作均为完成状态，并能够通过 `Transaction.recover()` 恢复后完整回滚。
- 第六批 Store Journal 日志：四类 Store Journal 的状态写入、删除和完成分支补充统一业务日志，字段覆盖日志类型、事务编号、操作、文件、前后状态、目标、文件仓库结果、内存状态、错误编号、错误消息和最终动作。文件写入失败继续保留原内存状态；持久化成功后才替换内存状态。代表性测试同时验证成功与失败字段及四类日志的一致行为。
- 第六批日志异常隔离：业务状态完成后的调试或警告输出改用 `store` 范围的安全结果日志器。成功日志异常不会把已经持久化的状态误报为失败，失败日志异常不会覆盖原始持久化异常；后备日志也不可用时继续保留已经确认的业务结果。测试只在 Store Journal 的对应完成或失败消息处注入日志异常，文件仓库自身日志和原子写入流程保持正常。
- 第六批验证：事务、Store Journal 状态一致性、Store Journal 可观察性和真实事务恢复专项 4 个测试文件共 100 项通过。最终完整测试为 108 个测试文件、1803 项通过、2 项按设计跳过；TypeScript 构建、全项目 ESLint 和 `git diff --check` 通过。四个 `ForTest` 接口保持删除，链接命令没有恢复核心辅助转发，Store 导入门面没有恢复 `storeImportContentsEqual` 导出。
- 阶段七最终独立复核：高等级问题 0 项、中等级问题 0 项、低等级问题 0 项，没有发现修改范围扩大或不足。复核确认共享文件仓库与七类业务日志状态机边界清晰，项目事务实例队列能够同时保证操作编号、文件动作和持久快照顺序，新增安全日志不会引入持久状态、兼容分支或恢复流程。阶段七关联专项共 11 个测试文件、346 项通过。
- 阶段七发布保护核对：软件包版本保持 `1.1.0-beta`，配置版本保持 `1.2.0`；配置迁移、README、CHANGELOG、`.gitignore`、`gitLightweightDownload` 的配置与命令入口以及四份本地资料保持原状。
- 阶段八状态：完成。统一写入恢复、最终 Store 传递、状态收集、reset/unlink 协调、事务真实状态、
  静态依赖检查和结构化规则身份均已完成；最终完整测试为 116 个测试文件、1,885 项通过、2 项按设计跳过，
  构建、代码检查、差异检查和发布保护核对通过。规则身份最终独立复核结果为高等级 0 项、中等级 0 项、
  低等级 0 项；另有 2 个无生产调用方的历史兼容接口依据公开接口保护规则继续保留，删除前另行确认。
- 每阶段进入实施时追加独立记录，禁止一次性标记完成。

## 十五、最终验收

最终完成需要同时满足：

- 所有阶段均有实施、主代理复核和独立代理复核记录。
- TypeScript 构建通过。
- ESLint 检查通过。
- 完整测试通过。
- `git diff --check` 通过。
- 命令之间的依赖图一致性测试通过。
- 事务失败后 Registry、项目目录和 Store 的状态测试通过。
- 只读命令无磁盘写入测试通过。
- Store 双向布局转换与中断恢复测试通过。
- Git 轻量下载功能、配置迁移、命令入口、README、CHANGELOG 和测试保持完整。
- 工作区原有未跟踪资料保持原样。

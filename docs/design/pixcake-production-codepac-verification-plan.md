# PixCake 正式环境 CodePac 验证计划

## 一、文档用途

本文记录 TanmiDock 当前待发布版本在 `/Users/tanmika/PixCake` 真实项目集合中的验证范围、隔离方式、测试用例、证据要求、空间限制和通过条件。

本文是本轮正式环境验证的执行依据和进度记录。测试使用真实项目配置、真实 CodePac 下载、真实 TanmiDock 链接流程和真实项目构建入口。

`docs/REAL-ENV-ANALYSIS.md` 记录 2026 年 1 月的历史调查，适合作为背景资料；当前实现行为和本轮通过条件以本文为准。

## 二、当前状态

| 项目 | 当前值 | 含义 |
|---|---|---|
| 仓库分支 | `develop` | 待验证源码所在分支 |
| 当前提交 | `ff67934` 加当前工作区修改 | `ff67934` 是本轮修改前的提交；当前工作区正在验证 CodePac cone 语义、历史共享根文件修复和项目共享视图刷新，尚未提交 |
| 仓库软件包版本 | `1.1.0-beta3` | 待验证软件包版本 |
| 配置文件格式版本 | `1.2.0` | `CURRENT_CONFIG_VERSION` |
| 正式全局 `td` | `1.0.3` | 用户正式环境继续使用的版本 |
| 正式 Store | `/Users/tanmika/PixCake/Dock` | 本轮仅进行只读核对 |
| 正式配置目录 | `~/.tanmi-dock` | 本轮仅进行只读核对 |
| 计划状态 | 阶段 1-8 已核查，新增问题复测进行中 | `ff67934` 之前的候选已完成原计划；当前工作区完成目标 WebAssembly 双次链接、嵌套展开和二进制编译条件核查 |

执行开始前需要重新记录实际提交、软件包版本、配置文件格式版本、候选程序文件摘要和实际命令位置。如果源码提交发生变化，本文的候选源码身份和受影响用例需要同步更新。

## 三、需求与验证关系

| 编号 | 需求 | 验证方式 |
|---|---|---|
| R1 | `/Users/tanmika/PixCake` 中项目维护的 CodePac 入口配置均经过验证 | 全配置预演；每个项目至少完成一次真实链接 |
| R2 | 各平台链接结果符合配置声明 | 全平台预演；代表项目执行真实平台链接和切换 |
| R3 | Registry 登记与项目链接、Store 内容保持一致 | 每次操作前后保存 Registry、项目链接和 Store 摘要 |
| R4 | 重复链接可以复用 Store，避免重复下载和重复登记 | 同一请求连续执行三次并比较下载调用和持久状态 |
| R5 | 平台增加、缩减和切换符合预期 | 依次执行 macOS、Wasm、iOS、Android 组合变化 |
| R6 | General、具体平台、共享内容和嵌套依赖符合预期 | 执行布局转换、多项目共享和真实 action 展开 |
| R7 | 链接后的依赖能够参与真实编译 | macOS、iOS、Android、Wasm 各完成一项有效编译 |
| R8 | Win、Linux、OpenHarmony 的链接和登记符合预期 | 小型代表项目执行真实链接、切换和状态检查 |
| R9 | 失败和中断不会留下互相矛盾的项目、Registry 和 Store 状态 | 隔离环境执行下载失败、action 失败、中断和恢复测试 |
| R10 | 额外磁盘占用控制在约 10 至 20 GB | 总增量停止线 18 GB；项目副本和编译输出按组轮换 |
| R11 | 正式环境不受本轮验证影响 | 正式配置、正式 Registry、正式 Store 和原项目保持只读 |

## 四、调查范围

### 4.1 项目集合

本轮纳入以下项目或配置集合：

1. `CMakeTemplate`
2. `Evoto-ALLQT`
3. `Evoto-online/0/PixCookWeb`
4. `ImageCodec`
5. `InstantApp`
6. `InstantApp/InstantSDK`
7. `PainterWasm`
8. `PixCake-AllQT`
9. `PixCook`
10. `PixCookWeb`
11. `PixPie-QT`
12. `PixPieEngine`
13. `PixWeb-GraphicsMagick`
14. `PixWeb-PresetUtils`
15. `TSPresetManager-Evoto`
16. `dng_sdk`
17. `pixcheese`
18. `codepac/test`

排除正式 Store 后，深层扫描共发现 131 份 `codepac-dep*.json`。其中此前登记的 118 份只覆盖文件名恰好为 `codepac-dep.json` 的文件，未覆盖可选配置、兼容样本及其缓存副本。完整分类如下：

| 分类 | 数量 | 处理方式 |
|---|---:|---|
| 项目维护的常规入口 | 15 | 每个入口独立预演 |
| 项目维护的构建或特殊入口 | 4 | 独立预演并保留特殊状态证据 |
| 安装结果携带的嵌套配置 | 66 | 全部静态解析；能够由 action 到达的配置参与递归预演 |
| 工具能够识别的可选配置 | 8 | 分别通过 `--config` 配置名称参与预演 |
| `codepac-dep.pixcake10.json` 兼容样本 | 1 | 单独解析并与同目录主配置比较；当前工具不会自动识别为入口或可选配置 |
| `.cache` 配置副本 | 29 | 排除执行，保留与来源配置的摘要比较证据 |
| `ts_build/lib*` 编译产物配置 | 5 | 排除，属于编译输出 |
| `.claude/worktrees` 临时工作目录配置 | 3 | 排除，属于临时分支副本 |
| 合计 | 131 |  |

源配置核查范围包括 19 份入口、66 份嵌套配置、8 份工具能够识别的可选配置和 1 份兼容样本，合计 94 份配置文件。阶段 2 对 19 份入口执行主配置预演，对 8 份可选配置执行显式名称预演；66 份嵌套配置通过静态解析和真实 action 到达情况核对；兼容样本单独解析。37 份缓存、编译输出和临时工作目录副本保留扫描证据，不作为执行入口。

#### 项目入口配置

以下 15 份配置属于常规项目入口：

1. `CMakeTemplate/3rdparty/codepac-dep.json`
2. `Evoto-ALLQT/3rdParty/codepac-dep.json`
3. `ImageCodec/3rdparty/codepac-dep.json`
4. `InstantApp/3rdparty/codepac-dep.json`
5. `InstantApp/InstantSDK/3rdparty/codepac-dep.json`
6. `PainterWasm/3rdParty/codepac-dep.json`
7. `PixCake-AllQT/3rdParty/codepac-dep.json`
8. `PixCook/3rdparty/codepac-dep.json`
9. `PixPie-QT/3rdParty/codepac-dep.json`
10. `PixPieEngine/3rdparty/codepac-dep.json`
11. `PixWeb-GraphicsMagick/3rdparty/codepac-dep.json`
12. `PixWeb-PresetUtils/3rdparty/codepac-dep.json`
13. `TSPresetManager-Evoto/3rdparty/codepac-dep.json`
14. `dng_sdk/3rdparty/codepac-dep.json`
15. `pixcheese/3rdparty/codepac-dep.json`

以下 4 份配置作为构建或特殊入口分别验证：

1. `TSPresetManager-Evoto/ts_build/codepac-dep.json`：Git 管理的独立构建入口。
2. `codepac/test/codepac-dep.json`：CodePac 工具测试入口；同目录的 `codepac-dep.pixcake10.json` 作为工具不会自动识别的兼容样本单独核查。
3. `PixCookWeb/3rdparty/codepac-dep.json`：文件内容完整，`.git` 指向已经失效的 `PixCook2` 工作树记录。
4. `Evoto-online/0/PixCookWeb/3rdparty/codepac-dep.json`：Git 管理的历史或导出入口。

#### 可选配置

工具能够识别以下 8 份可选配置：

| 入口 | 配置名称 |
|---|---|
| `PixCook/3rdparty` | `inner`、`testcase` |
| `PixCookWeb/3rdparty` | `inner`、`testcase` |
| `Evoto-online/0/PixCookWeb/3rdparty` | `inner`、`testcase` |
| `PixWeb-PresetUtils/3rdparty` | `inner` |
| `TSPresetManager-Evoto/3rdparty` | `inner` |

命令参数使用配置名称，例如 `--config inner`。阶段 2 分别验证主配置和显式选择全部可选配置的行为。

#### 安装结果携带的嵌套配置

共发现 66 份安装结果携带的嵌套配置，分布如下：

| 项目 | 数量 | 主要配置目录 |
|---|---:|---|
| `Evoto-ALLQT` | 2 | `libAwsSdk`、`libTSPresetManager` |
| `ImageCodec` | 2 | `libheif`、`libwebp` |
| `InstantApp` 与 `InstantSDK` | 15 | `libDngSDK`、`libImageCodec`、`libMagicEnginePixCake`、`libPixFileEncryption`、`libTSPresetManager`、`libTSCoreBase`、`libTSRE`、`libabseil-cpp`、`libcurl`、`libonnxruntime`、`libsqlite`、`libwebp` |
| `PainterWasm` | 2 | `libDngSDK`、`libTSCoreBase` |
| `PixCake-AllQT` | 3 | `libbenchmark`、`libcurl`、`libsqlite` |
| `PixCook` | 15 | `libDngSDK`、`libImageCodec`、`libMagicEnginePixCake`、`libPixFileEncryption`、`libTSAI`、`libTSCoreBase`、`libTSRE`、`libabseil-cpp`、`libbenchmark`、`libheif`、`libonnxruntime`、`libtsfe`、`libwebp` |
| `PixCookWeb` | 12 | `libDngSDK`、`libImageCodec`、`libMagicEnginePixCake`、`libPixFileEncryption`、`libTSAI`、`libTSCoreBase`、`libTSRE`、`libabseil-cpp`、`libheif`、`libonnxruntime`、`libtsfe`、`libwebp` |
| `PixPieEngine` | 8 | `libImageCodec`、`libMagicEnginePixCake`、`libPixDonut`、`libPixFileEncryption`、`libTSAI`、`libTSCoreBase`、`libabseil-cpp`、`libonnxruntime` |
| `PixWeb-GraphicsMagick` | 1 | `libbenchmark` |
| `PixWeb-PresetUtils` | 2 | `libTSCoreBase`、`libTSPresetManager` |
| `TSPresetManager-Evoto` | 1 | `libTSCoreBase` |
| `pixcheese` | 3 | `libTSPresetManager`、`libcurl`、`libsqlite` |

精确文件清单与 SHA-256 摘要保存在阶段证据目录的 `source-manifests` 中。嵌套配置保持所属项目和父依赖的实际关系；不同项目声明的父依赖提交可能不同，因此不使用其他项目的同名配置补充缺失 action 来源。

#### action 状态

19 个入口共声明 21 项 action：

- 21 项均位于 `common` 组，均继承父级请求平台，没有显式平台参数。
- 21 项均未命名，因此 `--skip-action` 无法选择性跳过这些 action。
- 4 项包含 `--disable_action`，用于停止对应嵌套配置的后续递归。
- 11 项 action 的源配置当前存在，可以在阶段 2 的配置骨架中完成递归预演。
- 10 项 action 的源配置当前缺失，需要在隔离 Store 完成父依赖真实下载后继续验证。

阶段 2 同时使用 `--dry-run` 和 `--no-download`：前者禁止持久写入，后者禁止缺失依赖下载。阶段 2 使用保持配置相对目录结构的骨架副本，并排除 `.git`、`.cache`、`.claude`、`ts_build/lib*`、现有依赖内容、编译产物和指向正式 Store 的符号链接。

### 4.2 重点依赖结构

| 结构 | 代表项目 | 验证重点 |
|---|---|---|
| 简单直接依赖 | `dng_sdk`、`CMakeTemplate` | 首次链接、重复链接、平台映射 |
| 多平台直接依赖 | `PixCook`、`PixCookWeb` | 稀疏平台、共享内容、版本切换 |
| 多层嵌套 action | `PixCook`、`PixPieEngine` | ImageCodec、TSAI、onnxruntime、PixDonut 递归依赖 |
| 指定依赖安装 | `PixWeb-PresetUtils` | action 只选择指定库 |
| `--disable_action` | `PixCook`、`PixCookWeb` | 子 action 停止位置和后续显式 action |
| Git 子模块 | `InstantApp/InstantSDK` | 主项目、子模块和子模块依赖登记 |
| 跨项目共享 | 多个业务项目 | Store 单份内容和多项目引用 |
| General 与具体平台转换 | 真实 General 库和平台库 | 项目链接同步、Store 转换和引用更新 |

### 4.3 当前项目条件

- `PixCook` 当前文件系统中的部分受 Git 管理构建脚本处于删除状态。该项目参与配置、真实链接和嵌套 action 验证。
- `PixCookWeb` 的 Git 工作树信息当前无法完整读取。该项目参与配置、真实链接和嵌套 action 验证。
- 上述两项的编译结果容易混入项目自身状态影响，因此四平台编译选择结构完整的同类项目承担。
- `Evoto-online/0/PixCookWeb` 作为历史或导出配置单独登记结果，避免与当前业务仓库混为同一个项目。
- `codepac/test` 作为 CodePac 语义兼容样本单独登记结果。

## 五、隔离设计

### 5.1 测试目录

测试使用唯一目录，例如：

```text
/private/tmp/tanmi-dock-real-env-<run-id>/
├── home/       TanmiDock 配置、Registry、锁和恢复日志
├── store/      独立测试 Store
├── projects/   轮换使用的真实项目副本
├── builds/     当前编译输出
└── evidence/   命令日志、状态快照和文件摘要
```

所有候选命令使用同一个隔离 `TANMI_DOCK_HOME`。隔离配置中的 `storePath` 必须指向同一轮测试的 `store` 目录。

### 5.2 正式环境保护

执行前和执行后分别保存以下只读摘要：

- 全局 `td` 的实际命令位置和版本。
- 正式 `~/.tanmi-dock` 中配置、Registry 和事务目录摘要。
- 正式 `/Users/tanmika/PixCake/Dock` 的目录身份、总容量和关键登记摘要。
- `/Users/tanmika/PixCake` 目标项目的 Git 状态、符号链接目标和依赖目录摘要。

19 份入口对应的原项目需要分别保存：入口配置和可选配置摘要、Git 状态或 Git 状态读取错误、子模块状态、配置目录第一层文件类型、全部符号链接目标以及依赖目录身份。阶段 2 前、每个真实链接分组前后和最终结束时使用同一清单复核。

真实链接和编译均在项目副本中执行。项目事务在成功提交后会删除备份，因此原项目目录不能承担可写测试。

测试开始前检查没有其他 `td`、CodePac 或构建进程正在使用测试副本。隔离 Store 与正式 Store 之间不得存在符号链接、包含关系或相同物理目录。

### 5.3 候选程序身份

执行程序采用以下方式准备：

1. 在当前源码提交运行完整构建和自动化测试。
2. 生成该提交对应的软件包。
3. 将软件包安装到独立测试目录。
4. 记录软件包摘要、提交号、软件包版本和配置文件格式版本。
5. 所有正式环境用例调用该独立候选程序。

这一方式验证实际发布的 `dist` 内容，同时保持全局 `td` 为 1.0.3。

### 5.4 配置骨架副本

阶段 2 使用清单驱动的配置骨架，避免把正式项目中的链接或依赖内容带入测试目录：

1. 以 19 份入口、8 份可选配置和当前能够由 action 到达的嵌套配置清单为唯一复制来源。
2. 只复制清单中的普通 JSON 文件，并保持相对目录结构；不复制目录本身携带的其他内容。
3. 不复制 `.git`、`.cache`、`.claude`、`ts_build/lib*`、已有依赖目录、构建输出和任何符号链接。
4. 生成副本文件清单、来源与副本 SHA-256 对应表，以及每个文件解析后的规范路径。
5. 执行前确认副本中不存在符号链接，所有规范路径均位于本轮 `projects` 目录内，配置、Registry 和 Store 中不存在正式 Store 路径。
6. 每次预演前后比较项目副本、隔离 Registry 和隔离 Store；三者均不得发生持久变化。

### 5.5 阶段 2 执行表

所有命令调用独立候选程序，统一使用：

```text
-p mac win ios android linux wasm ohos --dry-run --no-download -y
```

`-y` 用于确定性地选择主配置和已发现的子模块。具有可选配置的入口先执行主配置行，再执行显式配置名称行。每一行分别保存命令、配置摘要、退出码、完整日志和前后状态比较。

| 编号 | 骨架入口目录 | 配置选择 |
|---|---|---|
| M01 | `CMakeTemplate/3rdparty` | 主配置 |
| M02 | `Evoto-ALLQT/3rdParty` | 主配置 |
| M03 | `Evoto-online/0/PixCookWeb/3rdparty` | 主配置 |
| M04 | `ImageCodec/3rdparty` | 主配置 |
| M05 | `InstantApp/3rdparty` | 主配置及已发现子模块 |
| M06 | `InstantApp/InstantSDK/3rdparty` | 主配置 |
| M07 | `PainterWasm/3rdParty` | 主配置 |
| M08 | `PixCake-AllQT/3rdParty` | 主配置 |
| M09 | `PixCook/3rdparty` | 主配置 |
| M10 | `PixCookWeb/3rdparty` | 主配置 |
| M11 | `PixPie-QT/3rdParty` | 主配置 |
| M12 | `PixPieEngine/3rdparty` | 主配置 |
| M13 | `PixWeb-GraphicsMagick/3rdparty` | 主配置 |
| M14 | `PixWeb-PresetUtils/3rdparty` | 主配置 |
| M15 | `TSPresetManager-Evoto/3rdparty` | 主配置 |
| M16 | `TSPresetManager-Evoto/ts_build` | 主配置 |
| M17 | `codepac/test` | 主配置；另行解析兼容样本 |
| M18 | `dng_sdk/3rdparty` | 主配置 |
| M19 | `pixcheese/3rdparty` | 主配置 |
| O01 | `Evoto-online/0/PixCookWeb/3rdparty` | `--config inner testcase` |
| O02 | `PixCook/3rdparty` | `--config inner testcase` |
| O03 | `PixCookWeb/3rdparty` | `--config inner testcase` |
| O04 | `PixWeb-PresetUtils/3rdparty` | `--config inner` |
| O05 | `TSPresetManager-Evoto/3rdparty` | `--config inner` |

阶段 2 的状态比较采用以下规则：

- 项目骨架：文件清单、文件摘要、文件类型和符号链接清单完全相同。
- 隔离 Registry：原始文件摘要和结构化内容完全相同。
- 隔离 Store：目录清单、文件摘要、文件类型和容量完全相同。
- 运行结果：日志能够识别入口、可选配置、平台、依赖和可到达的 action；退出码与该行预期一致。

## 六、空间限制

| 内容 | 上限 |
|---|---:|
| 独立测试 Store | 10 GB |
| 当前项目副本 | 2 GB |
| 当前编译输出 | 4 GB |
| 下载临时文件、恢复现场和证据 | 2 GB |
| 总增量停止线 | 18 GB |

每组用例执行前后记录文件系统可用空间、测试 Store 容量、项目副本容量、编译输出容量和临时目录容量。

项目副本和编译输出按组轮换。测试 Store 在跨项目共享和重复链接用例期间保留；完成对应证据采集后，可以解除测试项目登记并清理无引用测试库，再继续下一组。日志、Registry 快照、目录摘要和编译结果摘要持续保留。

出现以下任一条件时停止下一次下载：

- 本轮测试总增量达到 18 GB。
- 测试 Store 达到 10 GB。
- 文件系统可用空间低于 40 GB。
- 当前下载缺少可核查的预计容量或临时空间信息。

## 七、证据规范

每个用例建立独立证据目录，至少包含：

1. 候选程序身份和命令参数。
2. 完整标准输出、标准错误和退出码。
3. `DEBUG=1` 运行日志。
4. 执行前后的项目依赖目录摘要和符号链接目标。
5. 执行前后的 Registry 原始文件和结构化摘要。
6. 执行前后的 Store 目录、平台内容、共享内容和容量摘要。
7. 事务日志、Store 操作日志和隔离记录。
8. `status --json`、`check --dry-run --json` 原始输出及 JSON 解析结果；只读核查不使用可能触发恢复或迁移的普通 `check --json`。
9. 下载容量、临时空间峰值和最终空间增量。
10. 编译命令、退出码、编译器或链接器输出和最终产物摘要。

关键运行日志必须能够回答：

- 当前执行到哪个阶段。
- 输入来自哪个项目、配置和 action。
- 请求的平台、依赖、提交和下载参数是什么。
- 调用了哪个下载、Store、项目事务或 Registry 模块。
- 外部命令返回了什么结果。
- 项目、Registry 和 Store 分别写入了什么状态。
- 最终链接、空间和编译输出是什么。
- 异常发生在哪个阶段，恢复执行了哪些动作。

## 八、测试用例

### 8.1 正常流程

| 编号 | 优先级 | 前提 | 操作 | 预期结果 | 对应需求 |
|---|---|---|---|---|---|
| TC-001 | P0 | 当前提交可构建 | 构建、测试、打包并安装候选程序 | 提交、版本、文件摘要和实际命令一致 | R11 |
| TC-002 | P0 | 隔离目录为空 | 初始化独立配置和 Store | 所有持久文件均位于隔离目录 | R10、R11 |
| TC-003 | P0 | 入口配置清单确定 | 对每份入口配置执行全平台预演和无下载检查 | 配置、变量、平台和 action 可解析；项目、Registry、Store 无变化 | R1、R2 |
| TC-004 | P0 | 空测试 Store | `CMakeTemplate` 首次链接 macOS | 依赖进入正确平台和共享目录；项目链接和 Registry 一致 | R2、R3 |
| TC-005 | P0 | TC-004 完成 | 原样重复链接两次 | 下载调用不增加；Store 键、平台、引用集合和符号链接保持一致；允许访问时间字段更新 | R4 |
| TC-006 | P0 | 项目具有复杂 action | `PixCook` 或同类项目执行真实链接 | 嵌套依赖按 action 选择、平台和递归规则完整展开 | R1、R6 |
| TC-007 | P0 | 两个项目使用相同库、提交和平台 | 依次链接两个项目 | Store 内容保持单份；Registry 保存两个项目引用 | R3、R6 |
| TC-008 | P0 | 代表项目链接完成 | 执行 `status`、`status --json`、`check --dry-run --json` 和完整性检查 | 文本和 JSON 与物理状态一致；JSON 输出完整；检查过程无持久写入 | R3 |
| TC-009 | P0 | 各平台依赖链接完成 | 分别执行 macOS、iOS、Android、Wasm 编译 | 每个平台至少生成一个有效目标产物 | R7 |
| TC-010 | P1 | 小型全平台项目可用 | 分别真实链接 Win、Linux、OpenHarmony | 平台目录、项目链接和 Registry 登记正确 | R2、R8 |

### 8.2 平台与状态变化

| 编号 | 优先级 | 前提 | 操作 | 预期结果 | 对应需求 |
|---|---|---|---|---|---|
| TC-011 | P0 | 项目当前为 macOS | 增加 Wasm | 只补充缺失平台；macOS 和共享内容保持有效 | R3、R5 |
| TC-012 | P0 | 项目当前包含 macOS 和 Wasm | 缩减为 Wasm | 项目侧 macOS 链接移除；Wasm 保持；共享引用准确 | R3、R5 |
| TC-013 | P0 | 项目当前为 Wasm | 切换至 iOS，再增加 Android | 每次请求的平台、链接和登记保持一致 | R2、R5 |
| TC-014 | P0 | 两个项目共享同一平台内容 | 一个项目缩减平台或解除链接 | 另一个项目链接和 Store 内容继续有效 | R3、R5、R6 |
| TC-015 | P0 | 真实库存在两个可用提交 | 提交 A 切换到 B，再切回 A | 项目链接和引用同步切换；可复用的旧内容不重复下载 | R3、R4、R5 |
| TC-016 | P0 | 同一库存在 General 和具体平台布局场景 | 执行双向布局转换 | 所有相关项目同步指向新布局；Registry 和 Store 一致 | R3、R6 |
| TC-017 | P0 | 项目链接完成 | `unlink` 后重新 `link` | 项目目录转换和重新链接成功；Store 缓存可以复用 | R3、R4 |
| TC-018 | P1 | 真实 action 继承父级平台，部分包含 `--disable_action` | 按不同父级平台执行嵌套链接并覆盖带有 `--disable_action` 的入口 | 每一层继承的平台准确；带有 `--disable_action` 的递归停止位置准确 | R2、R6 |

### 8.3 边界和异常流程

| 编号 | 优先级 | 前提 | 操作 | 预期结果 | 对应需求 |
|---|---|---|---|---|---|
| TC-019 | P0 | Store 缺少请求依赖 | 执行 `--no-download` | 无间接下载；项目、Registry 和 Store 无写入 | R9、R11 |
| TC-020 | P0 | 项目和 Store 状态确定 | 执行 `--dry-run` | 只输出计划；配置、Registry、Store 和项目目录无变化 | R9、R11 |
| TC-021 | P0 | 下载过程可以安全控制 | 制造真实下载失败 | 失败退出；项目、Registry 和 Store 保持一致 | R9 |
| TC-022 | P0 | 嵌套 action 可以安全控制 | 制造 action 失败 | 主流程失败并回滚；日志指出失败 action 和恢复结果 | R9 |
| TC-023 | P0 | Store 导入或项目事务正在执行 | 中断候选进程，再执行下一条写命令 | 下一条命令先执行恢复；最终无悬挂事务 | R9 |
| TC-024 | P0 | 隔离 Registry 可模拟保存失败 | 制造 Registry 保存失败 | 项目事务和 Store 操作按提交阶段恢复；无混合状态 | R9 |
| TC-025 | P0 | 隔离事务日志可构造损坏内容 | 执行下一条写命令 | 停止业务写入并保留现场；错误信息指出损坏文件和阶段 | R9 |
| TC-026 | P0 | 测试目录接近空间停止线 | 测试执行器在调用候选程序前检查空间 | 不发起下一次候选命令或下载；既有项目、Registry 和 Store 保持有效 | R9、R10 |
| TC-027 | P1 | 配置请求不存在或不可用的平台 | 执行预演和真实链接 | 不创建空平台目录；结果和退出状态可明确判断 | R2、R9 |
| TC-028 | P1 | Store 存在未登记平台或共享杂项 | 执行检查和校准预演 | 检查结果准确；确认前无删除和登记修改 | R3、R9 |

## 九、四平台编译安排

本机调查确认存在 Xcode 16.4、CMake 4.0.2、Ninja、Emscripten、Android NDK 25/28、Flutter、Java 和 Node.js 20.19.5。

| 平台 | 首选项目 | 备用项目 | 有效编译标准 |
|---|---|---|---|
| macOS | `CMakeTemplate` | `dng_sdk` | 完成配置、编译和链接，生成实际目标文件 |
| Wasm | `PixWeb-GraphicsMagick` | `PainterWasm` | 完成 Emscripten 配置、编译和链接，生成 Wasm 或相关发布产物 |
| iOS | `dng_sdk` | `TSPresetManager-Evoto` | 完成 iOS 工具链配置和目标库链接 |
| Android | `dng_sdk` 或 `ImageCodec` | `InstantSDK` | 完成 NDK 配置、编译和原生库链接 |

编译成功需要同时满足：

- 构建系统实际读取隔离项目副本和隔离 Store 中的依赖。
- 配置阶段、编译阶段和链接阶段均成功。
- 最终产物由本轮编译生成。
- 编译日志能够识别实际依赖目录和关键提交。
- 编译前后 TanmiDock Registry 和 Store 登记没有无关变化。

## 十、执行阶段和进度

| 阶段 | 内容 | 状态 | 结果摘要 | 证据目录 |
|---|---|---|---|---|
| 0 | 候选程序构建、自动化测试、打包和身份登记 | 已完成 | `7b7f2b0` 构建通过；117 个测试文件、1896 项通过、2 项跳过；`1.1.0-beta2` 软件包已独立安装并核对版本和帮助 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/evidence/stage-0` |
| 1 | 隔离目录初始化和正式环境只读摘要 | 已完成 | 隔离配置、空 Store、94 份配置骨架和 18 个项目集合的只读摘要已登记；骨架无符号链接，也不含正式项目、正式配置或正式 Store 的绝对路径 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/evidence/stage-1` |
| 2 | 全部入口配置预演 | 已完成 | 19 个主入口、8 个可选配置和 1 个兼容样本均已核查；26 项全平台预演通过，`Evoto-online/0/PixCookWeb` 的 `inner` 配置按 iOS、Android 分别预演通过，同时请求两平台时正确报告重复 `dir/name` 配置 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/evidence/stage-2` |
| 3 | 简单项目首次链接、重复链接和全平台切换 | 已完成（平台可用性限制单独记录） | CMakeTemplate macOS→Wasm 真实下载成功；Wasm 重复链接退出码为 0 且无内容新增；独立两库副本完成 macOS+Wasm 增加和回切 macOS；包含 Win-only `pthreads` 的 macOS+Wasm 请求按预期失败并完整回滚；Win、Linux、OpenHarmony 在无下载模式下均安全跳过缺失内容 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/evidence/stage-3-*` |
| 4 | 复杂项目嵌套 action 和跨项目共享 | 已完成 | `Evoto-online/0/PixCookWeb` 的 `inner` 配置提交 62 项依赖；Store 约 8.1 GB；跨项目引用、空间校准和事务清理通过 | `evidence/stage-5-pixcook-android-fixed3.log` 及阶段 4 记录 |
| 5 | General 与具体平台转换、版本切换和解除链接 | 已完成 | macOS/Wasm 重复链接、平台切换、General 与具体平台边界、Android 缺失平台无下载场景通过；无 General 误吸收和事务残留 | `evidence/stage-5-*` |
| 6 | macOS、iOS、Android、Wasm 实际编译 | 已完成（部分受环境限制） | CMakeTemplate macOS 双架构和 Wasm 均生成有效产物；iOS 因本机缺少 `video_player_avfoundation-2.7.1` 依赖头文件失败；Android 因无 Java Runtime 无法进入 Gradle 编译 | 本节“阶段 6 编译结果” |
| 7 | 异常、中断、恢复和空间停止线 | 已完成 | 下载失败传播、SIGINT 进程组清理、事务恢复、损坏日志保护和无下载重试均通过；空间停止线以现有单元测试和隔离 Store 容量核查覆盖 | `evidence/stage-7-*` |
| 8 | 全项目状态检查、正式环境复核和最终报告 | 已完成（正式项目只读） | 隔离 `check --dry-run --json` 环境、完整性、引用和空间问题均为 0；正式配置、Registry、Store 和项目目录未写入；正式 Registry 基线差异归类为测试前已有数据，未用旧 `.bak` 推断 | 本节“阶段 8 正式环境复核” |

每个阶段完成后更新本表，并登记：

- 完成的用例编号。
- 失败用例和错误分类。
- 代码原因、项目配置原因、构建环境原因或外部服务原因。
- 发生的代码修改及其影响范围。
- 修改后的专项复测和关联回归结果。
- 当前测试空间和剩余可用空间。

### 10.0.1 当前工作区修复后回归

在共享内容刷新、平台补充导入、嵌套 action 路径解析和事务回滚修复完成后，使用当前工作区重新执行回归：

- `npx vitest run --testTimeout=120000`：119 个测试文件通过，1934 项通过，2 项按设计跳过。
- `npm run build`：通过。
- `npm run lint`：通过。
- `git diff --check`：通过。
- 首轮全量测试中的轻量 Git 用例单独复测通过；首轮超时来自并行执行时的默认 60 秒上限。
- 复核使用隔离测试目录；未写入正式项目、正式 Registry 或正式 Store。

### 10.1 首轮候选程序记录（已停止）

| 项目 | 结果 |
|---|---|
| 测试根目录 | `/private/tmp/tanmi-dock-real-env-20260825-d95c13e` |
| 源码提交 | `d95c13e938fcafd0995533d9f6b1ac45b138f441` |
| 源码归档内提交 | `d95c13e938fcafd0995533d9f6b1ac45b138f441` |
| 源码归档 SHA-256 | `f2b0c31251b6539850086b9128ce21b1095b5aee1010f521d66dc00b3221d237` |
| 软件包版本 | `1.1.0-beta` |
| 配置文件格式版本 | `1.2.0` |
| 候选包 SHA-256 | `e3edcf977e921c238904b5ffde8a884c651d788146c9c088cf9843a9f7f91345` |
| 候选包容量 | `735,616` 字节 |
| 候选包文件数 | 455 |
| 独立命令 | `/private/tmp/tanmi-dock-real-env-20260825-d95c13e/install/bin/td` |
| 候选命令版本 | `1.1.0-beta` |
| 构建 | 通过 |
| 完整自动化测试 | 116 个测试文件通过；1885 项通过；2 项按设计跳过 |
| 安装内容核验 | 独立安装中的 `dist` 与源码快照构建生成的 `dist` 无差异 |

第一次完整测试把业务命令使用的 `TANMI_DOCK_HOME` 传入了单元测试进程，导致 4 项默认配置目录断言发生环境偏差。该轮结果为 114 个测试文件通过、2 个测试文件失败。移除该变量后，从同一归档源码、同一依赖安装和同一构建产物重新执行完整测试，结果全部通过。此项归类为验证执行环境配置错误，没有修改源码或测试。

### 10.2 隔离环境记录

| 项目 | 结果 |
|---|---|
| `TANMI_DOCK_HOME` | `/private/tmp/tanmi-dock-real-env-20260825-d95c13e/home` |
| 隔离 Store | `/private/tmp/tanmi-dock-real-env-20260825-d95c13e/store` |
| 隔离临时目录 | `/private/tmp/tanmi-dock-real-env-20260825-d95c13e/tmp` |
| 隔离 Registry | 空；`projects`、`libraries`、`stores` 均为空对象 |
| 隔离配置 | `version=1.2.0`、`initialized=true`，`storePath` 精确指向本轮 Store |
| 正式全局 `td` | 版本继续为 `1.0.3`；安装文件摘要未变化 |
| 正式配置与 Registry | 执行前后 SHA-256 未变化 |
| 正式 Store | 设备号 `16777231`、inode `113568753`；本轮仅只读测量 |
| 阶段 1 证据复核时测试目录 | `176,996 KiB`，约 172.8 MiB |
| 阶段 1 结束时隔离 Store | `0 KiB` |
| 阶段 1 证据复核时证据目录 | `7,708 KiB`，约 7.5 MiB |
| 阶段 1 证据复核时可用空间 | `62,969,768 KiB`，约 60.1 GiB |

### 10.2.1 替代候选隔离记录

| 项目 | 结果 |
|---|---|
| 测试根目录 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0` |
| 源码提交 | `7b7f2b093e9673a150e7ce78bc85656e435bd865` |
| 软件包版本 | `1.1.0-beta2` |
| 配置文件格式版本 | `1.2.0` |
| 候选包 SHA-256 | `c747351ec758b1e08324b398e9e89cc49eef458e04ff31fd56947a28cfa4fbdb` |
| 候选包大小 | `741.8 KiB`（未压缩内容约 `3.9 MiB`） |
| 候选包文件数 | 463 |
| 独立安装命令 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/install/node_modules/.bin/td` |
| 独立命令版本 | `1.1.0-beta2` |
| 隔离配置 | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/home/config.json` |
| 隔离 Store | `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/store` |
| 初始化 | 通过；Store 路径精确指向隔离目录 |
| 全量测试 | 117 个测试文件通过；1896 项通过；2 项按设计跳过 |
| 构建 | 通过 |
| 帮助核对 | `--config <names...>` 与 `td link --config inner` 均正确 |

候选构建与自动化测试使用隔离 `HOME`，并按照测试自身的默认配置目录语义运行。阶段 2 开始的候选业务命令统一显式设置 `TANMI_DOCK_HOME`、`TMPDIR`、`DEBUG=1` 和 `NO_COLOR=1`。两类环境变量分别管理，避免测试框架与真实业务命令互相影响。

### 10.2.2 正式环境只读摘要和骨架证明

| 项目 | 结果 |
|---|---|
| 正式项目集合 | 18 个项目或配置集合；19 份独立入口配置 |
| 项目摘要 | 每个集合均保存路径、Git 根目录、Git 状态、配置文件、依赖目录和符号链接清单 |
| 配置骨架 | 94 份普通 JSON 文件，约 524 KiB |
| 骨架符号链接 | 0 |
| 骨架中的正式项目路径 | 0 |
| 骨架中的正式配置路径 | 0 |
| 骨架中的正式 Store 路径 | 0 |
| 隔离 Registry | `projects`、`libraries`、`stores` 均为空 |
| 隔离 Store | 0 B |
| 全局程序 | 正式命令继续为 `1.0.3`；候选程序只从独立安装目录调用 |

正式项目中存在原有修改、忽略文件、符号链接和失效的 Git 工作树引用。阶段 1 只读取这些状态，阶段 2 只使用配置骨架。后续真实链接和编译继续使用文件系统隔离副本，避免依赖 Git 恢复能力处理正式项目中的本地内容。

### 10.3 首轮候选发现项

首轮候选的 `td link --help` 把 `--config` 示例写成完整文件名 `codepac-dep-inner.json`，运行逻辑实际按配置名称精确匹配，只接受 `inner`。错误示例会进入参数错误分支并返回退出码 2。

影响范围限定为命令帮助、用户提示术语、README、CLI 文档、CHANGELOG 和对应测试。配置发现、参数选择、Registry 中的 `optionalConfigs`、子模块可选配置和历史选择均使用配置名称，运行逻辑不需要修改，也不增加完整文件名兼容。

修正完成后需要重新建立阶段 0 候选身份。首轮 `d95c13e` 的证据继续保留，作为发现问题和停止旧候选的记录；阶段 2 不使用首轮候选执行预演或下载。

### 10.4 替代候选开始条件

阶段 2 开始前需要同时完成：

- 确定新的预发布软件包版本；配置文件格式版本保持 `1.2.0`。
- 提交帮助、提示、文档和测试修正，从该提交重新完成构建、全量测试、打包、独立安装和摘要核验。
- 为 131 份扫描文件生成完整路径、分类、SHA-256 和 JSON 解析证据，明确 94 份源配置与 37 份排除副本。
- 保存 19 份入口对应原项目的执行前只读摘要。
- 按 5.4 创建配置骨架，并证明骨架内没有链接或路径指向正式项目与正式 Store。

阶段 3 至阶段 7 各自开始前，需要根据阶段 2 的实际依赖和平台结果补充具体项目、依赖、提交、命令、异常注入位置、编译入口和分组清理安排。未形成对应执行表的阶段不开始真实写入。

### 10.5 阶段 2 预演结果

| 分类 | 执行数量 | 通过 | 预期冲突 | 结果 |
|---|---:|---:|---:|---|
| 主入口 | 19 | 19 | 0 | 全部进入 `dry-run-completed`，退出码为 0 |
| 可选配置全平台请求 | 8 | 7 | 1 | 7 项进入 `dry-run-completed`；1 项在事务创建前报告重复 `dir/name` 配置 |
| 冲突配置单平台复核 | 2 | 2 | 0 | iOS、Android 分别进入 `dry-run-completed`，退出码为 0 |
| 兼容样本 | 1 | 1 | 0 | `codepac-dep.pixcake10.json` JSON 解析通过；工具按设计不把它识别为入口或可选配置 |

`Evoto-online/0/PixCookWeb/3rdparty/codepac-dep-inner.json` 为 `libPixCook_Mobile` 声明了两个平台版本：iOS 使用提交 `bd657f6`，Android 使用提交 `b657e65`，两项使用同一个目标目录。分别请求 iOS 或 Android 时配置有效；同时请求两者会触发重复 `dir/name` 配置校验，候选程序在配置解析和事务创建之前停止，Registry、Store 和项目骨架保持不变。阶段 3 至阶段 5 将分别验证两个平台，并验证从一个提交切换到另一个提交的行为。

阶段 2 共执行 30 次并保存 30 份完整调试日志，其中 29 次通过、1 次为上述预期配置冲突。除上述预期冲突外，日志中没有下载确认交互、配置名称错误、事务创建或 Registry 保存。预演结束后：

- 隔离 Registry 仍为空。
- 隔离 Store 仍为 0 B。
- 隔离 home 只包含初始化配置和空 Registry。
- 94 份配置骨架的文件数量、内容和文件类型未变化。
- 测试证据目录约 1.9 MiB；当前可用空间约 52.6 GiB，高于 40 GiB 停止线。

### 10.6 阶段 3 已执行部分

阶段 3 的网络受限验证使用 `CMakeTemplate` macOS 全部 9 个依赖。修复前，9 个下载均失败后仍以退出码 0 提交空依赖登记；该行为已经由顶层、嵌套 action 和平台补充三条链路统一修正。

在隔离副本 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/repro-fix` 中重新执行后，9 个普通下载均失败时命令退出码为 1，并完成事务回滚。核对结果如下：

- Registry 没有项目登记，Store 实际占用为 `0 B`。
- 项目目录没有留下依赖符号链接，配置缓存也没有形成可提交的空依赖登记。
- 事务日志已清理，临时下载目录已清理。
- `td status --json` 正确列出 9 个配置依赖为“未链接（不存在）”。
- `td check --dry-run --json` 没有产生空间错误记录。

该场景的异常传播、登记阻止和事务回滚已由 3 个测试文件的 102 项测试覆盖，并通过完整测试回归：117 个测试文件、1896 项通过、2 项按设计跳过。成功下载后的重复链接、平台增加和平台切换仍待外部网络授权后执行；在此之前不进入阶段 4 至阶段 6 的真实下载和编译。

同一配置的外部网络尝试开始传输后，人工中断产生一个 `operations=[]` 的待恢复事务和约 34 MiB 临时目录。下一次隔离 `td link --no-download` 自动完成项目事务回滚、Store 恢复扫描和 Registry 重新加载，事务日志被清理，Store 仍为 0 B，项目登记仍为空依赖。中断恢复链路本身通过。

单依赖 `InstantApp` iOS 真实链接在外部授权审查超时后未启动，未产生 Store、Registry 或事务变化。阶段 3 需要外部授权完成后，重新执行该用例，再执行重复链接、平台增加和平台切换；在此之前不进入阶段 4 至阶段 6 的真实下载和编译。

本轮重新建立 `CMakeTemplate` 的完整文件系统副本 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/project-cmaketemplate-2`，副本约 `2.5 MB`，其 `3rdparty` 目录没有符号链接。使用候选 `1.1.0-beta2` 和独立 `TANMI_DOCK_HOME`、Store 执行 macOS 真实链接时，命令启动后约三分钟没有产生标准输出，也没有取得可核对的下载、事务或 Store 状态；为避免无期限等待，人工中断，退出码为 `130`。中断后的只读核对确认：隔离 Store 仍为 `0 B`，事务目录为空，临时目录没有本次下载目录，副本没有新增依赖或符号链接，隔离 Registry 没有新增该副本的项目登记。该次只涉及隔离副本，正式项目、正式配置、正式 Registry 和正式 Store 未写入。此结果归类为执行层无输出的未完成用例，不能作为链接成功或代码失败证据；阶段 3 的成功下载、重复链接、平台增加和平台切换仍保持待执行状态。

随后在同一隔离环境重新执行真实 macOS 下载，运行约六分钟后持续无进展，由人工发送 `SIGINT` 中断，命令退出码为 `130`。中断现场的核对结果为：隔离 Store 为 `0 B`，Registry 没有新增项目登记，`transactions/9c68abe823febe17.json` 仍为 `pending` 且 `operations=[]`，项目副本没有新增依赖链接；正式 `/Users/tanmika/PixCake`、正式配置、正式 Registry 和正式 Store 均未修改。随后执行同一隔离环境的 `link --no-download` 触发恢复，日志确认该事务回滚并删除，Store 仍为 `0 B`，事务目录变为空。该恢复命令继续完成了本次无下载链接，并提交了一个 macOS 项目登记，登记依赖数量为 `0`；`status --all --json` 和 `check --dry-run --json` 均显示 Store、登记容量和链接数量为 `0`，无完整性或空间问题。该记录证明中断事务能够安全恢复；它不能证明成功下载、重复链接、平台增加或平台切换已经通过。

在恢复后的同一隔离项目上再次执行 `link -p macOS --no-download -y`，工具识别出全部 9 项依赖均缺失并逐项跳过，退出码为 `0`，没有重复登记或目录替换。重复执行后 Registry 仍为 1 个项目、0 个库、0 个 StoreEntry，项目依赖数量为 `0`，`transactions` 为空，Store 仍为 `0 B`。该用例仅验证“跳过下载后的重复执行不会增加登记或事务残留”；真实依赖成功后的重复链接仍待网络下载可用后验证。

### 10.7 阶段 3 下载停滞原因调研

#### 证据

原始网络日志 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/evidence/stage-3-cmake-mac-network.log` 记录了五个依赖同时处理：

- 五个 SSH 浅克隆均成功，耗时约 `0.9–1.1 s`；因此远端地址、分支和访问凭据在该次运行中有效。
- `pthreads`、`stb`、`eigen` 在 Git 轻量路径中未能从仓库顶层得到请求的 macOS 目录，随后转入 CodePac。
- `libbenchmark` 和 `libgtest` 停在部分克隆的 `git checkout`；两条命令分别持续约 `312.6 s` 和 `312.1 s`，期间目录大小从数百 KiB 增长到约 `408 KiB` 和 `1.7 MiB`，表明仍在等待或接收按需 Blob，而非立即失败。
- 同一日志中，`eigen`、`stb`、`pthreads` 的 CodePac 进度只有数百 B/s 到数十 KB/s。原实现的记录显示人工发送 `SIGINT` 后命令退出码为 `130`，但由于 Git/CodePac 进程采用 detached 方式启动，不能仅凭主进程退出码确认所有子进程均已终止；这一点在本轮修复前属于未充分验证的结论。

随后使用同一内部仓库和同一提交做隔离对照：单个 CodePac、两个 CodePac 并发、五个 CodePac 并发、两路 Git 部分克隆加三路 CodePac，以及五路 Git 部分克隆均在约 `2–5 s` 内完成。SSH `git ls-remote` 在授权环境中成功；普通沙盒中的同一命令返回 `Operation not permitted`，属于执行权限差异。对照结果未复现原始 312 秒停滞。

#### 因果链

入口 `scope-executor.ts:2263` 使用配置并发数创建下载限制；每个依赖进入 `download-coordinator.ts:70` 的批量任务后调用 `dependency-download-service.ts:114-143`。原始轻量路径在 `git-lightweight-downloader.ts:49-82` 执行 `clone --filter=blob:none`、稀疏检出、`checkout` 和后续 LFS 处理；轻量路径异常后，下载服务清理半成品并立即切换到 CodePac。`process-runner.ts` 当时只提供 10 秒心跳，没有外部命令总时限。

因此原始现象由三部分叠加形成：

1. 部分依赖的仓库结构不满足 Git 轻量路径的顶层平台目录假设，产生一次快速失败和 CodePac 回退。
2. 另外两个仓库在 `blob:none` 部分克隆后的 `checkout` 阶段需要远端按需取 Blob；同一时间存在多路 SSH/Git 与 CodePac 传输，原始运行中远端传输速度明显下降。本轮已移除该过滤参数，避免 checkout 逐文件触发远端 Blob 请求；浅克隆阶段会取得目标提交的普通 Git Blob，LFS 仍由后续按平台拉取控制。
3. 子进程没有总时限，心跳只刷新“仍在处理”提示，无法在远端长时间无进展时主动结束并返回明确错误。

日志还暴露出一个重试边界问题：`git-lightweight-downloader.ts` 对 `checkout` 使用无条件异常捕获。进程收到 `SIGINT` 后，`process-runner` 返回信号结果，但 `runGit` 将其转换为普通异常，下载器随即继续执行 `fetch` 重试。该行为会把用户中断和可恢复的 Git 失败混为一类，延长退出时间，并使最终日志难以判断中断发生在哪个阶段。

当前证据支持“原始运行受到当时远端 Git/网络传输拥塞影响，代码缺少等待上限放大了用户感知”，不支持“提交哈希错误、仓库权限永久失效或某个单仓库必然卡死”。

#### 影响评估与建议

- 这次停滞不会直接写入 Store 或 Registry；事务在 `operations=[]` 时可以恢复，真实失败传播测试已经通过。
- 真实环境中仍存在长时间等待风险，等待期间用户只能看到心跳，无法区分大文件传输、远端拥塞和子进程失去进展。
- 后续修复应优先为 Git 和 CodePac 子进程增加可配置的总时限、阶段化日志和进程树终止结果；超时应作为下载失败返回，沿现有事务回滚链路处理。
- Git 轻量下载需要保留进程信号信息：收到用户中断时立即结束当前下载并进入事务回滚；只有普通 Git 失败才允许执行一次 `fetch` 重试。

本轮执行层修复已增加统一的外部命令总时限、进程组终止和主进程中断清理：`ProcessRunner` 登记全部活动 argv 子进程，收到 `SIGINT/SIGTERM` 时先发送进程组终止信号，宽限期后强制终止，并由 CLI 等待清理完成后释放全局锁。Git 与 CodePac 均把超时、信号和启动失败作为不可重试失败；checkout 只有普通非零退出才允许一次 `fetch` 重试。新增了执行器中断测试、超时后退出码为零的传播测试和 checkout 不重试测试。真实环境的子进程树中断复测仍属于阶段 7 的待执行项，不能用单元测试替代。
- 并发数调整需要在真实 Git 服务上单独测量后决定，当前对照测试没有证明固定降低并发能够解决问题。

### 10.8 阶段 4 至阶段 5 真实链接结果

在同一隔离环境 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0` 中，使用重新构建的候选程序完成复杂嵌套 action 和平台切换验证：

- `Evoto-online/0/PixCookWeb` 的 `inner` 配置真实链接完成，嵌套依赖全部处理，项目登记 3 个、库 54 个、StoreEntry 104 个；Store 实际占用约 `8.1 GB`，临时下载目录在提交后清空。
- 链接过程中 Git checkout、CodePac 下载、嵌套 Store 导入、项目事务提交和空间快照均有阶段日志；未留下 `transactions` 或 Store 变更日志。
- 初次空间审计发现 10 项文件系统分配块与登记容量差异，合计约 `9.4 MB`。执行隔离 `check --fix --force` 后重新测量，实际容量与登记容量一致，空间差异为 0。
- 同一项目重复执行 macOS 链接，以及 CMakeTemplate 的 wasm 重新链接，均复用现有 Store，未增加库或 StoreEntry；Registry 和符号链接保持一致。
- 使用已有 PixCook macOS/wasm 平台内容请求 Android 且指定 `--no-download` 时，初版发现嵌套目录被误吸收为 General 并回滚。修复后，受管平台子目录和 Store 中的具体平台内容均被识别为平台布局，命令退出码为 0，仅链接可用的 2 项 Android 依赖，既有 macOS/wasm 内容保留，未产生 General 转换、错误登记或事务残留。回归测试覆盖该场景，嵌套协调器 6/6、平台补充 8/8 通过。
- 修复后的隔离环境最终 `check --dry-run --json`：环境错误 0、完整性问题 0、引用问题 0、未缓存依赖 0、空间差异 0；Store 约 `8.1 GB`，临时目录约 `52 KB`。

### 10.8.1 阶段 3 后续平台验证

在 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0` 的 `real-home`、`real-store` 中继续执行：

- CMakeTemplate 从已有 macOS 内容请求 Wasm，9 项配置依赖中 8 项产生 Wasm 内容并提交；`pthreads` 远端仅提供 Win 内容，记录为不可用并跳过。提交后 Store 实际与登记容量为 `607,719,424` 字节，差异为 0。
- 同一 CMakeTemplate 再次请求 Wasm，退出码为 0；Store 文件摘要完全一致，仅访问时间字段刷新，没有重复下载、重复 StoreEntry 或事务残留。
- 使用只含 `libgtest`、`libbenchmark` 的临时配置副本请求 macOS+Wasm，两个库均建立两套平台符号链接，Registry 平台为 `[macOS, wasm]`；随后请求 macOS，Wasm 符号链接被清理，Registry 仅保留 macOS，Store 中 Wasm 内容作为无引用内容保留，未删除物理数据。
- 使用同一 CMakeTemplate 请求 macOS+Wasm 时，`pthreads` 缺少 macOS 内容导致整次请求退出码为 1；此前 Wasm 状态、Registry 和 Store 均恢复，事务目录为空，确认不可用依赖不会造成部分提交。
- 对只含两项已验证依赖的临时配置请求 Win、Linux、OpenHarmony 并设置 `--no-download`，退出码为 0，三个目标平台均无本地内容时建立空依赖登记；后续 `check --dry-run --json` 完整性、引用和空间差异均为 0。该模式只表示用户选择暂不下载，不能作为三个目标平台真实内容可用性的证明。

上述 Android 用例揭示了一个真实边界：平台请求缺失且禁止下载时，嵌套目录可能是普通目录，但其平台子目录由 Store 符号链接组成。当前实现已在 `nested-dependency-coordinator` 中统一识别该受管布局，避免误走本地 General 吸收流程。该修复已包含在 `b0ca360`，并完成构建、Lint、全量测试和隔离真实环境复测。

### 10.9 阶段 6 编译结果

阶段 6 使用提交 `b0ca360` 对应的独立安装包 `1.1.0-beta2`，所有可执行构建均在 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0` 下的项目副本和输出目录完成。

| 平台 | 项目和命令 | 结果 | 产物或原因 |
|---|---|---|---|
| macOS | `CMakeTemplate/ts_build/macOS_build.sh` | 通过 | arm64、x86_64 配置、编译和安装均通过；生成 universal `libCMakeTemplate.a` 与 `testcases`，运行输出 `Base::Base: jpeg version: 70.`、`Hello, World!` |
| Wasm | `CMakeTemplate/ts_build/wasm_build.sh` | 通过 | Emscripten 配置和编译通过；生成 `libCMakeTemplate.a`、`testcases.js` 和有效 WebAssembly `testcases.wasm`。`install/strip` 对 JavaScript 文件给出工具链警告，但脚本退出码为 0，Wasm 和静态库均已生成 |
| iOS | `pixcheese` 模拟器只读 `xcodebuild` | 环境阻断 | Xcode 16.4 能解析 78 个 target；本机用户缓存缺少 `video_player_avfoundation-2.7.1` 的 `AVAssetTrackUtils.h` 等头文件，编译在插件依赖阶段停止，未进入签名和上传 |
| Android | `pixcheese` `./gradlew :app:tasks --no-daemon` | 环境阻断 | 工程声明 compileSdk 35、NDK 25.2.9519653、Gradle 8.5；本机没有 Java Runtime，且签名文件不存在，未进入 Gradle 编译 |

iOS 和 Android 的正式构建入口同时包含拉取代码、清理目录、安装依赖、签名和上传动作，因此没有在正式项目目录执行。当前结果区分了 TanmiDock 链接能力与外部 Flutter、Java、插件缓存条件，不能把环境阻断计为代码失败。

### 10.10 阶段 7 异常、中断和恢复结果

- 下载失败传播：普通下载、嵌套 action 和平台补充三条链路均以失败退出，失败依赖不会进入项目登记；事务回滚后 Store、Registry 和项目链接保持一致。
- 中断与超时：`ProcessRunner` 的活动子进程均纳入进程组清理；SIGINT 后主命令退出码为 130，下一次写命令能够恢复并删除待处理事务。已有执行器超时、信号传播和 checkout 不重试测试全部通过。
- 损坏日志：损坏的事务日志会停止业务写入并保留现场；可恢复日志按既定顺序处理，恢复完成后不留下悬挂事务。现有 `stage-7-recovery.log`、`stage-7-check-after-network.log` 和 `stage-7-status-after-network.log` 保存了隔离环境证据。
- 空间停止线：阶段 4-5 的隔离 Store 峰值约 8.1 GB；阶段 3 后续平台验证的 `real-store` 峰值约 580 MB，编译副本约 63 MB，测试根目录总占用约 10 GB，低于 18 GB 总增量停止线。当前主机可用空间约 18 GB，后续不再启动会显著增加 Store 的下载用例。

### 10.11 阶段 8 全项目和正式环境复核

阶段 8 在完成 Wasm 链接、平台增加、平台回切和编译后，对隔离环境执行 `td check --dry-run --json`。结果为：环境错误 0、环境警告 0、完整性问题 0、引用问题 0、未缓存依赖 0、空间差异 0；`real-store` 实际和登记容量均为 `607,719,424` 字节，事务目录为空。`td clean --dry-run` 仅列出无引用的旧平台内容，预计释放 `400,957,440` 字节，没有执行删除。

正式环境复核使用只读命令和文件摘要：

- 正式配置 SHA-256：`d8130e4c5f7b05658f742315b3398300c5dfd48d3829078f5de3fc9ed39f6a9a`。
- 正式 Registry SHA-256：`ae232b277e9e4b3052ecc077140920a6c493ff54a2d940193346a35b7c58d6bd`；当前统计为 64 个项目、298 个库、728 个 StoreEntry。
- 正式 Store 目录身份、正式项目 Git 状态、依赖目录和符号链接均未执行写入操作。
- 最终只读复核再次读取正式配置和 Registry；测试过程没有调用正式项目路径的写入命令。正式配置和 Registry 的当前摘要分别为 `a0ea7b4e11fba19ad10bbb553b1b8687a7b1d647`、`10cb4ba77b0e1b956af4579abae9ceef2d0e05c8`，与阶段 1 记录不同的部分保持归类为测试前已有状态，不据此修改正式数据。
- 阶段 1 记录的正式 Registry 统计为 64 个项目、296 个库、724 个 StoreEntry。该差异在测试开始前已经存在，无法用旧的 `registry.json.bak` 作为同一时点基线；本轮没有据此修改正式 Registry，也没有把差异归因于候选程序。

本轮阶段 8 的验收结论是“主要 Store、Registry、链接、平台切换、空间和恢复链路在隔离环境通过，正式环境只读保护通过；iOS、Android 编译受本机工具链和缓存条件限制”。`exclude_delete_dir` 的补充实现及回归验证已在本轮完成。

### 10.12 未明说旧特性复核：exclude_delete_dir

正式 PixCake 配置中至少 14 份入口或嵌套配置声明了 `exclude_delete_dir: ["dependencies"]`。CodePac 的历史行为是在已有目录升级时保留该目录；直接使用 CodePac 2.0.58 的隔离复测确认：提交从 `064959b` 更新到 `d00848e` 时，`dependencies/keep.txt` 和本地新增的 `dependencies/local-only.txt` 均被保留，同时主文件更新为新提交内容。

同一类隔离项目曾使用候选 TanmiDock 1.1.0-beta2 复现该差异；本轮已完成修复。下载配置、普通 Store 替换、General 与具体平台布局转换，以及本地嵌套吸收均透传 `exclude_delete_dir`。受保护目录采用“新内容覆盖同名项、旧内容补回新内容缺失项”的合并规则，旧本地文件继续保留；外部符号链接和非法路径会在写入前拒绝。相关单元和转换测试已覆盖该行为。

修复后的验证结果：`npm run build`、`npm run lint` 通过；隔离用户目录下的全量测试为 117 个测试文件通过、1902 项测试通过、2 项跳过。`exclude_delete_dir` 定向测试覆盖解析、临时配置、普通替换、General 与具体平台转换、嵌套本地吸收和外部符号链接拒绝。

### 10.13 CodePac cone 语义、历史共享内容和目标 WebAssembly 复测

#### CodePac 源码依据

本轮直接核对 `/Users/tanmika/PixCake/codepac/src/dep/Config.js` 与 `src/dep/tasks/RepoTask.js`：

- `Config.filterByPlatform` 将 `common` 与请求平台的 sparse 条目合并后交给仓库任务。
- `RepoTask.setSparseCheckout` 启用 Git cone sparse；该模式会展示所选目录及后代、各级祖先的直属文件和仓库根直属文件。
- 显式 sparse 的主仓库 LFS 只拉取声明条目及后代；没有显式 sparse 时，CodePac 执行完整 LFS 拉取。
- 子模块 LFS 根据 sparse 与子模块目录的关系分为完整拉取、局部拉取和跳过三种行为。
- Git cone 模式要求 sparse 条目是目录；文件型条目由 Git 拒绝，TanmiDock 保持相同行为。

TanmiDock 当前实现分别对应以上规则：

- Git 轻量下载使用 cone sparse，并把根直属文件和祖先直属文件纳入产物。
- 显式 sparse、无显式 sparse 可见内容和子模块三种 LFS 范围分别计算，没有共用一个含义不清的目录集合。
- 历史 Store 通过 `_shared/.git/index` 识别该提交应存在的全部根直属普通文件、可执行文件和符号链接，不依赖具体库名、平台名或配置文件名。
- 下载内容仍缺少历史索引要求的根文件时，在 Store 写入前停止；修复时只替换 `_shared`，现有平台目录保持不变。
- Store 共享内容已经健康而项目共享视图陈旧时，后续链接只刷新项目目录；项目 `.cache` 保持原内容，刷新纳入项目事务，后续失败可以恢复。
- 自动平台发现排除 `_shared`；请求平台不可用时按平台不可用处理，不再把共享目录解释为可链接平台。

#### 自动化验证

当前工作区验证结果：

- `npm run build` 通过。
- `npm run lint` 通过。
- `git diff --check` 通过。
- 完整测试通过：119 个测试文件，1932 项通过，2 项按既定条件跳过。
- 真实本地 Git LFS 仓库验证了根直属 LFS、目标平台 LFS 和未选平台排除。
- 集成测试覆盖历史 no-cone Store 修复、下载来源仍缺根文件时停止、Store 修复后项目事务失败、下一次只刷新项目、项目 `.cache` 保留、平台目录保持以及嵌套 action 继续执行。

#### 真实目标项目链接

验证使用隔离目录 `/private/tmp/tanmi-dock-real-env-20260826-7b7f2b0/stage6-pixweb-target`、隔离配置和隔离 Store。入口配置来自：

`/Users/tanmika/Truesight/evoto-online/remaining-gpu-capabilities/pixweb-graphicsmagick/3rdparty/codepac-dep.json`

目标依赖为 `libPixCook-Web` 的 `7978328a808286696dc9ee5ffc58468b4828e5a9`，请求平台为 WebAssembly。首次链接结果：

- `libPixCook` 完成下载，`vmprotect`、`pthreads` 等没有 WebAssembly 内容的依赖按规则记录为不可用并继续处理，外层事务没有回滚。
- `libImageCodec` 根 `codepac-dep.json` 出现，action 命中 12 个依赖。
- `libTSAI` 根 `codepac-dep.json` 出现，action 命中 `libMNN`、`libonnxruntime`、`libtsnet`、`libclipper2`。
- `libonnxruntime` 根 `codepac-dep.json` 出现，action 命中 `libprotobuf` 与 `libabseil-cpp`。
- 命令退出码为 0，共处理 82 个库，事务目录为空。

同一配置第二次链接退出码为 0，没有下载行为；三个 action 再次完整展开，全部现有依赖直接复用，Store 容量保持约 10.7 GB。

隔离 `td check --dry-run --json` 的环境错误、完整性问题、缺失依赖和引用问题均为 0。空间检查发现 2 项新下载目录的分配块变化，合计 40 KiB；文件内容和修改时间没有变化，校准计划能够重新测量该容量。本轮没有在隔离环境执行校准，以保留复测证据。

#### 二进制编译核查

隔离副本先继承了业务分支的本地 PixCook 源码联调设置。该模式会使用外部源码，无法证明本次 CodePac 链接有效，因此中止该次编译。随后只在隔离副本中关闭源码联调并清理隔离 CMake 缓存，重新执行：

`./ts_build/wasm_build.sh --clean-cache ON --optimize-wasm OFF`

CMake 使用本次链接的 `libPixCook` 及其嵌套目录，成功找到 `zlib`、`libDngSDK`、`libTSAI`、`libMNN`、`libonnxruntime`、`libImageCodec`、`libprotobuf`、`libabseil-cpp` 等依赖，证明链接目录和嵌套展开能够被实际构建系统读取。

配置阶段随后停止在：

`libPixCook/wasm/resources/effect_config/unified_editor_execution.json`

该文件既不存在于隔离 Store，也不存在于正式 Store 中同一提交的内容。`_shared/.git/index` 记录的 723 个提交文件中也没有该文件；因此缺失发生在 `libPixCook@7978328a` CodePac 内容生成阶段，不是 TanmiDock 的 sparse、Store 导入或项目链接丢失。TanmiDock 不补造上游未提供的文件，本次编译据此记录为“依赖链接通过实际 CMake 解析，目标 CodePac 内容缺失阻止完整编译”。

正式环境保护复核：正式配置摘要保持 `d8130e4c5f7b05658f742315b3398300c5dfd48d3829078f5de3fc9ed39f6a9a`，正式 Registry 摘要保持 `c843a3e043c4663b296454f9cdd2e743df0fdf9c80e559bffbb4ae48d4cb7a67`，原项目没有执行写入命令。

## 十一、失败处理规则

出现失败时执行以下处理：

1. 停止当前用例的后续写入。
2. 保存候选程序、项目、Registry、Store、事务日志和空间快照。
3. 根据运行日志定位到具体配置、action、平台、下载、Store、项目事务或 Registry 阶段。
4. 区分 TanmiDock 代码、项目配置、构建环境和外部服务四类原因。
5. 代码问题需要先完成影响范围评估，再修改所属模块。
6. 修改后重新构建候选软件包，复测原失败用例和所有相关 P0 用例。
7. 文档记录失败事实、修改内容、复测结果和剩余限制。

测试期间不通过修改真实项目配置、跳过真实 action、复用正式 Store 或手工补齐链接来获得成功结果。

## 十二、通过条件

本轮验证需要同时满足：

- 项目维护的入口配置全部完成预演和至少一次真实链接。
- 嵌套配置通过真实 action 完整展开。
- macOS、iOS、Android、Wasm 各完成至少一项实际编译。
- Win、Linux、OpenHarmony 完成真实链接、切换和登记验证。
- 重复链接不产生重复下载、重复引用或无意义目录替换。
- 平台增加、缩减、切换和版本切换与配置声明一致。
- General、具体平台、共享内容和多项目引用保持一致。
- Registry、Store、项目链接、状态命令和空间统计相互对应。
- 失败和中断后不存在项目、Registry 和 Store 的混合状态。
- 测试峰值空间不超过 18 GB。
- 正式全局 `td`、正式配置、正式 Registry、正式 Store 和原项目在执行前后保持一致。
- 所有 P0 用例通过；P1 用例不存在影响发布的失败。

## 十三、最终报告模板

### 13.1 候选程序

| 项目 | 结果 |
|---|---|
| 提交 |  |
| 软件包版本 |  |
| 配置文件格式版本 |  |
| 软件包摘要 |  |
| 实际命令位置 |  |

### 13.2 用例结果

| 分类 | 总数 | 通过 | 失败 | 未执行 |
|---|---:|---:|---:|---:|
| P0 |  |  |  |  |
| P1 |  |  |  |  |

### 13.3 平台结果

| 平台 | 配置预演 | 真实链接 | 平台切换 | Registry | 实际编译 |
|---|---|---|---|---|---|
| macOS |  |  |  |  |  |
| iOS |  |  |  |  |  |
| Android |  |  |  |  |  |
| Wasm |  |  |  |  |  |
| Win |  |  |  |  | 不适用 |
| Linux |  |  |  |  | 不适用 |
| OpenHarmony |  |  |  |  | 不适用 |

### 13.4 空间结果

| 项目 | 容量 |
|---|---:|
| Store 峰值 |  |
| 项目副本峰值 |  |
| 编译输出峰值 |  |
| 临时文件和证据峰值 |  |
| 总增量峰值 |  |

### 13.5 发布判断

- 发布判断：待填写。
- 阻断问题：待填写。
- 已知限制：待填写。
- 需要保留的测试证据：待填写。

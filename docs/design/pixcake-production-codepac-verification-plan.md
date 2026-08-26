# PixCake 正式环境 CodePac 验证计划

## 一、文档用途

本文记录 TanmiDock 当前待发布版本在 `/Users/tanmika/PixCake` 真实项目集合中的验证范围、隔离方式、测试用例、证据要求、空间限制和通过条件。

本文是本轮正式环境验证的执行依据和进度记录。测试使用真实项目配置、真实 CodePac 下载、真实 TanmiDock 链接流程和真实项目构建入口。

`docs/REAL-ENV-ANALYSIS.md` 记录 2026 年 1 月的历史调查，适合作为背景资料；当前实现行为和本轮通过条件以本文为准。

## 二、当前状态

| 项目 | 当前值 | 含义 |
|---|---|---|
| 仓库分支 | `develop` | 待验证源码所在分支 |
| 当前提交 | 待提交 | 替代候选源码身份；首轮 `d95c13e` 仅保留为已停止候选的历史证据 |
| 仓库软件包版本 | `1.1.0-beta2` | 待验证软件包版本 |
| 配置文件格式版本 | `1.2.0` | `CURRENT_CONFIG_VERSION` |
| 正式全局 `td` | `1.0.3` | 用户正式环境继续使用的版本 |
| 正式 Store | `/Users/tanmika/PixCake/Dock` | 本轮仅进行只读核对 |
| 正式配置目录 | `~/.tanmi-dock` | 本轮仅进行只读核对 |
| 计划状态 | 执行中 | 首轮候选因 `--config` 帮助错误停止；正在验证修正内容并准备替代候选 |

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
| 0 | 候选程序构建、自动化测试、打包和身份登记 | 进行中 | `1.1.0-beta2` 版本已确定；提交后重新建立完整候选身份链 | 待建立 |
| 1 | 隔离目录初始化和正式环境只读摘要 | 进行中 | 隔离机制与正式环境保护通过；替代候选安装后重新执行初始化和空间记录 | `/private/tmp/tanmi-dock-real-env-20260825-d95c13e/evidence/stage-1` |
| 2 | 全部入口配置预演 | 待执行 | 完整扫描为 131 份，确认 94 份源配置核查范围；19 份入口和 8 份可选配置的执行表已登记，等待替代候选阶段 0、1 复核及骨架证据完成 |  |
| 3 | 简单项目首次链接、重复链接和全平台切换 | 待执行 |  |  |
| 4 | 复杂项目嵌套 action 和跨项目共享 | 待执行 |  |  |
| 5 | General 与具体平台转换、版本切换和解除链接 | 待执行 |  |  |
| 6 | macOS、iOS、Android、Wasm 实际编译 | 待执行 |  |  |
| 7 | 异常、中断、恢复和空间停止线 | 待执行 |  |  |
| 8 | 全项目状态检查、正式环境复核和最终报告 | 待执行 |  |  |

每个阶段完成后更新本表，并登记：

- 完成的用例编号。
- 失败用例和错误分类。
- 代码原因、项目配置原因、构建环境原因或外部服务原因。
- 发生的代码修改及其影响范围。
- 修改后的专项复测和关联回归结果。
- 当前测试空间和剩余可用空间。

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

候选构建与自动化测试使用隔离 `HOME`，并按照测试自身的默认配置目录语义运行。阶段 2 开始的候选业务命令统一显式设置 `TANMI_DOCK_HOME`、`TMPDIR`、`DEBUG=1` 和 `NO_COLOR=1`。两类环境变量分别管理，避免测试框架与真实业务命令互相影响。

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

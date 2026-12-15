# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1-beta1] - 2026-12-15

### Fixed

- 修复单平台更新共享库后其他登记项目的目录链接失效问题。替换前合并仍被引用的共享目录，保留本次下载缺少的子项。
- `td check --integrity` 可识别项目依赖目录内缺失的共享目录。`td link` 依据原链接和提交补取内容，即使缓存登记正常也能恢复。`td check --fix` 保留仍被引用的缓存。
- `td link` 在升级历史缓存前提示库名、平台和引用项目数。嵌套依赖在解析时单独提示，使用 `-y` 时也会显示。

## [1.1.1-beta0] - 2026-12-14

### Fixed

- 修复构建通过软链接生成 `__pycache__` 或系统生成 `.DS_Store` 后，`td link` 反复下载共享库、`td check --integrity` 误报损坏的问题。校验仍会发现正式文件的删除和内容变化。
- 在 macOS 和 Linux 上通过系统原子交换替换及回滚共享库目录，避免其他项目在两次重命名之间找不到文件。交换中断后按新旧目录的实际内容恢复。文件系统不支持交换时保留原目录并报告错误。Windows 沿用分步替换，增加并发编译风险提示。

## [1.1.0] - 2026-12-10

正式版，包含 1.1.0-beta 至 1.1.0-beta11 与 1.1.0-dev.12 至 1.1.0-dev.19 的全部改动，详见下方各版本记录。

### Fixed

- 嵌套 action 把顶层依赖所在目录改为其他版本后，登记阶段只核对并登记最终生效的版本，修复用已被覆盖的版本校验链接而报"无法确认项目真实平台"并整体回滚的问题。
- 依赖覆盖提示按 CodePac action 的实际执行顺序给出"被覆盖版本 → 最终版本"，修复事务前已登记完整依赖图后，顶层依赖重复登记导致提示方向相反的问题。

## [1.1.0-dev.19] - 2026-11-30

### Fixed

- `td reset`：父库（如 libPixPie）的 `dependencies` 中装有嵌套依赖时，reset 只删除嵌套依赖目录里的平台链接，留下从 Store 复制的共享文件，同时没有清除其他项目里父库登记的同一版本引用，最后删除 Store 时报"目标仍被项目引用"并结束。此时项目链接和依赖登记已被删除、Store 却保留，之后 `td link` 把残留目录当成用户内容，报"项目共享内容刷新后状态异常 … 共享项内容不匹配: dependencies"；再次 reset 也一直报同样的错误。现在只剩 td 链接和 Store 共享副本的嵌套依赖目录整体删除，覆盖该路径的父库引用一并清除；旧版 reset 留下的残留目录和孤立引用，重新执行 `td reset` 即可自动清理并完成。Store 仍被其他项目引用时，reset 在修改任何项目之前停止，不再留下半完成状态。

## [1.1.0-dev.18] - 2026-11-23

### Fixed

- `td link --only`：改了配置里某个库的版本后只链接这个库，库已经链接到新版本，但项目 `.cache` 中的 CodePac 配置快照一直是旧内容，项目的依赖校验（如 CMake configure 时运行的 `checkValid.js`）报"请重新安装依赖"，必须再执行一次完整的 `td link`。现在选中的库处理完后，会只读核对其余依赖（含未选中库的嵌套依赖和嵌套配置快照）是否都已按声明的版本链接：都已同步时更新快照；有未同步的保持旧快照，并列出这些依赖、提示执行完整的 `td link`。请求的平台全部已知不可用的库（完整 `td link` 同样会跳过）不算未同步。核对不修改未选中的库；快照本来就与配置一致时不核对。不带 `--only` 的 `td link` 行为不变。

## [1.1.0-dev.17] - 2026-11-18

### Fixed

- `td link --soft`：不分平台的依赖（General 依赖）已是 td 生成的实体副本、且用户改过或新增了文件时，此前直接换成指向 Store 的链接，修改内容被丢弃且没有备份。现在先与 Store 核对：有差异时非交互（`-y` 或非终端）保留目录并停止，提示加 `--force`；终端中询问是否备份到 `~/.tanmi-dock/backups` 后覆盖（默认否）；`--force` 先备份再替换。内容一致时照常直接替换。General 父库副本中装有嵌套依赖时，嵌套依赖目录不再被误报为"项目目录多出条目"；嵌套依赖有修改时提示"嵌套依赖有本地修改"。
- `td link`：父库（如 libPixPie）的 `dependencies` 中装有嵌套依赖时，每次执行都会把父库共享内容判为过期并整目录替换，嵌套的不分平台依赖（如 eigen）中的本地修改被丢弃且没有备份，嵌套依赖每次都重新安装。现在核对和刷新父库共享内容时跳过 td 装入的嵌套依赖（指向 Store 的链接、带 td 标记的副本、平台链接容器），父库共享内容确实更新时按项刷新、保留嵌套依赖；嵌套依赖的本地修改与顶层依赖同样处理（`--soft` 时非交互停止并提示 `--force`，终端询问是否备份后覆盖，`--force` 先备份再替换）。

## [1.1.0-dev.16] - 2026-11-18

### Fixed

- `td unlink --release`：父库的 `dependencies` 是旧版 td 建立的指向 Store 的链接时，其中的嵌套依赖被误报为"位于非 td 管理的符号链接内"而保留；父库释放后这些嵌套依赖的登记仍留在项目中。现在它们随父库一起注销，父库被保留时以"所在父依赖已跳过"一并保留。
- `td unlink --release`：Store 中已没有依赖版本的内容时，原因由第一个无法核对的文件（如 `.gitattributes`）改为说明版本缺失，并提示执行 `td link` 重新下载后再释放。

## [1.1.0-dev.15] - 2026-11-18

### Added

- `td clean` 新增 `--strategy <名字>` 与 `--unused-days <N>`，本次执行使用指定策略或"无引用超过 N 天"阈值，不修改配置；`--unused-days` 隐含 `unused` 策略。可与 `--dry-run`、`--force` 组合。
- `td clean` 新增 `--json`（需配合 `--dry-run` 或 `--force`），输出清理计划、尚未到期的条目、缺少无引用时间记录的条目及执行结果，供脚本和其他工具读取。
- `td link` 新增 `--only <库...>`：只检查、下载、链接指定的库及其目录内的嵌套依赖，其他库的链接、本地内容和登记保持不变，登记表按增量更新；指定的库不在依赖声明中时报错并列出可选库名。可与 `--dry-run`、`--soft`/`--hard`、`--force`、`--no-download`、`-p`、`--config` 组合。
- `td cache prune` 新增 `--json`（需配合 `--dry-run` 或 `--force`），输出项目引用核对、未登记内容、无引用库、本地修改备份各自的明细与预计释放空间，以及执行结果。
- `td unlink` 新增 `--release`：只删除项目中指向 Store 的链接、平台库目录和与 Store 一致的 General 受管副本，注销该项目的引用并为变成无引用的库记录 `unlinkedAt`，不复制任何内容；之后执行 `td link` 可重新链接。含本地修改或非 td 管理内容的依赖整体保留并报告，项目登记只保留这些依赖。支持 `--dry-run` 与 `--json`。

### Fixed

- CLI 文档的信号处理说明与实际行为不符：中断时不会就地回滚，而是由下一次写命令按事务日志恢复；全局锁过期时间为 30 秒。
- `td link` 等命令收到 SIGINT/SIGTERM（终端 Ctrl+C 或其他工具取消）退出时，删除本进程留在系统临时目录中的下载半成品（`tanmi-dock-<时间>-<随机>`）；此前这些目录不会被任何流程清理。项目事务与 Store 导入仍由日志在下一次写命令中恢复。

### Changed

- `unused` 清理策略的文本输出补充库名与版本，并单独列出缺少 `unlinkedAt`、因而不会被 `unused` 策略清理的旧数据。

## [1.1.0-dev.14] - 2026-11-18

### Added

- 新增 `td cache prune`：一次性清理所有可安全删除的缓存，不受 `cleanStrategy` 影响。按磁盘实际状态核对项目登记（项目目录已删除、依赖被删除或替换为其它内容、依赖全部失效时移除对应登记与引用，父依赖失效时一并移除其嵌套引用），删除 Store 中未登记的版本目录和平台目录（被项目链接引用的保留）、所有无引用的库，以及 `td link --force` 留下的本地修改备份。`--dry-run` 只预览，`--force` 跳过确认；非交互环境未加 `--force` 时停止。

### Changed

- `td check` 的失效引用检查改为按项目依赖在磁盘上的实际状态和 Store 引用登记判断，与 `td cache prune` 共用同一判定；原先依据的历史字段已不再维护，导致依赖被删除或替换后无法发现。
- 项目所在卷（macOS `/Volumes/<名>`、Linux `/mnt`、`/media`、Windows 盘符）未挂载时，`td clean`、`td check` 与 `td cache prune` 将项目视为无法确认并保留登记，不再当作已删除。

## [1.1.0-dev.13] - 2026-11-17

### Fixed

- 父库原地更新到 Store 中没有的版本后，`td link` 导入时会把 dependencies 下由 td 建好的嵌套依赖（平台目录是指向 Store 的链接）误判为 General 依赖，提示"Store 已登记平台内容，拒绝转换为 General"并整体回滚；现在链接与 Store 登记一致时直接复用，不一致时提示具体路径并停止。

## [1.1.0-dev.12] - 2026-11-17

### Added

- `td link` 新增 `--soft <库...>` 与 `--hard <库...>`，按库选择 General 依赖在项目中使用指向 Store 的符号链接或受管实体副本，`all` 表示全部（含嵌套依赖），具体库名优先于 `all`。参数只对本次执行生效；未指定时已有的正确链接或副本保持不变，新建的使用实体副本。
- `td link` 新增 `--force`：General 依赖目录有本地修改时，先备份到 `~/.tanmi-dock/backups` 再覆盖；交互执行时会列出第一处不一致并询问，`--yes` 或非终端执行时保留目录并停止。
- `td update` 支持直接写发布标签（`td update beta`、`td update dev`），新增 `--registry <url>` 从指定 npm 源安装；`td update --beta` 继续可用。

### Changed

- 旧版 td 创建的 General 符号链接不再自动转换为实体副本，需要转换时使用 `--hard`。

### Fixed

- 依赖已由其他工具（如 codepac）检出、内容与 Store 一致但缺少物化标记的 General 目录，`td link` 会核对 commit 与内容后接管，不再提示"未受管内容"并整体回滚；内容不一致时提示中写明第一处差异。

## [1.1.0-beta11] - 2026-11-02

### Added

- 新增 `downloadTimeout` 配置，设置单个库 Git 与 CodePac 下载命令的时限（分钟），支持 `unlimited` 不限时；默认保持 10 分钟。下载超时的错误信息附带调整命令。

### Fixed

- 自更新根据运行中软件包的实际安装目录选择 npm 安装位置，修复跨 Node 版本链接命令入口时的同名文件冲突；从源码运行时继续使用当前 npm 的全局目录。
- 自更新输出安装目标、npm 执行结果及更新前后版本，并在安装完成后读取目标软件包核验实际版本。

## [1.1.0-beta10] - 2026-10-23

### Fixed

- 统一清理仓库地址两端的空格、制表符和换行，覆盖配置解析、下载请求比较、实际下载与登记，修复同一库版本因地址空白差异被误判为下载配置冲突的问题。
- 新导入、替换及双向布局转换在生成事务快照前完成地址清理，保证事务记录与最终登记一致；恢复既有事务时保留记录中的原始地址。
- 地址清理日志记录来源、库身份及清理前后长度，并复用日志异常保护，便于核查输入变化。

## [1.1.0-beta9] - 2026-10-13

### Fixed

- `exclude_delete_dir` 合并时自动丢弃目标已经不存在的失效符号链接并继续替换，避免旧缓存损坏导致用户手动 reset；仍对超出 Store 管理范围的有效外部链接保持拒绝。
- Git 轻量下载失败且半成品无法直接删除时，先隔离半成品并继续 CodePac 下载；隔离也失败时才停止并保留原始错误。
- 完整 General 下载结果遇到已登记但已经缺失的旧平台目录时继续转换为 General；布局转换前清理 `usedBy` 中没有项目登记的孤立 hash。
- General 转平台的 sparse 下载缺少历史项目平台时，自动取消 sparse 规则重试完整来源；完整来源仍缺少目标平台时保留 General 并停止。
- Git 轻量下载超时时清理半成品并回退 CodePac；用户信号中断不再继续其他下载方式。
- 移除没有生产调用方的废弃 `store.absorb()` 接口及其文档和测试。

## [1.1.0-beta8] - 2026-09-29

### Fixed

- 兼容 CodePac 嵌套 action 的目录、平台、变量和下载模式，确保同一目标目录按 action 顺序使用最终依赖版本。
- 旧版事务日志在写入恢复前保留为 `.bak`，无法识别或当前版本日志仍继续阻止不安全恢复。
- 修复带后缀的事务日志备份文件名校验，并补充依赖版本与日志恢复回归测试。

## [1.1.0-beta7] - 2026-09-23

### Fixed

- 按 CodePac 实际平台筛选结果比较嵌套依赖的稀疏下载内容，避免主配置与嵌套配置声明范围不同却错误回滚。
- 对稀疏路径执行与 CodePac 一致的清理、去重和排序，并正确处理 `all`、未指定平台和 `--disable_sparse`。
- 链接转换、平台补充和嵌套下载统一使用同一份下载请求身份，避免同一版本在不同阶段被重复判定为冲突。

## [1.1.0-beta6] - 2026-09-22

### Fixed

- 按 CodePac action 顺序处理同一项目目录的依赖版本覆盖，保留后执行 action 的版本并提示覆盖来源。
- 同一 Store 版本的下载内容配置不一致时继续中断，避免不同内容写入同一缓存版本。
- `td status` 校验实际平台链接是否指向配置声明的 Store 提交版本，并展示依赖覆盖诊断。

## [1.1.0-beta5] - 2026-09-22

### Fixed

- 修复链接阶段未按 CodePac 父 action 的库选择筛选嵌套 action，避免无关依赖把其他版本带入项目链接。
- 检测同一项目目录收到不同依赖提交的情况，在事务开始前中断，并报告两个版本、来源配置和目标目录。
- 保留 reset 对全部嵌套 action 的历史目标发现，确保旧链接可以被正确识别和重置。

## [1.1.0-beta4] - 2026-09-07

### Fixed

- 修复 `exclude_delete_dir` 保留目录中的受管理跨库链接导致缓存替换或布局转换失败的问题，按 Store 物理边界和 Registry 登记校验目标并保留链接。
- 保留目录中的失效链接会中止事务并恢复旧状态，日志记录来源、目标、登记匹配和处理结果；链接预演补充重新下载、替换共享内容和合并保留目录的说明。
- 修复可变共享缓存来源缺失时项目副本创建和事务恢复失败的问题，并补充嵌套依赖、布局转换与回滚测试。

## [1.1.0-beta3] - 2026-08-31

### Fixed

- 修复 Store 共享内容刷新、平台补充导入和事务回滚之间的状态不一致。
- 修复嵌套 action 的 `configdir`、`targetdir` 多层解析，以及共享视图刷新时的平台链接和可变目录保护。
- 修复版本切换时新旧平台链接与共享内容混合的问题，并补充 CodePac cone 下载语义校验。
- 补充 Store 导入、项目刷新、外部命令和异常恢复的诊断日志与回归测试。

## [1.1.0-beta2] - 2026-08-26

### Changed

- Store 布局转换统一修复全部登记项目的依赖目录和引用关系；General 内容在项目侧使用受管物理副本，具体平台内容继续按平台链接。

### Fixed

- 修正 `td link --config` 的帮助和文档，明确参数接收 `inner` 等配置名称，并补充一个或多个名称的命令示例。
- 修复同一库版本在远端由具体平台变为 General，或由 General 变为具体平台时反复下载、旧项目断链及引用登记不一致的问题。
- 布局转换、项目目录替换和 Registry 更新纳入同一项目事务；中断恢复会核对日志阶段、目录内容和新旧登记快照，异常状态保留现场并停止写入。
- 同一版本由多个配置、作用域或嵌套 action 使用时，按各自实际平台补全下载来源；下载配置或重叠内容不一致时保留现有 Store 布局并停止转换。
- 嵌套 action 显式平台同时作用于依赖筛选、下载、链接、递归 action 和历史项目布局重建，避免显示平台与实际处理平台不一致。

## [1.1.0-beta] - 2026-07-31

### Changed

- 新下载缓存使用完整性 v2：SHA-256 内容身份覆盖目录、普通文件、符号链接、路径与字段长度，空间占用继续独立统计。
- 历史 v1 缓存改为按使用更新；`td check --integrity` 仅报告，`td link --no-download` 和预演继续保留并使用旧缓存。

### Fixed

- v1 缓存更新使用独立替换事务，新内容完成暂存验证后才替换当前平台和完整 `_shared`；下载、验证、登记或恢复失败时保留旧缓存。
- 平台库 `_shared` 损坏或已登记但目录缺失时，只更新本次请求平台与共享内容；同版本其他平台保持原目录和登记，失败时恢复更新前状态。
- General v1 缓存会同时核对 Registry 登记与 `_shared` 实际内容；缺失、空目录或仅含隐藏文件时保留登记且不会创建无效链接。
- Store 本地复用统一要求目录包含可见内容，空目录和仅含隐藏文件的目录不会再被识别为有效平台或 General 缓存。
- 完整性替换事务会同时保存并恢复平台登记与库级容量，避免内容回滚后继续保留新缓存的容量信息。
- `--no-download` 的限制贯穿补平台、本地吸收和递归嵌套导入，关闭下载时不会间接更新 v1 内容。
- 未知完整性版本按整个库版本停止自动校验、清理和替换，避免共享内容影响其他平台。
- 项目移除、重新链接和失效引用维护会保持未知完整性版本的 Registry 引用状态。
- 同一进程内的同库导入按版本串行执行，并在嵌套依赖形成循环时提前停止。
- 空间清理日志会核对计划身份、组状态、Store 键、目标目录和 reset 授权；字段错位或损坏时保留文件、输出诊断信息并停止后续写入，中断恢复按已记录阶段继续。
- 空间清理在执行前验证失败时报告真实的 `prepared` 状态，避免把尚未开始删除误报为删除中。

## [1.0.6] - 2026-07-29

### Fixed

- 修复 Store 共享目录和嵌套 action 可能写入缓存源的问题，项目侧写入统一使用受事务管理的物理副本。
- Store 导入、项目链接、缓存同步、Registry 保存和回滚恢复统一纳入可恢复事务，失败或中断后保留可诊断状态。
- 修复多平台项目引用登记不完整引起的首页无引用误报和 `td clean` 引用冲突，并增强真实平台与项目副本核对。
- 写入命令统一检查并恢复历史事务；升级产生的严格零字节旧日志会保留到隔离目录，其他损坏或不受支持的日志继续阻止写入。
- 加强路径边界、完整性、权限异常和清理计划执行前复核，避免把异常状态解释为缺失、空目录或可安全删除内容。

## [1.0.6-beta2] - 2026-07-28

### Fixed

- 修复升级后历史零字节事务日志阻止 `td link` 和其他写入命令的问题；仅将严格为 `0 B` 的旧日志保留到独立隔离目录，并记录来源、时间、原因和处理结果。
- 事务日志恢复入口在移动文件前完成整批检查；非空损坏日志、旧结构、权限异常和隔离失败继续保留现场并停止命令。
- `td link` 与其他写入命令统一使用事务恢复入口，同时区分日志检查、隔离失败和真实事务回滚失败，保留对应的用户提示和诊断日志。

## [1.0.6-beta] - 2026-07-27

### Fixed

- 修复 Store `_shared/.cache` 进入项目后仍可被写入的问题；新链接会直接复制为项目物理目录，历史目录链接会在写入前转换，内部文件和目录链接也会展开。
- Store 导入与项目链接改为两阶段事务：本地内容先复制到 Store 暂存区，下载内容经过完整性验证后原子导入并登记；项目后续失败时恢复项目目录和引用，合法缓存保留为可清理的无引用缓存。
- 缓存文件、库目录、额外平台目录和项目 Registry 保存纳入项目事务；写入失败或进程中断时恢复原状态，同步失败会明确终止链接。
- 修复事务部分恢复失败仍报告成功、多个历史事务恢复顺序错误，以及事务提交后的统计异常错误触发回滚的问题。
- 项目事务和 Store 导入日志增加版本、身份、状态、完整性及物理路径边界校验；旧版、损坏、越界或内容变化的日志会保留现场并停止自动恢复。
- Registry 只有在文件确实不存在时才初始化；读取失败、结构损坏和权限错误会保留原文件并阻止后续写入。
- 写入命令在持有全局锁时统一恢复项目事务和 Store 导入，状态查看与预演保持只读；信号中断会保留日志供下一次命令恢复。
- 修复多平台项目只登记首个平台，导致首页误报无引用且 `td clean` 报“清理目标仍被项目引用”的问题；历史记录可由健康检查补齐，清理会跳过引用待确认项并继续处理其他安全候选。
- General 项目副本仅在对应 Store 来源仍然存在时视为有效，健康检查能够识别有效的受管项目副本。
- 清理计划拒绝不完整的空间测量，删除前重新核对容量和仅登记目标，避免目录状态变化后继续执行旧计划。
- dependency 与 `usedBy` 统一依据项目中的真实链接登记；重复链接、action 跳过、隐式嵌套依赖和平台缩减后仍保持引用一致。
- 路径权限与读写异常会作为明确错误保留，避免被解释为目录缺失、空目录或断开的链接。

## [1.0.5] - 2026-07-24

### Fixed

- 修复嵌套 action 通过项目符号链接写入 Store `_shared` 内容，继而触发完整性校验失败、整组缓存删除和重新下载的问题；action 写入前会创建受事务管理的项目副本。
- 修复 action cache 文件本身为符号链接时可能跟随链接覆盖 Store 文件的问题，cache 改为使用独立临时文件原子替换。
- 修复 General 项目副本在重复 link、status 和 unlink 流程中的识别与登记不一致问题。
- 修复并行下载期间事务日志快照可能乱序覆盖，以及中断或保存失败时无法完整恢复项目链接的问题。
- 修复 Windows 复制目录符号链接时未使用 junction，导致项目副本创建或验证失败的问题。

## [1.0.5-beta] - 2026-07-20

### Changed

- `td check` 增加运行环境、项目依赖和 Store 空间三个检查阶段，并在空间审计期间显示已完成的版本数量。
- 本地未缓存依赖改为独立警告，不再计入数据问题，也不会进入下载、删除依赖记录或其他自动修复操作。
- `td check` 的全部修复和选择性修复接入统一空间校准；未登记平台仅提供整体保留或删除确认无项目引用内容。

### Fixed

- 修复选择性修复无法处理空间差异的问题。
- 修复项目保留残留链接时，缓存缺失可能被识别为悬挂链接并删除项目依赖的问题。
- 修复检查结果确认后状态发生变化时，完整性修复仍可能使用旧结果执行的问题；执行前会在全局锁内重新检查完整问题身份。
- 修复调试日志和配置迁移日志可能污染 `td check --json` 标准输出的问题。
- 修复完整性修复或空间校准部分失败时仍返回成功退出状态的问题。

## [1.0.4] - 2026-07-20

### Added

- 新增统一空间清单、目录测量、项目容量、共享收益、下载与迁移估算能力，所有结果区分实际占用、登记容量、预计释放和估算容量。
- 新增版本级清理计划、统一清理执行器、迁移暂存区和前向恢复日志；`td check` 会报告待恢复或损坏的操作日志。
- 新增 `td calibrate` 空间校准命令，统一处理容量变化、缺失登记和重复共享登记；未登记平台支持整体保留或删除确认无引用的内容。

### Changed

- `dashboard`、`status`、`check`、`clean`、`link`、`reset` 和 `unlink --remove` 统一使用同一套空间清单与清理执行能力，`_shared` 每个版本只计算一次。
- Store 迁移先写入专用暂存目录，保留符号链接并改写 Store 内部绝对链接；验证后再提升为目标 Store，进程中断后按持久日志继续。
- 下载空间预检改用同版本或同库同平台的历史登记容量；缺少依据时明确报告容量未知。
- Config、Registry、清理日志和迁移日志改用刷新临时文件并原子替换的保存方式。
- 空间审计会从项目依赖和实际符号链接反向识别未登记平台引用；引用状态无法确认时保留内容，`.DS_Store` 作为系统文件忽略并保留。

### Fixed

- 修复 `td clean` 预计释放遗漏 `_shared`、完成容量与确认容量统计范围不同的问题。
- 修复共享缓存损坏时只删除当前请求平台、导致同版本其他平台残留失效缓存的问题。
- 修复 Store 迁移展开目录符号链接或无法复制目录符号链接的问题。
- 修复 `clean --dry-run`、`link --dry-run` 可能执行恢复或写入事务日志的问题。
- 修复共享冲突修复可能删除未展示内容，以及普通 `_shared` 损坏无法生成修复计划的问题。
- 修复未登记平台清理覆盖全部平台时可能扩大为整版本删除并连带移除 `_shared` 的问题。

## [1.0.3] - 2026-06-29

### Fixed

- 修复嵌套 action 中 `--configdir` 相对目录解析错误的问题，使 `td link -p mac` 能按 CodePac 行为从上一层目标目录继续查找二级配置，避免 `libffmpeg` 等二级依赖缺失。
- 补齐 `link`、`status`、`reset` 对二级 action 目标目录的测试覆盖，保证链接、状态检查和重置清理使用一致的目录解析规则。

## [1.0.2] - 2026-06-26

### Fixed

- 修复 iOS 嵌套依赖本地吸收后未回填可链接平台的问题，避免 `td link -p ios` 在 `librocksdb` 等本地平台库上报空平台失败。
- 限制嵌套本地多平台库只链接本次请求平台，避免只请求 iOS 时把 macOS 等本地已有平台链接回项目。

## [1.0.1] - 2026-06-24

### Fixed

- 修复 `td link -p android --config inner -y` 在请求平台已被标记不可用时仍输出链接成功的问题。
- 阻止平台库在没有任何可链接平台时创建空普通目录。
- 清理历史版本遗留的空本地目录，避免 `td status` 持续显示空目录为未链接普通目录。

## [1.0.0] - 2026-06-18

### Changed

- 同步 CodePac 源码适配文档，README 和 CLI 文档更新为当前 `td check` 命令体系。
- 补充 Git 非完整拉取与 CodePac minisize 行为说明，明确 `.git/commit_hash` 是 CodePac 完成标记。
- 补充多配置与嵌套 action 的缓存说明，明确按 `.cache/<配置文件名>` 同步配置缓存。
- 对齐 CodePac action 参数解析，兼容真实项目中空 `--targetdir` 回退到配置目录的行为。

## [0.10.0] - 2026-05-11

### Added

- 新增 Git 轻量下载配置项 `gitLightweightDownload`，默认开启。
- `td config` 支持查看和修改 Git 轻量下载开关。

### Changed

- 下载阶段优先使用 Git 非完整拉取，仅获取指定平台和必要共享内容，以降低临时下载空间消耗。
- 配置版本升级到 `1.2.0`，旧配置会自动补齐 Git 轻量下载默认值。

## [0.9.3] - 2026-04-16

### Fixed

- **修复 sparse 平台承载映射语义**:
  - `td link` 现在能正确处理 `sparse: { "wasm": ["macOS"] }` 这类配置
  - 请求平台与真实承载目录分离处理，Store 命中、下载结果判定、链接与清理逻辑保持一致
  - Store 已有承载目录时，请求平台不会重复下载，也不会再误报 `skipped` 或 `unavailable`
- **修复映射平台在真实项目中的链接行为**:
  - `PixWeb-PresetUtils` 这类 wasm 链路消费 `libPixCook/macOS/include` 的项目，`td link -p wasm` 现在会稳定生成 `macOS` 链接
  - 项目依赖记录与 Store 记录统一保存真实平台目录，避免后续 `status`、`check`、`clean` 出现语义漂移

## [0.9.2] - 2026-04-15

### Added

- **新增 `td unavailable` 平台缺失规则管理命令**:
  - `td unavailable add` 支持交互式为库或指定 commit 登记手动平台缺失规则
  - `td unavailable remove` 支持交互式移除已登记的平台缺失规则
  - `td unavailable list` 支持查看当前项目命中的手动规则
- **新增搜索式单选交互组件**:
  - 交互式选择库时支持输入字符快速筛选，便于在依赖较多的项目中定位目标库

### Changed

- **扩展 Registry 手动规则存储**:
  - Registry 新增 `manualUnavailablePlatforms` 字段
  - 支持按库名或按 `lib@commit` 两种粒度读取和维护规则
- **扩展 `td status` 手动规则展示**:
  - 当前项目命中的手动平台缺失规则会显示在终端输出中
  - `td status --json` 新增 `manualUnavailableRules` 字段

## [0.9.1] - 2026-03-30

### Added

- **新增 `td reset` 精确重置能力**:
  - `td reset <lib>` 支持在项目内按当前依赖重置单库缓存与登记信息
  - `td reset <lib> -g` 支持全局重置该库全部 commit
  - `td reset <lib> <commit>` 支持按指定 commit 精确重置
  - 检测到多项目引用时支持枚举现有引用并交互确认，`--yes` 模式可直接确认

### Changed

- **统一项目根目录规范化逻辑**: `link`、`status`、`unlink`、`reset` 对项目根与 `3rdparty` 入口目录采用一致解析规则，避免同一项目登记和查询不一致
- **`td link` 收口本地目录整理行为**: 链接结束后会清理不属于目标平台集合的历史残留平台链接，保证 link 结束后的本地目录状态干净一致
- **统一回填 `link` 的库元信息**: 顶层依赖、并行下载和嵌套依赖在成功链接后统一补齐 `stores`、`libraries`、`usedBy` 与 `_shared` 记录

### Fixed

- **修复 `td check` 误报孤立库的问题**: 当 Store 已存在、link 直接建链时，缺失的 `libraries` 元信息现在会按 Store 实际平台完整回填，不再出现“可用但被判未登记”的半残状态

## [0.9.0] - 2026-03-25

### Added

- **Git submodule 支持**: `td link` 自动检测 `.gitmodules` 中的子模块，发现子模块内的 `codepac-dep.json` 后提示一并链接
  - 交互模式下 checkbox 选择要链接的子模块，支持 `a` 键全选
  - `--no-submodules` 选项跳过子模块检测
  - `--yes` 模式自动包含所有子模块
  - 支持递归嵌套子模块（最深 5 层）
- **`td status` 子模块分组显示**: 自动检测并分组显示子模块依赖状态
- **JSON 输出扩展**: `td status --json` 新增 `submodules` 字段

### Changed

- **重构 `linkProject` 核心逻辑**: 提取 `linkScope()` 函数，`linkProject` 变为编排器
- **Registry 扩展**: `DependencyRef` 新增可选 `scope` 字段，`ProjectInfo` 新增可选 `submodules` 字段（向后兼容，无需迁移）
- **配置入口收口**: `sharedSymlinkFolders` 接入 `td config get/set`、交互式配置与文档说明，旧配置迁移自动补齐默认值

## [0.8.3] - 2026-03-06

### Fixed

- **嵌套依赖平台补齐**: 修复嵌套依赖缺少平台补齐逻辑的问题
  - 问题：顶层依赖有 `supplementMissingPlatforms` 补齐缺失平台，但嵌套依赖缺少此逻辑
  - 影响：Store 有部分平台时，`td link -p mac wasm` 无法补齐嵌套依赖的缺失平台（如 libtsfe/wasm）
  - 修复：在 `linkNestedDependencies` 的 `linkStatus === 'linked'` 分支添加平台补齐逻辑
  - 结果：嵌套依赖行为现在与顶层依赖一致，会自动下载并链接缺失平台
- **重复日志清理**: 移除嵌套依赖平台补齐的重复警告日志
  - `supplementMissingPlatforms` 内部已输出不可用平台的警告
  - 删除调用方的重复警告，避免每个不可用平台被警告两次

## [0.8.2] - 2026-03-06

### Fixed

- **嵌套依赖链接状态检查**: 修复嵌套依赖链接状态检查误用 `localIsSymlink` 导致 General→平台库升级时不 relink 的问题

## [0.8.1] - 2026-03-05

### Changed

- **嵌套依赖处理重构**: 统一嵌套依赖处理逻辑
  - 抽取 `detectLocalCommit` / `absorbLocalLib` / `resolveLocalAndAbsorb` 函数
  - 消除 `linkNestedDependencies` 中重复的 verifyLocalCommit + 平台检测 + absorb 逻辑

## [0.8.0] - 2026-02-25

### Added

- **Store 完整性校验**: link 时自动检测损坏的 Store 数据
  - StoreEntry 新增 `fileCount`/`contentHash` 完整性字段（兼容旧数据）
  - absorb/download 时自动记录完整性元数据
  - link 时 quickVerify 校验已有平台数据，损坏的自动清除并重新下载
  - `td check --integrity` 支持全量 MD5 校验
- **旧版元数据自动回填**: 升级用户首次 link 时，自动为缺少完整性字段的旧 StoreEntry 采集并回填数据，无需手动执行 `td check --integrity`

### Changed

- **_shared 目录符号链接优化**: _shared 一级子目录改用符号链接替代复制，多项目场景节省约 90% 共享内容磁盘空间
  - 新增 `sharedSymlinkFolders` 配置项（默认启用）
  - 跨文件系统时自动回退为复制
- **链接状态检查统一**: 提取 `classifyLinkStatus()` 共享函数，顶层和嵌套依赖使用同一逻辑分类链接状态

### Fixed

- **嵌套依赖断链检测**: 修复嵌套依赖（如 librocksdb）断链时被误报为"已链接"的问题，通过 `getPathStatus()` 统一验证链接目标是否存在
- **测试 mock 配置**: 修复 `migrateSharedStores` 在测试环境下的 mock 缺失问题

## [0.7.3] - 2026-01-29

### Fixed

- **空间统计准确性**: 追踪平台库 `_shared` 目录大小，修复空间统计偏差约 50% 的问题
  - 将 `_shared` 作为伪平台纳入 StoreEntry 管理
  - 新增自动迁移功能为现有库补充 `_shared` 记录
  - link/clean/unlink 操作同步维护 `_shared` StoreEntry
- **并行下载进度条**: 使用 MultiBar 统一管理进度条，修复多个进度条互相干扰导致显示错乱的问题
- **嵌套依赖 cache 同步**: 修复 td link 处理嵌套依赖时未同步 `.cache/codepac-dep.json` 的问题，避免 cmake checkValid.js 检测失败

## [0.7.2] - 2026-01-22

### Added

- **多配置文件支持**: 支持 `codepac-dep-*.json` 多配置文件，自动发现并交互式选择

### Changed

- **下载进度条改进**: 优化下载时的进度显示，清理死代码

### Fixed

- **交互式提示优化**: 优化交互式提示的可读性和用户体验
- **sparse-only-common 库识别**: 修复 sparse-only-common 库的 General 识别及 `_shared` 嵌套问题
- **unlink 嵌套依赖清理**: unlink 时正确清理嵌套依赖的 Registry 引用

## [0.7.1] - 2026-01-19

### Added

- **非 TTY 进度日志**: 下载监控器在非 TTY 环境下每 10 秒输出进度日志，方便 AI 等自动化工具监控

### Fixed

- **信号中断锁释放**: `gracefulShutdown` 正确释放全局锁，避免 Ctrl+C 后锁残留
- **锁超时优化**: stale 超时从 60s 减到 30s，加快异常恢复

## [0.7.0] - 2026-01-19

### Changed

- **引用系统迁移**: 库引用关系从 `LibraryInfo.referencedBy` 迁移至 `StoreEntry.usedBy`
  - 引用数据存储在 Store 层级而非 Library 层级
  - 简化引用管理，提高数据一致性
- **unlink 命令重构**: 重构为 5 阶段流程，使用标准 `removeProject()` 替代直接操作
- **孤立库处理**: 孤立库直接删除，不再尝试登记
- **check 命令简化**: 移除 `--prune` 选项

### Added

- **路径比较函数**: 新增 `pathsEqual()` 处理 macOS/Windows 大小写不敏感文件系统

### Fixed

- **dry-run 语义**: `clean --dry-run` 不再修改元数据
- **ESC 取消显示**: 所有交互组件取消时显示 `(已取消)`
- **平台检测**: check 命令不再硬编码 'macOS'，无法确定平台时跳过
- **递归调用**: init 命令路径选择改为 while 循环
- **调试日志**: 空 catch 块添加 DEBUG 级别日志

## [0.6.5] - 2026-01-19

### Changed

- **合并诊断命令**: `doctor`、`verify`、`repair` 合并为统一的 `check` 命令
  - `td check` - 交互式健康检查和修复
  - `td check --fix` - 自动修复所有问题
  - `td check --dry-run` - 仅显示问题不修复

### Added

- **ESC 取消支持**: 所有交互页面支持 ESC 键取消/返回
  - 显示帮助提示: `↑↓ 选择 • ⏎ 确认 • esc 取消`

### Fixed

- **项目重复登记**: 修复同一项目从不同子目录链接时的重复登记问题
- **引用计数不一致**: 修复库引用计数与实际引用不匹配的问题
- **暗色终端可见性**: 退出/取消按钮改用 dim 效果，解决 gray 在暗色终端下不可见的问题

## [0.6.4] - 2026-01-17

### Added

- **精确指定平台变体**: 支持 `mac-asan`、`ios-asan`、`android-hwasan` 等精确指定，避免下载不需要的变体
- **空间统计**: 主页和 `td status --all` 显示节省空间信息
- **版本更新检查**: 自动检查 npm 新版本并提示更新

### Fixed

- **错误处理增强**:
  - linker: 拆分 try-catch 避免吞掉 _shared 处理错误
  - linker: .git 为文件时添加警告（worktree/submodule 场景）
  - store: 补充 git rev-parse HEAD 回退逻辑获取 commit
  - lock: 只忽略 ENOENT，其他释放错误记录日志
- **健壮性修复**:
  - update-check: HTTP 响应正确消费 + 大小限制
  - codepac: 平台目录清理添加错误处理
  - store: commit 验证改为正则十六进制校验
  - prompt: 平台参数去重

## [0.6.3] - 2026-01-16

### Changed

- **_shared 中 .git 目录改为符号链接**: 减少磁盘占用，保持 git 历史可访问

### Fixed

- **嵌套依赖重复存储问题**: `absorbLib` 递归处理 `dependencies` 目录中的嵌套依赖库，先吸收到各自的 Store 位置，避免 14GB+ 的重复存储
  - 读取 `.git/commit_hash` 获取嵌套库 commit
  - 配置文件（`codepac-dep.json` 等）正常移到 `_shared/dependencies/`
  - 子库由 actions 机制直接 link，不重复下载

## [0.6.2] - 2026-01-16

> 注: 0.6.1 发布时遗漏了 build 步骤，此版本为修正发布

## [0.6.1] - 2026-01-16 (已废弃)

### Changed

- **commit 验证优化**: 优先从 `.git/commit_hash` 文件读取 commit hash，避免依赖 git 命令（适用于 CI/CD 等场景）

### Fixed

- **平台不支持时的错误处理**: 当库不支持请求的平台时，正确警告并跳过，不再复制无用的 `_shared` 数据
  - 修复 LINK_NEW/ABSORB/REPLACE/RELINK 四种状态的处理
  - 避免 Store 有库但无请求平台时浪费磁盘空间

## [0.6.0] - 2026-01-16

### Added

- **`update` 命令**: 支持自动更新到最新版本 (`td update`)
- **`capacity` 清理策略**: 无引用库超过阈值时自动提示清理
- **交互式配置界面**: `td config` 无参数时进入可视化配置
- **本地库 commit 验证**: 检测本地库是否与配置匹配，避免链接错误版本
- **嵌套依赖支持**: 自动处理 actions 定义的子依赖
- **平台记忆功能**: 记住上次选择的平台，下次自动应用
- **自动补充缺失平台**: 检测 Store 中已有但未链接的平台，询问是否补充
- **断链检测**: 自动检测失效的符号链接并提示修复
- **进度条**: link 命令显示下载和链接进度
- **配置项扩展**:
  - `unreferencedThreshold`: 无引用容量阈值 (capacity 策略)
  - `concurrency`: 并发下载数 (1/2/3/5/99)
  - `logLevel`: 日志级别 (debug/verbose/info/warn/error)
  - `proxy`: 代理地址 (JSON 格式)
  - `unverifiedLocalStrategy`: 本地库无法验证时的策略
- **link 完成统计**: 显示无引用库总大小，方便决定是否清理
- **动态版本号**: 从 package.json 读取版本，避免硬编码

### Changed

- **命令别名**: `td` = `tanmidock` = `tanmi-dock`
- **config 命令重构**: 改为子命令模式 (`config get/set`)
- **status 命令改进**: 支持直接指定项目路径查看状态
- **帮助信息全中文化**: 所有命令帮助信息改为中文
- **link 后自动同步 cache**: 更新 Registry 中的 lastAccess 时间

### Fixed

- 嵌套依赖链接目录计算修复
- 嵌套依赖 commit 验证逻辑修复
- unlink 正确处理嵌套依赖
- codepac 平台参数转换修复 (CLI key → 目录名)
- General 库（无平台目录）下载处理修复
- 跨文件系统回滚安全性改进
- 进度条显示问题修复
- 重复 link 不再显示虚假节省空间
- 切换分支后平台库被错误识别为 General 库
- downloadToTemp 传递 vars 变量解决 sparse 解析失败
- General 库空 _shared 目录静默成功的问题
- 事务回滚 absorb 参数顺序修复

## [0.5.0] - 2026-01-07

### Breaking Changes

- Store 结构变更，与 v0.4.x 不兼容
- 旧 Store 数据需删除后重新 link

### Changed

- Store 结构重构: 平台目录和共享文件分离存储
- codepac 调用优化: 一次下载多平台
- link 命令帮助信息显示平台映射表
- MISSING/LINK_NEW 场景使用 existing + missing 组合链接

### Added

- `downloadToTemp()` - 多平台一次性下载
- `absorbLib()` - 智能拆分平台/共享内容
- `linkLib()` - 统一链接逻辑
- Store 版本检测: 自动识别旧结构并提示
- `checkPlatformCompleteness()` - 检查 Store 中平台完整性
- `getPlatformHelpText()` - 生成平台帮助信息表格
- absorbLib 返回 `skippedPlatforms` 标识已存在而跳过的平台
- ABSORB 场景支持询问是否吸收额外平台
- registry 新增 `getProjectStoreKeys()` 方法

### Fixed

- unlink 正确清理所有平台的 StoreEntry 引用（遍历 `projectInfo.platforms`）
- MISSING 场景添加 `checkPlatformCompleteness` 检查，避免重复下载已存在平台

### Tests

- 新增 `store.checkPlatformCompleteness` 测试用例
- 新增 `registry` StoreEntry 引用管理测试

### Deprecated

- `installSingle()` → `downloadToTemp()`
- `linkMultiPlatform()` → `linkLib()`
- `linkLibrary()` → `linkLib()`

## [0.4.0] - 2026-01-06

### Added
- **Multi-platform support**: Support for macOS/iOS/Android/Windows/Linux/WASM/OHOS platforms
- **Per-platform download**: Download only required platforms, saving bandwidth and storage
- **Interactive platform selection**: Checkbox UI for selecting multiple platforms
- **Platform CLI options**: `-p mac ios android` for specifying multiple platforms
- `doctor` command - Environment diagnostics
- `verify` command - Store and registry integrity verification
- `repair` command - Auto-fix detected issues
- Interactive prompts using @inquirer/prompts
- `--verbose` option for detailed output
- `--json` option for machine-readable output
- Standardized exit codes (BSD sysexits.h compatible)
- Parallel download with concurrency limit (3)
- Registry lazy loading for better performance

### Changed
- `link -p` now accepts multiple platforms (`-p mac ios` instead of `-p mac`)
- Store structure changed to `lib/commit/platform/` for per-platform storage
- `clean` command supports platform-aware cleanup strategies
- Improved status display with platform information

### Fixed
- Hardcoded 'default' platform replaced with actual platform selection
- Multi-platform linking now uses `linkLibrary()` for proper symlink handling

## [0.3.0] - 2026-01-05

### Added
- SIGINT/SIGTERM signal handling with graceful shutdown
- Global exception handler with DEBUG mode support
- Configuration version checking and migration system
- Path security validation to prevent path traversal attacks
- Global operation lock to prevent concurrent command execution
- Disk space pre-check before download operations

### Changed
- Configuration version bumped to 1.1.0

## [0.2.0] - 2026-01-05

### Added
- Vitest testing framework with coverage support
- File lock mechanism using proper-lockfile
- Transaction system for atomic link operations
- TOCTOU race condition fixes
- fs-utils module for common file operations
- ESLint + Prettier configuration

### Changed
- Improved error handling throughout codebase
- Better code organization with extracted utilities

### Fixed
- Race conditions in concurrent file access
- Link operation atomicity issues

## [0.1.0] - 2026-01-04

### Added
- Initial release
- `init` command - Initialize TanmiDock configuration
- `link` command - Link project dependencies to central store
- `status` command - Show current project status
- `projects` command - List all tracked projects
- `clean` command - Clean unreferenced libraries
- `unlink` command - Remove symlinks from project
- `config` command - View/modify configuration
- `migrate` command - Migrate store to new location
- Central store with symlink-based dependency management
- Cross-platform support (macOS and Windows)
- codepac integration for dependency download

[Unreleased]: https://github.com/tanmika/TanmiDock/compare/v1.0.1...HEAD
[1.0.1]: https://github.com/tanmika/TanmiDock/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/tanmika/TanmiDock/compare/v0.10.0...v1.0.0
[0.10.0]: https://github.com/tanmika/TanmiDock/compare/v0.9.3...v0.10.0
[0.9.3]: https://github.com/tanmika/TanmiDock/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/tanmika/TanmiDock/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/tanmika/TanmiDock/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/tanmika/TanmiDock/compare/v0.8.3...v0.9.0
[0.8.3]: https://github.com/tanmika/TanmiDock/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/tanmika/TanmiDock/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/tanmika/TanmiDock/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/tanmika/TanmiDock/compare/v0.7.3...v0.8.0
[0.7.3]: https://github.com/tanmika/TanmiDock/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/tanmika/TanmiDock/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/tanmika/TanmiDock/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/tanmika/TanmiDock/compare/v0.6.5...v0.7.0
[0.6.5]: https://github.com/tanmika/TanmiDock/compare/v0.6.4...v0.6.5
[0.6.4]: https://github.com/tanmika/TanmiDock/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/tanmika/TanmiDock/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/tanmika/TanmiDock/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/tanmika/TanmiDock/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/tanmika/TanmiDock/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/tanmika/TanmiDock/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/tanmika/TanmiDock/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/tanmika/TanmiDock/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/tanmika/TanmiDock/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/tanmika/TanmiDock/releases/tag/v0.1.0

# TanmiDock

集中型第三方库链接管理工具 - 通过符号链接统一管理多项目共享的第三方依赖库。

## 为什么使用 TanmiDock？

当你有多个项目共享相同的第三方库（如 OpenCV、FFmpeg、Boost 等）时：

```
项目A/3rdparty/opencv/     →  500MB
项目B/3rdparty/opencv/     →  500MB  （相同内容！）
项目C/3rdparty/opencv/     →  500MB  （又重复了！）
```

使用 TanmiDock 后：

```
Store/opencv/abc123/       →  500MB  （唯一存储）
项目A/3rdparty/opencv/     →  符号链接
项目B/3rdparty/opencv/     →  符号链接
项目C/3rdparty/opencv/     →  符号链接
```

**节省磁盘空间 + 统一管理 + 快速切换**

## 特性

- **集中存储**: 所有第三方库统一存储在 Store 目录，避免重复下载
- **符号链接**: 通过 symlink 链接到项目，节省磁盘空间
- **多平台支持**: macOS / iOS / Android / Windows / Linux / WASM / OHOS
- **按平台下载**: 仅下载所需平台，节省带宽和存储
- **嵌套依赖**: 自动处理库的嵌套依赖
- **Git Submodule**: 自动检测子模块中的依赖配置，支持递归嵌套
- **智能识别**: 自动识别本地已有库，支持吸收到 Store
- **平台记忆**: 记住上次选择的平台，下次自动应用
- **断链检测**: 自动检测并修复失效的符号链接
- **事务安全**: 操作支持回滚，中断后可恢复
- **自动清理**: 多种清理策略，容量超限时自动提示

## 安装

```bash
# npm 安装
npm install -g tanmi-dock

# 测试版
npm install -g tanmi-dock@beta

# 或从源码
git clone https://github.com/tanmika/TanmiDock.git
cd tanmi-dock && npm install && npm run build && npm link
```

## 快速开始

```bash
# 1. 初始化（首次使用）
td init

# 2. 在项目目录执行链接
cd your-project
td link

# 3. 查看状态
td status
```

## 命令速查

| 命令 | 说明 |
|------|------|
| `td init` | 初始化，设置 Store 路径 |
| `td link` | 链接项目依赖 |
| `td link -p mac ios` | 指定平台链接 |
| `td link --config inner` | 使用可选配置 `codepac-dep-inner.json` |
| `td link --only libA,libB` | 只检查、下载、链接指定的库（含其嵌套依赖），其他库与登记保持不变 |
| `td status` | 查看当前项目状态 |
| `td projects` | 列出所有已链接项目 |
| `td clean` | 清理无引用的库 |
| `td clean --unused-days 14 --dry-run` | 单次按"无引用超过 14 天"预览清理，不修改配置（`--strategy` 可单次指定策略，`--json` 输出计划） |
| `td cache prune` | 一次性清理所有可安全删除的缓存（失效项目与依赖登记、未登记内容、无引用的库、本地修改备份），`--dry-run` 预览，`--force` 跳过确认 |
| `td calibrate` | 按 Store 实际状态校准空间登记 |
| `td unlink` | 解除链接，恢复为目录 |
| `td unlink --release` | 只删除项目中的 td 链接与受管副本并注销引用，不复制内容；之后可再 `td link`（支持 `--dry-run`、`--json`） |
| `td config` | 交互式配置 |
| `td check` | 环境诊断和数据一致性检查 |
| `td check --fix` | 修复检查发现的问题 |
| `td check --dry-run` | 只显示问题，不执行修复 |
| `td reset <lib>` | 重置指定库的 Store 缓存和登记信息 |
| `td unavailable` | 管理手动平台缺失规则 |
| `td update` | 更新到最新版本 |
| `td update beta` | 更新到最新测试版本（`td update --beta` 同样可用） |
| `td update <tag> --registry <url>` | 从指定 npm 源更新到某个发布标签，如 `td update dev --registry https://npm.truesightai.com/` |
| `td migrate <path>` | 迁移 Store 位置 |

**别名**: `td` = `tanmidock` = `tanmi-dock`

自更新以程序实际安装目录为目标，支持命令入口链接到另一套 Node 安装的情况；完成后显示更新前后的实际版本。从源码运行时使用当前 npm 的全局安装目录。

### 缓存更新与保留目录

`td link` 和 `td check --integrity` 核对共享库时，会排除构建新增的 `__pycache__` 目录和系统新增的 `.DS_Store` 文件。其余文件、目录和符号链接仍需与登记内容一致。运行 `DEBUG=1 td link` 可以查看排除的缓存位置。

修复或升级现有共享库时，TanmiDock 会先准备并验证新内容。macOS 和 Linux 主机通过原子交换替换或回滚目录，文件系统无法交换时会保留原目录并报告错误。Windows 主机沿用分步替换，期间目录可能短暂不可用，请避开其他项目的编译时间。首次安装依赖无需交换目录。

启用下载时，`td link` 会在更新历史完整性记录前列出本批要重新下载的库、平台和引用这些库的登记项目数。使用 `-y` 也会显示提示。可以用 `td link --dry-run` 预览，或用 `td link --no-download` 延期升级。嵌套依赖在解析到对应配置时单独提示。

多个项目共用同一提交时，单平台更新会保留其他登记项目仍在链接的 `_shared` 目录及本次下载未覆盖的子项。同名文件以新下载内容为准。如果先前更新造成目录缺失，保留项目中的软链接，运行 `td check --integrity` 查看缺失项。在使用同一库和提交的项目中启用下载并执行 `td link`，即可按原提交补取缺失目录。下载仍缺少所需目录时，TanmiDock 会停止替换并保留原缓存。`td check --fix` 会保留仍有项目引用的损坏缓存，提示使用 `td link` 修复。

依赖配置中的 `exclude_delete_dir` 指定需要合并保留的目录，同名条目以新下载内容为准。
其中指向父库共享目录内部，或同一 Store 中具有 Registry 登记的其他依赖内容的符号链接，会保留为链接。
目标已经不存在的失效链接会记录警告、自动丢弃并继续处理；仍会拒绝超出 Store 管理范围的有效外部链接。
使用 `DEBUG=1 td link` 可以查看链接来源、物理目标、匹配的登记项和最终处理结果。

## 平台参数

```bash
td link -p mac              # 仅 macOS
td link -p mac ios          # macOS + iOS
td link -p mac ios android  # 多平台
```

| 参数 | 平台 | ASAN 变体 |
|------|------|-----------|
| `mac` | macOS | macOS-asan |
| `win` | Windows | - |
| `ios` | iOS | iOS-asan |
| `android` | Android | android-asan, android-hwasan |
| `linux` | Linux/Ubuntu | - |
| `wasm` | WebAssembly | - |
| `ohos` | OpenHarmony | - |

## 可选配置

`--config` 接收配置名称。配置文件 `codepac-dep-inner.json` 对应名称 `inner`，多个名称可以连续传入：

```bash
td link --config inner
td link --config inner testcase
```

## 配置

```bash
td config                    # 交互式配置界面
td config get <key>          # 获取配置
td config set <key> <value>  # 设置配置
```

### 配置项

| 配置项 | 说明 | 默认值 |
|--------|------|--------|
| `storePath` | Store 存储路径 | `~/.tanmi-dock/store` |
| `cleanStrategy` | 清理策略 | `unreferenced` |
| `unreferencedThreshold` | 容量阈值 (capacity 策略) | `10GB` |
| `unusedDays` | 未使用天数 (unused 策略) | `30` |
| `maxStoreSize` | 最大存储大小（兼容旧配置） | - |
| `autoDownload` | 自动下载缺失库 | `true` |
| `sharedSymlinkFolders` | `_shared` 一级目录优先使用符号链接 | `true` |
| `gitLightweightDownload` | Git 非完整拉取，可有效降低空间消耗 | `true` |
| `downloadTimeout` | 单个库下载时限（分钟），`unlimited` 表示不限时 | `10` |
| `concurrency` | 并发下载数 | `3` |
| `logLevel` | 日志级别 | `info` |
| `proxy` | 代理设置 | - |

### 清理策略

| 策略 | 说明 |
|------|------|
| `unreferenced` | 清理无项目引用的库（默认） |
| `unused` | 清理超过 N 天未使用的库 |
| `capacity` | 无引用库超过阈值时提示清理 |
| `manual` | 不自动清理 |

`td clean --strategy <名字>` 与 `td clean --unused-days <N>` 只对本次执行生效。`unused` 策略依据库变成无引用的时间（`unlinkedAt`）计时，没有该记录的旧数据不会被 `unused` 清理，详见 [CLI 文档](docs/CLI.md#clean---清理库)。

### 空间数据含义

- **实际占用**来自当前 Store 目录的磁盘测量。
- **登记容量**来自 StoreEntry 最近一次记录，可能与当前磁盘存在差异。
- **预计释放**在清理确认前按本次计划目标重新测量，包含同版本 `_shared`，且只计算一次。
- **项目依赖容量**按项目实际引用的平台和共享内容去重计算。
- **共享节省与下载容量**属于估算值；历史依据不足时显示容量未知。

`td check --json` 可以查看测量依据、结果质量和磁盘与登记容量差异。

当检查发现登记容量过期、目录缺失、重复共享登记或未登记平台时，运行
`td calibrate` 统一处理。命令会更新容量、移除失效登记并合并重复共享记录；
未登记平台只提供整体“暂不处理”或“删除无项目引用内容”两种选择，默认保留。
`td calibrate --dry-run` 完全只读，`td calibrate --yes` 使用默认保留策略并跳过确认。

## 工作原理

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│   项目 A                    Store                           │
│   └── 3rdparty/            └── opencv/abc123/              │
│       └── opencv/ ─────────────→ macOS/                    │
│                                  iOS/                       │
│   项目 B                         _shared/                   │
│   └── 3rdparty/                                            │
│       └── opencv/ ─────────────→ (同上)                    │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

- **Store**: 中央存储，库的实际文件存放处
- **平台目录**: 符号链接到 Store，节省空间
- **_shared**: 共享内容会展开到项目根；一级目录默认优先使用符号链接，普通文件保持复制

`sharedSymlinkFolders` 默认值为 `true`。如需排查构建工具对符号链接目录的兼容性，可通过 `td config set sharedSymlinkFolders false` 临时切回复制模式。

TanmiDock 会按 CodePac 配置规则解析 `repos`、`actions`、`vars`、平台分组、`name`、`source` 和 `dir`，并把主配置、可选配置、嵌套 action 配置同步到各自的 `.cache/<配置文件名>`。本地 Git 库优先通过 `.git/commit_hash` 判断 commit，和 CodePac 的完成标记保持一致。

`gitLightweightDownload` 默认值为 `true`。开启后下载阶段优先使用 Git 非完整拉取，只获取指定平台和必要共享内容，并在成功后保留 CodePac minisize 所需的 `commit_hash` 标记，可有效降低临时下载空间消耗。关闭该配置只表示不使用 TanmiDock 的 Git 非完整拉取；CodePac 自身默认也会倾向 minisize 下载。

`downloadTimeout` 控制单个库的 Git 或 CodePac 下载命令最长运行时间，默认 10 分钟。大库或慢速线路下载超时时，可用 `td config set downloadTimeout 30` 延长到 30 分钟，或用 `td config set downloadTimeout unlimited` 取消时限；不限时的下载可通过 Ctrl+C 中断。

## 常见问题

### Store 占用太大？

```bash
td clean                     # 清理无引用的库
td cache prune --dry-run     # 预览可回收的全部缓存
td config set cleanStrategy capacity
td config set unreferencedThreshold 5GB  # 设置阈值
```

### 切换分支后链接失效？

```bash
td link                      # 重新链接会自动修复
```

### 如何查看哪些库没被引用？

```bash
td projects --tree           # 树状显示库引用关系
```

### 如何迁移 Store 到其他磁盘？

```bash
td migrate /Volumes/Data/.tanmi-dock/store
```

迁移要求目标目录为空。复制先进入专用暂存目录，保留符号链接并更新指向旧 Store 内部的绝对链接；验证通过后才切换配置和项目链接。进程中断后，再次运行 `td migrate` 会根据迁移日志继续执行。

## 更多文档

- [CLI 完整文档](docs/CLI.md) - 所有命令的详细参数和示例
- [API 文档](docs/API.md) - 开发者接口文档

## 许可

MIT

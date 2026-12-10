# TanmiDock CLI 交互文档

本文档详细描述 TanmiDock 的所有 CLI 命令、参数、交互流程和输出示例。

## 目录

- [全局选项](#全局选项)
- [init - 初始化](#init---初始化)
- [link - 链接依赖](#link---链接依赖)
- [status - 查看状态](#status---查看状态)
- [projects - 项目列表](#projects---项目列表)
- [clean - 清理库](#clean---清理库)
- [cache prune - 一次性清理缓存](#cache-prune---一次性清理缓存)
- [calibrate - 空间校准](#calibrate---空间校准)
- [unlink - 取消链接](#unlink---取消链接)
- [config - 配置管理](#config---配置管理)
- [migrate - 迁移 Store](#migrate---迁移-store)
- [check - 健康检查](#check---健康检查)
- [退出码](#退出码)

---

## 全局选项

所有命令都支持以下全局选项：

```bash
tanmi-dock [command] [options]

选项:
  -v, --verbose    输出详细信息
  -V, --version    显示版本号
  -h, --help       显示帮助信息
```

---

## init - 初始化

首次使用前初始化 TanmiDock，设置 Store 存储路径。

### 语法

```bash
tanmi-dock init [options]
```

### 选项

| 选项 | 说明 |
|------|------|
| `--store-path <path>` | 直接指定存储路径（跳过交互） |
| `-y, --yes` | 使用默认设置 |

### 交互流程

#### 1. 完整交互模式

```bash
$ tanmi-dock init

╭─ TanmiDock 初始化 ─╮

磁盘空间:
  系统盘 (系统盘): 125.3 GB 可用
  Data (/Volumes/Data): 456.7 GB 可用

? 选择存储位置: (Use arrow keys)
❯ /Volumes/Data/.tanmi-dock/store (456.7 GB 可用) (推荐)
  ~/.tanmi-dock/store (125.3 GB 可用)
  自定义路径...

? 确认使用路径 '/Volumes/Data/.tanmi-dock/store'? (Y/n) y

[ok] 目录已创建: /Volumes/Data/.tanmi-dock/store
[ok] 配置已保存: ~/.tanmi-dock/config.json

────────────────────
[ok] 初始化完成
[hint] 运行 tanmi-dock link . 开始使用
```

#### 2. 使用默认设置

```bash
$ tanmi-dock init -y

╭─ TanmiDock 初始化 ─╮

[info] 使用默认路径: ~/.tanmi-dock/store
[ok] 目录已创建: ~/.tanmi-dock/store
[ok] 配置已保存: ~/.tanmi-dock/config.json

────────────────────
[ok] 初始化完成
[hint] 运行 tanmi-dock link . 开始使用
```

#### 3. 指定路径

```bash
$ tanmi-dock init --store-path ~/my-store

╭─ TanmiDock 初始化 ─╮

[ok] 目录已创建: ~/my-store
[ok] 配置已保存: ~/.tanmi-dock/config.json

────────────────────
[ok] 初始化完成
```

#### 4. 已初始化时

```bash
$ tanmi-dock init

[warn] TanmiDock 已初始化
[info] Store 路径: ~/.tanmi-dock/store
[hint] 使用 tanmi-dock config 查看或修改配置
```

---

## link - 链接依赖

解析项目的 `codepac-dep.json` 配置，将依赖库链接到中央 Store。

### 语法

```bash
tanmi-dock link [path] [options]
```

### 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `path` | 项目路径 | `.`（当前目录） |

### 选项

| 选项 | 说明 |
|------|------|
| `-p, --platform <platforms...>` | 指定平台，可多选 (`mac`/`ios`/`android`/`win`/`linux`/`wasm`/`ohos`) |
| `-y, --yes` | 跳过确认提示 |
| `--no-download` | 不自动下载缺失库 |
| `--dry-run` | 只显示将要执行的操作 |
| `--config <names...>` | 指定一个或多个可选配置名称，例如 `inner` |
| `--no-submodules` | 不检测 git submodule 依赖 |
| `--only <libs...>` | 只检查、下载、链接指定的库及其嵌套依赖，库名可多选或逗号分隔；其他库保持不变 |

### 只处理指定库（--only）

`--only` 只处理配置中直接声明的库（主项目、可选配置和 submodule 中的 `repos`）：

```bash
td link --only libPixCook
td link -y -p ios android --only libA,libB
```

- 只对选中的库做分类、下载、链接；其他库不下载、不修改，项目中的链接与本地内容不动（需要更新 `.cache` 配置快照时会只读核对它们，见下）。
- 选中库的嵌套依赖一并处理：配置目录位于选中库目录内的 action（如 `codepac install ... --configdir libPixPie`）会展开并链接，其他 action 跳过。嵌套依赖不能单独指定，指定时报错并提示其父库。
- 登记表增量更新：选中库及其目录内的依赖按本次结果更新（版本变化时旧版本的 `usedBy` 去掉该项目并记录 `unlinkedAt`）；其他依赖条目和引用原样保留，不重新核对磁盘；项目的平台列表取原值与本次平台的并集，可选配置与 submodule 选择保持原值。
- 项目 `.cache` 中的 CodePac 配置快照描述整份配置（项目里的 `checkValid.js` 等依赖校验靠它判断是否需要重新安装依赖），因此只在整份配置声明的依赖都已同步时更新：
  - 快照已与配置一致时不做任何事。
  - 否则在选中的库处理完后只读核对其余依赖（含未选中库的嵌套依赖）：项目登记中是声明的版本、磁盘上的链接确实指向 Store 中该版本、登记过的平台链接都还在，未选中库的嵌套配置快照也已同步，且依赖声明没有解析错误。全部满足并且选中的库本次都链接成功时更新快照。
  - 请求的平台对某个库全部已知不可用（`td unavailable` 手动标记或下载后自动记录，如只有 Windows 产物的库在 macOS 上）时，完整 `td link` 也会跳过它，这样的库没有链接不算未同步。
  - 有任何一项不满足时保持旧快照，并提示未同步的依赖和"请执行完整的 td link"；此时依赖校验仍会失败。核对不修改未选中的库，也不写它们的嵌套配置快照。
  - 核对不比较本次 `-p` 指定的平台是否都已链接到其余库。
  - `--dry-run` 不更新快照。
- 指定的库不在依赖声明中时以退出码 `2` 报错并列出可选库名。
- 可与 `--dry-run`、`--soft`/`--hard`、`--force`、`--no-download`、`-p`、`--config` 组合；`--soft all` 等布局参数只作用于本次处理的库。
- `--only` 接收多个值，项目路径请写在选项之前（`td link ~/proj --only libA`）或使用逗号分隔，避免路径被当作库名。

### 可选配置

`--config` 使用配置名称。配置文件 `codepac-dep-inner.json` 对应名称 `inner`，配置文件 `codepac-dep-testcase.json` 对应名称 `testcase`。

```bash
tanmi-dock link --config inner
tanmi-dock link --config inner testcase
```

### 支持的平台

| CLI 参数 | Store 目录名 | ASAN 变体 | 说明 |
|----------|-------------|-----------|------|
| `mac` | `macOS` | `macOS-asan` | macOS 桌面 |
| `ios` | `iOS` | `iOS-asan` | iOS 移动端 |
| `android` | `android` | `android-asan`, `android-hwasan` | Android 移动端 |
| `win` | `Win` | - | Windows 桌面 |
| `linux` | `ubuntu` | - | Linux/Ubuntu |
| `wasm` | `wasm` | - | WebAssembly |
| `ohos` | `ohos` | - | OpenHarmony |

### 依赖状态

| 状态 | 说明 | 操作 |
|------|------|------|
| `LINKED` | 已正确链接 | 跳过 |
| `RELINK` | 链接目标错误 | 重建链接 |
| `REPLACE` | 本地是目录，Store 已有 | 删除目录，创建链接 |
| `ABSORB` | 本地有目录，Store 没有 | 移入 Store，创建链接 |
| `MISSING` | 都没有 | 下载到 Store，创建链接 |
| `LINK_NEW` | Store 有，本地没有 | 创建链接 |

### 交互流程

#### 0. 平台选择（交互模式）

未指定 `-p` 参数时，会显示平台选择界面：

```bash
$ tanmi-dock link

? 请选择需要的平台: (Press <space> to select, <a> to toggle all)
❯ ◯ macOS
  ◯   └─ macOS-asan
  ◯ Win
  ◯ iOS
  ◯   └─ iOS-asan
  ◯ android
  ◯   └─ android-asan
  ◯   └─ android-hwasan
  ◯ ubuntu
  ◯ wasm
  ◯ ohos
  ──────────────
  ◯ [+] 自定义输入...

# 选择后继续执行链接
[info] 分析 /Users/dev/my-project
[info] 找到 5 个依赖，平台: macOS, iOS
```

#### 1. 基本链接（指定平台）

```bash
$ tanmi-dock link -p mac

[info] 分析 /Users/dev/my-project
[info] 找到 5 个依赖，平台: macOS

[ok] opencv (a1b2c3d) - 创建链接
[ok] boost (e4f5g6h) - 创建链接
[hint] ffmpeg (i7j8k9l) - 本地已有，移入 Store
[ok] zlib (m0n1o2p) - Store 已有，创建链接

────────────────────
[info] 完成: 链接 4 个库
[info] 本次节省: 1.2 GB
[info] Store 总计: 5.6 GB
```

#### 2. 有缺失库需要下载（多平台）

```bash
$ tanmi-dock link -p mac ios

[info] 分析 /Users/dev/my-project
[info] 找到 3 个依赖，平台: macOS, iOS

[info] 发现 2 个缺失库需要下载:
  - newlib (x1y2z3a)
  - otherlib (b4c5d6e)

? 是否下载以上 2 个库? (Y/n) y

[info] 开始并行下载 2 个库 × 2 个平台 (最多 3 个并发)...

[info] 下载 newlib [macOS, iOS]...
[info] 下载 otherlib [macOS, iOS]...
[ok] newlib (x1y2z3a) - 下载完成 [macOS, iOS]
[ok] otherlib (b4c5d6e) - 下载完成 [macOS, iOS]

[info] 下载完成: 2/2 个库

────────────────────
[info] 完成: 链接 3 个库
[info] Store 总计: 8.2 GB
```

> **注意**: 多平台下载时，每个库会下载所有选中的平台。如果某个平台不可用，会跳过并提示。

#### 3. Dry-run 模式

```bash
$ tanmi-dock link --dry-run

[info] 分析 /Users/dev/my-project
[info] 找到 5 个依赖，平台: macOS

[dry-run] 以下操作将被执行:

  [跳过] opencv (a1b2c3d) - 已链接
  [重建] boost (e4f5g6h) - 链接错误
  [替换] ffmpeg (i7j8k9l) - Store 已有
  [吸收] zlib (m0n1o2p) - 移入 Store
  [缺失] newlib (x1y2z3a) - 需要下载

────────────────────
[info] 统计: 跳过 1, 重建 1, 替换 1, 吸收 1, 缺失 1, 新建 0
[hint] 移除 --dry-run 选项以执行实际操作
```

#### 4. 跳过下载

```bash
$ tanmi-dock link --no-download

[info] 分析 /Users/dev/my-project
[info] 找到 3 个依赖，平台: macOS

[ok] opencv (a1b2c3d) - 创建链接
[warn] newlib (x1y2z3a) - 缺失 (跳过下载)

────────────────────
[info] 完成: 链接 1 个库
```

#### 5. 事务恢复

```bash
$ tanmi-dock link

[warn] 发现未完成的事务 (a1b2c3d4)
[info] 正在尝试回滚...
[ok] 事务回滚完成

[info] 分析 /Users/dev/my-project
...
```

#### 6. Git Submodule 支持

`td link` 自动检测项目中的 git submodule，如果子模块也包含 `codepac-dep.json`，会提示一并链接：

```bash
$ tanmi-dock link -p mac

? 选择要一并链接的子模块: (按 a 全选/全不选)
  ◉ InstantSDK (6 个库)

[info] 链接主项目...
[info] 链接子模块: InstantSDK

────────────────────
[info] 主项目: 40 个库
[info] InstantSDK: 6 个库
[info] 完成: 共链接 46 个库
```

**检测机制**：

- 读取项目根目录的 `.gitmodules` 文件（纯文本解析，不依赖 git 命令）
- 检查每个 submodule 路径下是否存在 `codepac-dep.json`
- 支持递归嵌套（子模块中的子模块，最深 5 层）

**各模式行为**：

| 模式 | 行为 |
|------|------|
| TTY 交互 | 显示 checkbox 选择界面，支持 `a` 全选 |
| `--yes` | 自动包含所有 submodule |
| `--no-submodules` | 跳过 submodule 检测 |
| 非 TTY 无 `--yes` | 报错，提示使用 `--yes` 或 `--no-submodules` |

**与其他命令的交互**：

- `td status`：自动检测并分组显示子模块依赖状态
- `td unlink`：自动还原所有链接（包括子模块的链接路径）

---

## status - 查看状态

显示当前项目的链接状态。

### 语法

```bash
tanmi-dock status [path] [options]
```

### 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `path` | 项目路径 | `.`（当前目录） |

### 选项

| 选项 | 说明 |
|------|------|
| `--json` | 输出 JSON 格式 |

### 交互流程

#### 1. 正常状态

```bash
$ tanmi-dock status

╭─ 项目: ~/my-project ─╮
最后链接: 2026-01-05 14:30
平台: macOS

依赖状态 (5 个):
  [ok] 已链接: 5
```

#### 2. 有问题的状态

```bash
$ tanmi-dock status

╭─ 项目: ~/my-project ─╮
最后链接: 2026-01-03 10:15
平台: macOS

依赖状态 (5 个):
  [ok] 已链接: 3
  [warn] 链接失效: 1
  [warn] 未链接: 1

链接失效的库:
  - boost (e4f5g6h)

未链接的库:
  - newlib (x1y2z3a) - 不存在

────────────────────
[hint] 运行 tanmi-dock link . 更新链接
```

#### 3. JSON 输出

```bash
$ tanmi-dock status --json

{
  "project": "/Users/dev/my-project",
  "lastLinked": "2026-01-05T06:30:00.000Z",
  "platform": "mac",
  "dependencies": {
    "total": 5,
    "linked": 3,
    "broken": 1,
    "unlinked": 1
  },
  "brokenList": ["boost (e4f5g6h)"],
  "unlinkedList": ["newlib (x1y2z3a) - 不存在"]
}
```

---

## projects - 项目列表

显示所有已跟踪的项目。

### 语法

```bash
tanmi-dock projects [options]
```

### 选项

| 选项 | 说明 |
|------|------|
| `--tree` | 树状展示库引用关系 |
| `--json` | JSON 格式输出 |

### 交互流程

#### 1. 列表视图

```bash
$ tanmi-dock projects

╭─ 已跟踪项目 (3 个): ─╮

  1. ~/project-a
     最后链接: 2026-01-05 14:30
     依赖: 5 个

  2. ~/project-b
     最后链接: 2026-01-04 09:15
     依赖: 3 个

  3. ~/old-project
     最后链接: 2025-12-20 16:45
     依赖: 2 个
     [warn] 路径不存在（项目可能已删除）
```

#### 2. 树状视图

```bash
$ tanmi-dock projects --tree

╭─ Store: 5.6 GB (8 个库) ─╮

├── opencv (a1b2c3d) - 1.2 GB
│   ├── ~/project-a
│   └── ~/project-b
├── boost (e4f5g6h) - 800.5 MB
│   └── ~/project-a
├── ffmpeg (i7j8k9l) - 2.1 GB
│   └── ~/project-b
└── [warn] zlib (m0n1o2p) - 50.3 MB
    (无项目引用)
```

#### 3. 无项目时

```bash
$ tanmi-dock projects

[info] 暂无已跟踪的项目

[info] 使用 tanmi-dock link <path> 链接项目
```

---

## clean - 清理库

清理无引用的库，释放磁盘空间。

### 语法

```bash
tanmi-dock clean [options]
```

### 选项

| 选项 | 说明 |
|------|------|
| `--dry-run` | 只显示将要清理的内容 |
| `--force` | 跳过确认提示 |
| `--strategy <name>` | 本次使用的清理策略：`unreferenced` / `unused` / `capacity` / `manual`，不修改配置 |
| `--unused-days <N>` | 本次按"无引用超过 N 天"清理（正整数），隐含 `unused` 策略，不修改配置 |
| `--json` | 以 JSON 输出计划或结果，需配合 `--dry-run` 或 `--force`；不能用于 `manual` 策略 |

未指定 `--strategy` 与 `--unused-days` 时使用配置中的 `cleanStrategy` 与 `unusedDays`。`--unused-days` 只能单独使用或与 `--strategy unused` 一起使用。

### unused 策略与 unlinkedAt

`unused` 策略按 StoreEntry 的 `unlinkedAt`（最后一个项目引用被移除的时间）计时：`unlink`、`unlink --release`、`link` 更换版本和 `clean` 清理失效项目时会记录该时间，重新被引用时清除。

没有 `unlinkedAt` 的无引用条目（早期版本写入的数据）无法判断无引用时长，`unused` 策略不会清理它们，文本输出会单独列出，JSON 输出放在 `unknownUnlinkedAt` 中。需要清理这些条目时使用 `td clean --strategy unreferenced`。

### 交互流程

#### 1. 正常清理

```bash
$ tanmi-dock clean

[info] 扫描 Store...
[info] 清理了 1 个无效项目记录

╭─ 将清理 (unreferenced 策略): ─╮
  - zlib/m0n1o2p (完整版本) (50.3 MB)
  - oldlib/q3r4s5t (完整版本) (120.8 MB)

[info] 预计释放: 171.1 MB

? 确认执行计划 a1b2c3d4 的 2 项清理 (171.1 MB)? (y/N) y

────────────────────
[info] 正在执行清理计划 a1b2c3d4...

[ok] 清理完成: 删除 2 项，释放 171.1 MB
```

#### 2. Dry-run 模式

```bash
$ tanmi-dock clean --dry-run

[info] 扫描 Store...

╭─ 将清理 (unreferenced 策略): ─╮
  - zlib/m0n1o2p (完整版本) (50.3 MB)

[info] 预计释放: 50.3 MB

[hint] 运行 tanmi-dock clean 执行清理
```

#### 3. 无需清理

```bash
$ tanmi-dock clean

[info] 扫描 Store...
[ok] 没有需要清理的库
```

#### 4. 单次指定天数

```bash
$ tanmi-dock clean --unused-days 14 --dry-run

[info] 扫描 Store...

[info] 无引用但尚未达到清理条件的库 (1 个):
[hint]   - boost/e4f5g6h/macOS - 还剩 9 天

[info] 无引用但缺少无引用时间记录的库 (1 个)，unused 策略不会清理:
[hint]   - zlib/m0n1o2p/macOS
[hint] 需要清理时可运行: td clean --strategy unreferenced

╭─ 将清理 (unused (超过 14 天) 策略): ─╮
  - oldlib/q3r4s5t (完整版本) (120.8 MB)

[info] 预计释放: 120.8 MB

[hint] 运行 tanmi-dock clean 执行清理
```

#### 5. JSON 输出

```bash
$ tanmi-dock clean --unused-days 14 --dry-run --json
{
  "command": "clean",
  "dryRun": true,
  "strategy": "unused",
  "strategySource": "cli",
  "unusedDays": 14,
  "unusedDaysSource": "cli",
  "staleProjects": 0,
  "pending": [
    {
      "libName": "boost",
      "commit": "e4f5g6h...",
      "platform": "macOS",
      "storeKey": "boost:e4f5g6h...:macOS",
      "registeredBytes": 838860800,
      "unlinkedAt": 1763337600000,
      "daysLeft": 9
    }
  ],
  "unknownUnlinkedAt": [
    {
      "libName": "zlib",
      "commit": "m0n1o2p...",
      "platform": "macOS",
      "storeKey": "zlib:m0n1o2p...:macOS",
      "registeredBytes": 52743372
    }
  ],
  "status": "planned",
  "plan": {
    "id": "a1b2c3d4",
    "reason": "unused",
    "expectedRelease": { "bytes": 126667571, "quality": "exact", "basis": "recorded" },
    "groups": [
      {
        "libName": "oldlib",
        "commit": "q3r4s5t...",
        "deleteKind": "commit",
        "storeKeys": ["oldlib:q3r4s5t...:macOS", "oldlib:q3r4s5t...:_shared"],
        "expectedRelease": { "bytes": 126667571, "quality": "exact", "basis": "recorded" }
      }
    ],
    "warnings": []
  },
  "result": null
}
```

字段说明：

- `status`：`planned`（dry-run 计划）、`nothing-to-clean`（没有符合策略的目标，`plan` 为 `null`）、`no-safe-target`（目标都被安全检查排除，原因见 `plan.warnings`）、`completed` / `partial`（`--force` 执行结果，详情见 `result`）
- `strategySource` / `unusedDaysSource`：`cli` 表示来自本次参数，`config` 表示来自配置文件；`unusedDays`、`pending`、`unknownUnlinkedAt` 只在 `unused` 策略下输出
- `staleProjects`：dry-run 时为将清理的失效项目记录数，执行时为已清理数；执行时另有 `staleReferences`
- `plan.groups[].deleteKind`：`commit` 整个版本、`platform` 单个平台、`shared` 共享目录、`registry-only` 仅登记记录
- `result`：`status`、`released`、`succeeded[]`（含 `removedStoreKeys`）、`failed[]`（含 `message`）
- 错误信息写入标准错误，退出码见[退出码](#退出码)；参数组合错误返回 `2`

---

## cache prune - 一次性清理缓存

一次性回收所有可以安全删除的缓存内容，不受 `cleanStrategy` 影响。

### 语法

```bash
tanmi-dock cache prune [options]
```

### 选项

| 选项 | 说明 |
|------|------|
| `--dry-run` | 只显示将要清理的内容，不写入 Registry 与 Store |
| `--force` | 跳过确认；非交互环境不加 `--force` 时停止 |
| `--json` | 以 JSON 输出计划或结果，需配合 `--dry-run` 或 `--force` |

### 清理范围

1. 项目引用核对：项目目录已删除（`removedProjects`）、依赖全部失效（`abandonedProjects`）或部分依赖失效（`prunedProjects`）时移除对应登记与引用，并移除失效引用；无法确认的项目与依赖保留。
2. Store 中未登记的版本目录（`unregistered.commits`）与已登记版本中未登记的平台目录（`unregistered.platforms`），被项目链接引用的平台目录保留。
3. 所有无项目引用的库（`unreferenced`），不论无引用多久、有没有 `unlinkedAt`。
4. `td link --force` 留在 `~/.tanmi-dock/backups` 下、按 td 命名规则生成的本地修改备份（`backups`）。

不处理：项目内失效链接、Store 内容损坏、空间登记校准、无法识别的条目、未知完整性版本（使用 `td check`）。

### JSON 输出

```bash
$ tanmi-dock cache prune --dry-run --json
{
  "command": "cache prune",
  "dryRun": true,
  "status": "planned",
  "recoveredCleanupGroups": 0,
  "plan": {
    "references": {
      "removedProjects": [{ "hash": "1a2b3c4d5e6f", "path": "/Users/dev/old-project" }],
      "abandonedProjects": [],
      "prunedProjects": [
        {
          "hash": "85ea140a28dd",
          "path": "/Users/dev/my-project",
          "dependencies": [
            { "libName": "boost", "commit": "e4f5g6h...", "linkedPath": "3rdparty/boost", "state": "missing" }
          ]
        }
      ],
      "uncertainProjects": [],
      "uncertainDependencyCount": 0,
      "staleReferenceCount": 2
    },
    "unregistered": {
      "commits": { "id": "...", "reason": "repair", "expectedRelease": { "bytes": 1048576, "quality": "exact", "basis": "allocated" }, "groups": [ ... ], "warnings": [] },
      "platforms": { "id": "...", "reason": "repair", "expectedRelease": { ... }, "groups": [], "warnings": [] },
      "protectedPlatformCount": 0
    },
    "unreferenced": { "id": "...", "reason": "unreferenced", "expectedRelease": { ... }, "groups": [ ... ], "warnings": [] },
    "backups": {
      "root": "/Users/dev/.tanmi-dock/backups",
      "targets": [{ "name": "2026-11-18T01-02-03-004Z-ab12cd34", "path": "...", "bytes": 4096 }],
      "ignored": [],
      "expectedRelease": { "bytes": 4096, "quality": "exact", "basis": "allocated" }
    },
    "protectedIntegrityCommits": 0,
    "unknownContentCommits": 0,
    "expectedRelease": { "bytes": 2101248, "quality": "exact", "basis": "allocated" }
  },
  "result": null
}
```

- `status`：`planned`（dry-run）、`nothing-to-prune`（没有可清理内容）、`completed`、`partial`（有步骤失败，退出码 `1`）
- `unregistered.commits`、`unregistered.platforms`、`unreferenced` 与 `clean --json` 的 `plan` 结构相同
- `--force --json` 时 `result` 为 `{registrySaved, unregisteredCommits, unregisteredPlatforms, unreferenced, backups: {removed, failed}, stoppedAt, released}`，其中三个 Store 步骤与 `clean --json` 的 `result` 结构相同，未执行的步骤为 `null`
- `--json` 未配合 `--dry-run` 或 `--force` 时返回退出码 `2`

### clean、cache prune 与 unlink --release 的分工

| 命令 | 作用对象 | 删除范围 | 典型用途 |
|------|----------|----------|----------|
| `td unlink --release` | 单个项目 | 只删项目内可重建的链接与受管副本，不删 Store；注销引用并记录 `unlinkedAt` | 工作区暂时不用依赖，以后还会 `td link` |
| `td clean --unused-days N` | Store | 无引用超过 N 天的库；缺少 `unlinkedAt` 的条目不处理（列在 `unknownUnlinkedAt`） | 按时间保留近期可能复用的库 |
| `td clean --strategy unreferenced` | Store | 全部无引用的库，含 `unknownUnlinkedAt` 中的条目 | 回收所有无引用的库 |
| `td cache prune` | 项目登记、Store、备份 | 失效登记与引用、未登记内容、全部无引用的库、`td link --force` 备份 | 一次性彻底回收 |

- 范围关系：`clean --unused-days N` ⊆ `clean --strategy unreferenced` 的库范围 ⊆ `cache prune` 的无引用库范围。`cache prune` 不看 `unlinkedAt`，`unknownUnlinkedAt` 中的条目也会被删除。
- `unlink --release` 后被释放的库立即成为无引用，下一次 `cache prune` 或 `clean --strategy unreferenced` 会删除它们；需要保留一段时间再清理时用 `clean --unused-days`。
- `unlink --release` 的删除通过项目事务完成：路径先改名为项目内 `.<名称>.tanmi-dock-<事务>-<序号>-path-backup`，提交后立即删除。这些事务备份不在 `~/.tanmi-dock/backups` 中，`cache prune` 不会把它们当作本地修改备份；命令中断时由下一次写命令按事务日志恢复。
- 所有命令都只删除无引用的库；被项目引用的内容只能通过 `unlink`、`reset` 等命令先解除引用。

---

## calibrate - 空间校准

根据 Store 当前实际内容修正空间登记数据。该命令负责更新变化的容量、移除目录已缺失的 Store 登记、合并重复的 `general` 与 `_shared` 共享记录。项目依赖记录始终保留，后续 `td link` 可以重新下载缺失内容。

### 语法

```bash
tanmi-dock calibrate [options]
```

### 选项

| 选项 | 说明 |
|------|------|
| `--dry-run` | 完全只读地检查并显示校准摘要 |
| `--yes` | 使用默认选项并跳过最终确认；未登记平台默认保留 |

### 未登记平台处理

交互界面按整体提供两个选项：

- `暂不处理`：保留全部未登记平台，默认选项。
- `删除无项目引用的内容`：删除能够确认没有项目依赖或符号链接引用的平台；存在引用或无法确认引用状态的平台继续保留。

界面只显示数量和总容量。库名、版本、项目引用来源和保护原因只在 `-v` 详细日志中输出。删除仍由统一清理执行器完成，并在执行前重新检查目录、容量和引用状态。

```bash
$ tanmi-dock calibrate

[info] 扫描 Store 并核对登记数据...

空间校准检查:
  登记容量变化  50 项，合计 +3.2 GB
  目录缺失      4 项，登记容量 29.2 MB
  重复共享登记  3 项
  未登记平台    7 项，合计 3.0 GB
  引用保护      2 项
  系统文件      7 项，将忽略并保留

未登记平台处理: 暂不处理
```

`--dry-run` 不获取写锁，不执行配置或 Registry 迁移，不恢复清理日志，也不保存任何文件。

---

## unlink - 取消链接

取消项目的链接，将符号链接还原为普通目录；`--release` 只释放链接与引用，不复制内容。

### 语法

```bash
tanmi-dock unlink [path] [options]
```

### 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `path` | 项目路径 | `.`（当前目录） |

### 选项

| 选项 | 说明 |
|------|------|
| `--remove` | 同时从 Store 删除无其他引用的库 |
| `--release` | 释放模式：只删除项目中 td 生成的链接与受管副本并注销引用，不复制内容；不能与 `--remove` 同时使用 |
| `--dry-run` | 只显示 `--release` 将要执行的操作，不获取写锁、不写任何文件 |
| `--json` | 以 JSON 输出 `--release` 的计划或结果 |

### 释放模式（--release）

默认的 `unlink` 会把链接复制还原为普通目录，用于让项目脱离 td。`--release` 用于"这个工作区暂时不需要依赖了，但以后还会 `td link`"：

- 删除项目中可由 `td link` 重建的依赖路径：指向 Store 的符号链接、平台库目录（平台链接与 `_shared` 共享项）、带物化标记且内容与 Store 一致的 General 受管副本。CodePac 在项目内维护的可变缓存目录（`.cache`）随所在依赖一起删除，在输出的 `rebuildablePaths` 中列出。
- 删除通过项目事务把路径移动到同目录备份、提交后再删除备份，全程不复制项目或 Store 内容。
- 依赖路径中有任何无法确认可重建的内容时（文件与 Store 不一致、Store 中没有的文件、指向 Store 外的链接、`.git` commit 不一致），整个依赖保留不动并报告第一处差异。嵌套依赖被保留时，所在的父依赖也一并保留；父依赖被保留时其中的嵌套依赖同样保留。
- 父依赖目录内指向 Store 的链接（例如旧版 td 把父库的 `dependencies` 整体链接到 Store）中的嵌套依赖，项目里没有它们的内容，随父依赖一起删除并注销；链接已悬空时同样处理。
- Store 中已没有该依赖版本的内容（版本目录被删除）时，项目中的普通文件无从核对，依赖保留，原因写明版本缺失；在项目中执行 `td link` 重新下载后可再释放。
- 全部依赖都释放（或路径已不存在）时移除项目登记；各 StoreEntry 的 `usedBy` 去掉该项目，变成无引用的条目记录 `unlinkedAt`，开始按 `unused` 策略计时。
- 有依赖被保留时项目登记保留，只保留这些依赖及其嵌套隐式引用，其余引用照常注销；此时退出码为 `1`，JSON 中 `status` 为 `partial`。处理掉本地修改后可再次执行 `--release`。
- 之后对该项目执行 `td link` 会重新创建链接与副本；Store 中的内容已被 `td clean` 删除时按常规流程重新下载。

### 交互流程

#### 1. 基本取消链接

```bash
$ tanmi-dock unlink

[info] 取消链接: ~/my-project

[ok] opencv (a1b2c3d) - 已还原
[ok] boost (e4f5g6h) - 已还原
[ok] ffmpeg (i7j8k9l) - 已还原

────────────────────
[ok] 完成: 还原 3 个链接
```

#### 2. 同时删除无引用库

```bash
$ tanmi-dock unlink --remove

[info] 取消链接: ~/my-project

[ok] opencv (a1b2c3d) - 已还原
[ok] boost (e4f5g6h) - 已还原
[hint] boost (e4f5g6h) - 已从 Store 删除

────────────────────
[ok] 完成: 还原 2 个链接
[info] 从 Store 删除 1 个库
```

#### 3. 释放链接

```bash
$ tanmi-dock unlink --release ~/my-project

[info] 释放链接: ~/my-project

[ok] opencv (a1b2c3d) - 已删除 3rdparty/opencv
[ok] eigen (9df21dc) - 已删除 3rdparty/eigen
[warn] boost (e4f5g6h) - 已跳过: 文件内容与 Store 不一致: 3rdparty/boost/include/config.hpp

────────────────────
[ok] 完成: 删除 2 个路径，注销 3 个 Store 引用（2 个变为无引用）
[warn] 1 个依赖含本地修改或非 td 管理内容，已保留；项目登记与这些依赖的引用保持不变
[hint] 之后运行 td link 可重新链接该项目
```

#### 4. 释放计划（JSON）

```bash
$ tanmi-dock unlink --release --dry-run --json ~/my-project
{
  "command": "unlink --release",
  "dryRun": true,
  "status": "planned",
  "project": "/Users/dev/my-project",
  "projectHash": "85ea140a28dd",
  "projectRegistration": "removed",
  "summary": {
    "dependencies": 3,
    "release": 2,
    "missing": 1,
    "skip": 0,
    "removedPaths": 1,
    "releasedStoreKeys": 4,
    "retainedStoreKeys": 0,
    "unreferencedStoreKeys": 1
  },
  "removedPaths": ["3rdparty/libPixPie"],
  "dependencies": [
    {
      "libName": "libPixPie",
      "commit": "a9f5faa...",
      "platforms": ["macOS"],
      "path": "3rdparty/libPixPie",
      "action": "release",
      "layout": "directory",
      "rebuildablePaths": ["3rdparty/libPixPie/dependencies/.cache"]
    },
    {
      "libName": "eigen",
      "commit": "9df21dc...",
      "platforms": ["general"],
      "path": "3rdparty/libPixPie/dependencies/eigen",
      "action": "release",
      "layout": "directory",
      "rebuildablePaths": []
    },
    {
      "libName": "glew",
      "commit": "b261c7f...",
      "platforms": ["macOS"],
      "path": "3rdparty/libPixPie/dependencies/glew",
      "action": "missing",
      "layout": "missing",
      "rebuildablePaths": []
    }
  ],
  "storeReferences": {
    "released": ["eigen:9df21dc...:general", "libPixPie:a9f5faa...:_shared", "libPixPie:a9f5faa...:macOS", "glew:b261c7f...:macOS"],
    "retained": [],
    "unreferenced": ["eigen:9df21dc...:general"]
  }
}
```

字段说明：

- `status`：`planned`（dry-run）、`completed`（全部释放）、`partial`（有依赖被保留，退出码 `1`）
- `projectRegistration`：`removed` 移除项目登记；`retained` 因有依赖被保留而保留登记
- `removedPaths`：实际删除的最外层路径（相对项目根目录）；嵌套依赖随父路径一起删除，不重复列出
- `dependencies[].action`：`release` 删除、`missing` 项目路径已不存在（或位于父依赖的 Store 链接内）只注销引用、`skip` 保留；`skip` 时 `reason` 写明第一处差异
- `dependencies[].layout`：`store-link` 指向 Store 的链接、`directory` 实体目录（平台库目录或 General 受管副本）、`missing`、`other`
- `storeReferences`：`released` 将从 `usedBy` 移除该项目的 Store key，`retained` 继续保留的 Store key（被保留依赖或未知完整性版本），`unreferenced` 释放后不再有任何项目引用、会记录 `unlinkedAt` 的 Store key

---

## config - 配置管理

查看或修改配置。

### 语法

```bash
tanmi-dock config                  # 显示所有配置
tanmi-dock config get <key>        # 获取配置项
tanmi-dock config set <key> <value> # 设置配置项
```

### 配置项

| 配置项 | 类型 | 说明 | 可修改 |
|--------|------|------|--------|
| `version` | string | 配置版本 | 否 |
| `storePath` | string | Store 路径 | 是 |
| `cleanStrategy` | string | 清理策略 | 是 |
| `unusedDays` | number | 未使用天数阈值 | 是 |
| `unreferencedThreshold` | string | 无引用容量阈值，格式如 `10GB` | 是 |
| `maxStoreSize` | number | 最大存储大小，保留旧配置兼容 | 是 |
| `autoDownload` | boolean | 自动下载 | 是 |
| `gitLightweightDownload` | boolean | Git 非完整拉取，可有效降低空间消耗 | 是 |
| `downloadTimeout` | number | 单个库下载时限（分钟），设置时可填 `unlimited` 表示不限时，保存为 `0`；默认 `10` | 是 |
| `sharedSymlinkFolders` | boolean | `_shared` 一级目录是否优先使用符号链接 | 是 |
| `concurrency` | number | 并发下载数 | 是 |
| `logLevel` | string | 日志级别 | 是 |
| `proxy` | object | HTTP/HTTPS 代理配置 | 是 |
| `unverifiedLocalStrategy` | string | 本地库无法验证 commit 时的处理策略 | 是 |

`sharedSymlinkFolders` 控制 `_shared` 一级目录的默认处理方式：
- 开启时，一级目录优先使用符号链接，普通文件继续复制
- 关闭时，`_shared` 内容统一复制到项目目录
- 主要用于排查构建工具对符号链接目录的兼容性问题

### cleanStrategy 值

- `unreferenced` - 清理无引用的库（默认）
- `unused` - 长期未使用时清理
- `capacity` - 占用空间超限时清理
- `manual` - 手动清理

### 交互流程

#### 1. 显示所有配置

```bash
$ tanmi-dock config

╭─ TanmiDock 配置: ─╮

  version: 1.2.0
  initialized: true
  storePath: ~/.tanmi-dock/store
  cleanStrategy: unreferenced
  unusedDays: 30
  autoDownload: true
  Git 轻量下载: 是
  共享目录符号链接: 是

配置文件: ~/.tanmi-dock/config.json
```

#### 2. 获取单个配置

```bash
$ tanmi-dock config get sharedSymlinkFolders

true
```

#### 3. 设置配置

```bash
$ tanmi-dock config set sharedSymlinkFolders false

[ok] 配置已更新: sharedSymlinkFolders = false
```

```bash
$ tanmi-dock config set gitLightweightDownload false

[ok] 配置已更新: gitLightweightDownload = false
```

```bash
$ tanmi-dock config set downloadTimeout unlimited

[ok] 配置已更新: downloadTimeout = unlimited
```

#### 4. 无效配置项

```bash
$ tanmi-dock config get invalidKey

[err] 无效的配置项: invalidKey
[info] 有效的配置项: version, initialized, storePath, cleanStrategy, unusedDays, unreferencedThreshold, maxStoreSize, autoDownload, gitLightweightDownload, downloadTimeout, sharedSymlinkFolders, concurrency, logLevel, proxy, unverifiedLocalStrategy
```

---

## migrate - 迁移 Store

将 Store 迁移到新位置。

### 语法

```bash
tanmi-dock migrate <new-path> [options]
```

### 参数

| 参数 | 说明 |
|------|------|
| `new-path` | 新的存储路径 |

### 选项

| 选项 | 说明 |
|------|------|
| `--force` | 跳过确认提示 |
| `--keep-old` | 保留旧目录（默认删除） |

### 交互流程

#### 1. 预览迁移

```bash
$ tanmi-dock migrate /Volumes/Data/.tanmi-dock/store

╭─ 迁移 Store ─╮

[info] 当前位置: ~/.tanmi-dock/store (实际占用 5.6 GB, 8 个库)
[info] 目标位置: /Volumes/Data/.tanmi-dock/store
[info] 预计复制: 5.8 GB (保留符号链接)

检查:
  [ok] 目标路径可写
  [ok] 目标空间充足 (456.7 GB 可用)
  [info] 3 个项目的符号链接需要更新

[warn] 使用 --force 选项确认迁移
```

#### 2. 执行迁移

```bash
$ tanmi-dock migrate /Volumes/Data/.tanmi-dock/store --force

╭─ 迁移 Store ─╮

[info] 当前位置: ~/.tanmi-dock/store (实际占用 5.6 GB, 8 个库)
[info] 目标位置: /Volumes/Data/.tanmi-dock/store
[info] 预计复制: 5.8 GB (保留符号链接)

检查:
  [ok] 目标路径可写
  [ok] 目标空间充足 (456.7 GB 可用)
  [info] 3 个项目的符号链接需要更新

────────────────────
[1/3] 复制文件到迁移暂存目录...
[████████████████████████████████████████] 100% | 5.6 GB / 5.6 GB

[2/3] 更新符号链接...
  [ok] ~/project-a (5 个链接)
  [ok] ~/project-b (3 个链接)
  [ok] ~/project-c (2 个链接)

[3/3] 清理旧目录...
  [ok] 已删除 ~/.tanmi-dock/store

[ok] 迁移完成
```

目标目录必须为空。迁移先复制到同磁盘的专用暂存目录，保留相对符号链接与指向 Store 外部的绝对链接；指向旧 Store 内部的绝对链接会更新到新 Store。复制验证通过后，暂存目录才会提升为目标 Store，再依次切换配置和项目链接。

每个阶段都会写入原子迁移日志。进程中断后，再次运行 `migrate` 会清理专用暂存副本并重新复制，或从配置切换、项目链接更新、旧目录清理阶段继续。检测到目标目录含有非本次迁移内容时会停止并保留现场。

#### 3. 保留旧目录

```bash
$ tanmi-dock migrate /new/path --force --keep-old

...
[3/3] 保留旧目录

[ok] 迁移完成
```

---

## check - 健康检查

合并环境诊断、数据一致性验证和修复能力。

### 语法

```bash
tanmi-dock check [options]
```

### 选项

| 选项 | 说明 |
|------|------|
| `--json` | 输出 JSON 格式 |
| `--fix` | 直接修复所有可修复问题 |
| `--dry-run` | 只显示问题，不执行修复 |
| `--force` | 跳过确认 |
| `--integrity` | 校验 Store 文件完整性 |

### 检测项目

| 项目 | 说明 |
|------|------|
| codepac | 检查 CodePac 命令、Git 版本、Git LFS、`codepac --version` |
| 配置文件 | 检查配置是否存在 |
| Store目录 | 检查 Store 目录是否可访问 |
| 磁盘空间 | 检查可用空间是否充足 |
| 项目记录 | 检查 Registry 中登记项目是否仍存在 |
| 符号链接 | 检查项目依赖链接是否悬挂 |
| 孤立库 | 检查 Store 中未登记的库 |
| 缺失库 | 检查项目依赖对应 Store 内容是否缺失 |
| 引用关系 | 检查 Store 与项目引用是否一致 |
| Store 完整性 | 在 `--integrity` 下校验 v2 SHA-256 内容身份；历史 v1 记录提示在后续允许下载的 `td link` 中更新 |

完整性 v2 的内容身份覆盖目录、普通文件、符号链接、相对路径及字段长度。`size` 记录文件系统空间占用快照，用于容量统计，不参与内容身份匹配。当前客户端遇到无法识别的完整性版本时，会保留该库版本的全部平台、共享内容和登记信息；只有明确确认的 `td reset` 可以删除。

### 交互流程

#### 1. 正常状态

```bash
$ tanmi-dock check

TanmiDock 健康检查

环境状态
────────────────────
[✓] codepac    Version 2.0.56
[✓] 配置文件      已初始化
[✓] Store 目录    ~/.tanmi-dock/store
[✓] 磁盘空间      125.3 GB 可用

数据一致性
────────────────────
[✓] 项目记录      完整
[✓] 符号链接      完整
[✓] 孤立库       无
[✓] 缺失库       无
[✓] 引用关系      一致
[✓] Store 完整性  完整

[ok] 系统健康，无问题
```

#### 2. 有问题

```bash
$ tanmi-dock check

TanmiDock 健康检查

环境状态
────────────────────
[✗] codepac    Git 版本不足(2.21.0 < 2.22.0)；Git LFS 不可用
  - Git: Git 版本需不低于 2.22.0，当前 2.21.0
  - Git LFS: Git LFS 不可用
[✓] 配置文件      已初始化
[✓] Store 目录    ~/.tanmi-dock/store
[!] 磁盘空间      3.2 GB 可用 (建议 > 5GB)

数据一致性
────────────────────
[✓] 项目记录      完整
[✓] 符号链接      完整
[✓] 孤立库       无
[!] 缺失库       1 个 (需 td link 下载)
[✓] 引用关系      一致
[✓] Store 完整性  完整

[warn] 发现问题: 1 个环境错误, 1 个警告, 1 个数据问题
```

#### 3. JSON 输出

```bash
$ tanmi-dock check --json

{
  "environment": {
    "codepac": {
      "ok": true,
      "message": "Version 2.0.56",
      "details": {
        "codepacCommand": { "ok": true },
        "git": { "ok": true, "version": "2.40.0", "minimumVersion": "2.22.0" },
        "gitLfs": { "ok": true },
        "codepacVersion": { "ok": true, "version": "Version 2.0.56" }
      }
    }
  },
  "integrity": {
    "invalidProjects": [],
    "danglingLinks": [],
    "orphanLibraries": [],
    "missingLibraries": [],
    "staleReferences": [],
    "corruptedStores": []
  },
  "summary": { "envErrors": 0, "envWarnings": 0, "integrityIssues": 0, "reclaimableSize": 0 }
}
```

### 修复操作

| 问题类型 | 修复操作 |
|----------|----------|
| 过期项目 | 从 Registry 中清理 |
| 悬挂链接 | 移除符号链接，更新项目依赖 |
| 孤立库 | 删除无引用 Store 内容 |
| 失效引用 | 从 StoreEntry 中移除失效项目引用 |
| 损坏 Store | 删除损坏平台目录或整个损坏 commit 缓存 |

#### 4. Dry-run 模式

```bash
$ tanmi-dock check --dry-run

[warn] 发现问题: 2 个数据问题
[hint] 运行 td check --fix 修复问题
```

#### 5. 执行修复

```bash
$ tanmi-dock check --fix

────────────────────
[info] 正在修复...

[ok] 清理过期项目: ~/deleted-project
[ok] 移除悬挂链接: ~/project-a/3rdparty/oldlib
[ok] 清理孤立库: orphanlib/a1b2c3d

────────────────────
[ok] 修复完成: 3 个问题已解决
```

#### 6. 无问题

```bash
$ tanmi-dock check

[ok] 系统健康，无问题
```

---

## 退出码

TanmiDock 使用标准化退出码，便于脚本集成。

### 标准退出码

| 码 | 名称 | 说明 |
|----|------|------|
| 0 | SUCCESS | 成功 |
| 1 | GENERAL_ERROR | 一般错误 |
| 2 | MISUSE | 命令行参数错误 |

### 自定义退出码

| 码 | 名称 | 说明 |
|----|------|------|
| 10 | NOT_INITIALIZED | 未初始化 |
| 11 | LOCK_HELD | 锁被占用（另一个命令正在执行） |

### BSD sysexits.h 兼容

| 码 | 名称 | 说明 |
|----|------|------|
| 65 | DATAERR | 数据格式错误 |
| 66 | NOINPUT | 输入文件/路径不存在 |
| 74 | IOERR | IO 错误（如磁盘空间不足） |
| 77 | NOPERM | 权限不足 |
| 78 | CONFIG | 配置错误 |

### 信号退出码

| 码 | 名称 | 说明 |
|----|------|------|
| 130 | INTERRUPTED | 被 SIGINT (Ctrl+C) 中断 |
| 143 | TERMINATED | 被 SIGTERM 终止 |

### 脚本示例

```bash
#!/bin/bash

tanmi-dock link .
exit_code=$?

case $exit_code in
  0)   echo "链接成功" ;;
  10)  echo "请先运行 tanmi-dock init" ;;
  11)  echo "另一个命令正在执行，请稍后重试" ;;
  66)  echo "项目路径不存在" ;;
  74)  echo "磁盘空间不足" ;;
  130) echo "操作被用户取消" ;;
  *)   echo "发生错误: $exit_code" ;;
esac
```

---

## 信号处理

收到 SIGINT（Ctrl+C）或 SIGTERM（例如其他工具取消命令）时，TanmiDock 终止外部下载进程、删除本进程留在系统临时目录中的下载半成品、释放全局锁后退出，退出码分别为 `130`、`143`。

```bash
$ tanmi-dock link
[info] 下载 large-lib...
^C
[info] 收到 SIGINT 信号，正在停止当前命令...
[info] 正在终止外部下载进程，随后保留事务日志供下一次命令恢复
```

退出时不会就地回滚，未完成的项目事务日志保留在 `~/.tanmi-dock/transactions`：

- 下一次写命令（`link`、`unlink`、`clean`、`cache prune` 等）开始前会按日志逆序回滚该事务：还原改名备份的项目路径、删除本次新建的路径、恢复 Registry 文件快照，然后再执行本次命令。
- 回滚完成前，只读命令（`status`、`clean --dry-run`、`check`）会提示先运行 `td link` 完成恢复。
- 已经导入 Store 的下载内容不随项目事务回滚，登记为无引用（带 `unlinkedAt`），下次链接直接复用。
- 进程被强制结束（SIGKILL）时同样依赖下次恢复；下载临时目录不会被删除，全局锁 30 秒后过期。

---

## 全局锁

TanmiDock 使用全局锁防止并发执行冲突。

```bash
# 终端 1
$ tanmi-dock link
[info] 下载中...

# 终端 2（同时执行）
$ tanmi-dock link
[err] 另一个 tanmi-dock 命令正在执行，请稍后重试
```

锁会在命令完成或异常退出后自动释放。如果进程异常退出，锁会在 30 秒后自动过期。

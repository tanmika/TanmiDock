# 统一嵌套依赖处理流程

## 核心原则

**每个库，无论是顶级还是嵌套，都走同一条生命周期，使用同一套函数：**

```
配置驱动(commit/url/branch) → 状态分类 → Store检查 → 本地验证 → 获取 → 链接 → 注册
```

---

## 一、当前问题：三套重复逻辑

### 重复 1：Commit 检测

**同一个操作（从本地目录读取 commit hash），写了两套代码：**

| 位置 | 代码 | 能力 |
|------|------|------|
| `git.ts:62-93` verifyLocalCommit | commit_hash 文件 → git rev-parse → 返回结构化结果（match/mismatch/no_git） | ✅ 完整 |
| `store.ts:316-331` absorbLib 内部 | commit_hash 文件 → git rev-parse → 静默跳过 | ❌ ad-hoc，无错误分类 |

verifyLocalCommit 的检测逻辑（读 commit_hash → 回退 git rev-parse）和 absorbLib 内部手写的完全一样，
但 absorbLib 没有复用它，而是自己写了一个缩减版。

### 重复 2：「检测库类型 → absorb」

**同一个 pattern（扫描平台目录 → 选择 absorbLib 或 absorbGeneral），出现了 4 次：**

```typescript
// 核心 pattern：
const entries = await fs.readdir(localPath, { withFileTypes: true });
const platformDirs = entries.filter(e => e.isDirectory() && isPlatformDir(e.name));
if (platformDirs.length > 0) {
  await absorbLib(localPath, platformDirs, libName, commit);
} else {
  await absorbGeneral(localPath, libName, commit);
}
```

| 位置 | 行号 |
|------|------|
| `store.ts` absorbLib → dependencies/ 处理 | 334-375 |
| `link.ts` linkNestedDependencies → case 'match' | 2483-2503 |
| `link.ts` linkNestedDependencies → case 'no_git' + absorb 策略 | 2525-2541 |
| `link.ts` 顶级 ABSORB 分支 | 671-734（扩展版，含进度追踪） |

### 重复 3：「验证 commit → 分支决策」

**同一个决策树（verify → match/mismatch/no_git → 各自处理），出现了 2 次：**

```typescript
// 核心 pattern：
const result = await verifyLocalCommit(localPath, commit);
switch (result.reason) {
  case 'match':    → absorb
  case 'mismatch': → warn + download
  case 'no_git':   → check config → absorb or download
}
```

| 位置 | 行号 | 差异 |
|------|------|------|
| `link.ts` classifyLinkStatus | 1996-2022 | 返回状态枚举 |
| `link.ts` linkNestedDependencies | 2476-2551 | 直接执行 absorb/download |

---

## 二、抽取的公共函数

### 函数 1：`detectLocalCommit(localPath): Promise<string | null>`

**从 verifyLocalCommit 中拆出"检测"部分。**

```typescript
// git.ts - 新增

/**
 * 检测本地目录的 commit hash（不做比对）
 * 优先读 .git/commit_hash 文件，回退到 git rev-parse HEAD
 */
export async function detectLocalCommit(localPath: string): Promise<string | null> {
  const gitPath = path.join(localPath, '.git');

  // 检查 .git 存在
  try {
    const stat = await fs.stat(gitPath);
    if (!stat.isDirectory() && !stat.isFile()) return null;
  } catch {
    return null;
  }

  // 优先 commit_hash 文件
  try {
    const content = await fs.readFile(path.join(gitPath, 'commit_hash'), 'utf-8');
    const hash = content.trim();
    if (hash && /^[0-9a-f]{7,40}$/i.test(hash)) return hash;
  } catch { /* 继续 */ }

  // 回退 git rev-parse
  try {
    const { stdout } = await execFileAsync('git', ['-C', localPath, 'rev-parse', 'HEAD'], {
      timeout: 5000,
    });
    const hash = stdout.trim();
    if (hash && /^[0-9a-f]{7,40}$/i.test(hash)) return hash;
  } catch { /* 失败 */ }

  return null;
}
```

**verifyLocalCommit 改为调用它：**

```typescript
export async function verifyLocalCommit(localPath: string, expectedCommit: string): Promise<CommitVerifyResult> {
  if (!expectedCommit || expectedCommit.length < MIN_COMMIT_LENGTH) {
    return { verified: false, reason: 'no_git' };
  }

  const actualCommit = await detectLocalCommit(localPath);
  if (!actualCommit) {
    return { verified: false, reason: 'no_git' };
  }

  const isMatch = actualCommit.toLowerCase().startsWith(expectedCommit.toLowerCase());
  return isMatch
    ? { verified: true, actualCommit, reason: 'match' }
    : { verified: false, actualCommit, reason: 'mismatch' };
}
```

**消除的重复**：store.ts:316-331 的手写检测逻辑，改为 `detectLocalCommit(depSourcePath)`。

---

### 函数 2：`absorbLocalLib(localPath, libName, commit): Promise<AbsorbLocalResult>`

**统一「扫描平台目录 → 选择 absorbLib 或 absorbGeneral」pattern。**

```typescript
// store.ts - 新增

export interface AbsorbLocalResult {
  isGeneral: boolean;
  platforms: string[];            // 吸收的平台列表（General 时为 ['_general']）
  size: number;
  nestedLibraries: NestedAbsorbInfo[];
}

/**
 * 检测库类型并 absorb 到 Store
 * 统一处理 platform lib 和 General lib 的判断逻辑
 */
export async function absorbLocalLib(
  localPath: string,
  libName: string,
  commit: string,
  options?: AbsorbProgressOptions
): Promise<AbsorbLocalResult> {
  const entries = await fs.readdir(localPath, { withFileTypes: true });
  const platformDirs = entries
    .filter(e => e.isDirectory() && isPlatformDir(e.name))
    .map(e => normalizePlatformValue(e.name));

  if (platformDirs.length > 0) {
    const result = await absorbLib(localPath, platformDirs, libName, commit, options);
    // 计算大小
    let size = 0;
    for (const platform of platformDirs) {
      try { size += await getSize(libName, commit, platform); } catch { /* 忽略 */ }
    }
    return {
      isGeneral: false,
      platforms: platformDirs,
      size,
      nestedLibraries: result.nestedLibraries,
    };
  } else {
    await absorbGeneral(localPath, libName, commit);
    const storePath = await getStorePath();
    const sharedPath = path.join(storePath, libName, commit, '_shared');
    const size = await getDirSize(sharedPath).catch(() => 0);
    return {
      isGeneral: true,
      platforms: [GENERAL_PLATFORM],
      size,
      nestedLibraries: [],
    };
  }
}
```

**消除的重复**：

| 原位置 | 改为 |
|--------|------|
| `store.ts:334-375` absorbLib 内 dependencies/ | `absorbLocalLib(depSourcePath, depEntry.name, commit)` |
| `link.ts:2483-2503` linkNestedDeps case 'match' | `store.absorbLocalLib(localPath, dep.libName, dep.commit)` |
| `link.ts:2525-2541` linkNestedDeps case 'no_git' | `store.absorbLocalLib(localPath, dep.libName, dep.commit)` |

---

### 函数 3：`resolveLocalAndAbsorb(localPath, libName, commit, config): Promise<ResolveResult>`

**统一「verifyLocalCommit → 分支决策 → absorb/delete」pattern。**

```typescript
// 可放在 link.ts 或单独模块

export interface ResolveResult {
  action: 'absorbed' | 'deleted' | 'skipped';
  isGeneral?: boolean;
  absorbResult?: AbsorbLocalResult;
}

/**
 * 验证本地目录 commit 并决定动作
 * 统一 classifyLinkStatus 和 linkNestedDependencies 中的验证+决策逻辑
 */
export async function resolveLocalAndAbsorb(
  localPath: string,
  libName: string,
  commit: string,
  options: {
    unverifiedStrategy: 'absorb' | 'download';
    dryRun?: boolean;
    onMatch?: () => void;       // 自定义 match 时的日志
    onMismatch?: (actual: string | undefined) => void;
    onNoGit?: () => void;
  }
): Promise<ResolveResult> {
  const verifyResult = await verifyLocalCommit(localPath, commit);

  switch (verifyResult.reason) {
    case 'match': {
      options.onMatch?.();
      if (options.dryRun) return { action: 'skipped' };
      const absorbResult = await store.absorbLocalLib(localPath, libName, commit);
      return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
    }
    case 'mismatch': {
      options.onMismatch?.(verifyResult.actualCommit);
      if (!options.dryRun) {
        await fs.rm(localPath, { recursive: true, force: true });
      }
      return { action: 'deleted' };
    }
    case 'no_git': {
      if (options.unverifiedStrategy === 'absorb') {
        options.onNoGit?.();
        if (options.dryRun) return { action: 'skipped' };
        const absorbResult = await store.absorbLocalLib(localPath, libName, commit);
        return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
      } else {
        options.onNoGit?.();
        if (!options.dryRun) {
          await fs.rm(localPath, { recursive: true, force: true });
        }
        return { action: 'deleted' };
      }
    }
  }
}
```

**消除的重复**：

| 原位置 | 改为 |
|--------|------|
| `link.ts:1996-2022` classifyLinkStatus 中的验证逻辑 | 可复用验证部分（或保持分类独立） |
| `link.ts:2474-2551` linkNestedDeps 中的本地验证+absorb | `resolveLocalAndAbsorb(localPath, dep.libName, dep.commit, ...)` |

---

## 三、改造后 absorbLib 的 dependencies/ 处理

**使用公共函数后，store.ts:302-406 简化为：**

```typescript
// store.ts absorbLib 内部 —— dependencies/ 处理

if (entry.isDirectory() && entry.name === 'dependencies') {
  await fs.mkdir(targetPath, { recursive: true });

  const depEntries = await fs.readdir(sourcePath, { withFileTypes: true });
  for (const depEntry of depEntries) {
    const depSourcePath = path.join(sourcePath, depEntry.name);
    const depTargetPath = path.join(targetPath, depEntry.name);

    if (depEntry.isDirectory()) {
      // 嵌套依赖库 → 用公共函数检测 commit + absorb
      const commit = await detectLocalCommit(depSourcePath);     // ← 公共函数 1
      if (commit) {
        try {
          const result = await absorbLocalLib(                    // ← 公共函数 2
            depSourcePath, depEntry.name, commit
          );
          nestedLibraries.push({
            libName: depEntry.name,
            commit,
            platforms: result.platforms,
            isGeneral: result.isGeneral,
            size: result.size,
          });
          nestedLibraries.push(...result.nestedLibraries);
        } catch (err) {
          logger.warn(`嵌套依赖 ${depEntry.name} 吸收失败: ${(err as Error).message}`);
        }
      } else {
        // ← 改进点：原来静默跳过，现在明确警告
        logger.warn(`嵌套依赖 ${depEntry.name}: 无法检测 commit（.git 缺失或损坏），已跳过吸收`);
        // 将原始内容移到 _shared/dependencies/ 保留，供 linkNestedDependencies 兜底
        await safeMoveOrCopy(depSourcePath, depTargetPath);
      }
    } else {
      // 配置文件 → 移到 _shared/dependencies/（保持不变）
      await safeMoveOrCopy(depSourcePath, depTargetPath);
    }
  }
  continue;
}
```

**变化**：
- `detectLocalCommit` 替代手写 try-catch（公共函数 1）
- `absorbLocalLib` 替代手写平台检测+分支（公共函数 2）
- 检测失败时 **warn 而非静默跳过**
- 失败的嵌套依赖 **保留在 _shared/dependencies/**，供后续 linkNestedDependencies 通过 download 兜底

---

## 四、改造后 linkNestedDependencies 的本地验证

**使用公共函数后，link.ts:2474-2551 简化为：**

```typescript
// link.ts linkNestedDependencies 内部 —— 本地验证段

if (!storeHas && !isGeneral && localExists && !localIsSymlink) {
  const cfg = await config.load();
  const strategy = cfg?.unverifiedLocalStrategy ?? 'download';

  const result = await resolveLocalAndAbsorb(              // ← 公共函数 3
    localPath, dep.libName, dep.commit,
    {
      unverifiedStrategy: strategy,
      dryRun,
      onMatch: () => info(`${indent}  ${dep.libName} - 本地 commit 匹配，吸收到 Store`),
      onMismatch: (actual) => warn(
        `${indent}  ${dep.libName}: 本地 commit (${actual?.slice(0, 7)}) 与预期 (${dep.commit.slice(0, 7)}) 不匹配，将重新下载`
      ),
      onNoGit: () => strategy === 'absorb'
        ? info(`${indent}  ${dep.libName}: 本地无 .git，按配置直接吸收`)
        : warn(`${indent}  ${dep.libName}: 本地无 .git，无法验证 commit，将重新下载`),
    }
  );

  if (result.action === 'absorbed') {
    tx.recordOp('absorb', storeCommitPath, localPath);
    if (result.absorbResult) {
      await registerNestedLibraries(result.absorbResult.nestedLibraries, projectHash);
    }
    isGeneral = result.isGeneral ?? false;
    storeHas = true;
  }
  // 'deleted' → 继续走下方 download 逻辑
}
```

---

## 五、函数关系总览

```
                        ┌──────────────────────┐
                        │   detectLocalCommit   │  ← git.ts 新增
                        │  (纯检测，不比对)      │
                        └──────────┬───────────┘
                                   │ 被调用
                        ┌──────────▼───────────┐
                        │  verifyLocalCommit    │  ← git.ts 现有（内部改为调用 detect）
                        │  (检测 + 比对)         │
                        └──────────┬───────────┘
                                   │ 被调用
                                   │
    ┌──────────────────────────────┼──────────────────────────────┐
    │                              │                              │
    ▼                              ▼                              ▼
┌─────────────┐          ┌──────────────────┐          ┌──────────────────┐
│ absorbLib   │          │ resolveLocal-    │          │ classifyLink-    │
│ dependencies│          │ AndAbsorb        │          │ Status           │
│ 处理        │          │ (验证+决策+执行)  │          │ (验证+分类)       │
└──────┬──────┘          └────────┬─────────┘          └──────────────────┘
       │ 调用                      │ 调用
       ▼                           ▼
┌─────────────┐          ┌─────────────────┐
│ absorbLocal │          │ absorbLocalLib  │
│ Lib         │◄─────────│ (同一个函数)     │  ← store.ts 新增
│ (类型检测+  │          └─────────────────┘
│  absorb)    │
└─────────────┘

调用链：
  顶级 ABSORB:  classifyLinkStatus → verifyLocalCommit → detectLocalCommit
                                                          ↓
                执行阶段 → absorbLocalLib → absorbLib / absorbGeneral

  嵌套 absorb 时: absorbLib → detectLocalCommit → absorbLocalLib

  嵌套 link 时:   linkNestedDeps → resolveLocalAndAbsorb → verifyLocalCommit → detectLocalCommit
                                                            ↓
                                                     absorbLocalLib
```

**关键变化**：不管是哪条路径调用，底层都是同一组函数。
commit 检测永远走 `detectLocalCommit`，类型判断+absorb 永远走 `absorbLocalLib`。

---

## 六、改动范围

| 文件 | 改动 | 说明 |
|------|------|------|
| `src/utils/git.ts` | 新增 `detectLocalCommit`，重构 `verifyLocalCommit` | 拆出检测逻辑 |
| `src/core/store.ts` | 新增 `absorbLocalLib`，简化 `absorbLib` 的 dependencies/ 处理 | 消除 pattern 重复 + 失败时 warn |
| `src/commands/link.ts` | 新增 `resolveLocalAndAbsorb`，简化 `linkNestedDependencies` | 消除验证+决策重复 |

---

## 七、不变的部分

- codepac-dep.json 格式和 action 语法
- Store 目录结构
- registry 数据结构
- 最终项目文件夹结构（dependencies/ 仍是到 _shared 的符号链接，嵌套库仍在其中由 linkNestedDeps 创建）
- td check 逻辑
- linkLib / linkGeneral 的行为

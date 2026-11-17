/**
 * General 依赖在项目侧的布局策略。
 *
 * - `soft`：项目路径是指向 Store `_shared` 的符号链接，不额外占用磁盘。
 * - `hard`：项目路径是带物化标记的实体副本，项目写入不会进入 Store。
 * - `default`：已有的正确形态保持不变，缺失或需要重建时使用实体副本。
 *
 * 策略只来自本次命令行参数，不写入配置或 Registry。
 */
import { debug } from '../../utils/logger.js';

export type GeneralLayoutMode = 'soft' | 'hard' | 'default';

export interface GeneralLayoutConflict {
  libName: string;
  commit: string;
  localPath: string;
  reason?: string;
}

/** 询问用户是否覆盖有本地修改的目录；返回 false 或抛出取消都视为不覆盖。 */
export type GeneralOverwriteConfirm = (conflict: GeneralLayoutConflict) => Promise<boolean>;

export interface GeneralLayoutPolicy {
  /** 指定库在本次命令中的目标形态。 */
  modeFor(libName: string): GeneralLayoutMode;
  /**
   * 分类阶段遇到与 Store 内容不一致的实体目录时调用。返回 true 表示已获授权，
   * 写入阶段会先备份原目录再替换；返回 false 时调用方保留目录并停止。
   */
  resolveConflict(conflict: GeneralLayoutConflict): Promise<boolean>;
  /** 写入阶段核对该路径是否已在分类阶段获得覆盖授权。 */
  isOverwriteAuthorized(localPath: string): boolean;
  /** 停止时给用户的下一步提示；已强制或无可用提示时返回 undefined。 */
  conflictHint(): string | undefined;
}

export interface GeneralLayoutPolicyOptions {
  soft?: string[];
  hard?: string[];
  force?: boolean;
  yes?: boolean;
  interactive?: boolean;
  dryRun?: boolean;
  confirmOverwrite?: GeneralOverwriteConfirm;
}

const ALL = 'all';

/** 支持 `--soft a b`、`--soft a,b` 两种写法，统一拆成库名列表。 */
export function parseGeneralLayoutLibs(values: string[] | undefined): string[] {
  return [
    ...new Set(
      (values ?? [])
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter(Boolean)
    ),
  ];
}

export function createGeneralLayoutPolicy(
  options: GeneralLayoutPolicyOptions = {}
): GeneralLayoutPolicy {
  const soft = parseGeneralLayoutLibs(options.soft);
  const hard = parseGeneralLayoutLibs(options.hard);
  if (soft.includes(ALL) && hard.includes(ALL)) {
    throw new Error('--soft 和 --hard 不能同时使用 all');
  }
  const overlap = soft.filter((name) => name !== ALL && hard.includes(name));
  if (overlap.length > 0) {
    throw new Error(`同一个库不能同时指定 --soft 和 --hard: ${overlap.join(',')}`);
  }
  const softSet = new Set(soft);
  const hardSet = new Set(hard);
  const authorized = new Set<string>();
  const force = options.force === true;
  const canAsk =
    !force &&
    options.dryRun !== true &&
    options.yes !== true &&
    options.interactive === true &&
    options.confirmOverwrite !== undefined;

  return {
    modeFor(libName) {
      // 具体库名优先于 all，便于 `--soft all --hard libX` 这样的组合。
      if (softSet.has(libName)) return 'soft';
      if (hardSet.has(libName)) return 'hard';
      if (softSet.has(ALL)) return 'soft';
      if (hardSet.has(ALL)) return 'hard';
      return 'default';
    },
    async resolveConflict(conflict) {
      let allowed = false;
      let decidedBy: string;
      if (options.dryRun === true) {
        decidedBy = 'dry-run';
      } else if (force) {
        allowed = true;
        decidedBy = 'force';
      } else if (canAsk) {
        allowed = await options.confirmOverwrite!(conflict).catch(() => false);
        decidedBy = 'user';
      } else {
        decidedBy = 'non-interactive';
      }
      debug(
        `[general-layout] 本地修改冲突处理: lib=${conflict.libName}, commit=${conflict.commit}, ` +
          `local=${conflict.localPath}, reason=${conflict.reason ?? 'none'}, ` +
          `decidedBy=${decidedBy}, output=${allowed ? 'backup-and-replace' : 'keep-and-stop'}`
      );
      if (allowed) authorized.add(conflict.localPath);
      return allowed;
    },
    isOverwriteAuthorized(localPath) {
      return authorized.has(localPath);
    },
    conflictHint() {
      return force ? undefined : '确认不需要本地修改后，可加 --force 备份原目录并覆盖';
    },
  };
}

/** 未传入策略时使用：保持已有形态，从不覆盖本地修改。 */
export const DEFAULT_GENERAL_LAYOUT_POLICY: GeneralLayoutPolicy = createGeneralLayoutPolicy();

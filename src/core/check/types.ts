import type { CodepacEnvironmentCheck } from '../codepac.js';
import type {
  CleanupInterruptedExecution,
  CalibrationExecutionResult,
  CalibrationInterruptedExecution,
  ProjectReferenceRepairTarget,
  SpaceCalibrationPlan,
  SpaceIssue,
  SpaceSnapshotProgress,
  StoreSpaceSnapshot,
  StoreSpaceTotals,
} from '../space/types.js';

type AtomicValue = string | number | boolean | bigint | symbol | null | undefined;

/** 计划跨模块传递时保持深层只读，执行边界需要可变对象时必须显式创建副本。 */
export type DeepReadonly<T> = T extends AtomicValue | Date
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends ReadonlyArray<infer U>
      ? ReadonlyArray<DeepReadonly<U>>
      : { readonly [K in keyof T]: DeepReadonly<T[K]> };

export interface EnvironmentCheck {
  codepac: { ok: boolean; message: string; details: CodepacEnvironmentCheck };
  config: { ok: boolean; message: string };
  store: { ok: boolean; path: string; message: string };
  disk: { ok: boolean; free: number; warn: boolean; message: string };
}

export interface IntegrityIssue {
  invalidProjects: { hash: string; path: string }[];
  danglingLinks: {
    path: string;
    projectHash: string;
    dep: {
      libName: string;
      commit: string;
      platform: string;
      linkedPath: string;
      scope?: string;
    };
  }[];
  orphanLibraries: {
    libName: string;
    commit: string;
    size: number;
    path: string;
  }[];
  missingLibraries: { libName: string; commit: string; project: string; sharedDirectory?: string }[];
  staleReferences: { libKey: string; projectHash: string; projectPath: string }[];
  corruptedStores: {
    libName: string;
    commit: string;
    platform: string;
    reason: string;
    kind?: 'integrity_mismatch' | 'shared_platform_conflict' | 'missing_integrity_record';
    conflictPlatforms?: string[];
    expected: { fileCount?: number; size?: number; contentHash?: string };
    actual: { fileCount: number; size: number; contentHash?: string };
  }[];
  /** 历史 v1 内容身份；仅报告，实际使用时由 td link 更新。 */
  legacyIntegrityStores: {
    libName: string;
    commit: string;
    platform: string;
  }[];
  /** 未识别的完整性版本；禁止自动校验、删除或替换。 */
  unknownIntegrityStores: {
    libName: string;
    commit: string;
    platform: string;
    integrityVersion: number;
  }[];
}

export interface CheckResult {
  environment: EnvironmentCheck;
  integrity: IntegrityIssue;
  space: {
    snapshotId?: string;
    totals?: StoreSpaceTotals;
    issues: SpaceIssue[];
    calibrationPlan?: SpaceCalibrationPlan;
    error?: string;
  };
  summary: {
    envErrors: number;
    envWarnings: number;
    integrityIssues: number;
    uncachedDependencies: number;
    reclaimableSize: number;
    spaceIssues: number;
  };
}

export type CheckCollectionProgress =
  | {
      stage: 'environment' | 'integrity' | 'space';
      state: 'started' | 'completed' | 'failed';
      error?: string;
    }
  | {
      stage: 'space';
      state: 'progress';
      progress: SpaceSnapshotProgress;
    };

export interface CheckCollectionNotice {
  level: 'warn';
  message: string;
}

export interface CollectOptions {
  integrity?: boolean;
  onProgress?: (progress: CheckCollectionProgress) => void;
  onNotice?: (notice: CheckCollectionNotice) => void;
}

export interface RepairSelectionOptions {
  calibrateSpace: boolean;
  deleteUnregistered: boolean;
  verifyStoreIntegrity: boolean;
  onSpaceProgress?: (progress: SpaceSnapshotProgress) => void;
}

export type RepairExecutionStage =
  | 'space-execution'
  | 'reference-execution'
  | 'integrity-execution'
  | 'final-space-audit';

export interface PlannedSpaceRepairData {
  snapshot: StoreSpaceSnapshot;
  plan: SpaceCalibrationPlan;
  referenceTargets: ProjectReferenceRepairTarget[];
  deleteUnregistered: boolean;
}

export type PlannedSpaceRepair = DeepReadonly<PlannedSpaceRepairData>;

export interface ConfirmedRepairPlanData {
  storeRoot: string;
  selectedIntegrityCount: number;
  integrity: IntegrityIssue;
  space?: PlannedSpaceRepairData;
}

export type ConfirmedRepairPlan = DeepReadonly<ConfirmedRepairPlanData>;

export interface IntegrityRepairResult {
  fixed: number;
  failed: number;
  protected: number;
  cleanupInterruptions?: number;
  /** 仅保存失败时为 false；正常返回即表示最终保存完成。 */
  registrySaved?: false;
  /** 修复提前停止时，记录实际失败阶段和当前可确认的 Registry 状态。 */
  stop?: {
    phase: 'registry-save' | 'registry-reload' | 'cleanup-execution' | 'cleanup-reload';
    operationStage: string;
    message: string;
    registryState: 'unchanged' | 'committed' | 'reloaded' | 'uncertain';
  };
}

export interface RepairExecutionProgress {
  onCalibrationProgress?: (
    stage: 'validate-plan' | 'verify-result',
    progress: SpaceSnapshotProgress
  ) => void;
  onStage?: (stage: RepairExecutionStage) => void;
}

export interface ReferenceRepairExecutionResult {
  requested: number;
  retained: number;
  repaired: number;
  projectsUpdated: number;
  dependenciesAdded: number;
  storeReferencesAdded: number;
  registrySaved: boolean;
  /** 保存失败后重新读取成功即为 reloaded；重新读取也失败时内存状态为 uncertain。 */
  registryState?: 'reloaded' | 'uncertain';
}

export interface SpaceRepairExecutionResult {
  calibration: CalibrationExecutionResult | CalibrationInterruptedExecution;
  references: ReferenceRepairExecutionResult;
  finalSnapshot: StoreSpaceSnapshot;
  finalPlan: SpaceCalibrationPlan;
  status: 'completed' | 'partial';
  /** 部分完成时记录停止位置和原因，后续阶段不得继续。 */
  stopStage?: 'space-execution' | 'reference-execution' | 'final-space-audit';
  stopReason?: string;
}

export interface ConfirmedRepairExecutionResult {
  space?: SpaceRepairExecutionResult;
  integrity: IntegrityRepairResult;
  integrityExecuted: boolean;
  finalSpaceAuditCompleted: boolean;
  status: 'completed' | 'partial';
}

export type RepairCoordinationStage =
  | 'preparation'
  | 'integrity-revalidation'
  | 'space-revalidation'
  | 'space-execution'
  | 'reference-execution'
  | 'integrity-execution'
  | 'final-space-audit'
  | 'completed';

export interface RepairPreparationResult {
  recoveredProjectTransactions: number;
  recoveredStoreChanges: number;
  recoveredCleanupGroups: number;
  recoveredStoreMigrations: number;
  registryMigrated: boolean;
}

/** 清理日志恢复中断时，保留此前已经完成的写入准备和清理执行现场。 */
export interface RepairPreparationInterruption {
  stage: 'registry-preparation' | 'cleanup-recovery' | 'registry-reload';
  recoveredProjectTransactions?: number;
  recoveredStoreChanges?: number;
  recoveredCleanupGroups?: number;
  recoveredStoreMigrations?: number;
  registryMigrated?: boolean;
  registryState: 'unknown' | 'unchanged' | 'committed' | 'reloaded' | 'uncertain';
  cleanupExecution?: CleanupInterruptedExecution;
  /** 当前阶段记录的原始异常，用于跨协调层保留异常因果。 */
  cause: unknown;
  /** 底层只返回数量时使用；unknown 表示该阶段可能已部分完成但没有可确认计数。 */
  preparationProgress?: {
    projectTransactions: number | 'unknown';
    storeChanges: number | 'unknown';
    migration: 'not-started' | 'completed' | 'unknown';
    cleanupGroups: number | 'unknown';
  };
}

/** 核心修复只返回结构化展示事件，由命令展示层决定具体输出通道。 */
export interface RepairPresentationEvent {
  level: 'info' | 'success' | 'warn' | 'error' | 'blank' | 'separator';
  message?: string;
}

export interface RepairCoordinationResult {
  status: 'completed' | 'partial' | 'failed';
  stage: RepairCoordinationStage;
  preparation?: RepairPreparationResult;
  execution?: ConfirmedRepairExecutionResult;
  /** 写入准备中的历史清理恢复中断，供命令层完整展示现场和累计进度。 */
  cleanupInterruption?: CleanupInterruptedExecution;
  /** 写入准备的累计完成状态和清理恢复现场。 */
  preparationInterruption?: RepairPreparationInterruption;
  message?: string;
  presentation: RepairPresentationEvent[];
}

export interface CheckRepairSelection {
  integrity: IntegrityIssue;
  calibrateSpace: boolean;
  deleteUnregistered: boolean;
}

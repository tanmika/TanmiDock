import { openRegistryReadOnly } from '../registry-lifecycle.js';
import * as store from '../store.js';
import {
  buildCleanupCandidates,
  buildProjectSpaceReport,
  repairRecordedProjectReferences,
  buildSharingSpaceReport,
  buildStoreSpaceSnapshot,
} from './inventory.js';
import { buildCleanupPlan } from './cleanup-planner.js';
import { CleanupExecutor } from './cleanup-executor.js';
import { CalibrationExecutor } from './calibration-executor.js';
import { buildCalibrationPlan } from './calibration-planner.js';
import { findUnknownIntegrityStores } from '../store-integrity.js';
import type {
  BuildCleanupPlanRequest,
  CleanupCandidate,
  CleanupPlan,
  ProjectSpaceReport,
  ProjectReferenceRepairTarget,
  SharingSpaceReport,
  SpaceCalibrationPlan,
  SpaceSnapshotProgress,
  StoreCommitId,
  StoreSpaceSnapshot,
} from './types.js';
import type RegistryManager from '../registry.js';

export class SpaceService {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string
  ) {}

  buildSnapshot(
    mode: 'summary' | 'targeted' | 'audit',
    targets?: StoreCommitId[],
    onProgress?: (progress: SpaceSnapshotProgress) => void
  ): Promise<StoreSpaceSnapshot> {
    return buildStoreSpaceSnapshot(this.registry, this.storePath, { mode, targets, onProgress });
  }

  getCleanupCandidates(snapshot: StoreSpaceSnapshot): CleanupCandidate[] {
    return buildCleanupCandidates(snapshot);
  }

  async buildCleanupPlan(request: BuildCleanupPlanRequest): Promise<CleanupPlan> {
    const snapshot = await this.buildSnapshot(
      'targeted',
      request.selections.map((selection) => selection.id)
    );
    const canRemoveUnknownIntegrity =
      request.reason === 'reset' && request.allowUnknownIntegrityVersion === true;
    const protectedSelections = canRemoveUnknownIntegrity
      ? []
      : request.selections.filter((selection) =>
        findUnknownIntegrityStores(
          this.registry,
          selection.id.libName,
          selection.id.commit
        ).length > 0
      );
    const protectedKeys = new Set(
      protectedSelections.map((selection) =>
        JSON.stringify([selection.id.libName, selection.id.commit])
      )
    );
    const safeRequest = {
      ...request,
      selections: request.selections.filter((selection) =>
        !protectedKeys.has(JSON.stringify([selection.id.libName, selection.id.commit]))
      ),
    };
    const plan = buildCleanupPlan(safeRequest, snapshot);
    plan.warnings.unshift(...protectedSelections.map((selection) =>
      `${selection.id.libName}/${selection.id.commit.slice(0, 8)} 使用未知完整性版本，自动清理已跳过`
    ));
    return plan;
  }

  getProjectReport(snapshot: StoreSpaceSnapshot, projectHash: string): ProjectSpaceReport {
    return buildProjectSpaceReport(this.registry, snapshot, projectHash);
  }

  getSharingReport(snapshot: StoreSpaceSnapshot): SharingSpaceReport {
    return buildSharingSpaceReport(snapshot);
  }

  createCleanupExecutor(): CleanupExecutor {
    return new CleanupExecutor(this.registry, this.storePath);
  }

  buildCalibrationPlan(snapshot: StoreSpaceSnapshot): SpaceCalibrationPlan {
    return buildCalibrationPlan(snapshot);
  }

  repairProjectReferences(targets: ProjectReferenceRepairTarget[]) {
    return repairRecordedProjectReferences(this.registry, this.storePath, targets);
  }

  createCalibrationExecutor(): CalibrationExecutor {
    return new CalibrationExecutor(this.registry, this.storePath, this.createCleanupExecutor());
  }
}

export async function createSpaceService(): Promise<SpaceService> {
  const registry = await openRegistryReadOnly({ command: 'space-service' });
  const storePath = await store.getStorePath();
  return new SpaceService(registry, storePath);
}

export * from './types.js';
export { measureDirectory, isPathInsideStore, pathExists } from './meter.js';
export { estimateDownloadSpace, estimateMigrationSpace } from './estimator.js';
export { CleanupExecutor } from './cleanup-executor.js';
export { CalibrationExecutor } from './calibration-executor.js';
export {
  buildCalibrationPlan,
  calibrationPlanSignature,
  compareCalibrationPlanScope,
} from './calibration-planner.js';
export {
  buildUnreferencedSelectionSummary,
  buildHalfCleanupSelectionSummary,
} from './cleanup-selection.js';

import type { CleanupCandidate, CleanupCandidatePlatform, CleanupSelection } from './types.js';

interface CleanupSelectionSummary {
  selections: CleanupSelection[];
  registeredBytes: number;
  platformCount: number;
}

function keyOf(candidate: CleanupCandidate): string {
  return JSON.stringify([candidate.id.libName, candidate.id.commit]);
}

function toSelections(
  candidates: CleanupCandidate[],
  selected: Map<string, Set<string>>
): CleanupSelection[] {
  return candidates.flatMap((candidate) => {
    const platforms = selected.get(keyOf(candidate));
    if (!platforms || platforms.size === 0) return [];
    return [
      {
        id: candidate.id,
        platforms:
          platforms.size === candidate.platforms.length ? ('all' as const) : [...platforms],
      },
    ];
  });
}

function reclaimableBytesForSelection(
  candidate: CleanupCandidate,
  selectedPlatforms: Set<string>
): number {
  const selected = candidate.platforms.filter((platform) =>
    selectedPlatforms.has(platform.platform)
  );
  let bytes = selected.reduce((sum, platform) => sum + platform.registeredBytes, 0);
  const allPlatformsSelected = selected.length === candidate.platforms.length;
  const allPlatformsUnreferenced = candidate.platforms.every(
    (platform) => platform.referencedBy.length === 0
  );
  if (candidate.layout !== 'general' && allPlatformsSelected && allPlatformsUnreferenced) {
    bytes += candidate.sharedBytes;
  }
  return bytes;
}

export function buildUnreferencedSelectionSummary(
  candidates: CleanupCandidate[]
): CleanupSelectionSummary {
  const selected = new Map<string, Set<string>>();
  let platformCount = 0;
  let registeredBytes = 0;
  for (const candidate of candidates) {
    const platforms = candidate.platforms.filter(
      (platform) => platform.referenceStatus === 'unreferenced'
    );
    if (platforms.length === 0) continue;
    const platformSet = new Set(platforms.map((platform) => platform.platform));
    selected.set(keyOf(candidate), platformSet);
    platformCount += platforms.length;
    registeredBytes += reclaimableBytesForSelection(candidate, platformSet);
  }
  const selections = toSelections(candidates, selected);
  for (const candidate of candidates) {
    // LibraryInfo 仍存在而 StoreEntry 和磁盘内容均缺失时，保留登记清理能力。
    if (candidate.platforms.length === 0 && candidate.libraryRecordPresent) {
      selections.push({ id: candidate.id, platforms: 'all' });
    }
  }
  return { selections, registeredBytes, platformCount };
}

function ageOf(platform: CleanupCandidatePlatform): number {
  if (platform.unlinkedAt != null) return platform.unlinkedAt;
  if (platform.createdAt) {
    const value = new Date(platform.createdAt).getTime();
    if (Number.isFinite(value)) return value;
  }
  return Number.POSITIVE_INFINITY;
}

export function buildHalfCleanupSelectionSummary(
  candidates: CleanupCandidate[]
): CleanupSelectionSummary {
  const full = buildUnreferencedSelectionSummary(candidates);
  const target = full.registeredBytes / 2;
  const items = candidates
    .flatMap((candidate) =>
      candidate.platforms
        .filter((platform) => platform.referenceStatus === 'unreferenced')
        .map((platform) => ({ candidate, platform, timestamp: ageOf(platform) }))
    )
    .sort((left, right) => left.timestamp - right.timestamp);
  const selected = new Map<string, Set<string>>();
  let registeredBytes = 0;
  let platformCount = 0;
  for (const item of items) {
    const key = keyOf(item.candidate);
    const platforms = selected.get(key) ?? new Set<string>();
    const before = reclaimableBytesForSelection(item.candidate, platforms);
    platforms.add(item.platform.platform);
    selected.set(key, platforms);
    const after = reclaimableBytesForSelection(item.candidate, platforms);
    registeredBytes += after - before;
    platformCount++;
    if (registeredBytes >= target) break;
  }
  return { selections: toSelections(candidates, selected), registeredBytes, platformCount };
}

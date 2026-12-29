export function observedNewRevision(
  assigned: string | null | undefined,
  previous: string | null | undefined,
): string | null {
  const next = (assigned ?? "").trim();
  const prior = (previous ?? "").trim();
  if (!next || next === "0" || next === "unknown") return null;
  if (prior && next === prior) return null;
  return next;
}

export function rollbackSummary(restored: string, assigned: string | null): string {
  if (assigned) {
    return `Restored the revision ${restored} template. Kubernetes assigned new revision ${assigned} for that rollback. Watch ready replicas climb as pods restart.`;
  }
  return `Restored the revision ${restored} template. Kubernetes is assigning a new revision for that rollback. Watch ready replicas climb as pods restart.`;
}

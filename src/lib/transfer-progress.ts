import type { WorkspaceJob } from "@/stores/transfer-workspace-store";

export function isFinished(status: string) {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

export function checksumEvidence(job: WorkspaceJob) {
  if (!job.source_checksum || !job.dest_checksum) return "unknown";
  return job.source_checksum === job.dest_checksum ? "matched" : "mismatched";
}

export function needsAttention(job: WorkspaceJob) {
  return (
    job.status === "failed" ||
    job.status === "cancelled" ||
    job.status === "conflict" ||
    job.status_available === false ||
    !!job.error_message ||
    checksumEvidence(job) === "mismatched"
  );
}

export function canRetry(job: WorkspaceJob) {
  return (
    job.status === "failed" && !job.external && job.status_available !== false
  );
}

export function transferSummary(jobs: WorkspaceJob[]) {
  let completed = 0,
    failed = 0,
    cancelled = 0;
  let verified = 0,
    mismatched = 0,
    warnings = 0;
  let bytesTotal = 0,
    bytesDone = 0,
    speed = 0;
  let unknownSize = false;
  for (const job of jobs) {
    const total = Math.max(0, job.total_bytes || 0);
    bytesTotal += total;
    bytesDone += Math.max(0, Math.min(job.transferred_bytes || 0, total));
    // Zero can mean an unmeasured connector file until the job completes.
    if (!total && job.status !== "completed") unknownSize = true;
    if (job.status === "active" && job.status_available !== false)
      speed += job.speed_bps || 0;
    if (job.status === "failed") failed++;
    if (job.status === "cancelled") cancelled++;
    if (job.status === "completed") {
      completed++;
      if (job.error_message) warnings++;
      const evidence = checksumEvidence(job);
      if (evidence === "matched") verified++;
      if (evidence === "mismatched") mismatched++;
    }
  }
  const finished = completed + failed + cancelled;
  const percent =
    unknownSize || !jobs.length
      ? null
      : bytesTotal > 0
        ? Math.floor((bytesDone / bytesTotal) * 100)
        : 100;
  return {
    total: jobs.length,
    completed,
    failed,
    cancelled,
    finished,
    bytesTotal,
    bytesDone,
    percent,
    verified,
    mismatched,
    warnings,
    settled: jobs.length > 0 && finished === jobs.length,
    successPercent: jobs.length
      ? Math.min(
          completed === jobs.length ? 100 : 99,
          Math.round((completed / jobs.length) * 100),
        )
      : null,
    speed,
  };
}

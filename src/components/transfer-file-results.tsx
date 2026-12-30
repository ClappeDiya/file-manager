import { useState } from "react";
import { Button } from "@ufop/ui-components";
import { GridPager } from "@/components/data-grid";
import { formatBytes } from "@/lib/format-bytes";
import {
  canRetry,
  checksumEvidence,
  needsAttention,
} from "@/lib/transfer-progress";
import type { WorkspaceJob } from "@/stores/transfer-workspace-store";

const pageSize = 50;

/** Filters are local to the expanded report. Actions and exports retain their explicit scope. */
export function TransferFileResults({
  jobs,
  busy,
  onRetry,
}: {
  jobs: WorkspaceJob[];
  busy: boolean;
  onRetry?: (job: WorkspaceJob) => void;
}) {
  const [query, setQuery] = useState("");
  const [attention, setAttention] = useState(false);
  const [page, setPage] = useState(0);
  const term = query.trim().toLowerCase();
  const matches =
    !attention && !term
      ? jobs
      : jobs.filter(
          (job) =>
            (!attention || needsAttention(job)) &&
            (!term ||
              [
                job.source_path,
                job.dest_path,
                job.error_message,
                job.status,
              ].some((field) => field?.toLowerCase().includes(term))),
        );
  const index = Math.min(
    page,
    Math.max(0, Math.ceil(matches.length / pageSize) - 1),
  );

  return (
    <div id="transfer-file-results" className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          aria-label="Search file results"
          placeholder="Find a path, status or error"
          className="w-56 max-w-full rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-1"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={attention}
            onChange={(e) => {
              setAttention(e.target.checked);
              setPage(0);
            }}
          />
          Needs attention
        </label>
        {matches.length > pageSize ? (
          <GridPager
            label="File results"
            pageSize={pageSize}
            pageIndex={index}
            total={matches.length}
            onPage={setPage}
          />
        ) : (
          (term || attention) && (
            <span aria-live="polite">
              {matches.length
                ? `${matches.length} of ${jobs.length} files`
                : "No matching files"}
            </span>
          )
        )}
      </div>
      <ul aria-label="Individual file results" className="space-y-2">
        {matches.slice(index * pageSize, (index + 1) * pageSize).map((job) => {
          const evidence = checksumEvidence(job);
          return (
            <li key={job.id} className="flex items-start gap-2">
              <div className="min-w-0 flex-1 break-all">
                <strong>{job.status}</strong>
                {job.status_available === false && " (last known)"}
                {job.total_bytes > 0 &&
                  ` · ${formatBytes(job.transferred_bytes)} / ${formatBytes(job.total_bytes)}`}
                {job.status === "completed" &&
                  evidence === "matched" &&
                  " · Checksum verified"}
                {job.status === "completed" &&
                  evidence === "unknown" &&
                  " · No checksum evidence"}
                {" · "}
                {job.source_path} → {job.dest_path}
                {evidence === "mismatched" && (
                  <p className="text-[color:var(--color-error)]">
                    Checksums differ. Check the destination before using this
                    file.
                  </p>
                )}
                {job.error_message && <p>{job.error_message}</p>}
              </div>
              {onRetry && canRetry(job) && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Retry file ${job.source_path}`}
                  onClick={() => onRetry(job)}
                >
                  Retry
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

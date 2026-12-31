import { useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  X,
} from "lucide-react";
import { Button } from "@ufop/ui-components";
import { tauriInvoke } from "@/hooks/use-tauri";
import {
  useTransferWorkspace,
  type WorkspaceJob,
} from "@/stores/transfer-workspace-store";
import { canRetry, isFinished, transferSummary } from "@/lib/transfer-progress";
import { TransferFileResults } from "@/components/transfer-file-results";
import { formatEta } from "@/stores/operations-store";
import { formatBytes } from "@/lib/format-bytes";
import { errorText } from "@/lib/error-text";
import { useFileManagerStore, paneLabel } from "@/stores/file-manager-store";

const controls = [
  {
    command: "pause_transfer",
    label: "Pause",
    icon: Pause,
    eligible: (job: WorkspaceJob) =>
      !job.external && (job.status === "active" || job.status === "queued"),
  },
  {
    command: "resume_transfer",
    label: "Resume",
    icon: Play,
    eligible: (job: WorkspaceJob) => !job.external && job.status === "paused",
  },
  {
    command: "cancel_transfer",
    label: "Cancel",
    icon: X,
    eligible: (job: WorkspaceJob) => !isFinished(job.status),
  },
  {
    command: "retry_transfer",
    label: "Retry failed",
    icon: RotateCcw,
    eligible: canRetry,
  },
] as const;

export function TransferWorkspace({
  jobs: allJobs,
  error,
  onNewTransfer,
}: {
  jobs: WorkspaceJob[];
  error: string | null;
  onNewTransfer: () => void;
}) {
  const sessions = useTransferWorkspace((s) => s.sessions);
  const selectedId = useTransferWorkspace((s) => s.selectedId);
  const select = useTransferWorkspace((s) => s.select);
  const session = sessions.find((s) => s.id === selectedId);
  const jobs = session?.jobs ?? allJobs;
  const unsaved = useTransferWorkspace((s) => s.unsaved);
  const queueError =
    error ??
    (jobs.some((j) => j.status_available === false && !isFinished(j.status))
      ? "This transfer is no longer in the current queue. Last known results are shown. Check the destination files before starting a new transfer."
      : null);
  const result = transferSummary(jobs);
  const [actionError, setActionError] = useState<{
    scope: string;
    message: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [detailsFor, setDetailsFor] = useState<string | null>(null);
  const reportScope = session?.id ?? "queue";
  const details = detailsFor === reportScope;
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState<{
    scope: string;
    message: string;
  } | null>(null);
  const hasWork = !!session || jobs.length > 0;
  const done = result.settled || (!!session && !jobs.length);
  const active = !queueError && jobs.find((j) => j.status === "active");
  const hasNotes = result.warnings > 0;
  const status = () => {
    if (queueError) return "Status unavailable";
    if (!hasWork) return "Ready for a transfer";
    if (result.mismatched) return "Checksum mismatch — check file results";
    if (result.failed)
      return done ? "Finished with failures" : "Transfer needs attention";
    if (result.cancelled)
      return done ? "Transfer cancelled" : "Some files cancelled";
    if (hasNotes)
      return done ? "Finished with warnings" : "Transfer has warnings";
    if (done) return "Transfer completed";
    if (jobs.some((j) => j.status === "conflict"))
      return "Waiting for a conflict decision";
    if (!active && jobs.some((j) => j.status === "paused"))
      return "Transfer paused";
    return result.percent === 100
      ? "Finalizing transfer"
      : "Transfer in progress";
  };
  const action = async (
    command: (typeof controls)[number]["command"],
    targets: WorkspaceJob[],
  ) => {
    setBusy(true);
    setActionError(null);
    let failures = 0;
    let firstError = "";
    try {
      for (const job of targets) {
        try {
          const accepted = await tauriInvoke<boolean | void>(command, {
            jobId: job.id,
          });
          if (accepted === false)
            throw new Error(
              "The retry limit has been reached. Start a new transfer after correcting the problem.",
            );
        } catch (e) {
          if (!failures) firstError = `${job.source_path} — ${errorText(e)}`;
          failures++;
        }
      }
      if (failures)
        setActionError({
          scope: reportScope,
          message: `${failures} of ${targets.length} requests failed. ${firstError}`,
        });
    } finally {
      setBusy(false);
    }
  };
  const openFolders = () => {
    if (!session) return;
    const store = useFileManagerStore.getState();
    if (store.singlePaneMode) store.toggleSinglePaneMode();
    for (const [index, path] of [
      [0, session.sourceFolder || session.source],
      [1, session.destination],
    ] as const) {
      const tab = store.getActiveTab(index);
      if (tab) store.navigateTab(index, tab.id, path, paneLabel(path));
    }
    window.dispatchEvent(new CustomEvent("ufop:show-workspace"));
  };
  const saveReport = async () => {
    const reportedAt = new Date().toISOString();
    setSaving(true);
    setReport(null);
    setActionError(null);
    try {
      const { pickSaveFile } = await import("@/lib/folder-picker");
      const path = await pickSaveFile(
        "Save transfer report",
        `transfer-${session?.id ?? "queue"}.json`,
        ["json"],
      );
      if (!path) return;
      await tauriInvoke<void>("save_transfer_report", {
        path,
        content: JSON.stringify(
          {
            reportedAt,
            scope: session ? "selected transfer" : "current queue",
            statusFresh:
              !queueError && jobs.every((j) => j.status_available !== false),
            session: session ?? null,
            result: queueError ? { ...result, speed: 0 } : result,
            jobs,
          },
          null,
          jobs.length > 500 ? undefined : 2,
        ),
      });
      setReport({ scope: reportScope, message: `Report saved to ${path}` });
    } catch (e) {
      setActionError({ scope: reportScope, message: errorText(e) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <section
      aria-label="Transfer progress and results"
      className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-bg)] p-3 space-y-2 max-h-[40vh] overflow-auto"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {result.failed ||
          result.cancelled ||
          result.mismatched ||
          hasNotes ||
          queueError ? (
            <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : done ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <div role="status">
            <h2 className="text-sm font-semibold">{status()}</h2>
          </div>
          {session && (
            <span className="text-xs text-[color:var(--color-text-secondary)] capitalize">
              {session.mode}
            </span>
          )}
        </div>
        <div className="flex items-center flex-wrap gap-2">
          {sessions.length > 0 && (
            <label className="text-xs">
              Transfer{" "}
              <select
                aria-label="Select transfer report"
                value={selectedId ?? ""}
                onChange={(e) => select(e.target.value || null)}
                className="max-w-48 rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-1"
              >
                <option value="">Entire transfer queue</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.source.split(/[/\\]/).pop()} ·{" "}
                    {new Date(s.createdAt).toLocaleTimeString()}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button size="sm" onClick={onNewTransfer}>
            New transfer
          </Button>
        </div>
      </div>
      {session?.kept && session.kept.length > 0 && (
        <p className="text-xs" role="status">
          {session.kept.length} converted document(s) were copied. Their
          originals remain at the source.
        </p>
      )}
      {session && (
        <div
          className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs"
          aria-label="Transfer locations"
        >
          <p className="break-all">
            <strong>Source</strong>{" "}
            {session.sources && session.sources.length > 1
              ? `${session.sources.length} selected items from ${session.sourceFolder}`
              : session.source}
          </p>
          <p className="break-all">
            <strong>Destination</strong> {session.destination}
          </p>
        </div>
      )}
      {hasWork && (
        <>
          {session &&
            (session.movedCount > 0 || session.foldersCreated > 0) && (
              <p className="text-xs">
                {[
                  session.movedCount > 0 &&
                    `${session.movedCount} ${session.movedCount === 1 ? "item" : "items"} moved on the server`,
                  session.foldersCreated > 0 &&
                    `${session.foldersCreated} ${session.foldersCreated === 1 ? "folder" : "folders"} created`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          {jobs.length > 0 && (
            <>
              <div className="flex justify-between flex-wrap gap-2 text-xs tabular-nums">
                <span>
                  {result.completed} of {result.total} queued files completed
                </span>
                {active && (
                  <span className="truncate min-w-0" title={active.source_path}>
                    Transferring {active.source_path.split(/[/\\]/).pop()}
                    {!!active.eta_seconds &&
                      active.eta_seconds > 0 &&
                      ` · ${formatEta(active.eta_seconds)} remaining for this file`}
                  </span>
                )}
                <span>
                  {result.percent === null
                    ? done || queueError
                      ? "Size unavailable"
                      : "Calculating size…"
                    : `${result.percent}% transferred`}
                  {!queueError &&
                    result.speed > 0 &&
                    ` · ${formatBytes(result.speed)}/s`}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="Bytes transferred"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={result.percent ?? undefined}
                aria-valuetext={`${result.percent === null ? "Size unavailable" : result.percent + "% of bytes transferred"}. ${result.completed} of ${result.total} files completed`}
                className="h-2 overflow-hidden rounded-full bg-[var(--color-bg-tertiary)]"
              >
                <div
                  className={`h-full rounded-full ${result.failed || result.mismatched ? "bg-[var(--color-error)]" : "bg-[var(--color-primary)]"}`}
                  style={{ width: `${result.percent ?? 0}%` }}
                />
              </div>
            </>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            {jobs.length > 0 && (
              <p>
                {result.percent !== null &&
                  `${formatBytes(result.bytesDone)} / ${formatBytes(result.bytesTotal)} · `}
                {done && (
                  <>
                    <strong>
                      {result.successPercent}%{" "}
                      {result.mismatched ? "files completed" : "file success"}
                    </strong>
                    {" · "}
                  </>
                )}
                {result.failed} failed · {result.cancelled} cancelled ·{" "}
                {result.verified} checksum verified
                {result.mismatched > 0 &&
                  ` · ${result.mismatched} checksum mismatch`}
                {result.completed > result.verified + result.mismatched &&
                  ` · ${result.completed - result.verified - result.mismatched} completed without checksum evidence`}
              </p>
            )}
            <div className="flex flex-wrap gap-1">
              {!error &&
                controls.map(({ command, label, eligible, icon: Icon }) => {
                  const available = (job: WorkspaceJob) =>
                    job.status_available !== false && eligible(job);
                  return (
                    jobs.some(available) && (
                      <Button
                        key={command}
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => action(command, jobs.filter(available))}
                      >
                        <Icon className="h-3 w-3 mr-1" />
                        {label}
                      </Button>
                    )
                  );
                })}
              {!error &&
                jobs.some(
                  (j) =>
                    j.status === "conflict" && j.status_available !== false,
                ) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      window.dispatchEvent(
                        new CustomEvent("ufop:show-workspace"),
                      );
                      setTimeout(
                        () =>
                          window.dispatchEvent(
                            new CustomEvent("ufop:open-transfer-queue"),
                          ),
                        0,
                      );
                    }}
                  >
                    Resolve conflicts
                  </Button>
                )}
              {session && (
                <Button size="sm" variant="ghost" onClick={openFolders}>
                  <FolderOpen className="h-3 w-3 mr-1" />
                  Show folders
                </Button>
              )}
              {jobs.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={details}
                  aria-controls="transfer-file-results"
                  onClick={() => setDetailsFor(details ? null : reportScope)}
                >
                  {details ? "Hide files" : "File results"}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={saveReport}
              >
                Save report
              </Button>
            </div>
          </div>
          {details && jobs.length > 0 && (
            <TransferFileResults
              key={reportScope}
              jobs={jobs}
              busy={busy}
              onRetry={
                error ? undefined : (job) => action("retry_transfer", [job])
              }
            />
          )}
        </>
      )}
      {unsaved && (
        <p className="text-xs" role="alert">
          Transfer history could not be saved locally. Use Save report before
          closing.
        </p>
      )}
      {(queueError || actionError?.scope === reportScope) && (
        <p
          role="alert"
          className="break-all text-xs text-[color:var(--color-error)]"
        >
          {actionError?.scope === reportScope
            ? actionError.message
            : queueError}
        </p>
      )}
      {report?.scope === reportScope && (
        <p role="status" className="text-xs break-all">
          {report.message}
        </p>
      )}
      {!hasWork && (
        <p className="text-xs text-[color:var(--color-text-secondary)]">
          Choose a source and destination, then start a transfer. Progress and
          the final report stay here.
        </p>
      )}
    </section>
  );
}

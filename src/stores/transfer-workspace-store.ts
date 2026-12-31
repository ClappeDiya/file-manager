import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { isBackendAvailable, tauriInvoke } from "@/hooks/use-tauri";
import { useFileManagerStore, paneLabel } from "@/stores/file-manager-store";
import { resolveItems, transferItems } from "@/lib/location-provider";
import { isRemotePath, parentLocation } from "@/lib/location";

export interface WorkspaceJob {
  id: string;
  source_path: string;
  dest_path: string;
  total_bytes: number;
  transferred_bytes: number;
  status: string;
  error_message: string | null;
  source_checksum?: string | null;
  dest_checksum?: string | null;
  speed_bps?: number;
  eta_seconds?: number | null;
  external?: boolean;
  status_available?: boolean;
}
export interface TransferSession {
  id: string;
  source: string;
  destination: string;
  sourceFolder: string;
  sources?: string[];
  destinationPaths?: string[];
  kept?: string[];
  mode: "copy" | "move";
  jobs: WorkspaceJob[];
  foldersCreated: number;
  movedCount: number;
  createdAt: string;
}
interface TransferWorkspaceState {
  unsaved: boolean;
  sessions: TransferSession[];
  selectedId: string | null;
  select: (id: string | null) => void;
  add: (session: TransferSession) => void;
  updateJobs: (jobs: WorkspaceJob[]) => void;
}
type SavedWorkspace = Pick<TransferWorkspaceState, "sessions" | "selectedId">;

// Compare the whole flat IPC record, including fields used only in JSON reports.
function reconcileJob(saved: WorkspaceJob, current?: WorkspaceJob) {
  if (!current) {
    if (
      saved.status === "completed" ||
      saved.status === "cancelled" ||
      saved.status_available === false
    )
      return saved;
    return { ...saved, status_available: false };
  }
  if (saved.status_available === true) {
    let changed = false;
    for (const key in current) {
      const field = key as keyof WorkspaceJob;
      if (current[field] !== saved[field]) {
        changed = true;
        break;
      }
    }
    if (
      !changed &&
      Object.keys(saved).length === Object.keys(current).length + 1
    )
      return saved;
  }
  return { ...current, status_available: true };
}

export const useTransferWorkspace = create<TransferWorkspaceState>()<
  [["zustand/persist", SavedWorkspace]]
>((setLocal, get, api) => {
  const storage = createJSONStorage<SavedWorkspace>(() => localStorage);
  return persist<TransferWorkspaceState, [], [], SavedWorkspace>(
    (set) => ({
      unsaved: false,
      sessions: [],
      selectedId: null,
      select: (selectedId) => set({ selectedId }),
      add: (session) =>
        set((s) => ({
          sessions: [session, ...s.sessions].slice(0, 50),
          selectedId: session.id,
        })),
      updateJobs: (jobs) => {
        const previous = get().sessions;
        if (!previous.length) return;
        const byId = new Map(jobs.map((job) => [job.id, job]));
        const sessions = previous.map((session) => {
          let updated: WorkspaceJob[] | undefined;
          session.jobs.forEach((job, index) => {
            const next = reconcileJob(job, byId.get(job.id));
            if (next !== job) {
              updated ??= session.jobs.slice();
              updated[index] = next;
            }
          });
          return updated ? { ...session, jobs: updated } : session;
        });
        // Zustand persist writes even when a setter returns the previous state.
        if (sessions.some((session, i) => session !== previous[i]))
          set({ sessions });
      },
    }),
    {
      name: "ufop-transfer-workspace",
      version: 1,
      partialize: ({ sessions, selectedId }) => ({ sessions, selectedId }),
      // A saved job id is not evidence that the new process owns the job.
      merge: (saved, state) => {
        const history = saved as SavedWorkspace | undefined;
        if (!history) return state;
        return {
          ...state,
          selectedId: history.selectedId,
          sessions: history.sessions.map((session) => ({
            ...session,
            jobs: session.jobs.map((job) => reconcileJob(job)),
          })),
        };
      },
      storage: {
        getItem: (name) => storage?.getItem(name) ?? null,
        removeItem: (name) => storage?.removeItem(name),
        setItem: (name, value) => {
          // Enqueue has succeeded. A full history cache must never turn it
          // into a failed copy or stop live updates. Keep the last good save.
          let unsaved = !storage;
          try {
            storage?.setItem(name, value);
          } catch {
            unsaved = true;
          }
          if (get().unsaved !== unsaved) setLocal({ unsaved });
        },
      },
    },
  )(setLocal, get, api);
});

/** Accept a real queue identity, then hand off to the visible workspace.
 * Local jobs always run through the chunked, checksum-verified engine. */
export function queueWorkspaceTransfer(
  source: string,
  destination: string,
  mode: "copy" | "move",
) {
  return queueWorkspaceItems([source], destination, mode);
}

export async function queueWorkspaceItems(
  sources: string[],
  destination: string,
  mode: "copy" | "move",
): Promise<TransferSession> {
  if (!isBackendAvailable())
    throw new Error(
      "Open the desktop app to start a transfer. This browser view has no filesystem connection.",
    );
  if (!sources.length) throw new Error("Choose at least one source.");
  const source = sources[0];
  let jobs: WorkspaceJob[],
    foldersCreated: number,
    movedCount = 0;
  let sourceIsDir = false;
  let destinationPaths: string[] = [];
  let kept: string[] = [];
  if (sources.some(isRemotePath) || isRemotePath(destination)) {
    const items = await resolveItems(sources);
    sourceIsDir = items[0]?.is_dir ?? false;
    const out = await transferItems(items, destination, mode);
    jobs = out.jobs as WorkspaceJob[];
    foldersCreated = out.folders_created;
    movedCount = out.moved.length;
    kept = out.kept ?? [];
  } else {
    const meta = await tauriInvoke<{ is_dir: boolean }>("get_file_metadata", {
      path: source,
    });
    sourceIsDir = meta.is_dir;
    const out = await tauriInvoke<{
      jobs: WorkspaceJob[];
      folders_created: number;
      dest_paths: string[];
    }>("enqueue_local_transfer", {
      sourcePaths: sources,
      destDir: destination,
      mode,
    });
    if (
      !out ||
      !Array.isArray(out.jobs) ||
      !Array.isArray(out.dest_paths) ||
      out.dest_paths.length === 0
    )
      throw new Error(
        "The transfer was not accepted. Check both folders and try again.",
      );
    jobs = out.jobs;
    foldersCreated = out.folders_created;
    destinationPaths = out.dest_paths;
  }
  const sourceFolder =
    sources.length === 1 && sourceIsDir && mode === "copy"
      ? source
      : parentLocation(source);
  const session: TransferSession = {
    id: crypto.randomUUID(),
    source,
    sources,
    destination,
    sourceFolder,
    destinationPaths,
    kept,
    mode,
    jobs,
    foldersCreated,
    movedCount,
    createdAt: new Date().toISOString(),
  };
  useTransferWorkspace.getState().add(session);
  const files = useFileManagerStore.getState();
  if (files.singlePaneMode) files.toggleSinglePaneMode();
  for (const [index, path] of [
    [0, sourceFolder],
    [1, destination],
  ] as const) {
    const tab = files.getActiveTab(index);
    if (tab) files.navigateTab(index, tab.id, path, paneLabel(path));
  }
  window.dispatchEvent(new CustomEvent("ufop:show-workspace"));
  return session;
}

/** Desktop updater state and Tauri plugin integration. */

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Update } from "@tauri-apps/plugin-updater";
import { isTauriAvailable, tauriInvokeSafe } from "@/hooks/use-tauri";
import { errorText } from "@/lib/error-text";
import { inBlackout, loadManagedSettings, type ManagedUpdates } from "@/lib/managed-settings";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UpdateChannel = "stable" | "beta";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "up-to-date"
  | "error"
  | "rolled-back";

export interface UpdateInfo {
  version: string;
  date: string;
  body: string;
  /** Download URL (platform-specific) */
  url?: string;
}

export interface UpdateProgress {
  /** Bytes downloaded so far */
  downloaded: number;
  /** Total bytes to download (0 if unknown) */
  total: number;
  /** Download percentage (0-100) */
  percent: number;
}

// ---------------------------------------------------------------------------
// Tauri API bridge (lazy-loaded to avoid errors in web mode)
// ---------------------------------------------------------------------------

async function checkForDesktopUpdate(): Promise<Update | null> {
  if (!isTauriAvailable()) return null;
  const { check } = await import("@tauri-apps/plugin-updater");
  return check({ timeout: 15_000 });
}

function updateInfoFrom(update: Update): UpdateInfo {
  return { version: update.version, date: update.date ?? "", body: update.body ?? "" };
}

// ---------------------------------------------------------------------------
// Rollback tracking
// ---------------------------------------------------------------------------

interface RollbackInfo {
  previousVersion: string;
  rolledBackAt: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

interface UpdaterState {
  /** Current update status */
  status: UpdateStatus;
  /** Info about available update (if any) */
  updateInfo: UpdateInfo | null;
  /** Download progress */
  progress: UpdateProgress;
  /** Error message (if status is "error") */
  error: string | null;
  /** Selected update channel */
  channel: UpdateChannel;
  /** Whether to auto-check for updates */
  autoCheck: boolean;
  /** Whether to auto-download updates */
  autoDownload: boolean;
  /** Last time updates were checked */
  lastChecked: string | null;
  /** Rollback info (if available) */
  rollbackInfo: RollbackInfo | null;
  /** Previous installed version for rollback */
  previousVersion: string | null;
  /** Update settings set by the organization's console (not persisted). */
  managed: ManagedUpdates | null;

  // Actions
  checkForUpdates: () => Promise<void>;
  downloadAndInstall: () => Promise<void>;
  setChannel: (channel: UpdateChannel) => void;
  /** Apply (or clear) the console's update settings. */
  applyManaged: (managed: ManagedUpdates | null) => void;
  setAutoCheck: (autoCheck: boolean) => void;
  setAutoDownload: (autoDownload: boolean) => void;
  rollback: () => Promise<void>;
  dismiss: () => void;
}

export const useUpdater = create<UpdaterState>()(
  persist(
    (set, get) => ({
      status: "idle",
      updateInfo: null,
      progress: { downloaded: 0, total: 0, percent: 0 },
      error: null,
      channel: "stable",
      autoCheck: true,
      autoDownload: false,
      lastChecked: null,
      rollbackInfo: null,
      previousVersion: null,
      managed: null,

      checkForUpdates: async () => {
        const { status } = get();
        if (status === "checking" || status === "downloading" || status === "installing") {
          return; // Already in progress
        }

        set({ status: "checking", error: null });

        try {
          const update = await checkForDesktopUpdate();

          const now = new Date().toISOString();
          if (update) {
            const updateInfo = updateInfoFrom(update);
            await update.close();
            set({ status: "available", updateInfo, lastChecked: now });

            // Auto-download if enabled
            const { autoDownload } = get();
            if (autoDownload) {
              get().downloadAndInstall();
            }
          } else {
            set({
              status: "up-to-date",
              updateInfo: null,
              lastChecked: now,
            });
          }
        } catch (err) {
          set({
            status: "error",
            error: errorText(err, "Update check failed"),
            updateInfo: null,
            lastChecked: new Date().toISOString(),
          });
        }
      },

      downloadAndInstall: async () => {
        const { status, updateInfo, managed } = get();
        if (status !== "available" || !updateInfo) return;
        if (inBlackout(managed?.blackout)) {
          set({ error: `Updates are paused by your organization until ${managed!.blackout!.end}` });
          return;
        }

        set({
          status: "downloading",
          progress: { downloaded: 0, total: 0, percent: 0 },
          error: null,
        });

        try {
          const update = await checkForDesktopUpdate();
          if (!update) {
            set({ status: "up-to-date", updateInfo: null });
            return;
          }

          try {
            if (update.version !== updateInfo.version) {
              set({ status: "available", updateInfo: updateInfoFrom(update) });
              return;
            }

            set({ previousVersion: update.currentVersion });
            let total = 0;
            let downloaded = 0;
            await update.downloadAndInstall((event) => {
              if (event.event === "Started") total = event.data.contentLength ?? 0;
              if (event.event === "Progress") downloaded += event.data.chunkLength;
              if (event.event === "Finished") set({ status: "installing" });
              set({ progress: {
                downloaded,
                total: event.event === "Finished" ? downloaded : total,
                percent: event.event === "Finished" ? 100 : total > 0 ? Math.min(100, Math.round(downloaded * 100 / total)) : 0,
              } });
            });
            set({ status: "ready" });
          } finally {
            await update.close().catch(() => undefined);
          }
        } catch (err) {
          set({ status: "error", error: errorText(err, "Update installation failed") });
        }
      },

      setChannel: (channel: UpdateChannel) => {
        if (get().managed?.channel) return;
        set({ channel });
      },

      applyManaged: (managed) => {
        set({ managed });
        if (managed?.channel && managed.channel !== get().channel) {
          set({ channel: managed.channel });
        }
        if (managed?.autoCheck !== null && managed?.autoCheck !== undefined) set({ autoCheck: managed.autoCheck });
      },

      setAutoCheck: (autoCheck: boolean) => {
        const m = get().managed;
        if (m?.autoCheck !== null && m?.autoCheck !== undefined) return;
        set({ autoCheck });
      },
      setAutoDownload: (autoDownload: boolean) => set({ autoDownload }),

      rollback: async () => {
        set({ status: "error", error: "Automatic rollback is unavailable. Reinstall the previous signed release to roll back." });
      },

      dismiss: () => {
        set({
          status: "idle",
          error: null,
          updateInfo: null,
          progress: { downloaded: 0, total: 0, percent: 0 },
        });
      },
    }),
    {
      name: "ufop-updater",
      partialize: (state) => ({
        channel: state.channel,
        autoCheck: state.autoCheck,
        autoDownload: state.autoDownload,
        lastChecked: state.lastChecked,
        previousVersion: state.previousVersion,
        rollbackInfo: state.rollbackInfo,
      }),
    },
  ),
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Start periodic checks only after loading the saved desktop privacy setting. */
export function initAutoUpdateCheck(intervalMs = 4 * 60 * 60 * 1000): () => void {
  if (!isTauriAvailable()) return () => undefined;

  let stopped = false;
  const checkWhenDue = async () => {
    const [managed, privacy] = await Promise.all([
      loadManagedSettings(),
      tauriInvokeSafe<{ auto_update_check: boolean } | null>("get_privacy_settings", undefined, null),
    ]);
    if (stopped) return;
    useUpdater.getState().applyManaged(managed?.updates ?? null);
    const state = useUpdater.getState();
    const lastChecked = Date.parse(state.lastChecked ?? "") || 0;
    if (privacy?.auto_update_check && state.autoCheck && Date.now() - lastChecked >= intervalMs) {
      await state.checkForUpdates();
    }
  };

  void checkWhenDue();
  const timer = setInterval(() => { void checkWhenDue(); }, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadEvent } from "@tauri-apps/plugin-updater";
import { initAutoUpdateCheck, useUpdater } from "@/lib/updater";

const { check, invoke } = vi.hoisted(() => ({ check: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const update = {
  version: "0.2.0",
  currentVersion: "0.1.5",
  close: vi.fn().mockResolvedValue(undefined),
  downloadAndInstall: vi.fn(),
};

beforeEach(() => {
  check.mockReset();
  invoke.mockReset();
  invoke.mockImplementation(async (command: string) => command === "get_privacy_settings"
    ? { auto_update_check: false }
    : null);
  update.close.mockClear();
  update.downloadAndInstall.mockReset();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  useUpdater.setState({ status: "idle", updateInfo: null, lastChecked: null, error: null, previousVersion: null, managed: null, autoCheck: true, autoDownload: false });
});

afterEach(() => vi.unstubAllGlobals());

describe("desktop updates", () => {
  it("rechecks the channel after an earlier check found no update", async () => {
    check.mockResolvedValueOnce(null).mockResolvedValueOnce(update);
    await useUpdater.getState().checkForUpdates();
    expect(useUpdater.getState().status).toBe("up-to-date");
    await useUpdater.getState().checkForUpdates();
    expect(useUpdater.getState().updateInfo?.version).toBe("0.2.0");
    expect(update.close).toHaveBeenCalledOnce();
  });

  it("shows a failed check and can recover on retry", async () => {
    check.mockRejectedValueOnce(new Error("Release service unavailable")).mockResolvedValueOnce(update);
    await useUpdater.getState().checkForUpdates();
    expect(useUpdater.getState()).toMatchObject({ status: "error", error: "Release service unavailable" });
    await useUpdater.getState().checkForUpdates();
    expect(useUpdater.getState().status).toBe("available");
  });

  it("keeps the size from the start event while progress arrives", async () => {
    check.mockResolvedValue(update);
    update.downloadAndInstall.mockImplementation(async (emit: (event: DownloadEvent) => void) => {
      emit({ event: "Started", data: { contentLength: 100 } });
      emit({ event: "Progress", data: { chunkLength: 60 } });
      expect(useUpdater.getState().progress).toEqual({ downloaded: 60, total: 100, percent: 60 });
      emit({ event: "Progress", data: { chunkLength: 40 } });
      emit({ event: "Finished" });
    });
    await useUpdater.getState().checkForUpdates();
    await useUpdater.getState().downloadAndInstall();
    expect(useUpdater.getState()).toMatchObject({ status: "ready", previousVersion: "0.1.5", progress: { percent: 100 } });
  });

  it("requires a fresh confirmation if the available version changes before installation", async () => {
    check.mockResolvedValueOnce(update).mockResolvedValueOnce({ ...update, version: "0.3.0" });
    await useUpdater.getState().checkForUpdates();
    await useUpdater.getState().downloadAndInstall();
    expect(update.downloadAndInstall).not.toHaveBeenCalled();
    expect(useUpdater.getState()).toMatchObject({ status: "available", updateInfo: { version: "0.3.0" } });
  });

  it("reads the saved privacy preference before starting update checks", async () => {
    const stop = initAutoUpdateCheck();
    try {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("get_privacy_settings", undefined));
      expect(check).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});

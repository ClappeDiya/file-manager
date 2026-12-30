import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useTransferPolling } from "@/hooks/use-transfer-polling";
import { TransferWorkspace } from "@/components/transfer-workspace";
import { transferSummary } from "@/lib/transfer-progress";
import {
  useTransferWorkspace,
  type WorkspaceJob,
  type TransferSession,
} from "@/stores/transfer-workspace-store";
import { SimpleSidebar } from "@/components/simple-mode/simple-sidebar";
import { useUIStore } from "@/stores/ui-store";
import { useFocusTrap } from "@/hooks/use-focus-trap";
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
vi.mock("@/lib/folder-picker", () => ({
  pickSaveFile: vi.fn(async () => "/reports/transfer.json"),
}));
const job = (
  id: string,
  status = "active",
  done = 0,
  total = 100,
): WorkspaceJob => ({
  id,
  source_path: `/source/${id}`,
  dest_path: `/destination/${id}`,
  total_bytes: total,
  transferred_bytes: done,
  status,
  error_message: null,
});
const session = (jobs: WorkspaceJob[]): TransferSession => ({
  id: "session",
  source: "/source",
  sourceFolder: "/source",
  destination: "/destination",
  jobs,
  mode: "copy",
  foldersCreated: 2,
  movedCount: 0,
  createdAt: new Date().toISOString(),
});
beforeEach(() => {
  invoke.mockReset();
  useTransferWorkspace.setState({ sessions: [], selectedId: null });
  useUIStore.setState({ appMode: "simple" });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});
describe("truthful transfer results", () => {
  it("weights progress by bytes rather than giving small files equal weight", () => {
    expect(
      transferSummary([
        job("small", "completed", 1, 1),
        job("large", "active", 0, 99),
      ]).percent,
    ).toBe(1);
  });
  it("keeps progress separate from completed-file success and checksum evidence", () => {
    const result = transferSummary([
      job("a", "completed", 100),
      job("b", "failed", 50),
      job("c", "cancelled", 0),
      job("d", "active", 50),
    ]);
    expect(result).toMatchObject({
      percent: 50,
      successPercent: 25,
      completed: 1,
      failed: 1,
      cancelled: 1,
      verified: 0,
      settled: false,
    });
  });
  it("never infers verification from a requested flag or a completed state", () => {
    expect(
      transferSummary([
        {
          ...job("a", "completed", 100),
          source_checksum: "one",
          dest_checksum: "two",
        },
      ]).verified,
    ).toBe(0);
    expect(
      transferSummary([
        {
          ...job("a", "completed", 100),
          source_checksum: "one",
          dest_checksum: "one",
        },
      ]).verified,
    ).toBe(1);
  });
  it("does not invent a percentage before the size is known", () => {
    render(
      <TransferWorkspace
        jobs={[job("a", "queued", 0, 0)]}
        error={null}
        onNewTransfer={vi.fn()}
      />,
    );
    expect(screen.getByRole("progressbar")).not.toHaveAttribute(
      "aria-valuenow",
    );
    expect(screen.getByText("Calculating size…")).toBeInTheDocument();
  });
  it("clamps byte progress to the measured total", () => {
    expect(transferSummary([job("a", "active", 500, 100)]).percent).toBe(100);
    expect(transferSummary([job("a", "active", -5, 100)]).percent).toBe(0);
  });
  it("retains mixed failure results and exports the same underlying jobs", async () => {
    const jobs = [
      job("a", "completed", 100),
      { ...job("b", "failed", 0), error_message: "Disk full" },
    ];
    useTransferWorkspace.getState().add(session(jobs));
    render(
      <TransferWorkspace jobs={jobs} error={null} onNewTransfer={vi.fn()} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Finished with failures",
    );
    expect(screen.getByText("50% file success")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "50",
    );
    fireEvent.click(screen.getByRole("button", { name: "File results" }));
    expect(screen.getByText("Disk full")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save report" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "save_transfer_report",
        expect.objectContaining({ path: "/reports/transfer.json" }),
      ),
    );
    const content = JSON.parse(
      invoke.mock.calls.find(([cmd]) => cmd === "save_transfer_report")![1]
        .content,
    );
    expect(content.result.successPercent).toBe(50);
    expect(content.jobs).toEqual(jobs);
    expect(
      screen.getByText("Report saved to /reports/transfer.json"),
    ).toBeInTheDocument();
    act(() =>
      useTransferWorkspace
        .getState()
        .add({ ...session([job("new")]), id: "new-session" }),
    );
    expect(
      screen.queryByText("Report saved to /reports/transfer.json"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("list", { name: "Individual file results" }),
    ).not.toBeInTheDocument();
  });
  it("shows stale status explicitly instead of claiming a fresh success", () => {
    useTransferWorkspace.getState().add(session([job("a", "completed", 100)]));
    render(
      <TransferWorkspace
        jobs={[]}
        error="Connection lost"
        onNewTransfer={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Status unavailable");
    expect(screen.getByRole("alert")).toHaveTextContent("Connection lost");
  });
  it("shows a warning if a completed move kept its source", () => {
    const jobs = [
      {
        ...job("a", "completed", 100),
        error_message: "Copied; original kept: permission denied",
      },
    ];
    render(
      <TransferWorkspace jobs={jobs} error={null} onNewTransfer={vi.fn()} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Finished with warnings",
    );
  });
  it("marks an unfinished saved transfer unavailable when it disappears from the queue", () => {
    useTransferWorkspace.getState().add(session([job("a", "active", 50)]));
    useTransferWorkspace.getState().updateJobs([]);
    render(
      <TransferWorkspace jobs={[]} error={null} onNewTransfer={vi.fn()} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Status unavailable");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "no longer in the current queue",
    );
    expect(
      screen.queryByRole("button", { name: "Pause" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    useTransferWorkspace.getState().updateJobs([job("a", "active", 75)]);
    expect(
      useTransferWorkspace.getState().sessions[0].jobs[0].status_available,
    ).toBe(true);
  });
  it("keeps a mixed-warning transfer in progress until its remaining files settle", () => {
    render(
      <TransferWorkspace
        jobs={[
          { ...job("a", "completed", 100), error_message: "Original kept" },
          job("b", "active", 50),
        ]}
        error={null}
        onNewTransfer={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Transfer has warnings",
    );
    expect(screen.queryByText(/file success/)).not.toBeInTheDocument();
  });
  it("retries only failed controllable jobs and surfaces a rejected retry", async () => {
    invoke.mockResolvedValue(false);
    render(
      <TransferWorkspace
        jobs={[job("a", "failed"), job("b", "completed", 100)]}
        error={null}
        onNewTransfer={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry failed" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("retry limit");
    expect(invoke.mock.calls).toEqual([["retry_transfer", { jobId: "a" }]]);
  });
  it("does not hide cancelled items in a 100% success claim", () => {
    render(
      <TransferWorkspace
        jobs={[job("a", "completed", 100), job("b", "cancelled")]}
        error={null}
        onNewTransfer={vi.fn()}
      />,
    );
    expect(screen.getByText("50% file success")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Transfer cancelled");
  });
  it("polls without overlap and refreshes the destination when a file completes", async () => {
    vi.useFakeTimers();
    try {
      let resolve!: (jobs: WorkspaceJob[]) => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      const refresh = vi.fn();
      window.addEventListener("ufop:refresh-directory", refresh);
      function Poller() {
        useTransferPolling();
        return null;
      }
      const view = render(<Poller />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolve([job("a", "completed", 100)]);
      });
      expect(refresh).toHaveBeenCalledOnce();
      invoke.mockResolvedValue([job("a", "completed", 100)]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(refresh).toHaveBeenCalledOnce();
      invoke.mockResolvedValue([
        job("a", "completed", 100),
        job("cancelled", "cancelled", 30),
      ]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(refresh).toHaveBeenCalledTimes(2);
      view.unmount();
      window.removeEventListener("ufop:refresh-directory", refresh);
    } finally {
      vi.useRealTimers();
    }
  });
});
describe("dashboard navigation and focus", () => {
  it("shows grouped action labels in both modes, including backup and restore", () => {
    const view = render(
      <SimpleSidebar activeSection="files" onSectionChange={vi.fn()} />,
    );
    expect(
      screen.getByRole("button", { name: "Backups & Restore" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "File operations" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Files" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    act(() => useUIStore.getState().setAppMode("advanced"));
    view.rerender(
      <SimpleSidebar activeSection="files" onSectionChange={vi.fn()} />,
    );
    expect(
      screen.getByRole("button", { name: "Backups & Restore" }),
    ).toBeVisible();
  });
  it("does not reset input focus when a modal callback changes identity", async () => {
    const close = vi.fn();
    function Dialog({ value }: { value: string }) {
      const ref = useFocusTrap<HTMLDivElement>({
        active: true,
        onEscape: () => close(value),
      });
      return (
        <div ref={ref}>
          <input aria-label="First" />
          <input aria-label="Second" />
        </div>
      );
    }
    const view = render(<Dialog value="before" />);
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "First" })).toHaveFocus(),
    );
    screen.getByRole("textbox", { name: "Second" }).focus();
    view.rerender(<Dialog value="after" />);
    await new Promise((r) => requestAnimationFrame(r));
    expect(screen.getByRole("textbox", { name: "Second" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledWith("after");
  });
});
describe("reviewing a transfer", () => {
  const show = (jobs: WorkspaceJob[], error: string | null = null) =>
    render(
      <TransferWorkspace jobs={jobs} error={error} onNewTransfer={vi.fn()} />,
    );
  const click = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name }));

  it("does not round partial success up to 100% or count an unknown file as finished", () => {
    const done = Array.from({ length: 200 }, (_, i) =>
      job(String(i), "completed", 100),
    );
    expect(
      transferSummary([...done, job("lost", "failed")]).successPercent,
    ).toBe(99);
    expect(
      transferSummary([...done, job("pending", "active", 0, 0)]).percent,
    ).toBeNull();
    expect(transferSummary([job("lost", "failed", 0, 0)]).percent).toBeNull();
    expect(transferSummary([job("empty", "completed", 0, 0)]).percent).toBe(
      100,
    );
  });

  it("describes server-only moves without inventing a folder or byte transfer", () => {
    useTransferWorkspace
      .getState()
      .add({ ...session([]), mode: "move", movedCount: 3, foldersCreated: 0 });
    show([]);
    expect(screen.getByText(/3 items moved on the server/)).toBeVisible();
    expect(
      screen.queryByText(/Folders ready|0 of 0|Calculating size/),
    ).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("shows the active file and only its own ETA while progress is live", () => {
    const jobs = [
      { ...job("movie.mkv", "active", 42), speed_bps: 2, eta_seconds: 29 },
      job("other", "queued"),
    ];
    const view = show(jobs);
    expect(screen.getByText(/movie.mkv/)).toBeVisible();
    expect(screen.getByText(/29s remaining/)).toBeVisible();
    view.rerender(
      <TransferWorkspace jobs={jobs} error="Offline" onNewTransfer={vi.fn()} />,
    );
    expect(screen.queryByText(/remaining|B\/s/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  it("distinguishes checksum mismatches from missing evidence, in the display and report", async () => {
    const jobs = [
      {
        ...job("bad", "completed", 100),
        source_checksum: "abc",
        dest_checksum: "def",
      },
      job("unknown", "completed", 100),
    ];
    show(jobs);
    expect(screen.getByRole("status")).toHaveTextContent(/checksum mismatch/i);
    expect(
      screen.getByText(/1 completed without checksum evidence/),
    ).toBeVisible();
    click("File results");
    expect(screen.getByText(/Checksums differ/)).toBeVisible();
    click("Save report");
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    expect(JSON.parse(invoke.mock.calls[0][1].content).result).toMatchObject({
      mismatched: 1,
      verified: 0,
    });
  });

  it("pages long results, searches paths and errors, and narrows attention without truncating exports", async () => {
    const jobs = [
      ...Array.from({ length: 1000 }, (_, i) =>
        job(String(i), "completed", 100),
      ),
      { ...job("last", "failed"), error_message: "Disk full" },
      { ...job("warning", "completed", 100), error_message: "Original kept" },
      job("cancelled", "cancelled"),
    ];
    show(jobs);
    click("File results");
    expect(screen.getAllByRole("listitem")).toHaveLength(50);
    click("Last page");
    expect(screen.getByText("Disk full")).toBeVisible();
    fireEvent.click(screen.getByRole("checkbox", { name: /Needs attention/ }));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    const search = screen.getByRole("searchbox");
    for (const value of ["DISK", "/destination/last", "source/last"]) {
      fireEvent.change(search, { target: { value } });
      expect(screen.getAllByRole("listitem")).toHaveLength(1);
      expect(screen.getByText("Disk full")).toBeVisible();
    }
    click("Save report");
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    expect(JSON.parse(invoke.mock.calls[0][1].content).jobs).toHaveLength(
      jobs.length,
    );
    fireEvent.change(search, { target: { value: "no such file" } });
    expect(screen.getByText(/No matching files/)).toBeVisible();
  });

  it("retries a single eligible file and never submits stale or connector jobs", async () => {
    const jobs = [
      job("first", "failed"),
      job("second", "failed"),
      { ...job("remote", "failed"), external: true },
    ];
    useTransferWorkspace
      .getState()
      .add(session([...jobs, job("expired", "failed")]));
    useTransferWorkspace.getState().updateJobs(jobs);
    show(jobs);
    click("File results");
    expect(screen.getAllByRole("button", { name: /^Retry file/ })).toHaveLength(
      2,
    );
    click("Retry file /source/second");
    await waitFor(() =>
      expect(invoke.mock.calls).toEqual([
        ["retry_transfer", { jobId: "second" }],
      ]),
    );
  });

  it("continues after retry refusal and keeps the error tied to the selected report", async () => {
    const jobs = [
      job("a", "failed"),
      job("b", "failed"),
      { ...job("c", "failed"), external: true },
    ];
    invoke.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    useTransferWorkspace.getState().add(session(jobs));
    show(jobs);
    click("Retry failed");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /1 of 2.*\/source\/a.*retry limit/i,
    );
    expect(invoke.mock.calls).toEqual([
      ["retry_transfer", { jobId: "a" }],
      ["retry_transfer", { jobId: "b" }],
    ]);
    act(() => useTransferWorkspace.getState().select(null));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears earlier report success if a later save fails", async () => {
    invoke
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({
        message: "Could not save",
        advice: "Check the disk",
      });
    show([job("one", "completed", 100)]);
    click("Save report");
    expect(await screen.findByText(/Report saved to/)).toBeVisible();
    click("Save report");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Check the disk",
    );
    expect(screen.queryByText(/Report saved to/)).toBeNull();
  });

  it("waits for a live poll before offering actions on restored jobs", async () => {
    const jobs = [job("a", "failed"), job("b", "paused")];
    useTransferWorkspace.getState().add(session(jobs));
    await useTransferWorkspace.persist.rehydrate();
    show([]);
    expect(screen.queryByRole("button", { name: "Retry failed" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    act(() => useTransferWorkspace.getState().updateJobs(jobs));
    expect(screen.getByRole("button", { name: "Resume" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry failed" })).toBeVisible();
  });

  it("keeps unchanged snapshots out of storage and still records late evidence", () => {
    const jobs = [job("a", "completed", 100)];
    const store = useTransferWorkspace.getState();
    store.add(session(jobs));
    store.updateJobs(jobs);
    const write = vi.spyOn(localStorage, "setItem");
    try {
      store.updateJobs([{ ...jobs[0] }]);
      expect(write).not.toHaveBeenCalled();
      store.updateJobs([
        { ...jobs[0], source_checksum: "abc", dest_checksum: "abc" },
      ]);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  });

  it("keeps accepted work visible when the session exceeds storage quota", () => {
    const write = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    try {
      const store = useTransferWorkspace.getState();
      store.add(session([job("a")]));
      store.updateJobs([job("a", "active", 75)]);
      show([]);
      expect(screen.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "75",
      );
      expect(screen.getByText(/Save report.*before closing/)).toBeVisible();
    } finally {
      write.mockRestore();
    }
  });
});

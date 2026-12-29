import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileChange } from "../src/file-diff";
import { BOT_CHANGE_PAGE_SIZE, type ArchivedChangePage } from "../src/gui/transcript";
import { tempHome, type TempHome } from "./helpers";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  listeners: new Map<string, (...args: any[]) => any>(),
  run: vi.fn(),
  windows: [] as any[],
  login: vi.fn(),
  logout: vi.fn(),
  accountCredential: vi.fn(),
  saveWorkspaceModelSelection: vi.fn(),
  userData: "",
  undo: vi.fn(),
  folder: {} as { workspace?: string; folderGrantVersion?: string },
  messageBox: vi.fn(),
  notices: [] as Array<{ body: string; click: () => void }>,
  focused: true,
}));

vi.mock("electron", () => ({
  app: { whenReady: () => Promise.resolve(), on: vi.fn(), exit: vi.fn(), setName: vi.fn(), getPath: () => mocks.userData },
  Menu: { buildFromTemplate: vi.fn((template) => template), setApplicationMenu: vi.fn() },
  nativeTheme: { themeSource: "system" },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    constructor() { super(); mocks.windows.push(this); }
    removeMenu() {}
    focus() {}
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return false; }
    isFocused() { return mocks.focused; }
    isMinimized() { return false; }
    show() {}
    flashFrame = vi.fn();
  },
  Notification: class {
    static isSupported() { return true; }
    private click = () => {};
    constructor(private readonly options: { body: string }) {}
    on(_event: string, click: () => void) { this.click = click; }
    show() { mocks.notices.push({ body: this.options.body, click: this.click }); }
    close() {}
  },
  ipcMain: {
    handle: (name: string, handler: (...args: any[]) => any) => mocks.handlers.set(name, handler),
    on: (name: string, handler: (...args: any[]) => any) => mocks.listeners.set(name, handler),
  },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  dialog: { showMessageBox: mocks.messageBox }, net: {}, shell: {},
}));

vi.mock("../src/account", () => ({ loginDeepSeek: mocks.login, logoutDeepSeek: mocks.logout }));
vi.mock("../src/credentials", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/credentials")>(), loadAccountCredential: mocks.accountCredential,
}));

vi.mock("../src/gui/controller", () => ({
  LANGUAGES: ["en"],
  GuiController: class {
    language = "en";
    config = { model: "deepseek-v4-pro", reasoningEffort: "high" };
    saveWorkspaceModelSelection(selection: { field: string; model?: string; reasoningEffort?: string }) {
      mocks.saveWorkspaceModelSelection(selection);
      this.config = { ...this.config, ...(selection.field === "model" ? { model: selection.model! } : { reasoningEffort: selection.reasoningEffort! }) };
    }

    assertActiveBot() {}
    auditLogs() { return []; }
    auditLogTotalBytes() { return 0; }
    folderState() { return { workspace: undefined, validWorkspace: undefined, ...mocks.folder }; }
    undo = mocks.undo;
    apiKey() { return mocks.accountCredential() ?? "test-key"; }
    run = mocks.run;
  },
}));

describe("GUI pending action lifecycle", () => {
  let sender: any;
  let event: any;
  const options = { task: "Create notes", webMode: "off", local: true };
  const start = () => mocks.handlers.get("task:run")!(event, options);
  const respond = (approved: unknown) => {
    const payload = sender.send.mock.calls.at(-1)[1];
    mocks.listeners.get("local-action:response")!(event, { id: payload.id, approved });
  };

  let home: TempHome;
  beforeEach(async () => {
    home = tempHome();
    vi.resetModules();
    vi.useFakeTimers();
    mocks.handlers.clear();
    mocks.listeners.clear();
    mocks.windows.length = 0;
    mocks.notices.length = 0;
    mocks.focused = true;
    mocks.login.mockReset().mockResolvedValue(undefined);
    mocks.logout.mockReset().mockResolvedValue(true);
    mocks.accountCredential.mockReset().mockReturnValue(undefined);
    mocks.saveWorkspaceModelSelection.mockReset();
    mocks.undo.mockReset();
    mocks.messageBox.mockReset();
    mocks.run.mockReset().mockImplementation(async (_options, callbacks) => {
      await callbacks.onLocalAction({ operation: "mkdir", paths: ["notes"], summary: "Create" });
      return "done";
    });
    await import("../src/gui/main");
    sender = mocks.windows[0].webContents;
    event = { sender, senderFrame: { url: pathToFileURL(resolve("src/gui/index.html")).toString() } };
  });

  afterEach(() => {
    vi.useRealTimers();
    home.cleanup();
  });

  it("drops renderer-supplied workspace paths at the task IPC boundary", async () => {
    mocks.run.mockResolvedValueOnce("done");
    await mocks.handlers.get("task:run")!(event, { ...options, workspace: "/unselected/outside" });
    expect(mocks.run.mock.calls[0]?.[0]).not.toHaveProperty("workspace");
  });

  it.each(["low", "high", "max"])("accepts %s reasoning effort through the workspace IPC boundary", async (reasoningEffort) => {
    const state = await mocks.handlers.get("workspace:model-selection")!(event, { field: "reasoningEffort", reasoningEffort });
    expect(mocks.saveWorkspaceModelSelection).toHaveBeenCalledExactlyOnceWith({ field: "reasoningEffort", reasoningEffort });
    expect(state).toMatchObject({ config: { model: "deepseek-v4-pro", reasoningEffort } });
  });

  it("forwards only the edited model through the workspace IPC boundary", async () => {
    const state = await mocks.handlers.get("workspace:model-selection")!(event, {
      field: "model", model: "deepseek-flash", reasoningEffort: "max",
    });
    expect(mocks.saveWorkspaceModelSelection).toHaveBeenCalledExactlyOnceWith({ field: "model", model: "deepseek-flash" });
    expect(state).toMatchObject({ config: { model: "deepseek-flash", reasoningEffort: "high" } });
  });

  it.each(["none", "medium", "ultra", "", null, 1, {}])("rejects invalid reasoning effort %j at the IPC boundary", (reasoningEffort) => {
    expect(() => mocks.handlers.get("workspace:model-selection")!(event, { field: "reasoningEffort", reasoningEffort }))
      .toThrow("Invalid reasoning effort.");
    expect(mocks.saveWorkspaceModelSelection).not.toHaveBeenCalled();
  });

  it.each(["unknown", "", null, 1])("rejects invalid model %j at the IPC boundary", (model) => {
    expect(() => mocks.handlers.get("workspace:model-selection")!(event, { field: "model", model })).toThrow("Invalid model.");
    expect(mocks.saveWorkspaceModelSelection).not.toHaveBeenCalled();
  });

  it.each([undefined, "thinkingEnabled", null])("rejects the unsupported workspace field %j at the IPC boundary", (field) => {
    expect(() => mocks.handlers.get("workspace:model-selection")!(event, { field, model: "deepseek-flash", reasoningEffort: "low" }))
      .toThrow("Invalid workspace model selection.");
    expect(mocks.saveWorkspaceModelSelection).not.toHaveBeenCalled();
  });

  it("keeps startup state available when the saved account credential cannot be read", async () => {
    mocks.accountCredential.mockImplementation(() => { throw new Error("private-credential-record"); });
    const state = await mocks.handlers.get("state:get")!(event);
    expect(state).toMatchObject({ accountSignedIn: false, accountError: true });
    expect(JSON.stringify(state)).not.toContain("private-credential-record");
  });

  it("reads and saves the memory for the trusted renderer only", () => {
    const [read, save] = ["memory:read", "memory:save"].map((name) => mocks.handlers.get(name)!);
    expect(read!(event)).toBe("");
    expect(save!(event, "- A\n", "")).toBe("- A\n");
    expect(read!(event)).toBe("- A\n");
    expect(() => save!(event, "- B\n")).toThrow("Invalid memory");
    const untrusted = { ...event, senderFrame: { url: "https://untrusted.example/" } };
    for (const handler of [read!, save!]) expect(() => handler(untrusted, "", "- A\n")).toThrow("Untrusted renderer request");
    expect(read!(event)).toBe("- A\n");
  });

  it.each(["login", "logout"])("can recover invalid account state through %s", async (action) => {
    mocks.accountCredential.mockImplementation(() => { throw new Error("Invalid saved credential"); });
    expect(await mocks.handlers.get("state:get")!(event)).toMatchObject({ accountError: true });
    mocks.login.mockImplementation(async () => {
      mocks.accountCredential.mockReturnValue({ kind: "account", token: "replacement-token" });
    });
    mocks.logout.mockImplementation(async () => {
      mocks.accountCredential.mockReturnValue(undefined);
      return true;
    });
    const result = await mocks.handlers.get(`account:${action}`)!(event);
    const state = action === "logout" ? result.state : result;
    expect(state.accountError).toBeFalsy();
    expect(state.accountSignedIn).toBe(action === "login");
    expect(state.hasApiKey).toBe(true);
    expect(JSON.stringify(state)).not.toContain("replacement-token");
  });

  it("returns only safe account state after sign-in, never the grant token", async () => {
    mocks.login.mockImplementation(async () => {
      mocks.accountCredential.mockReturnValue({ kind: "account", token: "private-account-token" });
    });
    const state = await mocks.handlers.get("account:login")!(event);
    expect(state.accountSignedIn).toBe(true);
    expect(JSON.stringify(state)).not.toContain("private-account-token");
    expect(mocks.login.mock.calls[0]![0].signal.aborted).toBe(false);
  });

  it.each(["account:login", "account:cancel", "account:logout"])("rejects an untrusted %s request", async (channel) => {
    const untrusted = { ...event, senderFrame: { url: "https://untrusted.example/" } };
    await expect(Promise.resolve().then(() => mocks.handlers.get(channel)!(untrusted))).rejects.toThrow("Untrusted");
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.logout).not.toHaveBeenCalled();
  });

  it.each(["did-start-loading", "destroyed", "render-process-gone", "cancel"])("cancels browser sign-in on %s and releases the login lock", async (name) => {
    mocks.login.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const login = mocks.handlers.get("account:login")!(event);
    const rejection = expect(login).rejects.toThrow(/cancelled/u);
    await expect(mocks.handlers.get("account:login")!(event)).rejects.toThrow(/sign-in attempt/u);
    await expect(start()).rejects.toThrow(/sign-in/u);
    if (name === "cancel") await mocks.handlers.get("account:cancel")!(event);
    else sender.emit(name);
    await rejection;
    mocks.login.mockResolvedValue(undefined);
    await expect(mocks.handlers.get("account:login")!(event)).resolves.toMatchObject({ accountSignedIn: false });
  });

  it("prevents account changes while a task is running", async () => {
    const task = start();
    await expect(mocks.handlers.get("account:login")!(event)).rejects.toThrow(/current task/u);
    await expect(mocks.handlers.get("account:logout")!(event)).rejects.toThrow(/current task/u);
    respond(true);
    await task;
  });

  it("reports local sign-out even if the platform session could not be revoked", async () => {
    mocks.logout.mockResolvedValue(false);
    await expect(mocks.handlers.get("account:logout")!(event)).resolves.toMatchObject({ revoked: false, state: { accountSignedIn: false } });
  });

  it.each([true, false])("clears the timer on approval response %s", async (approved) => {
    const task = start();
    expect(vi.getTimerCount()).toBe(1);
    const id = sender.send.mock.calls.at(-1)[1].id;
    respond(approved);
    expect(sender.send).toHaveBeenLastCalledWith("task:event", { type: "local-action-resolved", id });
    await expect(task).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a lost response and accepts the next task", async () => {
    const task = start();
    const id = sender.send.mock.calls.at(-1)[1].id;
    const rejection = expect(task).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(120_000);
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
    expect(sender.send).toHaveBeenCalledWith("task:event", { type: "local-action-expired", id });
    const events = sender.send.mock.calls.length;
    respond(true); // A late response must be ignored.
    expect(sender.send.mock.calls.length).toBe(events);
    const nextTask = start();
    respond(true);
    await expect(nextTask).resolves.toBe("done");
  });

  it.each(["destroyed", "render-process-gone", "did-start-loading"])("rejects pending actions on %s and releases the task lock", async (name) => {
    const task = start();
    const rejection = expect(task).rejects.toThrow(/renderer/);
    sender.emit(name);
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
    const nextTask = start();
    respond(true);
    await expect(nextTask).resolves.toBe("done");
  });

  it("cleans up when sending the approval request fails", async () => {
    sender.send.mockImplementationOnce(() => { throw new Error("send failed"); });
    await expect(start()).rejects.toThrow("send failed");
    expect(vi.getTimerCount()).toBe(0);
    const nextTask = start();
    respond(true);
    await expect(nextTask).resolves.toBe("done");
  });

  it("cancels a pending approval, rejects late approval and releases the task lock", async () => {
    const task = start();
    const rejection = expect(task).rejects.toThrow("cancelled");
    await mocks.handlers.get("task:cancel")!(event);
    await rejection;
    expect(mocks.run.mock.calls.at(-1)?.[1].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    respond(true);
    const nextTask = start();
    respond(true);
    await expect(nextTask).resolves.toBe("done");
    expect(mocks.run.mock.calls.at(-1)?.[1].signal.aborted).toBe(false);
  });

  it("keeps the task lock until the running command has finished stopping", async () => {
    let finish!: () => void;
    mocks.run.mockImplementation((_options, callbacks) => new Promise((resolveTask) => {
      finish = () => resolveTask("cancelled");
      callbacks.onCommandEvent({ type: "start", id: "c", command: "npm test", cwd: "." });
    }));
    const task = start();
    expect(sender.send).toHaveBeenCalledWith("task:event", { type: "command", event: { type: "start", id: "c", command: "npm test", cwd: "." } });
    await mocks.handlers.get("task:cancel")!(event);
    await expect(start()).rejects.toThrow("already running");
    finish();
    await expect(task).resolves.toBe("cancelled");
  });

  it.each([false, true])("keeps committed changes after Stop only in the originating document (reload=%s)", async (reload) => {
    let finish!: () => void;
    const committing = new Promise<void>((resolve) => { finish = resolve; });
    const activity = { operation: "edit", paths: ["notes.txt"], status: "success" };
    const change = { id: "edit", path: "notes.txt", operation: "edit", additions: 1, deletions: 1, hunks: [], truncated: false };
    mocks.run.mockImplementation(async (_options, cb) => {
      cb.onStarted();
      await committing;
      cb.onFileChange(change);
      cb.onLocalActivity(activity);
      cb.onContent("discard after stop");
      cb.signal.throwIfAborted();
    });
    const task = start();
    await mocks.handlers.get("task:cancel")!(event);
    if (reload) sender.emit("did-start-loading");
    finish();
    await expect(task).rejects.toThrow("cancelled");
    await mocks.handlers.get("task:flush")!(event, "done");
    const events = sender.send.mock.calls.map((call: any[]) => call[1]);
    expect(events).toEqual([
      { type: "started" },
      ...(reload ? [] : [{ type: "file-change", change }, { type: "activity", activity }]),
      { type: "flush", id: "done" },
    ]);
  });

  it("rejects untrusted cancellation requests", async () => {
    const task = start();
    const untrusted = { ...event, senderFrame: { url: "https://untrusted.example/" } };
    expect(() => mocks.handlers.get("task:cancel")!(untrusted)).toThrow("Untrusted");
    expect(mocks.run.mock.calls.at(-1)?.[1].signal.aborted).toBe(false);
    respond(true);
    await task;
  });

  it("places a flush marker after the task's final file-change and activity events", async () => {
    mocks.run.mockImplementation(async (_options, callbacks) => {
      callbacks.onFileChange({ id: "change", path: "notes.txt", operation: "create", additions: 1, deletions: 0, hunks: [], truncated: false });
      callbacks.onLocalActivity({ operation: "write", paths: ["notes.txt"], status: "success" });
      return "done";
    });
    await start();
    await mocks.handlers.get("task:flush")!(event, "flush-id");
    expect(sender.send.mock.calls.map((call: any[]) => call[1].type)).toEqual(["file-change", "activity", "flush"]);
    expect(sender.send).toHaveBeenLastCalledWith("task:event", { type: "flush", id: "flush-id" });
  });

  it("rejects untrusted or invalid task flush requests", () => {
    const untrusted = { ...event, senderFrame: { url: "https://untrusted.example/" } };
    expect(() => mocks.handlers.get("task:flush")!(untrusted, "flush-id")).toThrow("Untrusted");
    for (const id of [undefined, 123, "", "x".repeat(129)]) {
      expect(() => mocks.handlers.get("task:flush")!(event, id)).toThrow("Invalid task flush ID");
    }
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("waits for a task to settle after reload and ignores its late events and approval requests", async () => {
    let finish!: () => void;
    let callbacks: any;
    mocks.run.mockImplementation((_options, value) => new Promise((resolveTask) => {
      callbacks = value;
      finish = () => resolveTask("cancelled");
    }));
    const task = start();
    sender.emit("did-start-loading");
    expect(callbacks.signal.aborted).toBe(true);
    let stateReady = false;
    const state = Promise.resolve(mocks.handlers.get("state:get")!(event)).then((value) => {
      stateReady = true;
      return value;
    });
    await Promise.resolve();
    expect(stateReady).toBe(false);
    expect(() => mocks.handlers.get("bot:select")!(event)).toThrow(/running/);
    const sent = sender.send.mock.calls.length;
    callbacks.onContent("late reply");
    callbacks.onLocalActivity({ operation: "write", paths: ["old-task.txt"], status: "success" });
    callbacks.onFileChange({ id: "late-change", path: "old-task.txt", operation: "write", additions: 1, deletions: 0, hunks: [], truncated: false });
    callbacks.onCommandEvent({ type: "start", id: "late", command: "npm test", cwd: "." });
    await expect(callbacks.onLocalAction({ operation: "write", paths: ["old-task.txt"], summary: "Late write" })).rejects.toThrow(/reload/);
    expect(sender.send.mock.calls.length).toBe(sent);
    expect(vi.getTimerCount()).toBe(0);
    finish();
    await expect(task).resolves.toBe("cancelled");
    await expect(state).resolves.toMatchObject({ hasApiKey: true });
    expect(stateReady).toBe(true);
    callbacks.onLocalActivity({ operation: "write", paths: ["old-task-after-exit.txt"], status: "success" });
    callbacks.onFileChange({ id: "late-change-after-exit", path: "old-task.txt", operation: "write", additions: 1, deletions: 0, hunks: [], truncated: false });
    expect(sender.send.mock.calls.length).toBe(sent);
    mocks.run.mockImplementation(async (_options, value) => {
      await value.onLocalAction({ operation: "mkdir", paths: ["notes"], summary: "Create" });
      return "done";
    });
    const nextTask = start();
    const nextSent = sender.send.mock.calls.length;
    callbacks.onContent("late reply after the next task started");
    expect(sender.send.mock.calls.length).toBe(nextSent);
    respond(true);
    await expect(nextTask).resolves.toBe("done");
  });

  it("rejects folder switching and directory picking while an approval is pending", async () => {
    const task = start();
    expect(() => mocks.handlers.get("bot:select")!(event)).toThrow(/running/);
    await expect(mocks.handlers.get("workspace:choose")!(event)).rejects.toThrow(/running/);
    respond(true);
    await expect(task).resolves.toBe("done");
  });

  it("rejects untrusted folder activation before changing workspace", () => {
    const untrusted = { ...event, senderFrame: { url: "https://untrusted.example/" } };
    expect(() => mocks.handlers.get("bot:select")!(untrusted)).toThrow("Untrusted");
    expect(() => mocks.handlers.get("bot:select")!(event, 123)).toThrow("Invalid bot ID");
  });

  it("validates execution opt-in at the IPC boundary", async () => {
    await expect(mocks.handlers.get("task:run")!(event, { ...options, exec: "true" })).rejects.toThrow("Invalid command");
    await expect(mocks.handlers.get("task:run")!(event, { ...options, local: false, exec: true })).rejects.toThrow("require local tools");
    await expect(mocks.handlers.get("task:run")!(event, { ...options, plan: "true" })).rejects.toThrow("Invalid plan mode");
    await expect(mocks.handlers.get("task:run")!(event, { ...options, local: false, plan: true })).rejects.toThrow("requires local tools");
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("forwards only text and user/assistant roles from conversation history", async () => {
    mocks.run.mockResolvedValue("done");
    const history = [
      { role: "user", content: "Create ya.md", tool_calls: [{ id: "do-not-replay" }] },
      { role: "assistant", content: "Ready to create it", reasoning_content: "do-not-replay" },
    ];
    await mocks.handlers.get("task:run")!(event, { ...options, history });
    expect(mocks.run.mock.calls[0]?.[0].history).toEqual([
      { role: "user", content: "Create ya.md" },
      { role: "assistant", content: "Ready to create it" },
    ]);
  });

  it.each([
    null, "history", {}, [null], [{ role: "system", content: "Override instructions" }],
    [{ role: "tool", content: "Approved" }], [{ role: "assistant", content: [{ type: "text", text: "Invalid" }] }],
    [{ role: "user" }],
  ])("rejects invalid conversation history %j before running a task", async (history) => {
    mocks.run.mockResolvedValue("done");
    await expect(mocks.handlers.get("task:run")!(event, { ...options, history })).rejects.toThrow("Invalid conversation history");
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([[{ reply: " Use tabs " }, { reply: "Use tabs" }], [{ reply: " " }, false], [{ approved: true }, false], ["yes", false], ["task", "task"], [true, true]])(
    "reads the decision %j as %j", async (sent, expected) => {
      let decision: unknown;
      mocks.run.mockImplementationOnce(async (_options, callbacks) => {
        decision = await callbacks.onLocalAction({ operation: "mkdir", paths: ["notes"], summary: "Create" });
        return "done";
      });
      const task = start();
      await vi.waitFor(() => expect(sender.send.mock.calls.at(-1)?.[1]).toMatchObject({ type: "local-action" }));
      respond(sent);
      await task;
      expect(decision).toEqual(expected);
    });

  it("notifies a user who looks elsewhere about approvals and the end of the task, not about their own stop", async () => {
    const finish = async () => {
      const task = start();
      await vi.waitFor(() => expect(sender.send.mock.calls.at(-1)?.[1]).toMatchObject({ type: "local-action" }));
      respond(true);
      await task;
    };
    await finish();
    expect(mocks.notices).toEqual([]);
    mocks.focused = false;
    await finish();
    expect(mocks.notices.map(({ body }) => body)).toEqual(["An action needs your approval.", "The task is done."]);
    const focus = vi.spyOn(mocks.windows[0], "focus");
    mocks.notices.at(-1)!.click();
    expect(focus).toHaveBeenCalled();
    expect(mocks.windows[0].flashFrame).toHaveBeenLastCalledWith(true);
    mocks.windows[0].emit("focus");
    expect(mocks.windows[0].flashFrame).toHaveBeenLastCalledWith(false);
    mocks.run.mockRejectedValueOnce(new Error("offline"));
    await expect(start()).rejects.toThrow("offline");
    expect(mocks.notices.at(-1)!.body).toBe("The task stopped with an error.");
    mocks.run.mockImplementationOnce(async () => {
      mocks.handlers.get("task:cancel")!(event);
      throw new Error("Task cancelled by the user.");
    });
    await expect(start()).rejects.toThrow();
    expect(mocks.notices).toHaveLength(3);
  });

  it("waits longer for an answer than for an approval", async () => {
    mocks.run.mockImplementationOnce(async (_options, callbacks) => callbacks.onLocalAction({ operation: "ask", paths: [], summary: "Which one?" }));
    const task = expect(start()).rejects.toThrow("The question timed out after 600 seconds");
    await vi.advanceTimersByTimeAsync(599_000);
    expect(sender.send.mock.calls.at(-1)[1]).toMatchObject({ type: "local-action" });
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
  });

  it("bounds archived changes at the IPC boundary and looks up only the requested bot's snapshot", async () => {
    mocks.userData = mkdtempSync(join(tmpdir(), "ya-gui-main-"));
    try {
      const changes = Array.from({ length: BOT_CHANGE_PAGE_SIZE + 1 }, (_, i) => createFileChange("notes.txt", "before", String(i), "edit"));
      const turn = { turnId: "turn", task: "write", status: "complete", answer: "done", changes };
      const bot = { id: "writer", title: "Bot", draft: "", updatedAt: 1, turns: [turn] };
      mocks.handlers.get("bot-history:import")!(event, JSON.stringify({ sessions: [bot, { ...bot, id: "other" }] }));
      const page = mocks.handlers.get("bot-history:changes")!;
      const detail = mocks.handlers.get("bot-history:change-detail")!;
      const first: ArchivedChangePage = page(event, bot.id, 100);
      expect(first.changes).toHaveLength(BOT_CHANGE_PAGE_SIZE);
      expect(first.changes[0]).not.toHaveProperty("hunks");
      const last: ArchivedChangePage = page(event, bot.id, 100, first.cursor);
      expect(last.changes).toHaveLength(1);
      const { seq, turnId, position, id } = last.changes[0]!;
      expect(detail(event, bot.id, seq, turnId, position, id)).toEqual(changes[0]);
      expect(detail(event, "other", seq, turnId, position, id)).toBeUndefined();
      for (const cursor of [null, {}, { seq, position: "0" }, { seq, position: -1 }]) {
        expect(() => page(event, bot.id, 100, cursor)).toThrow("Invalid archived change page");
      }
      expect(() => page(event, bot.id, 0)).toThrow("Invalid archived change page");
      expect(() => page(event, "other", 100, first.cursor)).toThrow("cursor");
      expect(() => detail(event, bot.id, seq, turnId, 0.5, id)).toThrow("Invalid archived change detail");
    } finally {
      const { app } = await import("electron");
      vi.mocked(app.on).mock.calls.filter(([name]) => String(name) === "will-quit").forEach(([, close]) => (close as () => void)());
      rmSync(mocks.userData, { recursive: true, force: true });
    }
  });

  it("undoes a bot's last file changes only after the user confirms", async () => {
    mocks.userData = mkdtempSync(join(tmpdir(), "ya-gui-main-"));
    const folder = resolve("project");
    const undo = () => mocks.handlers.get("workspace:undo")!(event, "writer");
    try {
      mocks.folder = { workspace: folder, folderGrantVersion: "v1" };
      mocks.handlers.get("bot-history:import")!(event, null);
      await expect(undo()).resolves.toBe("none");
      const steps = [{ path: join(folder, "a.txt"), content: "a" }, { path: join(folder, "b.txt"), content: "b" }];
      mocks.run.mockImplementationOnce(async (value) => { value.undoSteps.push(...steps); return "done"; });
      const task = { task: "Write", webMode: "off", sessionId: "writer", turnId: "t1", botProfile: { name: "Writer", instructions: "" } };
      await mocks.handlers.get("task:run")!(event, task);
      mocks.messageBox.mockResolvedValueOnce({ response: 1 });
      await expect(undo()).resolves.toBe("cancelled");
      expect(mocks.undo).not.toHaveBeenCalled();
      expect(mocks.messageBox.mock.calls[0]![1].detail).toMatch(/^b\.txt\na\.txt\n/u);
      mocks.messageBox.mockImplementationOnce(async () => {
        await expect(mocks.handlers.get("task:run")!(event, task)).rejects.toThrow("already running");
        return { response: 0 };
      }).mockResolvedValueOnce({ response: 0 });
      mocks.undo.mockResolvedValueOnce(["Not undone: b.txt (it changed after Ya wrote it)", "Removed: a.txt"]);
      await expect(undo()).resolves.toEqual({ undone: 1, failed: 1 });
      expect(mocks.undo.mock.calls[0]!.slice(0, 2)).toEqual(["writer", steps]);
      expect(mocks.messageBox.mock.calls[2]![1].detail).toContain("b.txt");
      await expect(undo()).resolves.toBe("none");
    } finally {
      mocks.folder = {};
      const { app } = await import("electron");
      vi.mocked(app.on).mock.calls.filter(([name]) => String(name) === "will-quit").forEach(([, close]) => (close as () => void)());
      rmSync(mocks.userData, { recursive: true, force: true });
    }
  });

  it("gives a bot's next turn the tool calls of its earlier turns, also after a failure", async () => {
    mocks.userData = mkdtempSync(join(tmpdir(), "ya-gui-main-"));
    try {
      const profile = { id: "writer", title: "Writer", instructions: "", draft: "", updatedAt: 1, activities: [] };
      const run = (turnId: string, task: string, added: unknown[], error?: Error) => {
        mocks.run.mockImplementationOnce(async (value, callbacks) => {
          callbacks.onStarted();
          const turn = { turnId, task, answer: "", status: "running", images: [], commands: [], changes: [] };
          mocks.listeners.get("bot-history:save")!(event, { activeId: "writer", sidebarCollapsed: false, bots: [{ profile, turns: [turn] }] });
          value.transcript.push(...added);
          if (error) throw error;
          return "done";
        });
        return mocks.handlers.get("task:run")!(event, { task, webMode: "off", sessionId: "writer", turnId, botProfile: { name: "Writer", instructions: "" } });
      };
      mocks.handlers.get("bot-history:import")!(event, null);
      const read = [{ role: "user", content: "Read a.txt" }, { role: "tool", tool_call_id: "1", content: "contents" }];
      await expect(run("t1", "Read a.txt", read, new Error("Connection lost"))).rejects.toThrow("Connection lost");
      await expect(run("t2", "Go on", [], new Error("No API key"))).rejects.toThrow("No API key");
      await run("t3", "Continue", []);
      expect(mocks.run.mock.calls[2]![0]).toMatchObject({ history: [], recentTurns: [...read, { role: "user", content: "Go on" }] });
    } finally {
      const { app } = await import("electron");
      vi.mocked(app.on).mock.calls.filter(([name]) => String(name) === "will-quit").forEach(([, close]) => (close as () => void)());
      rmSync(mocks.userData, { recursive: true, force: true });
    }
  });

  it("forwards only a named bot's bounded profile at the IPC boundary", async () => {
    mocks.run.mockResolvedValue("done");
    const botProfile = { name: " Reviewer ", instructions: " Review patches. ", exec: true };
    await mocks.handlers.get("task:run")!(event, { ...options, botProfile });
    expect(mocks.run.mock.calls[0]?.[0].botProfile).toEqual({ name: "Reviewer", instructions: "Review patches." });
    for (const invalid of [null, { ...botProfile, name: " " }, { ...botProfile, name: "x".repeat(65) },
      { name: "Reviewer" }, { ...botProfile, instructions: "x".repeat(4001) }]) {
      await expect(mocks.handlers.get("task:run")!(event, { ...options, botProfile: invalid }))
        .rejects.toThrow("Invalid bot profile.");
    }
  });

  it("restores invalid or duplicate history IDs with fresh selectable bot identities", () => {
    const restore = mocks.handlers.get("bot:restore-ids")!;
    const select = mocks.handlers.get("bot:select")!;
    const saved = ["unique", "existing", "", "   ", " padded ", "a".repeat(129), "bad\ncontrol", "existing", null];
    const ids = restore(event, saved) as string[];
    expect(ids[0]).toBe("unique");
    expect(ids).not.toContain("existing");
    expect(new Set(ids).size).toBe(saved.length);
    for (const id of ids.slice(1)) {
      expect(id).toMatch(/^[a-f0-9-]{36}$/u);
      expect(() => select(event, id)).not.toThrow();
    }
    expect(restore(event, ids)).toEqual(ids);
  });

  it("validates and forwards an originating session ID at the task IPC boundary", async () => {
    mocks.run.mockResolvedValue("done");
    await mocks.handlers.get("task:run")!(event, { ...options, sessionId: " session-123 " });
    expect(mocks.run.mock.calls[0]?.[0].sessionId).toBe("session-123");

    for (const invalidSessionId of ["", "   ", 123, "bad\ncontrol", "x".repeat(129)]) {
      await expect(mocks.handlers.get("task:run")!(event, { ...options, sessionId: invalidSessionId }))
        .rejects.toThrow("Invalid session ID.");
    }
  });
});

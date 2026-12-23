import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { registerDesktopIpc } from "../../dist/typescript/gui/main/ipc";
import { DesktopRuntime } from "../../dist/typescript/gui/main/runtime";
import { createDesktopWindow } from "../../dist/typescript/gui/main/window";
import { installApplicationMenu } from "../../dist/typescript/gui/menu";
import { VERSION } from "../../dist/typescript/version";
import { verifyMemory } from "./verify-memory";
import { verifyAccountLogin, verifyApplicationMenu, verifySettingsExperience } from "./verify-settings";
import {
  verifyApprovalAccessibility,
  verifyActionReplies,
  verifyApprovalLifecycle,
  verifyConversationContext,
  verifyQueuedMessages,
  verifyReloadDuringTask,
  verifyStorageManagement,
  verifySubagentProgress,
  verifyTaskHistory,
} from "./verify-tasks";
import {
  captureGuiPage,
  seedLegacyBots,
  verifyBotIdRecovery,
  verifyBotNavigation,
  verifyFileDiffRendering,
  verifyPendingFolderChat,
  verifyRenderer,
  verifyResponsiveLayout,
  verifyTimelineFollow,
  verifyUnavailableHistory,
} from "./verify-workspace";

app.setName("Ya");

const smokeRoot = mkdtempSync(join(tmpdir(), "ya-desktop-smoke-"));
process.env.YA_HOME = join(smokeRoot, "home");
mkdirSync(process.env.YA_HOME);
writeFileSync(join(process.env.YA_HOME, "mcp.json"), JSON.stringify({ mcpServers: { notes: { url: "https://notes.example.invalid/mcp" } } }));
const profile = join(smokeRoot, "electron");
mkdirSync(profile);
app.setPath("userData", profile);

const runtime = new DesktopRuntime();
// The hidden window never has focus; a test run must not show system notifications.
runtime.notify = () => undefined;

app.whenReady().then(async () => {
  installApplicationMenu(runtime.controller.language);
  registerDesktopIpc(runtime);
  const seed = await seedLegacyBots(runtime, smokeRoot);
  const window = await createDesktopWindow(runtime, { show: false, smokeTest: true });
  seed.destroy();
  await verifyRenderer(window);
  await verifyTimelineFollow(window);
  await verifyBotIdRecovery(runtime, window);
  await verifyFileDiffRendering(window);
  await verifyApplicationMenu(runtime, window);
  await verifyBotNavigation(runtime, window, smokeRoot);
  await verifyUnavailableHistory(runtime, window, smokeRoot);
  await verifyPendingFolderChat(runtime, window, smokeRoot);
  await verifyTaskHistory(runtime, window);
  await verifyQueuedMessages(runtime, window);
  await verifyStorageManagement(window);
  await verifyApprovalLifecycle(runtime, window);
  await verifyActionReplies(runtime, window);
  await verifyApprovalAccessibility(runtime, window);
  await verifyConversationContext(runtime, window);
  await verifySubagentProgress(runtime, window);
  await verifyReloadDuringTask(runtime, window);
  await verifyResponsiveLayout(runtime, window);
  await verifySettingsExperience(runtime, window);
  await verifyAccountLogin(runtime, window);
  await verifyMemory(window);
  if (process.env.YA_SMOKE_CAPTURE) await captureGuiPage(window, process.env.YA_SMOKE_CAPTURE);
  process.stdout.write(`Ya ${VERSION} GUI smoke test passed.\n`);
  window.destroy();
  app.quit();
}).catch((error: unknown) => {
  process.stderr.write(`Ya GUI error: ${error instanceof Error ? error.message : String(error)}\n`);
  app.exit(2);
});

app.on("quit", () => {
  try { rmSync(smokeRoot, { recursive: true, force: true }); }
  catch {
    // Chromium can still hold its temporary profile open during quit on Windows.
    // Cleanup must not turn a successful smoke run into a blocking native error dialog.
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

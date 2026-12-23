import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dialog, type BrowserWindow } from "electron";
import { appendAuditRecord } from "../../dist/typescript/audit-log";
import { BOT_HISTORY_BYTES } from "../../dist/typescript/bot-history";
import { dataHome, SESSIONS_DIR } from "../../dist/typescript/config";
import { DeepSeekClient, type FetchLike } from "../../dist/typescript/deepseek";
import { createFileChange } from "../../dist/typescript/file-diff";
import { GuiController, LANGUAGES, type GuiRunCallbacks, type GuiTaskOptions, type Language } from "../../dist/typescript/gui/controller";
import { DesktopRuntime } from "../../dist/typescript/gui/main/runtime";
import { type RunResult } from "../../dist/typescript/orchestrator";
import { runTask } from "../../dist/typescript/service";
import type { ChatMessage } from "../../dist/typescript/types";
import { verifyRenderer } from "./verify-workspace";

export async function verifyStorageManagement(window: BrowserWindow): Promise<void> {
  const day = new Date(2004, 3, 4);
  writeFileSync(join(dataHome(), "tasks.json"), JSON.stringify({ version: 1, tasks: [{ id: "legacy-task", created_at: day.toISOString() }] }));
  const sessions = join(dataHome(), SESSIONS_DIR);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "cleanup.jsonl"), "{}");
  utimesSync(join(sessions, "cleanup.jsonl"), day, day);
  const archivedChange = createFileChange("cleanup-archived.txt", "before", "after", "edit");
  appendAuditRecord({ timestamp: day.toISOString(), operation: "read" });
  await window.webContents.executeJavaScript(`(async () => {
    const original = currentBot;
    const confirm = window.confirm;
    const fixture = createBot({ title: 'Cleanup fixture', instructions: 'Keep this profile' });
    const turn = (task, createdAt) => ({ task, createdAt, images: [], answer: task, status: 'complete', commands: [], changes: [] });
    fixture.turns.push(turn('undated'), turn('previous day', new Date(2004, 3, 3, 23, 59, 59).getTime()),
      { ...turn('midnight'), taskId: 'legacy-task' }, turn('late', new Date(2004, 3, 4, 23, 59, 59, 999).getTime()));
    fixture.turnCount = fixture.turns.length;
    fixture.draft = 'Keep this draft';
    fixture.activities.push({ operation: 'read', paths: ['old.txt'], status: 'success' });
    try {
      for (const turn of fixture.turns) persistSessions(fixture, turn);
      await selectBot(fixture);
      element('settings-tab').click();
      document.querySelector('[data-settings-tab="storage"]').click();
      element('storage-period').value = 'custom';
      element('storage-period').dispatchEvent(new Event('change'));
      element('storage-from').value = '2004-04-04';
      element('storage-to').value = '2004-04-03';
      element('storage-to').dispatchEvent(new Event('input'));
      if (!element('storage-delete').disabled) throw new Error('Reversed dates enabled deletion.');
      element('storage-to').value = '2004-04-04';
      element('storage-to').dispatchEvent(new Event('input'));
      await refreshStorage();
      if (element('storage-delete').disabled || storageSelection().length !== 2) throw new Error('Single-day selection missed a boundary.');
      let prompted = false;
      window.confirm = (message) => { prompted = message.includes('2004-04-04'); return false; };
      element('storage-delete').click();
      if (!prompted || fixture.turns.length !== 4) throw new Error('Cancelled deletion changed chat history.');
      window.confirm = () => true;
      await deleteSelectedHistory();
      const saved = (await bridge.botIndex()).bots.find((bot) => bot.id === fixture.id);
      const { turns } = await bridge.botPage(fixture.id);
      if (turns.map((entry) => entry.task).join('|') !== 'undated|previous day' || saved.activities.length
        || saved.draft !== fixture.draft || saved.instructions !== fixture.instructions || !element('storage-delete').disabled
        || document.querySelectorAll('#timeline .turn').length !== 2) throw new Error('Cleanup did not persist the expected turns and bot profile.');
      for (const kind of ['sessions', 'audit']) {
        element('storage-kind').value = kind;
        await refreshStorage();
        if (storageSelection().length !== 1) throw new Error('Missing dated ' + kind + ' record in preview.');
        await deleteSelectedHistory();
        if (!element('storage-delete').disabled || storageSelection().length) throw new Error('Deletion failed for ' + kind);
      }
    } finally {
      window.confirm = confirm;
      element('storage-kind').value = 'chats';
      element('storage-period').value = '30';
      bots = bots.filter((bot) => bot !== fixture);
      await selectBot(original);
    }

    const inactive = createBot({ title: 'Inactive cleanup fixture', instructions: 'Keep this profile' });
    inactive.draft = 'Keep the inactive draft';
    const archiveDay = new Date(2004, 3, 5).getTime();
    for (let i = 0; i < 51; i++) {
      persistSessions(inactive, { ...turn('archived ' + i, archiveDay + i), changes: i === 0 ? [${JSON.stringify(archivedChange)}] : [] });
    }
    inactive.turnCount = 51;
    const originalTurnCount = original.turnCount;
    try {
      await selectBot(inactive);
      if (inactive.turns.length !== 50 || inactive.olderChangePaths[0] !== 'cleanup-archived.txt') {
        throw new Error('Inactive cleanup fixture did not load archived metadata.');
      }
      await selectBot(original);
      element('settings-tab').click();
      document.querySelector('[data-settings-tab="storage"]').click();
      element('storage-period').value = 'custom';
      element('storage-from').value = '2004-04-05';
      element('storage-to').value = '2004-04-05';
      await refreshStorage();
      if (storageSelection().length !== 51) throw new Error('Inactive cleanup selected the wrong turns.');
      window.confirm = () => true;
      await deleteSelectedHistory();
      await selectBot(inactive);
      if (inactive.turnCount || document.querySelectorAll('#timeline .turn').length || !element('changes-count').hidden
        || element('task-input').value !== 'Keep the inactive draft'
        || inactive.title !== 'Inactive cleanup fixture' || inactive.instructions !== 'Keep this profile'
        || original.turnCount !== originalTurnCount) throw new Error('Inactive chat cleanup left stale controls or lost the bot profile.');
      setDrawer('changes');
      if (document.querySelector('#change-list .file-change')) throw new Error('Inactive chat cleanup left archived changes.');
    } finally {
      window.confirm = confirm;
      element('storage-period').value = '30';
      bots = bots.filter((bot) => bot !== inactive);
      await selectBot(original);
    }
  })()`);
}

export async function verifyTaskHistory(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const originalController = runtime.controller;
  const firstChunk = "A streamed ";
  const markdown = ["A streamed reply.", "- one", "- two", "```ts", "const n = 1;", "```"].join("\n");
  runtime.controller = new GuiController(async (_apiKey, task, _config, options = {}) => {
    if (task === "smoke-mcp") {
      if (!options.mcp || options.mcp.servers.join(",") !== "notes") throw new Error("Missing MCP selection.");
      const approved = await options.mcp.confirm("notes", "lookup", { topic: "release" });
      return { content: approved ? "Approved" : "Declined", usage: {} };
    }
    if (task === "smoke-error") throw new Error("Expected smoke failure");
    if (task === "smoke-stream" || task === "smoke-stream-characters") {
      options.onContent?.(firstChunk);
      const delivered = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (document.body.classList.contains('task-running') && activeTurn?.status === 'running'
            && activeTurn.answer === 'A streamed ' && activeAnswer?.textContent.includes('A streamed')) return true;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return false;
      })()`) as boolean;
      if (!delivered) throw new Error("The live streaming chunk did not reach the running conversation.");
      const rest = markdown.slice(firstChunk.length);
      for (const chunk of task === "smoke-stream" ? [rest] : rest) options.onContent?.(chunk);
      return { content: markdown, usage: {} };
    }
    if (options.localWorkspace) {
      if (task === "smoke-approval") options.onContent?.("I will write the file.");
      await options.localWorkspace.write({ path: "smoke.txt", content: "Approved smoke task" });
      if (task === "smoke-approval") {
        const result = JSON.parse(await options.localWorkspace.toolHandlers.local_search!({ query: "Approved smoke task" }));
        if (!result.results.some((hit: { path: string }) => hit.path === "smoke.txt")) throw new Error("Granted folder search failed.");
        options.onContent?.("\n\nA streamed reply.");
      }
    }
    return { content: "A streamed reply.", usage: {} };
  });
  runtime.controller.setSessionApiKey("smoke-only-key");
  const originalPicker = dialog.showOpenDialog;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [originalController.folderState().validWorkspace!] });
  try {
    const results = await window.webContents.executeJavaScript(`(async () => {
      try {
      const originalSession = currentBot;
      state = await bridge.state();
      const fixtureBot = createBot();
      await selectBot(fixtureBot);
      await updateFolderAccess(false);
      const testSession = currentBot;
      const input = document.querySelector('#task-input');
      document.querySelector('#task-mode').value = 'off';
      document.querySelector('#web-mode').value = 'off';
      syncWorkspaceControls();
      const markdown = ${JSON.stringify(markdown)};
      const expected = document.createElement('div');
      renderMarkdown(expected, markdown);
      const render = renderMarkdown;
      try {
        for (const task of ['smoke-stream', 'smoke-stream-characters']) {
          const parsed = [];
          renderMarkdown = (container, text) => { parsed.push(text); render(container, text); };
          input.value = task;
          await runTask();
          const turn = currentBot.turns.at(-1);
          const answer = document.querySelector('#timeline .turn:last-child .answer-card');
          if (turn.status !== 'complete' || turn.answer !== markdown || answer?.innerHTML !== expected.innerHTML
            || !answer.querySelector('p + ul + .code-block > pre > code') || answer.querySelectorAll('li').length !== 2) {
            throw new Error(task + ' produced a different final answer.');
          }
          if (parsed.length !== 1 || parsed[0] !== markdown) throw new Error(task + ' parsed intermediate Markdown.');
        }
      } finally { renderMarkdown = render; }
      const mcp = document.querySelector('#mcp-control input[value="notes"]');
      if (!mcp || element('mcp-control').hidden) throw new Error('Missing MCP server choice.');
      mcp.checked = true;
      input.value = 'smoke-mcp';
      const mcpRun = runTask();
      const mcpDeadline = Date.now() + 3000;
      while (!pendingAction && Date.now() < mcpDeadline) await new Promise((resolve) => setTimeout(resolve, 20));
      if (!pendingAction) { await bridge.cancelTask(); await mcpRun; throw new Error('Missing MCP approval.'); }
      const mcpPreview = element('action-summary').textContent.includes('notes / lookup')
        && element('action-diff').textContent.includes('release');
      element('action-deny').click();
      await mcpRun;
      if (!mcpPreview || document.querySelector('#mcp-control input:checked') || currentBot.turns.at(-1).answer !== 'Declined') throw new Error('MCP approval or turn reset failed.');
      document.querySelector('#task-mode').value = 'edit';
      syncWorkspaceControls();
      input.value = 'smoke-approval';
      const running = runTask();
      const deadline = Date.now() + 3000;
      while (!pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      if (!pendingAction) {
        await bridge.cancelTask();
        await running;
        throw new Error('The live task did not request approval.');
      }
      const automaticApproval = !document.querySelector('#approval-panel').hidden && !document.querySelector('#action-content').hidden
        && document.querySelector('#approval-heading').textContent === t('approveNewFile')
        && document.querySelector('#action-diff .addition .diff-code').textContent === 'Approved smoke task';
      const waitingShown = document.querySelector('#timeline .turn:last-child .steps').textContent.startsWith('I will write the file.')
        && document.querySelector('#timeline .turn:last-child .steps > :last-child').classList.contains('step-waiting');
      const originalFolder = state.workspace;
      let folderLocked = false;
      try { await bridge.revokeFolder(currentBot.id); } catch (error) { folderLocked = errorText(error).includes('running'); }
      const navigationLocked = document.querySelector('#new-bot').disabled
        && document.querySelector('#choose-workspace').disabled;
      document.querySelector('#action-approve').click();
      await running;
      const approvalCompleted = currentBot.turns.at(-1).status === 'complete'
        && currentBot.activities.some((activity) => activity.operation === 'write' && activity.status === 'success')
        && state.workspace === originalFolder;
      // Narration, the change and the search in the order they happened, folded; the answer and a summary of the changes below.
      const timelineOrdered = async (turn) => {
        const article = Array.from(document.querySelectorAll('#timeline .turn')).find((item) => item.dataset.turnId === turn.turnId);
        const process = article.querySelector('.turn-process');
        if (process.open || article.querySelector('.step-waiting') || article.querySelector('.answer-card').textContent !== 'A streamed reply.') return false;
        process.open = true;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const order = Array.from(process.querySelectorAll('.steps > *'), (step) => step.className.split(' ')[0]).join();
        const text = process.querySelector('.step-text').textContent;
        process.open = false;
        return turn.steps.map((step) => step.kind).join() === 'text,change,read' && order === 'step-text,file-change,step'
          && text === 'I will write the file.' && turn.durationMs >= 0 && process.nextElementSibling.classList.contains('answer-card')
          && article.querySelectorAll('.turn-changes .file-change').length === 1;
      };
      const openedChange = async () => {
        document.querySelector('#timeline .turn-changes .file-change').open = true;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return document.querySelector('#timeline .turn-changes .addition .diff-code')?.textContent;
      };
      const timelineShown = await timelineOrdered(currentBot.turns.at(-1));
      const approvedTurnId = currentBot.turns.at(-1).turnId;
      const changeDelivered = currentBot.turns.at(-1).changes.length === 1
        && currentBot.turns.at(-1).changes[0].operation === 'create'
        && await openedChange() === 'Approved smoke task';
      document.querySelector('#toggle-changes').click();
      const changesPanel = drawerPage === 'changes' && !document.querySelector('#drawer-changes').hidden
        && document.querySelectorAll('#change-list .file-change').length === 1;
      input.value = 'smoke-denied';
      const deniedRun = runTask();
      const deniedDeadline = Date.now() + 3000;
      while (!pendingAction && Date.now() < deniedDeadline) await new Promise((resolve) => setTimeout(resolve, 20));
      if (!pendingAction) { await bridge.cancelTask(); await deniedRun; throw new Error('Denied task did not request approval.'); }
      document.querySelector('#action-deny').click();
      await deniedRun;
      const deniedChanges = currentBot.turns.at(-1).changes.length === 0
        && botChanges().length === 1 && document.querySelectorAll('#timeline .turn-changes .file-change').length === 1
        && currentBot.turns.at(-1).steps.some((step) => step.kind === 'action' && step.status === 'denied');
      input.value = 'smoke-error';
      await runTask();
      const failureSaved = currentBot.turns.at(-1).status === 'error'
        && currentBot.turns.at(-1).answer.includes('Expected smoke failure')
        && !document.body.classList.contains('task-running') && !document.querySelector('#send-button').disabled;
      await selectBot(originalSession);
      await selectBot(testSession);
      const historyRestored = document.querySelector('#timeline').textContent.includes('A streamed reply.')
        && document.querySelector('#timeline').textContent.includes('Expected smoke failure')
        && await openedChange() === 'Approved smoke task'
        && await timelineOrdered(currentBot.turns.find((turn) => turn.turnId === approvedTurnId));
      bots = bots.filter((session) => session.id !== testSession.id);
      await selectBot(originalSession);
      return { automaticApproval, waitingShown, timelineShown, folderLocked, navigationLocked, approvalCompleted, changeDelivered,
        changesPanel, deniedChanges, failureSaved, historyRestored };
      } catch (error) { return { failure: errorText(error) }; }
    })()`) as Record<string, boolean | string>;
    for (const [name, value] of Object.entries(results)) {
      if (value !== true) throw new Error(`Desktop task history check failed: ${name} (${value}).`);
    }
  } finally {
    dialog.showOpenDialog = originalPicker;
    runtime.controller = originalController;
    await window.webContents.executeJavaScript("(async () => { state = await bridge.state(); fillSettings(); renderNavigation(); })()");
  }
}

/** While a task runs: queue messages, read another bot, keep typing. Afterwards: send a turn again. */
export async function verifyQueuedMessages(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const originalController = runtime.controller;
  const sent: string[] = [];
  let release = (): void => undefined;
  runtime.controller = new GuiController(async (_key, task, _config, options = {}) => {
    sent.push(task);
    options.onContent?.("Reply to ");
    if (task.startsWith("wait")) {
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
      });
    }
    return { content: `Reply to ${task}`, usage: { prompt_tokens: 1_234, completion_tokens: 56 } };
  });
  runtime.controller.setSessionApiKey("smoke-only-key");
  const run = (script: string): Promise<unknown> => window.webContents.executeJavaScript(`(async () => {
    const until = async (check, problem) => {
      const deadline = Date.now() + 3000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(problem);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const check = (value, problem) => { if (!value) throw new Error(problem); };
    const input = element('task-input');
    const type = (text) => { input.value = text; input.dispatchEvent(new Event('input')); };
    const visible = (id) => element(id).getClientRects().length > 0;
    ${script}
  })()`);
  try {
    const ids = await run(`
      const originalId = currentBot.id;
      const other = createBot({ title: 'Other bot', instructions: '' });
      await selectBot(other);
      other.turns.push({ turnId: crypto.randomUUID(), task: 'Earlier', images: [], answer: 'Earlier answer', status: 'complete', commands: [], changes: [], steps: [] });
      other.turnCount = 1;
      persistSessions(other, other.turns[0]);
      const worker = createBot({ title: 'Worker', instructions: '' });
      await selectBot(worker);
      check(element('task-mode').disabled && element('task-mode').value === 'off', 'A bot without a folder offered file access.');
      type('wait');
      void runTask();
      await until(() => activeTurn && !input.readOnly, 'The first task did not start.');
      check(input.value === '' && !input.disabled && visible('run-status') && element('send-button').title === t('queueSend'), 'The composer was not ready for the next message.');
      type('second');
      element('send-button').click();
      type('unfinished');
      check(queue.length === 1 && document.querySelectorAll('#queued-messages li').length === 1 && currentBot.draft === 'second\\n\\nunfinished', 'The message was not queued and saved.');
      const button = (bot) => document.querySelector('[data-bot-id="' + bot.id + '"]');
      check(button(worker).querySelector('.bot-running'), 'The sidebar does not show the running bot.');
      button(other).click();
      await until(() => peekBot === other, 'The other conversation did not open.');
      check(currentBot === worker && element('page-title').textContent === 'Other bot' && element('peek-timeline').textContent.includes('Earlier answer')
        && !visible('task-input') && !visible('timeline') && !element('peek').querySelector('[data-action="retry"]') && button(other).classList.contains('active'),
        'The other conversation was not shown read-only.');
      element('peek-back').click();
      check(!peekBot && visible('task-input') && input.value === 'unfinished' && element('page-title').textContent === 'Worker', 'Returning to the running bot failed.');
      input.focus();
      return { originalId, otherId: other.id, workerId: worker.id };`) as { originalId: string; otherId: string; workerId: string };
    runtime.sendTaskEvent({ type: "local-action", id: "smoke-typing", action: { operation: "write", paths: [], summary: "Write" } });
    await run(`
      await until(() => pendingAction, 'The approval did not arrive.');
      check(document.activeElement === input, 'An approval took the focus from someone who was typing.');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      check(document.activeElement === element('action-deny'), 'Escape did not move to the approval.');`);
    runtime.sendTaskEvent({ type: "local-action-resolved", id: "smoke-typing" });
    await run(`
      await until(() => !pendingAction, 'The approval stayed open.');
      await selectBot(bots.find((bot) => bot.id === '${ids.otherId}'));
      check(peekBot, 'The other conversation did not open again.');`);
    release();
    await run(`
      await until(() => currentBot.id === '${ids.otherId}' && !navigationPending, 'The bot that was being read was not selected after the tasks.');
      const worker = bots.find((bot) => bot.id === '${ids.workerId}');
      check(!peekBot && !queue.length && !document.body.classList.contains('task-running') && visible('task-input'), 'The finished run left the view locked.');
      check(worker.turns.map((turn) => turn.task + ':' + turn.status).join() === 'wait:complete,second:complete' && worker.draft === 'unfinished', 'The queue was not sent in order.');
      await selectBot(worker);
      const last = document.querySelector('#timeline .turn:last-child');
      check(input.value === 'unfinished' && last.querySelector('.turn-tokens').textContent.includes('1.2k'), 'The draft or the token count was lost.');
      last.querySelector('[data-action="retry"]').click();
      await until(() => worker.turns.length === 3 && !document.body.classList.contains('task-running'), 'Retry did not run.');
      check(worker.turns[2].task === 'second' && input.value === 'unfinished', 'Retry changed the draft or the task.');
      type('');
      document.querySelector('#timeline .turn:last-child [data-action="editResend"]').click();
      check(input.value === 'second' && document.activeElement === input, 'Edit and resend did not fill the composer.');
      type('wait again');
      const stopped = runTask();
      await until(() => activeTurn && !input.readOnly, 'The second wait did not start.');
      type('later');
      void runTask();
      type('draft');
      element('stop-button').click();
      await stopped;
      check(worker.turns.length === 4 && worker.turns[3].status === 'error' && !queue.length && input.value === 'later\\n\\ndraft', 'Stop sent or lost the queued message.');
      type('');`);
    if (sent.join() !== "wait,second,second,wait again") throw new Error(`Wrong tasks were sent: ${sent.join()}.`);
    await window.webContents.executeJavaScript(`(async () => {
      await selectBot(bots.find((bot) => bot.id === '${ids.originalId}'));
      bots = bots.filter((bot) => !['${ids.otherId}', '${ids.workerId}'].includes(bot.id));
      renderNavigation();
    })()`);
  } finally {
    runtime.controller = originalController;
    await window.webContents.executeJavaScript("(async () => { state = await bridge.state(); fillSettings(); setStatus(t('ready')); })()");
  }
}

export async function verifyApprovalLifecycle(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const language = await window.webContents.executeJavaScript("state.language") as Language;
  const save = runtime.botHistory.save;
  try {
    for (const locale of LANGUAGES) {
      let failOnce = true;
      runtime.botHistory.save = function (update) {
        if (failOnce && update.bots.some((bot) => bot.turns.some((turn) => turn.task === "approval"))) {
          failOnce = false;
          throw new Error("Simulated chat storage failure");
        }
        save.call(this, update);
      };
      const expiredId = `smoke-expired-${locale}`;
      const acceptedId = `smoke-accepted-${locale}`;
      await window.webContents.executeJavaScript(`
        state.language = ${JSON.stringify(locale)}; applyLanguage();
        pendingAction = { id: ${JSON.stringify(expiredId)}, action: { operation: 'write', paths: ['expired.txt'], summary: 'Expired action' } };
        actionExpired = false; setRunning(true); renderPendingAction(); setStatus(t('waiting'), 'busy');
      `);
      runtime.sendTaskEvent({ type: "local-action-expired", id: expiredId });
      const expired = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        const hidden = !pendingAction && document.querySelector('#action-content').hidden;
        const notice = !document.querySelector('#approval-panel').hidden && document.querySelector('#action-empty').textContent === t('approvalExpired');
        const status = document.querySelector('#app-status').textContent;
        document.querySelector('#action-approve').click();
        bridge.respondLocalAction(${JSON.stringify(expiredId)}, true);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const lateIgnored = document.querySelector('#app-status').textContent === status && status === t('approvalExpired');
        pendingAction = { id: ${JSON.stringify(acceptedId)}, action: { operation: 'write', paths: ['accepted.txt'], summary: 'Await acknowledgement' } };
        actionExpired = false; renderPendingAction(); setStatus(t('waiting'), 'busy');
        activeTurn = { turnId: crypto.randomUUID(), task: 'approval', answer: '', images: [], status: 'running', commands: [], changes: [] };
        currentBot.turns.push(activeTurn);
        decideLocalAction(true);
        if (pendingAction.responding || document.querySelector('#app-status').textContent !== t('historySaveError')) return false;
        setStatus(t('waiting'), 'busy');
        decideLocalAction(true);
        currentBot.turnCount++;
        activeTurn = undefined;
        persistSessions();
        const awaitsAck = pendingAction?.id === ${JSON.stringify(acceptedId)} && pendingAction.responding
          && document.querySelector('#action-approve').disabled && document.querySelector('#app-status').textContent === t('waiting');
        return hidden && notice && lateIgnored && awaitsAck;
      })()`) as boolean;
      if (!expired) throw new Error(`Approval expiration or late-click feedback failed (${locale}).`);
      // An older event must not clear a newer pending action.
      runtime.sendTaskEvent({ type: "local-action-expired", id: expiredId });
      runtime.sendTaskEvent({ type: "local-action-resolved", id: acceptedId });
      const accepted = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        return !pendingAction && document.querySelector('#approval-panel').hidden
          && document.querySelector('#app-status').textContent === t('working');
      })()`) as boolean;
      if (!accepted) throw new Error(`Accepted approval acknowledgement was not displayed (${locale}).`);
    }
  } finally {
    runtime.botHistory.save = save;
    await window.webContents.executeJavaScript(`pendingAction = undefined; actionExpired = false; setRunning(false);
      state.language = ${JSON.stringify(language)}; applyLanguage(); renderPendingAction(); setStatus(t('done'));`);
  }
}

/** Words written in the panel refuse an action or answer a question; they never approve. */
export async function verifyActionReplies(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const enter = "document.querySelector('#action-reply').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));";
  const type = "document.querySelector('#action-reply').value = ' Use tabs ';";
  const cases = [
    ["write", `${type} document.querySelector('#action-deny').click();`, { reply: "Use tabs" }],
    ["write", `${enter} ${type} ${enter}`, { reply: "Use tabs" }],
    ["write", "document.querySelector('#action-deny').click();", false],
    ["ask", "document.querySelectorAll('#action-options button')[1].click();", { reply: "B" }],
    ["ask", `document.querySelector('#action-approve').click(); ${type} ${enter}`, { reply: "Use tabs" }],
    ["ask", "document.querySelector('#action-deny').click();", false],
  ] as const;
  await window.webContents.executeJavaScript("switchPage('workspace'); setRunning(true);");
  try {
    for (const [index, [operation, script, expected]] of cases.entries()) {
      const id = `smoke-reply-${index}`;
      const decision = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No reply arrived for ${operation} (${index}).`)), 5_000);
        runtime.pendingActions.set(id, { resolve, reject, timer });
      });
      runtime.sendTaskEvent({ type: "local-action", id, action: { operation, paths: [], summary: "Which one?", ...(operation === "ask" ? { options: ["A", "B"] } : {}) } });
      await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction?.id !== '${id}' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        if (document.querySelector('#action-reply').value) throw new Error('An earlier reply was kept.');
        if (document.querySelector('#action-approve-task').hidden !== ${operation === "ask"}) throw new Error('Wrong buttons for this action.');
        ${script}
      })()`);
      const received = await decision;
      if (JSON.stringify(received) !== JSON.stringify(expected)) throw new Error(`Reply ${index} arrived as ${JSON.stringify(received)}.`);
    }
  } finally { await window.webContents.executeJavaScript("setRunning(false); setStatus(t('done'));"); }
}

export async function verifyApprovalAccessibility(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const originalLanguage = await window.webContents.executeJavaScript("state.language") as Language;
  try {
    for (const language of LANGUAGES) {
      const id = `accessible-approval-${language}`;
      const summary = "Create text file: synthetic-approval.txt";
      const details = "synthetic-approval.txt";
      await window.webContents.executeJavaScript(`state.language = ${JSON.stringify(language)}; applyLanguage();
        switchPage('workspace'); setDrawer(undefined); setRunning(true); document.querySelector('#toggle-files').focus();`);
      runtime.sendTaskEvent({ type: "local-action", id, action: { operation: "write", paths: ["synthetic-approval.txt"], summary, newFile: true } });
      const names = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction?.id !== ${JSON.stringify(id)} && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        if (document.activeElement?.id !== 'action-deny') throw new Error('Approval did not take focus.');
        if (document.querySelector('#approval-announcement').textContent !== t('approvalAnnouncement')) throw new Error('Missing live announcement.');
        document.querySelector('#task-options').open = true;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        if (document.querySelector('#task-options').open || document.querySelector('#approval-panel').hidden
          || document.querySelector('#action-content').hidden || drawerPage || document.activeElement?.id !== 'action-deny') {
          throw new Error('Escape hid the approval or lost its focus.');
        }
        return { heading: t('approveNewFile'), deny: t('deny'), announcement: t('approvalAnnouncement') };
      })()`) as { heading: string; deny: string; announcement: string };
      const attached = window.webContents.debugger.isAttached();
      if (!attached) window.webContents.debugger.attach("1.3");
      try {
        await window.webContents.debugger.sendCommand("Accessibility.enable");
        const tree = await window.webContents.debugger.sendCommand("Accessibility.getFullAXTree") as {
          nodes: Array<{ nodeId: string; ignored: boolean; role?: { value: string }; name?: { value: string };
            description?: { value: string }; childIds?: string[]; properties?: Array<{ name: string; value: { value: unknown } }> }>;
        };
        const nodes = tree.nodes.filter((node) => !node.ignored);
        const region = nodes.find((node) => node.role?.value === "region" && node.name?.value === names.heading);
        const deny = nodes.find((node) => node.role?.value === "button" && node.name?.value === names.deny && node.description?.value === details);
        const announced = nodes.find((node) => node.role?.value === "StaticText" && node.name?.value === names.announcement);
        const live = nodes.find((node) => node.role?.value === "status" && node.childIds?.includes(announced?.nodeId ?? "")
          && node.properties?.some((property) => property.name === "live" && property.value.value === "polite"));
        if (!region || !deny?.properties?.some((property) => property.name === "focused" && property.value.value === true) || !live) {
          throw new Error(`Approval landmark, focused description, or live status missing from the accessibility tree (${language}).`);
        }
      } finally { if (!attached) window.webContents.debugger.detach(); }
      await window.webContents.executeJavaScript(`pendingAction.responding = true; renderPendingAction();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        if (document.activeElement?.id !== 'action-summary') throw new Error('Disabled approval lost its keyboard target.');`);
      runtime.sendTaskEvent({ type: "local-action-resolved", id });
      const restored = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        return document.activeElement?.id === 'toggle-files' && document.querySelector('#approval-panel').hidden;
      })()`) as boolean;
      if (!restored) throw new Error(`Approval did not restore prior focus and accessible name (${language}).`);
      await window.webContents.executeJavaScript(`setRunning(false); document.querySelector('#task-input').focus(); setRunning(true);
        // Nothing has focus, so there is nothing to return to.
        document.activeElement?.blur();
        if (document.activeElement !== document.body) throw new Error('Expected document focus before approval.');`);
      runtime.sendTaskEvent({ type: "local-action", id: `${id}-disabled-input`, action: { operation: "write", paths: [], summary } });
      await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (!pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      })()`);
      runtime.sendTaskEvent({ type: "local-action-resolved", id: `${id}-disabled-input` });
      const fallback = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        return document.activeElement?.id === 'task-input';
      })()`) as boolean;
      if (!fallback) throw new Error(`Approval did not restore usable focus without an earlier focus (${language}).`);
      runtime.sendTaskEvent({ type: "local-action", id: `${id}-expired`, action: { operation: "write", paths: [], summary } });
      await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (!pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        document.querySelector('#toggle-changes').focus();
      })()`);
      runtime.sendTaskEvent({ type: "local-action-expired", id: `${id}-expired` });
      const keptFocus = await window.webContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000;
        while (pendingAction && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        return document.activeElement?.id === 'toggle-changes';
      })()`) as boolean;
      if (!keptFocus) throw new Error("Expiration stole focus after the user moved outside the approval.");
    }
  } finally {
    await window.webContents.executeJavaScript(`clearPendingAction(false); setRunning(false);
      state.language = ${JSON.stringify(originalLanguage)}; applyLanguage();`);
  }
}

export async function verifySubagentProgress(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const previous = runtime.controller;
  let delegated = false;
  const fetcher: FetchLike = async (_input, init) => {
    const payload = JSON.parse(String(init?.body));
    if (String(payload.messages[0]?.content).includes("read-only subagent")) return Response.json({ choices: [{ message: { content: "Evidence report" } }] });
    if (delegated) return Response.json({ choices: [{ message: { content: "Combined answer" } }] });
    delegated = true;
    return Response.json({ choices: [{ message: { content: "", tool_calls: [
      { id: "one", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "Gather evidence", prompt: "Find evidence" }) } },
    ] } }] });
  };
  runtime.controller = new GuiController((apiKey, task, config, options) => runTask(apiKey, task, config, {
    ...options, clientFactory: (key, signal) => new DeepSeekClient(key, fetcher, undefined, signal),
  }));
  runtime.controller.setSessionApiKey("smoke-only-key");
  try {
    await window.webContents.executeJavaScript(`(async () => {
      const original = currentBot;
      const web = element('web-mode').value;
      const bot = createBot();
      await selectBot(bot);
      const seen = [];
      const unsubscribe = bridge.onTaskEvent((event) => {
        if (event.type === 'subagent') seen.push(element('app-status').textContent);
      });
      try {
        element('task-mode').value = 'off';
        element('web-mode').value = 'auto';
        element('task-input').value = 'Compare options';
        await runTask();
        for (const status of ['working', 'done']) {
          if (!seen.some((text) => text.includes(t('subagent')) && text.includes('Gather evidence') && text.includes(t(status)))) {
            throw new Error('Missing live subagent progress: ' + JSON.stringify(seen));
          }
        }
        if ((await bridge.botPage(bot.id)).turns.at(-1).answer !== 'Combined answer') throw new Error('The answer after a subagent was not saved.');
      } finally {
        unsubscribe();
        element('web-mode').value = web;
        await selectBot(original);
      }
    })()`);
  } finally { runtime.controller = previous; }
}

export async function verifyConversationContext(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const originalController = runtime.controller;
  const requests: ChatMessage[][] = [];
  const revisit = "Revisit the Sundial estimate";
  let forwarded: ChatMessage[] | undefined;
  const fetcher: FetchLike = async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as { messages: ChatMessage[]; stream: boolean };
    requests.push(payload.messages);
    if (payload.messages.at(-1)?.content === "Truncated stream request") {
      if (!payload.stream) throw new Error("The truncated conversation fixture needs streaming.");
      return new Response('data: {"choices":[{"delta":{"content":"Truncated reply"},"finish_reason":null}]}\n\n');
    }
    return new Response(payload.stream
      ? `data: ${JSON.stringify({ choices: [{ delta: { content: "Context smoke reply" } }] })}\n\ndata: [DONE]\n\n`
      : JSON.stringify({ choices: [{ message: { role: "assistant", content: "Context smoke reply" } }] }));
  };
  runtime.controller = new GuiController((apiKey, task, config, options = {}) => {
    if (task === revisit) forwarded = options.history;
    return runTask(apiKey, task, config, {
      ...options,
      clientFactory: (key, signal) => new DeepSeekClient(key, fetcher, undefined, signal),
    });
  });
  const originalApiKey = runtime.controller.apiKey;
  runtime.controller.apiKey = () => undefined;
  let fixture: { originalId: string; sourceId: string } | undefined;
  let otherId: string | undefined;
  try {
    fixture = await window.webContents.executeJavaScript(`(async () => {
      const originalId = currentBot.id;
      state = await bridge.state();
      const count = bots.length;
      document.querySelector('#new-bot').click();
      const editor = document.querySelector('#bot-editor');
      const cancelled = new Promise((resolve) => editor.addEventListener('close', resolve, { once: true }));
      document.querySelector('#cancel-bot').click();
      await cancelled;
      if (bots.length !== count || currentBot.id !== originalId) throw new Error('Cancel created a bot.');
      const create = showBotEditor();
      document.querySelector('#bot-name').value = 'Reviewer';
      document.querySelector('#bot-instructions').value = 'Review patches.';
      document.querySelector('#save-bot').click();
      await create;
      const source = currentBot;
      const edit = showBotEditor(source);
      document.querySelector('#bot-name').value = 'Code reviewer';
      document.querySelector('#save-bot').click();
      await edit;
      if (bots.length !== count + 1 || source.title !== 'Code reviewer' || source.id === originalId) {
        throw new Error('Creating or renaming a bot did not preserve its identity.');
      }
      document.querySelector('#task-mode').value = 'off';
      document.querySelector('#web-mode').value = 'off';
      syncWorkspaceControls();
      document.querySelector('#task-input').value = '新建一个 md 文件，内容是 Ya 的介绍';
      await runTask();
      if (source.turns.at(-1).status !== 'error' || !source.turns.at(-1).answer.includes('Sign in to DeepSeek or add an API key')) {
        throw new Error('The missing-key conversation fixture did not fail as expected.');
      }
      return { originalId, sourceId: source.id };
    })()`) as { originalId: string; sourceId: string };
    runtime.controller.apiKey = originalApiKey;
    otherId = await window.webContents.executeJavaScript(`(async () => {
      state = await bridge.saveSettings({ ...state.config, language: state.language, stream: true,
        apiKey: 'smoke-only-key', keyStorage: 'session' });
      document.querySelector('#task-input').value = '继续';
      await runTask();
      document.querySelector('#task-input').value = 'Truncated stream request';
      await runTask();
      const failed = currentBot.turns.at(-1);
      if (failed.status !== 'error' || !failed.answer.includes('ended before completion')) {
        throw new Error('The truncated conversation fixture did not report an incomplete response.');
      }
      currentBot.turns.push({ task: 'Interrupted request', answer: 'Incomplete reply that must not be replayed',
        status: 'interrupted', images: [], commands: [], changes: [] });
      currentBot.turnCount++;
      persistSessions(currentBot, currentBot.turns.at(-1));
      const other = createBot({ title: 'Research', instructions: '' });
      await selectBot(other);
      document.querySelector('#task-input').value = 'Unrelated session';
      await runTask();
      await selectBot(bots.find((session) => session.id === '${fixture.sourceId}'));
      return other.id;
    })()`) as string;
    await window.loadFile(runtime.rendererFile);
    await verifyRenderer(window);
    const restored = await window.webContents.executeJavaScript(`(async () => {
      if (currentBot.id !== '${fixture.sourceId}') return false;
      if (currentBot.turns.find((turn) => turn.task === 'Truncated stream request')?.status !== 'error') return false;
      document.querySelector('#task-mode').value = 'off';
      document.querySelector('#web-mode').value = 'off';
      document.querySelector('#task-input').value = '接着写';
      await runTask();
      return currentBot.turns.at(-1).status === 'complete';
    })()`) as boolean;
    const originalRequest = { role: "user", content: "新建一个 md 文件，内容是 Ya 的介绍" };
    const followUp = { role: "user", content: "继续" };
    const profileMessage = (name: string, instructions: string) => ({
      role: "user", content: `Bot profile: ${JSON.stringify({ name, instructions })}`,
    });
    const reviewer = profileMessage("Code reviewer", "Review patches.");
    const answer = { role: "assistant", content: "Context smoke reply" };
    const truncated = { role: "user", content: "Truncated stream request" };
    const expected = [
      [reviewer, originalRequest, followUp],
      [reviewer, originalRequest, followUp, answer, truncated],
      [profileMessage("Research", ""), { role: "user", content: "Unrelated session" }],
      [reviewer, originalRequest, followUp, answer, truncated,
        { role: "user", content: "Interrupted request" }, { role: "user", content: "接着写" }],
    ];
    if (!restored || JSON.stringify(requests.map((messages) => messages.slice(1))) !== JSON.stringify(expected)) {
      throw new Error("Model requests lost conversation context after a task failure, session switch, or reload.");
    }

    const archived = "Background. ".repeat(300) + "Sundial needs 73 hours." + " Other notes.".repeat(300);
    const archiveId = await window.webContents.executeJavaScript(`(() => {
      const turn = { status: 'complete', images: [], commands: [], changes: [] };
      const archived = { ...turn, turnId: crypto.randomUUID(), task: 'Estimate the project', answer: ${JSON.stringify(archived)} };
      const correction = { ...turn, turnId: crypto.randomUUID(), task: '继续', answer: 'The signed estimate is 48 hours.' };
      const turns = [archived, correction, ...Array.from({ length: 80 }, (_, n) => ({
        ...turn, turnId: crypto.randomUUID(), task: 'Daily log ' + n, answer: 'Routine entry. '.repeat(100),
      }))];
      if (!bridge.saveBotHistory({ activeId: currentBot.id, sidebarCollapsed: false, bots: [{ profile: currentBot, turns }] })) {
        throw new Error('Could not seed bot history.');
      }
      return archived.turnId;
    })()`) as string;
    await window.loadFile(runtime.rendererFile);
    await verifyRenderer(window);
    await window.webContents.executeJavaScript(`(() => {
      if (currentBot.turns.some((turn) => turn.turnId === ${JSON.stringify(archiveId)})) throw new Error('Archived turn was on screen.');
      document.querySelector('#task-mode').value = 'off';
      document.querySelector('#web-mode').value = 'off';
      document.querySelector('#task-input').value = ${JSON.stringify(revisit)};
      return runTask();
    })()`);
    const wireHistory = JSON.stringify(requests.at(-1)?.slice(2, -1));
    if (!forwarded || JSON.stringify(forwarded) !== wireHistory || Buffer.byteLength(wireHistory) > BOT_HISTORY_BYTES
      || !wireHistory.includes("Sundial needs 73 hours.") || !wireHistory.includes("The signed estimate is 48 hours.")
      || !wireHistory.includes("Daily log 79")) {
      throw new Error("A long bot request lost relevant context or exceeded its history budget before inference.");
    }
    await window.loadFile(runtime.rendererFile);
    await verifyRenderer(window);
    const savedOriginal = await window.webContents.executeJavaScript(
      `bridge.findBotTurn(currentBot.id, ${JSON.stringify(archiveId)})?.turn.answer`,
    );
    if (savedOriginal !== archived) throw new Error("Compacting a request changed the bot's saved transcript.");
  } finally {
    runtime.controller = originalController;
    if (fixture) await window.webContents.executeJavaScript(`(async () => {
      state = await bridge.state();
      bots = bots.filter((session) => !['${fixture.sourceId}', '${otherId ?? ""}'].includes(session.id));
      await selectBot(bots.find((session) => session.id === '${fixture.originalId}'));
    })()`);
  }
}

export async function verifyReloadDuringTask(runtime: DesktopRuntime, window: BrowserWindow): Promise<void> {
  const originalController = runtime.controller;
  let signal: AbortSignal | undefined;
  let taskStarted = false;
  let deliverLate!: () => void;
  let release!: () => void;
  let finished!: () => void;
  const stopping = new Promise<void>((resolve) => { release = resolve; });
  const stopped = new Promise<void>((resolve) => { finished = resolve; });
  runtime.controller = new class extends GuiController {
    override async run(options: GuiTaskOptions, callbacks: GuiRunCallbacks = {}): Promise<RunResult> {
      callbacks.onStarted?.();
      if (options.task === "smoke-reload") {
        taskStarted = true;
        signal = callbacks.signal;
        callbacks.onContent?.("Reply before reload");
        try {
          await stopping;
          // An approved operation can finish after the initiating renderer detached.
          callbacks.onLocalActivity?.({ operation: "edit", paths: ["note.txt"], status: "pending" });
          deliverLate = () => {
            callbacks.onFileChange?.(createFileChange("note.txt", "draft", "final", "edit"));
            callbacks.onLocalActivity?.({ operation: "edit", paths: ["note.txt"], status: "success" });
          };
          callbacks.onContent?.(" late reply from the old task");
          signal?.throwIfAborted();
        } finally {
          finished();
        }
      }
      return { content: "Reply after reload", usage: {} };
    }
  }();
  runtime.controller.setSessionApiKey("smoke-only-key");
  const fixture = await window.webContents.executeJavaScript(`(async () => {
    const originalId = currentBot.id;
    state = await bridge.state();
    await selectBot(createBot());
    const source = currentBot;
    document.querySelector('#task-input').value = 'smoke-reload';
    document.querySelector('#task-input').dispatchEvent(new Event('input'));
    await selectBot(createBot());
    const nextId = currentBot.id;
    await selectBot(source);
    document.querySelector('#task-mode').value = 'off';
    document.querySelector('#web-mode').value = 'off';
    syncWorkspaceControls();
    void runTask();
    return { originalId, sourceId: source.id, nextId };
  })()`) as { originalId: string; sourceId: string; nextId: string };
  try {
    const live = await window.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (activeTurn?.answer === 'Reply before reload' && document.querySelector('#new-bot').disabled) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return false;
    })()`) as boolean;
    if (!live) throw new Error("The reload fixture did not start a live task.");
    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The renderer reload did not finish.")), 5000);
      window.webContents.once("did-finish-load", () => { clearTimeout(timer); resolve(); });
    });
    window.webContents.reload();
    await loaded;
    if (!signal?.aborted) throw new Error("Reload did not cancel the previous task.");
    const waiting = await window.webContents.executeJavaScript("document.body.inert && document.body.dataset.ready !== 'true'") as boolean;
    if (!waiting) throw new Error("The reloaded renderer became interactive before the previous task stopped.");
    release();
    await stopped;
    await verifyRenderer(window);
    await window.webContents.executeJavaScript(`selectBot(bots.find((session) => session.id === '${fixture.nextId}'))`);
    deliverLate();
    const recovered = await window.webContents.executeJavaScript(`(async () => {
      const source = bots.find((session) => session.id === '${fixture.sourceId}');
      const turn = source.turns.at(-1);
      const deadline = Date.now() + 3000;
      while (source.activities.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const interrupted = turn.status === 'interrupted'
        && turn.answer === 'Reply before reload' && turn.changes.length === 1 && turn.changes[0].path === 'note.txt'
        && turn.committedActivities.length === 2 && source.activities[0].status === 'pending' && source.activities[1].status === 'success';
      const outcome = { id: source.activities[0].id, botId: source.id, turnId: turn.turnId,
        event: { type: 'activity', activity: source.activities[0] } };
      applyCommittedOutcome(outcome);
      applyCommittedOutcome({ ...outcome, id: crypto.randomUUID(), event: { type: 'file-change', change: turn.changes[0] } });
      const saved = (await bridge.botIndex()).bots.find((bot) => bot.id === source.id);
      const { turns } = await bridge.botPage(source.id);
      const durable = saved.activities.length === 2 && turns.at(-1).changes.length === 1
        && turns.at(-1).changes[0].id === turn.changes[0].id;
      const isolated = currentBot.id === '${fixture.nextId}' && currentBot.activities.length === 0
        && currentBot.turns.length === 0 && pendingAction === undefined && document.querySelector('#stop-button').hidden;
      document.querySelector('#task-mode').value = 'off';
      document.querySelector('#task-input').value = 'smoke-reload-next';
      await runTask();
      return interrupted && durable && isolated && currentBot.turns.at(-1).status === 'complete'
        && currentBot.turns.at(-1).answer === 'Reply after reload';
    })()`) as boolean;
    if (!recovered) throw new Error("Reload lost task ownership, mixed session history, or blocked the next task.");
  } finally {
    release();
    if (taskStarted) await stopped;
    runtime.controller = originalController;
    await window.webContents.executeJavaScript(`(async () => {
      state = await bridge.state();
      bots = bots.filter((session) => !['${fixture.sourceId}', '${fixture.nextId}'].includes(session.id));
      await selectBot(bots.find((session) => session.id === '${fixture.originalId}'));
    })()`);
  }
}

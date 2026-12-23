import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { BrowserWindow } from "electron";
import { memoryPath } from "../../dist/typescript/memory";

export async function verifyMemory(window: BrowserWindow): Promise<void> {
  const script = (body: string): Promise<string> => window.webContents.executeJavaScript(`(async () => {
    const editor = document.querySelector('#memory-text');
    const waitFor = async (condition) => {
      const deadline = Date.now() + 5000;
      while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      if (!condition()) throw new Error('Memory editor: timed out waiting for ' + condition + '; it holds ' + JSON.stringify(editor.value));
    };
    const save = () => document.querySelector('#memory-save').click();
    ${body}
    return editor.value;
  })()`) as Promise<string>;

  writeFileSync(memoryPath(), "- One\n");
  await script(`
    document.querySelector('#workspace-tab').click();
    document.querySelector('#memory-tab').click();
    await waitFor(() => !editor.disabled && editor.value === '- One\\n');
    editor.value = '- One, edited\\n';`);

  // A note that Ya saves in the meantime must survive the edit, and the edit must survive leaving the page.
  appendFileSync(memoryPath(), "- Two\n");
  await script(`
    document.querySelector('#workspace-tab').click();
    document.querySelector('#memory-tab').click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    save();
    await waitFor(() => editor.value === '- One, edited\\n- Two\\n');`);
  if (readFileSync(memoryPath(), "utf8") !== "- One, edited\n- Two\n") throw new Error("The memory editor did not save the file.");

  writeFileSync(memoryPath(), "- Elsewhere\n");
  await script(`
    editor.value = '- Mine\\n';
    save();
    await waitFor(() => document.querySelector('#app-status').textContent.includes('changed elsewhere'));`);
  if (readFileSync(memoryPath(), "utf8") !== "- Elsewhere\n") throw new Error("The memory editor replaced a change made elsewhere.");
}

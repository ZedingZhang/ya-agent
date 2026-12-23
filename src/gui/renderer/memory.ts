import { element, getBridge } from "./dom";
import { t, type RendererStore } from "./state";
import { reportTaskError, setStatus } from "./status";

/** Loads the file into the editor, unless that would discard an edit. */
export async function refreshMemory(store: RendererStore): Promise<void> {
  const editor = element<HTMLTextAreaElement>("memory-text");
  const edited = (): boolean => store.savedMemory !== undefined && editor.value !== store.savedMemory;
  if (edited()) return;
  try {
    const text = await getBridge().memory();
    if (edited()) return;
    editor.value = store.savedMemory = text;
  } catch (error) {
    store.savedMemory = undefined;
    reportTaskError(store, error);
  }
  editor.disabled = element<HTMLButtonElement>("memory-save").disabled = store.savedMemory === undefined;
}

export async function saveMemory(store: RendererStore): Promise<void> {
  const editor = element<HTMLTextAreaElement>("memory-text");
  const text = editor.value;
  if (store.savedMemory === undefined) return;
  try {
    const saved = await getBridge().saveMemory(text, store.savedMemory);
    // Typing goes on while the file is written.
    if (editor.value === text) editor.value = saved;
    store.savedMemory = saved;
    setStatus(store, t(store, "saved"));
  } catch (error) {
    reportTaskError(store, error);
    // After a change made elsewhere, the user decides whether a second save replaces it.
    store.savedMemory = await getBridge().memory().catch(() => store.savedMemory);
  }
}

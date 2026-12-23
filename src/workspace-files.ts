import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { BOT_PERMISSIONS_DIR, dataHome } from "./config";
import { readImageUrl } from "./images";
import { isSensitive, listDirectory, outsideWorkspace, readText, searchFiles } from "./local-files";
import type { ConfirmEdit, EditResult, LocalWorkspaceOptions, ScopedFolderIO } from "./local-tools";
import { editText, writeText } from "./publish-edit";

function assertDirectory(path: string, message = `Not a directory: ${path}`): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(message);
}

/** The file operations of the CLI. They run in this process, and those that only read return at once. */
export class WorkspaceFiles implements ScopedFolderIO {
  /** `inputs` are the paths as the model wrote them. They must still lead to the same place after an approval, which may take minutes. */
  constructor(
    private readonly root: string, private readonly resolveInput: (path: unknown) => string,
    private readonly options: Pick<LocalWorkspaceOptions, "assertAccess" | "undoSteps">, private readonly inputs: unknown[],
  ) {}

  private assertSame(paths: string[], message = "File changed during approval. Read again before changing it."): void {
    if (paths.some((path, index) => this.resolveInput(this.inputs[index] ?? path) !== path || this.resolveInput(path) !== path)) throw new Error(message);
  }

  list(directory: string): string {
    const path = resolve(this.root, directory);
    assertDirectory(path);
    return listDirectory(path, directory);
  }

  read(file: string): string { return readText(resolve(this.root, file)); }

  image(file: string): string { return readImageUrl(resolve(this.root, file)); }

  search(directory: string, query: string, _signal?: AbortSignal, _onResolved?: (path: string) => void, regex = false, glob?: string, context?: number): string {
    const path = resolve(this.root, directory);
    assertDirectory(path);
    return searchFiles(path, query, regex, (entry) => relative(this.root, entry) || ".", this.options.assertAccess, undefined, glob, context);
  }

  async mkdir(directory: string, confirm: (path: string) => Promise<boolean>): Promise<boolean> {
    const path = resolve(this.root, directory);
    if (existsSync(path)) throw new Error(`Path already exists: ${path}`);
    assertDirectory(dirname(path), "Parent directory does not exist; create it first.");
    if (!await confirm(path)) return false;
    this.assertSame([path], "Folder changed during approval.");
    mkdirSync(path);
    return true;
  }

  async write(file: string, content: string, confirm: (previous: string | undefined, path: string, newFolder?: string) => Promise<boolean>): ReturnType<ScopedFolderIO["write"]> {
    const path = resolve(this.root, file);
    if (existsSync(path) && statSync(path).isDirectory()) throw new Error(`Path is a directory: ${path}`);
    const missing: string[] = [];
    let parent = dirname(path);
    for (; !existsSync(parent); parent = dirname(parent)) missing.push(parent);
    assertDirectory(parent, `Parent path is not a directory: ${parent}`);
    if (missing.some(isSensitive)) throw new Error("Creating sensitive directories is blocked in local mode.");
    const check = (): void => this.assertSame([path]);
    // Linking a new file into place never overwrites one that a concurrent writer created.
    return writeText(path, content, check, async (previous) => {
      if (!await confirm(previous, path, missing[0])) return false;
      check();
      if (missing.length) mkdirSync(dirname(path), { recursive: true });
      this.options.undoSteps?.push(...missing.toReversed().map((folder) => ({ path: folder })));
      return true;
    }, linkSync);
  }

  edit(file: string, revision: string, edits: unknown, confirm: ConfirmEdit): Promise<EditResult> {
    const path = resolve(this.root, file);
    return editText(path, revision, edits, () => this.assertSame([path]), (previous, content, count) => confirm(previous, content, count, path));
  }

  async move(from: string, to: string, confirm: (source: string, destination: string) => Promise<boolean>): Promise<boolean> {
    const [source, destination] = [resolve(this.root, from), resolve(this.root, to)];
    if (source === this.root || !existsSync(source)) throw new Error(`Source does not exist: ${source}`);
    // Moving a parent of the grant store would also move the authority for future tasks.
    const grants = join(dataHome(), BOT_PERMISSIONS_DIR);
    if (existsSync(grants) && !outsideWorkspace(relative(source, realpathSync(grants)))) {
      throw new Error("Moving a directory containing bot folder permissions is blocked.");
    }
    if (existsSync(destination)) throw new Error(`Destination already exists: ${destination}`);
    assertDirectory(dirname(destination), "Destination parent directory does not exist.");
    if (lstatSync(source).isDirectory() && !outsideWorkspace(relative(source, destination))) throw new Error("Cannot move a directory into itself.");
    if (!await confirm(source, destination)) return false;
    this.assertSame([source, destination], "Move paths changed during approval. Request approval again.");
    renameSync(source, destination);
    return true;
  }

  async remove(entry: string, content?: string): Promise<boolean> {
    const path = resolve(this.root, entry);
    this.assertSame([path]);
    if (content === undefined) rmdirSync(path);
    else if (!existsSync(path) || readText(path) !== content) return false;
    else rmSync(path);
    return true;
  }
}

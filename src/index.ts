export { VERSION } from "./version";
export {
  ModelConfig,
  REASONING_EFFORTS,
  VALID_MODELS,
  assertImageInputSupported,
  isReasoningEffort,
  isVisionModel,
  loadConfig,
  modelId,
  saveConfig,
} from "./config";
export type { ReasoningEffort } from "./config";
export { DeepSeekClient, DeepSeekError } from "./deepseek";
export { loginDeepSeek, logoutDeepSeek } from "./account";
export type { AccountLoginOptions } from "./account";
export type { AccountCredential, DeepSeekCredential } from "./credentials";
export {
  MAX_IMAGES_PER_REQUEST,
  MAX_IMAGE_URL_LENGTH,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_TOTAL_BYTES,
  SUPPORTED_IMAGE_MIME_TYPES,
  assertImageCount,
  detectImageMimeType,
  imageContentPartsFromFiles,
  imageContentPartsFromSources,
  inspectImageFile,
  inspectImageFiles,
  isImageDetail,
} from "./images";
export type { ImageFileInfo, SupportedImageMimeType } from "./images";
export {
  ACTIVE_TASK_STATUSES,
  StaleTaskRecordError,
  TASK_STATUSES,
  TASK_STORE_VERSION,
  TERMINAL_TASK_STATUSES,
  TaskStore,
  TaskTransitionError,
  getTask,
  listTasks,
  openTaskStore,
  readTask,
  reconcileInterruptedTasks,
  redactSecrets,
  runTask,
  tasksPath,
  validateWorkspaceIdentity,
} from "./service";
export type {
  CreateTaskInput,
  ListTasksOptions,
  RunTaskOptions,
  TaskExecutionOptions,
  TaskRecord,
  TaskStatus,
  TaskStoreOptions,
  TransitionTaskInput,
} from "./service";
export { runCommand } from "./commands";
export type { CommandEvent, CommandOptions, CommandResult } from "./commands";
export { LocalWorkspace, LOCAL_RUN_TOOL } from "./local";
export type { LocalWorkspaceOptions } from "./local";
export type { FileChange, FileDiffHunk } from "./file-diff";
export type {
  ChatFileContentPart,
  ChatImageUrlContentPart,
  ChatTextContentPart,
  ConversationMessage,
  ImageDetail,
  ToaProgress,
  ToaWorkerState,
  UserContentPart,
  UserImageContentPart,
} from "./types";

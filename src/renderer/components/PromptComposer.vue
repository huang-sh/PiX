<script setup lang="ts">
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  FileText,
  GitBranch,
  ListEnd,
  Paperclip,
  Pencil,
  Square,
  Trash2,
  VenetianMask,
  X,
} from "@lucide/vue";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
} from "reka-ui";
import { getActivePinia } from "pinia";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { APP_COMMANDS } from "../../shared/commands";
import {
  THINKING_LEVELS,
  type PersonaDefinition,
  type PromptImage,
  type PromptOverrideMode,
  type QueuedMessage,
  type RuntimeCommand,
  type RuntimeModel,
} from "../../shared/types";
import {
  IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
  MAX_PROMPT_IMAGES,
  imageDataUrl,
  validatePromptImages,
} from "../../shared/images";
import { useRunCommand } from "../composables/useRunCommand";
import { composerSubmission, type ComposerDraft } from "../lib/composer-submission";
import { createImeGuard, describeCommand, filterSlashCommands, matchSlashTrigger } from "../lib/slash";
import { MAX_PROMPT_FILES, promptFilePath } from "../lib/prompt-files";
import { useLayoutStore } from "../stores/layout";
import { useSettingsStore } from "../stores/settings";
import { useSessionStore } from "../stores/session";
import type { NodePromptOverride } from "../../shared/types";
import Button from "./ui/Button.vue";
import SlashMenu from "./SlashMenu.vue";

// Shared prompt editor for graph drafts and chat: model/thinking controls,
// attachments, and submission state stay consistent across both surfaces.
const props = defineProps<{
  draftState?: ComposerDraft;
  runnable: boolean;
  worktreeAvailable?: boolean;
  editable?: boolean;
  model: RuntimeModel | null;
  thinkingLevel: string;
  models: RuntimeModel[];
  placeholder?: string;
  autofocus?: boolean;
  /** Overrides the built-in app+session command list for hosts outside the graph session. */
  commands?: RuntimeCommand[];
  // Prompt recall list, newest first; hosts that omit it keep native arrows.
  history?: string[];
  // Let the graph draft fit the editor to its text within the CSS height limits.
  autoGrow?: boolean;
  onModel: (model: RuntimeModel) => void;
  // explicit=true marks a user pick from the thinking menu; explicit=false marks a
  // model-driven adjustment so hosts can avoid persisting it as a user choice.
  onThinking: (level: string, explicit: boolean) => void;
  // The inherited persona; explicit picks stay in the draft until submission.
  personas?: PersonaDefinition[];
  promptOverride?: NodePromptOverride | null;
  onSubmit: (text: string, images?: PromptImage[]) => Promise<boolean>;
  running?: boolean;
  onStop?: () => void;
  onQueue?: (text: string, images?: PromptImage[]) => Promise<boolean>;
  queuedMessages?: QueuedMessage[];
  onQueuedAction?: (id: string, operation: "steer" | "remove" | "edit", text?: string) => Promise<void>;
}>();
const queueing = computed(() => props.runnable && props.running === true && props.onQueue !== undefined);
const stopping = computed(
  () => props.running === true && props.onStop !== undefined && (!queueing.value || !hasContent.value),
);
const pending = computed(() => props.queuedMessages ?? []);
const queueEditor = ref<HTMLTextAreaElement>();

const { t, te } = useI18n();
// The composer is also mounted in isolated tests with no pinia installed; without
// an active pinia keep the default Enter-to-send behavior instead of crashing.
const layout = getActivePinia() ? useLayoutStore() : undefined;
const settings = getActivePinia() ? useSettingsStore() : undefined;
const sessionStore = getActivePinia() ? useSessionStore() : undefined;
// Optional: hosts without a dispatcher (isolated test mounts) only see the
// agent-side commands, whose selection never dispatches client-side.
const runCommand = useRunCommand();
const ime = createImeGuard();
const local = reactive<ComposerDraft>({ text: "", images: [], busy: false, readingImages: false, error: "" });
const state = computed(() => props.draftState ?? local);
const worktreeOpen = ref(false);
const worktreeTitle = computed(() =>
  state.value.worktree
    ? `${t("draft.worktree")}: ${state.value.worktreeBranch?.trim() || t("draft.worktreeBranchAutomatic")}`
    : t("draft.worktreeOptions"),
);
const queueEdit = computed({
  get: () => state.value.queueEdit,
  set: (value) => {
    state.value.queueEdit = value;
  },
});
const editingMessage = computed(() => pending.value.find((message) => message.id === queueEdit.value?.id));
const canSaveQueueEdit = computed(
  () =>
    props.runnable &&
    props.running &&
    editingMessage.value &&
    !editingMessage.value.delivering &&
    !queueEdit.value?.saving &&
    Boolean(queueEdit.value?.text.trim() || editingMessage.value.imageCount),
);
const draft = computed({
  get: () => state.value.text,
  set: (value) => {
    state.value.text = value;
  },
});
const busy = computed({
  get: () => state.value.busy,
  set: (value) => {
    state.value.busy = value;
  },
});
const editor = ref<HTMLTextAreaElement>();
const composer = ref<HTMLDivElement>();
const imagePicker = ref<HTMLInputElement>();
const images = computed({
  get: () => state.value.images,
  set: (value) => {
    state.value.images = value;
  },
});
const files = computed({
  get: () => state.value.files ?? [],
  set: (value) => {
    state.value.files = value;
  },
});
const readingImages = computed({
  get: () => state.value.readingImages,
  set: (value) => {
    state.value.readingImages = value;
  },
});
const imageError = computed({
  get: () => state.value.error,
  set: (value) => {
    state.value.error = value;
  },
});
const modelOptions = computed(() => {
  const selected = props.model;
  return selected && !props.models.some((item) => item.provider === selected.provider && item.id === selected.id)
    ? [selected, ...props.models]
    : props.models;
});
const modelProviders = computed(() =>
  [...new Set(modelOptions.value.map((item) => item.provider))].map((provider) => ({
    provider,
    models: modelOptions.value.filter((item) => item.provider === provider),
  })),
);
const selectedModel = computed(
  () =>
    modelOptions.value.find((item) => item.provider === props.model?.provider && item.id === props.model?.id) ??
    props.model,
);
const supportsImages = computed(() => selectedModel.value?.input?.includes("image") === true);
const hasContent = computed(() => !!(draft.value.trim() || images.value.length || files.value.length));
const canAttach = computed(() => props.runnable && !busy.value && !readingImages.value);
const canSubmit = computed(
  () =>
    props.runnable &&
    !busy.value &&
    !readingImages.value &&
    hasContent.value &&
    (!images.value.length || supportsImages.value),
);
const thinkingLevels = computed(
  () =>
    selectedModel.value?.thinkingLevels ?? (selectedModel.value?.reasoning === false ? ["off"] : [...THINKING_LEVELS]),
);
const personaModes: PromptOverrideMode[] = ["replace", "append", "strict"];
const selectedPromptOverride = computed(() =>
  state.value.promptOverride === undefined ? props.promptOverride : state.value.promptOverride,
);
// Mode picks persist across menu use so switching personas keeps the mode.
const personaMode = ref<PromptOverrideMode>("replace");
watch(
  () => selectedPromptOverride.value?.mode,
  (mode) => {
    if (mode) personaMode.value = mode;
  },
  { immediate: true },
);
function selectPersonaMode(mode: PromptOverrideMode) {
  personaMode.value = mode;
  if (selectedPromptOverride.value) state.value.promptOverride = { mode, name: selectedPromptOverride.value.name };
}

function providerName(value?: string) {
  if (!value) return "—";
  return value.toLowerCase() === "openai" ? "OpenAI" : value.charAt(0).toUpperCase() + value.slice(1);
}

function modelName(value?: RuntimeModel | null) {
  return value?.name || value?.id || "—";
}

function selectModel(model: RuntimeModel) {
  props.onModel(model);
  const levels = model.thinkingLevels ?? (model.reasoning === false ? ["off"] : [...THINKING_LEVELS]);
  if (levels.includes(props.thinkingLevel)) return;
  const requested = THINKING_LEVELS.indexOf(props.thinkingLevel as (typeof THINKING_LEVELS)[number]);
  props.onThinking(
    levels.find((level) => THINKING_LEVELS.indexOf(level as (typeof THINKING_LEVELS)[number]) >= requested) ??
      levels.at(-1) ??
      "off",
    false,
  );
}

async function submit() {
  const text = draft.value.trim();
  if (stopping.value || !canSubmit.value) return;
  const command = slashCommands.value.find(
    (command) => `/${command.name}` === text && (command.source === "builtin" || command.source === "app"),
  );
  if (command && !images.value.length && !files.value.length) {
    await selectSlash(command);
    return;
  }
  const target = state.value;
  const { text: prompt, images: attached } = composerSubmission(target);
  const attachments = attached ?? [];
  const documents = files.value;
  const deliver = queueing.value ? props.onQueue! : props.onSubmit;
  draft.value = "";
  images.value = [];
  files.value = [];
  busy.value = true;
  try {
    const delivered = attachments.length ? await deliver(prompt, attachments) : await deliver(prompt);
    if (delivered) {
      target.error = "";
      delete target.promptOverride;
      delete target.worktree;
      delete target.worktreeBranch;
      if (state.value === target) worktreeOpen.value = false;
    } else {
      target.text = text;
      target.images = attachments;
      target.files = documents;
    }
  } catch (error) {
    target.text = text;
    target.images = attachments;
    target.files = documents;
    target.error = error instanceof Error ? error.message : String(error);
  } finally {
    target.busy = false;
  }
}

async function queuedAction(id: string, operation: "steer" | "remove") {
  const target = state.value;
  try {
    await props.onQueuedAction?.(id, operation);
    if (operation === "remove" && target.queueEdit?.id === id) target.queueEdit = undefined;
  } catch (error) {
    target.error = error instanceof Error ? error.message : String(error);
  }
}

async function editQueuedMessage(message: QueuedMessage) {
  if (message.delivering || queueEdit.value?.saving) return;
  queueEdit.value = { id: message.id, text: message.text, saving: false, error: "" };
  await nextTick();
  queueEditor.value?.focus();
}

async function saveQueueEdit() {
  const target = state.value;
  const edit = target.queueEdit;
  if (!edit || !canSaveQueueEdit.value) return;
  edit.saving = true;
  edit.error = "";
  try {
    await props.onQueuedAction?.(edit.id, "edit", edit.text);
    if (target.queueEdit === edit) target.queueEdit = undefined;
  } catch (error) {
    edit.error = error instanceof Error ? error.message : String(error);
  } finally {
    edit.saving = false;
  }
}

async function addFiles(selected: File[]) {
  if (!selected.length || !canAttach.value) return;
  // Keep async reads attached to the original draft if its node/session changes.
  const target = state.value;
  imageError.value = "";
  const imageFiles = selected.filter((file) => IMAGE_MIME_TYPES.includes(file.type));
  const documents = selected.filter((file) => !IMAGE_MIME_TYPES.includes(file.type));
  try {
    if (imageFiles.length && !supportsImages.value) throw new Error(t("draft.imagesUnsupported"));
    if (target.images.length + imageFiles.length > MAX_PROMPT_IMAGES) throw new Error(t("draft.imagesLimit"));
    // Documents resolve to local paths synchronously; the agent reads them itself.
    const added = documents.map(promptFilePath);
    if ((target.files?.length ?? 0) + added.length > MAX_PROMPT_FILES) throw new Error(t("draft.filesLimit"));
    if (imageFiles.some((file) => file.size > MAX_IMAGE_BYTES)) throw new Error(t("draft.imagesSize"));
    if (imageFiles.length) {
      readingImages.value = true;
      try {
        const images = await Promise.all(
          imageFiles.map(
            (file) =>
              new Promise<PromptImage>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () =>
                  resolve({ type: "image", mimeType: file.type, data: String(reader.result).split(",")[1] ?? "" });
                reader.onerror = () => reject(new Error(t("draft.imagesReadError")));
                reader.onabort = () => reject(new Error(t("draft.imagesReadError")));
                reader.readAsDataURL(file);
              }),
          ),
        );
        target.images = validatePromptImages([...target.images, ...images]);
      } finally {
        target.readingImages = false;
      }
    }
    target.files = [...(target.files ?? []), ...added];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    target.error = message.startsWith("draft.") ? t(message) : message;
  } finally {
    if (imagePicker.value) imagePicker.value.value = "";
  }
}

function pasteImages(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files ?? []);
  if (!files.length) return;
  event.preventDefault();
  void addFiles(files);
}

function dropImages(event: DragEvent) {
  event.preventDefault();
  void addFiles(Array.from(event.dataTransfer?.files ?? []));
}

const enterToSend = computed(() => settings?.settings?.app.enterToSend !== false);
const sendHint = computed(() => t(enterToSend.value ? "draft.sendHint" : "draft.sendHintCtrl"));

// --- Slash command menu ----------------------------------------------------
// The menu rides the whole draft: open while the text is a single pending
// "/query", closed by any whitespace, Escape, or an outside pointer press.
// It follows focus as well. The graph unmounts a draft node that leaves its
// pane and mounts it again with its text and focus, so a returning editor
// takes the menu from its draft instead of waiting for the next keystroke.
const slashQuery = ref<string | null>(null);
const slashActive = ref(0);
const slashCommands = computed<RuntimeCommand[]>(() => {
  if (props.commands) return props.commands;
  const map = new Map<string, RuntimeCommand>();
  // Keep builtins visible first; the unfiltered menu scrolls through every source.
  for (const command of [...APP_COMMANDS, ...(sessionStore?.commands ?? [])]) {
    if (!runCommand && command.source !== "extension" && command.source !== "prompt" && command.source !== "skill")
      continue;
    if (map.has(command.name)) continue;
    map.set(command.name, command);
  }
  return [...map.values()];
});
const slashItems = computed(() =>
  slashQuery.value === null ? [] : filterSlashCommands(slashCommands.value, slashQuery.value),
);
const slashActiveDescendant = computed(() =>
  slashQuery.value !== null && slashItems.value.length ? `slash-option-${slashActive.value}` : undefined,
);
const describeSlash = (command: RuntimeCommand) => describeCommand(command, t, te);

watch(slashItems, () => {
  slashActive.value = 0;
});
watch(draft, (text) => {
  if (historyIndex.value !== null && text !== (props.history ?? [])[historyIndex.value]) historyIndex.value = null;
  syncSlash();
});

/** Reads the menu's state from the draft: open exactly while it is a pending "/query". */
function syncSlash() {
  slashQuery.value = matchSlashTrigger(draft.value);
}

function closeSlash() {
  slashQuery.value = null;
}

function moveSlash(delta: number) {
  const count = slashItems.value.length;
  if (!count) return;
  slashActive.value = (slashActive.value + delta + count) % count;
}

// Prompt recall: null means the draft is live text, a number is the recalled
// slot. Recall starts only from an empty box; any edit or history refresh
// returns to live editing, and Down past the newest clears the box.
const historyIndex = ref<number | null>(null);

function moveHistory(delta: number): boolean {
  const items = props.history ?? [];
  if (!items.length) return false;
  if (historyIndex.value === null) {
    // +1 is Up toward older prompts; Down and non-empty drafts stay native.
    if (delta < 1 || draft.value) return false;
    historyIndex.value = 0;
  } else {
    const next = historyIndex.value + delta;
    if (next >= items.length) return true;
    if (next < 0) {
      historyIndex.value = null;
      draft.value = "";
      void recallCaretEnd();
      return true;
    }
    historyIndex.value = next;
  }
  draft.value = items[historyIndex.value]!;
  void recallCaretEnd();
  return true;
}

// Recalled text lands with the caret at the end, matching terminal recall.
async function recallCaretEnd() {
  await nextTick();
  editor.value?.setSelectionRange(draft.value.length, draft.value.length);
}

watch(
  () => props.history,
  () => {
    historyIndex.value = null;
  },
);

async function selectSlash(command: RuntimeCommand) {
  closeSlash();
  if (command.source === "builtin" || command.source === "app") {
    // Builtins are client-side actions and never reach the model.
    draft.value = "";
    await runCommand?.(command.name);
    return;
  }
  // Dynamic commands expand server-side at prompt time — keep the token as
  // text so arguments can be appended before submitting.
  const text = `/${command.name} `;
  draft.value = text;
  await nextTick();
  editor.value?.setSelectionRange(text.length, text.length);
  editor.value?.focus();
}

// Capture-phase outside dismissal, scoped to skip presses inside the menu.
function onDocPointerDown(event: PointerEvent) {
  if ((event.target as Element | null)?.closest?.(".slash-menu")) return;
  closeSlash();
}
watch(slashQuery, (query) => {
  if (query !== null) document.addEventListener("pointerdown", onDocPointerDown, true);
  else document.removeEventListener("pointerdown", onDocPointerDown, true);
});
onBeforeUnmount(() => document.removeEventListener("pointerdown", onDocPointerDown, true));

function onKeydown(event: KeyboardEvent) {
  // Any key confirming or just after an IME composition must keep its default
  // behavior — for Enter that inserts text, for arrows it navigates candidates.
  if (ime.isGuarded(event)) return;
  if (slashQuery.value !== null) {
    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (event.key === "Escape") {
      closeSlash();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "ArrowUp" || (ctrl && event.key === "p")) {
      moveSlash(-1);
      event.preventDefault();
      return;
    }
    if (event.key === "ArrowDown" || (ctrl && event.key === "n")) {
      moveSlash(1);
      event.preventDefault();
      return;
    }
    const plainEnter = event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
    if ((plainEnter || event.key === "Tab") && slashItems.value.length) {
      selectSlash(slashItems.value[slashActive.value]!);
      event.preventDefault();
      return;
    }
    // With no matches Enter falls through and submits the literal "/foo"
    // text — unknown commands reach the model, matching the Pi TUI.
  }
  // Prompt recall runs after the slash menu (which owns the arrows while
  // open) and only from an empty box or mid-browse, so caret movement inside
  // multi-line drafts stays native.
  if (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === "ArrowUp" || event.key === "ArrowDown") &&
    moveHistory(event.key === "ArrowUp" ? 1 : -1)
  ) {
    event.preventDefault();
    return;
  }
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
  if (!enterToSend.value && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  void submit();
}

function fitEditor() {
  const el = editor.value;
  if (!el) return;
  // Reset first so scrollHeight reports the content's needs, not the last fit;
  // CSS min/max-height still clamp both ends, so the box never collapses or
  // grows past the cap (where it scrolls inside instead).
  el.style.height = "auto";
  // scrollHeight excludes the border while the box is border-box sized; without
  // adding it back the box lands a hair short and shows a spurious scrollbar.
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
}

watch(
  draft,
  () => {
    if (props.autoGrow) fitEditor();
  },
  { flush: "post" },
);

async function focusEditor() {
  await nextTick();
  editor.value?.focus();
}

onMounted(() => {
  if (props.autofocus) editor.value?.focus();
  if (props.autoGrow) fitEditor();
});

watch(
  () => props.autofocus,
  (value) => {
    if (value) void focusEditor();
  },
);

defineExpose({ focus: focusEditor });
</script>

<template>
  <div class="prompt-composer-shell" @paste="pasteImages" @dragover.prevent @drop.stop="dropImages">
    <ul v-if="pending.length" class="composer-queue" :aria-label="t('draft.queuedMessages')">
      <li v-for="message in pending" :key="message.id" :data-queued-message="message.id">
        <ListEnd :size="15" class="composer-queue-icon" />
        <span class="composer-queue-text" :title="message.text">
          {{ message.text || t("draft.queuedImage") }}
          <small v-if="message.imageCount">{{ t("draft.attachedImages", { n: message.imageCount }) }}</small>
          <small v-if="message.error" role="alert">{{ message.error }}</small>
        </span>
        <span v-if="message.kind === 'steer'" class="composer-queue-label">{{ t("draft.steer") }}</span>
        <button
          v-else-if="running"
          class="composer-queue-steer"
          type="button"
          :disabled="message.delivering"
          :title="t('draft.steerHint')"
          @click="queuedAction(message.id, 'steer')"
        >
          <CornerDownRight :size="14" />{{ t("draft.steer") }}
        </button>
        <button
          class="composer-queue-edit"
          type="button"
          :disabled="message.delivering || Boolean(queueEdit)"
          :aria-label="t('draft.editQueued')"
          :title="t('draft.editQueued')"
          @click="editQueuedMessage(message)"
        >
          <Pencil :size="15" />
        </button>
        <button
          class="composer-queue-remove"
          type="button"
          :disabled="message.delivering"
          :aria-label="t('draft.removeQueued')"
          :title="t('draft.removeQueued')"
          @click="queuedAction(message.id, 'remove')"
        >
          <Trash2 :size="15" />
        </button>
      </li>
    </ul>
    <form
      v-if="queueEdit"
      class="composer-queue-editor"
      @submit.prevent="saveQueueEdit"
      @keydown.stop
      @paste.stop
      @drop.prevent.stop
      @dragover.prevent.stop
    >
      <textarea
        ref="queueEditor"
        v-model="queueEdit.text"
        :aria-label="t('draft.editQueued')"
        :disabled="queueEdit.saving"
      />
      <small v-if="editingMessage?.imageCount">{{ t("draft.attachedImages", { n: editingMessage.imageCount }) }}</small>
      <p v-if="queueEdit.error" role="alert">{{ queueEdit.error }}</p>
      <p v-else-if="!editingMessage || editingMessage.delivering || !running" role="status">
        {{ t("draft.queueEditUnavailable") }}
      </p>
      <div>
        <button
          type="button"
          class="composer-queue-edit-cancel"
          :disabled="queueEdit.saving"
          @click="queueEdit = undefined"
        >
          {{ t("draft.cancelQueueEdit") }}
        </button>
        <button type="submit" class="composer-queue-edit-save" :disabled="!canSaveQueueEdit">
          {{ t("draft.saveQueueEdit") }}
        </button>
      </div>
    </form>
    <div ref="composer" class="prompt-composer">
      <slot name="header" />
      <input
        ref="imagePicker"
        class="composer-image-picker"
        type="file"
        multiple
        :disabled="!canAttach"
        tabindex="-1"
        aria-hidden="true"
        @change="addFiles(Array.from(($event.target as HTMLInputElement).files ?? []))"
      />
      <div v-if="files.length" class="composer-files">
        <div v-for="(file, index) in files" :key="index" class="composer-file" :title="file.path">
          <FileText :size="14" /><span>{{ file.name }}</span>
          <button
            type="button"
            :disabled="busy || readingImages"
            :aria-label="t('draft.removeFile', { name: file.name })"
            @click.stop="
              files = files.filter((_, i) => i !== index);
              imageError = '';
            "
          >
            <X :size="12" />
          </button>
        </div>
      </div>
      <div v-if="images.length" class="composer-images">
        <figure v-for="(image, index) in images" :key="index">
          <button
            class="composer-image-open"
            type="button"
            :title="t('draft.previewImage', { n: index + 1 })"
            :aria-label="t('draft.previewImage', { n: index + 1 })"
            @click.stop="layout?.previewImage(image, t('draft.imageLabel', { n: index + 1 }))"
          >
            <img :src="imageDataUrl(image)" :alt="t('draft.imageLabel', { n: index + 1 })" />
          </button>
          <button
            class="composer-image-remove"
            type="button"
            :disabled="busy || readingImages"
            :aria-label="t('draft.removeImage', { n: index + 1 })"
            @click.stop="
              images.splice(index, 1);
              imageError = '';
            "
          >
            <X :size="12" />
          </button>
        </figure>
      </div>
      <p v-if="imageError || (images.length && !supportsImages)" class="composer-image-error" role="alert">
        {{ imageError || t("draft.imagesUnsupported") }}
      </p>
      <p v-if="readingImages" class="composer-image-status" role="status">{{ t("draft.filesReading") }}</p>
      <textarea
        ref="editor"
        v-model="draft"
        :disabled="(!runnable && !editable) || busy"
        :placeholder="placeholder ?? t('draft.placeholder')"
        aria-haspopup="listbox"
        aria-controls="slash-menu-listbox"
        :aria-expanded="slashQuery !== null"
        :aria-activedescendant="slashActiveDescendant"
        @keydown="onKeydown"
        @compositionend="ime.onCompositionEnd"
        @focus="syncSlash"
        @blur="closeSlash"
      />
      <SlashMenu
        :commands="slashItems"
        :active-index="slashActive"
        :anchor="slashQuery !== null ? (editor ?? null) : null"
        :describe="describeSlash"
        :label="t('draft.slashMenuLabel')"
        :empty-label="t('draft.slashEmpty')"
        @select="selectSlash(slashItems[$event]!)"
        @hover="slashActive = $event"
      />
      <footer>
        <span v-if="busy">{{ t("draft.working") }}</span>
        <button
          class="composer-attach"
          type="button"
          :disabled="!canAttach"
          :title="t('draft.addFiles')"
          :aria-label="t('draft.addFiles')"
          @click="imagePicker?.click()"
        >
          <Paperclip :size="16" />
        </button>
        <PopoverRoot v-if="worktreeAvailable && !running" v-model:open="worktreeOpen">
          <PopoverTrigger as-child>
            <button
              type="button"
              class="node-footer-select composer-worktree-trigger nodrag nowheel"
              :class="{ 'worktree-active': state.worktree }"
              :disabled="!runnable || busy"
              :title="worktreeTitle"
              :aria-label="t('draft.worktreeOptions')"
            >
              <GitBranch :size="13" />
              <span>{{ t("draft.branch") }}</span>
            </button>
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent
              as-child
              :reference="composer"
              side="bottom"
              align="start"
              :side-offset="8"
              :collision-padding="12"
              :aria-label="t('draft.worktreeOptions')"
            >
              <div class="menu-content composer-worktree-popover nodrag nowheel">
                <p class="composer-worktree-title">{{ t("draft.worktreeOptions") }}</p>
                <label class="composer-worktree">
                  <input v-model="state.worktree" type="checkbox" :disabled="!runnable || busy" />
                  <span>{{ t("draft.worktree") }}</span>
                </label>
                <label v-if="state.worktree" class="composer-worktree-name">
                  <span>{{ t("draft.worktreeBranch") }}</span>
                  <input
                    v-model="state.worktreeBranch"
                    class="composer-worktree-branch"
                    type="text"
                    :disabled="!runnable || busy"
                    :placeholder="t('draft.worktreeBranchPlaceholder')"
                  />
                </label>
              </div>
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>
        <div class="composer-settings">
          <DropdownMenuRoot :modal="false">
            <DropdownMenuTrigger as-child :disabled="!runnable || busy || queueing || !modelOptions.length">
              <button
                type="button"
                class="node-footer-select node-model-select"
                :disabled="!runnable || busy || queueing || !modelOptions.length"
                :title="`${providerName(model?.provider)} / ${modelName(model)}`"
                aria-label="Draft model"
              >
                <span>{{ providerName(model?.provider) }} / {{ modelName(model) }}</span>
                <ChevronDown :size="11" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent class="menu-content node-model-menu" align="end" :side-offset="5">
                <DropdownMenuSub v-for="group in modelProviders" :key="group.provider">
                  <DropdownMenuSubTrigger class="menu-item node-model-provider" :data-model-provider="group.provider">
                    <span>{{ providerName(group.provider) }}</span>
                    <ChevronRight :size="13" />
                  </DropdownMenuSubTrigger>
                  <DropdownMenuPortal>
                    <DropdownMenuSubContent class="menu-content node-model-menu" :side-offset="4" :align-offset="-5">
                      <DropdownMenuItem
                        v-for="item in group.models"
                        :key="item.id"
                        class="menu-item node-model-option"
                        :data-model-id="item.id"
                        @select="selectModel(item)"
                      >
                        <Check v-if="item.provider === model?.provider && item.id === model?.id" :size="12" />
                        <i v-else />
                        <span>{{ modelName(item) }}</span>
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuPortal>
                </DropdownMenuSub>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
          <DropdownMenuRoot :modal="false">
            <DropdownMenuTrigger as-child :disabled="!runnable || busy || queueing">
              <button
                type="button"
                class="node-footer-select node-thinking-select"
                :disabled="!runnable || busy || queueing"
                title="Draft thinking level"
                aria-label="Draft thinking level"
              >
                <Brain :size="12" />
                <span>{{ thinkingLevel || "off" }}</span>
                <ChevronDown :size="11" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent class="menu-content node-thinking-menu" align="end" :side-offset="5">
                <DropdownMenuItem
                  v-for="level in thinkingLevels"
                  :key="level"
                  class="menu-item node-model-option"
                  :data-thinking-level="level"
                  @select="onThinking(level, true)"
                >
                  <Check v-if="level === (thinkingLevel || 'off')" :size="12" />
                  <i v-else />
                  <span>{{ level }}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
          <DropdownMenuRoot v-if="personas" :modal="false">
            <DropdownMenuTrigger as-child :disabled="!runnable || busy || queueing">
              <button
                type="button"
                class="node-footer-select node-persona-select"
                :class="{ 'persona-active': selectedPromptOverride }"
                :disabled="!runnable || busy || queueing"
                :title="
                  selectedPromptOverride
                    ? `${selectedPromptOverride.name} · ${t(`draft.personaMode_${selectedPromptOverride.mode}`)}`
                    : t('draft.personaOff')
                "
                aria-label="Draft persona"
              >
                <VenetianMask :size="12" />
                <span>{{ selectedPromptOverride?.name ?? t("draft.personaLabel") }}</span>
                <ChevronDown :size="11" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent class="menu-content node-thinking-menu" align="end" :side-offset="5">
                <DropdownMenuItem class="menu-item node-model-option" @select="state.promptOverride = null">
                  <Check v-if="!selectedPromptOverride" :size="12" />
                  <i v-else />
                  <span>{{ t("draft.personaOff") }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem v-if="!personas?.length" class="menu-item node-persona-empty" disabled>
                  <i /><span>{{ t("draft.personaNone") }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-for="persona in personas"
                  :key="persona.name"
                  :data-persona-option="persona.name"
                  class="menu-item node-model-option"
                  @select="state.promptOverride = { mode: personaMode, name: persona.name }"
                >
                  <Check v-if="selectedPromptOverride?.name === persona.name" :size="12" />
                  <i v-else />
                  <span>{{ persona.name }}</span>
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger class="menu-item node-model-provider">
                    <span>{{ t("draft.personaMode") }}</span>
                    <ChevronRight :size="13" />
                  </DropdownMenuSubTrigger>
                  <DropdownMenuPortal>
                    <DropdownMenuSubContent class="menu-content node-thinking-menu" :side-offset="4" :align-offset="-5">
                      <DropdownMenuItem
                        v-for="mode in personaModes"
                        :key="mode"
                        class="menu-item node-model-option"
                        @select="selectPersonaMode(mode)"
                      >
                        <Check v-if="mode === personaMode" :size="12" />
                        <i v-else />
                        <span>{{ t(`draft.personaMode_${mode}`) }}</span>
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuPortal>
                </DropdownMenuSub>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
        </div>
        <Button
          v-if="queueing && onStop && hasContent"
          class="composer-stop"
          type="button"
          size="sm"
          :aria-label="pending.length ? t('draft.stopAndClear') : t('graph.stopBranch')"
          :title="pending.length ? t('draft.stopAndClear') : t('graph.stopBranch')"
          @click="onStop()"
        >
          <Square :size="12" :stroke-width="0" fill="currentColor" />
        </Button>
        <Button
          :class="stopping ? 'composer-submit composer-stop' : 'composer-submit'"
          type="button"
          size="sm"
          :aria-label="stopping ? (pending.length ? t('draft.stopAndClear') : t('graph.stopBranch')) : sendHint"
          :title="
            stopping
              ? pending.length
                ? t('draft.stopAndClear')
                : t('graph.stopBranch')
              : queueing
                ? `${t('draft.followUpHint')} · ${sendHint}`
                : sendHint
          "
          :disabled="!stopping && !canSubmit"
          @click="stopping ? onStop?.() : submit()"
        >
          <Square v-if="stopping" :size="12" :stroke-width="0" fill="currentColor" />
          <ArrowUp v-else :size="16" :stroke-width="2" />
        </Button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.composer-worktree-trigger {
  flex: none;
  gap: 4px;
  color: var(--muted);
}
.composer-worktree-trigger > svg {
  margin: 0;
}
.composer-worktree-trigger.worktree-active {
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.composer-worktree-trigger.worktree-active > span {
  color: inherit;
}
.composer-worktree-popover {
  width: min(292px, calc(100vw - 24px));
  max-width: var(--reka-popover-content-available-width);
  max-height: var(--reka-popover-content-available-height);
  padding: 12px;
}
.composer-worktree-title {
  margin: 0 0 10px;
  color: var(--text);
  font-size: var(--font-size-small);
  font-weight: 600;
}
.composer-worktree {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  color: var(--text);
  font-size: var(--font-size-small);
  white-space: nowrap;
}
.composer-worktree input {
  margin: 0;
  accent-color: var(--accent);
}
.composer-worktree-name {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 12px;
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.composer-worktree-branch {
  min-width: 0;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
}
.prompt-composer textarea {
  width: 100%;
  min-height: 92px;
  max-height: 190px;
  margin-top: 4px;
  padding: 10px 11px;
  resize: vertical;
  border-color: var(--border-strong);
  background: var(--surface);
  font-size: var(--font-size-body);
  line-height: var(--line-height-body);
}
.prompt-composer textarea::-webkit-resizer {
  background: transparent;
}
.prompt-composer textarea:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--ring);
}
.composer-image-picker {
  display: none;
}
.composer-files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 0;
}
.composer-file {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: var(--font-size-small);
}
.composer-file span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-file svg,
.composer-file button {
  flex-shrink: 0;
}
.composer-file button {
  display: grid;
  place-items: center;
}
.composer-file button:disabled {
  opacity: 0.4;
}
.composer-images {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 0;
}
.composer-images figure {
  position: relative;
  margin: 0;
}
.composer-images img {
  display: block;
  width: 68px;
  height: 58px;
  object-fit: cover;
  border: 1px solid var(--border);
  border-radius: 7px;
}
.composer-image-open {
  display: block;
  padding: 0;
  border-radius: 7px;
  cursor: zoom-in;
}
.composer-images .composer-image-remove {
  position: absolute;
  right: -4px;
  top: -4px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--surface);
  border: 1px solid var(--border);
}
.composer-attach {
  display: grid;
  place-items: center;
  flex: none;
  width: 28px;
  height: 28px;
  color: var(--muted);
  border-radius: 6px;
}
.composer-attach:hover {
  background: var(--muted-surface);
}
.composer-attach:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.composer-image-error,
.composer-image-status {
  margin: 4px 0;
  font-size: var(--font-size-small);
  line-height: 1.5;
  color: var(--danger);
}
.composer-image-status {
  color: var(--muted);
}
.prompt-composer > footer {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  margin-top: 3px;
  padding-top: 3px;
  border-top: 1px solid var(--border);
}
.prompt-composer > footer > span {
  color: var(--faint);
  font-size: var(--font-size-caption);
  white-space: nowrap;
}
.composer-settings {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  flex: 1;
  justify-content: flex-end;
  height: 26px;
  margin-left: auto;
}
.composer-settings .node-persona-select {
  flex: 0 1 auto;
  min-width: 28px;
}
.composer-queue {
  max-height: 160px;
  margin: 0 12px -1px;
  padding: 3px 10px;
  overflow: auto;
  list-style: none;
  border: 1px solid var(--border);
  border-bottom: 0;
  border-radius: 14px 14px 0 0;
  background: var(--surface);
  font-size: var(--font-size-caption);
}
.composer-queue li {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 3px 0;
}
.composer-queue-icon {
  flex: none;
  color: var(--muted);
}
.composer-queue-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-queue-text small {
  display: block;
  color: var(--muted);
}
.composer-queue button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 4px;
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.composer-queue button:hover:not(:disabled) {
  color: var(--text);
}
.composer-queue button:disabled {
  opacity: 0.45;
  cursor: default;
}
.composer-queue-label {
  flex: none;
  color: var(--muted);
}
.composer-queue-editor {
  margin: 0 12px;
  padding: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: var(--font-size-caption);
}
.composer-queue-editor textarea {
  display: block;
  width: 100%;
  min-height: 72px;
  max-height: 180px;
  padding: 7px;
  resize: vertical;
  font-size: var(--font-size-body);
}
.composer-queue-editor > div {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 6px;
}
.composer-queue-editor button {
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.composer-queue-edit-save {
  background: var(--text);
  color: var(--surface);
}
.composer-queue-editor button:disabled {
  opacity: 0.45;
  cursor: default;
}
.composer-queue-editor p {
  margin: 5px 0;
  color: var(--muted);
}
.chat-composer .prompt-composer {
  position: relative;
  padding: 8px 9px 7px;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  border-radius: 17px;
  background: var(--surface);
  box-shadow: 0 2px 8px rgba(28, 36, 48, 0.05);
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}
.chat-composer .prompt-composer:focus-within {
  border-color: var(--accent);
  box-shadow:
    0 0 0 3px var(--ring),
    0 2px 8px rgba(28, 36, 48, 0.05);
}
.chat-composer .prompt-composer textarea {
  min-height: 78px;
  max-height: 220px;
  margin: 0;
  padding: 9px 34px 8px 5px;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-size: var(--font-size-body);
  line-height: var(--line-height-body);
}
.chat-composer .prompt-composer textarea:focus {
  border: 0;
  box-shadow: none;
}
.chat-composer .prompt-composer textarea::placeholder {
  color: var(--faint);
}
.chat-composer .prompt-composer > footer {
  gap: 6px;
  min-height: 34px;
  margin-top: 1px;
  padding-top: 4px;
  border-top: 0;
}
.chat-composer .prompt-composer > footer > span {
  color: var(--text);
  font-size: var(--font-size-caption);
}
.chat-composer .composer-settings {
  height: 32px;
}
.chat-composer .node-footer-select {
  height: 30px;
  padding: 0 7px;
  border-radius: 8px;
  color: var(--text);
}
.chat-composer .node-footer-select > span {
  color: var(--text);
  font-size: var(--font-size-caption);
}
.chat-composer .node-thinking-select > svg:first-child {
  color: var(--text);
}
/* The draft grows with its text up to this cap, then scrolls inside. */
.draft-node .prompt-composer textarea {
  min-height: 160px;
  max-height: 400px;
  resize: none;
}
</style>

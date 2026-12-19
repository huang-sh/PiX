<script setup lang="ts">
import { ItemGroup, Item, ItemContent } from "@/components/ui/item";
import { Alert } from "@/components/ui/alert";
import { InputGroup, InputGroupTextarea, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";
import PromptInputSubmit from "@/components/ai-elements/PromptInputSubmit.vue";
import {
  AttachmentGroup,
  Attachment,
  AttachmentAction,
  AttachmentTitle,
  AttachmentContent,
  AttachmentMedia,
} from "@/components/ui/attachment";
import { XIcon } from "@lucide/vue";
import { Spinner } from "@/components/ui/spinner";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Field, FieldError } from "@/components/ui/field";
import ActionHint from "@/components/ActionHint.vue";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import {
  Brain,
  Check,
  ChevronDown,
  CornerDownRight,
  FileText,
  GitBranch,
  ListEnd,
  Paperclip,
  Pencil,
  Trash2,
  VenetianMask,
} from "@lucide/vue";
import { PopoverContent, Popover, PopoverTrigger } from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getActivePinia } from "pinia";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from "vue";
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
import { Button } from "@/components/ui/button";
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
const queueErrorId = useId();
const queueEditor = ref<InstanceType<typeof Textarea>>();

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
const editorField = ref<InstanceType<typeof InputGroupTextarea>>();
const editor = computed<HTMLTextAreaElement | undefined>(() => editorField.value?.$el);
const composer = ref<InstanceType<typeof InputGroup>>();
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
  queueEditor.value?.$el.focus();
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
const slashMenuId = `slash-menu-${useId()}`;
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
  slashQuery.value !== null && slashItems.value.length ? `${slashMenuId}-${slashActive.value}` : undefined,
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
    <input
      ref="imagePicker"
      class="composer-image-picker"
      hidden
      type="file"
      multiple
      :disabled="!canAttach"
      @change="addFiles(Array.from(($event.target as HTMLInputElement).files ?? []))"
    />
    <ItemGroup
      as="ul"
      v-if="pending.length"
      class="composer-queue mx-3 -mb-px max-h-40 w-auto list-none gap-0 overflow-auto rounded-t-xl border border-b-0 border-border bg-card px-2.5 py-1 text-xs"
      :aria-label="t('draft.queuedMessages')"
    >
      <Item
        as="li"
        size="xs"
        class="min-h-control-sm flex-nowrap gap-2 px-0 py-1"
        v-for="message in pending"
        :key="message.id"
        :data-queued-message="message.id"
      >
        <ListEnd :size="15" class="shrink-0 text-muted-foreground" />
        <ItemContent
          class="composer-queue-text min-w-0 truncate [&_small]:text-muted-foreground"
          :aria-description="message.text"
        >
          {{ message.text || t("draft.queuedImage") }}
          <small v-if="message.imageCount">{{ t("draft.attachedImages", { n: message.imageCount }) }}</small>
          <Alert variant="destructive" v-if="message.error" class="whitespace-normal">{{ message.error }}</Alert>
        </ItemContent>
        <Badge v-if="message.kind === 'steer'" variant="secondary">{{ t("draft.steer") }}</Badge>
        <ActionHint v-else-if="running" :description="t('draft.steerHint')"
          ><Button
            variant="ghost"
            size="sm"
            class="composer-queue-steer"
            type="button"
            :disabled="message.delivering"
            @click="queuedAction(message.id, 'steer')"
          >
            <CornerDownRight data-icon="inline-start" />{{ t("draft.steer") }}
          </Button></ActionHint
        >
        <ActionHint :label="t('draft.editQueued')"
          ><Button
            variant="ghost"
            size="icon-xs"
            class="composer-queue-edit"
            type="button"
            :disabled="message.delivering || Boolean(queueEdit)"
            @click="editQueuedMessage(message)"
          >
            <Pencil data-icon="inline-start" /> </Button
        ></ActionHint>
        <ActionHint :label="t('draft.removeQueued')"
          ><Button
            variant="ghost"
            size="icon-xs"
            class="composer-queue-remove"
            type="button"
            :disabled="message.delivering"
            @click="queuedAction(message.id, 'remove')"
          >
            <Trash2 data-icon="inline-start" /> </Button
        ></ActionHint>
      </Item>
    </ItemGroup>
    <form
      v-if="queueEdit"
      class="composer-queue-editor mx-3 border border-border bg-card p-2 text-xs"
      @submit.prevent="saveQueueEdit"
      @keydown.stop
      @paste.stop
      @drop.prevent.stop
      @dragover.prevent.stop
    >
      <Field :data-disabled="queueEdit.saving" :data-invalid="!!queueEdit.error"
        ><Textarea
          :aria-invalid="!!queueEdit.error"
          :aria-describedby="queueEdit.error ? queueErrorId : undefined"
          class="field-sizing-fixed min-h-18 max-h-45 resize-y"
          ref="queueEditor"
          v-model="queueEdit.text"
          :aria-label="t('draft.editQueued')"
          :disabled="queueEdit.saving"
        />
        <small v-if="editingMessage?.imageCount">{{
          t("draft.attachedImages", { n: editingMessage.imageCount })
        }}</small>
        <FieldError v-if="queueEdit.error" :id="queueErrorId">{{ queueEdit.error }}</FieldError>
        <p v-else-if="!editingMessage || editingMessage.delivering || !running" role="status">
          {{ t("draft.queueEditUnavailable") }}
        </p>
      </Field>
      <div class="mt-1.5 flex justify-end gap-1.5">
        <Button
          variant="ghost"
          size="sm"
          type="button"
          class="composer-queue-edit-cancel"
          :disabled="queueEdit.saving"
          @click="queueEdit = undefined"
        >
          {{ t("draft.cancelQueueEdit") }}
        </Button>
        <Button size="sm" type="submit" class="composer-queue-edit-save" :disabled="!canSaveQueueEdit">
          {{ t("draft.saveQueueEdit") }}
        </Button>
      </div>
    </form>
    <InputGroup
      ref="composer"
      variant="card"
      class="prompt-composer block h-auto"
      :class="autoGrow ? 'border-0' : 'overflow-hidden rounded-2xl p-1 pl-2 shadow-(--shadow-rest)'"
    >
      <slot name="header" />
      <AttachmentGroup v-if="files.length" class="composer-files py-2">
        <Attachment
          size="sm"
          v-for="(file, index) in files"
          :key="index"
          class="composer-file min-w-0 flex-nowrap"
          :aria-description="file.path"
        >
          <AttachmentMedia><FileText :size="14" /></AttachmentMedia
          ><AttachmentContent
            ><AttachmentTitle>{{ file.name }}</AttachmentTitle></AttachmentContent
          >
          <AttachmentAction
            type="button"
            :disabled="busy || readingImages"
            :aria-label="t('draft.removeFile', { name: file.name })"
            @click.stop="
              files = files.filter((_, i) => i !== index);
              imageError = '';
            "
            ><XIcon class="size-3"
          /></AttachmentAction> </Attachment
      ></AttachmentGroup>
      <AttachmentGroup v-if="images.length" class="composer-images px-1 py-2">
        <Attachment v-for="(image, index) in images" :key="index" size="sm" orientation="vertical" class="w-auto">
          <ActionHint :label="t('draft.previewImage', { n: index + 1 })"
            ><Button
              variant="ghost"
              size="sm"
              class="composer-image-open h-auto cursor-zoom-in p-0"
              type="button"
              @click.stop="layout?.previewImage(image, t('draft.imageLabel', { n: index + 1 }))"
            >
              <img :src="imageDataUrl(image)" :alt="t('draft.imageLabel', { n: index + 1 })" /> </Button
          ></ActionHint>
          <AttachmentAction
            type="button"
            variant="outline"
            class="composer-image-remove absolute -top-1 -right-1 rounded-full"
            :disabled="busy || readingImages"
            :aria-label="t('draft.removeImage', { n: index + 1 })"
            @click.stop="
              images.splice(index, 1);
              imageError = '';
            "
            ><XIcon class="size-3"
          /></AttachmentAction> </Attachment></AttachmentGroup
      ><Alert
        variant="destructive"
        v-if="imageError || (images.length && !supportsImages)"
        class="composer-image-error my-1"
      >
        {{ imageError || t("draft.imagesUnsupported") }}
      </Alert>
      <p v-if="readingImages" class="my-1 flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
        <Spinner />{{ t("draft.filesReading") }}
      </p>
      <InputGroupTextarea
        class="block text-lg leading-(--line-height-body)"
        :class="
          autoGrow
            ? 'field-sizing-fixed mt-1 min-h-40 max-h-[400px] p-2.5'
            : 'min-h-[78px] max-h-[220px] field-sizing-fixed resize-y py-2 pr-8 pl-1.5'
        "
        ref="editorField"
        v-model="draft"
        :disabled="(!runnable && !editable) || busy"
        :placeholder="placeholder ?? t('draft.placeholder')"
        aria-haspopup="listbox"
        :aria-label="placeholder ?? t('draft.placeholder')"
        :aria-controls="slashQuery !== null ? slashMenuId : undefined"
        :aria-expanded="slashQuery !== null"
        :aria-activedescendant="slashActiveDescendant"
        @keydown="onKeydown"
        @compositionend="ime.onCompositionEnd"
        @focus="syncSlash"
        @blur="closeSlash" />
      <SlashMenu
        :list-id="slashMenuId"
        :commands="slashItems"
        :active-index="slashActive"
        :anchor="slashQuery !== null ? (editor ?? null) : null"
        :describe="describeSlash"
        :label="t('draft.slashMenuLabel')"
        :empty-label="t('draft.slashEmpty')"
        @select="selectSlash(slashItems[$event]!)"
        @hover="slashActive = $event" />
      <InputGroupAddon
        as="footer"
        align="block-end"
        class="@container min-h-control-sm flex-wrap justify-between gap-1.5 p-0 pt-1"
        :class="{ 'mt-1 border-t border-border': autoGrow }"
      >
        <span v-if="busy" class="whitespace-nowrap text-xs text-muted-foreground">{{ t("draft.working") }}</span>
        <ActionHint :label="t('draft.addFiles')"
          ><InputGroupButton
            variant="ghost"
            size="icon-xs"
            class="composer-attach"
            type="button"
            :disabled="!canAttach"
            @click="imagePicker?.click()"
          >
            <Paperclip data-icon="inline-start" /> </InputGroupButton
        ></ActionHint>
        <Popover v-if="worktreeAvailable && !running" v-model:open="worktreeOpen">
          <PopoverTrigger as-child
            ><ActionHint :description="worktreeTitle">
              <InputGroupButton
                :variant="state.worktree ? 'secondary' : 'ghost'"
                size="xs"
                type="button"
                class="composer-worktree-trigger nodrag nowheel flex-none"
                :disabled="!runnable || busy"
                :aria-label="t('draft.worktreeOptions')"
              >
                <GitBranch data-icon="inline-start" />
                <span class="@max-[350px]:hidden">{{ t("draft.branch") }}</span>
              </InputGroupButton>
            </ActionHint></PopoverTrigger
          >

          <PopoverContent
            as-child
            :reference="composer?.$el"
            side="bottom"
            align="start"
            :side-offset="8"
            :collision-padding="12"
            :aria-label="t('draft.worktreeOptions')"
          >
            <div class="composer-worktree-popover nodrag nowheel">
              <p class="composer-worktree-title">{{ t("draft.worktreeOptions") }}</p>
              <Label class="composer-worktree whitespace-nowrap">
                <Checkbox v-model="state.worktree" :disabled="!runnable || busy" />
                <span>{{ t("draft.worktree") }}</span>
              </Label>
              <Label v-if="state.worktree" class="mt-3 grid gap-1.5 text-xs text-muted-foreground">
                <span>{{ t("draft.worktreeBranch") }}</span>
                <Input
                  v-model="state.worktreeBranch"
                  class="composer-worktree-branch"
                  type="text"
                  :disabled="!runnable || busy"
                  :placeholder="t('draft.worktreeBranchPlaceholder')"
                />
              </Label>
            </div>
          </PopoverContent>
        </Popover>
        <div
          class="composer-settings ml-auto flex min-w-[min(100%,180px)] flex-1 flex-wrap items-center justify-end gap-0.5"
        >
          <DropdownMenu :modal="false">
            <DropdownMenuTrigger as-child :disabled="!runnable || busy || queueing || !modelOptions.length"
              ><ActionHint :description="`${providerName(model?.provider)} / ${modelName(model)}`">
                <InputGroupButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-composer-menu-trigger="model"
                  class="min-w-[min(100%,56px)] max-w-max flex-1"
                  :disabled="!runnable || busy || queueing || !modelOptions.length"
                  :aria-label="t('draft.modelMenu')"
                >
                  <span class="min-w-0 truncate"
                    ><span class="@max-[400px]:hidden">{{ providerName(model?.provider) }} / </span
                    >{{ modelName(model) }}</span
                  >
                  <ChevronDown data-icon="inline-end" />
                </InputGroupButton> </ActionHint
            ></DropdownMenuTrigger>
            <DropdownMenuContent data-composer-menu-content="model" class="min-w-40" align="end" :side-offset="5">
              <DropdownMenuGroup>
                <DropdownMenuSub v-for="group in modelProviders" :key="group.provider">
                  <DropdownMenuSubTrigger :data-model-provider="group.provider">
                    <span>{{ providerName(group.provider) }}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuPortal>
                    <DropdownMenuSubContent
                      class="max-h-(--reka-dropdown-menu-content-available-height) max-w-60 overflow-y-auto"
                      :side-offset="4"
                      :align-offset="-5"
                    >
                      <DropdownMenuItem
                        v-for="item in group.models"
                        :key="item.id"
                        :data-model-id="item.id"
                        @select="selectModel(item)"
                      >
                        <Check v-if="item.provider === model?.provider && item.id === model?.id" class="text-primary" />
                        <span v-else class="size-3 shrink-0" aria-hidden="true" />
                        <span class="min-w-0 flex-1 truncate">{{ modelName(item) }}</span>
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuPortal>
                </DropdownMenuSub>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu :modal="false">
            <DropdownMenuTrigger as-child :disabled="!runnable || busy || queueing"
              ><ActionHint :label="t('draft.thinkingMenu')">
                <InputGroupButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-composer-menu-trigger="thinking"
                  class="flex-none"
                  :disabled="!runnable || busy || queueing"
                >
                  <Brain data-icon="inline-start" />
                  <span class="@max-[250px]:hidden">{{ thinkingLevel || "off" }}</span>
                  <ChevronDown data-icon="inline-end" />
                </InputGroupButton> </ActionHint
            ></DropdownMenuTrigger>
            <DropdownMenuContent data-composer-menu-content="thinking" class="min-w-28" align="end" :side-offset="5">
              <DropdownMenuGroup>
                <DropdownMenuItem
                  v-for="level in thinkingLevels"
                  :key="level"
                  :data-thinking-level="level"
                  @select="onThinking(level, true)"
                >
                  <Check v-if="level === (thinkingLevel || 'off')" class="text-primary" />
                  <span v-else class="size-3 shrink-0" aria-hidden="true" />
                  <span>{{ level }}</span>
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu v-if="personas" :modal="false">
            <DropdownMenuTrigger as-child :disabled="!runnable || busy || queueing"
              ><ActionHint
                :description="
                  selectedPromptOverride
                    ? `${selectedPromptOverride.name} · ${t(`draft.personaMode_${selectedPromptOverride.mode}`)}`
                    : t('draft.personaOff')
                "
              >
                <InputGroupButton
                  type="button"
                  :variant="selectedPromptOverride ? 'secondary' : 'ghost'"
                  size="xs"
                  data-composer-menu-trigger="persona"
                  class="min-w-12 max-w-[150px] shrink"
                  :disabled="!runnable || busy || queueing"
                  :aria-label="t('draft.personaMenu')"
                >
                  <VenetianMask data-icon="inline-start" />
                  <span class="min-w-0 truncate @max-[350px]:hidden">{{
                    selectedPromptOverride?.name ?? t("draft.personaLabel")
                  }}</span>
                  <ChevronDown data-icon="inline-end" />
                </InputGroupButton> </ActionHint
            ></DropdownMenuTrigger>
            <DropdownMenuContent data-composer-menu-content="persona" align="end" :side-offset="5">
              <DropdownMenuGroup>
                <DropdownMenuItem @select="state.promptOverride = null">
                  <Check v-if="!selectedPromptOverride" class="text-primary" />
                  <span v-else class="size-3 shrink-0" aria-hidden="true" />
                  <span>{{ t("draft.personaOff") }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem v-if="!personas?.length" disabled>
                  <span class="size-3 shrink-0" aria-hidden="true" /><span>{{ t("draft.personaNone") }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-for="persona in personas"
                  :key="persona.name"
                  :data-persona-option="persona.name"
                  @select="state.promptOverride = { mode: personaMode, name: persona.name }"
                >
                  <Check v-if="selectedPromptOverride?.name === persona.name" class="text-primary" />
                  <span v-else class="size-3 shrink-0" aria-hidden="true" />
                  <span>{{ persona.name }}</span>
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <span>{{ t("draft.personaMode") }}</span>
                  </DropdownMenuSubTrigger>
                  <DropdownMenuPortal>
                    <DropdownMenuSubContent
                      class="max-h-(--reka-dropdown-menu-content-available-height) overflow-y-auto"
                      :side-offset="4"
                      :align-offset="-5"
                    >
                      <DropdownMenuItem v-for="mode in personaModes" :key="mode" @select="selectPersonaMode(mode)">
                        <Check v-if="mode === personaMode" class="text-primary" />
                        <span v-else class="size-3 shrink-0" aria-hidden="true" />
                        <span class="min-w-0 flex-1 truncate">{{ t(`draft.personaMode_${mode}`) }}</span>
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuPortal>
                </DropdownMenuSub>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <ActionHint
          v-if="queueing && onStop && hasContent"
          :label="pending.length ? t('draft.stopAndClear') : t('graph.stopBranch')"
          ><PromptInputSubmit type="button" status="streaming" data-action="composer-stop" @click="onStop()"
        /></ActionHint>
        <ActionHint
          :description="
            stopping
              ? pending.length
                ? t('draft.stopAndClear')
                : t('graph.stopBranch')
              : queueing
                ? `${t('draft.followUpHint')} · ${sendHint}`
                : sendHint
          "
          ><PromptInputSubmit
            type="button"
            data-action="composer-submit"
            :status="stopping ? 'streaming' : 'ready'"
            :data-intent="stopping ? 'stop' : 'send'"
            :aria-label="stopping ? (pending.length ? t('draft.stopAndClear') : t('graph.stopBranch')) : sendHint"
            :disabled="!stopping && !canSubmit"
            @click="stopping ? onStop?.() : submit()" /></ActionHint></InputGroupAddon
    ></InputGroup>
  </div>
</template>

<style scoped>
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
.prompt-composer textarea::-webkit-resizer {
  background: transparent;
}
.composer-images img {
  display: block;
  width: 68px;
  height: 58px;
  object-fit: cover;
  border: 1px solid var(--border);
  border-radius: 7px;
}
</style>

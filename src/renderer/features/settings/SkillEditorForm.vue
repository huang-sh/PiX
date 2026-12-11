<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  MAX_SKILL_BYTES,
  skillBodyError,
  skillDescriptionError,
  skillDisplayNameError,
  slugifySkillName,
} from "../../../shared/skills";
import { usePixieStore } from "../../stores/pixie";
import type { SkillControl } from "../../../shared/contracts";
import type { RuntimeSkillDocument } from "../../../shared/types";
import { useSessionStore } from "../../stores/session";
import Button from "../../components/ui/Button.vue";
import Dialog from "../../components/ui/Dialog.vue";
import Switch from "../../components/ui/Switch.vue";

const props = defineProps<{
  skill?: RuntimeSkillDocument;
  scope: "user" | "project";
  readonly?: boolean;
  owner?: "canvas" | "pixie";
}>();
const emit = defineEmits<{ saved: [path: string]; cancel: [] }>();
const { t } = useI18n();
const session = useSessionStore();
const busy = ref(false);
// The document the editor opens with comes from the locale, so a Chinese UI
// does not seed an English SKILL.md.
const starter = (name: string) => t("settings.skillTemplate", { name: name.trim() || t("settings.newSkill") });
const error = ref("");
const nameInput = ref<HTMLInputElement>();

const draft = reactive({
  name: props.skill?.name ?? "",
  description: props.skill?.description ?? "",
  body: props.skill?.body.trim() ?? "",
  disableModelInvocation: props.skill?.disableModelInvocation ?? false,
});

// Which fields the user has left. An empty field stays quiet until then —
// filling in the name must not nag about the description not reached yet.
const left = reactive({ name: false, description: false, body: false });
// The folder an existing skill lives in, taken from its own path: a skill can
// sit in `.agents/skills` or a package, so naming a root here would lie.
const skillFolder = computed(() => (props.skill ? props.skill.path.replace(/[\\/][^\\/]*$/, "") : ""));
const bytes = computed(() => new TextEncoder().encode(draft.body).length);
// The counter exists to warn about the cap, so it never reports a non-empty
// body as "0 KB": under a kilobyte it says so, and small sizes keep a decimal.
const kilobytes = computed(() => {
  if (bytes.value < 1024) return "<1";
  return bytes.value < 10_240 ? Number((bytes.value / 1024).toFixed(1)) : Math.round(bytes.value / 1024);
});

const nameIssue = computed(() => skillDisplayNameError(draft.name));
const descriptionIssue = computed(() => skillDescriptionError(draft.description));
const bodyIssue = computed(() => skillBodyError(draft.body));
const invalid = computed(() => !!(nameIssue.value || descriptionIssue.value || bodyIssue.value));
// A field reports a broken rule once it has content; an empty one waits until
// the user leaves it, so the form never complains about a field still ahead.
const errorKey = computed(() => {
  if (nameIssue.value && (left.name || draft.name.trim())) return `settings.skillError.${nameIssue.value}`;
  if (descriptionIssue.value && (left.description || draft.description.trim()))
    return `settings.skillError.${descriptionIssue.value}`;
  if (bodyIssue.value && (left.body || draft.body.trim())) return `settings.skillError.${bodyIssue.value}`;
  return "";
});

// A host error describes the attempt that just failed, so editing the draft
// clears it instead of leaving a stale message under a fixed form.
watch(draft, () => {
  error.value = "";
});

function setName(value: string) {
  draft.name = value;
  // Seed the body once so a new skill is never a blank page, but never
  // overwrite instructions the user has already started writing.
  if (!props.skill && !draft.body.trim()) draft.body = starter(value);
}

// Leaving a field for another field is the moment an empty one may speak.
// Leaving it for a button is not: the dialog grows when a message appears, and
// a centred dialog then lifts that button from under the pointer mid-click.
function leave(field: "name" | "description" | "body", event: FocusEvent) {
  left[field] = !(event.relatedTarget instanceof Element && event.relatedTarget.closest("button"));
}

async function save() {
  if (busy.value) return;
  // Every field has its say once Save is pressed.
  if (invalid.value) {
    left.name = left.description = left.body = true;
    return;
  }
  busy.value = true;
  error.value = "";
  // The frontmatter name has to satisfy the Agent Skills spec even when the
  // author typed something more readable; the field's hint shows the result.
  const name = slugifySkillName(draft.name);
  try {
    const input: SkillControl = props.skill
      ? {
          action: "updateSkill",
          path: props.skill.path,
          name,
          description: draft.description.trim(),
          body: draft.body,
          disableModelInvocation: draft.disableModelInvocation,
        }
      : {
          action: "createSkill",
          scope: props.scope,
          name,
          description: draft.description.trim(),
          body: draft.body,
          disableModelInvocation: draft.disableModelInvocation,
        };
    const result =
      props.owner === "pixie" ? await usePixieStore().manageSkills(input) : await session.control<unknown>(input);
    if (!result || typeof result !== "object" || !("path" in result) || typeof result.path !== "string")
      throw new Error("Skill save returned no path");
    emit("saved", result.path);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog
    as="form"
    size="md"
    data-skill-form
    :aria-busy="busy"
    closable
    :busy="busy"
    :title="t(props.readonly ? 'settings.viewSkill' : skill ? 'settings.editSkill' : 'settings.newSkill')"
    :description="t('settings.skillSheetSubtitle')"
    @open-auto-focus.prevent="nextTick(() => nameInput?.focus())"
    @submit.prevent="save"
    @cancel="emit('cancel')"
  >
    <label class="ui-field">
      <span>{{ t("settings.skillName") }}</span>
      <input
        ref="nameInput"
        :value="draft.name"
        data-skill-name
        :placeholder="t('settings.skillNamePlaceholder')"
        :readonly="props.readonly"
        @input="setName(($event.target as HTMLInputElement).value)"
        @blur="leave('name', $event)"
      />
    </label>

    <label class="ui-field">
      <span>{{ t("settings.skillDescription") }}</span>
      <textarea
        v-model="draft.description"
        data-skill-description
        rows="2"
        :placeholder="t('settings.skillDescriptionPlaceholder')"
        :readonly="props.readonly"
        @blur="leave('description', $event)"
      />
    </label>

    <div class="ui-field">
      <span class="skill-field-heading"
        ><span>{{ t("settings.skillBody") }}</span
        ><span class="skill-byte-count" :class="{ 'is-over': bytes > MAX_SKILL_BYTES }">{{
          t("settings.skillBytes", { used: kilobytes, max: MAX_SKILL_BYTES / 1024 })
        }}</span></span
      >
      <textarea
        v-model="draft.body"
        class="skill-body"
        data-skill-body
        rows="14"
        spellcheck="false"
        :aria-label="t('settings.skillBody')"
        :placeholder="starter('')"
        :readonly="props.readonly"
        @blur="leave('body', $event)"
      />
    </div>

    <div class="ui-field">
      <span>{{ t("settings.skillScope") }}</span>
      <div class="skill-tile">
        <div class="skill-tile-copy">
          <span v-if="skill" class="skill-tile-label is-path" :title="skill.path">{{ skillFolder }}</span>
          <template v-else>
            <span class="skill-tile-label">{{
              scope === "project" ? t("settings.skillScopeProject") : t("settings.skillScopeUser")
            }}</span>
            <span class="skill-tile-hint">{{
              t(scope === "project" ? "settings.skillScopeDecided" : "settings.skillScopeDefaultUser")
            }}</span>
          </template>
        </div>
      </div>
    </div>

    <label class="ui-field">
      <span>{{ t("settings.skillInvocation") }}</span>
      <div class="skill-tile">
        <div class="skill-tile-copy">
          <span class="skill-tile-label">{{
            t(draft.disableModelInvocation ? "settings.manualSkill" : "settings.skillAuto")
          }}</span>
          <span class="skill-tile-hint">{{
            t(draft.disableModelInvocation ? "settings.skillManualOnlyHint" : "settings.skillAutoHint")
          }}</span>
        </div>
        <Switch
          data-skill-invocation
          :model-value="!draft.disableModelInvocation"
          :aria-label="t('settings.skillAuto')"
          :disabled="props.readonly"
          @update:model-value="draft.disableModelInvocation = !draft.disableModelInvocation"
        />
      </div>
    </label>

    <template #footer>
      <p v-if="error" class="ui-callout is-danger skill-sheet-error" role="alert">{{ error }}</p>
      <p v-else-if="errorKey" class="ui-callout is-danger skill-sheet-error" role="alert">{{ t(errorKey) }}</p>
      <span class="skill-sheet-note">{{ t("settings.skillSheetNote") }}</span>
      <Button type="button" variant="ghost" :disabled="busy" @click="emit('cancel')">{{
        t("settings.customCancel")
      }}</Button>
      <Button v-if="!props.readonly" type="submit" data-skill-save :disabled="busy || invalid">{{
        t(busy ? "settings.saving" : "common.save")
      }}</Button>
    </template>
  </Dialog>
</template>

<style scoped>
.skill-field-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.skill-byte-count {
  color: var(--faint);
  font-size: var(--font-size-caption);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}
.skill-byte-count.is-over {
  color: var(--danger);
}
.skill-body {
  font-family: var(--font-mono);
  font-size: var(--font-size-caption);
  line-height: 1.6;
  resize: vertical;
}
.skill-tile {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface-subtle);
}
.skill-tile-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}
.skill-tile-label {
  color: var(--text);
  font-size: var(--font-size-small);
  font-weight: 500;
}
.skill-tile-label.is-path {
  display: block;
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.skill-tile-hint {
  color: var(--muted);
  font-size: var(--font-size-caption);
  line-height: 1.45;
}
/* The message takes the footer's full first line, above the actions. */
.skill-sheet-error {
  flex-basis: 100%;
}
.skill-sheet-note {
  max-width: 30ch;
  margin-right: auto;
  color: var(--faint);
  font-size: var(--font-size-caption);
  line-height: 1.45;
}
</style>

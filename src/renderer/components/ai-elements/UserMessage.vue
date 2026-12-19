<script setup lang="ts">
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import MessageImages from "@/components/MessageImages.vue";
import CopyButton from "@/components/CopyButton.vue";
import type { SessionImage } from "../../../shared/types";
import { useI18n } from "vue-i18n";
defineProps<{ text: string; images?: SessionImage[] }>();
const { t } = useI18n();
</script>
<template>
  <Message as="article" class="branch-message user" align="end">
    <MessageContent class="items-end gap-1">
      <Bubble v-if="text || !images?.length" align="end" variant="muted" class="max-w-[calc(100%-28px)]">
        <BubbleContent as="p" class="m-0 text-lg whitespace-pre-wrap wrap-anywhere">{{
          text || t("common.empty")
        }}</BubbleContent>
      </Bubble>
      <MessageImages :images="images" />
      <MessageFooter class="gap-1 px-0"><slot /><CopyButton :text="text" /></MessageFooter>
    </MessageContent>
  </Message>
</template>

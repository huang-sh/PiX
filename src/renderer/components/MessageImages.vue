<script setup lang="ts">
import { AttachmentGroup, Attachment } from "@/components/ui/attachment";
import type { SessionImage } from "../../shared/types";
import MessageImage from "./MessageImage.vue";
defineProps<{ images?: SessionImage[] }>();
</script>

<template>
  <AttachmentGroup v-if="images?.length" class="message-images mt-2">
    <Attachment v-for="(image, index) in images" :key="index" size="sm" orientation="vertical" class="w-auto border-0"
      ><MessageImage :image="image" :index="index"
    /></Attachment>
  </AttachmentGroup>
</template>

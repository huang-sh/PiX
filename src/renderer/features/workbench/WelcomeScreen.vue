<script setup lang="ts">
import { Empty, EmptyHeader, EmptyContent, EmptyDescription } from "@/components/ui/empty";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";

const emit = defineEmits<{ openProject: [] }>();
const { t } = useI18n();
// Bound at runtime (not compiled by transformAssetUrls) so it resolves
// against the document URL: the public-dir icon.png ships next to the
// built index.html and is served at the dev-server root.
const logoSrc = "icon.png";
</script>

<template>
  <Empty class="h-full gap-11 border-0 bg-transparent text-foreground" data-welcome>
    <EmptyHeader class="max-w-full gap-0">
      <span class="welcome-logo-wrap">
        <img class="welcome-logo" :src="logoSrc" alt="PiX" draggable="false" />
      </span>
      <h1 class="welcome-wordmark">PiX</h1>
      <EmptyDescription class="welcome-tagline">{{ t("welcome.tagline") }}</EmptyDescription></EmptyHeader
    >
    <EmptyContent class="welcome-actions">
      <Button data-action="welcome-open-project" @click="emit('openProject')">
        {{ t("welcome.openProject") }}
      </Button>
    </EmptyContent></Empty
  >
</template>

<style scoped>
.welcome-logo-wrap {
  position: relative;
  display: grid;
  place-items: center;
  animation: welcome-pop 0.65s cubic-bezier(0.16, 1, 0.3, 1) both;
}
.welcome-logo {
  width: 118px;
  height: 118px;
  border-radius: 27px;
  box-shadow: var(--shadow);
  animation: welcome-float 3.6s ease-in-out 0.65s infinite alternate;
}
.welcome-wordmark {
  margin: 26px 0 0;
  font-size: 42px;
  font-weight: 750;
  letter-spacing: 0.02em;
  animation: welcome-tracking 0.8s cubic-bezier(0.2, 0.8, 0.2, 1) 0.15s both;
}
.welcome-tagline {
  margin: 10px 0 0;
  max-width: 560px;
  color: var(--muted);
  font-size: var(--font-size-ui);
  line-height: 1.7;
  text-align: center;
  animation: welcome-rise 0.6s ease 0.4s both;
}
.welcome-actions {
  animation: welcome-rise 0.6s ease 0.6s both;
}
@keyframes welcome-pop {
  from {
    transform: scale(0.55);
    opacity: 0;
  }
}
@keyframes welcome-float {
  from {
    transform: translateY(-1px);
  }
  to {
    transform: translateY(-7px);
  }
}
@keyframes welcome-rise {
  from {
    transform: translateY(10px);
    opacity: 0;
  }
}
@keyframes welcome-tracking {
  from {
    letter-spacing: 0.3em;
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .welcome-logo-wrap,
  .welcome-logo,
  .welcome-wordmark,
  .welcome-tagline,
  .welcome-actions {
    animation: none;
  }
}
</style>

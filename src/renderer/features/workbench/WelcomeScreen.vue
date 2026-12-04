<script setup lang="ts">
import { useI18n } from "vue-i18n";
import Button from "../../components/ui/Button.vue";

const emit = defineEmits<{ openProject: [] }>();
const { t } = useI18n();
// Bound at runtime (not compiled by transformAssetUrls) so it resolves
// against the document URL: the public-dir icon.png ships next to the
// built index.html and is served at the dev-server root.
const logoSrc = "icon.png";
</script>

<template>
  <div class="welcome" data-welcome>
    <div class="welcome-hero">
      <span class="welcome-logo-wrap">
        <img class="welcome-logo" :src="logoSrc" alt="PiX" draggable="false" />
      </span>
      <h1 class="welcome-wordmark">PiX</h1>
      <p class="welcome-tagline">{{ t("welcome.tagline") }}</p>
    </div>
    <div class="welcome-actions">
      <Button data-action="welcome-open-project" @click="emit('openProject')">
        {{ t("welcome.openProject") }}
      </Button>
    </div>
  </div>
</template>

<style scoped>
/* First-run welcome screen (logo animation) — see WelcomeScreen.vue. */
.welcome {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 44px;
}
.welcome-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
}
.welcome-logo-wrap {
  position: relative;
  display: grid;
  place-items: center;
  animation: welcome-pop 0.65s cubic-bezier(0.2, 1.4, 0.4, 1) both;
}
.welcome-logo {
  width: 118px;
  height: 118px;
  border-radius: 27px;
  box-shadow:
    0 8px 24px rgba(28, 36, 48, 0.12),
    0 0 0 1px rgba(28, 36, 48, 0.04);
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
  display: flex;
  align-items: center;
  gap: 10px;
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
</style>

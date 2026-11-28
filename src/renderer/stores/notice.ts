import { defineStore } from "pinia";

export const NOTICE_AUTO_DISMISS_MS = 6000;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

export const useNoticeStore = defineStore("notice", {
  state: () => ({
    notice: undefined as { level: string; message: string } | undefined,
  }),
  actions: {
    showNotice(message: string, level = "info") {
      clearTimeout(noticeTimer);
      this.notice = { message, level };
      // Errors stay until dismissed; anything less urgent auto-expires so the
      // corner does not accumulate a stale message the user never clicked.
      if (level !== "error")
        noticeTimer = setTimeout(() => {
          this.notice = undefined;
        }, NOTICE_AUTO_DISMISS_MS);
    },
    dismissNotice() {
      clearTimeout(noticeTimer);
      this.notice = undefined;
    },
  },
});

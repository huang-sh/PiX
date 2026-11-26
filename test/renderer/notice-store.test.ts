import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTICE_AUTO_DISMISS_MS, useNoticeStore } from "../../src/renderer/stores/notice";

describe("notice store", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => vi.useRealTimers());

  it("auto-dismisses info and warning notices but keeps errors until clicked", () => {
    vi.useFakeTimers();
    const notice = useNoticeStore();

    notice.showNotice("Copied last Pi response");
    expect(notice.notice?.level).toBe("info");
    vi.advanceTimersByTime(NOTICE_AUTO_DISMISS_MS - 1);
    expect(notice.notice?.message).toBe("Copied last Pi response");
    vi.advanceTimersByTime(1);
    expect(notice.notice).toBeUndefined();

    notice.showNotice("No assistant response to copy", "warning");
    vi.advanceTimersByTime(NOTICE_AUTO_DISMISS_MS);
    expect(notice.notice).toBeUndefined();

    notice.showNotice("boom", "error");
    vi.advanceTimersByTime(NOTICE_AUTO_DISMISS_MS * 10);
    expect(notice.notice?.message).toBe("boom");

    notice.dismissNotice();
    expect(notice.notice).toBeUndefined();
  });

  it("replaces the pending auto-dismiss timer when a new notice arrives", () => {
    vi.useFakeTimers();
    const notice = useNoticeStore();

    notice.showNotice("first");
    vi.advanceTimersByTime(NOTICE_AUTO_DISMISS_MS / 2);
    notice.showNotice("boom", "error");
    vi.advanceTimersByTime(NOTICE_AUTO_DISMISS_MS * 10);
    expect(notice.notice?.message).toBe("boom");
  });
});

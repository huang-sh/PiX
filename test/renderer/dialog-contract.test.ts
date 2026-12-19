import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, nextTick, ref, useId } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "../../src/renderer/components/ui/dialog";
import { i18n } from "../../src/renderer/i18n";

enableAutoUnmount(afterEach);
beforeEach(() => {
  i18n.global.locale.value = "en";
});
afterEach(() => vi.restoreAllMocks());
const settle = async () => {
  await nextTick();
  await flushPromises();
  await nextTick();
};
function required(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}
const fixture = (template: string, setup: () => object = () => ({})) =>
  mount(defineComponent({ components: { Dialog, DialogContent, DialogTitle, DialogDescription }, template, setup }), {
    attachTo: document.body,
    global: { plugins: [i18n] },
  });

describe("dialog public description ownership", () => {
  it("uses the primitive association when a description is present", async () => {
    fixture(
      '<Dialog :open="true"><DialogContent><DialogTitle>Title</DialogTitle><DialogDescription>Details</DialogDescription></DialogContent></Dialog>',
    );
    await settle();
    const description = required("[data-slot=dialog-description]");
    expect(description.id).not.toBe("");
    expect(required("[role=dialog]").getAttribute("aria-describedby")).toBe(description.id);
    expect(document.getElementById(description.id)?.textContent).toBe("Details");
  });

  it("forwards explicit absence to Content rather than the outer Portal", async () => {
    fixture(
      '<Dialog :open="true"><DialogContent :aria-describedby="undefined" aria-label="Caller title" data-owner="caller"><DialogTitle>Title</DialogTitle></DialogContent></Dialog>',
    );
    await settle();
    const content = required("[role=dialog]");
    expect(content.getAttribute("aria-describedby")).toBeNull();
    expect(content.getAttribute("aria-label")).toBe("Caller title");
    expect(content.dataset.owner).toBe("caller");
  });

  it("keeps an explicit valid external description even with an internal Description", async () => {
    fixture(
      '<div><p id="outside-description">Caller details</p><Dialog :open="true"><DialogContent aria-describedby="outside-description"><DialogTitle>Title</DialogTitle><DialogDescription>Internal details</DialogDescription></DialogContent></Dialog></div>',
    );
    await settle();
    expect(required("[role=dialog]").getAttribute("aria-describedby")).toBe("outside-description");
    expect(required("#outside-description").textContent).toBe("Caller details");
  });

  it("supports same-root add/remove/add through a stable public Content/Description ID", async () => {
    const show = ref(true);
    fixture(
      '<Dialog :open="true"><DialogContent :aria-describedby="show ? id : undefined"><DialogTitle>Title</DialogTitle><DialogDescription v-if="show" :id="id">Dynamic details</DialogDescription></DialogContent></Dialog>',
      () => ({ show, id: useId() }),
    );
    await settle();
    const content = required("[role=dialog]");
    const id = required("[data-slot=dialog-description]").id;
    expect(content.getAttribute("aria-describedby")).toBe(id);
    show.value = false;
    await settle();
    expect(document.querySelector("[data-slot=dialog-description]")).toBeNull();
    expect(content.getAttribute("aria-describedby")).toBeNull();
    show.value = true;
    await settle();
    expect(required("[data-slot=dialog-description]").id).toBe(id);
    expect(content.getAttribute("aria-describedby")).toBe(id);
  });

  it("isolates two roots through unmount/reopen and updates locale/close labels", async () => {
    const first = ref(true),
      message = ref("First details");
    const priorPointer = document.body.style.pointerEvents;
    const wrapper = fixture(
      '<div><Dialog v-if="first" :open="true"><DialogContent data-first><DialogTitle>First</DialogTitle><DialogDescription>{{ message }}</DialogDescription></DialogContent></Dialog><Dialog :open="true"><DialogContent data-second><DialogTitle>Second</DialogTitle><DialogDescription>Second details</DialogDescription></DialogContent></Dialog></div>',
      () => ({ first, message }),
    );
    await settle();
    const firstId = required("[data-first]").getAttribute("aria-describedby");
    const secondId = required("[data-second]").getAttribute("aria-describedby");
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(firstId).not.toBe(secondId);
    message.value = "第一详情";
    i18n.global.locale.value = "zh-CN";
    await settle();
    expect(required("[data-first] [data-slot=dialog-description]").textContent).toBe("第一详情");
    expect(required("[data-first] [data-slot=dialog-close]").textContent).toContain("关闭");
    expect(required("[data-first] [data-slot=dialog-close]").getAttribute("type")).toBe("button");
    first.value = false;
    await settle();
    expect(document.querySelector("[data-first]")).toBeNull();
    expect(required("[data-second]").getAttribute("aria-describedby")).toBe(secondId);
    first.value = true;
    await settle();
    const reopened = required("[data-first]").getAttribute("aria-describedby");
    expect(reopened).toBeTruthy();
    expect(reopened).not.toBe(secondId);
    expect(required("[data-second] [data-slot=dialog-description]").textContent).toBe("Second details");
    wrapper.unmount();
    await settle();
    expect(document.querySelectorAll("[role=dialog],[data-slot=dialog-overlay]")).toHaveLength(0);
    expect(document.body.style.pointerEvents).toBe(priorPointer);
  });
});

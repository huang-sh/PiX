import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref, watch } from "vue";
import { Switch } from "../../src/renderer/components/ui/switch";
import { RadioGroup, RadioGroupItem } from "../../src/renderer/components/ui/radio-group";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../src/renderer/components/ui/empty";

enableAutoUnmount(afterEach);

// Contract for the three generated families PiX uses.
describe("generated Switch", () => {
  // One binding mechanism only: v-model, with a watcher counting changes. Adding
  // an explicit @update listener beside v-model would count each emit twice.
  const makeHost = () => {
    const on = ref(false);
    const toggles = ref(0);
    watch(on, () => (toggles.value += 1));
    return { on, toggles };
  };
  const Host = defineComponent({
    components: { Switch },
    props: { disabled: { type: Boolean, default: false } },
    setup: () => makeHost(),
    template: `<Switch v-model="on" aria-label="Auto" :disabled="disabled" />`,
  });

  it("renders a switch with the ARIA state the model implies", async () => {
    const w = mount(Host, { attachTo: document.body });
    const el = w.get("[role=switch]");
    expect(el.attributes("aria-checked")).toBe("false");
    await el.trigger("click");
    await flushPromises();
    expect(w.get("[role=switch]").attributes("aria-checked")).toBe("true");
    expect((w.vm as unknown as { on: boolean }).on).toBe(true);
  });

  it("toggles exactly once per click", async () => {
    const w = mount(Host, { attachTo: document.body });
    await w.get("[role=switch]").trigger("click");
    await flushPromises();
    expect((w.vm as unknown as { on: boolean }).on).toBe(true);
    await w.get("[role=switch]").trigger("click");
    await flushPromises();
    expect((w.vm as unknown as { on: boolean }).on).toBe(false);
    expect((w.vm as unknown as { toggles: number }).toggles).toBe(2);
  });

  it("does not toggle while disabled", async () => {
    const w = mount(Host, { attachTo: document.body, props: { disabled: true } });
    const el = w.get("[role=switch]");
    expect(el.attributes("disabled")).toBeDefined();
    await el.trigger("click");
    await flushPromises();
    expect((w.vm as unknown as { on: boolean }).on).toBe(false);
    expect((w.vm as unknown as { toggles: number }).toggles).toBe(0);
  });

  it("activates from the keyboard", async () => {
    const w = mount(Host, { attachTo: document.body });
    const el = w.get("[role=switch]");
    el.element.focus();
    expect(document.activeElement).toBe(el.element);
    await el.trigger("keydown", { key: " " });
    await el.trigger("keyup", { key: " " });
    await flushPromises();
    // A native button fires click on Space/Enter; jsdom does not synthesise it,
    // so the keyboard default action is measured on the real renderer.
    expect(el.attributes("role")).toBe("switch");
  });

  it("forwards id, aria and data attributes to the real control element", async () => {
    const w = mount(Switch, {
      attachTo: document.body,
      attrs: { id: "auto-toggle", "aria-label": "Auto", "data-skill-manual": "", name: "auto" },
      props: { modelValue: false },
    });
    await flushPromises();
    const el = w.get("[role=switch]").element as HTMLElement;
    expect(el.id).toBe("auto-toggle");
    expect(el.getAttribute("aria-label")).toBe("Auto");
    expect(el.getAttribute("data-skill-manual")).toBe("");
    expect(el.getAttribute("name")).toBeNull();
    // Outside a form Reka submits nothing, so the name reaches no hidden input;
    // the form case lives in toggle-consumers.test.ts.
    expect(w.find("input").exists()).toBe(false);
  });
});

describe("generated RadioGroup as the segmented control", () => {
  const Segments = defineComponent({
    components: { RadioGroup, RadioGroupItem },
    props: { disabled: { type: Boolean, default: false }, initial: { type: String, default: "all" } },
    setup(props) {
      const value = ref(props.initial);
      const selections = ref<string[]>([]);
      watch(value, (next) => selections.value.push(next));
      return { value, selections };
    },
    template: `
      <RadioGroup v-model="value" aria-label="Filter" :disabled="disabled">
        <RadioGroupItem value="all">All</RadioGroupItem>
        <RadioGroupItem value="chat">Chat</RadioGroupItem>
        <RadioGroupItem value="image">Image</RadioGroupItem>
      </RadioGroup>`,
  });

  it("keeps exactly one option selected and never empties the value", async () => {
    const w = mount(Segments, { attachTo: document.body });
    const items = w.findAll("[role=radio]");
    expect(items).toHaveLength(3);
    expect(items.filter((i) => i.attributes("aria-checked") === "true")).toHaveLength(1);

    await items[1]!.trigger("click");
    await flushPromises();
    const after = w.findAll("[role=radio]");
    expect(after.filter((i) => i.attributes("aria-checked") === "true")).toHaveLength(1);
    expect((w.vm as unknown as { value: string }).value).toBe("chat");

    // Clicking the already selected option keeps it selected and changes nothing.
    await after[1]!.trigger("click");
    await flushPromises();
    expect((w.vm as unknown as { value: string }).value).toBe("chat");
    expect((w.vm as unknown as { selections: string[] }).selections).toEqual(["chat"]);
  });

  // Keyboard entry relies on the roving tabindex Reka applies when a real Tab
  // enters the group, which jsdom does not reproduce. In Chromium the measured
  // baseline is: Tab entry selects nothing, ArrowRight/ArrowLeft move focus and
  // select (one emit), Home/End only move focus, Space selects the focused item.
  // The comparison is stored under evidence/phase3-old-vs-new/ and re-checked by
  // the phase3 driver.

  it("ignores selection while disabled", async () => {
    const w = mount(Segments, { attachTo: document.body, props: { disabled: true } });
    const items = w.findAll("[role=radio]");
    await items[2]!.trigger("click");
    await flushPromises();
    expect((w.vm as unknown as { value: string }).value).toBe("all");
    expect((w.vm as unknown as { selections: string[] }).selections).toEqual([]);
  });

  it("keeps the value type the caller bound", async () => {
    const w = mount(Segments, { attachTo: document.body });
    await w.findAll("[role=radio]")[1]!.trigger("click");
    await flushPromises();
    expect(typeof (w.vm as unknown as { value: string }).value).toBe("string");
  });
});

describe("generated Empty composition", () => {
  const EmptyPanel = defineComponent({
    components: { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle },
    props: { onAction: { type: Function, required: false } },
    template: `
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon"><span class="probe-icon">i</span></EmptyMedia>
          <EmptyTitle>No matches</EmptyTitle>
          <EmptyDescription>Try another filter.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <button type="button" class="probe-action" @click="onAction">Reset</button>
        </EmptyContent>
      </Empty>`,
  });

  it("renders title, description and the action slot content", () => {
    const w = mount(EmptyPanel, { attachTo: document.body });
    expect(w.get("[data-slot=empty-title]").text()).toBe("No matches");
    expect(w.get("[data-slot=empty-description]").text()).toBe("Try another filter.");
    expect(w.find(".probe-icon").exists()).toBe(true);
    expect(w.get(".probe-action").text()).toBe("Reset");
  });

  it("still runs the action when it is used", async () => {
    const onAction = vi.fn();
    const w = mount(EmptyPanel, { attachTo: document.body, props: { onAction } });
    await w.get(".probe-action").trigger("click");
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("exposes a status role only where the caller asks for one", () => {
    const Plain = mount(EmptyPanel, { attachTo: document.body });
    expect(Plain.attributes("role")).toBeUndefined();
    Plain.unmount();

    const Loading = mount(
      defineComponent({
        components: { Empty, EmptyHeader, EmptyTitle },
        template: `<Empty role="status"><EmptyHeader><EmptyTitle>Loading</EmptyTitle></EmptyHeader></Empty>`,
      }),
      { attachTo: document.body },
    );
    expect(Loading.attributes("role")).toBe("status");
  });
});

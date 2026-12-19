import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, ref } from "vue";
import { NativeSelect, NativeSelectOption } from "../../src/renderer/components/ui/native-select";

afterEach(() => {
  vi.restoreAllMocks();
});

// The rejected-choice sequence: the user picks a value, the owner refuses it and
// keeps the previous one. What matters is that state and DOM agree afterwards,
// and that picking the same refused value again still reports a change.
const Harness = defineComponent({
  components: { NativeSelect, NativeSelectOption },
  props: { reject: { type: Boolean, default: true } },
  setup(props) {
    const value = ref("a");
    const attempts: string[] = [];
    const onUpdate = (next: string) => {
      attempts.push(next);
      if (props.reject) return; // owner refuses, state stays "a"
      value.value = next;
    };
    return { value, attempts, onUpdate };
  },
  template: `
    <NativeSelect :model-value="value" aria-label="Pick" @update:model-value="onUpdate">
      <NativeSelectOption value="a">A</NativeSelectOption>
      <NativeSelectOption value="b">B</NativeSelectOption>
      <NativeSelectOption value="c">C</NativeSelectOption>
    </NativeSelect>`,
});

describe("native select under a refused change", () => {
  it("reports the refused value once per pick, state unchanged", async () => {
    const w = mount(Harness, { attachTo: document.body });
    const select = w.get("select");
    await select.setValue("b");
    await flushPromises();
    expect((w.vm as unknown as { attempts: string[] }).attempts).toEqual(["b"]);
    expect((w.vm as unknown as { value: string }).value).toBe("a");
    w.unmount();
  });

  it("restores the accepted value after a refusal, then reports the same pick again", async () => {
    const w = mount(Harness, { attachTo: document.body });
    const select = w.get("select");
    await select.setValue("b");
    await flushPromises();
    // The component put the control back on its own; the test does not edit it.
    expect((select.element as HTMLSelectElement).value).toBe("a");

    await select.setValue("b");
    await flushPromises();
    expect((w.vm as unknown as { attempts: string[] }).attempts).toEqual(["b", "b"]);
    w.unmount();
  });

  it("reports a different refused value and then a different accepted one", async () => {
    const w = mount(Harness, { attachTo: document.body });
    const select = w.get("select");
    await select.setValue("b");
    await select.setValue("c");
    await flushPromises();
    expect((w.vm as unknown as { attempts: string[] }).attempts).toEqual(["b", "c"]);
    w.unmount();

    const accepted = mount(
      defineComponent({
        components: { Harness },
        template: `<Harness :reject="false" />`,
      }),
      { attachTo: document.body },
    );
    const inner = accepted.getComponent(Harness);
    await accepted.get("select").setValue("c");
    await flushPromises();
    expect((inner.vm as unknown as { value: string }).value).toBe("c");
    accepted.unmount();
  });

  it("keeps the uncontrolled contract when no model value is bound", async () => {
    const Plain = defineComponent({
      components: { NativeSelect, NativeSelectOption },
      template: `
        <NativeSelect aria-label="free">
          <NativeSelectOption value="a">A</NativeSelectOption>
          <NativeSelectOption value="b">B</NativeSelectOption>
        </NativeSelect>`,
    });
    const w = mount(Plain, { attachTo: document.body });
    const select = w.get("select");
    await select.setValue("b");
    await flushPromises();
    expect((select.element as HTMLSelectElement).value).toBe("b");
    w.unmount();
  });
});

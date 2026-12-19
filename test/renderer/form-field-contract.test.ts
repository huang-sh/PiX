import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { Input } from "../../src/renderer/components/ui/input";
import { Textarea } from "../../src/renderer/components/ui/textarea";
import { NativeSelect, NativeSelectOption } from "../../src/renderer/components/ui/native-select";
import { Label } from "../../src/renderer/components/ui/label";
import { Button } from "../../src/renderer/components/ui/button";

enableAutoUnmount(afterEach);

// Contract for the generated form fields as PiX uses them. Each case observes
// what a caller or a user can see: the value that round-trips, the option list
// the browser keeps, the native attributes that reach the element, and the
// events that fire. Pixel and keyboard-default behaviour is measured on the real
// renderer by docs/ui-migration/evidence/drivers/phase2-forms.mjs.
const Harness = defineComponent({
  components: { Input, Textarea, NativeSelect, NativeSelectOption, Label },
  setup() {
    const text = ref("");
    const area = ref("");
    const pick = ref("b");
    const changes = ref(0);
    return { text, area, pick, changes };
  },
  template: `
    <form @submit.prevent>
      <Label for="title">Title</Label>
      <Input id="title" v-model="text" name="title" placeholder="Type here" required />
      <Textarea v-model="area" name="notes" rows="3" />
      <NativeSelect v-model="pick" aria-label="Pick" @change="changes++">
        <NativeSelectOption value="">none</NativeSelectOption>
        <NativeSelectOption value="a">A</NativeSelectOption>
        <NativeSelectOption value="b">B</NativeSelectOption>
        <NativeSelectOption value="c" disabled>C</NativeSelectOption>
      </NativeSelect>
    </form>`,
});

describe("form field contract", () => {
  it("round-trips typed text through v-model", async () => {
    const w = mount(Harness, { attachTo: document.body });
    const input = w.get("#title");
    await input.setValue("hello");
    expect((w.vm as unknown as { text: string }).text).toBe("hello");
    expect((input.element as HTMLInputElement).value).toBe("hello");
  });

  it("keeps native attributes on the input element", () => {
    const w = mount(Harness, { attachTo: document.body });
    const el = w.get("#title").element as HTMLInputElement;
    expect(el.name).toBe("title");
    expect(el.placeholder).toBe("Type here");
    expect(el.required).toBe(true);
    expect(el.id).toBe("title");
  });

  it("associates a generated Label with a generated Input through for/id (component level)", () => {
    const w = mount(Harness, { attachTo: document.body });
    const label = w.get("label").element as HTMLLabelElement;
    expect(label.htmlFor).toBe("title");
    expect(w.get("#title").element).toBe(label.control);
  });

  it("renders textarea rows and round-trips its value", async () => {
    const w = mount(Harness, { attachTo: document.body });
    const area = w.get("textarea");
    expect((area.element as HTMLTextAreaElement).rows).toBe(3);
    expect((area.element as HTMLTextAreaElement).name).toBe("notes");
    await area.setValue("line one\nline two");
    expect((w.vm as unknown as { area: string }).area).toBe("line one\nline two");
  });

  it("keeps every native option and their disabled state", () => {
    const w = mount(Harness, { attachTo: document.body });
    const options = [...w.get("select").findAll("option")].map((o) => ({
      value: (o.element as HTMLOptionElement).value,
      disabled: (o.element as HTMLOptionElement).disabled,
    }));
    expect(options).toEqual([
      { value: "", disabled: false },
      { value: "a", disabled: false },
      { value: "b", disabled: false },
      { value: "c", disabled: true },
    ]);
    expect(w.get("select").element).toHaveProperty("tagName", "SELECT");
  });

  it("emits the new option value and fires the native change event", async () => {
    const w = mount(Harness, { attachTo: document.body });
    const select = w.get("select");
    await select.setValue("a");
    expect((w.vm as unknown as { pick: string }).pick).toBe("a");
    expect((w.vm as unknown as { changes: number }).changes).toBe(1);
  });

  it("honours disabled and readonly without losing the value", async () => {
    const w = mount(Input, {
      attachTo: document.body,
      props: { modelValue: "fixed", disabled: true, readonly: true },
    });
    const el = w.element as HTMLInputElement;
    expect(el.disabled).toBe(true);
    expect(el.readOnly).toBe(true);
    expect(el.value).toBe("fixed");
    w.unmount();
  });

  it("exposes aria-invalid and a describedby target so a field can show an error", () => {
    const Field = defineComponent({
      components: { Input },
      template: `
        <div>
          <span id="title-error">Required</span>
          <Input aria-invalid="true" aria-describedby="title-error" />
        </div>`,
    });
    const w = mount(Field, { attachTo: document.body });
    const el = w.get("input").element as HTMLInputElement;
    expect(el.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(el.getAttribute("aria-describedby")!)?.textContent).toBe("Required");
  });

  it("keeps a number input's value type when the caller converts it", async () => {
    const Num = defineComponent({
      components: { Input },
      setup() {
        const n = ref<number | undefined>(undefined);
        return { n };
      },
      template: `<Input type="number" :model-value="n" @update:model-value="n = Number($event)" />`,
    });
    const w = mount(Num, { attachTo: document.body });
    await w.get("input").setValue("42");
    expect((w.vm as unknown as { n: number }).n).toBe(42);
    expect(typeof (w.vm as unknown as { n: number }).n).toBe("number");
  });

  it("submits a real form from a generated Button, and not while it is disabled", async () => {
    const onSubmit = vi.fn();
    const Form = defineComponent({
      components: { Input, Button },
      props: { blocked: { type: Boolean, default: false } },
      setup(props) {
        return { onSubmit };
      },
      template: `<form @submit.prevent="onSubmit"><Input name="q" /><Button type="submit" :disabled="blocked">Go</Button></form>`,
    });
    const w = mount(Form, { attachTo: document.body });
    const button = w.get("button");
    expect(button.attributes("data-slot")).toBe("button");
    await button.trigger("click");
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await w.setProps({ blocked: true });
    await w.get("button").trigger("click");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await flushPromises();
  });
});

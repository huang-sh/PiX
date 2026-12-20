import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { defineComponent, h } from "vue";
import { Button, buttonVariants } from "../../src/renderer/components/ui/button";
import { cn } from "../../src/renderer/lib/utils";

// Contract for the generated shadcn-vue Button as PiX uses it. Consumers pass
// variant/size/type/disabled and their own class; they must not need a legacy
// wrapper, and they must not get a second `loading` prop (busy is the caller's
// `:disabled` plus a Spinner slot).
function part(wrapper: ReturnType<typeof mount>, selector: string) {
  const el = wrapper.element as HTMLElement;
  return el.matches(selector) ? el : el.querySelector(selector);
}

describe("ui/button", () => {
  it("renders a real <button> by default and forwards the native type", () => {
    const submit = mount(Button, { props: { type: "submit" }, slots: { default: "Save" } });
    expect(submit.element.tagName).toBe("BUTTON");
    expect(submit.attributes("type")).toBe("submit");
    submit.unmount();

    const plain = mount(Button, { slots: { default: "Cancel" } });
    expect(plain.attributes("type") ?? "button").toBe("button");
    plain.unmount();
  });

  it("keeps default variant and size when none is given", () => {
    const w = mount(Button, { slots: { default: "OK" } });
    const el = w.element as HTMLElement;
    expect(el.dataset.slot).toBe("button");
    expect(w.classes()).toContain("bg-primary");
    expect(w.classes()).toContain("h-control");
    expect(el.getAttribute("data-variant")).toBeNull();
    w.unmount();
  });

  it("maps each PiX variant to upstream names", () => {
    for (const [variant, token] of [
      ["ghost", "hover:bg-muted"],
      ["outline", "border-border"],
      ["secondary", "bg-secondary"],
      ["destructive", "text-destructive"],
    ] as const) {
      const w = mount(Button, { props: { variant }, slots: { default: "v" } });
      expect(w.classes(), variant).toContain(token);
      expect((w.element as HTMLElement).dataset.variant).toBe(variant);
      w.unmount();
    }
  });

  it("exposes the PiX control heights through size", () => {
    const expectations = {
      default: "h-control",
      sm: "h-control-sm",
      xs: "h-control-sm",
      lg: "h-control-lg",
      icon: "size-control-sm",
      "icon-sm": "size-control-sm",
      "icon-lg": "size-control",
    } as const;
    for (const [size, token] of Object.entries(expectations)) {
      const w = mount(Button, { props: { size }, slots: { default: "s" } });
      expect(w.classes(), size).toContain(token);
      w.unmount();
    }
  });

  it("lets a caller's class win over the variant through cn", () => {
    const w = mount(Button, { props: { size: "default", class: "h-9" }, slots: { default: "x" } });
    expect(w.classes()).toContain("h-9");
    expect(w.classes()).not.toContain("h-control");
    w.unmount();

    const z = mount(Button, { props: { class: "z-dialog" }, slots: { default: "x" } });
    const z2 = mount(Button, { props: { class: cn("z-dialog", "z-menu") }, slots: { default: "x" } });
    expect(z.classes()).toContain("z-dialog");
    expect(z2.classes()).toContain("z-menu");
    expect(z2.classes()).not.toContain("z-dialog");
    z.unmount();
    z2.unmount();
  });

  it("disables natively and does not fire click while disabled", async () => {
    const w = mount(Button, { props: { disabled: true }, slots: { default: "no" } });
    const el = w.element as HTMLButtonElement;
    expect(el.disabled).toBe(true);
    expect(el.hasAttribute("disabled")).toBe(true);
    await w.trigger("click");
    expect(w.emitted("click")).toBeUndefined();
    w.unmount();
  });

  it("fires click from the mouse and takes focus", async () => {
    const w = mount(Button, { attachTo: document.body, slots: { default: "ok" } });
    await w.trigger("click");
    expect(w.emitted("click")).toHaveLength(1);

    const el = w.element as HTMLElement;
    el.focus();
    expect(document.activeElement).toBe(el);
    w.unmount();
    // Keyboard activation (Space/Enter producing a click) is the browser's
    // default action, which jsdom does not synthesize. It is measured on the
    // real renderer by docs/ui-migration/evidence/drivers/phase2-forms.mjs.
  });

  it("forwards aria, data, title and form attributes to the button element", () => {
    const w = mount(Button, {
      props: {
        "aria-busy": "true",
        "aria-pressed": "true",
        "data-action": "settings-save",
        title: "Save",
        form: "settings-form",
      },
      slots: { default: "Save" },
    });
    expect(part(w, "button")?.getAttribute("aria-busy")).toBe("true");
    expect(part(w, "button")?.getAttribute("aria-pressed")).toBe("true");
    expect(part(w, "button")?.getAttribute("data-action")).toBe("settings-save");
    expect(part(w, "button")?.getAttribute("title")).toBe("Save");
    expect(part(w, "button")?.getAttribute("form")).toBe("settings-form");
    w.unmount();
  });

  it("renders the slot content and a leading Spinner without a loading prop", () => {
    const Child = defineComponent({ render: () => h("span", { class: "icon" }, "i") });
    const w = mount(Button, {
      props: { disabled: true },
      slots: { default: () => [h(Child), "Saving"] },
    });
    expect(w.find(".icon").exists()).toBe(true);
    expect(w.text()).toContain("Saving");
    w.unmount();
  });

  it("supports as-child so a router link or anchor keeps its own element", () => {
    const Link = defineComponent({ render: () => h("a", { href: "/x" }, "go") });
    const w = mount(Link);
    expect(w.element.tagName).toBe("A");
    w.unmount();

    const w2 = mount(Button, { props: { asChild: true }, slots: { default: () => h("a", { href: "/y" }, "go") } });
    const el = w2.element as HTMLElement;
    expect(el.tagName).toBe("A");
    expect(el.getAttribute("href")).toBe("/y");
    expect(el.dataset.slot).toBe("button");
    w2.unmount();
  });

  it("has no legacy danger alias: only the upstream variant names resolve", () => {
    const destructive = buttonVariants({ variant: "destructive" });
    expect(destructive).toContain("text-destructive");
    // `danger` is not a variant, so cva yields the base classes only. Call sites
    // were migrated to `destructive` instead of keeping a compatibility alias.
    const danger = buttonVariants({ variant: "danger" as "destructive" });
    expect(danger).not.toContain("text-destructive");
    expect(danger).not.toContain("bg-destructive");
  });
});

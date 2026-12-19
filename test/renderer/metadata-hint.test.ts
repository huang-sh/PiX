import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MetadataHint from "../../src/renderer/components/MetadataHint.vue";
import { ResizeObserverStub } from "./dom";

const tooltip = () => document.querySelector('[role="tooltip"]');
let item: HTMLInputElement;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  mount(MetadataHint, { attachTo: document.body });
  item = document.createElement("input");
  item.setAttribute("aria-description", "file.txt");
  document.body.appendChild(item);
});
afterEach(() => {
  item.remove();
  vi.unstubAllGlobals();
});
enableAutoUnmount(afterEach);

it("opens on keyboard focus and dismisses with Escape without moving focus", async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  item.focus();
  await vi.waitFor(() => expect(tooltip()?.textContent).toBe("file.txt"));
  item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(tooltip()).toBeNull());
  expect(document.activeElement).toBe(item);
});

it("follows live status text and dismisses when the user moves on", async () => {
  item.setAttribute("data-hint-label", "");
  item.setAttribute("aria-label", "Elapsed 1s");
  item.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  expect(tooltip()).toBeNull();
  await vi.waitFor(() => expect(tooltip()?.textContent).toBe("Elapsed 1s"));
  item.setAttribute("aria-label", "Took 2s");
  await vi.waitFor(() => expect(tooltip()?.textContent).toBe("Took 2s"));
  item.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
  await vi.waitFor(() => expect(tooltip()).toBeNull());
});

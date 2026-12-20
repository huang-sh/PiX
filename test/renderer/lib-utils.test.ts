import { describe, expect, it } from "vitest";
import { cn } from "../../src/renderer/lib/utils";

// The generated shadcn-vue components merge their variant classes with the
// caller's class through this `cn`. The base table knows Tailwind's own scales
// but not PiX's, so these cases are the ones that silently shipped two classes
// and let stylesheet order decide:
//   - PiX's small, default and large control heights.
//   - `z-<token>`, the overlay ladder declared as `--z-index-*`.
describe("cn merge table", () => {
  it("keeps standard Tailwind conflicts working", () => {
    expect(cn("px-2", "px-4")).toBe("px-4");
    expect(cn("text-sm", "text-lg")).toBe("text-lg");
    expect(cn("rounded-md", "rounded-lg")).toBe("rounded-lg");
    expect(cn("bg-primary", "bg-background")).toBe("bg-background");
    expect(cn("w-4", "w-full")).toBe("w-full");
  });

  it("lets a caller replace a PiX control height in either direction", () => {
    expect(cn("h-control", "h-9")).toBe("h-9");
    expect(cn("h-9", "h-control")).toBe("h-control");
    expect(cn("h-control", "h-control-sm")).toBe("h-control-sm");
    expect(cn("h-control-sm", "h-control-lg")).toBe("h-control-lg");
    expect(cn("h-control-lg", "h-control")).toBe("h-control");
    expect(cn("h-control", "h-[40px]")).toBe("h-[40px]");
    expect(cn("size-control-sm", "size-control")).toBe("size-control");
  });

  it("merges the PiX overlay ladder with itself and with Tailwind z utilities", () => {
    expect(cn("z-dialog", "z-menu")).toBe("z-menu");
    expect(cn("z-menu", "z-dialog")).toBe("z-dialog");
    expect(cn("z-dialog", "z-50")).toBe("z-50");
    expect(cn("z-50", "z-dialog")).toBe("z-dialog");
    expect(cn("z-dialog", "z-[999]")).toBe("z-[999]");
    expect(cn("z-dialog", "z-dialog")).toBe("z-dialog");
    // Draft nodes raise themselves above other canvas nodes, not above overlays.
    expect(cn("z-node-draft", "z-node-draft")).toBe("z-node-draft");
    expect(cn("z-node-draft", "z-menu")).toBe("z-menu");
  });

  it("merges semantic colors across PiX-mapped names", () => {
    expect(cn("bg-primary", "bg-secondary")).toBe("bg-secondary");
    expect(cn("text-foreground", "text-muted-foreground")).toBe("text-muted-foreground");
    expect(cn("bg-card", "bg-destructive")).toBe("bg-destructive");
  });

  it("keeps clsx semantics for conditionals, arrays and objects", () => {
    expect(cn("base", false, null, undefined, "last")).toBe("base last");
    expect(cn(["a", "b"], ["c"])).toBe("a b c");
    expect(cn({ "px-2": true, "px-4": false })).toBe("px-2");
    expect(cn()).toBe("");
  });

  it("does not rewrite unrelated classes", () => {
    expect(cn("ui-row-action", "is-pinned")).toBe("ui-row-action is-pinned");
  });
});

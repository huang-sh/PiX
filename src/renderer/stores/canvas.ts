import { defineStore } from "pinia";
import { markRaw, nextTick } from "vue";
import { canvasCommand, type CanvasCommand } from "../../shared/pixie-tools";
import type { DesktopEvent } from "../../shared/types";
import { desktop } from "../api";
import { useLayoutStore } from "./layout";

type CanvasRequest = Extract<DesktopEvent, { type: "canvas.request" }>["payload"];

export const useCanvasStore = defineStore("canvas", {
  state: () => ({
    handler: undefined as ((command: CanvasCommand) => Promise<unknown>) | undefined,
    revealNode: undefined as ((id: string, openChat?: boolean) => Promise<void>) | undefined,
    executing: false,
  }),
  actions: {
    register(
      handler: (command: CanvasCommand) => Promise<unknown>,
      revealNode?: (id: string, openChat?: boolean) => Promise<void>,
    ) {
      this.handler = markRaw(handler);
      this.revealNode = revealNode;
      return () => {
        if (this.handler !== handler) return;
        this.handler = undefined;
        this.revealNode = undefined;
      };
    },
    async execute(input: unknown) {
      const command = canvasCommand(input);
      if (this.executing) throw new Error("Another canvas operation is still in progress");
      this.executing = true;
      try {
        useLayoutStore().screen = "workbench";
        await nextTick();
        if (!this.handler) throw new Error("The canvas is not available yet");
        return await this.handler(command);
      } finally {
        this.executing = false;
      }
    },
    // Runs a host request and reports its outcome back under the same id.
    respond(request: CanvasRequest) {
      return this.execute(request.command).then(
        (result) => desktop.invoke("canvas.respond", { id: request.id, result: JSON.parse(JSON.stringify(result)) }),
        (error) =>
          desktop.invoke("canvas.respond", {
            id: request.id,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    },
  },
});

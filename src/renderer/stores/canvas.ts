import { defineStore } from "pinia";
import { markRaw, nextTick } from "vue";
import { canvasCommand, type CanvasCommand } from "../../shared/pixie-tools";
import { useLayoutStore } from "./layout";

export const useCanvasStore = defineStore("canvas", {
  state: () => ({
    handler: undefined as ((command: CanvasCommand) => Promise<unknown>) | undefined,
    revealNode: undefined as ((id: string, openChat?: boolean) => Promise<void>) | undefined,
    executing: false,
  }),
  actions: {
    register(handler: (command: CanvasCommand) => Promise<unknown>, revealNode?: (id: string, openChat?: boolean) => Promise<void>) {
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
      } finally { this.executing = false; }
    },
  },
});

import { join } from "node:path";
import { Cdp } from "./gui-cdp.mjs";

export class PixieCdp extends Cdp {
  errors = [];

  constructor(url, until, artifacts) {
    super(url);
    this.until = until;
    this.artifacts = artifacts;
    this.on("notification", (message) => {
      if (message.method === "Runtime.exceptionThrown")
        this.errors.push(message.params.exceptionDetails);
    });
  }

  async open() {
    await super.open();
    await this.send("Runtime.enable");
    await this.send("Page.enable");
  }

  async click(selector) {
    let previous;
    const point = await this.until(async () => {
      const point = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const { x: left, y: top, width, height } = el.getBoundingClientRect();
        const x = left + width / 2, y = top + height / 2;
        return width && height && el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`);
      const stable =
        point &&
        previous &&
        Math.abs(point.x - previous.x) < 1 &&
        Math.abs(point.y - previous.y) < 1;
      previous = point;
      return stable ? point : null;
    });
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...point,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...point,
      button: "left",
      clickCount: 1,
    });
  }

  async type(text) {
    await this.click("[data-pixie-card] textarea");
    await this.send("Input.insertText", { text });
    await this.click("[data-pixie-card] .composer-submit");
  }

  shot(name) {
    return this.screenshot(join(this.artifacts, name + ".png"));
  }
}

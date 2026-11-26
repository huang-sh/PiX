import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";

export class Cdp extends EventEmitter {
  #id = 0;
  #pending = new Map();

  constructor(url, { timeoutMs = 20_000 } = {}) {
    super();
    this.timeoutMs = timeoutMs;
    this.socket = new WebSocket(url);
    this.socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.method) this.emit("notification", message);
      const job = this.#pending.get(message.id);
      if (!job) return;
      if (message.error) job.reject(new Error(message.error.message));
      else job.resolve(message.result);
    });
    this.socket.addEventListener("close", () => {
      for (const job of this.#pending.values()) job.reject(new Error("CDP connection closed"));
    });
  }

  async open() {
    if (this.socket.readyState === WebSocket.OPEN) return this;
    const listeners = new AbortController();
    const { signal } = listeners;
    try {
      await new Promise((resolve, reject) => {
        const fail = () => reject(new Error("Could not open CDP connection"));
        if (this.socket.readyState !== WebSocket.CONNECTING) return fail();
        this.socket.addEventListener("open", resolve, { signal });
        this.socket.addEventListener("error", fail, { signal });
        this.socket.addEventListener("close", fail, { signal });
      });
      return this;
    } finally {
      listeners.abort();
    }
  }

  async send(method, params = {}) {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error("CDP connection is not open");
    const id = ++this.#id;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), this.timeoutMs);
        this.#pending.set(id, { resolve, reject });
        this.socket.send(JSON.stringify({ id, method, params }));
      });
    } finally {
      clearTimeout(timer);
      this.#pending.delete(id);
    }
  }

  async evaluate(expression, options = {}) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      ...options,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    }
    return result.result?.value;
  }

  async screenshot(path) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path, Buffer.from(data, "base64"));
    return path;
  }

  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const listeners = new AbortController();
    let timeout;
    try {
      await new Promise((resolve) => {
        timeout = setTimeout(resolve, 500);
        this.socket.addEventListener("close", resolve, { signal: listeners.signal });
        if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
      });
    } finally {
      clearTimeout(timeout);
      listeners.abort();
    }
  }
}

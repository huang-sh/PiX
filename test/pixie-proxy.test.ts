import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PixieRpc } from "../src/core/pixie/pixie-rpc.js";

// Exercise the actual worker and SDK, without credentials or external traffic.
test(
  "isolated Pixie SDK uses live host proxy decisions for token and model fetches",
  { timeout: 60_000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "pixie-proxy-"));
    const agentDir = join(home, "agent");
    mkdirSync(agentDir);
    const sockets = new Set<Socket>();
    const tunnels: string[][] = [[], []];
    const origin = createServer((req, res) => res.end(`response:${req.url}`));
    const proxies = tunnels.map((seen) => {
      const proxy = createServer();
      proxy.on("connect", (req, client, head) => {
        seen.push(req.url!);
        if (req.url === "auth.openai.com:443") {
          client.end("HTTP/1.1 502 Test token endpoint\r\nConnection: close\r\n\r\n");
          return;
        }
        // The fake model hostname cannot resolve locally. Only the proxy maps it.
        assert.equal(req.url, "model.pix.invalid:80");
        const upstream = connect((origin.address() as AddressInfo).port, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          upstream.write(head);
          client.pipe(upstream).pipe(client);
        });
        sockets.add(upstream);
        upstream.on("close", () => sockets.delete(upstream));
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
      });
      return proxy;
    });
    const servers: Server[] = [origin, ...proxies];
    for (const server of servers)
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
    let configured: string | undefined;
    let route = "DIRECT";
    let failResolution = false;
    const decisions: string[] = [];
    const rpc = new PixieRpc(undefined, {
      readProxy: () => configured,
      resolveProxy: async (url) => {
        decisions.push(url);
        if (failResolution) throw new Error("system proxy unavailable");
        return url.endsWith("/bypass") ? "DIRECT" : route;
      },
    });
    t.after(async () => {
      await rpc.stop();
      for (const socket of sockets) socket.destroy();
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      rmSync(home, { recursive: true, force: true });
    });
    for (const server of servers)
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
    const proxyUrls = proxies.map((server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    route = `PROXY 127.0.0.1:${(proxies[0]!.address() as AddressInfo).port}`;
    const directUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}/bypass`;
    const extension = join(home, "network.mjs");
    writeFileSync(
      extension,
      `
    import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))};
    export default pi => {
      const faux = fauxProvider({ models: [{ id: "network-test", contextWindow: 128000 }] });
      pi.registerProvider(faux.provider);
      const respond = async () => {
        await fetch("https://auth.openai.com/oauth/token", { method: "POST", body: "test-only", signal: AbortSignal.timeout(3000) }).catch(() => {});
        const text = await (await fetch("http://model.pix.invalid/completion", { signal: AbortSignal.timeout(3000) })).text();
        return fauxAssistantMessage(text);
      };
      faux.setResponses([respond, respond, respond, respond, async () => {
        return fauxAssistantMessage(await (await fetch(${JSON.stringify(directUrl)})).text());
      }, respond]);
    }
  `,
    );
    // Match a Dock launch: no inherited proxy variables.
    const env = Object.fromEntries(
      ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].map(
        (key) => [key, ""],
      ),
    );
    await rpc.start(
      home,
      { ...env, PI_CODING_AGENT_DIR: agentDir, PIX_HOME: home, PI_OFFLINE: "1" },
      { extensions: [extension], noSkills: true, noPromptTemplates: true },
    );
    assert.notEqual(rpc["child"]!.pid, process.pid);
    await rpc.request({ type: "set_model", provider: "faux", modelId: "network-test" });
    const prompt = async () => {
      let stop = () => {};
      const settled = new Promise<void>((resolve) => {
        stop = rpc.onEvent((event) => {
          if (event.type === "agent_settled") resolve();
        });
      });
      try {
        await rpc.request({ type: "prompt", message: "Probe networking" });
        await settled;
      } finally {
        stop();
      }
      const { messages } = (await rpc.request({ type: "get_messages" })) as { messages: unknown[] };
      return JSON.stringify(messages.at(-1));
    };
    assert.match(await prompt(), /response:\/completion/);
    assert.ok(tunnels[0]!.includes("auth.openai.com:443"));
    assert.ok(tunnels[0]!.includes("model.pix.invalid:80"));
    assert.ok(decisions.includes("https://auth.openai.com/oauth/token"));

    // Changing the system route affects this same worker, without restarting it.
    route = `PROXY 127.0.0.1:${(proxies[1]!.address() as AddressInfo).port}`;
    assert.match(await prompt(), /response:\/completion/);
    assert.ok(tunnels[1]!.includes("auth.openai.com:443"));
    assert.ok(tunnels[1]!.includes("model.pix.invalid:80"));

    configured = proxyUrls[0];
    const count = decisions.length;
    assert.match(await prompt(), /response:\/completion/);
    assert.equal(decisions.length, count, "explicit settings override system routing");
    configured = undefined;
    assert.match(await prompt(), /response:\/completion/);
    assert.ok(decisions.length > count, "clearing settings restores system routing");
    assert.match(await prompt(), /response:\/bypass/);

    failResolution = true;
    assert.match(await prompt(), /system proxy unavailable/);
  },
);

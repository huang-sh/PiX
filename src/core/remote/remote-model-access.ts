import type { BrokerModel } from "../../shared/types.js";
import { debugLog } from "../debug-log.js";
import { brokerModelKey, brokerOptions } from "../agent/model-broker.js";
import type { PiRuntime } from "../agent/pi-runtime.js";
import type { RemoteHostHandles } from "./remote-host-handles.js";
import type { RemoteHostClient } from "./remote-host-client.js";

/**
 * The desktop's models as a remote host may use them: the broker that answers
 * the host's model requests, the catalog that tells it which models go direct,
 * and the API keys this desktop opted to deploy.
 */
export class RemoteModelAccess {
  private readonly allowed = new WeakMap<RemoteHostClient, Set<string>>();

  constructor(
    /** The view-independent runtime serving model actions and the broker stream. */
    private readonly projectRuntime: PiRuntime,
    private readonly handles: RemoteHostHandles,
    /** Whether the user opted in to deploying credentials; read on every push. */
    private readonly deployEnabled: () => boolean,
  ) {}

  /** Pushes the enabled catalog; a host routes its other models through the broker. */
  async sync(client: RemoteHostClient) {
    const models = (await this.projectRuntime.control({ action: "getModels", broker: true })) as BrokerModel[];
    const allowed = new Set(models.map(brokerModelKey));
    await client.request("agent.control", {
      action: "setBrokerProviders",
      providers: [...new Set(models.map((model) => model.provider))],
      models,
    });
    this.allowed.set(client, allowed);
  }
  /** The models a host may request through the broker; undefined before its catalog was pushed. */
  brokered(client: RemoteHostClient): Set<string> | undefined {
    return this.allowed.get(client);
  }
  /** Serves a host's model requests from the desktop's broker, then pushes the catalog. */
  async attach(client: RemoteHostClient) {
    client.setModelBroker(async (request, signal) => {
      const operation = request.operation ?? "streamSimple";
      if (!["stream", "streamSimple", "generateImages", "classify"].includes(operation))
        throw new Error("Invalid model operation");
      const type = operation === "generateImages" ? "image" : operation === "classify" ? "classifier" : "chat";
      if (!this.allowed.get(client)?.has(brokerModelKey({ provider: request.provider, id: request.modelId, type })))
        throw new Error("The remote host requested a model that is not enabled locally");
      const runtime = await this.projectRuntime.modelRuntime();
      const model =
        type === "chat"
          ? runtime.getModel(request.provider, request.modelId)
          : runtime.getModelOfType(type, request.provider, request.modelId);
      if (!model) throw new Error("The requested desktop model was not found");
      return runtime[operation](model, request.context, {
        ...brokerOptions(request.options),
        signal,
      });
    });
    await this.sync(client);
  }
  /** Whether the user opted in and this host was started to accept credentials. */
  private mayDeploy(client: RemoteHostClient): boolean {
    return this.deployEnabled() && client.hello.allowCredentialDeploy === true;
  }
  /**
   * Pushes this desktop's model API keys and custom model definitions to a
   * connected host so its work keeps running between desktop connections
   * (VS Code-style autonomy). OAuth credentials stay on this desktop, and
   * logins the host already had on its own are never overwritten away —
   * re-pushing a provider the desktop also uses is the user's opt-in.
   */
  async deploy(client: RemoteHostClient, id: string): Promise<void> {
    if (!this.mayDeploy(client)) return;
    const keys = this.projectRuntime.listApiKeys();
    const pushed: string[] = [];
    for (const [provider, apiKey] of Object.entries(keys)) {
      try {
        await client.request("agent.control", { action: "loginApiKey", provider, apiKey });
        pushed.push(provider);
      } catch (error) {
        debugLog(`remote-model-access: deploy credentials for ${provider}`, error);
      }
    }
    let customs: Record<string, unknown>[] = [];
    try {
      customs = (await this.projectRuntime.control({ action: "getCustomModels" })) as Record<string, unknown>[];
    } catch (error) {
      debugLog("remote-model-access: deploy custom models", error);
    }
    for (const model of customs) {
      for (const action of ["addCustomModel", "updateCustomModel"]) {
        try {
          await client.request("agent.control", { action, ...model });
          break;
        } catch (error) {
          debugLog(
            `remote-model-access: deploy custom model ${String(model.provider)}/${String(model.modelId)}`,
            error,
          );
        }
      }
    }
    this.handles.setPushed(id, pushed);
    // The catalog push that ran before these keys landed left every session
    // routing through the broker; re-push so they re-evaluate and go direct.
    await this.sync(client).catch((error) => debugLog("remote-model-access: re-sync after deploy", error));
  }
  /** Forwards a desktop logout only for providers this desktop deployed. */
  async logout(client: RemoteHostClient, id: string, provider: string): Promise<void> {
    if (!this.mayDeploy(client)) return;
    const pushed = this.handles.pushed(id);
    if (!pushed.includes(provider)) return;
    try {
      await client.request("agent.control", { action: "logout", provider });
      this.handles.setPushed(
        id,
        pushed.filter((known) => known !== provider),
      );
      // Open sessions must hand the provider back to the desktop broker.
      await this.sync(client).catch(() => {});
    } catch (error) {
      debugLog(`remote-model-access: forward logout for ${provider}`, error);
    }
  }
  /** Removes the credentials this desktop deployed to a connected host. */
  async revoke(client: RemoteHostClient, id: string): Promise<{ revoked: string[] }> {
    const pushed = this.handles.pushed(id);
    for (const provider of pushed) {
      try {
        await client.request("agent.control", { action: "logout", provider });
      } catch (error) {
        debugLog(`remote-model-access: revoke ${provider}`, error);
      }
    }
    this.handles.setPushed(id, []);
    // Open sessions still treat these providers as local; re-push so they
    // hand them back to the desktop broker.
    await this.sync(client).catch(() => {});
    return { revoked: pushed };
  }
}

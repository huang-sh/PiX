import type { ModelOperation } from "../../shared/remote-protocol.js";
import type { BrokerModel } from "../../shared/types.js";

/** Hands one brokered model operation to the desktop that owns the provider's credentials. */
export type BrokeredOperation = (model: any, context: any, options: any, operation?: ModelOperation) => any;

/** Original model-runtime methods per runtime, saved before brokering. */
interface NativeStreams {
  stream: (model: any, context: any, options: any) => any;
  streamSimple: (model: any, context: any, options: any) => any;
  generateImages?: (model: any, context: any, options: any) => any;
  classify?: (model: any, context: any, options: any) => any;
  checkAuth: (provider: string) => Promise<any>;
}

/** The base URL a brokered provider is registered under. Nothing dials it: its calls go to the desktop. */
export const BROKER_PLACEHOLDER_URL = "http://pix-desktop-broker.invalid";

/**
 * The desktop's model broker laid over the SDK's model runtimes. A remote
 * host holds no provider credentials of its own, so the desktop installs
 * this catalog on it: every provider named here is registered under the
 * placeholder URL and routed to the desktop, except where this machine
 * holds its own login. A model runtime is overlaid in place, so an open
 * session keeps streaming through the broker as the catalog changes. The
 * overlay that first covered a runtime keeps its original methods, so it
 * must stay the one re-syncing it.
 */
export class ModelBrokerOverlay {
  /** The providers the desktop brokers. */
  providers = new Set<string>();
  /** The models the desktop serves for them. */
  models: BrokerModel[] = [];
  /** Hands a brokered operation to the desktop; absent where no desktop is attached. */
  forward?: BrokeredOperation;
  /** Brokered providers this machine serves with its own credentials. */
  private localCredentialProviders = new Set<string>();
  private readonly nativeStreams = new WeakMap<object, NativeStreams>();
  /** Model runtimes currently overlaid with the fake broker registration. */
  private readonly overlays = new WeakMap<object, Set<string>>();

  /** Takes another overlay's catalog and desktop as this one's. */
  adopt(source: ModelBrokerOverlay): void {
    this.forward = source.forward;
    this.providers = new Set(source.providers);
    this.models = [...source.models];
  }

  /** Switches one model runtime over to a catalog, dropping the providers that left it. */
  async replace(modelRuntime: any, providers: Set<string>, models: BrokerModel[]): Promise<void> {
    const overlays = this.overlays.get(modelRuntime);
    if (overlays)
      for (const provider of [...overlays]) if (!providers.has(provider)) await this.strip(modelRuntime, provider);
    this.providers = providers;
    this.models = models;
    await this.apply(modelRuntime);
  }

  /** Lays the current catalog over one model runtime, re-evaluating which providers this machine serves by itself. */
  async apply(modelRuntime: any): Promise<void> {
    if (!modelRuntime) return;
    const overlays = this.overlays.get(modelRuntime) ?? new Set<string>();
    this.overlays.set(modelRuntime, overlays);
    // Strip every overlay before evaluating credentials: the fake runtime
    // key would shadow this machine's real ones in checkAuth.
    for (const provider of [...overlays]) await this.strip(modelRuntime, provider);
    const local = new Set<string>();
    for (const provider of this.providers) {
      try {
        // A host with its own login (pi CLI, env, or deployed credentials)
        // serves that provider directly; the desktop brokers only the rest.
        if (await modelRuntime.checkAuth(provider)) local.add(provider);
      } catch {
        /* unreachable credentials fall back to the broker */
      }
    }
    this.localCredentialProviders = local;
    for (const provider of this.providers) {
      if (local.has(provider)) continue;
      const models = this.models.filter((model) => model.provider === provider);
      if (models.length) modelRuntime.registerProvider(provider, { baseUrl: BROKER_PLACEHOLDER_URL, models });
      await modelRuntime.setRuntimeApiKey(provider, "pix-desktop-broker");
      overlays.add(provider);
    }
    if (!this.forward) return;
    if (!this.nativeStreams.has(modelRuntime))
      this.nativeStreams.set(modelRuntime, {
        stream: modelRuntime.stream.bind(modelRuntime),
        streamSimple: modelRuntime.streamSimple.bind(modelRuntime),
        generateImages: modelRuntime.generateImages?.bind(modelRuntime),
        classify: modelRuntime.classify?.bind(modelRuntime),
        checkAuth: modelRuntime.checkAuth.bind(modelRuntime),
      });
    const native = this.nativeStreams.get(modelRuntime)!;
    for (const operation of ["stream", "streamSimple", "generateImages", "classify"] as const)
      modelRuntime[operation] = (model: any, context: any, options: any) =>
        this.route(operation, native[operation], model, context, options);
    // setModel's preflight and provider status reads ignore the runtime-key
    // override, so a brokered provider would look unconfigured. Surface a
    // synthetic credential for exactly those.
    modelRuntime.checkAuth = async (provider: string) => {
      const status = await native.checkAuth(provider);
      if (status) return status;
      if (this.forward && this.brokered(provider)) return { type: "api_key", source: "pix-desktop-broker" };
      return status;
    };
  }

  /** Whether this machine serves a brokered provider with its own credentials. */
  servesLocally(provider: string): boolean {
    return this.localCredentialProviders.has(provider);
  }

  /** Whether the desktop, not this machine, serves a brokered provider. */
  brokered(provider: string): boolean {
    return this.providers.has(provider) && !this.servesLocally(provider);
  }

  /** Removes one provider's fake registration and runtime key, restoring its native form. */
  private async strip(modelRuntime: any, provider: string): Promise<void> {
    const overlays = this.overlays.get(modelRuntime);
    if (!overlays?.has(provider)) return;
    overlays.delete(provider);
    // Best-effort: a provider the SDK cannot fully restore still reaches the
    // broker on the next catalog sync.
    await modelRuntime.removeRuntimeApiKey(provider).catch(() => {});
    try {
      modelRuntime.unregisterProvider(provider);
    } catch {
      /* see above */
    }
  }

  private route(
    operation: ModelOperation,
    native: ((model: any, context: any, options: any) => any) | undefined,
    model: any,
    context: any,
    options: any,
  ) {
    const provider = String(model.provider);
    if (this.brokered(provider)) {
      if (this.forward) return this.forward(model, context, options, operation);
      // A lingering host without its desktop: the fake registration's URL
      // would only produce a confusing DNS failure. Say what is missing.
      throw new Error(`${provider} is served by the PiX desktop; reconnect it to use this model`);
    }
    if (!native) throw new Error(`Model runtime does not support ${operation}`);
    return native(model, context, options);
  }
}

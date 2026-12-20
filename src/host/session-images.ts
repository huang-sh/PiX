import type { RawSessionEntry, SessionImage, SessionSnapshot } from "../shared/types.js";
import { isPromptImage } from "../shared/images.js";
import { createHash } from "node:crypto";

/** Keep SDK/persisted data intact; only desktop history crosses the wire as references. */
export function sessionImageEncoder({ omitThinkingSignatures = false } = {}) {
  const sources = new WeakMap<
    RawSessionEntry[],
    { session: string; epoch?: string; entries: RawSessionEntry[]; images: Map<string, SessionImage[]> }
  >();
  const projections = new WeakMap<object, { source: object; projection: SessionSnapshot["projection"] }>();
  function entrySource(raw: RawSessionEntry[], session: string, epoch?: string) {
    let source = sources.get(raw);
    if (!source || source.session !== session || source.epoch !== epoch) {
      const images = new Map<string, SessionImage[]>();
      const entries = raw.map((entry) => {
        const message = entry.message as { role?: string; content?: unknown } | undefined;
        if (!Array.isArray(message?.content)) return entry;
        let changed = false;
        const messageImages: SessionImage[] = [];
        const content = message.content.map((block: unknown, index: number) => {
          // Pixie keeps the signed reasoning for model replay in the worker.
          // Sending those opaque strings to the window can dwarf the chat itself.
          if (omitThinkingSignatures && message.role === "assistant") {
            const part = block as { type?: string; thinkingSignature?: string } | null;
            if (part?.type === "thinking" && typeof part.thinkingSignature === "string") {
              changed = true;
              return { ...part, thinkingSignature: undefined };
            }
          }
          if (!isPromptImage(block)) return block;
          changed = true;
          // Read-only sessions have no runtime epoch. Content identity prevents
          // a reopen or a different remote host from reusing stale image bytes.
          const digest = epoch
            ? undefined
            : createHash("sha256").update(block.mimeType).update("\0").update(block.data).digest("hex");
          const reference: SessionImage = {
            type: "image",
            mimeType: block.mimeType,
            reference: {
              session,
              entryId: entry.id,
              index,
              epoch,
              ...(digest ? { digest } : {}),
            },
          };
          messageImages.push(reference);
          return reference;
        });
        if (!changed) return entry;
        if (messageImages.length) images.set(entry.id, messageImages);
        return { ...entry, message: { ...message, content } };
      });
      source = { session, epoch, entries, images };
      sources.set(raw, source);
    }
    return source;
  }
  function snapshot(value: SessionSnapshot): SessionSnapshot {
    const session = value.session.path;
    if (!session) return value;
    const source = entrySource(value.entries, session, value.graph?.epoch);
    const cached = projections.get(value.projection);
    let projection = cached?.source === source ? cached.projection : undefined;
    if (!projection) {
      const images = source.images;
      projection = {
        ...value.projection,
        messages: value.projection.messages.map((message) =>
          !message.images?.length
            ? message
            : {
                ...message,
                images: message.images.map((image, index) => images.get(message.entryId)?.[index] ?? image),
              },
        ),
      };
      projections.set(value.projection, { source, projection });
    }
    return { ...value, entries: source.entries, projection };
  }
  function encode<T>(value: T): T {
    if (!value || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (object.session && Array.isArray(object.entries) && object.projection && object.runtime)
      return snapshot(value as unknown as SessionSnapshot) as T;
    if (
      typeof object.session === "string" &&
      object.session &&
      Array.isArray(object.entries) &&
      typeof object.hasEarlier === "boolean"
    ) {
      const source = entrySource(
        object.entries as RawSessionEntry[],
        object.session,
        typeof object.epoch === "string" ? object.epoch : undefined,
      );
      return { ...object, entries: source.entries } as T;
    }
    if (object.snapshot) return { ...object, snapshot: encode(object.snapshot) } as T;
    if (object.current) return { ...object, current: encode(object.current) } as T;
    if (object.type === "sessions" && object.payload) return { ...object, payload: encode(object.payload) } as T;
    return value;
  }
  return encode;
}

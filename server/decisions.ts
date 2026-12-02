import { createHash } from "node:crypto";

export function decisionHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item)).digest("hex");
}

const pending = new Map<string, Promise<unknown>>();

export async function serializeDecision<T>(key: string, action: () => Promise<T>): Promise<T> {
  const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
  pending.set(key, next);
  try { return await next; }
  finally { if (pending.get(key) === next) pending.delete(key); }
}

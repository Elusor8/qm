import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import { swallow } from "../util/errors.ts";
import type { DurableMap } from "./durable-map.ts";

const SEALED_PREFIX = "qm-sealed:v1:";

export type MapSecrets<T> = (value: T, change: (secret: string) => string | undefined) => T;

export interface SealedMap<T> extends DurableMap<T> {
  sealExisting(): Promise<number>;
}

export function createSealedMap<T>(backing: DurableMap<T>, mapSecrets: MapSecrets<T>, key: SecretKey): SealedMap<T> {
  const isPlaintext = (secret: unknown) => typeof secret === "string" && !secret.startsWith(SEALED_PREFIX);
  const sealSecret = (secret: string) => `${SEALED_PREFIX}${encryptSecret(secret, key)}`;
  const openSecret = (secret: string): string | undefined => {
    if (typeof secret !== "string") return undefined;
    if (isPlaintext(secret)) return secret;
    try {
      return decryptSecret(secret.slice(SEALED_PREFIX.length), key);
    } catch (error) {
      swallow("sealed map: stored secret does not open under the current key", error);
      return undefined;
    }
  };
  const seal = (value: T) => mapSecrets(value, sealSecret);
  const open = (value: T) => mapSecrets(value, openSecret);
  const openOrNull = (value: T | null) => (value === null ? null : open(value));

  return {
    all: async () => (await backing.all()).map(open),
    entries: async () => (await backing.entries()).map(([id, value]) => [id, open(value)]),
    get: async (id) => openOrNull(await backing.get(id)),
    put: (id, value) => backing.put(id, seal(value)),
    putIfAbsent: async (id, value) => open(await backing.putIfAbsent(id, seal(value))),
    merge: async (id, patch) => openOrNull(await backing.merge(id, seal(patch as T))),
    delete: (id) => backing.delete(id),
    take: async (id) => openOrNull(await backing.take(id)),
    async sealExisting() {
      let sealed = 0;
      for (const [id, value] of await backing.entries()) {
        let hasPlaintext = false;
        mapSecrets(value, (secret) => {
          hasPlaintext ||= isPlaintext(secret);
          return secret;
        });
        if (!hasPlaintext) continue;
        let sealedHere = false;
        await backing.update!(id, (current) => {
          sealedHere = false;
          return mapSecrets(current, (secret) => {
            if (!isPlaintext(secret)) return secret;
            sealedHere = true;
            return sealSecret(secret);
          });
        });
        if (sealedHere) sealed += 1;
      }
      return sealed;
    },
  };
}

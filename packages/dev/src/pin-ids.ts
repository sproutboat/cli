import type { Input, Json, JsonObject } from "@sproutboat/emit";
import { pinnedResourceId } from "./resources";

// emit keeps its JSON guards to itself; these are the same two checks (the lint rules want input decoded by guards like these).
const isRecord = (value: Input): value is JsonObject =>
  value !== null && Object(value) === value && !Array.isArray(value);
const isString = (value: Input): value is string => Object(value) !== value && value === String(value);

/** The field of each binding type that carries the id a Worker pins (the Cloudflare upload's own names). */
const PINNED_ID_FIELD = { kv_namespace: "namespace_id", d1: "id", r2_bucket: "bucket_name" } as const;
const isPinned = (type: Input): type is keyof typeof PINNED_ID_FIELD => isString(type) && type in PINNED_ID_FIELD;

/**
 * A pinned id becomes a file name in the broker (`resources/<id>.sqlite`), and a host's ids are not always file-safe (Alchemy's
 * are `dev:<uuid>`). The engine makes them so here, the one place the rule lives, and `resourceFile` applies the same one.
 * Anything else about the metadata is left for emit to validate.
 */
export function pinResourceIds(metadata: Input): Input {
  if (!isRecord(metadata) || !Array.isArray(metadata.bindings)) return metadata;
  const bindings = metadata.bindings.map((binding: Json): Json => {
    if (!isRecord(binding) || !isPinned(binding.type)) return binding;
    const field = PINNED_ID_FIELD[binding.type];
    const id = binding[field];
    return isString(id) && id !== "" ? { ...binding, [field]: pinnedResourceId(id) } : binding;
  });
  return { ...metadata, bindings };
}

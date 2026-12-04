const ROOT_METADATA = new Set(['id', 'x', 'y', 'z']);
const TAG_TYPES = new Set(['byte', 'short', 'int', 'long', 'float', 'double', 'string', 'list', 'compound', 'byteArray', 'intArray', 'longArray']);

/** Decide visibility only. Never filter, coerce or mutate the original state map. */
export function hasBlockStates(states: unknown): boolean {
  return !!states && typeof states === 'object' && !Array.isArray(states) && Object.keys(states).length > 0;
}

function hasContent(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  // Zero and false are legitimate NBT values, not empty values.
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return true;
  if (Array.isArray(value)) return value.some(hasContent);
  if (typeof value !== 'object') return false;
  const object = value as Record<string, unknown>;
  // Typed wrappers contain structural type names which are not themselves content.
  if (typeof object.type === 'string' && TAG_TYPES.has(object.type) && Object.hasOwn(object, 'value')) return hasContent(object.value);
  return Object.values(object).some(hasContent);
}

/** Root block-entity location/id metadata alone does not merit an NBT panel. */
export function hasMeaningfulNbt(nbt: unknown): boolean {
  if (!nbt || typeof nbt !== 'object' || Array.isArray(nbt)) return false;
  return Object.entries(nbt).some(([key, value]) => !ROOT_METADATA.has(key) && hasContent(value));
}

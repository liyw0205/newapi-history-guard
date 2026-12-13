// Each host runtime owns its cache; no history is persisted or shared externally.
export function boundedCache(maxEntries, maxChars) {
  const entries = new Map();
  let chars = 0;
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key); entries.set(key, entry);
      return entry.value;
    },
    set(key, value, extraChars = 0) {
      const size = key.length + extraChars;
      if (size > maxChars) return;
      const previous = entries.get(key);
      if (previous) { chars -= previous.size; entries.delete(key); }
      entries.set(key, { value, size }); chars += size;
      while (entries.size > maxEntries || chars > maxChars) {
        const oldest = entries.keys().next().value;
        chars -= entries.get(oldest).size; entries.delete(oldest);
      }
    },
  };
}

"use client";

import { useEffect, useState } from "react";

const cache = new Map<string, { values: string[]; expires: number }>();

function foldPrefix(value: string) {
  return value.toLocaleLowerCase("tr").replace(/ı/g, "i").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function useSearchSuggestions(query: string, enabled: boolean) {
  const [result, setResult] = useState<{ query: string; values: string[] }>({ query: "", values: [] });
  const q = query.trim();
  useEffect(() => {
    if (!enabled || q.length < 2) return;
    const controller = new AbortController();
    const hit = cache.get(q);
    const delay = hit && hit.expires > Date.now() ? 0 : 150;
    const timer = setTimeout(async () => {
      const freshHit = cache.get(q);
      if (freshHit && freshHit.expires > Date.now()) {
        setResult({ query: q, values: freshHit.values });
        return;
      }
      try {
        const response = await fetch(`/api/suggest?q=${encodeURIComponent(q)}`, { signal: controller.signal });
        if (!response.ok) {
          if (!controller.signal.aborted) setResult({ query: q, values: [] });
          return;
        }
        const data = await response.json();
        if (controller.signal.aborted) return;
        const values = Array.isArray(data.suggestions) ? data.suggestions.filter((item: unknown) => typeof item === "string") : [];
        if (cache.size >= 100) cache.delete(cache.keys().next().value!);
        cache.set(q, { values, expires: Date.now() + 300_000 });
        setResult({ query: q, values });
      } catch {
        /* Suggestions must not block search. */
        if (!controller.signal.aborted) setResult({ query: q, values: [] });
      }
    }, delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [q, enabled]);
  if (!enabled || q.length < 2) return [];
  if (result.query === q) return result.values;
  const fq = foldPrefix(q);
  const fr = foldPrefix(result.query);
  // Keep closely related previous suggestions while typing so the dropdown does not flicker.
  if (fr && (fq.startsWith(fr) || fr.startsWith(fq))) {
    const matching = result.values.filter((item) => foldPrefix(item).includes(fq));
    return matching.length > 0 ? matching : result.values;
  }
  return [];
}

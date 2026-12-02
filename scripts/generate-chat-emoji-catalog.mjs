import { readFileSync, writeFileSync } from "node:fs";

// Input: emojibase-data@18.0.0/package/ko/compact.json
const source = JSON.parse(readFileSync(process.argv[2], "utf8"));
const rows = new Map();
for (const entry of source.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity))) {
  // Skip standalone components (skin swatches, hair, regional indicators).
  // Variants that combine those components with an emoji are still included.
  if (entry.group === undefined || entry.group === 2) continue;
  for (const [item, variant] of [[entry, false], ...(entry.skins ?? []).map(item => [item, true])]) {
    rows.set(item.unicode, [
      item.unicode, item.label, entry.group,
      [...new Set([...(entry.tags ?? []), ...(variant ? [entry.label] : []), ...(item.tags ?? [])])].join(" "),
      variant ? 1 : 0,
    ]);
  }
}
writeFileSync(new URL("../cloudflare/src/chat-emoji-ko.json", import.meta.url), `[\n${[...rows.values()].map(row => JSON.stringify(row)).join(",\n")}\n]\n`);

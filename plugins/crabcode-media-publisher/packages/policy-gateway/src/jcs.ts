import { createHash } from "node:crypto";

/**
 * RFC 8785 (JCS)-compatible deterministic JSON canonicalization.
 * Ensures hash chains, binding hashes, and idempotency digests are byte-identical
 * across Node 22, Bun 1.3.11, and Postgres JSONB round-trips.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item === undefined ? null : item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`);
  return `{${entries.join(",")}}`;
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

/**
 * Character 3-gram Jaccard similarity for Chinese + Latin text.
 * Used to block cross-format duplicate Toutiao publishing (article vs micro_post)
 * per Toutiao 2026-05 content rules and spec §3.2 / §15.3.
 */
export function textShingleSimilarity(a: string, b: string): number {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const shingles = (text: string): Set<string> => {
    const out = new Set<string>();
    if (text.length < 3) {
      out.add(text);
      return out;
    }
    for (let i = 0; i <= text.length - 3; i += 1) {
      out.add(text.slice(i, i + 3));
    }
    return out;
  };
  const sa = shingles(left);
  const sb = shingles(right);
  let intersect = 0;
  for (const token of sa) {
    if (sb.has(token)) intersect += 1;
  }
  const union = sa.size + sb.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

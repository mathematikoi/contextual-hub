/**
 * contextual-hub shared library: term elevation, registry/meta IO, tiny HTTP.
 * The hub speaks contextual's formats natively — N-Quads stores, Provenance
 * JSON — via the contextual-memory git dependency. The format is the protocol.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import path from "node:path";
import { MemStore } from "contextual-memory/dist/store.js";

export interface ProvenanceStatement {
  s: string;
  p: string;
  o: string;
  status?: "live" | "stale";
  entryIds: string[];
  assertedAt?: string;
  confidence?: string;
  model?: string;
  rationale?: string;
}

export interface ProjectMeta {
  base: string;
  /** local prefixes (as written by the sender) that map into this base */
  prefixes: string[];
  tokens: { hash: string; label: string; scopes: string[]; subs: string[] | "all"; createdAt: string }[];
}

export interface HubMeta {
  adminTokens: { hash: string; label: string; createdAt: string }[];
  projects: Record<string, ProjectMeta>;
  seq: number;
}

export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
export const mintToken = () => "chub-" + randomBytes(24).toString("hex");
export const nowIso = () => new Date().toISOString();

export function loadMeta(dataDir: string): HubMeta {
  const f = path.join(dataDir, "meta.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { adminTokens: [], projects: {}, seq: 0 };
}
export function saveMeta(dataDir: string, meta: HubMeta) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
}

/** Per-project persisted store (contextual's own MemStore, N-Quads on disk). */
export function projectStore(dataDir: string, project: string): MemStore {
  const dir = path.join(dataDir, "nq", project);
  const file = path.join(dir, "memory.nq");
  return existsSync(file) ? MemStore.load(file) : new MemStore();
}
export function persistStore(dataDir: string, project: string, kb: MemStore) {
  kb.save(path.join(dataDir, "nq", project));
}

/** Origin registry: entry id -> originating session (receipts resolve cross-project). */
export function loadOrigins(dataDir: string, project: string): Record<string, { session: string; receivedAt: string }> {
  const f = path.join(dataDir, "origin", project, "origins.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
}
export function recordOrigins(dataDir: string, project: string, origins: Record<string, string>) {
  const cur = loadOrigins(dataDir, project);
  for (const [entry, session] of Object.entries(origins)) {
    cur[entry] ??= { session, receivedAt: nowIso() };
  }
  mkdirSync(path.join(dataDir, "origin", project), { recursive: true });
  writeFileSync(path.join(dataDir, "origin", project, "origins.json"), JSON.stringify(cur, null, 2) + "\n");
}

/** The global change log: append-only JSONL, seq-ordered. Memory-as-source at the hub too. */
export interface ChangeEntry {
  seq: number;
  ts: string;
  project: string;
  kind: "assert" | "supersede";
  statement?: ProvenanceStatement;
  op?: { by: string; dead: string };
}
export function appendChange(dataDir: string, ch: ChangeEntry) {
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(path.join(dataDir, "changes.jsonl"), JSON.stringify(ch) + "\n");
}
export function readChanges(dataDir: string, since: number, projects: string[] | "all"): ChangeEntry[] {
  const allowed = projects === "all" ? ("all" as const) : new Set(projects);
  const f = path.join(dataDir, "changes.jsonl");
  if (!existsSync(f)) return [];
  const out: ChangeEntry[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const ch = JSON.parse(line) as ChangeEntry;
    if (ch.seq <= since) continue;
    if (allowed !== "all" && !allowed.has(ch.project)) continue;
    out.push(ch);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** Elevation: local-prefix terms → hub base, literals untouched. Sender-side by
 *  design (SPEC: elevation happens at the sender, the hub verifies). Elevated
 *  terms travel as bracketed IRIs (<urn:chub:…>) — the store's expand() takes
 *  them as full IRIs; canonical()'s output comes back unbracketed. */
export function elevateTerm(term: string, from: string, base: string): string {
  if (term.startsWith('"')) return term;
  if (term.startsWith(from)) return `<${base}${term.slice(from.length)}>`;
  return term;
}
export function elevateStatement(st: ProvenanceStatement, from: string, base: string): ProvenanceStatement {
  return { ...st, s: elevateTerm(st.s, from, base), p: elevateTerm(st.p, from, base), o: elevateTerm(st.o, from, base) };
}

/** Tiny JSON-over-HTTP client for the CLI (no fetch dependency games). */
export async function jfetch<T = any>(url: string, method: string, token: string, body?: any): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${res.status}: ${text.slice(0, 300)}`);
  }
  if (!res.ok) throw new Error(`${res.status}: ${json.error ?? text.slice(0, 200)}`);
  return json as T;
}

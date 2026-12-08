/**
 * contextual-hub server (M1): one place where knowledge from many agents and
 * projects is centralized for knowledge ops. Receipts mandatory, tombstones
 * forever, disputes as data. See SPEC.md.
 *
 *   node dist/server.js [--port 8100] [--data ./data]
 */
import http from "node:http";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Store, type Quad } from "n3";
import { canonical, stale, shrink } from "contextual-memory/dist/queries.js";
import { MemStore } from "contextual-memory/dist/store.js";
import {
  hashToken,
  mintToken,
  nowIso,
  loadMeta,
  saveMeta,
  projectStore,
  persistStore,
  loadOrigins,
  recordOrigins,
  appendChange,
  readChanges,
  ProvenanceStatement,
  HubMeta,
} from "./lib.js";

const argv = process.argv.slice(2);
const flag = (name: string, dflt: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const PORT = Number(flag("--port", "8100"));
const DATA = flag("--data", "./data");
/** dev default is loopback; deployments set CHUB_HOST=0.0.0.0 (behind Traefik, no published ports) */
const HOST = flag("--host", process.env.CHUB_HOST ?? "127.0.0.1");

let meta: HubMeta = loadMeta(DATA);
mkdirSync(path.join(DATA, "nq"), { recursive: true });
mkdirSync(path.join(DATA, "proposals"), { recursive: true });
mkdirSync(path.join(DATA, "origin"), { recursive: true });

// ---- bootstrap: the admin token is minted once, printed once, stored hashed
if (!meta.adminTokens?.length) {
  const tok = mintToken();
  meta.adminTokens = [{ hash: hashToken(tok), label: "bootstrap-admin", createdAt: nowIso() }];
  saveMeta(DATA, meta);
  console.error(
    `\nCHUB ADMIN TOKEN (shown once — keep it):\n  ${tok}\n\nmint project tokens with:  chub mint --project <name> --scopes write,read\n`,
  );
}

type Scoped =
  | { scope: "admin"; label: string }
  | { scope: "project"; project: string; label: string; scopes: string[]; subs: string[] | "all" };

function authorize(req: http.IncomingMessage): Scoped | null {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Bearer ")) return null;
  const tok = h.slice(7).trim();
  const hash = hashToken(tok);
  if (meta.adminTokens.some((t) => t.hash === hash)) return { scope: "admin", label: "admin" };
  for (const [project, pm] of Object.entries(meta.projects)) {
    const t = pm.tokens.find((t) => t.hash === hash);
    if (t) return { scope: "project", project, label: t.label, scopes: t.scopes, subs: t.subs };
  }
  return null;
}

/** routes that write/read per-project knowledge need a project-bound token with one of the scopes */
function requireProject(auth: Scoped | null, ...need: string[]) {
  if (!auth || auth.scope !== "project") return null;
  return need.some((n) => auth.scopes.includes(n)) ? auth : null;
}

async function body<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function json(res: http.ServerResponse, code: number, out: any) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(out));
}

/** bracketed IRI <-> raw IRI normalization (store's expand() takes <...>; queries return raw) */
const w = (t: string) => (/^urn:/.test(t) && !t.startsWith("<") ? `<${t}>` : t);
const u = (t: string) => (t.startsWith('"') ? t.slice(1, t.lastIndexOf('"') === 0 ? undefined : -(t.endsWith('"') ? 1 : 0)) : t.replace(/^</, "").replace(/>$/, ""));

async function projectStatements(dataDir: string, project: string) {
  const kb = projectStore(dataDir, project);
  return { kb, live: await canonical(kb), dead: await stale(kb) };
}

// ---- cross-project query support: union store
async function unionStore(): Promise<Store> {
  const u = new Store();
  for (const project of Object.keys(meta.projects)) {
    const kb = projectStore(DATA, project);
    for (const q of kb.store.match(null, null, null, null)) u.addQuad(q as Quad);
  }
  return u;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://hub.local");
  const route = url.pathname;
  try {
    if (req.method === "GET" && route === "/") {
      try {
        const html = readFileSync(new URL("./hub-ui.html", import.meta.url).pathname, "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return void res.end(html);
      } catch {
        return json(res, 500, { error: "ui not shipped with this build (build: tsc && cp src/hub-ui.html dist/)" });
      }
    }

    if (req.method === "GET" && route === "/health")
      return json(res, 200, { ok: true, projects: Object.keys(meta.projects).length, seq: meta.seq });

    const auth = authorize(req);

    if (route === "/v1/status" && req.method === "GET") {
      if (!auth) return json(res, 401, { error: "token required" });
      const projects: Record<string, any> = {};
      for (const project of Object.keys(meta.projects)) {
        const { live, dead } = await projectStatements(DATA, project);
        projects[project] = { live: live.length, stale: dead.length, tokens: meta.projects[project].tokens.length };
      }
      return json(res, 200, { seq: meta.seq, projects });
    }

    // ---- admin: register projects + mint tokens
    if (route === "/v1/admin/projects" && req.method === "POST") {
      if (!auth || auth.scope !== "admin") return json(res, 401, { error: "admin token required" });
      const b = await body<{ name: string; prefixes?: string[] }>(req);
      if (!/^[a-z][a-z0-9-]*$/.test(b.name || "")) return json(res, 422, { error: "project name: [a-z][a-z0-9-]*" });
      if (meta.projects[b.name]) return json(res, 409, { error: "project exists" });
      meta.projects[b.name] = { base: `urn:chub:${b.name}:`, prefixes: b.prefixes ?? ["ex:"], tokens: [] };
      saveMeta(DATA, meta);
      return json(res, 201, { project: b.name, base: meta.projects[b.name].base, prefixes: meta.projects[b.name].prefixes });
    }

    if (route === "/v1/admin/tokens" && req.method === "POST") {
      if (!auth || auth.scope !== "admin") return json(res, 401, { error: "admin token required" });
      const b = await body<{ project: string; label?: string; scopes?: string[]; subs?: string[] | "all" }>(req);
      const pm = meta.projects[b.project];
      if (!pm) return json(res, 404, { error: `unknown project '${b.project}'` });
      const scopes = (b.scopes ?? ["read"]).filter((s: string) => ["read", "propose", "write", "curate", "admin"].includes(s));
      const tok = mintToken();
      pm.tokens.push({ hash: hashToken(tok), label: b.label ?? "token-" + pm.tokens.length, scopes, subs: b.subs ?? "all", createdAt: nowIso() });
      saveMeta(DATA, meta);
      return json(res, 201, { token: tok, project: b.project, scopes, subs: pm.tokens.slice(-1)[0].subs, note: "shown once; stored hashed" });
    }

    if (route === "/v1/whoami" && req.method === "GET") {
      if (!auth) return json(res, 401, { error: "no token" });
      if (auth.scope === "admin") return json(res, 200, { scope: "admin" });
      return json(res, 200, { scope: "project", project: auth.project, scopes: auth.scopes, subs: auth.subs });
    }

    // ---- sync push: elevated statements (client elevates, hub verifies receipts) ----
    if (route === "/v1/sync/push" && req.method === "POST") {
      const pa = requireProject(auth, "write", "propose");
      if (!pa) return json(res, 401, { error: "write or propose scope on a project token required" });
      const project = pa.project;
      const b = await body<{ statements: ProvenanceStatement[]; origins?: Record<string, string>; ops?: any[] }>(req);
      const isWrite = pa.scopes.includes("write");
      const termHint = "terms must be full/prefixed IRIs (urn:chub:..., mem:label, <…>) or quoted literals (\"value\") — bare scalars are ambiguous by design (SPEC: elevation happens at the sender)";
      const accepted: ProvenanceStatement[] = [];
      let deduped = 0, proposed = 0;
      const { live: hubLive } = isWrite ? await projectStatements(DATA, project) : { live: [] as any[] };
      const known = new Set(hubLive.map((f: any) => `${u(f.s)}|${u(f.p)}|${u(f.o)}`));
      if (b.statements?.length) {
        const kb = isWrite ? projectStore(DATA, project) : null;
        for (const st of b.statements) {
          if (!st.s || !st.p || !st.o || !st.entryIds?.length)
            return json(res, 422, { error: "receipt-less statement refused", spec: "https://github.com/mathematikoi/contextual-hub/blob/main/SPEC.md" });
          if (isWrite && known.has(`${u(st.s)}|${u(st.p)}|${u(st.o)}`)) { deduped++; continue; }
          if (isWrite && kb) {
            try {
              kb.assert({
                s: w(st.s), p: w(st.p), o: w(st.o),
                session: `urn:chub:${project}:session`,
                entryId: st.entryIds[0],
                model: st.model,
                confidence: st.confidence !== undefined ? Number(st.confidence) : 1,
              });
            } catch (bad) {
              return json(res, 422, { error: String((bad as Error).message).slice(0, 200), hint: termHint });
            }
            meta.seq++;
            appendChange(DATA, { seq: meta.seq, ts: nowIso(), project, kind: "assert", statement: st } as any);
          } else {
            // propose scope: quarantine JSONL, review comes in M2 — nothing silently canonical
            appendFileSync(path.join(DATA, "proposals", `${project}.jsonl`), JSON.stringify({ ts: nowIso(), statement: st }) + "\n");
          }
          accepted.push(st);
          proposed++;
        }
        if (isWrite && kb) {
          persistStore(DATA, project, kb); // append-only N-Quads, one file per project
          recordOrigins(DATA, project, b.origins ?? {});
          saveMeta(DATA, meta);
        }
      }
      return json(res, 200, {
        accepted: isWrite ? accepted.length : 0,
        proposed: isWrite ? 0 : proposed,
        deduped,
        seq: meta.seq,
        note: isWrite ? "stale/supersession elevation lands in M2" : "landed in quarantine (propose scope); review arrives in M2",
      });
    }

    // ---- direct write-through: assert straight to the hub, origin mandatory ----
    if (route === "/v1/assert" && req.method === "POST") {
      const pa = requireProject(auth, "write");
      if (!pa) return json(res, 401, { error: "write scope on a project token required" });
      const project = pa.project;
      const b = await body<{ s: string; p: string; o: string; confidence?: number; origin: { session?: string; entry: string; model?: string } }>(req);
      if (!b?.s || !b?.p || !b?.o || !b?.origin?.entry)
        return json(res, 422, { error: "receipt-less write refused: payload must name origin {session, entry, model}", spec: "https://github.com/mathematikoi/contextual-hub/blob/main/SPEC.md" });
      const kb = projectStore(DATA, project);
      try {
        kb.assert({
          s: w(b.s), p: w(b.p), o: w(b.o),
          session: b.origin.session ? `urn:chub:${project}:${encodeURIComponent(b.origin.session)}` : `urn:chub:${project}:direct`,
          entryId: b.origin.entry,
          model: b.origin.model,
          confidence: b.confidence ?? 1,
        });
      } catch (bad) {
        return json(res, 422, { error: String((bad as Error).message).slice(0, 200), hint: "terms must be IRIs or quoted literals; bare scalars are ambiguous" });
      }
      persistStore(DATA, project, kb);
      recordOrigins(DATA, project, { [b.origin.entry]: b.origin.session ?? "direct" });
      meta.seq++;
      const statement: ProvenanceStatement = { s: b.s, p: b.p, o: b.o, status: "live", entryIds: [b.origin.entry], model: b.origin.model };
      appendChange(DATA, { seq: meta.seq, ts: nowIso(), project, kind: "assert", statement } as any);
      saveMeta(DATA, meta);
      return json(res, 201, { accepted: 1, seq: meta.seq });
    }

    // ---- pull: changes since watermark, subscription-filtered ----
    if (route === "/v1/sync/pull" && req.method === "GET") {
      const pa = requireProject(auth, "read", "write", "curate", "propose");
      if (!pa) return json(res, 401, { error: "read scope on a project token required" });
      const since = Number(url.searchParams.get("since") ?? 0);
      const changes = readChanges(DATA, since, pa.subs);
      const ns = url.searchParams.get("ns");
      const filtered = ns ? changes.filter((c) => c.project === ns) : changes;
      return json(res, 200, { since, seq: meta.seq, changes: filtered });
    }

    // ---- cross-project why: receipts narrated across origins ----
    if (route === "/v1/why" && req.method === "GET") {
      const pa = requireProject(auth, "read", "write", "curate", "propose");
      if (!pa) return json(res, 401, { error: "read scope on a project token required" });
      const s0 = url.searchParams.get("s") ?? "";
      const s = u(s0);
      if (!s) return json(res, 400, { error: "?s=<subject> required" });
      const projects: any[] = [];
      for (const project of Object.keys(meta.projects)) {
        const pm = meta.projects[project];
        const { kb, live, dead } = await projectStatements(DATA, project);
        const about = [...live, ...dead].filter((f: any) => u(f.s) === s);
        if (!about.length) continue;
        const replacedBy: string[] = [];
        const replaces: string[] = [];
        for (const q of kb.store.match(null, null, null, null)) {
          if (!q.predicate.value.endsWith("#supersedes")) continue;
          if (u(shrink(q.subject.value)) === s) replacedBy.push(u(shrink(q.object.value)));
          if (u(shrink(q.object.value)) === s) replaces.push(u(shrink(q.subject.value)));
        }
        const liveSet = new Set(live.map((f: any) => `${f.s}|${f.p}|${f.o}`));
        const origins = loadOrigins(DATA, project);
        projects.push({
          project,
          status: live.some((f: any) => f.s === s) ? "canonical" : "stale",
          statements: about.map((f: any) => ({
            ...f,
            status: liveSet.has(`${u(f.s)}|${u(f.p)}|${u(f.o)}`) ? "live" : "stale",
            origin: (f.entryIds ?? []).map((e: string) => `${pm.base}session:${origins[e]?.session ?? "?"} entry:${e}`),
          })),
          replacedBy, replaces, base: pm.base,
        });
      }
      return json(res, 200, { subject: s, projects });
    }

    // ---- aggregated browsing graph for the review UI ----
    if (route === "/v1/graph" && req.method === "GET") {
      const pa = requireProject(auth, "read", "write", "curate", "propose");
      if (!pa) return json(res, 401, { error: "read scope on a project token required" });
      const out: { seq: number; projects: any[] } = { seq: meta.seq, projects: [] };
      for (const project of Object.keys(meta.projects)) {
        const visible = pa.subs === "all" || (Array.isArray(pa.subs) && (pa.subs as string[]).includes(project)) || project === pa.project;
        if (!visible) continue;
        const { live, dead } = await projectStatements(DATA, project);
        const origins = loadOrigins(DATA, project);
        const mk = (f: any, status: string) => ({
          s: u(f.s), p: u(f.p), o: u(f.o),
          status,
          entryIds: f.entryIds,
          assertedAt: f.assertedAt,
          confidence: f.confidence,
          model: f.model,
          rationale: f.rationale,
          origins: (f.entryIds ?? []).map((e: string) => ({ entry: e, session: origins[e]?.session ?? null })),
        });
        out.projects.push({
          project,
          facts: [...live.map((f: any) => mk(f, "live")), ...dead.map((f: any) => mk(f, "stale"))],
        });
      }
      return json(res, 200, out);
    }

    // ---- SPARQL over the union graph ----
    if (route === "/v1/query" && req.method === "POST") {
      const pa = requireProject(auth, "read", "write", "curate", "propose");
      if (!pa) return json(res, 401, { error: "read scope on a project token required" });
      const b = await body<{ sparql: string }>(req);
      if (!b?.sparql?.trim()) return json(res, 422, { error: "sparql required" });
      const { QueryEngine } = await import("@comunica/query-sparql");
      const engine = new QueryEngine();
      const union = await unionStore();
      // same proven pattern as the local memory's own query layer: queryBindings over an n3 store
      const bindings = await engine.queryBindings(b.sparql, { sources: [union as any] });
      const rows: any[] = [];
      for await (const bs of bindings) {
        const row: Record<string, string> = {};
        for (const [k, v] of bs) row[k.value] = (v as any).id ?? v.value;
        rows.push(row);
      }
      return json(res, 200, { rows, count: rows.length });
    }

    return json(res, 404, {
      error: "no such route",
      routes: ["/health", "/v1/status", "/v1/whoami", "/v1/admin/projects", "/v1/admin/tokens", "/v1/sync/push", "/v1/sync/pull", "/v1/assert", "/v1/why", "/v1/query"],
    });
  } catch (e: any) {
    return json(res, 500, { error: String(e?.message ?? e).slice(0, 400) });
  }
});

server.listen(PORT, HOST, () => {
  console.error(`contextual-hub listening on http://${HOST}:${PORT} (data: ${DATA}, projects: ${Object.keys(meta.projects).length})`);
});

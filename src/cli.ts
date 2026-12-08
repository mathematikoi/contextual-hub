/**
 * chub — the contextual-hub CLI: push, pull, why, query, status, mint, serve.
 * Human surface first, --raw for the machine view — same doctrine as ctx.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { MemStore } from "contextual-memory/dist/store.js";
import { canonical, stale } from "contextual-memory/dist/queries.js";
import { jfetch, elevateStatement, ProvenanceStatement } from "./lib.js";

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "";

interface Config { url?: string; project?: string; token?: string; adminToken?: string; from?: string }
const readConfig = (): Config => (existsSync(".chub.json") ? JSON.parse(readFileSync(".chub.json", "utf8")) : {});
const writeConfig = (c: Config) => writeFileSync(".chub.json", JSON.stringify(c, null, 2) + "\n");
const token = (c: Config) => c.token ?? process.env.CHUB_TOKEN ?? "";
const adminToken = (c: Config) => c.adminToken ?? process.env.CHUB_ADMIN_TOKEN ?? "";

const usage = `chub — the contextual-hub client

  chub init --url http://hub:8100 --project contextual [--token <tok>]   # writes .chub.json
  chub push                  # elevate .pi/memory answers and push them to the hub
  chub pull [--since N]      # statements landed at the hub since N (default 0)
  chub why <subject> [--raw] # cross-project receipts, narrated
  chub query "<sparql>"      # SPARQL over the union graph
  chub status                # hub health + per-project counts
  chub whoami                # token scopes
  chub set-token <tok>       # store the project token
  chub set-admin <tok>       # store the admin token (minting)
  chub mint --project <name> --scopes write,read [--subs a,b] --url <hub>  # admin mints a project token
  chub serve [--port 8100] [--data ./data]  # run the server (prints admin token on first boot)`;

const rel = (iso?: string) => {
  if (!iso) return "?";
  const s = Math.max(0, Date.now() - Date.parse(iso)) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${(s / 60) | 0}m ago` : s < 86400 ? `${(s / 3600) | 0}h ago` : s < 7 * 86400 ? `${(s / 86400) | 0}d ago` : new Date(iso).toLocaleDateString();
};

async function main() {
  const c = readConfig();
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
  };

  switch (cmd) {
    case "serve": {
      const args = ["dist/server.js", ...process.argv.slice(2)];
      execFileSync(process.execPath, args, { stdio: "inherit" });
      return;
    }
    case "init": {
      const url = flag("--url") ?? "http://127.0.0.1:8100";
      const nc: Config = { url, project: flag("--project") ?? c.project, token: flag("--token") ?? c.token };
      writeConfig(nc);
      console.log(`chub config written: url=${url}${nc.project ? ` project=${nc.project}` : ""}${nc.token ? " (token set)" : " (set token with: chub set-token <tok>)"}`);
      return;
    }
    case "set-token": {
      writeConfig({ ...c, token: argv[1] });
      return console.log("project token stored");
    }
    case "set-admin": {
      writeConfig({ ...c, adminToken: argv[1] });
      return console.log("admin token stored (used only for minting)");
    }
    case "mint": {
      const url = flag("--url") ?? c.url ?? "http://127.0.0.1:8100";
      const project = flag("--project");
      const scopes = (flag("--scopes") ?? "read").split(",");
      const subsRaw = flag("--subs");
      const subs = subsRaw ? subsRaw.split(",") : "all";
      if (!project || !url || !adminToken(c)) return console.log("mint needs --project, --url and an admin token (chub set-admin <tok>)");
      const out = await jfetch(url + "/v1/admin/projects", "POST", adminToken(c), { name: project, prefixes: ["ex:"] }).catch((e) => null);
      const tok = await jfetch<{ token: string; scopes: string[] }>(url + "/v1/admin/tokens", "POST", adminToken(c), { project, scopes, subs });
      console.log(`project ${project} ${out ? "registered" : "(already registered)"}`);
      console.log(`TOKEN (shown once): ${tok.token}\n  scopes: ${scopes.join(", ")}   subs: ${typeof subs === "string" ? subs : subs.join(",")}`);
      return;
    }
    case "status": {
      const s = await jfetch(c.url + "/v1/status", "GET", token(c));
      return console.log(s);
    }
    case "whoami": {
      const s = await jfetch(c.url + "/v1/whoami", "GET", token(c));
      return console.log(s);
    }
    case "pull": {
      const since = Number(flag("--since") ?? "0");
      const out = await jfetch<{ since: number; seq: number; changes: any[] }>(`${c.url}/v1/sync/pull?since=${since}`, "GET", token(c));
      for (const ch of out.changes) {
        const st = ch.statement;
        console.log(`${rel(ch.ts)} · ${ch.project} · ${st ? `${st.s} ${st.p} ${st.o.length > 60 ? st.o.slice(0, 57) + "…" : st.o}` : JSON.stringify(ch.op)}`);
      }
      console.log(`— ${out.changes.length} change(s), seq now ${out.seq}`);
      return;
    }
    case "push": {
      if (!token(c) || !c.project) return console.log("no config/token: chub init --url ... --project ...; chub set-token <tok>");
      const file = ".pi/memory/memory.nq";
      if (!existsSync(file)) return console.log(`no local memory at ${file} — nothing to share yet`);
      const kb = MemStore.load(file);
      const live = await canonical(kb);
      const dead = await stale(kb);
      // elevation at the sender: every ex:-term moves under the project's hub base
      const from = "ex:";
      const base = `urn:chub:${c.project}:`;
      // literal objects re-quoted on the wire (canonical strips quotes; the store parses them back)
      const lit = (o: string) => {
        if (o.startsWith('"') || o.startsWith("<") || /^urn:/.test(o) || /^[a-z][a-z0-9-]*:/i.test(o)) return o;
        return `"${o.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      };
      const statements: ProvenanceStatement[] = live.map((f: any) => {
        const ev = elevateStatement({ ...f, status: "live" }, from, base);
        return { ...ev, o: lit(ev.o) };
      });
      // origin registry payload: entry -> originating pi session (from the meta graph)
      const origins: Record<string, string> = {};
      for (const q of kb.store.match(null, null, null, null)) {
        if (!q.predicate.value.endsWith("#seenIn")) continue;
        origins[q.subject.value.split("/").pop()!] = decodeURIComponent(q.object.value.split("/session/").pop() ?? "?");
      }
      const out = await jfetch<{ accepted: number; deduped: number; seq: number; note?: string }>(
        c.url + "/v1/sync/push", "POST", token(c),
        { statements, origins },
      );
      console.log(`pushed ${statements.length} live statement(s) from ${file}`);
      console.log(`hub: ${out.accepted} accepted · ${out.deduped} deduped · ${live.length - statements.length > 0 ? live.length - statements.length + " local-only" : ""} · ${dead.length} historical (stay local — M2 elevation) · seq ${out.seq}`);
      if (out.note) console.log(out.note);
      return;
    }
    case "why": {
      const raw = argv.includes("--raw");
      let s = argv.slice(1).find((a) => !a.startsWith("--")) ?? "";
      if (!s) return console.log("chub why <subject> — e.g. urn:chub:contextual:user (raw: ex:user gets auto-elevated per your config project)");
      if (!s.startsWith("urn:") && !s.startsWith('"')) s = `urn:chub:${readConfig().project}:${s}`;
      const out = await jfetch<{ subject: string; projects: any[] }>(`${c.url}/v1/why?s=${encodeURIComponent(s)}`, "GET", token(c));
      if (raw) return console.log(JSON.stringify(out, null, 2));
      let printed = 0;
      for (const p of out.projects) {
        console.log(`\n${p.project} — ${p.status === "canonical" ? "what it believes now" : "only history"}`);
        let prev: string | null = null;
        for (const f of p.statements) {
          const receipt = [f.model?.split("/").pop()?.replace(/-\d.*$/, "") ?? "agent", rel(f.assertedAt), `receipt ${f.entryIds.join(", ")}`].filter(Boolean).join(" · ");
          if (receipt !== prev) { if (prev !== null) console.log(""); console.log(`  ↳ ${receipt}`); prev = receipt; }
          const obj = /^[a-z][a-z0-9-]*:/i.test(f.o) || /^urn:/.test(f.o) ? f.o : JSON.stringify(f.o);
          console.log(`  · ${obj} — ${f.p}${f.status !== "live" ? " · (retired)" : ""}`);
          if (f.origin) console.log(`    ↳ origin: ${f.origin.join(" | ")}`);
          printed++;
        }
        if (p.replacedBy.length) console.log(`  replaced by: ${p.replacedBy.join(", ")}`);
      }
      if (!printed) console.log(`nothing recorded about ${s} — the hub agrees with your doubt`);
      return;
    }
    case "query": {
      const sparql = argv.slice(1).find((a) => !a.startsWith("--")) ?? "";
      if (!sparql) return console.log('chub query "<sparql>"');
      const out = await jfetch<{ rows: any[]; count: number }>(c.url + "/v1/query", "POST", token(c), { sparql });
      console.log(out.rows.map((r) => Object.entries(r).map(([k, v]) => `${k}: ${v}`).join("  ")).join("\n"));
      console.log(`— ${out.count} row(s) over the union graph`);
      return;
    }
    default:
      console.log(usage);
  }
}

main().catch((e) => { console.error("✗ " + e.message); process.exit(1); });

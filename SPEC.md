# SPEC — contextual-hub

> The shared-knowledge layer for contextual.
> One place where knowledge from many agents and projects is centralized for
> knowledge ops: ingest, subscribe, query, review, curate — receipts intact.
>
> Status: v0.1 (M0, ratified 2026-12-08). This document is the project's
> constitution; changes are commits with reasons.

## Why

Contextual gives each agent a local, receipt-ed memory (`.pi/memory`, append-only
N-Quads, RDF-star provenance). Project-local knowledge is an island: agent A's
discovery is agent B's blind spot. The hub centralizes knowledge so it can be
*operated on* — shared, reviewed, curated, queried — without giving up the two
properties contextual never breaks: every statement carries a resolvable
receipt, and nothing is ever deleted.

**contextual stays what it is:** the local, modular memory implementation. The
hub consumes it via a **git dependency** (no npm publish yet, per decision) and
speaks its formats natively — N-Quads in, N-Quads out. The format *is* the
protocol.

## Principles (non-negotiable)

1. **Receipts survive elevation.** A statement at the hub must be traceable to
   the session turn that produced it in the originating project. Corpus of
   record at the hub = statements + origin registry (+ optional session
   archives).
2. **Nothing is deleted.** Retire, supersede, decline — same tombstone
   semantics as the store, everywhere, forever.
3. **Disagreement is data.** Conflicting statements coexist with their
   receipts; disputes are marked, never merged. No three-way semantic merges.
4. **Agents propose, humans decide (optionally).** Per-token scopes decide; the
   default foot-gun-proof posture: propose → review → promote.
5. **Local-first, central-second — both allowed.** Write locally and sync, or
   write through to the hub directly. Both paths produce identical receipts.
6. **The hub is memory-as-source too.** All state is line-oriented, git-diffable
   data (N-Quads + JSON manifests + gzipped session archives), committed to a
   private mirror on the house Gitea nightly at minimum.
7. **No ad-hoc anything.** DNS, TLS, deployment run through the house scopes
   (compose + Traefik + its DNS discipline), documented as they happen.

## Architecture

```
project contextual          projects mathematikoi-*
  .pi/memory (N-Quads)  --sync/push-->   ┌──────────────────────┐
  local agents, offline-capable         │   contextual-hub     │  hub.contextual.mathematikoi.co
                                       │  same store (git dep) │
agents with hub tokens        ─────────>│  origin registry     │
  (write-through: assert -------------— │  review queues       │
   straight to the hub, receipts        │  query / curate     │
   still naming their origin turns)  <──│  web UI + CLI (chub) │
                                       └──────────────────────┘
  agents subscribe ──pull── slices relevant to their work
```

Two write paths, one truth:

- **Sync elevation (default):** agents work as today; `chub push` sends
  statements + origin refs (and optionally session archives) since the last
  watermark. Offline work simply lands late.
- **Direct write-through:** `POST /v1/assert` with a `write`-scoped token;
  the payload MUST name its origin turn — the hub refuses receipt-less writes.

Both ingest into the same pipeline. Both are resumable and idempotent
(statement identity = the same reifier-hash scheme the store already uses).

## Identity & namespaces

- The hub is the **namespace registry**. Each project is minted a stable base:
  `urn:chub:<project>:` — local names project-local, elevated statements
  project-namespaced at the hub. `ex:user` in project *contextual* becomes
  `urn:chub:contextual:user` at the hub; the mapping is receipt-ed data.
- Labels are project-scoped; cross-project aliasing (owl:sameAs between
  namespaces) is M3 crystal work, stored as statements with curator receipts.
- Tokens, projects, namespace bases: metadata as JSON in the data dir,
  git-diffable like everything else.

## Origin registry & provenance elevation

Every statement at the hub carries origin refs, one per producing turn:

- `urn:chub-origin:<project>:<session>:<entry>` — resolvable at the hub:
  `GET /v1/origin?ref=…` returns the origin record (session header, entry
  payload if archived, else the manifest of where the archive lives).
- Pushes MAY attach gzipped session-file archives; the hub records what it
  holds. Retention policy is M2 work, decided and documented before the first
  real archive arrives at scale.
- The hub's `why` (v1 API: `GET /v1/why?s=…`, same JSON seam as
  `ctx why --json`) narrates receipts across origins — a statement's story can
  begin in one project's session and end in a hub review decision.

## Sync protocol (v1)

- `POST /v1/sync/push` — body: `{ project, watermark, statements: [nq…],
  originRefs: [...], archive?: <gzip base64> , token }`
  Response: `{ accepted, deduped, watermark }`. Watermarks are monotonic
  server-issued sequence numbers per project; clients persist the last.
- `GET /v1/sync/pull?since=<seq>&ns=<subscribed namespaces>` — statements +
  tombstones (which are just statements, remember) + origin refs since `seq`,
  filtered by the token's subscriptions.
- Dedupe: identical (s, p, o, status, origin) is a no-op acknowledgment —
  idempotent pushes by construction.

## Direct write-through (v1)

- `POST /v1/assert` — `{ s, p, o, confidence, origin { session, entry, model } }`,
  needs `write` scope. Lands directly in the project's canonical graph at the
  hub, authorship = the token's project, receipt = origin ref. If the payload
  cannot name an origin, the hub answers 422 with an apology and a pointer to
  the spec. Dishonest origin labels are out of scope for v1 (trust is scoped
  tokens, not forensics) and in scope for M3 governance.

## Knowledge ops

| op | surface | notes |
|---|---|---|
| ingest | push / direct assert | quarantine if `propose` scope; canonical if `write` |
| subscribe | `pull` filters, `chub sub` CLI | namespace slices, context sets later |
| query | `POST /v1/query { sparql }`, `GET /v1/why` | No read scope required for v1 dogfood; tighten later |
| review | UI queue + `chub review` | promote / decline with reasons; every decision receipt-ed, authorship = reviewer token |
| curate | `chub supersede|retire`, UI | identical semantics to the local store; tombstones flow down via pull |
| dispute | `chub dispute <s> <o>` | challenge relation statement; both claims live |

Review decisions are themselves statements in a governance subgraph — the review
history is queryable like any other knowledge.

## Auth & trust

v1: project bearer tokens minted by an admin token, stored hashed in the
metadata file. Scopes per token: `read`, `propose`, `write`, `curate`,
`admin`, plus a subscription list. Keycloak integration is M3+ — the token file
format is designed so migration is additive (issuance through Keycloak, same
scopes on the wire).

## Surfaces

- **Web UI** (hub's own — no Notion bridge, out of scope per decision):
  the studio v3 pattern lifted cross-project — entity pages with receipts,
  faceted lists, a review queue view, a disputes view. Every UI action calls the
  same `/v1` endpoints the CLI calls; there is no other write path.
- **CLI:** `chub` — `push`, `pull`, `sub`, `query`, `why`, `review`, `supersede`,
  `retire`, `dispute`, `status`. Authored with the same human/terminal split:
  `chub why` narrates, `--raw` dumps.

## Storage (all git-able)

```
data/
  nq/<project>.nq            # canonical + tombstones, same format as .pi/memory
  proposals/<project>.nq     # quarantine for propose-scoped pushes
  origin/<project>/<session>.jsonl.gz   # optional archives
  meta.json                  # projects, namespaces, tokens (hashed), watermarks
  review.nq                  # promote/decline statements (governance subgraph)
```

## Milestones

- **M0 — ratified (this):** spec, repo, decisions recorded. Done when committed.
- **M1 — minimal hub, real dogfood:** store-backed server, token auth with
  scopes, push/pull, direct assert, `chub` CLI push/pull/why/query; dogfooded
  by two real projects (contextual itself + one house project). Deployment via
  house compose + Traefik at `hub.contextual.mathemetikoi.co`; DNS records via
  the proper DNS unit, no ad hoc.
- **M2 — review & curation:** propose-scope plumbing end-to-end, review queues
  (UI + CLI), disputes, tombstone flow-back, retention policy for archives.
- **M3 — crystals & governance:** signed bundle export/import for third
  parties, cross-namespace aliasing, trust tiers, Keycloak-backed token
  issuance.
- **M4 — expo (optional):** read-only public org-memory explorer at the
  contextual site — the receipts demo, live.

## Domains (targets, wired per house discipline)

- `contextual.mathematikoi.co` — the local-memory project's site (GitHub
  Pages, CNAME convention, standard custom-domain steps; DNS record cut in the
  DNS unit, not ad hoc).
- `hub.contextual.mathematikoi.co` — the hub service behind Traefik (M1
  deployment).

## Wire details (M1 implementation notes — binding for consumers)

- **Elevation happens at the sender.** Local-prefix terms travel already
  namespaced, as bracketed IRIs: `ex:user` (in project *contextual*) →
  `<urn:chub:contextual:user>`. The hub stores full IRIs after its store's
  own term expansion; `w()`/`u()` on the server normalize bracketed ↔ raw.
- **Literal objects travel re-quoted** (`"17"`, `"Mbark Erras"`); bare scalars
  are ambiguous by design and the hub refuses them (422 with a hint), because
  a value that is neither IRI nor quoted literal cannot carry provenance
  unambiguously through the store's term parser.
- **Dedupe identity** is (s, p, o) with literals normalized to raw values —
  pushes are idempotent; re-asserting an unchanged fact acknowledges 0 new.
- **Payload quads live in named session graphs** at the hub exactly like
  local memory; raw SPARQL through `/v1/query` therefore needs `GRAPH ?g { … }`
  clauses for payloads. The hub's own `canonical`/`stale`/`why` paths handle
  the graph scoping internally — prefer them; raw SPARQL is the escape hatch.
- **propose-scoped pushes** quarantine into `data/proposals/<project>.jsonl`;
  nothing becomes canonical without a `write`-scoped token. Review queues are M2.
- **Direct write-through (`/v1/assert`) requires origin** `{session, entry,
  model}` — the hub answers 422 (with this spec's URL) otherwise. Tested live:
  receipt-less writes do not land.

Verified in the M1 dogfood (E2E): 30/30 real statements synced idempotently
from the contextual project's live ledger; a second agent (different harness,
different model) writing about `urn:chub:contextual:user` via write-through
with its own receipt; cross-project union queries both directions;
`chub why` narrating receipts with origin resolution across projects.

## Non-goals

- Notion authoring bridge — out of scope (decision recorded).
- Multi-organization tenancy — single-org until it hurts.
- Writing through everywhere — sync-first remains the default posture.
- Anonymizing, merging, or "improving" receipts — the hub transports; it never
  rewrites provenance.

# contextual-hub

The shared-knowledge layer for [contextual](https://github.com/mathematikoi/contextual):
one place where knowledge from many agents and projects is centralized for
knowledge ops — ingest, subscribe, query, review, curate.

contextual gives every agent a local memory with a receipt on every fact;
contextual-hub lets those memories meet without losing a single receipt.

- Architecture, protocol, ops, milestones: [SPEC.md](SPEC.md) — the constitution.
- Status: M0 (spec ratified). M1 (minimal server + CLI + first real dogfood) is next.
- Consumes contextual via git dependency; speaks N-Quads natively — the format is the protocol.

MIT. Built by [mathematikoi](https://mathematikoi.co).

# SPEC 05 — SQLite Loadout Persistence & Versioned Catalog Revisions

> **Status:** Shipped in commit `2b8248a` (`2026-11-10`).  
> **Disambiguation:** The subsequent December 2026 3D WebGPU/TSL configurator work was originally drafted under the same "Spec 05" label (`docs/specs/SPEC_05.md` placeholder) and is now documented separately in [`SPEC_06_3D_CONFIGURATOR.md`](./SPEC_06_3D_CONFIGURATOR.md).

## 1. Scope

Legacy Spec 05 adds a fail-closed SQLite persistence layer (`crates/store`) and stateful loadout CRUD routes under `/api/v1/loadouts*` (`crates/api-server`) without weakening any Spec 04 invariant (`R1`–`R8`):

- `crates/core-engine` remains pure (no I/O, async, or `unsafe`; `R1`).
- Browser offline demo remains zero-network after boot (`R8`).
- Stateless `api-server` boot remains supported (persistence routes return HTTP `503 persistence_unavailable` when no `Store` is attached).

## 2. Database Schema (`crates/store/migrations/0001_initial_schema.sql`)

- Uses `sqlx`/SQLite (`STRICT` tables) with DDL `CHECK` constraints mirroring `core-engine` enum wire strings (`R3`).
- **Append-only catalog revisions:** Self-seeded in a single transaction from `seeds/catalog_seed.json` with in-transaction re-check, SHA-256 content pinning, and round-trip equality validation before commit.
- **Relational vendor-offer projection:** Overlaid onto pinned catalog revisions on read.
- **Loadout documents:** Stored with monotonic `version` integers for optimistic locking (`VersionConflict` carrying `current_version`).
- **Audit trail (`loadout_events`):** Records `created`, `updated`, and `re_evaluated` events, cascading on loadout deletion.
- **Fail-closed deserialization (`R2`):** Any persisted row that fails `core-engine` serde validation surfaces as `CorruptOrInvalidRecord` (HTTP `500 corrupt_or_invalid_record`), never silent defaults.

## 3. REST API (`crates/api-server/src/lib.rs`)

| Method & Path | Behavior |
|---|---|
| `POST /api/v1/loadouts` | Evaluates via `core-engine`; valid builds persist pinned to the active revision (`created` audit row). Invalid builds return HTTP `200` with `{ persisted: false, valid: false, errors: [...] }` and write nothing (`R4`). |
| `GET /api/v1/loadouts` | Lists stored loadouts. |
| `GET /api/v1/loadouts/{id}` | Replays pinned revision fail-closed (`404` unknown ID, `500` corrupt record). |
| `PATCH /api/v1/loadouts/{id}` | Merges present fields behind `expected_version` optimistic lock (`409` with `current_version` on mismatch); appends `updated` audit row. |
| `DELETE /api/v1/loadouts/{id}` | Deletes loadout and cascades `loadout_events`. |
| `GET /api/v1/loadouts/{id}/evaluate?catalog_version=` | Cross-revision re-evaluation recorded as `re_evaluated` audit row. |

## 4. Verification

- Store unit/integration tests: `crates/store/tests/store_tests.rs` (bootstrap idempotency, DDL `CHECK` rejection, fail-closed corruption, CRUD + audit, `409` optimistic locking, revision FK).
- API route tests: `crates/api-server/tests/loadout_routes_tests.rs` (CRUD + audit, `409`, semantic-vs-transport errors, pinned/cross-revision evaluate, corrupt fail-closed, stateless regression).

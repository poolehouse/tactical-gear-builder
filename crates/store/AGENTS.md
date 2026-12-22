# store AGENTS

- **Primary owner / phase:** Antigravity integration support (DB/persistence) with OpenCode migration ownership.
- **Scope:** SQLite persistence, migrations consumption, fail-closed record decoding/validation.
- **Allowed deps:** `core-engine`, `sqlx`, serde/serde_json/uuid/chrono/sha2; keep engine pure.
- **Forbidden:** no API route handlers; no frontend logic; no silent fallback/default on corrupt rows; no float money.
- **Spec 05 rules:** integer-cents (`i64`) money fields for new columns; preserve existing schema compatibility/migrations discipline.
- **Local test command:** `cargo test -p store`

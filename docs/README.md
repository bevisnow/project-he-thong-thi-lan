# Documentation — LanExam

| Document | Audience | Contents |
| --- | --- | --- |
| [`../CLAUDE.md`](../CLAUDE.md) | Claude Code / developers | Commands, architecture map, conventions, gotchas — the quick operational reference |
| [`architecture.md`](architecture.md) | Developers | System design, backend modules, data model, end-to-end flows, frontend architecture, import pipeline, extension guide, known limitations |
| [`api-reference.md`](api-reference.md) | Developers / integrators | Every HTTP endpoint with auth role, request body, response and error behavior |
| [`data_dictionary.md`](data_dictionary.md) | Developers / DB admins | Table/field reference for the SQLite schema |
| [`../HUONG_DAN.MD`](../HUONG_DAN.MD) | End users (Vietnamese) | Install, run, LAN access, admin/teacher accounts, troubleshooting |

Quick start: see `CLAUDE.md` → **Commands**, or `HUONG_DAN.MD` for the Windows user flow.

Source-of-truth notes:

- Runtime schema: `database/schema.sql` (+ `ensure_*` migrations in `backend/python.py`).
- `database/schema_mysql.sql` is a MySQL port not used by the application.
- `database/indexes.sql` contains additional indexes that are not applied automatically.

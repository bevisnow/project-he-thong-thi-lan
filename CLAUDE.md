# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Project

**LanExam** — an offline LAN exam system for Vietnamese high schools. Teachers maintain a question bank (subjects → grades → topics → lessons), build matrix-based exam papers, run exam rooms on a LAN (access code + QR, optional room password), students take exams in the browser, and the server auto-grades and exports results to Excel. The UI and all API error messages are in Vietnamese.

Stack: Python 3.13, FastAPI, raw `sqlite3` (no ORM), vanilla HTML/CSS/JS (no build step), vendored KaTeX. Single-process uvicorn server; SQLite file database.

## Commands

Windows production flow (what end users get):

- `setup.bat` — creates `.venv`, installs `requirements-lock.txt`, initializes `database/data.db` via `backend/init_database.py`, generates `backend/.env` with `EXAM_JWT_SECRET`, runs `backend/create_admin.py` (interactive).
- `chay-server.bat` — `cd backend` then `uvicorn python:app --host 0.0.0.0 --port 8000`.

Manual dev setup (any OS):

```bash
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r requirements.txt      # or requirements-lock.txt for exact pins
python backend/init_database.py      # creates database/data.db from database/schema.sql
python backend/create_admin.py       # interactive; creates the first admin
# backend/.env must contain EXAM_JWT_SECRET=<random string, >= 32 chars>
cd backend && uvicorn python:app --host 0.0.0.0 --port 8000
```

There is **no test suite, linter, or formatter configured** — verify changes by running the server and exercising the UI/API.

## Repository map

| Path | Responsibility |
| --- | --- |
| `backend/python.py` | FastAPI app (`python:app`), lifespan migrations, security middleware, JWT auth, users/subjects/grades/topics/lessons/classes/students read APIs, mounts `/media`, `/ui`, and the frontend at `/` |
| `backend/exam_routes.py` | Exam matrices → generation → save/export, exam sessions, student join/exam-taking/answers/submit, grading, violations, monitor, results `.xlsx`, class/student creation, roster import |
| `backend/question_bank.py` | Question CRUD/search/stats, media upload, question import (xlsx/docx), template downloads |
| `backend/docx_import.py` | Hand-rolled `.docx` reader/writer (zip + XML, no python-docx): question import, roster tables, image extraction, Word export |
| `backend/mathtype.py`, `backend/omml.py` | Formula conversion (MathType/OMML → LaTeX/KaTeX) used by docx import |
| `backend/init_database.py`, `backend/create_admin.py` | First-run DB initialization / admin bootstrap (SQLite) |
| `database/schema.sql` | SQLite schema source of truth; applied by `init_database.py` |
| `database/schema_mysql.sql` | MySQL port (not used by the app) |
| `database/indexes.sql` | Extra indexes (not applied automatically) |
| `frontend/` | Static teacher + student pages, `app.js`, `exam-ui.js`, `room-config.js`, `auth-pages.js`, CSS, vendored KaTeX fonts/libs |
| `docs/` | Architecture, API reference, data dictionary |
| `HUONG_DAN.MD` | End-user install/usage guide (Vietnamese) |

## Architecture rules and conventions

- **Raw SQL only.** Use `P.get_db()` (sets `row_factory = sqlite3.Row`, `PRAGMA foreign_keys = ON`) or, in `exam_routes.py`, `with db() as c:` which commits on success and rolls back on exception. Always parameterize SQL.
- **Soft delete.** Subjects, grades, topics, lessons, classes, students, questions are deactivated with `is_active = 0`; do not hard-delete referenced rows.
- **Timestamps** are stored as UTC strings `"%Y-%m-%d %H:%M:%S"`. Use `P.get_utc_time()`. The frontend converts to local time; naive `datetime` input to sessions is treated as server-local and converted with `astimezone(timezone.utc)`.
- **Vietnamese messages.** New `HTTPException` details and UI strings should stay Vietnamese, matching surrounding code.
- **Auth:** HS256 JWT, access token 20 min, refresh token 7 days in an httpOnly cookie (`exam_refresh`, path `/api/auth`) with server-side rotation (`auth_refresh_sessions`). Teacher/admin tokens: `sub = user_id`. Student exam tokens: `sub = "ss:<session_student_id>"` (issued by `/api/exam/join`).
- **Authorization:** teacher routes use the `teacher` sub-router in `exam_routes.py`, which carries `get_current_user` **and** `require_resource_owner` (ownership via `exams.created_by` / `exam_sessions.created_by`; admin bypasses). Teachers only see their own classes/students/exams/sessions and their own (or `is_public`) questions. Student endpoints use `current_student` and only accept `ss:` tokens.
- **Route registration:** in `python.py`, `app.include_router(exam_routes.router)` then `question_bank.router`; `exam_routes.py` ends with `router.include_router(teacher)`. Add new teacher endpoints to the `teacher` router so they inherit auth + ownership checks.
- **Uploads** go to `backend/storage/question_media/` and are served at `/media/<file_path>` (StaticFiles mount). Upload size is enforced in middleware (5 MB media/roster, 10 MB question import) and per-endpoint with `P.read_upload_limited`.
- **API docs are disabled** (`docs_url=None`, `redoc_url=None`, `openapi_url=None`).
- **No DB migration framework.** `python.py` lifespan runs `ensure_*` functions (idempotent `ALTER TABLE`/`CREATE TABLE`) for existing databases. When you change the schema, update `database/schema.sql` **and** add an `ensure_*` migration in `lifespan` so existing installs keep working.

## Domain pipeline (the part that spans files)

1. Questions live in `questions` + `question_options` (MC: ≥2 options, exactly 1 correct; true_false: exactly A–D, each Đ/S) or `question_accepted_answers` (short_answer). Types: `multiple_choice`, `true_false`, `short_answer`; difficulty `NB/TH/VD/VDC`.
2. `POST /api/exams` creates an exam plus `exam_matrices` rows (topic/lesson/difficulty/type/count).
3. `POST /api/exams/{id}/generate` samples questions per matrix row into the base version (`exam_versions.version_code = 'GOC'`), splitting 10 points equally; `/swap` replaces one question; `/save` sets status `ready`.
4. `POST /api/sessions` snapshots the base paper into a new version (`S…`), creates an access code and QR/join URL. A session moves `scheduled → ongoing → completed` (or `cancelled`).
5. Students join with access code + student code (+ optional room password, 5-attempt lockout), then the page fetches every question position in parallel (`GET /api/exam/questions/{n}` — one question per request, never the answer key), autosaves answers (`PUT /api/exam/answers`), and submits (`POST /api/exam/submit`). Question/option order is deterministic per student via SHA-256 sort keys; `paper_variant_count` supports multiple paper codes.
6. Grading: MC all-or-nothing; true_false partial credit 10/25/50/100% for 1/2/3/4 correct ideas; short answer exact match, case-insensitive unless flagged. Results are written to `results`; 3 violations disqualify; `.xlsx` export has score sheet, distribution, per-question stats.
7. A background task (`auto_submit_loop`, every 5 s) opens/closes sessions by time, marks absentees, auto-submits expired students, and finalizes session status.

## Gotchas

- `backend/python.py` is run as module `python:app` **with cwd = `backend/`**; it imports `exam_routes`/`question_bank` as bare modules. Do not add an `__init__.py` or rename without updating `.bat` files and imports.
- Importing `python.py` raises at startup if `EXAM_JWT_SECRET` is unset or shorter than 32 characters. `.env` is loaded from `backend/.env`.
- `StaticFiles` for `/media` requires `backend/storage/question_media/` to exist at import time.
- The frontend is mounted twice: `app.mount("/", StaticFiles(FRONTEND_DIR, html=True))` at the very end of `python.py` (so `/teacher-login.html`, `/join` → `frontend/join/index.html`, etc. work) and a legacy `/ui` alias. Mounts are registered last, so API routes take precedence; keep it that way when adding routes.
- The exam timer is computed server-side from `started_at + duration` (capped by session `end_time`); the client only displays the countdown. Students may re-enter while `in_progress` (F5/network loss), but a **first-time join** is refused more than 15 minutes after `start_time` (the room then marks all still-`registered` students absent).
- All frontend assets must be same-origin: the CSP forbids external scripts/styles/fonts (`script-src 'self'`, `font-src 'self' data:`). KaTeX is vendored — do not switch to a CDN.
- The frontend is a no-build classic-script SPA-ish hybrid: teacher pages are both standalone documents and templates fetched into `index.html`; `app.js` holds global `state` and the API layer; `exam-ui.js` and `room-config.js` are loaded after `app.js` and **override** `window.startExam`/`examPage`/`saveCurrentAnswer`/`roomForm` — keep that load order. Interactions use `data-page`/`data-action` delegation, not inline `onclick`; template placeholders `{{...}}` are replaced without escaping (pre-escape with `esc()`). Script/template cache-busting `?v=` strings are maintained by hand.
- The room form converts `datetime-local` to UTC by subtracting 7 hours (hardcoded UTC+7); the client countdown is display-only and server requests are authoritative.
- Rate limits are per-IP per-path buckets in middleware: login 10/min, user create 5/min, student join 120/min, uploads 6/min, exam build 10/min.
- `database/data.db` and `backend/.env` are gitignored and contain real data/secrets — never commit or paste their contents.

## References

- `docs/architecture.md` — detailed module design, data model, request flows.
- `docs/api-reference.md` — endpoint catalog with auth requirements.
- `docs/data_dictionary.md` — table/field reference.
- `HUONG_DAN.MD` — Vietnamese end-user guide (install, run, admin creation, troubleshooting).

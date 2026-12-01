# Architecture — LanExam

> Companion documents: [`CLAUDE.md`](../CLAUDE.md) (operational quick reference for Claude Code), [`api-reference.md`](api-reference.md) (endpoint catalog), [`data_dictionary.md`](data_dictionary.md) (table/field reference), [`HUONG_DAN.MD`](../HUONG_DAN.MD) (Vietnamese end-user guide).

## 1. Purpose and context

LanExam is an **offline exam system that runs on a school LAN**. A single server machine (Windows, Python) hosts the FastAPI application; teachers and students use browsers on other machines in the same network. No internet connection is required at run time, and no client installation is needed.

Primary capabilities:

- Question bank organized by subject → grade → topic → lesson, with difficulty levels `NB/TH/VD/VDC` and three question types: `multiple_choice`, `true_false`, `short_answer`.
- Question import from `.docx` / `.xlsx`, including images and mathematical formulas (MathType/OMML → LaTeX, rendered with vendored KaTeX).
- Exam papers generated from a **matrix** (topic/lesson × difficulty × type × count) with random selection, per-question swap, Word export.
- Exam rooms with access codes, QR codes, optional room passwords, start/end times, question and option shuffling, multiple paper variants.
- Student exam-taking in the browser: one-question-at-a-time delivery, instant autosave, countdown, resume after F5/network loss, violation reporting.
- Automatic grading, live monitoring, and Excel result export (score sheet, score distribution, per-question statistics).

## 2. Technology and runtime topology

| Layer | Choice |
| --- | --- |
| Backend | Python 3.13, FastAPI 0.142, uvicorn, Pydantic v2 |
| Database | SQLite file `database/data.db`, raw `sqlite3` (no ORM) |
| Auth | PyJWT (HS256 access tokens) + httpOnly refresh cookie; Argon2 via `pwdlib` |
| Frontend | Static HTML/CSS/vanilla JS (no build step), KaTeX vendored |
| Documents | `openpyxl` for `.xlsx`; hand-rolled `.docx` zip/XML reader and writer (no python-docx) |
| Other | `qrcode` for join QR codes, `Pillow` for images, `python-multipart` for uploads |

Runtime shape:

```mermaid
flowchart LR
    subgraph LAN
        T[Teacher browser] -->|HTTP :8000| S[uvicorn / FastAPI]
        ST[Student browser] -->|HTTP :8000| S
    end
    S --> DB[(database/data.db\nSQLite)]
    S --> M[(backend/storage/question_media\nimages)]
    S -->|serves static files| F[frontend/]
    S -->|background task every 5s| AS[auto_submit_loop]
    AS --> DB
```

Everything runs in **one process**. In-memory state (rate-limit buckets) is lost on restart. The server uses plain HTTP and is intended only for a trusted school LAN.

## 3. Repository layout

```text
backend/
  python.py          FastAPI app entry (`python:app`), lifespan, middleware, auth,
                     users + subject/grade/topic/lesson + class/student read APIs
  exam_routes.py     Exam matrices, paper generation/export, sessions, join,
                     exam-taking, grading, violations, monitoring, result export
  question_bank.py   Question CRUD, search/stats, media upload, xlsx/docx import
  docx_import.py     .docx parsing/writing helpers (questions, roster tables, images)
  mathtype.py        MathType (MTEF) binary → LaTeX conversion
  omml.py            Word OMML → LaTeX conversion
  init_database.py   Create database/data.db from database/schema.sql
  create_admin.py    Interactive first-admin bootstrap
  storage/question_media/   Uploaded question images, served at /media
database/
  schema.sql         SQLite schema (source of truth)
  schema_mysql.sql   MySQL port (not used by the application)
  indexes.sql        Additional indexes (not applied automatically)
frontend/            Static teacher and student pages + JS/CSS + vendored KaTeX
docs/                This documentation
```

## 4. Backend

### 4.1 Entry point and startup lifecycle

`backend/python.py` is loaded by uvicorn as module **`python:app`**. The process must run with `backend/` as the current directory because the file uses bare imports (`import exam_routes`, `import question_bank`) and relative data paths.

On startup:

1. `load_dotenv(backend/.env)` and require `EXAM_JWT_SECRET` (≥ 32 characters) — otherwise the process refuses to start.
2. FastAPI `lifespan` runs idempotent schema migrations for old databases:
   - `students.date_of_birth`
   - `exams.supervising_authority`, `exams.school_name`
   - `exam_sessions.paper_code_prefix`, `paper_code_length`, `paper_variant_count`
   - `student_room_login_attempts` table
   - `auth_refresh_sessions` table + index
   - `users.failed_login_count`, `users.locked_at`
   - `classes.created_by`
   - `questions.is_public`
   - seed grades `10`, `11`, `12`
   - regenerate access codes shorter than 16 chars for scheduled/ongoing sessions
3. Starts `auto_submit_loop()` (every 5 seconds) — see §6.4.
4. Registers routers: `exam_routes.router`, then `question_bank.router`.
5. Mounts static directories **last**, so API routes win:
   - `/media` → `backend/storage/question_media`
   - `/ui` → `frontend/` (legacy alias)
   - `/` → `frontend/` with `html=True` (so `/join` serves `frontend/join/index.html`)

`GET /` is an explicit route returning `frontend/home.html` with `Cache-Control: no-store`; it is declared before the root static mount and therefore takes precedence.

### 4.2 Middleware and request protections

A single HTTP middleware applies, for every request:

- **Rate limiting** (POST only, per client IP + bucket):

  | Bucket | Path | Limit |
  | --- | --- | --- |
  | login | `POST /api/login` | 10 / 60 s |
  | user_create | `POST /api/users` | 5 / 60 s |
  | student_join | `POST /api/exam/join` | 120 / 60 s |
  | exam_build | `POST /api/exams/*/generate`, `*/swap` | 10 / 60 s |
  | upload | paths ending `/questions/media`, `/questions/import`, `/students/import` | 6 / 60 s |

  Rejections return `429` with `Retry-After`. Buckets are stored in a bounded in-memory dict.
- **Upload size guard** by `Content-Length`: 5 MB for question media and roster import, 10 MB for question import; missing/invalid header → `411`, too large → `413`.
- **Security headers**: strict CSP (`'self'` only; inline styles allowed; images `data:`/`blob:`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, HSTS when the request scheme is HTTPS.
- FastAPI's own `/docs`, `/redoc`, and `/openapi.json` are disabled.

### 4.3 Authentication

Passwords are hashed with `pwdlib` Argon2. There are two independent principal types sharing one JWT secret:

| Principal | Token `sub` | Issued by | Used by |
| --- | --- | --- | --- |
| Teacher / admin | `"<user_id>"` | `POST /api/login` | `get_current_user` on staff endpoints |
| Student in an exam room | `"ss:<session_student_id>"` | `POST /api/exam/join` | `current_student` on `/api/exam/*` |

**Teacher login and refresh.**

1. `POST /api/login` verifies username/password. Wrong attempts increment `users.failed_login_count`; after 5 failures the account is locked for 15 minutes (`locked_at`), returning `423`. Admin accounts are not locked by this counter.
2. On success an **access token** (20 min, `token_type="access"`, claims `sub`, `role`) is returned in JSON, and a **refresh token** (7 days, `token_type="refresh"`, unique `jti`) is set as an httpOnly cookie `exam_refresh` scoped to `/api/auth` (`SameSite=Strict`, `Secure` when HTTPS).
3. The `jti` is persisted in `auth_refresh_sessions`. `POST /api/auth/refresh` validates the cookie, checks the jti row and expiry, **rotates** it (deletes old row, issues new pair) inside `BEGIN IMMEDIATE`, and revalidates that the user is still active — or, for `ss:` subjects, that the student is still `in_progress`, the session is `ongoing`, and the exam deadline has not passed.
4. `POST /api/auth/logout` deletes the jti row and clears the cookie.

**Student room login.** `POST /api/exam/join` checks the access code, session status and time window, student code against the room roster, and the optional room password. Wrong room passwords are tracked per `session_student_id` in `student_room_login_attempts`; 5 failures lock that student out for 15 minutes (`429`). A successful join sets `status = 'in_progress'` and `started_at` on first entry; re-joining while still `in_progress` is allowed (F5/network recovery). Joining later than 15 minutes after `session.start_time` marks all students still in `registered` in that room as `absent` and refuses entry.

### 4.4 Authorization model

- `get_current_user` accepts only access tokens whose `sub` resolves to an active row in `users`.
- `require_admin` restricts admin-only endpoints (`/api/users` list/create, `/api/db-check`).
- The `teacher` sub-router in `exam_routes.py` carries both `get_current_user` and `require_resource_owner`:
  - Admin bypasses ownership checks.
  - Path parameter `exam_id` → `exams.created_by` must match the caller.
  - Path parameter `sid` → `exam_sessions.created_by` must match; if `ssid` is also present, it must belong to that session.
  - Missing/foreign resources return `404` (not `403`) to avoid leaking existence.
- Teachers' classes and students are scoped through `classes.created_by`; list/detail endpoints in `python.py` and creation in `exam_routes.py` enforce this. Admin sees everything.
- **Catalog endpoints** (subjects/grades/topics/lessons) require an authenticated staff user but are not admin-only: any teacher can add/update/soft-delete them. Grade creation is intentionally disabled (fixed `10/11/12`).
- Students can only call `/api/exam/me`, `GET /api/exam/questions/{n}`, `PUT /api/exam/answers`, `POST /api/exam/submit`, and `POST /api/exam/violations`, each validating an active in-progress session via `active_ctx` (which also auto-finalizes on timeout).

### 4.5 Metadata and identity APIs (`python.py`)

| Area | Endpoints | Notes |
| --- | --- | --- |
| Users | `GET /api/users` (admin), `GET /api/users/{id}` (admin or self), `POST /api/users` (admin; teacher only) | No UI self-registration; admin bootstrapped by script |
| Login | `POST /api/login`, `POST /api/auth/refresh`, `POST /api/auth/logout` | See §4.3 |
| Subjects | `GET/POST /api/subjects`, `GET/PUT/DELETE /api/subjects/{id}` | Delete = `is_active = 0` |
| Grades | `GET /api/grades`, `GET/PUT/DELETE /api/grades/{id}`; `POST` returns `409` | Fixed list seeded at startup; delete = soft |
| Topics | `GET /api/topics?subject_id&grade_id`, `GET/POST/PUT/DELETE /api/topics/{id}` | Validates active subject/grade |
| Lessons | `GET /api/lessons?topic_id`, `GET/POST/PUT/DELETE /api/lessons/{id}` | Unique name and order per topic |
| Classes | `GET /api/classes`, `GET/PUT /api/classes/{id}` (create is in `exam_routes.py`) | Teachers scoped to own classes |
| Students | `GET /api/students`, `GET /api/students/{id}` (create is in `exam_routes.py`) | Visibility derived from class ownership |

Response shapes are not uniform: list endpoints return `{"count": n, "<entity>": [...]}`; detail endpoints return the row; mutations return a message plus ids. Match the surrounding endpoint when adding new ones.

### 4.6 Question bank module (`question_bank.py`)

The router is registered with `prefix="/api"` and a router-level `get_current_user` dependency, so every endpoint is staff-only. It reuses `db()`, `validate_question_data`, `cell`, and `xlsx_response` from `exam_routes.py`, plus `docx_import` for Word handling.

**Visibility and ownership**

- Non-admin teachers can read questions where `created_by = self OR is_public = 1`; admin reads everything.
- Writing (update, visibility, active, delete) requires `created_by = self` or admin, otherwise `403`.
- List responses include `can_manage` so the UI can render read-only public questions.

**Validation and persistence**

- `validate_question_data` enforces the type-specific shape (see §4.7 grading and the API reference): MC ≥ 2 options with exactly one correct; true/false exactly A–D; short answer uses accepted answers only.
- `check_refs` verifies that the topic belongs to the selected subject/grade, the lesson (if any) belongs to the topic, and every referenced media file exists in `backend/storage/question_media/`.
- Creates/updates rewrite the question row and all child rows (`question_options`, `question_accepted_answers`, `question_media`) — updates are full replacements.
- `used_in_exam(qid)` checks any `exam_version_questions` reference; `used_in_exam(qid, only_live=True)` joins sessions and matches `ongoing/completed`. Updates are refused (`409`) while a question is used in a live/finished room, because changing the answer key would invalidate already-graded papers. Deletion hard-deletes only when the question was never used in any exam version; otherwise it deactivates (`is_active = 0`) to preserve history.

**Search, stats, and media**

- `GET /api/questions` supports `q` (LIKE on text), catalog filters, `is_active`, `limit` (clamped 1–200, default 50), and `offset`; results are newest-first with `created_by` stripped.
- `GET /api/questions/stats` returns grouped counts of active visible questions by topic/lesson/difficulty/type — the data a teacher needs to size a matrix realistically.
- Image upload validates extensions (png/jpg/jpeg/gif/webp), enforces 5 MB, sanitizes the image via Pillow (`docx_import.sanitize_image`), writes a random 16-hex filename to `backend/storage/question_media/`, and returns `{file_path, image_url}`.

**Import and templates**

- `.xlsx`: read with `openpyxl`; each row is mapped from the 9-column template (`Loại, Độ khó, Nội dung, A–D, Đáp án, Giải thích`) into a `QuestionIn`; per-row errors are collected for the preview.
- `.docx`: parsed by `docx_import.Doc`, which extracts rows, embedded images, and formulas; image files are written only when the import is committed (`doc.save_images()`).
- Both paths are two-phase (`commit=false` → preview with row errors; `commit=true` → write only when error-free), capped at 10 MB and 5,000 questions.
- Templates: generated `.xlsx` and `.docx` samples plus optional static per-type Word templates in `backend/templates/`.

### 4.7 Exam module (`exam_routes.py`)

#### Exam building

- `POST /api/exams` inserts an `exams` row (`status = 'draft'`) and its `exam_matrices` rows.
- `POST /api/exams/{id}/generate` iterates matrix rows in order. For each row it selects **active** questions matching the exam's subject/grade, the row's topic, optional lesson, difficulty, and type, restricted to `created_by = exam author OR is_public = 1`. It samples without replacement across rows and fails with a Vietnamese `400` describing the shortage. The picked list becomes the **base version**: an `exam_versions` row with `version_code = 'GOC'`, each question scored `10 / N` (equal weights; per-type weights are not implemented).
- `POST /api/exams/{id}/swap` replaces one question already in the base version with another candidate from the same matrix row (matching topic/difficulty/type and lesson-null-or-equal), excluding questions already in the paper.
- `POST /api/exams/{id}/save` requires the base version to contain questions and sets `exams.status = 'ready'`. Draft-only endpoints refuse edits once saved.
- `GET /api/exams/{id}` returns the exam, matrix, and base-version question metadata; `GET /api/exams/{id}/export.docx` builds a Word paper with header lines (`supervising_authority`, `school_name`, title, subject · grade · duration, paper code `GOC`, question count), the questions/options, and an answer key section.

Legacy databases may contain a version row with code `A`; `base_version()` migrates it to `GOC` on first use.

#### Sessions (exam rooms)

`POST /api/sessions` requires a `ready` exam and **snapshots** the base paper into a new `exam_versions` row (`version_code = "S" + random hex`) with copied `exam_version_questions`; later edits to the base paper cannot affect existing rooms.

Session settings: name, optional room password (hashed), start/end time, `shuffle_questions`, `shuffle_options`, paper-code `prefix/length/variant_count`. Validation rejects end ≤ start, non-ASCII/alphanumeric prefixes, too many variants for the code length, and multiple variants without any shuffling.

The room gets a 16-hex-character `access_code`, a `join_url` (`http(s)://<detected LAN IP>:<port>/join?code=<code>`), and a server-generated QR data URL. A LAN IP is detected by opening a UDP socket toward `10.255.255.255` (no packets sent).

State machine:

```mermaid
stateDiagram-v2
    [*] --> scheduled
    scheduled --> ongoing: manual start / start_time reached
    scheduled --> cancelled
    ongoing --> completed: manual end / end_time reached
    ongoing --> cancelled
    completed --> [*]
```

`POST /api/sessions/{sid}/status` enforces these transitions. On `completed`, every `in_progress` student is finalized (graded) and remaining `registered` students are marked `absent`. Starting a session with no `start_time` stamps the current time.

Roster management: add students by explicit ids and/or a whole class (`POST /sessions/{sid}/students`), remove only before they start, import from a Word table (`/students/import`, two-phase preview/commit), and reset a student for a retake (`/students/{ssid}/reset` deletes their answers/results and returns them to `registered`).

#### Student exam-taking

- `POST /api/exam/join` → student access token + refresh cookie (see §4.3).
- `GET /api/exam/me` → `remaining_seconds`, `paper_code`, identity, exam title/subject, ordered `question_ids`, and previously saved `answers`.
- `GET /api/exam/questions/{n}` → one question only (never the whole paper, never the answer key), options, and media URLs. Ordering is deterministic per student:
  - Questions shuffled: sort by `sha256(session_student_id, question_id)`; with variants, by `sha256("variant", session_id, variant, question_id)` where `variant = (ssid - 1) % variant_count`.
  - Options shuffled for `multiple_choice` with the same scheme.
  - Paper code: `GOC` when unshuffled; otherwise a deterministic code from the variant settings (default: 3-digit number derived from `sha256("code", ssid)`).
- `PUT /api/exam/answers` upserts one answer after verifying the question belongs to the room's version and the answer format is valid (MC: a known option key; true/false: JSON object over A–D with boolean values; short answer ≤ 500 chars). Empty text deletes the saved answer.
- `POST /api/exam/submit` finalizes: sets `submitted_at`, marks `submitted`, and grades.
- `POST /api/exam/violations` records tab-hide/blur events sent by the student page. The **third** violation sets `disqualified` and removes any result.

The server is authoritative for time. `active_ctx` recomputes the deadline (`started_at + duration`, capped by session `end_time`) on every student request and finalizes automatically when it has passed.

#### Auto-submit loop

`auto_submit_loop()` in `python.py` runs every 5 seconds and:

1. Flips `scheduled → ongoing` rooms whose `start_time` has arrived.
2. Marks `registered` students of rooms whose `end_time` has passed as `absent`, and rooms `scheduled → completed` when their end time passed.
3. Auto-submits `in_progress` students whose personal deadline expired.
4. Marks `registered` students as `absent` when they are more than 15 minutes late, and completes `ongoing` rooms past `end_time`.

The loop only changes statuses; `ensure_graded` (called by monitor/export) grades any submitted student missing a `results` row.

#### Grading and results

`score_one` implements:

| Type | Rule |
| --- | --- |
| `multiple_choice` | Correct only if the selected option is marked `is_correct`; full question score or 0 |
| `true_false` | Per-idea comparison; 1/2/3/4 correct ideas → 10 % / 25 % / 50 % / 100 % of the question score (0 ideas → 0) |
| `short_answer` | Exact match against `question_accepted_answers` (`answer_text`), case-insensitive unless `is_case_sensitive = 1` |

`grade()` recomputes from scratch (idempotent), writes per-answer `is_correct/score`, and upserts the aggregate `results` row (total score, correct/incorrect/unanswered counts, timestamps).

`GET /api/sessions/{sid}/results.xlsx` returns a workbook with three sheets: score sheet (STT, student code, name, class, paper code, correct count, score, submit time, violations), score distribution in 1-point bins, and per-question correct rate.

### 4.8 Document import and formula conversion

The project deliberately avoids python-docx: `docx_import.py` reads and writes Word files directly through `zipfile` + `xml.etree.ElementTree`, with hard limits to keep hostile uploads in check.

#### Package and image safety

- `validate_package` rejects Office ZIPs with > 2,048 entries, > 50 MB uncompressed total, or any entry > 20 MB.
- `sanitize_image` checks magic bytes for PNG/JPEG/GIF/WebP, decodes with Pillow under a 20-megapixel cap, rejects > 100 frames, re-encodes (quality 90 for JPEG), and rejects output > 5 MB. Decompression-bomb warnings become errors.
- Uploaded images are named `secrets.token_hex(8) + ext`, so user file names never reach disk.

#### Reading `.docx` (`Doc`)

- Parses `word/_rels/document.xml.rels` and `word/document.xml`.
- `text(element)` walks the XML: `w:t` → text, `w:tab`/`w:br` preserved, `m:oMath` → **OMML → LaTeX** wrapped in `$...$`, `w:object/OLEObject` → reads the `Equation Native` stream and converts **MathType → LaTeX**, and drawings/VML images → sanitized media files written as `![](/media/<name>)` markers.
- Unsupported formulas raise an explicit Vietnamese error instead of being silently dropped.
- `rows()` uses only the **first table**, skips a header row whose first cell is `STT`, and expects `STT | Mã | Nội dung | Đáp án | Loại câu | Mức độ` (max 5,000 rows). Cell-level parse errors are captured per row for the preview.
- `parse_row()` maps kind codes (`TN`/blank → multiple choice, `ĐS`/`DS` → true/false, `ĐT`/`TLN` → short answer) and levels (`1–4` → `NB/TH/VD/VDC`), splits the stem/options by `A.`–`D.` (MC) or `a)`–`d)` (true/false) and parses the answer column (one key; `ĐS` flags; or `;`-separated accepted answers with dot/comma variants).
- Images are held in `pending_images` and written only by `save_images()` after a successful commit — preview imports do not leave orphan files.

#### Writing `.docx`

- `paragraphs_docx(blocks)` builds simple paragraphs (left/center, bold, sizes) used for the exam-paper export.
- `table_docx(headers, sample)` builds bordered table documents used for the roster and question templates.
- Both hand-assemble a minimal OOXML package (`pack_docx`): content types, package rels, document rels, and `word/document.xml` only — no styles part, so Word applies defaults.

#### Formula conversion

- `omml.py` converts Word Equation XML (`m:oMath`) to LaTeX: fractions/binomials, radicals, sub/superscripts, n-ary operators (∑, ∏, ∫, …), delimiters, equation arrays, matrices, functions (`lim`, `max`, …), limits, accents, and bars. Unsupported elements raise `ValueError`.
- `mathtype.py` first extracts the `Equation Native` stream from an OLE Compound File v3/v4 (`read_stream`), then parses MTEF v5 (`header`, `objects`, templates, piles, matrices, embellishments) into LaTeX using symbol/Greek/fence/big-operator/accent tables. Unsupported tags raise `Bad`.
- Conversion output is stored in the question text as `$...$` and rendered client-side by vendored KaTeX. The import is intentionally strict: if a formula cannot be converted, the row is reported as an error so the teacher can retype it as a Word Equation.

#### Cross-module use

| Consumer | Uses |
| --- | --- |
| `question_bank.py` | `Doc`/`rows`/`parse_row` for Word question import; `sanitize_image` for media uploads; `table_docx` for templates |
| `exam_routes.py` | `paragraphs_docx` for exam `.docx` export; `table_docx`/`table_rows` for roster templates and roster import |
| `omml.py` / `mathtype.py` | Called only from `docx_import.Doc.text()` |

## 5. Data model

### 5.1 Entity groups

| Group | Tables |
| --- | --- |
| Identity / access | `users`, `auth_refresh_sessions` |
| Catalogs | `subjects`, `grades`, `topics`, `lessons` |
| Classes / students | `classes`, `students` |
| Question bank | `questions`, `question_options`, `question_accepted_answers`, `question_media` |
| Exam definition | `exams`, `exam_matrices`, `exam_versions`, `exam_version_questions` |
| Exam execution | `exam_sessions`, `session_students`, `student_room_login_attempts`, `answers`, `results`, `exam_violations` |

### 5.2 ER overview

```mermaid
erDiagram
    users ||--o{ questions : "created_by"
    users ||--o{ exams : "created_by"
    users ||--o{ exam_sessions : "created_by"
    users ||--o{ classes : "created_by"

    subjects ||--o{ topics : ""
    grades ||--o{ topics : ""
    topics ||--o{ lessons : ""
    grades ||--o{ classes : ""
    classes ||--o{ students : ""

    subjects ||--o{ questions : ""
    grades ||--o{ questions : ""
    topics ||--o{ questions : ""
    lessons ||--o{ questions : "optional"

    questions ||--o{ question_options : ""
    questions ||--o{ question_accepted_answers : ""
    questions ||--o{ question_media : ""

    exams ||--o{ exam_matrices : ""
    exams ||--o{ exam_versions : ""
    exam_versions ||--o{ exam_version_questions : ""
    questions ||--o{ exam_version_questions : ""

    exams ||--o{ exam_sessions : ""
    exam_versions ||--o{ exam_sessions : "snapshot"
    exam_sessions ||--o{ session_students : ""
    students ||--o{ session_students : ""

    session_students ||--o{ answers : ""
    questions ||--o{ answers : ""
    session_students ||--o| results : ""
    session_students ||--o{ exam_violations : ""
    session_students ||--o{ student_room_login_attempts : ""
```

### 5.3 Invariants

- `exam_versions.version_code = 'GOC'` is the editable master paper; each room owns a separate `S…` snapshot.
- `session_students` snapshots student code, name, and class at registration time, so later roster edits do not rewrite history.
- One `answers` row per `(session_student_id, question_id)`; one `results` row per session student.
- Soft delete (`is_active = 0`) is exposed for subjects, grades, topics, lessons, and questions. Classes and students carry `is_active` but have no delete endpoint. Exams, sessions, answers, and results are never deleted except explicitly (student reset deletes answers/results; disqualification clears the result).
- Question visibility at generation time is `created_by = exam author OR is_public = 1`; `is_public` defaults to 0.
- All `*_at` / start/end times are UTC strings `"YYYY-MM-DD HH:MM:SS"`.

## 6. End-to-end flows

### 6.1 Staff authentication and session refresh

```mermaid
sequenceDiagram
    participant B as Browser
    participant API as FastAPI
    participant DB as SQLite
    B->>API: POST /api/login {username,password}
    API->>DB: users (check hash, lockout)
    API->>DB: INSERT auth_refresh_sessions (jti)
    API-->>B: access_token (JSON) + exam_refresh cookie
    B->>API: request with Authorization: Bearer <access>
    Note over B,API: access expires after 20 min
    B->>API: POST /api/auth/refresh (cookie)
    API->>DB: validate jti, rotate
    API-->>B: new access_token + rotated cookie
```

### 6.2 Building a paper

```mermaid
sequenceDiagram
    participant T as Teacher
    participant API as exam_routes
    participant DB as SQLite
    T->>API: POST /api/exams (title, subject, grade, duration, matrix[])
    API->>DB: exams + exam_matrices
    T->>API: POST /api/exams/{id}/generate
    API->>DB: SELECT candidates per matrix row (active, owned/public)
    API->>DB: INSERT exam_versions 'GOC' + exam_version_questions (score 10/N)
    API-->>T: preview (exam, matrix, questions)
    T->>API: POST /api/exams/{id}/swap (optional)
    T->>API: POST /api/exams/{id}/save
    API->>DB: exams.status = 'ready'
```

### 6.3 Room lifecycle and student flow

```mermaid
sequenceDiagram
    participant S as Student browser
    participant T as Teacher
    participant API as FastAPI
    participant DB as SQLite
    T->>API: POST /api/sessions (exam_id, times, shuffles, variants)
    API->>DB: exam_versions 'S…' snapshot + exam_sessions + access_code
    API-->>T: access_code, join_url, QR
    T->>API: POST /api/sessions/{sid}/status {ongoing}
    S->>API: POST /api/exam/join {access_code, student_code, password?}
    API->>DB: validate roster, password attempts, start time
    API->>DB: session_students.status='in_progress', started_at=now
    API-->>S: ss token + refresh cookie
    S->>API: GET /api/exam/me
    API-->>S: remaining_seconds, question_ids, saved answers
    S->>API: GET /api/exam/questions/1..N (parallel)
    API-->>S: each question + shuffled options + media (never the answer key)
    loop while taking the exam
        S->>API: PUT /api/exam/answers (on change; text debounced)
    end
    S->>API: POST /api/exam/submit
    API->>DB: status='submitted', grade(), results
```

### 6.4 Time enforcement

- The client shows a countdown from `remaining_seconds`, but every student request is revalidated server-side.
- `auto_submit_loop` performs periodic housekeeping (see §4.7).
- Late entry (more than 15 minutes after room start) is refused and recorded as `absent`.

## 7. Frontend architecture

No build step, no framework, no bundler, no ES modules: every file is a classic script and the backend serves the `frontend/` directory statically.

### 7.1 Two delivery modes

1. **Standalone pages** — `home.html`, `teacher-login.html`, `student-join.html`, `join/index.html` (+ `redirect.js`). Each loads only the scripts it needs (`auth-pages.js` for the auth pages; no `app.js`).
2. **Teacher SPA pages** — every teacher page is simultaneously a standalone document and a **template fragment** for the shell:
   - `index.html` is the SPA entry after teacher login; `app.js` fetches `teacher-layout.html` (sidebar, topbar, `{{BODY}}`) and the requested page template, then injects the markup into `#app`.
   - Page selection order: `body[data-page]` → `?screen=` → `sessionStorage.appLastPage` → `home`.
   - `render()` in `app.js` enforces redirects: `home` → `/`; `login` → `/teacher-login.html`; `join` → `/student-join.html` (preserves `?code=`); teacher pages require a teacher token; `exam` requires a student token; `users` is admin-only.
   - Each teacher page carries `body[data-page]`, `#app`, `#toast`, `#modal`, and a `<template id="pageTemplate">` (or `#examPageTemplate` for the exam builder) so it renders correctly both through the SPA and when opened directly.

Page/template map (`ensurePageTemplate`): `dashboard → tong-quan.html`, `questions → ngan-hang-cau-hoi.html`, `createExam → tao-de.html`, `exams → de-da-tao.html`, `shuffle → tron-de.html`, `rooms → phong-thi.html`, `classes → lop-hoc.html`, `users → tai-khoan-giao-vien.html`, `exam → lam-bai.html`.

### 7.2 Scripts and load-order overrides

| File | Role |
| --- | --- |
| `app.js` | Global `state`, `$`/`esc` helpers, KaTeX text rendering, API layer (`api`, `authorizedFetch`, single-flight refresh, `downloadFile`), template engine, SPA router, event delegation, teacher page builders, legacy exam functions |
| `exam-ui.js` | Active student exam UI. Loaded after `app.js` and **overrides** `window.startExam`, `window.examPage`, `window.saveCurrentAnswer` |
| `room-config.js` | Loaded after `app.js`; **overrides** `window.roomForm` with saved room presets (`localStorage.examRoomConfigs`) and extra validation |
| `auth-pages.js` | Standalone login/join controller for `teacher-login.html` and `student-join.html`; does not use `app.js` |

The overrides are load-order dependent: `lam-bai.html` loads `app.js` → `exam-ui.js` → `room-config.js`, and boot calls `window.startExam()`. `app.js` still exports `startTimer` and `submitExam`, which remain the active timer/submit implementations. Treat the old `startExam`/exam-page code inside `app.js` as legacy.

### 7.3 Client state and storage

| Storage | Key | Contents |
| --- | --- | --- |
| localStorage | `examBase` | Backend origin (server-address field) |
| localStorage | `examRoomConfigs` | Saved room presets |
| sessionStorage | `examToken`, `examUser` | Teacher access JWT and profile |
| sessionStorage | `studentToken` | Student access JWT |
| sessionStorage | `appLastPage` | SPA resume page |
| sessionStorage | `examReloadIntentUntil` | 5-second reload guard during an exam |
| sessionStorage | `examFlags:<jwt sub>` | Flagged questions per student |

### 7.4 API access and token refresh

- `state.base` comes from `localStorage.examBase` or `location.origin`; all requests are `state.base + /api/...`.
- `authorizedFetch` attaches `Authorization: Bearer <token>` and `credentials: "include"` so the httpOnly refresh cookie is sent.
- On `401` it calls `POST /api/auth/refresh` once (single-flight across concurrent calls), retries the original request once, and on failure clears the relevant token and redirects to login/join.
- `downloadFile` reuses `authorizedFetch` for `.docx`/`.xlsx` exports and derives the filename from `Content-Disposition`.
- Login and join are standalone `fetch` calls in `auth-pages.js`; only join sets `credentials: "include"` explicitly (same-origin login still works through browser defaults).

### 7.5 Teacher flows

- **Catalog** loads subjects/grades at boot; questions/topics/lessons cascade through `GET /api/topics?subject_id&grade_id` and `GET /api/lessons?topic_id`. Inline creation of subjects/topics/lessons uses `prompt()` + POST and updates the DOM in place.
- **Question bank** (`ngan-hang-cau-hoi.html`): filters + search (250 ms debounce) call `GET /api/questions?...&limit=100`; the editor uploads each image via `POST /api/questions/media` (one request per file, 5 MB each, max 20 media), then `POST`/`PUT /api/questions`. Row actions call `PATCH /api/questions/{id}/visibility` and `PATCH /api/questions/{id}/active`. Word import uses a two-phase preview/commit flow.
- **Exam builder** (`tao-de.html`): info + matrix rows → `POST /api/exams` → `POST /api/exams/{id}/generate` → `POST /api/exams/{id}/save` → preview/export. The frontend does not call `/swap`.
- **Shuffle page** (`tron-de.html`): there is no shuffle API; it stores `{shuffle_questions, shuffle_options, paper_code_prefix, paper_code_length, paper_variant_count}` in `state.shuffle` and pre-fills the room form. The config is submitted with `POST /api/sessions`.
- **Rooms** (`phong-thi.html` + `room-config.js`): create room, show access code/join URL/QR, start/finish room, manage roster, import a Word roster (preview then commit), set password, download results. The form converts `datetime-local` to UTC by subtracting **7 hours** (hardcoded UTC+7).
- **Classes/accounts**: list + create only (`GET/POST /api/classes`, `GET/POST /api/users`); no edit/delete UI.
- Endpoints that exist but have **no frontend caller**: question stats, exam swap, room monitor, student reset, individual student add/remove, DELETE endpoints.

### 7.6 Student flow

1. `/student-join.html` (from the home page or `/join?code=` redirect) posts `/api/exam/join`, stores `studentToken`, and redirects to `/lam-bai.html`.
2. `exam-ui.js` boot calls `window.startExam()`: `GET /api/exam/me`, then **all** question positions `GET /api/exam/questions/1..N` in parallel, then renders every question card at once (scroll-based navigation, no paging).
3. Autosave: radio changes save immediately; textarea input is debounced 400 ms; each save is `PUT /api/exam/answers`. The progress bar and navigation “answered” marks follow `state.answers`.
4. The countdown starts from `remaining_seconds` and is **client-side only** (no periodic sync); at zero it calls `submitExam(true)` without confirmation. Manual submit confirms, saves all answers, posts `/api/exam/submit`, logs out, clears the student token, and returns home.
5. Reload guard: F5/Ctrl+R saves all answers, sets a 5-second reload intent, then reloads. Resuming is allowed while that intent is valid; other navigation/reloads are allowed only if the session is still `in_progress`.
6. Anti-cheat: `visibilitychange`/`pagehide` post `/api/exam/violations` with `keepalive`; the response drives warning dialogs, and the third violation triggers a disqualification modal and clears the student token.
7. The UI never receives correct answers while taking the exam; the read-only public question view (teacher side) does show them when `can_manage` is false.

### 7.7 Math and media rendering

- KaTeX is vendored (`/vendor/katex/katex.min.{css,js}`, fonts in `/fonts/KaTeX/`). `questionTextHtml` splits on `$...$` (single-dollar inline only, no `$$` blocks) and calls `katex.renderToString(..., {throwOnError:false})`; on failure it shows escaped text.
- Inline images are written as Markdown-style `![](/media/<16-hex>.<ext>)` and rewritten to `<img class="question-inline-image" src="<base>/media/...">`.
- Uploaded question media is shown separately from the text in the editor and exam UI. The editor is a plain textarea — there is no WYSIWYG or live math preview.

### 7.8 Frontend conventions and gotchas

- Templates use `{{PLACEHOLDER}}` replaced with `replaceAll` **without escaping**; escape user data with `esc()` before filling.
- No inline `onclick`: interactions use `data-page` / `data-action` and delegated listeners on `#app`/`#modal`. `exam-ui.js` additionally uses a capture-phase document listener for flag/jump actions, and `room-config.js` uses capture-phase submit/change listeners. This ordering is load-bearing.
- Cache-busting query strings are hand-maintained on scripts and fetched templates (`?v=2026...`); keep them aligned when changing assets.
- `fmtDate` treats timezone-less DB timestamps as UTC and displays `Asia/Bangkok`; the room form converts local `datetime-local` assuming UTC+7 (no DST handling).
- Error messages are routed to the first existing `#examError`/`#roomError`/`#formError`/`#passwordError`/`#classError`/`#userError`/`#loginError`/`#joinError`/`#importError`, else `toast()` (no toast element on home/login/join).
- The room roster modal does not refresh automatically after a roster import; the password hint is updated locally.

## 8. Operations

- **Install (Windows):** `setup.bat` creates `.venv`, installs locked dependencies, creates `database/data.db` from `database/schema.sql`, writes `backend/.env` with a random `EXAM_JWT_SECRET`, and runs the interactive admin bootstrap.
- **Run:** `chay-server.bat` starts `uvicorn python:app` on `0.0.0.0:8000`; clients use `http://<LAN-IP>:8000/`. Allow port 8000 on the Private Windows firewall profile.
- **Data and secrets:** back up `database/data.db` (while the server is stopped) and `backend/storage/question_media/`. Never commit `data.db` or `backend/.env`.
- **Admin management:** the UI has no self-registration. Use `backend/create_admin.py` (or the copy-paste script in `tao_tk_admin.txt`) for admin accounts; admins create teacher accounts via the UI.
- **Security posture:** HTTP only on a trusted LAN; strict CSP; JWT secret required; rate limits and login lockouts are in-memory and reset on restart.

## 9. Conventions and extension guide

### Adding endpoints

- **Staff endpoint:** register on the `teacher` router in `exam_routes.py`. It inherits `get_current_user` and `require_resource_owner`. If the route uses a different ownership path parameter, extend `require_resource_owner` accordingly.
- **Student endpoint:** register on `router` and depend on `current_student`; call `active_ctx(c, ssid)` to enforce active session + deadline.
- **Admin-only endpoint:** use `dependencies=[Depends(require_admin)]` on `app` in `python.py`.

### Database changes

1. Edit `database/schema.sql` (fresh installs).
2. Add an idempotent `ensure_*` migration and call it from `lifespan` (existing installs).
3. Update `docs/data_dictionary.md` and `database/schema_mysql.sql` if the MySQL port should stay in sync.

### Question types / grading changes

Changing question types or scoring requires coordinated edits in: schema `CHECK` constraints, `validate_question_data`, `question_bank.py` create/update, `score_one`, `check_answer`, the student page renderer (`exam-ui.js`), and the teacher editor (`app.js`). Treat it as an end-to-end feature.

### Code style

- Parameterized SQL only; reuse `P.get_db()` or `with db() as c:` (auto commit/rollback).
- Vietnamese user-facing messages.
- UTC timestamps via `P.get_utc_time()`.
- No new runtime dependencies without updating both `requirements.txt` and `requirements-lock.txt` (setup uses the lock file).

## 10. Known limitations and technical debt

- **No test suite, linter, or formatter.** Verification is manual.
- **No migration framework** — schema evolution relies on hand-written `ensure_*` functions.
- **Single-process, SQLite.** Fine for a classroom LAN; not designed for horizontal scale or concurrent heavy writes.
- **In-memory rate limits** reset on restart; per-IP buckets can over- or under-count behind NAT.
- **HTTP only.** Credentials and tokens travel in clear text on the LAN; use only a trusted network.
- **Scoring is equal per question** (`10/N`); no per-type or per-difficulty weights.
- **Classes/students have no delete/update-student endpoints** (only class update); management is intentionally minimal.
- **Question edits are refused only for `ongoing`/`completed` rooms.** Sessions snapshot question **ids**, not content, so editing a question still used by a `scheduled` room changes that room's paper and answer key before it starts.
- **Uploaded question media is not garbage-collected** when questions or media rows are removed.
- **MySQL schema is not wired into the app**; the runtime is SQLite-only.
- **The frontend has no build, lint, or test layer**; script load order and global overrides are load-bearing conventions.
- **Dead/legacy code lives in `app.js`** (old paged exam UI, login/join handlers, `serverPreset` logic) and is superseded at runtime by `exam-ui.js`/`room-config.js`/`auth-pages.js`. Remove with care: `startTimer` and `submitExam` in `app.js` are still active.
- **The exam countdown is client-side** with no time sync after `remaining_seconds`; the server enforces the deadline on every request, so a tampered clock cannot extend time, but the displayed time can drift on long exams.
- **All question positions are fetched upfront** when the exam starts (in parallel), which is fast on a LAN but gives a student who inspects network traffic the full question list (never the answer key).
- **Room creation assumes UTC+7** on the client when converting `datetime-local` to UTC; sessions created through the API directly use the server timezone for naive datetimes.
- **The design docs on the `baseline` branch describe features not implemented** (e.g. per-device login locking); treat source code as the source of truth.

# API Reference — LanExam

All endpoints are served by the single FastAPI app in `backend/python.py`. Base URL: `http://<server-ip>:8000`.

- **Content type:** JSON request/response unless noted (uploads are `multipart/form-data`; exports are binary downloads).
- **Authentication:** `Authorization: Bearer <access_token>` for staff endpoints. Student exam endpoints use a different token (see below).
- **Errors:** FastAPI-style `{"detail": "..."}` with Vietnamese messages. `detail` is occasionally an object (e.g. roster import errors).
- **OpenAPI/Swagger is disabled** at runtime; this document is the reference.

### Roles used in this document

| Label | Meaning |
| --- | --- |
| **Public** | No token required |
| **Staff** | Any authenticated teacher or admin (access token from `POST /api/login`) |
| **Admin** | Staff whose role is `admin` |
| **Owner** | Staff who created the resource (admin bypasses). Enforced by `require_resource_owner` for `{exam_id}` / `{sid}` paths |
| **Student** | Exam token issued by `POST /api/exam/join` (`sub = "ss:<session_student_id>"`) |

### Authentication model

- Access token: HS256 JWT, 20 minutes, returned in the login/refresh JSON body.
- Refresh token: 7 days, httpOnly cookie `exam_refresh`, scoped to `/api/auth`, rotated on every refresh and stored server-side in `auth_refresh_sessions`.
- `GET /api/users/{id}`, catalogs, classes, and students all require a staff token.
- Student tokens only work on `/api/exam/me`, `/api/exam/questions/{n}`, `/api/exam/answers`, `/api/exam/submit`, and `/api/exam/violations`.

---

## 1. Authentication

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/login` | Public | Verify username/password; returns access token and sets refresh cookie. Body `{username, password}`. `401` wrong credentials, `403` account disabled, `423` locked after 5 failures (15 min). Rate-limited 10/min/IP. |
| `POST` | `/api/auth/refresh` | Refresh cookie | Rotate the refresh session and return a new access token: `{access_token, token_type}`. `401` if missing/expired/revoked or (for students) the attempt is no longer active. |
| `POST` | `/api/auth/logout` | Refresh cookie (optional) | `204`. Revokes the refresh session and clears the cookie. |

**Login response**

```json
{
  "status": "ok",
  "message": "Đăng nhập thành công",
  "access_token": "<jwt>",
  "token_type": "bearer",
  "user": {"user_id": 1, "username": "admin", "full_name": "Quản trị viên", "role": "admin"}
}
```

---

## 2. Users and diagnostics (admin)

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/users` | Admin | `{status, count, users[]}` — all accounts. |
| `GET` | `/api/users/{user_id}` | Admin or self | `{status, user}`. |
| `POST` | `/api/users` | Admin | Create a **teacher** only. Body `{username (3–50), password (8–128), full_name (1–100), role="teacher"}`. `409` duplicate. Rate-limited 5/min/IP. |
| `GET` | `/api/db-check` | Admin | Returns database path and table list (operational check). |

---

## 3. Catalogs — subjects, grades, topics, lessons

All require **Staff**. Deletions are soft (`is_active = 0`). Responses of list endpoints are `{count, <entity>: [...]}`; detail endpoints return the bare row.

### Subjects

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/subjects` | List all subjects |
| `GET` | `/api/subjects/{subject_id}` | Detail; `404` if missing |
| `POST` | `/api/subjects` | `201`; body `{subject_name}`; `409` duplicate name |
| `PUT` | `/api/subjects/{subject_id}` | Body `{subject_name}` |
| `DELETE` | `/api/subjects/{subject_id}` | Soft delete; `400` if already inactive |

### Grades

Grades are fixed to **10, 11, 12** (seeded at startup). There is intentionally no create endpoint.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/grades` | List |
| `GET` | `/api/grades/{grade_id}` | Detail |
| `POST` | `/api/grades` | Always `409` — "Danh sách khối được cố định là 10, 11, 12" |
| `PUT` | `/api/grades/{grade_id}` | Body `{grade_name}`; `409` duplicate |
| `DELETE` | `/api/grades/{grade_id}` | Soft delete |

### Topics

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/topics?subject_id=&grade_id=` | Optional filters |
| `GET` | `/api/topics/{topic_id}` | Detail |
| `POST` | `/api/topics` | `201`; body `{subject_id, grade_id, topic_name}`; validates active subject/grade; `409` duplicate per (subject, grade) |
| `PUT` | `/api/topics/{topic_id}` | Same body |
| `DELETE` | `/api/topics/{topic_id}` | Soft delete |

### Lessons

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/lessons?topic_id=` | Optional filter |
| `GET` | `/api/lessons/{lesson_id}` | Detail |
| `POST` | `/api/lessons` | `201`; body `{topic_id, lesson_name, lesson_order ≥ 1}`; unique name and order per topic |
| `PUT` | `/api/lessons/{lesson_id}` | Same body |
| `DELETE` | `/api/lessons/{lesson_id}` | Soft delete |

---

## 4. Classes and students

Classes/students are **owned by the teacher who created them** (`classes.created_by`). Non-admin staff only see and operate on their own classes/students; admin sees all. There is no delete endpoint for classes or students, and no student update endpoint.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/classes?grade_id=` | Staff | List visible classes |
| `GET` | `/api/classes/{class_id}` | Staff | Detail (ownership enforced) |
| `PUT` | `/api/classes/{class_id}` | Staff | Body `{class_name, grade_id, school_year?}` |
| `POST` | `/api/classes` | Staff | `201`; body `{class_name (1–50), grade_id, school_year?}`; `{class_id}`; `409` duplicate (name, year) or invalid grade |
| `GET` | `/api/students` | Staff | List students in visible classes |
| `GET` | `/api/students/{student_id}` | Staff | Detail |
| `POST` | `/api/students` | Staff | `201`; body `{student_code (1–50), full_name (1–100), date_of_birth? (YYYY-MM-DD), class_id}`; `{student_id}`; class must be owned |

---

## 5. Question bank

All endpoints require **Staff** (router-level dependency). Non-admin teachers can **read** their own questions plus questions marked `is_public`; **write** operations require ownership (admin bypasses). Lists and generation use the same visibility rule.

### Question payload (`QuestionIn`)

```json
{
  "subject_id": 1,
  "grade_id": 1,
  "topic_id": 3,
  "lesson_id": null,
  "question_type": "multiple_choice",
  "difficulty": "NB",
  "question_text": "Nội dung (hỗ trợ $công thức$ KaTeX)",
  "explanation": null,
  "is_active": true,
  "is_public": false,
  "options": [
    {"option_key": "A", "option_text": "...", "is_correct": false, "sort_order": 1},
    {"option_key": "B", "option_text": "...", "is_correct": true,  "sort_order": 2}
  ],
  "accepted_answers": [],
  "media": [
    {"media_type": "image", "file_path": "<tên-file-đã-upload>", "sort_order": 1}
  ]
}
```

Validation (shared with exam generation):

- `multiple_choice`: ≥ 2 options, exactly one `is_correct`; `accepted_answers` must be empty.
- `true_false`: exactly four options keyed `A`, `B`, `C`, `D`; each is a statement with `is_correct` = Đ/S; `accepted_answers` must be empty.
- `short_answer`: no options; ≥ 1 accepted answer; `answer_text ≤ 255`, `is_case_sensitive` optional.
- `question_text` 1–20,000 chars; `options` ≤ 4; `accepted_answers` ≤ 100; `media` ≤ 20. Topic must belong to the chosen subject/grade; lesson (if given) must belong to the topic; every media `file_path` must be an already-uploaded file name.

### Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/questions/stats?subject_id=&grade_id=` | Counts of **active** visible questions grouped by `topic_id, lesson_id, difficulty, question_type`. Returns `{stats: [...]}` — used to size exam matrices. |
| `GET` | `/api/questions` | Filters: `subject_id`, `grade_id`, `topic_id`, `lesson_id`, `difficulty`, `question_type`, `is_active` (0/1), `q` (text search ≤ 200), `limit` (default 50, clamped 1–200), `offset`. Returns `{total, questions[]}` (newest first) with a `can_manage` flag and without `created_by`. |
| `GET` | `/api/questions/{question_id}` | Full detail for teachers (includes correct answers): `{question, can_manage, used_in_exam, media[], options[], accepted_answers[]}`. `404` if not visible. |
| `POST` | `/api/questions` | `201`; body `QuestionIn`; returns `{question_id}`; `400` invalid refs/answers, `409` constraint conflict. |
| `PUT` | `/api/questions/{question_id}` | Full replace of the question and its options/answers/media. `403` if not owner; `409` if the question is used in an `ongoing`/`completed` room (only deactivation is allowed); `404` if missing. |
| `PATCH` | `/api/questions/{question_id}/visibility` | Body `{is_public: bool}`. Owner/admin only. |
| `PATCH` | `/api/questions/{question_id}/active` | Body `{is_active: bool}`. Owner/admin only. |
| `DELETE` | `/api/questions/{question_id}` | Owner/admin only. If the question was never used in any exam it is **hard-deleted** (`{deleted: true}`); otherwise it is only deactivated (`{deleted: false, deactivated: true}`) to keep old papers/results intact. |
| `POST` | `/api/questions/media` | `201`; multipart image (`png/jpg/jpeg/gif/webp`, ≤ 5 MB; server sanitizes it). Returns `{file_path, image_url}`; pass `file_path` in `QuestionIn.media`. Rate-limited 6/min/IP. |
| `POST` | `/api/questions/import` | Multipart `.docx` or `.xlsx` (≤ 10 MB; max 5,000 questions). Query: `subject_id, grade_id, topic_id, lesson_id?, is_public?, commit`. `commit=false` previews `{count, error_count, rows[]}`; `commit=true` writes only when there are no errors and returns `{status, imported}`. Rate-limited 6/min/IP. |
| `GET` | `/api/templates/questions.xlsx` | Staff. Excel template: `Loại (TN/DS/TLN) \| Độ khó \| Nội dung \| A \| B \| C \| D \| Đáp án \| Giải thích`. |
| `GET` | `/api/templates/questions.docx` | Staff. Generated Word table template: `STT \| Mã \| Nội dung \| Đáp án \| Loại câu \| Mức độ`. |
| `GET` | `/api/templates/questions-{tn\|ds\|tln}.docx` | Staff. Serves `backend/templates/Loai_TN.docx`, `Loai_DS.docx`, or `Loai_TLN.docx`; `404` when the file has not been placed there. |

**Import formats**

- **Excel** (`Row → question`): columns `Loại (TN/DS/TLN)`, `Độ khó (NB/TH/VD/VDC)`, `Nội dung`, `A`, `B`, `C`, `D`, `Đáp án`, `Giải thích`. For TN/DS the answer column lists correct option keys (`B` or `A,B,D`); for TLN it lists accepted answers separated by `;`.
- **Word**: rows follow the downloadable template; `docx_import` extracts the stem/options/answers and can pull embedded images and MathType/OMML formulas (see §4.8 of the architecture doc).

---

## 6. Exams (papers)

All require **Staff**; paths containing `{exam_id}` additionally require **Owner** (admin bypass). Endpoints that modify the paper require `exams.status = 'draft'`.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/exams` | `201`; body: `{title (1–255), supervising_authority?, school_name?, subject_id, grade_id, duration_minutes > 0, matrix: [{topic_id, lesson_id?, difficulty: NB\|TH\|VD\|VDC, question_type: multiple_choice\|true_false\|short_answer, question_count 1–200}]}` (1–50 rows). Returns `{exam_id}`. |
| `GET` | `/api/exams` | List exams (teachers: own; admin: all), newest first. |
| `GET` | `/api/exams/{exam_id}` | Preview: `{exam, matrix, questions}` where `questions` are base-version rows (order, score, id, type, difficulty, topic, lesson, text). |
| `POST` | `/api/exams/{exam_id}/generate` | Sample questions per matrix row into base version `GOC` (equal score `10/N`). `400` with a shortage message if a row cannot be filled. Returns the preview. Rate-limited 10/min/IP. |
| `POST` | `/api/exams/{exam_id}/swap` | Body `{question_id}`; replace one question in the base paper with another from the same matrix row. `409` if no alternative remains. Rate-limited. |
| `POST` | `/api/exams/{exam_id}/save` | Freeze the paper (`status = 'ready'`). `400` if not generated. |
| `GET` | `/api/exams/{exam_id}/export.docx` | Download the base paper + answer key as `.docx` (`de_goc_<id>.docx`). |

---

## 7. Exam sessions (rooms)

All require **Staff**; `{sid}` paths require **Owner**. Creating a room requires the exam to be `ready` and its base version to contain questions. The room snapshots the paper at creation.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/sessions` | `201`. Body: `{exam_id, session_name (1–100), start_time?, end_time?, password? (8–128), shuffle_questions=true, shuffle_options=true, paper_code_prefix?, paper_code_length 1–8 (default 3), paper_variant_count 1–100 (default 1)}`. Returns `{session_id, access_code, join_url, qr_data_url}`. |
| `GET` | `/api/sessions` | List visible rooms (id, exam, name, access code, times, status). |
| `GET` | `/api/sessions/{sid}` | Room detail + `has_password`, `join_url`, `qr_data_url` (never the hash). |
| `PUT` | `/api/sessions/{sid}/password` | Set/replace the room password (also clears student lockout counters). |
| `POST` | `/api/sessions/{sid}/status` | Body `{status: "ongoing" \| "completed" \| "cancelled"}`. Allowed transitions: `scheduled → ongoing \| cancelled`, `ongoing → completed \| cancelled`. Completing finalizes in-progress students and marks remaining registered students absent. |
| `POST` | `/api/sessions/{sid}/students` | Body `{student_ids: [], class_id?}`; adds explicit students and/or a whole class. Idempotent per room. |
| `DELETE` | `/api/sessions/{sid}/students/{ssid}` | Remove a student **only while `registered`**; `409` otherwise. |
| `POST` | `/api/sessions/{sid}/students/import?commit=false` | Multipart `.docx` roster (≤ 5 MB, ≤ 1,000 students). Header row must be `STT \| Mã học sinh / SBD \| Họ và tên \| Lớp \| Ngày sinh`; preview returns per-row errors. |
| `POST` | `/api/sessions/{sid}/students/import?commit=true` | Commit the roster when there are no errors: creates missing students and adds everyone to the room; `409` if a code belongs to another teacher. |
| `GET` | `/api/sessions/{sid}/monitor` | Live counts (total, not joined, in progress, submitted), per-student status/score/answered/violations, and absent names. Also grades any missing results. |
| `GET` | `/api/sessions/{sid}/students` | Simple roster with snapshots and status. |
| `POST` | `/api/sessions/{sid}/students/{ssid}/reset` | Retake: reset to `registered`, clear timestamps, delete answers and result. |
| `GET` | `/api/sessions/{sid}/results.xlsx` | Excel export: score sheet, score distribution, per-question statistics. |

**Session creation response**

```json
{
  "session_id": 12,
  "access_code": "A1B2C3D4E5F60718",
  "join_url": "http://192.168.1.10:8000/join?code=A1B2C3D4E5F60718",
  "qr_data_url": "data:image/png;base64,..."
}
```

---

## 8. Student exam-taking

These endpoints use the **Student** token from `POST /api/exam/join`. Every call validates an active session (`in_progress` + room `ongoing` + deadline not passed); an expired student is auto-submitted before the error is returned. The student page fetches `GET /api/exam/questions/1..N` in parallel when the exam starts and then renders all questions at once.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/exam/join` | **Public** (rate-limited 120/min/IP). Body `{access_code, student_code, password?}`. Checks room open/time window, roster, 15-minute join cutoff, and room password (5 failures → 15-minute lockout per student). First join sets `in_progress` + `started_at`; rejoin allowed while in progress. Returns `{access_token, token_type, full_name, class_name, student_code}` and sets a refresh cookie. |
| `GET` | `/api/exam/me` | `{remaining_seconds, paper_code, student_code, full_name, class_name, exam_title, subject_name, question_ids[], answers{question_id: text}}` — used to resume after F5. |
| `GET` | `/api/exam/questions/{n}` | One-based question position. Returns `{number, total, question{question_id, question_type, question_text}, options[{option_key, option_text}], media[{media_id, media_type, file_path, image_url}]}`. Never includes correct answers; options are deterministically shuffled per student. |
| `PUT` | `/api/exam/answers` | Body `{question_id, answer_text}`. Upsert; empty text deletes the answer. Format: MC = option key (e.g. `"B"`); true/false = JSON object over A–D with booleans (e.g. `{"A": true, "B": false, "C": true, "D": false}`); short answer ≤ 500 characters. |
| `POST` | `/api/exam/submit` | Finalize and grade. `409` if already submitted. |
| `POST` | `/api/exam/violations` | Body `{violation_type (1–50), description? (≤ 300)}`. The third violation sets `disqualified` and clears the result. |

---

## 9. Templates, exports, and static files

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/templates/students.docx` | Public | Sample roster table (STT, Mã học sinh / SBD, Họ và tên, Lớp, Ngày sinh). |
| `GET` | `/api/templates/questions.xlsx` | *See §5* | Question import template (Excel). |
| `GET` | `/api/templates/questions.docx` | *See §5* | Question import template (Word). |
| `GET` | `/api/templates/questions-{kind}.docx` | *See §5* | Per-type Word templates. |
| `GET` | `/` | Public | `frontend/home.html` (no-store). |
| `GET` | `/<frontend file>` | Public | Any file under `frontend/` (static mount at `/`). `/join` serves `frontend/join/index.html`, which redirects to `/student-join.html` preserving `?code=`. |
| `GET` | `/ui/<frontend file>` | Public | Legacy alias for the same frontend mount. |
| `GET` | `/media/<file_path>` | Public | Uploaded question media (`backend/storage/question_media`). |

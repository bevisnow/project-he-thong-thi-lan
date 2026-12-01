# Kiến trúc ứng dụng desktop LanExam (Electron)

> Tài liệu này giải thích kiến trúc của **LanExam Desktop** — ứng dụng Electron bọc máy chủ LanExam hiện có. Tài liệu kỹ thuật tiếng Anh của hệ thống nền nằm ở [`architecture.md`](architecture.md), API ở [`api-reference.md`](api-reference.md).

## 1. Mục tiêu và phạm vi

Ứng dụng desktop cho phép giáo viên/quản trị viên mở hệ thống thi bằng một cửa sổ native thay vì phải mở terminal, chạy `uvicorn` rồi gõ địa chỉ trên trình duyệt.

Nguyên tắc thiết kế:

- **Không sửa backend/frontend hiện có.** Electron chỉ đóng vai trò “vỏ”: khởi động máy chủ Python, chờ máy chủ sẵn sàng, rồi hiển thị giao diện web do chính backend phục vụ.
- **Vẫn là hệ thống thi LAN.** Máy chủ lắng nghe `0.0.0.0` (mặc định) để giáo viên/học sinh trên máy khác truy cập bằng `http://<IP-máy-chủ>:<cổng>/`, đúng như mô hình triển khai cũ.
- **Dùng `BrowserWindow.loadURL` thay vì thẻ `<webview>`.** Electron khuyến nghị không dùng `<webview>` (bị hạn chế, dễ lỗi bảo mật); `BrowserWindow` là cách chính thức để nhúng nội dung web và cho trải nghiệm tương đương.
- **Mọi file mới.** Ứng dụng nằm trong `desktop/`; backend/frontend/tài liệu cũ giữ nguyên.

## 2. Sơ đồ tổng quan

```mermaid
flowchart LR
    subgraph Desktop["LanExam Desktop (Electron)"]
        M["main.js\n(vòng đời, cửa sổ, IPC)"]
        R["src/runtime.js\n(đường dẫn, DB, .env, admin)"]
        S["src/server.js\n(spawn/dừng, cổng, chờ sẵn sàng)"]
        W["BrowserWindow\n(loadURL)"]
        P["preload.js\n(contextBridge tối thiểu)"]
        M --> R
        M --> S
        M --> W
        W --> P
    end

    S -->|spawn: python -m uvicorn python:app| B["FastAPI\nbackend/python.py"]
    B --> DB[(database/data.db\nSQLite)]
    B --> MEDIA[(backend/storage/\nquestion_media)]
    B -->|static: /, /ui, /media| F["frontend/"]
    W -->|HTTP 127.0.0.1:port| B

    subgraph LAN["Máy khác trong LAN"]
        T["Trình duyệt giáo viên"]
        H["Trình duyệt học sinh"]
    end
    T -->|HTTP IP:port| B
    H -->|HTTP IP:port| B
```

Điểm quan trọng: **một máy chủ duy nhất** phục vụ cả cửa sổ desktop lẫn các máy khác trong LAN. Electron không tạo bản sao giao diện; nó mở đúng URL mà backend đang phục vụ.

## 3. Thành phần và trách nhiệm

| Thành phần | Trách nhiệm |
| --- | --- |
| `desktop/main.js` | Điểm vào của Electron: khóa một phiên bản, chuẩn bị runtime, khởi động/dừng máy chủ, tạo cửa sổ, menu tiếng Việt, IPC, chính sách bảo mật, xử lý lỗi |
| `desktop/src/server.js` | Chọn cổng trống, phân giải lệnh chạy máy chủ, spawn tiến trình, ghi log, chờ HTTP sẵn sàng, dừng cây tiến trình |
| `desktop/src/runtime.js` | Xác định thư mục mã nguồn, sao chép bản đóng gói vào `userData`, tìm Python, khởi tạo DB/`.env`, kiểm tra/tạo admin |
| `desktop/preload.js` | Cầu nối tối thiểu cho cửa sổ chính (`window.lanexamDesktop.getInfo()`) |
| `desktop/setup.html`, `setup.js`, `setup-preload.js` | Cửa sổ thiết lập tài khoản quản trị lần đầu (chạy local, IPC tới main) |
| `desktop/scripts/create_admin.py` | Kiểm tra/tạo admin trực tiếp trong SQLite; mật khẩu nhận qua stdin |
| `desktop/package.json` | Phụ thuộc, script chạy/kiểm tra/đóng gói, cấu hình electron-builder |
| `desktop/README.md` | Hướng dẫn chạy nhanh, biến môi trường, vị trí dữ liệu |

## 4. Luồng khởi động

```mermaid
sequenceDiagram
    participant U as Người dùng
    participant E as Electron main
    participant R as runtime.js
    participant S as server.js
    participant P as Python/FastAPI
    participant W as BrowserWindow

    U->>E: mở ứng dụng
    E->>E: requestSingleInstanceLock()
    E->>R: prepareRuntime()
    R->>R: xác định gốc (repo hoặc userData)
    R->>R: tìm Python (LANEXAM_PYTHON → .venv → resources → hệ thống)
    E->>R: ensureSetup()
    R->>P: init_database.py nếu chưa có data.db
    R->>R: tạo backend/.env (EXAM_JWT_SECRET) nếu thiếu
    alt LANEXAM_ATTACH_URL được đặt
        E->>S: waitForServer(url, 30s)
    else tự khởi động máy chủ
        E->>S: choosePort(8000, host)
        E->>S: startBackend()
        S->>P: uvicorn python:app --host --port (cwd=backend/)
        E->>S: waitForServer(http://127.0.0.1:port, 60s)
    end
    E->>R: hasAdmin() (bỏ qua ở chế độ attach)
    opt chưa có admin
        E->>W: mở setup.html (modal)
        U->>W: nhập tài khoản/mật khẩu
        W->>E: IPC desktop:create-admin
        E->>R: createAdmin() → Python helper
        R->>P: ghi users (Argon2)
        W->>E: đóng cửa sổ thiết lập
    end
    E->>W: createMainWindow() → loadURL(appUrl)
    W->>P: GET / (giao diện web)
```

Thứ tự này quan trọng: **máy chủ phải sẵn sàng trước khi tải URL**, nếu không Electron sẽ hiển thị lỗi kết nối. Hàm `waitForServer` gọi HTTP định kỳ (350 ms/lần) và nhận mã 2xx/3xx là thành công.

## 5. Vòng đời máy chủ

### 5.1 Chọn cổng

- Cổng ưu tiên: `LANEXAM_PORT` (mặc định `8000`).
- Thử lần lượt cổng đó và 19 cổng kế tiếp; nếu tất cả bận, để hệ điều hành cấp cổng trống.
- Cổng được dùng cho cả `uvicorn` lẫn URL hiển thị. URL chia sẻ/QR do backend sinh ra cũng dùng đúng cổng này nên máy khác trong LAN truy cập được.

### 5.2 Phân giải lệnh chạy

Thứ tự trong `src/server.js`:

1. `LANEXAM_SERVER_BIN` hoặc `resources/server/lanexam-server` → chạy máy chủ đóng gói sẵn.
2. Ngược lại dùng Python: `python -m uvicorn python:app --host <host> --port <port>` với thư mục làm việc `backend/` (bắt buộc vì backend dùng import trần `exam_routes`, `question_bank`).

Python được tìm theo thứ tự: `LANEXAM_PYTHON` → `.venv` trong thư mục ứng dụng → `resources/python` (nếu nhúng) → `python`/`python3` hệ thống.

### 5.3 Giám sát và dừng

- stdout/stderr của máy chủ được ghi vào `<userData>/logs/server.log` và in ra console (dev).
- 80 dòng log cuối được giữ lại để hiển thị khi máy chủ thoát sớm.
- Khi thoát ứng dụng (`before-quit`): main giữ lại sự kiện, dừng máy chủ rồi mới thoát.
  - Windows: `taskkill /pid <pid> /T /F` (dừng cả cây tiến trình).
  - Linux/macOS: tiến trình được spawn theo nhóm (`detached`), gửi `SIGTERM` cho cả nhóm; sau 5 giây gửi `SIGKILL`.
- Ứng dụng chỉ cho một phiên bản chạy (`requestSingleInstanceLock`), tránh hai máy chủ ghi cùng một SQLite.

## 6. Lần chạy đầu và tài khoản quản trị

`ensureSetup()` chuẩn bị hai thứ bắt buộc:

- `database/data.db`: nếu thiếu, chạy `backend/init_database.py` (đọc `database/schema.sql`).
- `backend/.env`: nếu thiếu, sinh `EXAM_JWT_SECRET` bằng `crypto.randomBytes(48)` và ghi với quyền `0600`.

Sau khi máy chủ chạy, `hasAdmin()` chạy helper Python ở chế độ `check` để xem có tài khoản `role='admin'`, `is_active=1` chưa. Nếu chưa có, ứng dụng mở cửa sổ thiết lập:

- Renderer là trang local `setup.html`, tách biệt hoàn toàn với giao diện web thi.
- `setup-preload.js` chỉ mở hai hàm: `createAdmin(payload)` và `closeSetup()`.
- Mật khẩu được gửi từ renderer → IPC → main → **stdin** của tiến trình Python (không đưa vào argv hay biến môi trường), sau đó băm bằng Argon2 (`pwdlib`) và ghi vào bảng `users`.
- Người dùng có thể chọn “Để sau”; khi đó menu **Công cụ → Tạo tài khoản quản trị…** mở lại cửa sổ này.
- Ở chế độ `LANEXAM_ATTACH_URL`, ứng dụng không kiểm tra/không tạo admin (máy chủ có thể ở máy khác).

## 7. Các chế độ chạy

| Chế độ | Cách bật | Hành vi |
| --- | --- | --- |
| Phát triển | `npm start` trong `desktop/` | Dùng mã nguồn repo, `.venv` repo, DB trong repo; spawn uvicorn |
| Đóng gói | Chạy app đã build | Sao chép `resources/app-root` vào `userData/app`, dùng Python nhúng/hệ thống, DB trong `userData` |
| Attach | `LANEXAM_ATTACH_URL=http://…` | Không spawn, không dừng máy chủ khi thoát; chỉ mở URL |
| Server binary | `LANEXAM_SERVER_BIN=/đường/dẫn` | Không dùng Python; máy chủ phải đọc `LANEXAM_HOST`/`LANEXAM_PORT` (và `LANEXAM_DB` nếu hỗ trợ) |

## 8. Đường dẫn và dữ liệu

### 8.1 Chế độ phát triển

Dùng trực tiếp cấu trúc repo:

- DB: `database/data.db`
- Khóa JWT: `backend/.env`
- Media: `backend/storage/question_media/`
- Log: `<userData của Electron>/logs/server.log`

### 8.2 Chế độ đóng gói

Thư mục cài đặt (resources) thường chỉ đọc, nên `runtime.js` sao chép mã nguồn cần thiết sang thư mục dữ liệu người dùng:

```text
<userData>/app/
  backend/        (mã nguồn + storage/question_media)
  frontend/
  database/schema.sql
  database/data.db       ← dữ liệu thật, được giữ khi nâng cấp
  backend/.env           ← được giữ khi nâng cấp
  runtime.json           ← đánh dấu phiên bản đã sao chép
<userData>/logs/server.log
<userData>/runtime/create_admin.py
```

Quy tắc sao chép:

- So sánh phiên bản app trong `runtime.json`; trùng phiên bản thì không sao chép lại.
- Khi nâng cấp: ghi đè mã backend/frontend nhưng **loại trừ** `backend/.env`, `backend/storage/question_media/`, `__pycache__`, `.pyc`; không đụng `database/data.db`; luôn cập nhật `database/schema.sql`.
- Hệ quả: dữ liệu người dùng (DB, media, khóa) tồn tại độc lập với bản cài và có thể sao lưu bằng cách sao chép `userData/app`.

Vị trí `userData` (tham khảo):

- Windows: `%APPDATA%\LanExam Desktop\`
- Linux: `~/.config/LanExam Desktop/`
- macOS: `~/Library/Application Support/LanExam Desktop/`

## 9. Bảo mật

### 9.1 Vỏ Electron

- `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`.
- Preload chỉ mở API tối thiểu; không đưa `require`, `fs`, `child_process` ra renderer.
- Chặn điều hướng khỏi origin của máy chủ (`will-navigate`); link ngoài được mở bằng trình duyệt mặc định qua `shell.openExternal` (chỉ `http/https`).
- `setWindowOpenHandler` chặn `window.open` và chuyển link ra ngoài.
- Từ chối toàn bộ yêu cầu quyền (camera, micro, thông báo…).
- DevTools chỉ bật mặc định ở chế độ dev; bản đóng gói cần `LANEXAM_DEVTOOLS=1`.

### 9.2 Ứng dụng web

- Giữ nguyên CSP, rate limit, khóa tài khoản, JWT access/refresh của backend.
- Vỏ Electron không nới lỏng bất kỳ kiểm soát nào của backend; mọi request vẫn đi qua FastAPI.

### 9.3 Lưu ý mạng

- Hệ thống chạy **HTTP trong LAN**. Chỉ dùng trên mạng trường học tin cậy; không mở cổng ra Internet.
- Mặc định lắng nghe `0.0.0.0` để học sinh truy cập. Nếu chỉ dùng một máy, đặt `LANEXAM_HOST=127.0.0.1`.
- Windows Firewall cần cho phép cổng đang dùng (mặc định 8000) trên profile **Private**.

## 10. Đóng gói và phát hành

`package.json` dùng electron-builder:

- `extraResources` đưa `backend/`, `frontend/`, `database/schema.sql` vào `resources/app-root`.
- Ứng dụng chính được đóng trong `app.asar`; script Python được đọc từ asar và sao chép sang `userData/runtime/` trước khi chạy.
- Mục tiêu: Windows `nsis` + `portable`; Linux `AppImage`.

### 10.1 Nhúng Python — các lựa chọn

| Cách | Ưu điểm | Nhược điểm |
| --- | --- | --- |
| **Python portable** (python-build-standalone) + cài sẵn thư viện vào `resources/python` | Ổn định, không phụ thuộc máy người dùng; wrapper đã tìm `resources/python` | Tăng kích thước gói (~40–80 MB); cần script build để cài `requirements.txt` |
| **PyInstaller** đóng gói backend thành `lanexam-server` | Gọn, không cần Python | Backend hiện tính đường dẫn từ `__file__`; cần điều chỉnh để đọc `LANEXAM_DB`/`LANEXAM_FRONTEND` hoặc đóng gói kèm frontend; cần thêm bước build |
| **Dùng Python hệ thống** của người dùng | Không tăng dung lượng | Người dùng phải cài Python 3.10+ và thư viện; không phù hợp phát hành rộng |

Khuyến nghị cho bản phát hành: **Python portable** + `resources/python`, vì không phải sửa backend và wrapper đã hỗ trợ sẵn đường dẫn này.

### 10.2 Việc cần làm khi phát hành chính thức

- Ký số ứng dụng (Windows Authenticode / macOS notarization).
- Tạo installer có shortcut, gỡ cài đặt.
- (Tương lai) auto-update qua electron-updater; hiện chưa có.
- Kiểm thử trên máy Windows sạch, có/không có Python, có firewall.

## 11. Biến môi trường

| Biến | Thành phần đọc | Ý nghĩa |
| --- | --- | --- |
| `LANEXAM_ROOT` | runtime | Ghi đè thư mục gốc chứa `backend/`, `frontend/` (chủ yếu để test) |
| `LANEXAM_PYTHON` | runtime | Đường dẫn Python có thư viện backend |
| `LANEXAM_SERVER_BIN` | server | Máy chủ đóng gói sẵn thay cho Python |
| `LANEXAM_HOST` | server | Địa chỉ lắng nghe, mặc định `0.0.0.0` |
| `LANEXAM_PORT` | server/main | Cổng ưu tiên, mặc định `8000` |
| `LANEXAM_ATTACH_URL` | main | Chỉ kết nối máy chủ có sẵn |
| `LANEXAM_DEVTOOLS` | main | `1` để bật DevTools ở bản đóng gói |
| `LANEXAM_SMOKE_TEST` | main | `1` để chụp màn hình và tự thoát |
| `LANEXAM_SCREENSHOT_PATH` | main | Đường dẫn ảnh chụp smoke test |

## 12. Kiểm thử và vận hành

- `npm run check`: kiểm tra cú pháp toàn bộ file JS bằng `node --check`.
- Smoke test: `LANEXAM_SMOKE_TEST=1 LANEXAM_SCREENSHOT_PATH=/tmp/lanexam.png npm start` — mở app, chụp ảnh, in tiêu đề trang, thoát; phù hợp CI có display ảo.
- Nhật ký máy chủ: menu **Công cụ → Mở nhật ký máy chủ** (hoặc `<userData>/logs/server.log`).
- Menu **Công cụ → Mở thư mục dữ liệu** mở thư mục chứa `data.db`.

### Xử lý sự cố thường gặp

| Hiện tượng | Nguyên nhân thường gặp | Cách xử lý |
| --- | --- | --- |
| “Không tìm thấy Python…” | Máy chưa có Python/`.venv` | Tạo `.venv` và cài `requirements.txt`, hoặc đặt `LANEXAM_PYTHON` |
| Máy chủ dừng ngay | Thiếu thư viện, `EXAM_JWT_SECRET` lỗi, DB hỏng | Xem `server.log`, chạy `python -m uvicorn python:app` thủ công để thấy lỗi |
| Cổng bận | Ứng dụng khác dùng 8000 | Wrapper tự thử 8001…; hoặc đặt `LANEXAM_PORT` |
| Không mở được giao diện | Máy chủ chưa sẵn sàng | Kiểm tra log; thử nút “Thử lại” trong hộp thoại lỗi |
| Máy khác trong LAN không vào được | Bind nhầm `127.0.0.1`, firewall, khác mạng | Dùng `LANEXAM_HOST=0.0.0.0`, mở cổng Private Firewall, kiểm tra IP |
| Lỗi sandbox khi chạy trong container Linux | Thiếu quyền user-namespace | Chỉ khi dev: chạy `npx electron . --no-sandbox` |
| `database is locked` | Hai máy chủ cùng mở một DB | Không chạy trùng ứng dụng; chế độ attach không spawn thêm |

## 13. Hạn chế và hướng phát triển

- Chưa đóng gói sẵn Python runtime trong repo; cần bổ sung bước build như mục 10.1.
- Chưa có auto-update và ký số; phù hợp triển khai nội bộ bằng installer thủ công.
- Chưa có tray icon/chạy nền; đóng cửa sổ là thoát ứng dụng và dừng máy chủ.
- Nếu tiến trình Electron bị kill cứng (Task Manager/Crash), tiến trình con có thể còn sống; lần chạy sau cần kiểm tra cổng/log.
- Tạo admin bằng server binary (không có Python) chưa hỗ trợ; dùng bản có Python portable hoặc tạo admin từ máy chủ trước.
- Chưa hỗ trợ HTTPS trong LAN; nếu cần, đặt reverse proxy TLS phía trước và đổi `LANEXAM_ATTACH_URL` sang `https://`.
- Có thể bổ sung: IPC cho thông tin phiên bản trong giao diện, menu sao lưu/phục hồi DB, tự khởi động máy chủ khi app khởi động cùng Windows.

## 14. Liên kết

- [`../desktop/README.md`](../desktop/README.md) — chạy nhanh, biến môi trường, vị trí dữ liệu.
- [`architecture.md`](architecture.md) — kiến trúc backend/frontend gốc.
- [`api-reference.md`](api-reference.md) — API mà giao diện web gọi.
- [`../HUONG_DAN.MD`](../HUONG_DAN.MD) — hướng dẫn cài đặt/sử dụng hệ thống cho người dùng cuối.

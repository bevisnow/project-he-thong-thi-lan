# LanExam Desktop

Ứng dụng desktop (Electron) bọc máy chủ LanExam (FastAPI + SQLite). Khi mở ứng dụng, nó tự khởi động backend, chờ máy chủ sẵn sàng rồi hiển thị giao diện web trong một cửa sổ native. Không sửa backend/frontend hiện có.

Tài liệu kiến trúc chi tiết (tiếng Việt): [`../docs/kien-truc-ung-dung-electron.md`](../docs/kien-truc-ung-dung-electron.md)

## Yêu cầu

- Node.js ≥ 22.12 và npm (Electron 45 yêu cầu Node 22.12+ cho công cụ cài đặt; Node 20 vẫn chạy được trong thực tế nhưng npm sẽ cảnh báo `EBADENGINE`).
- Python 3.10+ (khuyến nghị 3.13) **có đủ thư viện** trong `requirements.txt`, tốt nhất là dùng `.venv` ở thư mục gốc repo (xem `CLAUDE.md`).
- Database và tài khoản admin sẽ được ứng dụng tự tạo ở lần chạy đầu (cần Python).

## Chạy ở chế độ phát triển

```bash
cd desktop
npm install
npm start
```

Ứng dụng sẽ:

1. Tìm `.venv` ở thư mục gốc repo (hoặc `LANEXAM_PYTHON`).
2. Tạo `database/data.db` và `backend/.env` nếu chưa có.
3. Chọn cổng trống bắt đầu từ `8000` (nếu bận thì 8001, 8002…).
4. Chạy `uvicorn python:app` với thư mục làm việc `backend/`.
5. Hiện cửa sổ tạo admin nếu database chưa có tài khoản quản trị.
6. Mở giao diện tại `http://127.0.0.1:<cổng>/`.

Mặc định máy chủ lắng nghe `0.0.0.0` để máy khác trong LAN truy cập được (giống `chay-server.bat`). Chỉ dùng nội bộ một máy thì đặt `LANEXAM_HOST=127.0.0.1`.

## Biến môi trường

| Biến | Ý nghĩa | Mặc định |
| --- | --- | --- |
| `LANEXAM_PYTHON` | Đường dẫn Python có thư viện backend | `.venv` của repo, rồi `python3` |
| `LANEXAM_SERVER_BIN` | Dùng máy chủ đã đóng gói thay cho Python | — |
| `LANEXAM_ROOT` | Ghi đè thư mục gốc chứa `backend/`, `frontend/` | repo hiện tại (dev) |
| `LANEXAM_HOST` | Địa chỉ máy chủ lắng nghe | `0.0.0.0` |
| `LANEXAM_PORT` | Cổng ưu tiên | `8000` |
| `LANEXAM_ATTACH_URL` | Không khởi động máy chủ, chỉ mở URL có sẵn | — |
| `LANEXAM_DEVTOOLS` | `1` để bật DevTools trong bản đóng gói | tắt |
| `LANEXAM_SMOKE_TEST` | `1` để chụp màn hình rồi tự thoát (kiểm thử) | — |
| `LANEXAM_SCREENSHOT_PATH` | Đường dẫn ảnh chụp khi smoke test | thư mục tạm |

Ví dụ chỉ mở máy chủ đang chạy sẵn (không spawn thêm tiến trình):

```bash
# Linux/macOS
LANEXAM_ATTACH_URL=http://127.0.0.1:8000 npm start
```

```powershell
# Windows PowerShell
$env:LANEXAM_ATTACH_URL="http://127.0.0.1:8000"; npm start
```

## Kiểm thử khói (tự chụp màn hình)

```bash
LANEXAM_SMOKE_TEST=1 LANEXAM_SCREENSHOT_PATH=/tmp/lanexam-desktop.png npm start
```

Ứng dụng mở cửa sổ, chụp ảnh vào đường dẫn trên, in `title` và tự thoát. Dùng được trong CI có display ảo.

## Vị trí dữ liệu

- **Dev:** dùng trực tiếp `database/data.db`, `backend/.env` và `backend/storage/question_media/` của repo.
- **Bản đóng gói:** mã nguồn backend/frontend được sao chép vào thư mục `userData` của Electron (`%APPDATA%\LanExam Desktop\app` trên Windows, `~/.config/LanExam Desktop/app` trên Linux). Database, `.env`, media và log nằm trong `userData`, không ghi vào thư mục cài đặt.
- Log máy chủ: `<userData>/logs/server.log` (menu **Công cụ → Mở nhật ký máy chủ**).

## Đóng gói

```bash
npm run dist:win     # Windows: NSIS + portable
npm run dist:linux   # Linux: AppImage
```

Cấu hình `build` trong `package.json` đã copy `backend/`, `frontend/`, `database/schema.sql` vào `resources/app-root`. **Chưa đóng gói kèm Python runtime** — xem mục “Đóng gói” trong tài liệu kiến trúc để chọn cách nhúng Python/phát hành.

## Bảo mật

- `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`; preload chỉ mở đúng API cần thiết.
- Chặn điều hướng ra ngoài origin của máy chủ; link ngoài mở bằng trình duyệt mặc định; `window.open` bị chặn.
- Từ chối mọi yêu cầu quyền (camera/mic/notification…).
- Hệ thống vẫn dùng HTTP trong LAN — chỉ dùng trên mạng tin cậy, không mở cổng ra Internet.

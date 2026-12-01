# LanExam Desktop v1.0.0

Ứng dụng desktop đầu tiên của hệ thống thi LanExam. Ứng dụng đóng gói sẵn máy chủ FastAPI, giao diện web và **Python 3.13.18 portable + toàn bộ thư viện backend** — không cần cài Python hay Node.js trên máy người dùng.

## Tệp phát hành

| Hệ điều hành | Tệp | Cách dùng |
| --- | --- | --- |
| Windows 10/11 x64 | `LanExam.Desktop.Setup.1.0.0.exe` | Chạy để cài đặt (NSIS), tạo shortcut |
| Windows x64 (portable) | `LanExam.Desktop-1.0.0-win.zip` | Giải nén, chạy `LanExam Desktop.exe` |
| Ubuntu 20.04+ x64 | `LanExam.Desktop-1.0.0.AppImage` | `chmod +x` rồi chạy trực tiếp |

Kiểm tra tính toàn vẹn bằng `SHA256SUMS.txt` đính kèm.

## Lần chạy đầu tiên

1. Mở ứng dụng. Ứng dụng tự tạo database trong thư mục dữ liệu người dùng và khởi động máy chủ (mặc định cổng `8000`; nếu bận sẽ tự chọn cổng kế tiếp).
2. Cửa sổ **Tạo tài khoản quản trị** hiện ra: nhập tên đăng nhập, họ tên, mật khẩu (tối thiểu 8 ký tự).
3. Đăng nhập bằng tài khoản vừa tạo. Quản trị viên có thể tạo tài khoản giáo viên trong menu **Tài khoản giáo viên**.

## Sử dụng trong LAN

- Máy chủ lắng nghe `0.0.0.0`; máy khác mở `http://<IP-máy-chủ>:<cổng>/`.
- Cho phép cổng (mặc định `8000`) trên Windows Firewall ở profile **Private**.
- Học sinh vào phòng bằng mã phòng/QR và mã học sinh do giáo viên cung cấp.

## Dữ liệu và sao lưu

- Windows: `%APPDATA%\LanExam Desktop\app\`
- Ubuntu: `~/.config/LanExam Desktop/app/`
- Log máy chủ: `<userData>/logs/server.log`
- Sao lưu `database/data.db` và `backend/storage/question_media/` khi ứng dụng đã đóng.

## Lưu ý

- Bản phát hành **chưa ký số**: Windows SmartScreen có thể cảnh báo → **More info → Run anyway**.
- AppImage có thể cần `libfuse2`; nếu không có, chạy bằng `APPIMAGE_EXTRACT_AND_RUN=1 ./LanExam.Desktop-1.0.0.AppImage`.
- Hệ thống dùng HTTP trong LAN — chỉ dùng trên mạng tin cậy, không mở cổng ra Internet.
- Yêu cầu: Windows 10/11 x64; Ubuntu 20.04+ x64.
- Tài liệu kiến trúc: [kien-truc-ung-dung-electron.md](https://github.com/bevisnow/project-he-thong-thi-lan/blob/feat/building-app/docs/kien-truc-ung-dung-electron.md) và [desktop/README.md](https://github.com/bevisnow/project-he-thong-thi-lan/blob/feat/building-app/desktop/README.md).
- Installer Windows được tạo trên Linux bằng Wine; nếu gặp sự cố cài đặt, dùng bản ZIP portable.

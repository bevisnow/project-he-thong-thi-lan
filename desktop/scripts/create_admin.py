"""Tạo/kiểm tra tài khoản quản trị cho LanExam Desktop.

Cách dùng:
    python create_admin.py check <đường-dẫn-data.db>
    python create_admin.py create <đường-dẫn-data.db>   # JSON qua stdin

Mọi kết quả được in ra stdout dưới dạng JSON (trừ chế độ check in "1"/"0"),
mật khẩu chỉ nhận qua stdin để không lộ trong tiến trình/argv.
"""

import json
import sqlite3
import sys
from pathlib import Path

from pwdlib import PasswordHash


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def fail(message):
    emit({"ok": False, "error": message})
    raise SystemExit(0)


def main():
    if len(sys.argv) < 3:
        fail("Thiếu tham số: mode và đường dẫn database")

    mode = sys.argv[1]
    db_path = Path(sys.argv[2])
    if not db_path.is_file():
        fail("Không tìm thấy database")

    if mode == "check":
        connection = sqlite3.connect(db_path)
        try:
            row = connection.execute(
                "SELECT 1 FROM users WHERE role='admin' AND is_active=1 LIMIT 1"
            ).fetchone()
        finally:
            connection.close()
        print("1" if row else "0", flush=True)
        return

    if mode != "create":
        fail("Chế độ không hợp lệ")

    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError:
        fail("Dữ liệu JSON không hợp lệ")

    username = str(payload.get("username", "")).strip()
    full_name = str(payload.get("full_name", "")).strip()
    password = str(payload.get("password", ""))

    if not 3 <= len(username) <= 50:
        fail("Tên đăng nhập cần từ 3 đến 50 ký tự")
    if not 1 <= len(full_name) <= 100:
        fail("Họ và tên cần từ 1 đến 100 ký tự")
    if not 8 <= len(password) <= 128:
        fail("Mật khẩu cần từ 8 đến 128 ký tự")

    try:
        password_hash = PasswordHash.recommended().hash(password)
    except Exception as exc:  # pragma: no cover - phụ thuộc argon2
        fail(f"Không băm được mật khẩu: {exc}")

    connection = sqlite3.connect(db_path)
    try:
        if connection.execute(
            "SELECT 1 FROM users WHERE username=?", (username,)
        ).fetchone():
            fail("Tên đăng nhập đã tồn tại")
        connection.execute(
            "INSERT INTO users (username, password_hash, full_name, role, is_active) "
            "VALUES (?, ?, ?, 'admin', 1)",
            (username, password_hash, full_name),
        )
        connection.commit()
    except sqlite3.Error as exc:
        connection.rollback()
        fail(f"Lỗi database: {exc}")
    finally:
        connection.close()

    emit({"ok": True})


if __name__ == "__main__":
    main()

'use strict';

(() => {
  const form = document.getElementById('setup-form');
  const message = document.getElementById('message');
  const submitButton = document.getElementById('submit');
  const cancelButton = document.getElementById('cancel');

  const showMessage = (text, kind) => {
    message.textContent = text;
    message.className = `message ${kind}`;
  };

  const clearMessage = () => {
    message.textContent = '';
    message.className = 'message';
  };

  const setBusy = (busy) => {
    submitButton.disabled = busy;
    submitButton.textContent = busy ? 'Đang tạo…' : 'Tạo tài khoản';
    form.querySelectorAll('input').forEach((input) => {
      input.disabled = busy;
    });
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearMessage();

    const data = Object.fromEntries(new FormData(form).entries());
    const username = String(data.username || '').trim();
    const fullName = String(data.full_name || '').trim();
    const password = String(data.password || '');
    const confirm = String(data.confirm || '');

    if (username.length < 3 || username.length > 50) {
      showMessage('Tên đăng nhập cần từ 3 đến 50 ký tự.', 'error');
      return;
    }
    if (!fullName || fullName.length > 100) {
      showMessage('Họ và tên không được để trống và tối đa 100 ký tự.', 'error');
      return;
    }
    if (password.length < 8 || password.length > 128) {
      showMessage('Mật khẩu cần từ 8 đến 128 ký tự.', 'error');
      return;
    }
    if (password !== confirm) {
      showMessage('Hai mật khẩu không khớp.', 'error');
      return;
    }
    if (!window.desktop || typeof window.desktop.createAdmin !== 'function') {
      showMessage('Không kết nối được tiến trình chính của ứng dụng.', 'error');
      return;
    }

    setBusy(true);
    try {
      const result = await window.desktop.createAdmin({
        username,
        full_name: fullName,
        password,
      });
      if (result && result.ok) {
        showMessage('Tạo tài khoản thành công. Đang mở ứng dụng…', 'success');
        setTimeout(() => window.desktop.closeSetup(), 900);
        return;
      }
      showMessage((result && result.error) || 'Không tạo được tài khoản.', 'error');
    } catch (err) {
      showMessage(err && err.message ? err.message : String(err), 'error');
    }
    setBusy(false);
  });

  cancelButton.addEventListener('click', () => {
    if (window.desktop && typeof window.desktop.closeSetup === 'function') {
      window.desktop.closeSetup();
    }
  });
})();

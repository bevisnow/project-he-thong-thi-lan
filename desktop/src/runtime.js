'use strict';

const { app } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Xác định thư mục gốc của mã nguồn:
 * - Có thể ghi đè bằng LANEXAM_ROOT (hữu ích khi chạy thử).
 * - Chế độ dev: thư mục cha của desktop/ (repo hiện tại).
 * - Chế độ đóng gói: resources/app-root (được electron-builder copy từ extraResources).
 */
function resolveSourceRoot() {
  if (process.env.LANEXAM_ROOT) return path.resolve(process.env.LANEXAM_ROOT);
  if (!app.isPackaged) return path.resolve(__dirname, '..', '..');
  return path.join(process.resourcesPath, 'app-root');
}

/**
 * Chuẩn bị runtime: chọn gốc ứng dụng, Python/máy chủ, tạo bản sao ghi được
 * trong userData cho bản đóng gói (backend + frontend + schema).
 */
async function prepareRuntime() {
  const sourceRoot = resolveSourceRoot();
  if (!fs.existsSync(sourceRoot)) {
    throw new Error(`Không tìm thấy thư mục ứng dụng: ${sourceRoot}`);
  }

  const root = app.isPackaged ? syncToUserData(sourceRoot) : sourceRoot;

  const runtime = {
    sourceRoot,
    root,
    backendDir: path.join(root, 'backend'),
    frontendDir: path.join(root, 'frontend'),
    databaseDir: path.join(root, 'database'),
    dbPath: path.join(root, 'database', 'data.db'),
    envPath: path.join(root, 'backend', '.env'),
    mediaDir: path.join(root, 'backend', 'storage', 'question_media'),
  };

  runtime.python = resolvePython(runtime);
  runtime.serverBin = resolveServerBin(runtime);

  if (!fs.existsSync(runtime.backendDir)) {
    throw new Error(`Không tìm thấy backend tại: ${runtime.backendDir}`);
  }
  if (!fs.existsSync(runtime.frontendDir)) {
    throw new Error(`Không tìm thấy frontend tại: ${runtime.frontendDir}`);
  }

  return runtime;
}

/**
 * Bản đóng gói: sao chép mã nguồn vào userData để có thư mục ghi được
 * (database, media, .env). Không đè database/.env/media của người dùng.
 */
function syncToUserData(sourceRoot) {
  const targetRoot = path.join(app.getPath('userData'), 'app');
  const markerPath = path.join(targetRoot, 'runtime.json');
  const expected = { version: app.getVersion(), root: targetRoot };

  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (
      marker.version === expected.version &&
      fs.existsSync(path.join(targetRoot, 'backend', 'python.py')) &&
      fs.existsSync(path.join(targetRoot, 'frontend', 'home.html'))
    ) {
      return targetRoot;
    }
  } catch {
    /* chưa có marker hoặc hỏng -> sao chép lại */
  }

  fs.mkdirSync(targetRoot, { recursive: true });

  const excluded = new Set([
    path.join('backend', '.env'),
    path.join('backend', 'storage', 'question_media'),
  ]);

  const filter = (source) => {
    const relative = path.relative(sourceRoot, source);
    if (relative.split(path.sep).includes('__pycache__')) return false;
    if (relative.endsWith('.pyc')) return false;
    if (excluded.has(relative)) return false;
    return true;
  };

  fs.cpSync(path.join(sourceRoot, 'backend'), path.join(targetRoot, 'backend'), {
    recursive: true,
    force: true,
    filter,
  });
  fs.cpSync(path.join(sourceRoot, 'frontend'), path.join(targetRoot, 'frontend'), {
    recursive: true,
    force: true,
    filter,
  });

  const schemaSource = path.join(sourceRoot, 'database', 'schema.sql');
  const schemaTargetDir = path.join(targetRoot, 'database');
  fs.mkdirSync(schemaTargetDir, { recursive: true });
  if (fs.existsSync(schemaSource)) {
    fs.copyFileSync(schemaSource, path.join(schemaTargetDir, 'schema.sql'));
  }

  fs.mkdirSync(path.join(targetRoot, 'backend', 'storage', 'question_media'), {
    recursive: true,
  });
  fs.writeFileSync(markerPath, `${JSON.stringify(expected, null, 2)}\n`);
  return targetRoot;
}

/**
 * Thứ tự tìm Python:
 * 1. LANEXAM_PYTHON
 * 2. .venv trong thư mục ứng dụng (dev/portable)
 * 3. Python đóng gói trong resources/python (nếu có)
 * 4. python/python3 của hệ thống
 */
function resolvePython(runtime) {
  const packagedPython =
    process.platform === 'win32'
      ? path.join(process.resourcesPath, 'python', 'python.exe')
      : path.join(process.resourcesPath, 'python', 'bin', 'python3');

  const candidates = [
    process.env.LANEXAM_PYTHON,
    process.platform === 'win32'
      ? path.join(runtime.root, '.venv', 'Scripts', 'python.exe')
      : path.join(runtime.root, '.venv', 'bin', 'python'),
    packagedPython,
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      return candidate; // tên lệnh trên PATH
    }
  }

  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Máy chủ đóng gói sẵn (tùy chọn): LANEXAM_SERVER_BIN hoặc
 * resources/server/lanexam-server. Khi dùng, máy chủ phải đọc
 * LANEXAM_HOST / LANEXAM_PORT (và LANEXAM_DB nếu hỗ trợ).
 */
function resolveServerBin(runtime) {
  if (process.env.LANEXAM_SERVER_BIN) return process.env.LANEXAM_SERVER_BIN;

  const names =
    process.platform === 'win32'
      ? ['lanexam-server.exe', 'server.exe']
      : ['lanexam-server', 'server'];

  const dirs = [
    path.join(process.resourcesPath, 'server'),
    path.join(runtime.root, 'server'),
  ];

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Đảm bảo database và khóa JWT tồn tại trước khi chạy máy chủ.
 * (Tài khoản admin được xử lý riêng qua cửa sổ thiết lập.)
 */
async function ensureSetup(runtime) {
  fs.mkdirSync(runtime.mediaDir, { recursive: true });
  fs.mkdirSync(runtime.databaseDir, { recursive: true });

  if (!fs.existsSync(runtime.dbPath)) {
    if (!runtime.python) {
      throw new Error(
        'Chưa có database và không tìm thấy Python để khởi tạo. Hãy cài Python 3.10+ hoặc đặt LANEXAM_PYTHON.',
      );
    }
    await runPython(runtime, [path.join(runtime.backendDir, 'init_database.py')], {
      timeoutMs: 120000,
    });
  }

  if (!fs.existsSync(runtime.envPath)) {
    fs.mkdirSync(path.dirname(runtime.envPath), { recursive: true });
    const secret = crypto.randomBytes(48).toString('base64url');
    fs.writeFileSync(runtime.envPath, `EXAM_JWT_SECRET=${secret}\n`, { mode: 0o600 });
  }
}

/**
 * Kiểm tra đã có admin đang hoạt động chưa. Nếu không kiểm tra được
 * (ví dụ chỉ có server binary, không có Python), trả về true để không chặn app.
 */
async function hasAdmin(runtime) {
  if (!fs.existsSync(runtime.dbPath)) return false;
  if (!runtime.python) {
    console.warn('[admin-check] Không có Python; bỏ qua kiểm tra tài khoản admin.');
    return true;
  }

  try {
    const output = await runPython(
      runtime,
      [helperScriptPath(), 'check', runtime.dbPath],
      { timeoutMs: 15000 },
    );
    const lastLine = output.split(/\r?\n/).filter(Boolean).pop();
    return lastLine === '1';
  } catch (err) {
    console.warn('[admin-check] Không kiểm tra được tài khoản admin:', err.message);
    return true;
  }
}

/**
 * Tạo tài khoản admin đầu tiên (mật khẩu gửi qua stdin, không qua argv).
 */
async function createAdmin(runtime, payload) {
  const username = String(payload.username || '').trim();
  const fullName = String(payload.full_name || '').trim();
  const password = String(payload.password || '');

  if (username.length < 3 || username.length > 50) {
    throw new Error('Tên đăng nhập cần từ 3 đến 50 ký tự.');
  }
  if (fullName.length < 1 || fullName.length > 100) {
    throw new Error('Họ và tên không được để trống và tối đa 100 ký tự.');
  }
  if (password.length < 8 || password.length > 128) {
    throw new Error('Mật khẩu cần từ 8 đến 128 ký tự.');
  }
  if (!runtime.python) {
    throw new Error(
      'Không tìm thấy Python để tạo tài khoản. Hãy cài Python hoặc đặt LANEXAM_PYTHON.',
    );
  }

  const output = await runPython(
    runtime,
    [helperScriptPath(), 'create', runtime.dbPath],
    {
      input: JSON.stringify({ username, full_name: fullName, password }),
      timeoutMs: 30000,
    },
  );

  const lastLine = output.split(/\r?\n/).filter(Boolean).pop();
  let result;
  try {
    result = JSON.parse(lastLine);
  } catch {
    throw new Error('Không đọc được phản hồi từ tiến trình tạo tài khoản.');
  }
  if (!result.ok) throw new Error(result.error || 'Không tạo được tài khoản quản trị.');
  return result;
}

/**
 * Sao chép script Python vào userData để có thể chạy cả khi app.asar chỉ đọc.
 */
function helperScriptPath() {
  const source = path.join(__dirname, '..', 'scripts', 'create_admin.py');
  const target = path.join(app.getPath('userData'), 'runtime', 'create_admin.py');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  return target;
}

function runPython(runtime, args, options = {}) {
  const { input, timeoutMs = 30000, cwd = runtime.root } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(runtime.python, args, {
      cwd,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error(`Tiến trình Python quá thời gian (${timeoutMs} ms).`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(
        new Error(`Không chạy được Python (${runtime.python}): ${err.message}`),
      );
    });

    child.once('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(
          new Error(
            (stderr || stdout).trim() ||
              `Tiến trình Python kết thúc với mã ${code}.`,
          ),
        );
      }
    });

    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

module.exports = {
  prepareRuntime,
  ensureSetup,
  hasAdmin,
  createAdmin,
};

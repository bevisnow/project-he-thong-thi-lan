'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

function buildLogPath() {
  // Chỉ gọi trong tiến trình main của Electron.
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'logs', 'server.log');
}

/**
 * Chọn cổng bắt đầu từ `preferred`; nếu bận thì thử các cổng kế tiếp,
 * cuối cùng để hệ điều hành cấp một cổng trống.
 */
async function choosePort(preferred, host) {
  for (let port = preferred; port < preferred + 20; port += 1) {
    if (await canListen(port, host)) return port;
  }
  return ephemeralPort(host);
}

function canListen(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

function ephemeralPort(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function resolveServerCommand(runtime, host, port) {
  if (runtime.serverBin) {
    return {
      command: runtime.serverBin,
      args: [],
      cwd: runtime.backendDir,
      env: {
        LANEXAM_HOST: host,
        LANEXAM_PORT: String(port),
        LANEXAM_DB: runtime.dbPath,
      },
    };
  }

  if (!runtime.python) {
    throw new Error(
      'Không tìm thấy Python để chạy máy chủ. Hãy cài Python 3.10+ hoặc đặt biến LANEXAM_PYTHON.',
    );
  }

  return {
    command: runtime.python,
    args: ['-m', 'uvicorn', 'python:app', '--host', host, '--port', String(port)],
    cwd: runtime.backendDir,
    env: {},
  };
}

function startBackend({ runtime, host, port, logPath }) {
  const commandInfo = resolveServerCommand(runtime, host, port);

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const startedAt = new Date().toISOString();
  logStream.write(
    `\n[${startedAt}] Khởi động máy chủ: ${commandInfo.command} ${commandInfo.args.join(' ')} (cwd=${commandInfo.cwd})\n`,
  );

  const child = spawn(commandInfo.command, commandInfo.args, {
    cwd: commandInfo.cwd,
    env: { ...process.env, PYTHONUNBUFFERED: '1', ...commandInfo.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });

  const tail = [];
  const remember = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > 80) tail.shift();
    }
  };

  const handle = {
    child,
    host,
    port,
    logPath,
    spawnError: null,
    stopped: false,
    getTail: () => tail.join('\n'),
  };

  child.stdout.on('data', (chunk) => {
    logStream.write(chunk);
    remember(chunk);
    process.stdout.write(chunk);
  });

  child.stderr.on('data', (chunk) => {
    logStream.write(chunk);
    remember(chunk);
    process.stderr.write(chunk);
  });

  child.once('error', (err) => {
    handle.spawnError = err;
    logStream.write(`\n[${new Date().toISOString()}] Lỗi chạy máy chủ: ${err.message}\n`);
  });

  child.once('exit', (code, signal) => {
    logStream.write(
      `\n[${new Date().toISOString()}] Máy chủ dừng (code=${code}, signal=${signal || 'none'})\n`,
    );
    logStream.end();
  });

  return handle;
}

/**
 * Chờ máy chủ trả về HTTP 2xx/3xx. Nếu tiến trình con thoát sớm, báo lỗi
 * kèm phần cuối nhật ký để người dùng biết nguyên nhân.
 */
async function waitForServer(url, timeoutMs, handle) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    if (handle && handle.spawnError) {
      throw new Error(`Không chạy được máy chủ: ${handle.spawnError.message}`);
    }
    if (handle && handle.child.exitCode !== null) {
      throw new Error(
        `Máy chủ dừng sớm (mã ${handle.child.exitCode}).\n${handle.getTail()}`,
      );
    }

    try {
      const status = await probe(url);
      if (status >= 200 && status < 400) return;
      lastError = new Error(`HTTP ${status}`);
    } catch (err) {
      lastError = err;
    }

    await new Promise((resolve) => setTimeout(resolve, 350));
  }

  const suffix = lastError ? `: ${lastError.message}` : '';
  throw new Error(
    `Máy chủ không sẵn sàng sau ${Math.round(timeoutMs / 1000)} giây${suffix}`,
  );
}

function probe(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const request = client.get(url, { timeout: 2500 }, (response) => {
      response.resume();
      resolve(response.statusCode || 0);
    });
    request.on('timeout', () => request.destroy(new Error('Hết thời gian chờ')));
    request.on('error', reject);
  });
}

/**
 * Dừng cây tiến trình máy chủ. Trên Windows dùng taskkill /T /F;
 * trên POSIX dùng nhóm tiến trình (spawn detached) rồi SIGKILL sau 5 giây.
 */
function stopBackend(handle) {
  if (!handle || !handle.child) return Promise.resolve();
  if (handle.stopped) return Promise.resolve();
  handle.stopped = true;

  const { child } = handle;
  if (child.exitCode !== null) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    child.once('exit', finish);

    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', finish);
      setTimeout(finish, 5000);
      return;
    }

    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* đã dừng */
      }
    }

    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* đã dừng */
        }
      }
      finish();
    }, 5000);
  });
}

module.exports = {
  buildLogPath,
  choosePort,
  startBackend,
  stopBackend,
  waitForServer,
};

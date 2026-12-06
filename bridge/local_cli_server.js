'use strict';
/**
 * DSH × WPS 本地桥
 * -------------------------------------------------------------
 * 一个零依赖的本地服务（默认 http://127.0.0.1:39177），同时承担两件事：
 *   1) 把 addin/ 目录当成「在线 WPS 加载项」的发布目录：WPS 通过
 *      ribbon.xml / index.html 加载加载项，taskpane 页面也由这里托管，
 *      因此页面与接口同源，不需要任何 CORS 处理。
 *   2) 把 taskpane 里的提问转发给本机 DSH（dsh headless --json），
 *      把模型的流式输出通过 SSE 回吐给 WPS 面板。
 *
 * 启动：node bridge/server.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ADDIN_DIR = path.join(ROOT, 'addin');
const STATE_DIR = path.join(ROOT, 'state');
const LOG_DIR = path.join(ROOT, 'logs');
const CFG_PATH = path.join(__dirname, 'config.json');

/* ------------------------------------------------------------------ 配置 */

function loadConfig() {
  const defaults = {
    port: 39177,
    addinName: 'dshwps',
    version: '1.0.0',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    timeoutMs: 300000,
    dshAppDir: '',
    defaultCwd: '',
  };
  try {
    return Object.assign(defaults, JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')));
  } catch (e) {
    return defaults;
  }
}
const CFG = loadConfig();
const PORT = Number(process.env.DSH_WPS_PORT || CFG.port || 39177);

/* ------------------------------------------------- 解析 DSH 桌面端可执行文件 */

// dsh.cmd 的本质是：
//   ELECTRON_RUN_AS_NODE=1 "<app>\DeepSeek Harness.exe" --expose-internals \
//       "<app>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
// 这里直接以数组参数 spawn Electron，避免 .cmd + shell 的引号转义问题。
const CLI_REL = path.join(
  'resources', 'app.asar', 'dsh', 'node_modules',
  '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'
);

function candidateAppDirs() {
  const dirs = [];
  if (CFG.dshAppDir) dirs.push(CFG.dshAppDir);
  if (process.env.DSH_WPS_APP_DIR) dirs.push(process.env.DSH_WPS_APP_DIR);
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  dirs.push(path.join(local, 'Programs', 'DeepSeek Harness'));
  dirs.push(path.join(pf, 'DeepSeek Harness'));
  dirs.push(path.join(pf86, 'DeepSeek Harness'));
  for (const base of [path.join(local, 'Programs'), pf, pf86]) {
    try {
      for (const name of fs.readdirSync(base)) {
        const p = path.join(base, name);
        try {
          if (fs.statSync(path.join(p, 'resources', 'app.asar')).isFile()) dirs.push(p);
        } catch (_) {}
      }
    } catch (_) {}
  }
  return [...new Set(dirs)];
}

function resolveDsh() {
  for (const appDir of candidateAppDirs()) {
    const exe = path.join(appDir, 'DeepSeek Harness.exe');
    const asar = path.join(appDir, 'resources', 'app.asar');
    try {
      if (fs.statSync(exe).isFile() && fs.statSync(asar).isFile()) {
        return { appDir, exe, cli: path.join(appDir, CLI_REL) };
      }
    } catch (_) {}
  }
  return null;
}
const DSH = resolveDsh();

/* ---------------------------------------------------------------- 补丁文件 */

// headless 档案默认走 deepseek-official（需要 DEEPSEEK_API_KEY）；
// 桌面端已登录的账号走 deepseek-account，用 --patch 覆盖成同一路由。
function writeModelPatch() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const yml =
    '# 由 bridge/server.js 自动生成：让 headless 档案复用桌面端账号的模型路由\n' +
    '- id: agent-default-model\n' +
    '  name: "@deepseek-ai/dsh-agent-default-model"\n' +
    '  config:\n' +
    `    provider: ${CFG.provider}\n` +
    `    model: ${CFG.model}\n` +
    `    reasoningEffort: ${CFG.reasoningEffort}\n`;
  const p = path.join(STATE_DIR, 'model-override.yml');
  fs.writeFileSync(p, yml, 'utf8');
  return p;
}
const MODEL_PATCH = writeModelPatch();

/* --------------------------------------------------------------------- 日志 */

fs.mkdirSync(LOG_DIR, { recursive: true });
const ACCESS_LOG = path.join(LOG_DIR, 'access.log');
const recentAccess = [];

function logAccess(line) {
  const entry = new Date().toISOString() + ' ' + line;
  recentAccess.push(entry);
  if (recentAccess.length > 400) recentAccess.shift();
  try {
    fs.appendFileSync(ACCESS_LOG, entry + '\n');
  } catch (_) {}
}

function say(...args) {
  console.log(new Date().toISOString(), ...args);
}

/* ----------------------------------------------------------------- 任务模型 */

const jobs = new Map();
const queue = [];
let running = null;

function sse(res, payload) {
  try {
    res.write('data: ' + JSON.stringify(payload) + '\n\n');
  } catch (_) {}
}

function broadcast(job, payload) {
  for (const res of job.subs) sse(res, payload);
}

function closeSubs(job) {
  for (const res of job.subs) {
    try { res.end(); } catch (_) {}
  }
  job.subs.clear();
}

function createJob({ prompt, sessionId, cwd, title }) {
  const job = {
    id: crypto.randomUUID(),
    prompt,
    sessionId: sessionId || null,
    cwd: cwd || null,
    title: title || '',
    status: 'queued',
    text: '',
    error: '',
    stderr: '',
    subs: new Set(),
    proc: null,
    startedAt: 0,
    endedAt: 0,
    finished: false,
    buf: '',
    offset: 0,
    outPath: null,
    pollTimer: null,
    timeoutTimer: null,
    readTimer: null,
  };
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  return job;
}

function pump() {
  if (running || queue.length === 0) return;
  const job = queue.shift();
  if (!DSH) {
    failJob(job, '找不到 DSH 桌面端安装位置，请在 bridge/config.json 里填写 dshAppDir。');
    return;
  }
  runJob(job);
}

function failJob(job, msg) {
  if (job.finished) return;
  job.finished = true;
  job.status = 'error';
  job.error = msg;
  job.endedAt = Date.now();
  clearJobTimers(job);
  broadcast(job, { type: 'error', message: msg });
  broadcast(job, { type: 'done', text: job.text, sessionId: job.sessionId, error: msg });
  closeSubs(job);
  running = null;
  pump();
}

function succeedJob(job, code) {
  if (job.finished) return;
  const text = (job.finalText != null ? job.finalText : job.text) || '';
  if (code !== 0 && !String(text).trim()) {
    job.finished = true;
    job.status = 'error';
    job.error = lastError(job.stderr) || 'DSH 退出码 ' + code;
    job.endedAt = Date.now();
    clearJobTimers(job);
    broadcast(job, { type: 'error', message: job.error });
    broadcast(job, { type: 'done', text: '', error: job.error });
    closeSubs(job);
    say('job failed', job.id, job.error);
    running = null;
    pump();
    return;
  }
  job.finished = true;
  job.status = 'done';
  job.text = text;
  job.endedAt = Date.now();
  clearJobTimers(job);
  broadcast(job, { type: 'done', text: text, sessionId: job.sessionId });
  closeSubs(job);
  say('job done', job.id, Math.round((job.endedAt - job.startedAt) / 1000) + 's', 'code=' + code);
  running = null;
  pump();
}

function clearJobTimers(job) {
  if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
  if (job.pollTimer) clearInterval(job.pollTimer);
  if (job.readTimer) clearInterval(job.readTimer);
  job.timeoutTimer = job.pollTimer = job.readTimer = null;
}

function runJob(job) {
  running = job;
  job.status = 'running';
  job.startedAt = Date.now();
  broadcast(job, { type: 'start', jobId: job.id });

  // 注意参数顺序：--profile / --patch 是启动器的全局开关，必须排在应用参数（--json）之前
  const baseArgs = [
    '--expose-internals', DSH.cli,
    '--profile', 'headless',
    '--patch', MODEL_PATCH,
    '--json',
  ];
  if (job.sessionId) baseArgs.push('--session-id', job.sessionId);

  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  delete env.DSH_SESSION_ID;
  delete env.DSH_PROFILE;
  delete env.DSH_PROFILE_DIR;
  delete env.DSH_WEB_URL;

  let cwd = job.cwd && fs.existsSync(job.cwd) ? job.cwd : CFG.defaultCwd;
  if (!cwd || !fs.existsSync(cwd)) cwd = STATE_DIR;

  let prompt = job.prompt;
  if (prompt.length > 24000) prompt = prompt.slice(0, 24000) + '\n…（内容过长，已截断）';

  say('run job', job.id, 'cwd=' + cwd, 'session=' + (job.sessionId || '(new)'));

  job.timeoutTimer = setTimeout(() => {
    try { job.proc && job.proc.kill(); } catch (_) {}
    failJob(job, '超时（' + Math.round(CFG.timeoutMs / 1000) + ' 秒）已中止本次请求。');
  }, Number(CFG.timeoutMs) || 300000);

  startAttempt(job, baseArgs, prompt, cwd, env, false);
}

/**
 * 启动一次 dsh headless。
 * pipe 模式（默认）：题目走 stdin，stdout/stderr 走管道，实时流式。
 * file 模式（兜底）：受限环境（例如 DSH 自身沙箱）禁止创建命名管道，
 *   此时把题目作为位置参数、stdout/stderr 重定向到日志文件，再轮询解析。
 */
function startAttempt(job, baseArgs, prompt, cwd, env, fileMode) {
  let stdio;
  let fdOut = null;
  let fdErr = null;

  if (fileMode) {
    job.outPath = path.join(LOG_DIR, 'job-' + job.id + '.out.jsonl');
    const errPath = path.join(LOG_DIR, 'job-' + job.id + '.err.log');
    try {
      fs.writeFileSync(job.outPath, '');
      fs.writeFileSync(errPath, '');
      fdOut = fs.openSync(job.outPath, 'a');
      fdErr = fs.openSync(errPath, 'a');
    } catch (e) {
      return failJob(job, '无法创建任务日志文件：' + e.message);
    }
    stdio = ['ignore', fdOut, fdErr];
  } else {
    stdio = ['pipe', 'pipe', 'pipe'];
  }

  const args = fileMode ? baseArgs.concat([prompt]) : baseArgs;

  let proc;
  try {
    proc = spawn(DSH.exe, args, { cwd, env, windowsHide: true, stdio });
  } catch (e) {
    if (!fileMode && String(e.code) === 'EPERM') {
      say('管道被限制，改用文件重定向重试');
      return startAttempt(job, baseArgs, prompt, cwd, env, true);
    }
    return failJob(job, '启动 DSH 失败：' + e.message);
  }
  job.proc = proc;

  const parseChunk = (chunk) => {
    job.buf += chunk;
    let idx;
    while ((idx = job.buf.indexOf('\n')) >= 0) {
      const line = job.buf.slice(0, idx).trim();
      job.buf = job.buf.slice(idx + 1);
      if (!line) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (_) { continue; }
      handleEvent(job, evt);
    }
  };

  const readNew = () => {
    if (!job.outPath) return;
    let size;
    try { size = fs.statSync(job.outPath).size; } catch (_) { return; }
    if (size <= job.offset) return;
    try {
      const fd = fs.openSync(job.outPath, 'r');
      const len = size - job.offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, job.offset);
      fs.closeSync(fd);
      job.offset = size;
      parseChunk(buf.toString('utf8'));
    } catch (_) {}
  };

  if (fileMode) {
    // 轮询增量输出，做到接近实时的流式体验
    job.readTimer = setInterval(readNew, 200);
  } else {
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', parseChunk);
  }

  if (!fileMode && proc.stderr) {
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      job.stderr += chunk;
      if (job.stderr.length > 8000) job.stderr = job.stderr.slice(-8000);
    });
  }

  let spawnFailed = false;
  proc.on('error', (e) => {
    spawnFailed = true;
    if (!fileMode && String(e && e.code) === 'EPERM') {
      // 只清轮询定时器，超时保护继续有效
      if (job.readTimer) { clearInterval(job.readTimer); job.readTimer = null; }
      say('管道被限制（async EPERM），改用文件重定向重试');
      job.stderr = '';
      job.buf = '';
      return startAttempt(job, baseArgs, prompt, cwd, env, true);
    }
    failJob(job, '进程错误：' + ((e && e.message) || e));
  });

  proc.on('close', (code) => {
    if (spawnFailed) return;
    if (fileMode) {
      readNew();
      try {
        job.stderr = fs.readFileSync(path.join(LOG_DIR, 'job-' + job.id + '.err.log'), 'utf8').slice(-8000);
      } catch (_) {}
    }
    try { fdOut && fs.closeSync(fdOut); } catch (_) {}
    try { fdErr && fs.closeSync(fdErr); } catch (_) {}
    succeedJob(job, code);
  });

  if (!fileMode) {
    try { proc.stdin.end(prompt, 'utf8'); } catch (_) {}
  }
}

function handleEvent(job, evt) {
  switch (evt.type) {
    case 'session':
      if (evt.sessionId) {
        job.sessionId = evt.sessionId;
        broadcast(job, { type: 'session', sessionId: evt.sessionId });
      }
      break;
    case 'text':
      if (evt.text) {
        job.text += evt.text;
        broadcast(job, { type: 'delta', text: evt.text });
      }
      break;
    case 'thinking':
      broadcast(job, { type: 'thinking', text: evt.text || '' });
      break;
    case 'final':
      if (typeof evt.text === 'string') job.finalText = evt.text;
      break;
    case 'status':
      if (evt.phase === 'step_end' && evt.usage) broadcast(job, { type: 'usage', usage: evt.usage });
      break;
    default:
      break;
  }
}

function lastError(stderr) {
  if (!stderr) return '';
  const lines = stderr.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const hit = lines.find((l) => /^(dsh:|Error|error:)/.test(l) || /MISSING_CREDENTIAL/.test(l));
  if (hit) return hit.replace(/^dsh:\s*/, '');
  return lines.slice(-3).join(' | ').slice(0, 400);
}

/* ----------------------------------------------------------------- HTTP 层 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 4 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.join(ADDIN_DIR, path.normalize(rel));
  if (!target.startsWith(ADDIN_DIR)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 ' + rel);
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(data);
  });
}

const startedAt = Date.now();

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1:' + PORT);
  const p = u.pathname;
  logAccess(req.method + ' ' + req.url + ' <- ' + (req.headers['user-agent'] || '').slice(0, 70));

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  try {
    if (p === '/api/status') {
      return sendJson(res, 200, {
        ok: true,
        name: CFG.addinName,
        version: CFG.version,
        port: PORT,
        provider: CFG.provider,
        model: CFG.model,
        dsh: DSH
          ? { appDir: DSH.appDir, exe: DSH.exe, found: true }
          : { found: false, hint: '在 bridge/config.json 里设置 dshAppDir' },
        busy: running ? running.id : null,
        queued: queue.length,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      });
    }

    if (p === '/api/chat' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return sendJson(res, 400, { ok: false, error: '缺少 prompt' });
      if (!DSH) return sendJson(res, 503, { ok: false, error: '找不到 DSH 桌面端，请设置 dshAppDir' });
      const job = createJob({
        prompt,
        sessionId: body.sessionId || null,
        cwd: body.cwd || null,
        title: body.title || '',
      });
      return sendJson(res, 200, { ok: true, jobId: job.id, sessionId: job.sessionId });
    }

    if (p === '/api/stream' && req.method === 'GET') {
      const job = jobs.get(u.searchParams.get('jobId') || '');
      if (!job) return sendJson(res, 404, { ok: false, error: 'job 不存在' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      if (job.sessionId) sse(res, { type: 'session', sessionId: job.sessionId });
      if (job.text) sse(res, { type: 'delta', text: job.text });
      if (job.status === 'done') {
        sse(res, { type: 'done', text: job.text, sessionId: job.sessionId });
        return res.end();
      }
      if (job.status === 'error') {
        sse(res, { type: 'error', message: job.error });
        sse(res, { type: 'done', text: '', error: job.error });
        return res.end();
      }
      job.subs.add(res);
      const keep = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) {}
      }, 15000);
      req.on('close', () => {
        clearInterval(keep);
        job.subs.delete(res);
      });
      return;
    }

    if (p === '/api/job') {
      const job = jobs.get(u.searchParams.get('jobId') || '');
      if (!job) return sendJson(res, 404, { ok: false, error: 'job 不存在' });
      return sendJson(res, 200, {
        ok: true, status: job.status, text: job.text,
        sessionId: job.sessionId, error: job.error,
      });
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const job = jobs.get(body.jobId || '');
      if (!job) return sendJson(res, 404, { ok: false, error: 'job 不存在' });
      try { job.proc && job.proc.kill(); } catch (_) {}
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/log') {
      const tail = Number(u.searchParams.get('tail') || 100);
      return sendJson(res, 200, { ok: true, items: recentAccess.slice(-tail) });
    }

    // 加载项自检回调：WPS 里的页面加载成功后会打一个像素信标过来，
    // 因此 access.log 里有 HELLO 记录就说明加载项真的在 WPS 内跑起来了。
    if (p === '/api/hello') {
      say('HELLO from WPS: kind=' + (u.searchParams.get('kind') || '?') +
        ' ver=' + (u.searchParams.get('v') || '?') +
        ' ua=' + String(req.headers['user-agent'] || '').slice(0, 80));
      res.writeHead(200, {
        'Content-Type': 'image/gif',
        'Content-Length': 43,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(Buffer.from(
        'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    }

    return serveStatic(req, res, p);
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  say('DSH × WPS 桥已启动  http://127.0.0.1:' + PORT + '/');
  say('加载项目录  ' + ADDIN_DIR);
  if (DSH) say('DSH 可执行  ' + DSH.exe);
  else say('⚠ 未找到 DSH 桌面端，请在 bridge/config.json 设置 dshAppDir');
  say('模型路由    ' + CFG.provider + ' / ' + CFG.model);
});

process.on('uncaughtException', (e) => say('uncaught', e && e.stack ? e.stack : e));

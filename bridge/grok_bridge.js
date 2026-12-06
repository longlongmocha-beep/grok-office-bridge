'use strict';
/**
 * Grok Office Bridge (Zero-Dependency Node.js SSE Server)
 * -------------------------------------------------------------
 * Hosts the WPS Office JS Add-in (addin/) on 127.0.0.1:39177 and
 * bridges taskpane requests to the xAI Grok API (api.x.ai) with
 * Server-Sent Events (SSE) streaming, matching the exact protocol
 * expected by addin/ui/taskpane.js:
 *   GET  /api/status   -> { ok, dsh: { found: true }, model, busy, mode }
 *   GET  /api/hello    -> 204 beacon
 *   POST /api/chat     -> { ok: true, jobId }
 *   GET  /api/stream   -> SSE default messages: { type: session|delta|done|error, ... }
 *   POST /api/cancel   -> { ok: true } (aborts in-flight xAI HTTPS stream)
 *
 * Usage:
 *   $env:XAI_API_KEY = "xai-..."
 *   node bridge/grok_bridge.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const ADDIN_DIR = path.join(ROOT, 'addin');
const CFG_PATH = path.join(__dirname, 'config.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function loadConfig() {
  const defaults = {
    port: 39177,
    model: 'grok-3',
    apiBase: 'https://api.x.ai/v1',
    systemPrompt:
      'You are Grok, an AI assistant embedded inside an office document editor. Be concise, accurate, and formatting-friendly.',
  };
  try {
    return Object.assign(defaults, JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')));
  } catch (_) {
    return defaults;
  }
}

const CFG = loadConfig();
const PORT = Number(process.env.GROK_OFFICE_PORT || CFG.port || 39177);

const jobs = new Map();        // jobId -> { prompt, sessionId, upstreamReq }
const sessions = new Map();    // sessionId -> [{ role, content }, ...]
const MAX_HISTORY_MSGS = 20;

function corsHeaders(extra) {
  return Object.assign(
    {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
    extra || {}
  );
}

function sendJson(res, status, obj) {
  res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' }));
  res.end(JSON.stringify(obj));
}

function sendSse(res, payload) {
  if (!res.writableEnded) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

function serveStatic(reqPath, res) {
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const full = path.resolve(ADDIN_DIR, rel);
  if (!full.startsWith(ADDIN_DIR)) {
    res.writeHead(403, corsHeaders());
    return res.end('Forbidden');
  }
  fs.readFile(full, (err, buf) => {
    if (err) {
      res.writeHead(404, corsHeaders());
      return res.end('Not found');
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, corsHeaders({ 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' }));
    res.end(buf);
  });
}

function streamGrokCompletion(jobId, job, res) {
  const apiKey = process.env.XAI_API_KEY || CFG.apiKey;
  if (!apiKey) {
    sendSse(res, { type: 'error', message: 'XAI_API_KEY is not set.' });
    jobs.delete(jobId);
    return res.end();
  }

  const sessionId = job.sessionId || crypto.randomUUID();
  sendSse(res, { type: 'session', sessionId });

  const history = sessions.get(sessionId) || [];
  const messages = [{ role: 'system', content: CFG.systemPrompt }, ...history, { role: 'user', content: job.prompt }];

  const payload = JSON.stringify({
    model: CFG.model,
    messages,
    stream: true,
  });

  const url = new URL(`${CFG.apiBase.replace(/\/$/, '')}/chat/completions`);
  let finished = false;
  const finish = (errMsg, fullText) => {
    if (finished) return;
    finished = true;
    jobs.delete(jobId);
    if (errMsg) {
      sendSse(res, { type: 'error', message: errMsg });
    } else {
      const updated = [...history, { role: 'user', content: job.prompt }, { role: 'assistant', content: fullText }];
      sessions.set(sessionId, updated.slice(-MAX_HISTORY_MSGS));
      sendSse(res, { type: 'done', text: fullText });
    }
    if (!res.writableEnded) res.end();
  };

  const apiReq = https.request(
    {
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    },
    (apiRes) => {
      if (apiRes.statusCode !== 200) {
        let errBody = '';
        apiRes.on('data', (c) => (errBody += c));
        apiRes.on('end', () => finish(`xAI API HTTP ${apiRes.statusCode}: ${errBody.slice(0, 300)}`, ''));
        return;
      }

      let buf = '';
      let fullText = '';
      apiRes.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (dataStr === '[DONE]') {
            return finish('', fullText);
          }
          try {
            const parsed = JSON.parse(dataStr);
            const delta = parsed.choices?.[0]?.delta?.content || '';
            if (delta) {
              fullText += delta;
              sendSse(res, { type: 'delta', text: delta });
            }
          } catch (_) {}
        }
      });
      apiRes.on('end', () => finish('', fullText));
    }
  );

  job.upstreamReq = apiReq;
  apiReq.on('error', (err) => {
    if (job.cancelled) return finish('Cancelled by user', '');
    finish(err.message, '');
  });

  res.on('close', () => {
    if (!finished && job.upstreamReq) {
      job.cancelled = true;
      job.upstreamReq.destroy();
    }
  });

  apiReq.write(payload);
  apiReq.end();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    return res.end();
  }

  if (req.method === 'GET' && (url.pathname === '/api/status' || url.pathname === '/api/health')) {
    const hasKey = Boolean(process.env.XAI_API_KEY || CFG.apiKey);
    return sendJson(res, 200, {
      ok: true,
      mode: 'grok-api',
      model: CFG.model,
      busy: jobs.size > 0,
      dsh: { found: hasKey },
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/hello') {
    res.writeHead(204, corsHeaders());
    return res.end();
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const jobId = crypto.randomUUID();
        jobs.set(jobId, {
          prompt: String(data.prompt || ''),
          sessionId: data.sessionId ? String(data.sessionId) : null,
          upstreamReq: null,
          cancelled: false,
        });
        sendJson(res, 200, { ok: true, jobId });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/cancel') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const job = jobs.get(data.jobId);
        if (job) {
          job.cancelled = true;
          if (job.upstreamReq) job.upstreamReq.destroy();
          jobs.delete(data.jobId);
        }
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const jobId = url.searchParams.get('jobId');
    const job = jobs.get(jobId);
    if (!job) return sendJson(res, 404, { ok: false, error: 'Unknown jobId' });

    res.writeHead(
      200,
      corsHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
    );
    return streamGrokCompletion(jobId, job, res);
  }

  return serveStatic(url.pathname, res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Grok Office Bridge] Listening on http://127.0.0.1:${PORT} (model=${CFG.model})`);
});

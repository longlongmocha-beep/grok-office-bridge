/* Grok Assistant · Taskpane UI logic */
(function () {
    'use strict';

    var BASE = (function () {
        try {
            var e = decodeURI(location.toString());
            return e.substring(0, e.lastIndexOf('/'));
        } catch (err) { return 'http://127.0.0.1:39177/ui'; }
    })();
    var API = (typeof dshApiBase === 'function') ? dshApiBase() : BASE.replace(/\/ui$/, '');

    var $ = function (id) { return document.getElementById(id); };
    var chatEl = $('chat'), inputEl = $('input'), sendBtn = $('btnSend'), stopBtn = $('btnStop');
    var connDot = $('conn').querySelector('.dot'), connText = $('connText');
    var selInfo = $('selInfo'), withSel = $('withSel'), hintEl = $('hint'), emptyEl = $('empty');
    var hostLabel = $('hostLabel');

    var state = { sessionId: null, busy: false, jobId: null, es: null };
    var SKEY = 'dshwps.session';

    /* ------------------------------------------------------------ 宿主信息 */

    function hostInfo() {
        var kind = 'unknown', name = '', path = '';
        try {
            kind = dshAppKind();
            var info = dshDocInfo();
            name = info.name; path = info.path;
        } catch (e) { }
        return { kind: kind, name: name, path: path };
    }

    function kindLabel(kind) {
        return kind === 'et' ? 'WPS Spreadsheets' : kind === 'wpp' ? 'WPS Presentation' : kind === 'wps' ? 'WPS Writer' : 'WPS Office';
    }

    /* ---------------------------------------------------------------- 状态 */

    function setConn(cls, text) {
        connDot.className = 'dot ' + cls;
        connText.textContent = text;
    }

    function checkStatus() {
        fetch(API + '/api/status')
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (!d || !d.ok) throw new Error('bad');
                if (!d.dsh || !d.dsh.found) {
                    setConn('err', 'Bridge connected, but XAI_API_KEY / CLI backend not ready');
                } else {
                    setConn('ok', 'Ready · ' + d.model + ' · ' + (d.busy ? 'Working' : 'Idle'));
                }
            })
            .catch(function () {
                setConn('err', 'Local bridge offline (run: npm start)');
            });
    }

    /* ---------------------------------------------------------------- 界面 */

    function scrollBottom() {
        chatEl.scrollTop = chatEl.scrollHeight;
    }

    function clearEmpty() {
        if (emptyEl && emptyEl.parentNode) emptyEl.parentNode.removeChild(emptyEl);
        emptyEl = null;
    }

    function addBubble(role, text, metaHtml) {
        clearEmpty();
        var wrap = document.createElement('div');
        wrap.className = 'msg ' + role;
        var b = document.createElement('div');
        b.className = 'bubble';
        b.textContent = text || '';
        wrap.appendChild(b);
        if (metaHtml) {
            var m = document.createElement('div');
            m.className = 'meta';
            m.innerHTML = metaHtml;
            wrap.appendChild(m);
        }
        chatEl.appendChild(wrap);
        scrollBottom();
        return { wrap: wrap, bubble: b };
    }

    function metaFor(ai) {
        return '<a data-act="insert">Insert</a><a data-act="copy">Copy</a>';
    }

    chatEl.addEventListener('click', function (ev) {
        var t = ev.target;
        if (!t || t.tagName !== 'A') return;
        var act = t.getAttribute('data-act');
        var bubble = t.closest('.msg').querySelector('.bubble');
        if (!bubble) return;
        var text = bubble.textContent || '';
        if (act === 'copy') {
            copyText(text);
        } else if (act === 'insert') {
            var ok = false;
            try { ok = dshInsertText(text); } catch (e) { ok = false; }
            hint(ok ? 'Inserted into document' : 'Insert failed: click inside the document first');
        }
    });

    function copyText(text) {
        try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            hint('Copied');
        } catch (e) {
            hint('Copy failed');
        }
    }

    var hintTimer = null;
    function hint(msg) {
        hintEl.textContent = msg;
        if (hintTimer) clearTimeout(hintTimer);
        hintTimer = setTimeout(function () { hintEl.textContent = 'Ctrl+Enter to send'; }, 2600);
    }

    /* ------------------------------------------------------------ 提示词构造 */

    var QUICK = {
        polish: 'Polish the following text to be clearer and more professional while preserving the original meaning and structure.',
        translate: 'Translate the following text into natural, accurate English, preserving technical terms and numbers.',
        summary: 'Summarize the following text in up to 5 concise bullet points.',
        expand: 'Expand the following text (~1.5x length) with clearer detail while keeping all original facts and tone.',
        explain: 'Explain the meaning and key concepts of the following text in plain language.',
        table: 'Organize the following information into a clean Markdown table with concise headers.'
    };

    function buildPrompt(userText, sel, info) {
        var parts = [];
        parts.push('You are an AI writing assistant embedded in ' + kindLabel(info.kind) + ', helping edit "' + (info.name || 'Untitled') + '".');
        if (sel) {
            parts.push('[Selected Text]\n' + sel + '\n[/Selected Text]');
        }
        parts.push('[Request]\n' + userText);
        parts.push('Output only the final result ready to paste back into the document. Do not add preamble or wrap the entire response in a code fence.');
        return parts.join('\n\n');
    }

    /* -------------------------------------------------------------- 发送流程 */

    function setBusy(b) {
        state.busy = b;
        sendBtn.disabled = b;
        sendBtn.textContent = b ? 'Generating...' : 'Send';
        stopBtn.hidden = !b;
        inputEl.disabled = false;
    }

    function streamJob(jobId, onDelta, onDone) {
        var es = new EventSource(API + '/api/stream?jobId=' + encodeURIComponent(jobId));
        state.es = es;
        var finished = false;
        es.onmessage = function (ev) {
            var d;
            try { d = JSON.parse(ev.data); } catch (e) { return; }
            if (d.type === 'session' && d.sessionId) {
                state.sessionId = d.sessionId;
                try { localStorage.setItem(SKEY, d.sessionId); } catch (e) { }
            } else if (d.type === 'delta') {
                onDelta(d.text || '');
            } else if (d.type === 'done') {
                finished = true;
                es.close();
                onDone(d.error || '', d.text || '');
            } else if (d.type === 'error') {
                finished = true;
                es.close();
                onDone(d.message || 'Unknown error', '');
            }
        };
        es.onerror = function () {
            if (finished) return;
            es.close();
            onDone('Connection to local bridge interrupted', '');
        };
    }

    function send(userText, opts) {
        opts = opts || {};
        if (state.busy) { hint('Still generating, please wait'); return; }
        var text = String(userText || inputEl.value || '').trim();
        if (!text) { hint('Enter a prompt first'); inputEl.focus(); return; }

        var info = hostInfo();
        var sel = '';
        if (withSel.checked && !opts.noSelection) {
            try { sel = dshGetSelectionText(); } catch (e) { sel = ''; }
            sel = (sel || '').replace(/\r/g, '').trim();
            if (sel.length > 20000) sel = sel.slice(0, 20000) + '\n... (truncated)';
        }

        var label = '[' + kindLabel(info.kind) + (info.name ? ' · ' + info.name : '') + '] ' + text;
        if (sel) label += '\n(with ' + sel.length + ' selected chars)';
        addBubble('me', label);
        inputEl.value = '';
        setBusy(true);

        var ai = addBubble('ai', '');
        var acc = '';
        var cursor = document.createElement('span');
        cursor.className = 'typing';
        ai.bubble.appendChild(cursor);

        var payload = {
            prompt: buildPrompt(text, sel, info),
            sessionId: state.sessionId,
            cwd: info.path || '',
            title: info.name || ''
        };

        fetch(API + '/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        }).then(function (r) { return r.json(); }).then(function (d) {
            if (!d || !d.ok) throw new Error((d && d.error) || 'Request failed');
            state.jobId = d.jobId;
            streamJob(d.jobId, function (delta) {
                acc += delta;
                cursor.remove();
                ai.bubble.textContent = acc;
                ai.bubble.appendChild(cursor);
                scrollBottom();
            }, function (err, full) {
                cursor.remove();
                var finalText = (full || acc || '').trim();
                ai.bubble.textContent = finalText;
                if (err) {
                    ai.wrap.className = 'msg ai err';
                    ai.bubble.textContent = err;
                } else if (finalText) {
                    var m = document.createElement('div');
                    m.className = 'meta';
                    m.innerHTML = metaFor(true);
                    ai.wrap.appendChild(m);
                }
                setBusy(false);
                checkStatus();
                scrollBottom();
            });
        }).catch(function (e) {
            cursor.remove();
            ai.bubble.textContent = String((e && e.message) || e);
            ai.wrap.className = 'msg ai err';
            setBusy(false);
            setConn('err', 'Local bridge offline (run: npm start)');
        });
    }

    /* ----------------------------------------------------------- 选区与动作 */

    function refreshSelInfo() {
        try {
            var s = dshGetSelectionText() || '';
            s = s.replace(/\r/g, '');
            selInfo.textContent = s.trim() ? (s.trim().length + ' chars selected') : 'No selection';
        } catch (e) {
            selInfo.textContent = '';
        }
    }

    function runQuick(act) {
        var txt = QUICK[act] || act;
        send(txt, {});
    }

    /* ------------------------------------------------------------ 事件绑定 */

    $('chips').addEventListener('click', function (ev) {
        var chip = ev.target.closest('.chip');
        if (!chip) return;
        runQuick(chip.getAttribute('data-act'));
    });

    sendBtn.addEventListener('click', function () { send(); });
    inputEl.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
            ev.preventDefault();
            send();
        }
    });

    $('btnNew').addEventListener('click', function () {
        state.sessionId = null;
        try { localStorage.removeItem(SKEY); } catch (e) { }
        while (chatEl.firstChild) chatEl.removeChild(chatEl.firstChild);
        emptyEl = null;
        location.reload();
    });

    stopBtn.addEventListener('click', function () {
        if (!state.jobId) return;
        fetch(API + '/api/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId: state.jobId })
        }).catch(function () { });
        hint('Stop requested');
    });

    $('btnSel').addEventListener('click', function () {
        refreshSelInfo();
        try {
            var s = (dshGetSelectionText() || '').replace(/\r/g, '').trim();
            if (s) hint('Read ' + s.length + ' chars');
            else hint('No selection found');
        } catch (e) { hint('Failed to read selection'); }
    });

    /* ----------------------------------------------- 功能区按钮转发的动作 */

    function pollPendingAction() {
        var act = '';
        try {
            act = window.Application.PluginStorage.getItem('dsh_pending_action') || '';
        } catch (e) { act = ''; }
        if (!act) return;
        try { window.Application.PluginStorage.setItem('dsh_pending_action', ''); } catch (e) { }
        if (act === '__new__') {
            state.sessionId = null;
            try { localStorage.removeItem(SKEY); } catch (e) { }
            hint('Started new chat');
            return;
        }
        if (act === 'ask') {
            inputEl.focus();
            hint('Type your question below');
            return;
        }
        if (QUICK[act]) {
            setTimeout(function () { runQuick(act); }, 120);
        }
    }

    /* ------------------------------------------------------------------ 启动 */

    hostLabel.textContent = kindLabel(hostInfo().kind);
    try { state.sessionId = localStorage.getItem(SKEY) || null; } catch (e) { }
    try { if (typeof dshBeacon === 'function') dshBeacon('taskpane'); } catch (e) { }
    setBusy(false);
    checkStatus();
    setInterval(checkStatus, 20000);
    setInterval(pollPendingAction, 700);
    setTimeout(refreshSelInfo, 300);
    document.addEventListener('mouseup', function () { setTimeout(refreshSelInfo, 60); });
})();

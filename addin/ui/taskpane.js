/* DSH 助手 · taskpane 逻辑 */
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
        return kind === 'et' ? 'WPS 表格' : kind === 'wpp' ? 'WPS 演示' : kind === 'wps' ? 'WPS 文字' : 'WPS';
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
                    setConn('err', '已连本地桥，但未找到 DSH 桌面端');
                } else {
                    setConn('ok', '已就绪 · ' + d.model + ' · ' + (d.busy ? '处理中' : '空闲'));
                }
            })
            .catch(function () {
                setConn('err', '本地桥未启动（请运行 启动DSH桥.cmd）');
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
        return '<a data-act="insert">插入文档</a><a data-act="copy">复制</a>';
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
            hint(ok ? '已插入到文档' : '插入失败，请先点回文档定位光标');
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
            hint('已复制');
        } catch (e) {
            hint('复制失败');
        }
    }

    var hintTimer = null;
    function hint(msg) {
        hintEl.textContent = msg;
        if (hintTimer) clearTimeout(hintTimer);
        hintTimer = setTimeout(function () { hintEl.textContent = 'Ctrl+Enter 发送'; }, 2600);
    }

    /* ------------------------------------------------------------ 提示词构造 */

    var QUICK = {
        polish: '润色以下内容：更通顺、更专业，保持原意、结构与篇幅基本不变。',
        translate: '把以下内容翻译成英文，要求准确、地道，保留专有名词与数字。',
        summary: '用不超过 5 条要点总结以下内容。',
        expand: '把以下内容扩写得更完整（约 1.5 倍篇幅），保持原有语气与全部事实。',
        explain: '解释以下内容的含义与关键概念，用通俗易懂的语言。',
        table: '把以下内容整理成 Markdown 表格，列名简洁。'
    };

    function buildPrompt(userText, sel, info) {
        var parts = [];
        parts.push('你是嵌入在 ' + kindLabel(info.kind) + ' 里的中文写作助手，正在协助处理文档《' + (info.name || '未命名文档') + '》。');
        if (sel) {
            parts.push('【选中内容开始】\n' + sel + '\n【选中内容结束】');
        }
        parts.push('【用户请求】\n' + userText);
        parts.push('要求：直接输出最终结果本身，可被原样粘贴回文档；不要复述任务、不要输出"好的/以下是"之类的开场白、不要用 ``` 代码块包裹整段结果。若任务是改写，给出完整改写后的文本。');
        return parts.join('\n\n');
    }

    /* -------------------------------------------------------------- 发送流程 */

    function setBusy(b) {
        state.busy = b;
        sendBtn.disabled = b;
        sendBtn.textContent = b ? '生成中…' : '发送';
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
                onDone(d.message || '未知错误', '');
            }
        };
        es.onerror = function () {
            if (finished) return;
            es.close();
            onDone('与本地桥的连接中断', '');
        };
    }

    function send(userText, opts) {
        opts = opts || {};
        if (state.busy) { hint('正在生成，请稍候'); return; }
        var text = String(userText || inputEl.value || '').trim();
        if (!text) { hint('先写点什么吧'); inputEl.focus(); return; }

        var info = hostInfo();
        var sel = '';
        if (withSel.checked && !opts.noSelection) {
            try { sel = dshGetSelectionText(); } catch (e) { sel = ''; }
            sel = (sel || '').replace(/\r/g, '').trim();
            if (sel.length > 20000) sel = sel.slice(0, 20000) + '\n…（已截断）';
        }

        var label = '【' + kindLabel(info.kind) + (info.name ? '·' + info.name : '') + '】' + text;
        if (sel) label += '\n（附选中内容 ' + sel.length + ' 字）';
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
            if (!d || !d.ok) throw new Error((d && d.error) || '请求失败');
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
            setConn('err', '本地桥未启动（请运行 启动DSH桥.cmd）');
        });
    }

    /* ----------------------------------------------------------- 选区与动作 */

    function refreshSelInfo() {
        try {
            var s = dshGetSelectionText() || '';
            s = s.replace(/\r/g, '');
            selInfo.textContent = s.trim() ? ('选中 ' + s.trim().length + ' 字') : '未选中';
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
        hint('已请求停止');
    });

    $('btnSel').addEventListener('click', function () {
        refreshSelInfo();
        try {
            var s = (dshGetSelectionText() || '').replace(/\r/g, '').trim();
            if (s) hint('已读取 ' + s.length + ' 字');
            else hint('未读取到选中内容');
        } catch (e) { hint('读取失败'); }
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
            hint('已开始新会话');
            return;
        }
        if (act === 'ask') {
            inputEl.focus();
            hint('在下方输入你的问题');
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

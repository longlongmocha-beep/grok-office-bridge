/* DSH × WPS 加载项公共工具：宿主对象、选区读写、URL 推导 */

var DSH_Enum = {
    msoCTPDockPositionLeft: 0,
    msoCTPDockPositionRight: 2
};

/** 当前 WPS 应用对象（不同版本下可能是 window.Application 或 window.wps） */
function dshHost() {
    try {
        if (window.Application && window.Application.ActiveDocument !== undefined) return window.Application;
    } catch (e) { }
    if (window.Application) return window.Application;
    if (window.wps) return window.wps;
    return null;
}

/** 当前宿主类型：wps(文字) / et(表格) / wpp(演示) / unknown */
function dshAppKind() {
    var a = dshHost();
    if (!a) return 'unknown';
    try { if (a.ActiveWorkbook) return 'et'; } catch (e) { }
    try { if (a.ActivePresentation) return 'wpp'; } catch (e) { }
    try { if (a.ActiveDocument && a.ActiveDocument.Content !== undefined) return 'wps'; } catch (e) { }
    try { if (a.ActiveDocument) return 'wps'; } catch (e) { }
    return 'unknown';
}

function dshAppLabel() {
    switch (dshAppKind()) {
        case 'wps': return 'WPS 文字';
        case 'et': return 'WPS 表格';
        case 'wpp': return 'WPS 演示';
        default: return 'WPS';
    }
}

/** 加载项的根 URL（用于创建 taskpane / 调接口） */
function dshBaseUrl() {
    try {
        var e = decodeURI(document.location.toString());
        if (e.indexOf('/') >= 0) return e.substring(0, e.lastIndexOf('/'));
    } catch (err) { }
    return 'http://127.0.0.1:39177';
}

/** 当前文档名 / 所在目录 */
function dshDocInfo() {
    var a = dshHost();
    var out = { name: '', path: '', kind: dshAppKind() };
    if (!a) return out;
    var doc = null;
    try { doc = a.ActiveDocument || a.ActiveWorkbook || a.ActivePresentation; } catch (e) { }
    if (!doc) return out;
    try { out.name = doc.Name || ''; } catch (e) { }
    try { out.path = doc.Path || ''; } catch (e) { }
    if (!out.path) {
        try { out.path = doc.FullName ? String(doc.FullName).replace(/[\\\/][^\\\/]*$/, '') : ''; } catch (e) { }
    }
    return out;
}

/** 读取当前选中内容（失败返回空串） */
function dshGetSelectionText() {
    var a = dshHost();
    if (!a) return '';
    var kind = dshAppKind();
    try {
        if (kind === 'et') {
            var v = a.Selection.Value2;
            return v === null || v === undefined ? '' : String(v);
        }
    } catch (e) { }
    try {
        if (kind === 'wpp') {
            return String(a.ActiveWindow.Selection.TextRange.Text || '');
        }
    } catch (e) { }
    try {
        return String(a.Selection.Text || '');
    } catch (e) { }
    try {
        return String(a.Selection.Range.Text || '');
    } catch (e) { }
    return '';
}

/** 在光标处插入文本，返回是否成功 */
function dshInsertText(text) {
    var a = dshHost();
    if (!a || !text) return false;
    var kind = dshAppKind();
    var tries = [];
    if (kind === 'et') {
        tries = [
            function () { a.Selection.Value2 = text; },
            function () { a.ActiveSheet.Range(a.Selection.Address).Value2 = text; }
        ];
    } else if (kind === 'wpp') {
        tries = [
            function () { a.ActiveWindow.Selection.TextRange.Text = text; }
        ];
    } else {
        tries = [
            function () { a.Selection.TypeText(text); },
            function () { a.Selection.Range.Text = text; },
            function () { a.Selection.InsertAfter(text); },
            function () { a.ActiveDocument.Range(a.Selection.Range.Start, a.Selection.Range.End).Text = text; }
        ];
    }
    for (var i = 0; i < tries.length; i++) {
        try {
            tries[i]();
            // WPS 有时需要触发一次重绘
            try { var r = a.Selection.Range; if (r) r.Select(); } catch (e) { }
            return true;
        } catch (e) { }
    }
    return false;
}

/**
 * 本地桥地址。
 * 加载项是「本地安装」形态，页面一般以 file:// 打开，所以要显式指向本地桥；
 * 如果页面本身就是桥服务托管的（在线形态），则直接用同源地址。
 * 修改端口时改这里的 39177，并同步 bridge/config.json。
 */
function dshApiBase() {
    try {
        if (window.DSH_BRIDGE_URL) return window.DSH_BRIDGE_URL;
        if (location.protocol === 'http:' && /127\.0\.0\.1|localhost/.test(location.hostname)) {
            return location.origin;
        }
    } catch (e) { }
    return 'http://127.0.0.1:39177';
}

/** 加载成功信标：让本地桥的日志能证明「加载项真的在 WPS 里跑起来了」 */
function dshBeacon(kind) {
    try {
        var img = new Image();
        img.src = dshApiBase() + '/api/hello?kind=' + encodeURIComponent(kind) + '&v=1.0.0&t=' + Date.now();
    } catch (e) { }
}

/** 首次加载时自动打开右侧面板，让「接入」是可见的 */
function dshAutoOpenPane() {
    try {
        var a = dshHost();
        if (!a) return;
        if (a.PluginStorage.getItem('dsh_auto_opened')) return;
        a.PluginStorage.setItem('dsh_auto_opened', '1');
        setTimeout(function () { dshToggleTaskPane(''); }, 600);
    } catch (e) { }
}

/** 显示/切换 taskpane */
function dshToggleTaskPane(pendingAction) {
    var a = dshHost();
    if (!a) return;
    try {
        if (pendingAction) a.PluginStorage.setItem('dsh_pending_action', pendingAction);
    } catch (e) { }
    var tsId = null;
    try { tsId = a.PluginStorage.getItem('dsh_taskpane_id'); } catch (e) { }
    if (!tsId) {
        var pane = a.CreateTaskPane(dshBaseUrl() + '/ui/taskpane.html');
        try { a.PluginStorage.setItem('dsh_taskpane_id', pane.ID); } catch (e) { }
        pane.Visible = true;
        try {
            if (a.Enum && a.Enum.msoCTPDockPositionRight !== undefined) {
                pane.DockPosition = a.Enum.msoCTPDockPositionRight;
            }
        } catch (e) { }
        return;
    }
    try {
        var tp = a.GetTaskPane(tsId);
        if (!tp) throw new Error('stale');
        if (pendingAction) {
            // 带动作调用（功能区快捷键）时只负责把面板显示出来，不要反向隐藏
            tp.Visible = true;
        } else {
            tp.Visible = !tp.Visible;
        }
    } catch (e) {
        // taskpane 已失效（文档切换/重载）：重新创建
        try {
            var pane2 = a.CreateTaskPane(dshBaseUrl() + '/ui/taskpane.html');
            a.PluginStorage.setItem('dsh_taskpane_id', pane2.ID);
            pane2.Visible = true;
        } catch (e2) { }
    }
}

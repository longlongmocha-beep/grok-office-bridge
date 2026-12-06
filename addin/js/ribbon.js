/* 功能区（ribbon）回调：在加载项的 index.html 上下文里执行 */

function OnAddinLoad(ribbonUI) {
    try {
        if (typeof (window.Application.ribbonUI) != "object") {
            window.Application.ribbonUI = ribbonUI;
        }
    } catch (e) { }
    try {
        if (typeof (window.Application.Enum) != "object") {
            window.Application.Enum = DSH_Enum;
        }
    } catch (e) { }
    try {
        window.Application.PluginStorage.setItem("dsh_pending_action", "");
    } catch (e) { }
    dshBeacon('ribbon');
    dshAutoOpenPane();
    return true;
}

function OnAction(control) {
    var id = control.Id;
    switch (id) {
        case "btnOpenPane":
            dshToggleTaskPane("");
            break;
        case "btnNewChat":
            dshToggleTaskPane("__new__");
            break;
        case "btnAsk":
            dshToggleTaskPane("ask");
            break;
        case "btnPolish":
            dshToggleTaskPane("polish");
            break;
        case "btnTranslate":
            dshToggleTaskPane("translate");
            break;
        case "btnSummary":
            dshToggleTaskPane("summary");
            break;
        default:
            break;
    }
    return true;
}

function GetImage(control) {
    switch (control.Id) {
        case "btnOpenPane": return "images/logo.svg";
        case "btnNewChat": return "images/new.svg";
        case "btnAsk": return "images/ask.svg";
        case "btnPolish": return "images/polish.svg";
        case "btnTranslate": return "images/translate.svg";
        case "btnSummary": return "images/summary.svg";
        default: return "images/logo.svg";
    }
}

function GetVisible(control) { return true; }
function GetEnabled(control) { return true; }

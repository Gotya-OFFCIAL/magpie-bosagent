#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
BosAgent 网页扫码登录（实验版 v2，SDK 模式）
- 本机 127.0.0.1:13358 网页显示二维码 + 6 位码
- 手机 BosAgent App 扫码 → 电脑自动 confirm（SDK 内部签名）
- 绑定成功后从 SDK 的 meta.db 导出凭据（userId/deviceId/privateKeyPem/pcBindingId）
"""
import base64
import json
import os
import sqlite3
import sys
import threading
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOOL_DIR = os.path.dirname(os.path.abspath(__file__))
REGION = (sys.argv[1] if len(sys.argv) > 1 else "cn").lower()
REGIONS = {
    "cn": {
        "label": "BosAgent 国内版",
        "host": "https://bos-agent-api.bosagent.cn",
        "dll": os.path.join(TOOL_DIR, "bos_sdk.dll"),
        "fallback_dll": r"D:\bosagent-re\cn\app\resources\bos-sdk\win32-x64\bos_sdk.dll",
        "root": r"D:\bosagent-re\bos-login-root",
        "qr_base": "https://bosagent.cn/pair",
        "port": 13358,
        "creds_file": "bosagent-creds-cn.json",
    },
    "global": {
        "label": "BosAgent 海外版",
        "host": "https://bos-agent-api.bosagent.ai",
        "dll": os.path.join(TOOL_DIR, "bos_sdk_global.dll"),
        "fallback_dll": r"D:\bosagent-re\global\app\resources\bos-sdk\win32-x64\bos_sdk.dll",
        "root": r"D:\bosagent-re\bos-login-root-global",
        "qr_base": "https://bosagent.ai/pair",
        "port": 13359,
        "creds_file": "bosagent-creds-global.json",
    },
}
CFG = REGIONS[REGION]
HOST = CFG["host"]
UA = "Bos/0.3.19 (SDK/0.3.19,main+f336f007c779) Microsoft-x64##Windows 10.0.26100"
PORT = CFG["port"]
DLL = CFG["dll"] if os.path.exists(CFG["dll"]) else CFG["fallback_dll"]
ROOT = CFG["root"]
QR_BASE = CFG["qr_base"]

STATE = {"phase": "init", "round": None, "error": None, "log": [], "creds": None, "events": []}
LOCK = threading.Lock()
SDK = None
EV_TYPE = None
FN_TYPE = None
EV_CB = None
FN_CB = None


def log(msg):
    with LOCK:
        STATE["log"].append(f"{time.strftime('%H:%M:%S')} {msg}")
        STATE["log"] = STATE["log"][-100:]
    print(msg, flush=True)


def api_post(path, body):
    req = urllib.request.Request(
        HOST + path, data=json.dumps(body).encode(),
        headers={"content-type": "application/json", "user-agent": UA, "platform": "win"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            t = r.read().decode("utf-8", "replace")
            try:
                return r.status, json.loads(t)
            except Exception:
                return r.status, {"raw": t[:200]}
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8", "replace"))
        except Exception:
            return e.code, {"raw": "http error"}


def on_event(s):
    """sdk_init 回调：void(const char* json)"""
    try:
        j = json.loads(s.decode("utf-8", "replace"))
        t = j.get("type")
        with LOCK:
            STATE["events"].append(j)
            STATE["events"] = STATE["events"][-40:]
        if t == 11:
            d = j.get("data") or {}
            r = STATE.get("round")
            if r and d.get("binding_code") and d.get("binding_code") != r.get("binding_code"):
                log(f"SDK 事件11: 轮次变化 code={d.get('binding_code')} pc_binding_id={d.get('pc_binding_id')}")
            if d.get("pc_binding_id") and d.get("pc_binding_id") != "0":
                log(f"SDK 事件11: pc_binding_id={d.get('pc_binding_id')}")
        elif t in (20, 24, 38, 41, 33):
            log(f"SDK 事件{t}: {json.dumps(j, ensure_ascii=False)[:300]}")
    except Exception as e:
        log(f"event parse err: {e}")


def on_func(i, s):
    """register_func_call 回调：void(int, const char*)"""
    pass


def init_sdk():
    global SDK
    import ctypes
    os.makedirs(ROOT, exist_ok=True)
    idf = os.path.join(ROOT, "install_id.txt")
    iid = open(idf).read().strip() if os.path.exists(idf) else str(uuid.uuid4())
    if not os.path.exists(idf):
        open(idf, "w").write(iid)
    SDK = ctypes.WinDLL(DLL)
    SDK.sdk_init.restype = ctypes.c_int
    SDK.sdk_init.argtypes = [ctypes.c_char_p, EV_TYPE, ctypes.c_void_p]
    SDK.register_func_call.restype = None
    SDK.register_func_call.argtypes = [FN_TYPE]
    SDK.bos_pc_binding_qrcode.restype = ctypes.c_char_p
    SDK.bos_pc_binding_qrcode.argtypes = [ctypes.c_char_p]
    SDK.bos_pc_binding_confirm.restype = ctypes.c_char_p
    SDK.bos_pc_binding_confirm.argtypes = [ctypes.c_char_p]
    SDK.free_string.restype = None
    SDK.free_string.argtypes = [ctypes.c_char_p]
    cfg = {"installId": iid, "app_version": "0.3.19", "language": "zh-CN",
           "manufacturer": "Microsoft-x64##Windows 10.0.26100", "root_dir": ROOT,
           "device_request": json.dumps({"platform": "win", "hash_str": "bos-pc-install:" + iid}),
           "close_console_log": 1}
    global EV_CB, FN_CB
    EV_CB = EV_TYPE(on_event)
    FN_CB = FN_TYPE(on_func)
    rc = SDK.sdk_init(json.dumps(cfg).encode(), EV_CB, ctypes.pointer(ctypes.c_uint64(0)))
    SDK.register_func_call(FN_CB)
    log(f"sdk_init -> {rc}")
    if rc != 0:
        raise RuntimeError(f"sdk_init 返回 {rc}")


def sdk_round():
    raw = SDK.bos_pc_binding_qrcode(b"{}") or b""
    j = json.loads(raw.decode("utf-8", "replace"))
    if j.get("code") != 0:
        raise RuntimeError(f"qrcode code={j.get('code')}")
    return j["data"]


def sdk_confirm(request_id, decision=1):
    raw = SDK.bos_pc_binding_confirm(json.dumps({"request_id": str(request_id), "decision": decision}).encode()) or b""
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except Exception:
        return {"raw": raw[:200].decode("utf-8", "replace")}


def read_meta():
    p = os.path.join(ROOT, "meta.db")
    if not os.path.exists(p):
        return {}
    try:
        db = sqlite3.connect(p)
        rows = dict(db.execute("select name, value from cache").fetchall())
        db.close()
        return rows
    except Exception:
        # WAL 锁：拷贝再读
        import shutil, tempfile
        d = tempfile.mkdtemp()
        try:
            shutil.copy(p, os.path.join(d, "meta.db"))
            for suf in ("-wal", "-shm"):
                if os.path.exists(p + suf):
                    shutil.copy(p + suf, os.path.join(d, "meta.db" + suf))
            db = sqlite3.connect(os.path.join(d, "meta.db"))
            rows = dict(db.execute("select name, value from cache").fetchall())
            db.close()
            return rows
        finally:
            shutil.rmtree(d, ignore_errors=True)


def worker():
    try:
        init_sdk()
        device_id = None
        while True:
            r = STATE.get("round")
            need_new = (not r) or (r.get("expires_ts", 0) < time.time() and r.get("status_seen") not in (7,))
            if need_new:
                d = sdk_round()
                payload = d["qrcode_payload"]
                content = QR_BASE + "#v1=" + base64.urlsafe_b64encode(
                    json.dumps(payload, separators=(",", ":")).encode()).decode().rstrip("=")
                exp = time.time() + 115
                try:
                    from datetime import datetime
                    exp = datetime.strptime(d["qr_expires_at"].replace("Z", "+0000"), "%Y-%m-%dT%H:%M:%S.%f%z").timestamp()
                except Exception:
                    pass
                r = {"pc_device_id": d["pc_device_id"], "scan_token": d.get("scan_token", ""),
                     "binding_code": d["binding_code"], "qr_content": content, "expires_ts": exp,
                     "status_seen": d.get("status", 1), "confirm_tried": False}
                device_id = d["pc_device_id"]
                STATE["round"] = r
                log(f"新的一轮绑定(SDK): code={r['binding_code']} device={device_id}")
            st, j = api_post("/pc/binding/scan_status", {"pc_device_id": r["pc_device_id"], "scan_token": r["scan_token"]})
            data = (j or {}).get("data") or {}
            status = data.get("status")
            if status != r.get("status_seen"):
                log(f"scan_status -> {status} :: {json.dumps(data, ensure_ascii=False)[:300]}")
                r["status_seen"] = status
            if status == 1:
                STATE["phase"] = "waiting"
            elif status == 7:
                STATE["phase"] = "scanned"
                if not r.get("confirm_tried"):
                    r["confirm_tried"] = True
                    rid = data.get("request_id")
                    resp = sdk_confirm(rid, 1)
                    log(f"SDK confirm({rid}) -> {json.dumps(resp, ensure_ascii=False)[:400]}")
                    STATE["confirm_resp"] = resp
                    STATE["phase"] = "confirming"
                    time.sleep(2)
                    meta = read_meta()
                    if meta.get("login") and meta.get("auth_private_key"):
                        login = json.loads(meta["login"])
                        creds = {
                            "userId": str(login.get("id") or login.get("bos_id") or ""),
                            "deviceId": str(meta.get("device_id", "")),
                            "privateKeyPem": meta.get("auth_private_key", ""),
                            "pcBindingId": str(meta.get("pc_binding_id", "")),
                            "email": login.get("email", ""),
                            "phone": login.get("phone", ""),
                        }
                        STATE["creds"] = creds
                        out = os.path.join(TOOL_DIR, CFG["creds_file"])
                        with open(out, "w", encoding="utf-8") as f:
                            json.dump(creds, f, ensure_ascii=False, indent=2)
                        log(f"凭据已写入 {out} (userId={creds['userId']}, device={creds['deviceId']}, pcBinding={creds['pcBindingId'][:8]}…)")
                        STATE["phase"] = "done"
                        return
            elif status == 3:
                STATE["phase"] = "confirmed"
            elif status == 4:
                STATE["phase"] = "cancelled"
            else:
                STATE["phase"] = f"status_{status}"
        # never reached
    except Exception as e:
        import traceback
        STATE["phase"] = "error"
        STATE["error"] = str(e)
        log("worker err: " + traceback.format_exc()[-500:])


PAGE = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>BosAgent 网页登录（实验）</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#101418;color:#e6edf3;margin:0;display:flex;justify-content:center}
 .wrap{max-width:560px;padding:28px 18px;text-align:center}
 h1{font-size:20px;font-weight:600}
 .qr{background:#fff;padding:10px;border-radius:12px;display:inline-block}
 .qr svg{width:260px;height:260px;display:block}
 .code{font-size:34px;letter-spacing:10px;font-weight:700;margin:14px 0 4px}
 .sub{color:#9aa7b4;font-size:13px}
 #status{margin-top:14px;font-size:15px;color:#7ee2a8}
 pre{text-align:left;background:#161b22;border:1px solid #2d333b;border-radius:8px;padding:10px;font-size:12px;white-space:pre-wrap;word-break:break-all;color:#d2a8ff}
</style></head><body>
<div class="wrap">
 <h1>BosAgent 扫码登录（实验）</h1>
 <p class="sub">用手机 BosAgent App 扫码（或输入 6 位码），扫码后电脑会自动授权</p>
 <div class="qr" id="qrbox"></div>
 <div class="code" id="code">------</div>
 <p class="sub" id="exp"></p>
 <div id="status">连接中…</div>
 <pre id="creds" class="hid"></pre>
</div>
<script>
async function tick(){
  try{
    const j = await (await fetch('/api/state')).json();
    const qr = document.getElementById('qrbox');
    if(j.phase==='done'){ qr.innerHTML=''; document.getElementById('code').textContent='✅'; }
    else if(j.qr_svg){ qr.innerHTML = j.qr_svg; }
    document.getElementById('code').textContent = j.binding_code || '------';
    const left = Math.max(0, Math.ceil(j.expires_in||0));
    document.getElementById('exp').textContent = (j.phase==='done') ? '' : (j.qr_svg ? ('二维码剩余 ' + left + ' 秒，过期自动换新') : '');
    const m = {waiting:'等待手机扫码…', scanned:'已扫码，电脑授权中…', confirming:'已授权，等待凭据落盘…',
               confirmed:'已绑定 ✅', done:'登录成功 ✅ 凭据已生成', cancelled:'已取消/过期，换新码中…',
               init:'正在初始化…', error:'出错：' + (j.error||'')};
    document.getElementById('status').textContent = m[j.phase] || j.phase;
    const c = document.getElementById('creds');
    if(j.creds){ c.classList.remove('hid'); c.textContent = JSON.stringify(j.creds, null, 2); }
  }catch(e){ document.getElementById('status').textContent = '本机服务没响应'; }
}
setInterval(tick, 1500); tick();
</script></body></html>
"""


def qr_svg(text):
    import qrcode
    import qrcode.image.svg
    img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=1)
    s = img.to_string()
    return s.decode("utf-8") if isinstance(s, bytes) else s


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, ctype, body):
        b = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/" or self.path.startswith("/?"):
            return self._send(200, "text/html; charset=utf-8", PAGE)
        if self.path == "/api/state":
            with LOCK:
                r = STATE.get("round") or {}
                j = {"phase": STATE["phase"], "error": STATE.get("error"),
                     "binding_code": r.get("binding_code"), "expires_in": max(0, r.get("expires_ts", 0) - time.time()),
                     "creds": STATE.get("creds")}
                if r and STATE["phase"] != "done":
                    try:
                        j["qr_svg"] = qr_svg(r["qr_content"])
                    except Exception:
                        j["qr_svg"] = None
                return self._send(200, "application/json; charset=utf-8", json.dumps(j, ensure_ascii=False))
        if self.path == "/api/log":
            with LOCK:
                return self._send(200, "text/plain; charset=utf-8", "\n".join(STATE["log"]))
        self._send(404, "text/plain", "not found")


if __name__ == "__main__":
    import ctypes
    ThreadingHTTPServer.allow_reuse_address = False
    EV_TYPE = ctypes.CFUNCTYPE(None, ctypes.c_char_p)
    FN_TYPE = ctypes.CFUNCTYPE(None, ctypes.c_int, ctypes.c_char_p)
    threading.Thread(target=worker, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"打开浏览器访问 http://127.0.0.1:{PORT}/", flush=True)
    srv.serve_forever()

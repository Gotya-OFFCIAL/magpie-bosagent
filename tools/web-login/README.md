# BosAgent 网页扫码登录（免装客户端）

不安装 BosAgent 桌面客户端，在浏览器里扫一次码完成登录，产出插件「粘贴凭据 JSON」所需的全部字段
（`userId` / `deviceId` / `privateKeyPem` / `pcBindingId`）。国内版与海外版都支持，两个账号可以分别绑定。

> 原理与协议逆向记录见主 README 的「免客户端网页扫码登录」一节。私钥只落在本机
> `meta.db` / 凭据 JSON / Magpie 的登录存储里，不经过任何第三方。

## 用法

```powershell
cd tools/web-login

# 国内版（bosagent.cn）——默认端口 13358
python server.py cn

# 海外版（bosagent.ai）——端口 13359
python server.py global
```

浏览器会自动打开（没弹就手动访问 `http://127.0.0.1:13358/` 或 `:13359/`）：

1. 页面显示二维码 + 6 位绑定码（120 秒有效，过期自动换新）。
2. 用手机上对应版本的 BosAgent App 扫码（海外版要用国际版 App），或在 App 里输入 6 位码。
3. 手机确认后，电脑在 1–2 秒内自动授权（`bos_pc_binding_confirm`，SDK 内部签名）。
4. 页面变「登录成功」后，凭据已写入 `bosagent-creds-cn.json` / `bosagent-creds-global.json`。

把 JSON 粘贴进插件登录方式「粘贴 BosAgent 凭据 JSON」：

```powershell
cd D:\NET\Magpie        # 你的 magpie 目录
.\magpie.exe plugin login bosagent-cn      # 选 2，粘贴国内版 JSON
.\magpie.exe plugin login bosagent-global  # 选 2，粘贴海外版 JSON
```

之后桌面客户端可以卸载，账号仍留在 Magpie。

## 依赖

- Windows + Python 3.10+（`pip install qrcode pillow`），仅首次运行需要装。
- `bos_sdk.dll` / `bos_sdk_global.dll`：取自官方安装包
  `BosAgent-0.3.19-win-x64-setup`（`storage.bosagent.cn` / `storage.bosagent.ai`，通过
  `https://bosagent.cn/api/download_link` 可查），版权归 BosAgent 所有，这里仅以与官方客户端
  相同的方式登录你自己的账号。SDK 以 `ctypes` 无界面加载（`sdk_init` → 扫码绑定 → `meta.db`）。

## 工作流程（也适用于想自己实现的人）

```
/public/generate_device_id {platform,hash_str}        → device_id（公开接口）
POST /pc/binding/qrcode {pc_device_id,platform:"win"} → qrcode_payload + scan_token + 6位码（120s）
  二维码内容 = https://bosagent.cn/pair#v1=<base64url(JSON{pc_device_id,qr_token})>
手机 App 扫码 / 输码
POST /pc/binding/scan_status {pc_device_id,scan_token} → status: 1 等待 → 7 已扫码待电脑授权 → 3 已绑定 → 4 取消
SDK bos_pc_binding_confirm('{"request_id":..,"decision":1}')   → pc_binding_id（SDK 内部签名，纯 HTTP 会 400）
登录成功事件后读 meta.db：login / auth_private_key / auth_public_key / pc_binding_id
```

要点：

- `bos-nonce` 每个请求必须随机，复用会返回 `409 Duplicate request`。
- `/pc/binding/*` 的发起与轮询不需要任何 cookie/签名；但**电脑授权这一步必须由 SDK 完成**
  （SDK 在建轮时生成 pc_binding 密钥对并在 confirm 时签名），这也是本工具内嵌 DLL 的原因。
- `sdk_init` 的事件回调签名是 `void(const char* json)`（type 11 轮次状态 / 20 登录成功 / 24 已扫码），
  `register_func_call` 的回调是 `void(int, const char*)`；签名不匹配会直接 segfault。

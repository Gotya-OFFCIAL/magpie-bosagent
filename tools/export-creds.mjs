// Export BosAgent device credentials (for the plugin's "粘贴凭据 JSON" sign-in
// on another machine). Reads %APPDATA%/BosAgent-<region>/host/bos-sdk/meta.db.
//
// Usage (run with Magpie's bundled Bun, which has bun:sqlite):
//   bun.exe export-creds.mjs [cn|global]
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming")
const regions = process.argv[2] ? [process.argv[2]] : ["cn", "global"]

for (const region of regions) {
  const dir = region === "cn" ? "BosAgent-cn" : "BosAgent-global"
  const dbPath = join(appData, dir, "host", "bos-sdk", "meta.db")
  if (!existsSync(dbPath)) {
    console.error(`# ${region}: no meta.db at ${dbPath}`)
    continue
  }
  const db = new Database(dbPath, { readonly: true })
  const map = {}
  for (const r of db.query("SELECT name, value FROM cache").all()) map[r.name] = r.value
  db.close()
  if (!map.login || !map.auth_private_key) {
    console.error(`# ${region}: not signed in`)
    continue
  }
  const login = JSON.parse(map.login)
  const creds = {
    userId: String(login.id ?? login.uid),
    deviceId: String(map.device_id),
    privateKeyPem: String(map.auth_private_key),
    pcBindingId: map.pc_binding_id != null ? String(map.pc_binding_id) : "",
    email: login.email || "",
    phone: login.phone || "",
  }
  console.log(`# ${region} — paste this JSON into: magpie plugin login bosagent-${region}`)
  console.log(JSON.stringify(creds))
}

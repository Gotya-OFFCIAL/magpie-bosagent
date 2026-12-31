// Run BosAgent's daily check-in right now with the accounts already signed in
// to Magpie, and print what the plugin's auth.checkin hook would answer.
//
// Usage (Magpie's bundled Bun):
//   bun.exe checkin.mjs [cn|global]
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { _internal } from "../index.mjs"

const authPath = join(homedir(), ".config", "magpie", "plugin-auth.json")
if (!existsSync(authPath)) {
  console.error(`# no Magpie sign-in store at ${authPath}`)
  process.exit(1)
}
const auths = JSON.parse(readFileSync(authPath, "utf8"))
const regions = process.argv[2] ? [process.argv[2]] : ["cn", "global"]

for (const region of regions) {
  const id = `bosagent-${region}`
  const site = _internal.SITES[id]
  if (!site) {
    console.error(`# unknown region ${region} (use cn or global)`)
    continue
  }
  const creds = _internal.credsOf(auths[id])
  if (!creds) {
    console.error(`# ${id}: not signed in to Magpie (magpie plugin login ${id})`)
    continue
  }
  try {
    const result = await _internal.checkinOf(site, creds)
    console.log(`${id}: ${JSON.stringify(result)}`)
  } catch (e) {
    console.error(`# ${id}: ${String(e?.message ?? e)}`)
  }
}

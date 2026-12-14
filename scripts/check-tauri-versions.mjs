#!/usr/bin/env node
// Fails when an @tauri-apps/* npm package and its Rust crate are not on the
// same major.minor: `tauri build` refuses to bundle in that case, so catch it
// in CI (on Dependabot PRs) instead of on a release tag.
import { readFileSync } from "node:fs";

const lock = readFileSync("src-tauri/Cargo.lock", "utf8");
const crates = {};
for (const m of lock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)) crates[m[1]] = m[2];

const npmLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const mm = (v) => v.split(".").slice(0, 2).join(".");
const bad = [];
for (const [path, info] of Object.entries(npmLock.packages ?? {})) {
  const m = path.match(/^node_modules\/@tauri-apps\/(api|plugin-[a-z-]+)$/);
  if (!m) continue;
  const crate = m[1] === "api" ? "tauri" : `tauri-${m[1]}`;
  const rust = crates[crate];
  if (!rust) continue; // JS-only package (cli) or plugin not used on the Rust side
  const ok = mm(rust) === mm(info.version);
  console.log(`${ok ? "ok      " : "MISMATCH"} ${crate} ${rust}  <->  @tauri-apps/${m[1]} ${info.version}`);
  if (!ok) bad.push(crate);
}
if (bad.length) {
  console.error(`\nTauri npm/Rust minor versions differ (${bad.join(", ")}): bump both sides together.`);
  process.exit(1);
}

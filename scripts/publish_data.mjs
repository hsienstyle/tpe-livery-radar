#!/usr/bin/env node
/**
 * 把自動產生的資料發布到 data 分支（orphan 單一 commit，每次覆蓋）。
 *
 * main 只留程式碼與 data/liveries.json；tpe_live.json / flightaware_snapshot.json /
 * photos_cache.json / history.json（稀有度來訪累積）改存 data 分支根目錄，避免每 15-20 分鐘的自動 commit 洗版 main。
 * 前端從 raw.githubusercontent.com/hsienstyle/tpe-livery-radar/data/<file> 讀取。
 *
 * 用法：
 *   node scripts/publish_data.mjs                      # 發布本機 data/ 三個檔案（Actions 用）
 *   node scripts/publish_data.mjs --only flightaware_snapshot.json   # 只更新快照（Muse cron 用）
 *   node scripts/publish_data.mjs --remote <url> --branch data
 *
 * 合併規則（避免 Muse 快照與 Actions 互相覆蓋遺失）：
 *   發布前先抓遠端 data 分支現況；未指定 --only 的檔案一律保留遠端版；
 *   指定更新的 tpe_live / flightaware_snapshot 若遠端版時間戳較新，保留遠端版；
 *   photos_cache 做 union 合併（本機優先）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
export const DATA_FILES = ["tpe_live.json", "flightaware_snapshot.json", "photos_cache.json", "history.json"];

function argValue(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

export function fileTimestamp(json) {
  if (!json || typeof json !== "object") return 0;
  for (const key of ["generated_at_utc", "generated_at", "updated_at_utc", "updated_at_tpe"]) {
    const t = Date.parse(json[key] || "");
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

/** 回傳應保留的一方：時間戳較新者；相同或無時間戳時用本機版。 */
export function pickNewer(localJson, remoteJson) {
  if (!remoteJson) return localJson;
  if (!localJson) return remoteJson;
  return fileTimestamp(remoteJson) > fileTimestamp(localJson) ? remoteJson : localJson;
}

export function mergePhotos(localJson, remoteJson) {
  return { ...(remoteJson || {}), ...(localJson || {}) };
}

/**
 * history.json 合併：本機與遠端 entries 依 日期+航班+機號 union 去重，只留最近 180 天。
 * 兩邊（Actions 全量發布／Muse 快照發布）都不會互相洗掉已累積的來訪紀錄；
 * 未指定 --only history.json 時 main() 直接保留遠端版，指定時走此 union。
 */
export function mergeHistory(localJson, remoteJson) {
  const keyOf = (e) => `${e?.date || ""}|${String(e?.flight_no || "").toUpperCase()}|${String(e?.reg || "").toUpperCase()}`;
  const byKey = new Map();
  for (const e of [...(remoteJson?.entries || []), ...(localJson?.entries || [])]) {
    if (!e?.date || !e?.flight_no || !e?.reg) continue;
    byKey.set(keyOf(e), e);
  }
  const all = [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || keyOf(a).localeCompare(keyOf(b)));
  const latestDate = all.at(-1)?.date;
  const cutoff = latestDate
    ? new Date(Date.parse(`${latestDate}T00:00:00Z`) - 179 * 86400000).toISOString().slice(0, 10)
    : null;
  const entries = cutoff ? all.filter((e) => e.date >= cutoff) : all;
  const updated =
    [localJson?.updated_at_utc, remoteJson?.updated_at_utc].filter(Boolean).sort().at(-1) ||
    new Date().toISOString();
  return { version: 1, updated_at_utc: updated, retention_days: 180, entries };
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function main() {
  const branch = argValue("--branch", "data");
  let remote = argValue("--remote");
  if (!remote) remote = git(["remote", "get-url", "origin"], ROOT);
  const onlyArg = argValue("--only");
  const only = onlyArg ? onlyArg.split(",").map((s) => s.trim()) : null;
  for (const f of only || []) {
    if (!DATA_FILES.includes(f)) throw new Error(`--only 不支援的檔案: ${f}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tpe-data-branch-"));
  try {
    // 抓遠端 data 分支現況（不存在則視為首次建立）
    const remoteDir = path.join(tmp, "remote");
    let hasRemote = true;
    try {
      execFileSync("git", ["clone", "--depth", "1", "--branch", branch, remote, remoteDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      hasRemote = false;
    }

    const outDir = path.join(tmp, "out");
    fs.mkdirSync(outDir);
    const summary = [];
    for (const file of DATA_FILES) {
      const local = readJsonSafe(path.join(ROOT, "data", file));
      const remoteJson = hasRemote ? readJsonSafe(path.join(remoteDir, file)) : null;
      const updating = !only || only.includes(file);
      let chosen;
      if (!updating) chosen = remoteJson ?? local;
      else if (file === "photos_cache.json") chosen = mergePhotos(local, remoteJson);
      else if (file === "history.json") chosen = mergeHistory(local, remoteJson);
      else chosen = pickNewer(local, remoteJson);
      if (!chosen) {
        summary.push(`${file}: 無資料，跳過`);
        continue;
      }
      fs.writeFileSync(path.join(outDir, file), JSON.stringify(chosen, null, 2) + "\n", "utf8");
      const src = chosen === remoteJson ? "remote" : (file === "photos_cache.json" || file === "history.json") && remoteJson ? "merged" : "local";
      summary.push(`${file}: ${src}`);
    }

    // orphan 單一 commit 覆蓋 data 分支
    git(["init", "-q", "-b", branch], outDir);
    git(["config", "user.name", process.env.DATA_COMMIT_NAME || "github-actions[bot]"], outDir);
    git(
      ["config", "user.email", process.env.DATA_COMMIT_EMAIL || "41898282+github-actions[bot]@users.noreply.github.com"],
      outDir
    );
    // 繼承主 repo 的 git 憑證設定（Actions checkout 的 extraheader），讓 temp repo 能 push
    try {
      const headers = git(["config", "--get-regexp", "extraheader"], ROOT).split("\n");
      for (const line of headers) {
        const sp = line.indexOf(" ");
        if (sp > 0) git(["config", line.slice(0, sp), line.slice(sp + 1)], outDir);
      }
    } catch { /* 本機憑證走 credential helper，無需繼承 */ }
    git(["add", "-A"], outDir);
    git(["commit", "-q", "-m", `data: update ${new Date().toISOString()}`], outDir);
    git(["push", "-q", "--force", remote, `HEAD:${branch}`], outDir);
    console.log(`[publish-data] ${branch} 分支已更新（單一 commit 覆蓋）: ${summary.join(" | ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

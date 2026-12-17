#!/usr/bin/env node
/**
 * notify_watch 合成資料測試。
 * 用法：node scripts/notify_watch.test.mjs（全過 exit 0，任一失敗 exit 1）
 *
 * 覆蓋：必拍新出現 3h 段 / 1h 段 / 階段推進 / 去重（含 CLI 狀態檔與 --dry-run）、
 * 登機門變更（含公布）、時間變更門檻、三種換機、普通→普通不通知、
 * prev 無此班不算換機、無變化輸出 []、必拍清單缺失容忍、tomorrow_events。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectNotifications, normalizeWatchlist, stageFor } from "./notify_watch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, "notify_watch.mjs");

// 固定「現在」：2026-12-17 08:00 台北時間。
const NOW = Math.floor(Date.parse("2026-12-17T08:00:00+08:00") / 1000);
const H = 3600;

function taipeiDate(epoch) {
  const d = new Date((epoch + 8 * H) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** 合成一筆 event；offsetSec 為班次時間距 NOW 的秒數。livery: null = 普通機。 */
function ev({
  flight = "CI101",
  direction = "ARR",
  reg = "B-18007",
  offsetSec = 2.5 * H,
  gate = "A4",
  terminal = "1",
  livery = { livery_name: "測試彩繪" },
  confidence = "confirmed",
  confidenceLabel = "已公布機號",
  remoteIata = "NRT",
  remoteCity = "東京",
} = {}) {
  const epoch = NOW + offsetSec;
  return {
    direction,
    flight_no: flight,
    reg,
    gate,
    terminal,
    remote_iata: remoteIata,
    remote_city: remoteCity,
    scheduled_epoch: epoch,
    estimated_epoch: epoch,
    actual_epoch: null,
    event_date_tpe: taipeiDate(epoch),
    confidence,
    confidence_label: confidenceLabel,
    livery,
  };
}

function doc(events, tomorrowEvents = []) {
  return { updated_at_tpe: "2026-12-17T08:00:00.000+08:00", events, tomorrow_events: tomorrowEvents };
}

const WATCH_REG = { registrations: ["B-18007"], flights: [] };

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`✅ PASS: ${name}`);
}

// 1) 必拍新出現、距離 2.5 小時 → 3h 段
test("必拍新出現 3h 段（機號命中、無 prev）", () => {
  const out = detectNotifications({ live: doc([ev()]), watchlist: WATCH_REG, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "watchlist");
  assert.equal(out[0].stage, "3h");
  assert.equal(out[0].flight, "CI101");
  assert.equal(out[0].registration, "B-18007");
  assert.deepEqual(out[0].matched_by, ["registration"]);
  assert.ok(out[0].message.includes("必拍提醒"));
  assert.ok(out[0].message.includes("B-18007"));
});

// 2) 必拍新出現、距離 45 分鐘 → 只發 1h 段，不補發 3h 段
test("必拍新出現 1h 段（只發 1h，不補 3h）", () => {
  const out = detectNotifications({
    live: doc([ev({ offsetSec: 45 * 60 })]),
    watchlist: WATCH_REG,
    nowEpoch: NOW,
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].stage, "1h");
});

// 3) 距離 > 3h 先不發；進窗口後才發
test("必拍距離 >3h 不發，進 3h 窗口後發", () => {
  const live = doc([ev({ offsetSec: 5 * H })]);
  assert.deepEqual(detectNotifications({ live, watchlist: WATCH_REG, nowEpoch: NOW }), []);
  const later = detectNotifications({ live, watchlist: WATCH_REG, nowEpoch: NOW + 2.5 * H });
  assert.equal(later.length, 1);
  assert.equal(later[0].stage, "3h");
});

// 4) 去重：同班次同段第二次不再發；推進到 1h 段會再發
test("去重：同段不重發，3h→1h 階段推進再發", () => {
  const live = doc([ev({ offsetSec: 2.5 * H })]);
  const first = detectNotifications({ live, watchlist: WATCH_REG, nowEpoch: NOW });
  assert.equal(first.length, 1);
  const notified = new Set(first.map((n) => n.fingerprint));
  assert.deepEqual(
    detectNotifications({ live, watchlist: WATCH_REG, notified, nowEpoch: NOW + 900 }),
    []
  );
  const oneHour = detectNotifications({
    live,
    watchlist: WATCH_REG,
    notified,
    nowEpoch: NOW + 2 * H, // 距班次剩 30 分鐘
  });
  assert.equal(oneHour.length, 1);
  assert.equal(oneHour[0].stage, "1h");
});

// 5) 必拍航班命中（非機號）+ tomorrow_events 明日班次進窗口
test("必拍航班命中 tomorrow_events", () => {
  const tomorrowFlight = ev({ flight: "JX1", reg: "B-58552", offsetSec: 2 * H, direction: "ARR" });
  const out = detectNotifications({
    live: doc([], [tomorrowFlight]),
    watchlist: { flights: ["JX001"] }, // 零填充航班號也要正規化命中
    nowEpoch: NOW,
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].flight, "JX1");
  assert.deepEqual(out[0].matched_by, ["flight"]);
});

// 6) 推估機號必須在訊息標明
test("推估機號訊息標明折返推估", () => {
  const inferred = ev({ confidence: "inferred", confidenceLabel: "折返推估" });
  const out = detectNotifications({ live: doc([inferred]), watchlist: WATCH_REG, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.ok(out[0].message.includes("折返推估"));
});

// 7) 登機門變更（必拍班次，距離 5h 隔離階段提醒）
test("登機門變更 A4→A5", () => {
  const prev = doc([ev({ offsetSec: 5 * H, gate: "A4" })]);
  const live = doc([ev({ offsetSec: 5 * H, gate: "A5" })]);
  const out = detectNotifications({ live, prev, watchlist: WATCH_REG, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "gate_change");
  assert.equal(out[0].old_gate, "A4");
  assert.equal(out[0].new_gate, "A5");
  assert.ok(out[0].message.includes("A4 → A5"));
});

// 8) 登機門公布（空→有）也通知；非必拍班次登機門變更不通知
test("登機門公布通知；非必拍不通知", () => {
  const prev = doc([ev({ offsetSec: 5 * H, gate: "" })]);
  const live = doc([ev({ offsetSec: 5 * H, gate: "C7" })]);
  const out = detectNotifications({ live, prev, watchlist: WATCH_REG, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "gate_change");
  assert.ok(out[0].message.includes("登機門公布"));

  const notWatched = detectNotifications({
    live: doc([ev({ flight: "BR198", reg: "B-16740", offsetSec: 5 * H, gate: "C9" })]),
    prev: doc([ev({ flight: "BR198", reg: "B-16740", offsetSec: 5 * H, gate: "C8" })]),
    watchlist: WATCH_REG,
    nowEpoch: NOW,
  });
  assert.deepEqual(notWatched, []);
});

// 9) 時間變更達門檻通知、未達門檻不通知
test("時間變更 >=10 分鐘通知，<10 分鐘不通知", () => {
  const prev = doc([ev({ offsetSec: 5 * H })]);
  const delayed = doc([ev({ offsetSec: 5 * H + 30 * 60 })]);
  const out = detectNotifications({ live: delayed, prev, watchlist: WATCH_REG, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "time_change");
  assert.equal(out[0].delta_minutes, 30);
  assert.ok(out[0].message.includes("延後 30 分鐘"));

  const jitter = doc([ev({ offsetSec: 5 * H + 5 * 60 })]);
  assert.deepEqual(
    detectNotifications({ live: jitter, prev, watchlist: WATCH_REG, nowEpoch: NOW }),
    []
  );
});

// 10) 換機：彩繪 → 普通
test("換機 彩繪→普通", () => {
  const prev = doc([ev({ offsetSec: 5 * H, reg: "B-18007" })]);
  const live = doc([ev({ offsetSec: 5 * H, reg: "B-18001", livery: null })]);
  const out = detectNotifications({ live, prev, watchlist: null, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "aircraft_swap");
  assert.equal(out[0].swap_kind, "livery_to_ordinary");
  assert.equal(out[0].previous_registration, "B-18007");
  assert.equal(out[0].registration, "B-18001");
  assert.ok(out[0].message.includes("彩繪機 B-18007"));
  assert.ok(out[0].message.includes("普通機 B-18001"));
});

// 11) 換機：普通 → 彩繪
test("換機 普通→彩繪", () => {
  const prev = doc([ev({ offsetSec: 5 * H, reg: "B-18001", livery: null })]);
  const live = doc([ev({ offsetSec: 5 * H, reg: "B-18007" })]);
  const out = detectNotifications({ live, prev, watchlist: null, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].swap_kind, "ordinary_to_livery");
  assert.ok(out[0].message.includes("普通機 B-18001"));
  assert.ok(out[0].message.includes("彩繪機 B-18007"));
});

// 12) 換機：彩繪 → 另一彩繪
test("換機 彩繪→另一彩繪", () => {
  const prev = doc([ev({ offsetSec: 5 * H, reg: "B-18007", livery: { livery_name: "彩繪甲" } })]);
  const live = doc([ev({ offsetSec: 5 * H, reg: "B-18055", livery: { livery_name: "彩繪乙" } })]);
  const out = detectNotifications({ live, prev, watchlist: null, nowEpoch: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].swap_kind, "livery_to_livery");
  assert.equal(out[0].previous_livery_name, "彩繪甲");
  assert.equal(out[0].livery_name, "彩繪乙");
});

// 13) 普通→普通不通知；prev 無此班（新出現）不算換機
test("普通→普通不通知；prev 無此班不算換機", () => {
  const prev = doc([ev({ offsetSec: 5 * H, reg: "B-18001", livery: null })]);
  const live = doc([ev({ offsetSec: 5 * H, reg: "B-18002", livery: null })]);
  assert.deepEqual(detectNotifications({ live, prev, watchlist: null, nowEpoch: NOW }), []);

  const appeared = doc([ev({ offsetSec: 5 * H })]);
  assert.deepEqual(
    detectNotifications({ live: appeared, prev: doc([]), watchlist: null, nowEpoch: NOW }),
    []
  );
});

// 14) 無變化輸出 []
test("無變化輸出 []", () => {
  const same = doc([ev({ offsetSec: 5 * H }), ev({ flight: "BR198", reg: "B-16740", offsetSec: 6 * H })]);
  const out = detectNotifications({
    live: same,
    prev: JSON.parse(JSON.stringify(same)),
    watchlist: WATCH_REG,
    nowEpoch: NOW,
  });
  assert.deepEqual(out, []);
});

// 15) 必拍清單缺失/形狀容忍
test("必拍清單缺失容忍（null / 缺欄位 / 非陣列）", () => {
  const live = doc([ev()]);
  for (const wl of [null, undefined, {}, { registrations: "B-18007" }, { flights: null }]) {
    assert.deepEqual(detectNotifications({ live, watchlist: wl, nowEpoch: NOW }), []);
  }
  const normalized = normalizeWatchlist({ registrations: [" b-18007 "], flights: ["ci0101"] });
  assert.ok(normalized.registrations.has("B-18007"));
  assert.ok(normalized.flights.has("CI101"));
});

// 16) 階段邊界
test("stageFor 邊界", () => {
  assert.equal(stageFor(3 * H + 1), null);
  assert.equal(stageFor(3 * H), "3h");
  assert.equal(stageFor(1 * H + 1), "3h");
  assert.equal(stageFor(1 * H), "1h");
  assert.equal(stageFor(-1 * H), "1h");
  assert.equal(stageFor(-1 * H - 1), null);
});

// ---- CLI 整合：狀態檔去重、--dry-run 不寫狀態、缺檔容忍 ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "notify-watch-test-"));
try {
  const livePath = path.join(tmp, "tpe_live.json");
  const prevPath = path.join(tmp, "prev.json");
  const watchlistPath = path.join(tmp, "watchlist.json");
  const statePath = path.join(tmp, "nested", "notify_state.json");
  fs.writeFileSync(livePath, JSON.stringify(doc([ev({ offsetSec: 2.5 * H })])));
  fs.writeFileSync(prevPath, JSON.stringify(doc([ev({ offsetSec: 2.5 * H, gate: "A9" })])));
  fs.writeFileSync(watchlistPath, JSON.stringify(WATCH_REG));
  const nowIso = new Date(NOW * 1000).toISOString();

  const runCli = (extra = []) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          SCRIPT,
          "--live", livePath,
          "--prev", prevPath,
          "--watchlist", watchlistPath,
          "--state", statePath,
          "--now", nowIso,
          ...extra,
        ],
        { encoding: "utf8" }
      )
    );

  test("CLI --dry-run 輸出通知且不寫狀態檔", () => {
    const out = runCli(["--dry-run"]);
    // 必拍 3h 段 + 登機門 A9→A4 變更
    assert.deepEqual(out.map((n) => n.type).sort(), ["gate_change", "watchlist"]);
    assert.equal(fs.existsSync(statePath), false);
    const again = runCli(["--dry-run"]);
    assert.equal(again.length, 2);
  });

  test("CLI 正式跑寫狀態檔，第二次去重輸出 []", () => {
    const out = runCli();
    assert.equal(out.length, 2);
    assert.equal(fs.existsSync(statePath), true);
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(Object.keys(state.notified).length, 2);
    assert.deepEqual(runCli(), []);
  });

  test("CLI prev/watchlist 檔案不存在容忍（stderr 警告、stdout 仍為 JSON）", () => {
    const stdout = execFileSync(
      process.execPath,
      [
        SCRIPT,
        "--live", livePath,
        "--prev", path.join(tmp, "no-such-prev.json"),
        "--watchlist", path.join(tmp, "no-such-watchlist.json"),
        "--state", path.join(tmp, "state2.json"),
        "--now", nowIso,
        "--dry-run",
      ],
      { encoding: "utf8" }
    );
    assert.deepEqual(JSON.parse(stdout), []);
  });

  test("CLI live 檔案不存在 exit 非 0", () => {
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [SCRIPT, "--live", path.join(tmp, "no-such-live.json"), "--dry-run"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      )
    );
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n🎉 全部 ${passed} 項測試通過`);

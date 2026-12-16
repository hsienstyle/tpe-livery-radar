#!/usr/bin/env node
/**
 * TPE Livery Radar 自動化單元測試與資料完整性驗證腳本 (v2)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeRctpMetar,
  callsignToFlightKey,
  detectSpecialLivery,
  haversineKm,
  matchAdsbWithTaoyuanFids,
  mergeAndSortEvents,
  normalizeReg,
  parseTaoyuanFidsText,
  predictTurnaroundArrivals,
} from "./fetch_tpe_liveries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const db = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "liveries.json"), "utf8"));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`✅ PASS: ${name}`);
}

// 1. liveries.json Schema & Uniqueness
test("liveries.json schema 完整性與機號無重複", () => {
  assert.ok(Array.isArray(db.aircraft) && db.aircraft.length >= 20, "應至少包含 20 架現役驗證彩繪機");
  const seen = new Set();
  for (const ac of db.aircraft) {
    const reg = normalizeReg(ac.reg);
    assert.ok(reg.length >= 4, `無效機號: ${ac.reg}`);
    assert.ok(!seen.has(reg), `發現重複機號: ${reg}`);
    seen.add(reg);
    for (const field of ["airline_iata", "airline_name", "aircraft", "livery_name", "category"]) {
      assert.ok(ac[field] && String(ac[field]).trim().length > 0, `${reg} 缺少必填欄位 ${field}`);
    }
  }
});

const curatedMap = new Map(db.aircraft.map((a) => [normalizeReg(a.reg), a]));
const keywords = db.auto_detect_keywords.map((k) => k.toLowerCase());

// 2. Curated + Livery Tag
test("精選圖鑑 ＋ 官方 Livery 標籤雙重命中 (B-58554 空山金)", () => {
  const res = detectSpecialLivery(
    {
      reg: "B-58554",
      airline_name: "STARLUX (AIRSORAYAMA GOLD LIVERY)",
      airline_iata: "JX",
      aircraft_code: "A35K",
    },
    curatedMap,
    keywords
  );
  assert.ok(res);
  assert.equal(res.match_mode, "both");
  assert.equal(res.auto_detected, false);
  assert.equal(res.livery_en, "AIRSORAYAMA GOLD LIVERY");
  assert.match(res.livery_name, /空山金/);
});

// 3. Unknown global aircraft auto-detected via Livery keyword
test("不在手動清單的全球新機自動 Livery 偵測", () => {
  const res = detectSpecialLivery(
    {
      reg: "A6-EEX",
      airline_name: "Emirates (Real Madrid 2026 Livery)",
      airline_iata: "EK",
      aircraft_code: "A388",
    },
    curatedMap,
    keywords
  );
  assert.ok(res);
  assert.equal(res.match_mode, "auto_livery");
  assert.equal(res.auto_detected, true);
  assert.equal(res.livery_en, "Real Madrid 2026 Livery");
});

// 4. Anti-false-positive guard
test("一般非彩繪 Boeing 787-9 Dreamliner 不得誤判", () => {
  const res = detectSpecialLivery(
    {
      reg: "B-17802",
      airline_name: "EVA Air",
      airline_iata: "BR",
      aircraft_text: "Boeing 787-9 Dreamliner",
    },
    curatedMap,
    keywords
  );
  assert.equal(res, null);
});

// 5. ICAO callsign -> IATA flight key
test("ICAO 呼號轉換為桃機標準航班號 (SJX001 -> JX1, CAL0101 -> CI101)", () => {
  assert.equal(callsignToFlightKey("SJX001 "), "JX1");
  assert.equal(callsignToFlightKey("CAL0101"), "CI101");
  assert.equal(callsignToFlightKey("EVA198"), "BR198");
  assert.equal(callsignToFlightKey("TGW898"), "TR898");
  assert.equal(callsignToFlightKey("UAE366"), "EK366");
});

// 6. Taoyuan Official FIDS parsing + ADS-B cross-join
test("桃園機場官方 FIDS 解析與 ADS-B 呼號精準串接", () => {
  const sampleFids = [
    "2,A,JX,星宇航空              ,   1, D6,2026/12/16,14:20:00,2026/12/16,14:05:00,LAX,Los Angeles,洛杉磯,準時ON TIME            ,A350-1000,,,,04 ,    ",
    "1,D,TR,酷航                  , 898, B5,2026/12/16,15:10:00,2026/12/16,15:10:00,NRT,Tokyo,東京成田,準時ON TIME            ,B787-9   ,,,,    ,    ",
  ].join("\n");

  const rows = parseTaoyuanFidsText(sampleFids, false);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].flight_key, "JX1");
  assert.equal(rows[0].terminal, "2");
  assert.equal(rows[0].gate, "D6");
  assert.equal(rows[0].remote_city, "洛杉磯");

  const byKey = new Map();
  for (const r of rows) {
    if (!byKey.has(r.flight_key)) byKey.set(r.flight_key, []);
    byKey.get(r.flight_key).push(r);
  }

  const nowEpoch = Math.floor(Date.parse("2026-12-16T13:30:00+08:00") / 1000);
  const liveByReg = new Map([
    ["B-58554", { reg: "B-58554", callsign: "SJX001", alt_ft: 38000, gs_kt: 490, distance_km: 1850, on_ground: false, heading_toward_tpe: true, at_tpe_ground: false }],
    ["9V-OJJ", { reg: "9V-OJJ", callsign: "TGW898", alt_ft: 0, gs_kt: 0, distance_km: 1, on_ground: true, heading_toward_tpe: false, at_tpe_ground: true }],
  ]);

  const matched = matchAdsbWithTaoyuanFids(liveByReg, byKey, curatedMap, nowEpoch);
  assert.equal(matched.length, 2);
  const merged = mergeAndSortEvents(matched, liveByReg, curatedMap, nowEpoch);
  assert.equal(merged[0].reg, "B-58554", "14:05 抵達的空山金應排在第一位");
  assert.equal(merged[0].terminal, "2");
  assert.equal(merged[0].gate, "D6");
  assert.equal(merged[1].reg, "9V-OJJ", "15:10 出發的酷航皮卡丘應排在第二位");
  assert.equal(merged[1].direction, "DEP");
});

// 7. Regression guard: yesterday's long-haul DEP over Texas must NOT match tonight's DEP
test("物理合理性防呆：遠在德州 12,000km 的昨日長程離場班機不得誤配今晚出發", () => {
  const sampleFids =
    "2,D,BR,長榮航空              ,  52, C5,2026/12/16,21:20:00,2026/12/16,21:20:00,IAH,Houston,休士頓,準時ON TIME            ,B777-300ER,,,,    ,    ";
  const rows = parseTaoyuanFidsText(sampleFids, false);
  const byKey = new Map([["BR52", rows]]);
  const nowEpoch = Math.floor(Date.parse("2026-12-16T09:30:00+08:00") / 1000);
  const liveByReg = new Map([
    ["B-16722", { reg: "B-16722", callsign: "EVA052", alt_ft: 33000, gs_kt: 517, distance_km: 12061, on_ground: false, heading_toward_tpe: false, at_tpe_ground: false }],
  ]);
  const matched = matchAdsbWithTaoyuanFids(liveByReg, byKey, curatedMap, nowEpoch);
  assert.equal(matched.length, 0, "12,061 km 外的昨日 BR52 不得誤配今晚 21:20 起飛");
});

// 8. Turnaround Arrival Prediction (JX800 -> JX801, BR166 -> BR165; exclude US long-haul BR52)
test("原機折返預告引擎：亞洲線去程精準預測回程抵達 (JX800→JX801, BR166→BR165)，排除美國長程誤配", () => {
  const sampleFids = [
    "1,D,JX,星宇航空              , 800, D2,2026/12/16,08:25:00,2026/12/16,09:11:00,NRT,Tokyo/Narita,東京/成田,出發DEPARTED           ,A350-1000,,,,    ,    ",
    "1,A,JX,星宇航空              , 801, B4,2026/12/16,16:50:00,2026/12/16,16:50:00,NRT,Tokyo/Narita,東京/成田,準時ON TIME            ,A350-1000,,,,04  ,    ",
    "2,D,BR,長榮航空              , 166, C5,2026/12/16,06:20:00,2026/12/16,06:25:00,CTS,Sapporo,札幌,出發DEPARTED           ,A321-200,,,,    ,    ",
    "2,A,BR,長榮航空              , 165, D14,2026/12/16,16:05:00,2026/12/16,16:05:00,CTS,Sapporo,札幌,準時ON TIME            ,A321-200,,,,07  ,    ",
    "2,D,BR,長榮航空              ,  52, C5,2026/12/15,21:20:00,2026/12/15,21:20:00,IAH,Houston,休士頓,出發DEPARTED           ,B777-300ER,,,,    ,    ",
    "2,A,BR,長榮航空              ,  51, C5,2026/12/16,05:30:00,2026/12/16,05:30:00,IAH,Houston,休士頓,已到ARRIVED            ,B777-300ER,,,,08  ,    ",
  ].join("\n");

  const rows = parseTaoyuanFidsText(sampleFids, false);
  const byKey = new Map();
  for (const r of rows) {
    if (!byKey.has(r.flight_key)) byKey.set(r.flight_key, []);
    byKey.get(r.flight_key).push(r);
  }
  const nowEpoch = Math.floor(Date.parse("2026-12-16T10:25:00+08:00") / 1000);
  const liveByReg = new Map([
    ["B-58553", { reg: "B-58553", callsign: "SJX800", alt_ft: 39000, gs_kt: 580, distance_km: 1146, on_ground: false }],
    ["B-16217", { reg: "B-16217", callsign: "EVA166", alt_ft: 0, gs_kt: 18, distance_km: 2712, on_ground: true }],
    ["B-16722", { reg: "B-16722", callsign: "EVA052", alt_ft: 33000, gs_kt: 509, distance_km: 12340, on_ground: false }],
  ]);

  const predicted = predictTurnaroundArrivals(liveByReg, byKey, curatedMap, nowEpoch);
  assert.equal(predicted.length, 2, "應精準預測 JX801 與 BR165 兩班折返抵達，且排除 12,340km 外的 BR52");
  const jx801 = predicted.find((p) => p.flight_no === "JX801");
  const br165 = predicted.find((p) => p.flight_no === "BR165");
  assert.ok(jx801 && jx801.reg === "B-58553" && jx801.gate === "B4");
  assert.ok(br165 && br165.reg === "B-16217" && br165.gate === "D14");
});

// 9. METAR runway prediction (05013KT -> 05L/05R; 23012KT -> 23R/23L)
test("RCTP METAR 風向自動預判 05 / 23 跑道與拍機點", () => {
  const ne = analyzeRctpMetar({ wdir: 50, wspd: 13, temp: 24, visib: "6+", fltCat: "VFR", rawOb: "METAR RCTP 160200Z 05013KT 9999" });
  assert.equal(ne.active_flow, "05");
  assert.equal(ne.north_runway, "05L");
  assert.equal(ne.south_runway, "05R");

  const sw = analyzeRctpMetar({ wdir: 230, wspd: 12, temp: 31, visib: "6+", fltCat: "VFR", rawOb: "METAR RCTP 160200Z 23012KT 9999" });
  assert.equal(sw.active_flow, "23");
  assert.equal(sw.north_runway, "23R");
  assert.equal(sw.south_runway, "23L");
});

// 10. Haversine accuracy
test("Haversine 距離計算精準度 (TPE -> NRT)", () => {
  const km = haversineKm(25.0777, 121.2328, 35.7647, 140.3864);
  assert.ok(km > 2100 && km < 2250);
});

console.log(`\n🎉 全部 ${passed} 項單元測試通過！`);

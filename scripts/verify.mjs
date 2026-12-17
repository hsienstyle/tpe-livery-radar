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
  eventDedupeKey,
  haversineKm,
  isRegistryActive,
  loadFlightAwareSnapshot,
  matchAdsbWithTaoyuanFids,
  mergeAndSortEvents,
  mergeDuplicateEvents,
  normalizeFlightNo,
  normalizeReg,
  parseTaoyuanFidsText,
  predictTurnaroundArrivals,
  predictForeignTurnaroundDepartures,
  shouldAttachLiveAdsb,
  evaluateFlightAwareSnapshotHealth,
  shouldFetchAeroDataBox,
  buildTomorrowEvents,
  eventConfidence,
  taipeiDateKey,
  tomorrowGroup,
  classifyRunwayTrafficAircraft,
  summarizeLiveRunwayOps,
  detectUnusualEvents,
  dedupeFidsCodeshare,
  ICAO_TO_IATA,
  sunPosition,
  buildShootingAdvice,
  parseValidToDate,
  liveryExpiry,
  buildExpiringLiveries,
  appendEventsToHistory,
  mergeHistoryEntries,
  historyCoverageDays,
  rarityForReg,
  annotateEventExtras,
  buildLiveWorldwide,
  estimateActualRunwayEpoch,
} from "./fetch_tpe_liveries.mjs";
import { snapshotFromFlightAware } from "./make_flightaware_snapshot.mjs";
import { pickNewer, mergePhotos, mergeHistory } from "./publish_data.mjs";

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


// 11. Tiered registry schema: tier/kind/status, excluded tombstones
test("分層名單 schema：tier/kind/status 合法、排除清單完整", () => {
  for (const ac of db.aircraft) {
    assert.ok([1, 2].includes(ac.tier), `${ac.reg} tier 不合法`);
    assert.ok(["theme", "alliance", "sticker"].includes(ac.kind), `${ac.reg} kind 不合法`);
    assert.ok(["active", "unverified", "removed"].includes(ac.status), `${ac.reg} status 不合法`);
    if (ac.tier === 1 && ac.status === "active") {
      assert.ok(ac.last_verified, `${ac.reg} 精選核實應有 last_verified`);
    }
    if (ac.status === "unverified") {
      assert.equal(ac.last_verified, null, `${ac.reg} 待核實不得假裝已核實`);
    }
  }
  assert.ok(Array.isArray(db.excluded_liveries) && db.excluded_liveries.length >= 2);
  for (const ex of db.excluded_liveries) {
    for (const f of ["reg", "livery", "removed_date", "reason", "source_url"]) assert.ok(ex[f], `excluded 缺 ${f}`);
    const tomb = curatedMap.get(normalizeReg(ex.reg));
    assert.ok(tomb && tomb.status === "removed" && tomb.enabled === false, `${ex.reg} 應為停用墓碑紀錄`);
    assert.equal(isRegistryActive(tomb), false);
  }
});

// 12. Removed liveries never match (B-18055 Zootopia 2, B-16331 retired)
test("已移除塗裝永遠不命中（B-18055 動物方城市2、B-16331 退役）", () => {
  for (const reg of ["B-18055", "B-16331"]) {
    const res = detectSpecialLivery(
      { reg, airline_name: "China Airlines (Zootopia 2 Livery)", airline_iata: "CI", aircraft_code: "B77W" },
      curatedMap, keywords
    );
    assert.equal(res, null, `${reg} 不得被自動偵測重新加入`);
  }
  const snap = loadFlightAwareSnapshot(
    { flights: [{ direction: "ARR", flight_no: "CI52", registration: "B-18055", sort_epoch: 1797300000 }] },
    curatedMap, []
  );
  assert.equal(snap.length, 0, "FlightAware 快照不得產生 B-18055 事件");
});

// 13. FlightAware snapshot conversion + official FIDS enrichment
test("FlightAware 快照轉換與官方 FIDS 登機門補齊", () => {
  const epoch = Math.floor(Date.parse("2026-12-16T13:35:00+08:00") / 1000);
  const fidsRows = parseTaoyuanFidsText(
    "2,D,CI,中華航空              , 783, A4,2026/12/16,13:35:00,2026/12/16,13:35:00,SGN,Ho Chi Minh,胡志明市,準時ON TIME            ,B777-300ER,,,,    ,    ",
    false
  );
  const events = loadFlightAwareSnapshot(
    { flights: [{ direction: "DEP", flight_no: "CI0783", registration: "B-18007", gate: "ZZ", sort_epoch: epoch, scheduled_epoch: epoch, estimated_epoch: epoch, remote_iata: "SGN" }] },
    curatedMap, fidsRows
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].flight_no, "CI783");
  assert.equal(events[0].gate, "A4", "官方 FIDS 登機門優先於 FlightAware");
  assert.equal(events[0].terminal, "2");
  assert.deepEqual(events[0].sources.sort(), ["flightaware", "taoyuan_fids"]);
  assert.equal(events[0].livery.tier, 1);
  assert.equal(events[0].livery.kind, "theme");
});

// 14. Duplicate merge: confirmed source supersedes turnaround prediction, sources union
test("同班次多來源去重：確認來源取代折返預告、來源聯集、官方 gate 優先", () => {
  const epoch = Math.floor(Date.parse("2026-12-16T16:50:00+08:00") / 1000);
  const predicted = {
    direction: "ARR", flight_no: "JX801", reg: "B-58553", gate: "B4", terminal: "1",
    sort_epoch: epoch, predicted_turnaround: true, turnaround_from: "JX800",
    source: "taoyuan_turnaround_predict", status_text: "準時 · 原機折返 (JX800)",
    livery: { tier: 1, kind: "theme", auto_detected: false },
  };
  const confirmed = {
    direction: "ARR", flight_no: "JX801", reg: "B-58553", gate: "", terminal: "",
    sort_epoch: epoch + 600, predicted_turnaround: false,
    source: "flightaware", status_text: "預派機號已確認",
    livery: { tier: 1, kind: "theme", auto_detected: false },
  };
  assert.equal(eventDedupeKey(predicted), eventDedupeKey(confirmed));
  const merged = mergeDuplicateEvents([predicted, confirmed]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].predicted_turnaround, false);
  assert.equal(merged[0].gate, "B4");
  assert.ok(merged[0].sources.includes("flightaware") && merged[0].sources.includes("turnaround"));
});

// 15. Snapshot builder matches registry and drops removed/unregistered
test("快照產生器：比對名單、排除已移除與未登錄機號", () => {
  const nowEpoch = Math.floor(Date.parse("2026-12-16T11:00:00+08:00") / 1000);
  const mk = (ident, reg, iso) => ({
    ident_iata: ident, registration: reg, cancelled: false,
    scheduled_gate_arrival_at: { user_local: iso }, estimated_gate_arrival_at: { user_local: iso },
    origin: { code_iata: "SGN", city: "Ho Chi Minh" }, gate_destination: "A9",
  });
  const snap = snapshotFromFlightAware(
    { body: { scheduled_arrivals: [
      mk("CI784", "B-18007", "2026-12-16T21:40:00+08:00"),
      mk("CI52", "B-18055", "2026-12-17T04:20:00+08:00"),
      mk("CI999", "B-99999", "2026-12-16T20:00:00+08:00"),
    ] } },
    { body: { scheduled_departures: [] } },
    db, nowEpoch
  );
  assert.equal(snap.matched_count, 1);
  assert.equal(snap.flights[0].registration, "B-18007");
  assert.equal(normalizeFlightNo("CI0783"), "CI783");
});

// 16. Tier 2 entries are unverified by default (UI default-hides them)
test("擴充名單預設待核實（主時間軸預設隱藏的資料基礎）", () => {
  const tier2 = db.aircraft.filter((a) => a.tier === 2);
  assert.ok(tier2.length > 400);
  const unverified = tier2.filter((a) => a.status === "unverified");
  assert.ok(unverified.length + tier2.filter((a) => a.status === "active").length + tier2.filter((a) => a.status === "removed").length === tier2.length, "擴充名單每架須落在單一狀態");
  for (const ac of tier2.filter((a) => a.status === "active")) {
    assert.ok(ac.last_verified && ac.source_url, `${ac.reg} 已核實擴充條目須附來源與日期`);
  }
});

// 17. 明日預告：日期篩選、信心標籤、時段分組
test("明日預告分組與信心標籤（推估不呈現為已確認）", () => {
  const now = Math.floor(Date.parse("2026-12-16T11:30:00+08:00") / 1000);
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  const evs = [
    { flight_no: "CI100", direction: "DEP", reg: "B-18916", scheduled_epoch: at("2026-12-17T09:30:00+08:00"), sort_epoch: at("2026-12-17T09:30:00+08:00") },
    { flight_no: "JX801", direction: "ARR", reg: "B-58553", predicted_turnaround: true, turnaround_from: "JX800", scheduled_epoch: at("2026-12-17T16:50:00+08:00"), sort_epoch: at("2026-12-17T16:50:00+08:00") },
    { flight_no: "BR68", direction: "ARR", reg: "", scheduled_epoch: at("2026-12-17T21:50:00+08:00"), sort_epoch: at("2026-12-17T21:50:00+08:00") },
    { flight_no: "CI783", direction: "DEP", reg: "B-18007", scheduled_epoch: at("2026-12-16T13:35:00+08:00"), sort_epoch: at("2026-12-16T13:35:00+08:00") },
    { flight_no: "CI52", direction: "DEP", reg: "B-18055", scheduled_epoch: at("2026-12-18T10:00:00+08:00"), sort_epoch: at("2026-12-18T10:00:00+08:00") },
  ];
  const tomorrow = buildTomorrowEvents(evs, now);
  assert.equal(tomorrow.length, 3, "只含明日（台北）事件");
  assert.deepEqual(tomorrow.map((e) => e.confidence), ["confirmed", "inferred", "pending"]);
  assert.deepEqual(tomorrow.map((e) => e.confidence_label), ["已公布機號", "折返推估", "機號待公布"]);
  assert.match(tomorrow[1].confidence_basis, /JX800/);
  assert.equal(taipeiDateKey(now), "2026-12-16");
  assert.equal(tomorrowGroup(at("2026-12-17T05:20:00+08:00")), "上午");
  assert.equal(tomorrowGroup(at("2026-12-17T16:50:00+08:00")), "下午");
  assert.equal(tomorrowGroup(at("2026-12-17T21:50:00+08:00")), "晚上");
  assert.equal(eventConfidence({ reg: "B-1", predicted_turnaround: true }).confidence, "inferred");
});

// 18. ADS-B telemetry attachment guard: airborne today must NOT leak onto tomorrow's FlightAware leg
test("ADS-B 嚴格掛載防呆：今日空中訊號不得誤掛到明日 FlightAware 預排班次", () => {
  const now = Math.floor(Date.parse("2026-12-16T22:00:00+08:00") / 1000);
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  const ci21Today = {
    direction: "ARR", flight_no: "CI21", reg: "B-18916", airline_iata: "CI",
    sort_epoch: at("2026-12-17T05:20:00+08:00"), predicted_turnaround: false, source: "flightaware",
  };
  const ci100Tomorrow = {
    direction: "DEP", flight_no: "CI100", reg: "B-18916", airline_iata: "CI",
    sort_epoch: at("2026-12-17T09:30:00+08:00"), predicted_turnaround: false, source: "flightaware",
  };
  const liveCi21 = {
    reg: "B-18916", callsign: "CAL021", alt_ft: 37000, gs_kt: 510, distance_km: 4800,
    on_ground: false, at_tpe_ground: false,
  };
  assert.equal(shouldAttachLiveAdsb(ci21Today, liveCi21, now), true, "CI21 本班次應掛載即時 ADS-B");
  assert.equal(shouldAttachLiveAdsb(ci100Tomorrow, liveCi21, now), false, "明日 CI100 不得錯掛今日 CI21 空中遙測");

  const merged = mergeAndSortEvents([ci21Today, ci100Tomorrow], new Map([["B-18916", liveCi21]]), curatedMap, now);
  const mCi21 = merged.find((e) => e.flight_no === "CI21");
  const mCi100 = merged.find((e) => e.flight_no === "CI100");
  assert.ok(mCi21?.live_adsb, "合併後 CI21 應有 live_adsb");
  assert.equal(mCi100?.live_adsb, null, "合併後明日 CI100 的 live_adsb 必為 null");

  const depSoon = { direction: "DEP", flight_no: "TR898", reg: "9V-OJJ", airline_iata: "TR", sort_epoch: now + 3600, predicted_turnaround: false };
  const depLater = { direction: "DEP", flight_no: "TR898", reg: "9V-OJJ", airline_iata: "TR", sort_epoch: now + 10 * 3600, predicted_turnaround: false };
  const liveGround = { reg: "9V-OJJ", callsign: "", alt_ft: 0, gs_kt: 0, distance_km: 1, on_ground: true, at_tpe_ground: true };
  assert.equal(shouldAttachLiveAdsb(depSoon, liveGround, now), true, "桃機地面開機且 1 小時內起飛應掛載");
  assert.equal(shouldAttachLiveAdsb(depLater, liveGround, now), false, "10 小時後班次不得誤掛地面開機");
});

// 19. Foreign carrier inbound ARR -> outbound DEP turnaround prediction
test("外籍彩繪機抵達自動推算原機離場 (EK366→EK367, TR898→TR899)，排除台籍基地機與已移除塗裝", () => {
  const sampleFids = [
    "1,D,EK,阿聯酋航空            , 367, B8,2026/12/16,18:30:00,2026/12/16,18:30:00,DXB,Dubai,杜拜,準時ON TIME            ,A380-800,,,,    ,    ",
    "1,D,TR,酷航                  , 899, B5,2026/12/16,15:10:00,2026/12/16,15:10:00,SIN,Singapore,新加坡,準時ON TIME            ,B787-9   ,,,,    ,    ",
    "1,D,TG,泰國航空              , 633, B7,2026/12/16,14:05:00,2026/12/16,14:05:00,BKK,Bangkok,曼谷,準時ON TIME            ,A350-900,,,,    ,    ",
    "1,D,CI,中華航空              , 793, A3,2026/12/16,17:30:00,2026/12/16,17:30:00,HAN,Hanoi,河內,準時ON TIME            ,A330-300,,,,    ,    ",
  ].join("\n");
  const rows = parseTaoyuanFidsText(sampleFids, false);
  const byKey = new Map();
  for (const r of rows) {
    if (!byKey.has(r.flight_key)) byKey.set(r.flight_key, []);
    byKey.get(r.flight_key).push(r);
  }
  const now = Math.floor(Date.parse("2026-12-16T11:30:00+08:00") / 1000);
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  const inbound = [
    { direction: "ARR", flight_no: "EK366", reg: "A6-EOE", airline_iata: "EK", remote_iata: "DXB", sort_epoch: at("2026-12-16T15:00:00+08:00") },
    { direction: "ARR", flight_no: "TR898", reg: "9V-OJJ", airline_iata: "TR", remote_iata: "SIN", sort_epoch: at("2026-12-16T13:30:00+08:00") },
    { direction: "ARR", flight_no: "TG632", reg: "HS-THQ", airline_iata: "TG", remote_iata: "BKK", sort_epoch: at("2026-12-16T12:40:00+08:00") },
    { direction: "ARR", flight_no: "CI792", reg: "B-18311", airline_iata: "CI", remote_iata: "HAN", sort_epoch: at("2026-12-16T15:10:00+08:00") },
  ];
  const deps = predictForeignTurnaroundDepartures(inbound, byKey, curatedMap, now);
  assert.equal(deps.length, 2, "應推算 EK367 與 TR899，排除已移除的 HS-THQ 與台籍 CI792");
  const ek367 = deps.find((d) => d.flight_no === "EK367");
  const tr899 = deps.find((d) => d.flight_no === "TR899");
  assert.ok(ek367 && ek367.reg === "A6-EOE" && ek367.gate === "B8" && ek367.predicted_turnaround === true);
  assert.ok(tr899 && tr899.reg === "9V-OJJ" && tr899.gate === "B5" && tr899.turnaround_from === "TR898");
  assert.equal(eventConfidence(ek367).confidence, "inferred");
  assert.match(eventConfidence(ek367).confidence_basis, /外籍原機離場/);

  // 若 FlightAware 已有確認 EK367，合併去重應升級為已確認且保留官方 gate
  const faEk367 = {
    direction: "DEP", flight_no: "EK367", reg: "A6-EOE", gate: "", terminal: "",
    sort_epoch: ek367.sort_epoch, predicted_turnaround: false, source: "flightaware",
    status_text: "預派機號已確認", livery: ek367.livery,
  };
  const deduped = mergeDuplicateEvents([ek367, faEk367]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].predicted_turnaround, false);
  assert.equal(deduped[0].gate, "B8");
});

// 20. FlightAware snapshot staleness + AeroDataBox throttle guard
test("FlightAware 快照新鮮度判定與 AeroDataBox 4 小時智慧節流", () => {
  const now = Math.floor(Date.parse("2026-12-16T12:00:00+08:00") / 1000);
  const fresh = evaluateFlightAwareSnapshotHealth(
    { generated_at: "2026-12-16T11:30:00+08:00", generated_at_utc: "2026-12-16T03:30:00.000Z", scanned: { arrivals: 360, departures: 360 } },
    16, now, 6
  );
  assert.equal(fresh.present, true);
  assert.equal(fresh.age_minutes, 30);
  assert.equal(fresh.stale, false);

  const stale = evaluateFlightAwareSnapshotHealth(
    { generated_at: "2026-12-16T05:00:00+08:00", generated_at_utc: "2026-12-15T21:00:00.000Z", scanned: { arrivals: 360, departures: 360 } },
    10, now, 6
  );
  assert.equal(stale.stale, true);
  assert.equal(stale.age_minutes, 420);

  const missing = evaluateFlightAwareSnapshotHealth(null, 0, now, 6);
  assert.equal(missing.present, false);
  assert.equal(missing.stale, false);

  assert.equal(shouldFetchAeroDataBox(null, now, 4), true, "首次無紀錄應立即呼叫");
  assert.equal(shouldFetchAeroDataBox("2026-12-16T02:00:00.000Z", now, 4), false, "2 小時前抓過應節流跳過");
  assert.equal(shouldFetchAeroDataBox("2026-12-15T23:30:00.000Z", now, 4), true, "4.5 小時前抓過應放行更新");
});

// 21. Overflight & non-TPE regression guard: NH829 (NRT->BOM) / IT262 (KHH->JPN) must NEVER be fabricated as TPE ARR
test("過境防誤判：未命中桃機班表之高空過境班機 (NH829 / IT262) 不得誤列為桃機即將抵達", () => {
  const now = Math.floor(Date.parse("2026-12-16T13:15:00+08:00") / 1000);
  const liveByReg = new Map([
    ["JA894A", { reg: "JA894A", callsign: "ANA829", alt_ft: 34000, gs_kt: 442, distance_km: 477, on_ground: false, heading_toward_tpe: true, at_tpe_ground: false }],
    ["B-50021", { reg: "B-50021", callsign: "TTW262", alt_ft: 32975, gs_kt: 450, distance_km: 75, on_ground: false, heading_toward_tpe: true, at_tpe_ground: false }],
    ["9V-OJJ", { reg: "9V-OJJ", callsign: "", alt_ft: 0, gs_kt: 0, distance_km: 1, on_ground: true, heading_toward_tpe: false, at_tpe_ground: true }],
  ]);
  const merged = mergeAndSortEvents([], liveByReg, curatedMap, now);
  assert.equal(merged.find((e) => e.reg === "JA894A"), undefined, "NH829 高空過境不得誤列為抵達桃機");
  assert.equal(merged.find((e) => e.reg === "B-50021"), undefined, "IT262 飛越台灣不得誤列為抵達桃機");
  const groundDep = merged.find((e) => e.reg === "9V-OJJ");
  assert.ok(groundDep && groundDep.direction === "DEP", "真正停在桃機地面開機的彩繪機仍應保留顯示");
});

// 22. data 分支發布合併：較新時間戳勝出、照片 union，避免快照與 Actions 互相覆蓋遺失
test("data 分支發布合併邏輯 (pickNewer / mergePhotos)", () => {
  const older = { generated_at_utc: "2026-12-16T05:00:00.000Z", flights: [1] };
  const newer = { generated_at_utc: "2026-12-16T05:15:00.000Z", flights: [2] };
  assert.equal(pickNewer(newer, older), newer);
  assert.equal(pickNewer(older, newer), newer, "遠端較新時保留遠端，避免覆蓋遺失");
  assert.equal(pickNewer(older, null), older);
  assert.equal(pickNewer(null, newer), newer);
  const liveOld = { updated_at_utc: "2026-12-16T05:00:00.000Z" };
  const liveNew = { updated_at_utc: "2026-12-16T05:20:00.000Z" };
  assert.equal(pickNewer(liveOld, liveNew), liveNew);
  assert.deepEqual(mergePhotos({ A: 1, B: 2 }, { B: 9, C: 3 }), { A: 1, B: 2, C: 3 });
});

// 23. 桃機 15NM ADS-B 跑道實測判定：驗證真實座標精準分辨 05L/05R 與 23R/23L 起降，排除地面滑行與高空過境
test("桃機 ADS-B 跑道實測判定 (05L/05R/23R/23L 起降精準分辨與雜訊排除)", () => {
  const now = Math.floor(Date.parse("2026-12-16T14:55:00+08:00") / 1000);
  // 2026-12-16 14:55 真實桃機起降樣本
  const arr05L = classifyRunwayTrafficAircraft(
    { hex: "899001", flight: "CAL157 ", lat: 25.006559, lon: 121.131575, alt_baro: 1900, gs: 148.9, track: 49.36, baro_rate: -896 },
    now
  );
  assert.equal(arr05L?.op, "ARR");
  assert.equal(arr05L?.runway, "05L");
  assert.equal(arr05L?.side, "north");

  const td05L = classifyRunwayTrafficAircraft(
    { hex: "899002", flight: "SJX1835", lat: 25.073966, lon: 121.21734, alt_baro: -50, gs: 112.7, track: 48.96, baro_rate: -704 },
    now
  );
  assert.equal(td05L?.op, "ARR");
  assert.equal(td05L?.runway, "05L");

  const dep05R = classifyRunwayTrafficAircraft(
    { hex: "899003", flight: "EVA164 ", lat: 25.10376, lon: 121.278802, alt_baro: 1775, gs: 192.2, track: 49.43, baro_rate: 1024 },
    now
  );
  assert.equal(dep05R?.op, "DEP");
  assert.equal(dep05R?.runway, "05R");
  assert.equal(dep05R?.side, "south");

  // 西南風 23 跑道模擬：23R 北跑道降落、23L 南跑道起飛
  const arr23R = classifyRunwayTrafficAircraft(
    { hex: "899004", flight: "ANA851", lat: 25.134, lon: 121.294, alt_baro: 2000, gs: 155, track: 229.0, baro_rate: -800 },
    now
  );
  assert.equal(arr23R?.op, "ARR");
  assert.equal(arr23R?.runway, "23R");

  const dep23L = classifyRunwayTrafficAircraft(
    { hex: "899005", flight: "EVA008", lat: 25.025, lon: 121.178, alt_baro: 2100, gs: 195, track: 229.2, baro_rate: 1400 },
    now
  );
  assert.equal(dep23L?.op, "DEP");
  assert.equal(dep23L?.runway, "23L");

  // 排除地面滑行、高空過境與非對齊跑道航機
  assert.equal(
    classifyRunwayTrafficAircraft({ hex: "899006", flight: "CAL178", lat: 25.0612, lon: 121.2233, alt_baro: "ground", gs: 6.8, track: 49 }, now),
    null,
    "地面滑行機不得計入跑道實測"
  );
  assert.equal(
    classifyRunwayTrafficAircraft({ hex: "899007", flight: "CAL155", lat: 25.023, lon: 121.042, alt_baro: 2800, gs: 178, track: 167, baro_rate: -448 }, now),
    null,
    "尚未對準五邊之航機不得計入"
  );
  assert.equal(
    classifyRunwayTrafficAircraft({ hex: "899008", flight: "ANA829", lat: 25.083, lon: 121.229, alt_baro: 34000, gs: 440, track: 49, baro_rate: 0 }, now),
    null,
    "高空過境不得計入"
  );
});

// 24. 近 90 分鐘滾動跑道運作模式統計：南起北降、混合模式、單跑道、逾期淘汰與實測風向覆寫
test("桃機跑道實測模式統計 (南起北降 / 混合 / 單跑道 / 滾動去重與逾期淘汰)", () => {
  const now = Math.floor(Date.parse("2026-12-16T15:00:00+08:00") / 1000);
  const metar05 = analyzeRctpMetar({ wdir: 50, wspd: 12, rawOb: "RCTP 160700Z 05012KT 9999 FEW025 22/16 Q1018" });
  const prev = [
    { ts: now - 1200, hex: "a1", callsign: "CAL157", op: "ARR", runway: "05L", side: "north", flow: "05" },
    { ts: now - 6000, hex: "old1", callsign: "OLD999", op: "ARR", runway: "05R", side: "south", flow: "05" }, // >90m 應淘汰
  ];
  const cur = [
    { ts: now, hex: "a2", callsign: "SJX1835", op: "ARR", runway: "05L", side: "north", flow: "05" },
    { ts: now, hex: "d1", callsign: "EVA164", op: "DEP", runway: "05R", side: "south", flow: "05" },
    { ts: now, hex: "a1", callsign: "CAL157", op: "ARR", runway: "05L", side: "north", flow: "05" }, // 30分內同機同向去重
  ];
  const seg = summarizeLiveRunwayOps(cur, prev, metar05, now);
  assert.equal(seg.mode, "segregated_south_dep_north_arr");
  assert.equal(seg.arr_runway, "05L");
  assert.equal(seg.dep_runway, "05R");
  assert.equal(seg.sample_count, 3, "應淘汰 90 分鐘前舊樣本並對 30 分內同機去重");
  assert.equal(seg.display_runways, "05R 起飛 · 05L 降落");

  // 混合模式
  const mixed = summarizeLiveRunwayOps(
    [
      { ts: now, hex: "m1", callsign: "CI1", op: "ARR", runway: "05L", side: "north", flow: "05" },
      { ts: now, hex: "m2", callsign: "CI2", op: "ARR", runway: "05R", side: "south", flow: "05" },
      { ts: now, hex: "m3", callsign: "BR1", op: "DEP", runway: "05R", side: "south", flow: "05" },
      { ts: now, hex: "m4", callsign: "BR2", op: "DEP", runway: "05L", side: "north", flow: "05" },
    ],
    [],
    metar05,
    now
  );
  assert.equal(mixed.mode, "mixed");
  assert.equal(mixed.arr_runway, "both");

  // 實測 23 跑道覆寫 METAR 弱風預設 05
  const metarCalm = analyzeRctpMetar({ wdir: 200, wspd: 2, rawOb: "RCTP 160700Z 20002KT 9999 FEW025 22/16 Q1018" });
  const flow23 = summarizeLiveRunwayOps(
    [
      { ts: now, hex: "s1", callsign: "NH1", op: "ARR", runway: "23R", side: "north", flow: "23" },
      { ts: now, hex: "s2", callsign: "JL1", op: "DEP", runway: "23L", side: "south", flow: "23" },
    ],
    [],
    metarCalm,
    now
  );
  assert.equal(flow23.active_flow, "23");
  assert.equal(flow23.flow_confirmed, true);
  assert.equal(flow23.display_runways, "23L 起飛 · 23R 降落");
});

test("非常態偵測：codeshare 9xxx 重複列去重不誤報、常態班不命中", () => {
  const now = Math.floor(Date.now() / 1000);
  const mk = (flight_no, airline_iata, direction, remote_iata, offsetH, extra = {}) => ({
    flight_no, airline_iata, airline_zh: airline_iata, direction, remote_iata,
    remote_city: remote_iata, terminal: "1", gate: "A1", aircraft: "A350-900",
    status_text: "準時ON TIME", scheduled_epoch: now + offsetH * 3600,
    estimated_epoch: now + offsetH * 3600, sort_epoch: now + offsetH * 3600, is_cargo: false, ...extra,
  });
  const rows = [];
  // 常態 CI/BR 高頻班次填滿資料窗
  for (let i = 0; i < 12; i++) rows.push(mk(`CI${100 + i}`, "CI", "ARR", "NRT", -20 + i * 3));
  for (let i = 0; i < 12; i++) rows.push(mk(`BR${100 + i}`, "BR", "DEP", "NRT", -20 + i * 3));
  for (let i = 0; i < 220; i++) rows.push(mk(`CI${200 + (i % 60)}`, "CI", i % 2 ? "ARR" : "DEP", "KIX", -30 + i * 0.3));
  // codeshare：同一班三列，含 9xxx（TK9551 型態），營運為 BR76
  rows.push(mk("BR76", "BR", "ARR", "BKK", 5));
  rows.push(mk("TK9551", "TK", "ARR", "BKK", 5));
  rows.push(mk("AI7056", "AI", "ARR", "BKK", 5));
  const ops = dedupeFidsCodeshare(rows);
  assert.equal(ops.filter((r) => r.remote_iata === "BKK").length, 1, "codeshare 應去重為一列");
  assert.equal(ops.find((r) => r.remote_iata === "BKK").flight_no, "BR76");
  const ev = detectUnusualEvents({ fidsRows: rows, adsbAircraft: [], nowEpoch: now });
  assert.equal(ev.length, 0, `常態班與 codeshare 不得誤報，實際 ${JSON.stringify(ev.map((e) => e.flight_no))}`);
});

test("非常態偵測：ADS-B 進場但班表查無命中、班表內常態班不命中", () => {
  const now = Math.floor(Date.now() / 1000);
  const fidsRows = [{
    flight_no: "CI100", airline_iata: "CI", airline_zh: "中華航空", direction: "ARR",
    remote_iata: "NRT", remote_city: "東京", terminal: "1", gate: "A1", aircraft: "A350-900",
    status_text: "準時ON TIME", scheduled_epoch: now + 3600, estimated_epoch: now + 3600,
    sort_epoch: now + 3600, is_cargo: false,
  }];
  const adsb = [
    // 班表內常態班進場中：不得命中
    { flight: "CAL100", r: "B-18916", t: "A359", hex: "899001", lat: 25.02, lon: 121.05, alt_baro: 3000, gs: 180, track: 55, baro_rate: -800 },
    // 班表查無的外籍機低空下降朝桃機：疑似維修／轉降
    { flight: "DLH9911", r: "D-AIXA", t: "A359", hex: "3c6581", lat: 25.0, lon: 121.02, alt_baro: 4000, gs: 190, track: 60, baro_rate: -900 },
    // 高空過境：不得命中
    { flight: "ANA829", r: "JA873A", t: "B789", hex: "86d001", lat: 25.05, lon: 121.1, alt_baro: 36000, gs: 460, track: 230, baro_rate: 0 },
  ];
  const ev = detectUnusualEvents({ fidsRows, adsbAircraft: adsb, nowEpoch: now });
  assert.equal(ev.length, 1, `應只命中班表查無的進場機，實際 ${JSON.stringify(ev.map((e) => e.flight_no))}`);
  assert.equal(ev[0].reg, "D-AIXA");
  assert.match(ev[0].category_label, /維修|轉降/);
  assert.ok(ev[0].reasons.length >= 1 && /班表/.test(ev[0].reasons[0]));
});

test("非常態偵測：稀有航司加班機命中、常態貨機不誤標", () => {
  const now = Math.floor(Date.now() / 1000);
  const mk = (flight_no, airline_iata, direction, remote_iata, offsetH, extra = {}) => ({
    flight_no, airline_iata, airline_zh: airline_iata, direction, remote_iata,
    remote_city: remote_iata, terminal: "1", gate: "", aircraft: "",
    status_text: "準時ON TIME", scheduled_epoch: now + offsetH * 3600,
    estimated_epoch: now + offsetH * 3600, sort_epoch: now + offsetH * 3600, is_cargo: false, ...extra,
  });
  const rows = [];
  for (let i = 0; i < 220; i++) rows.push(mk(`CI${100 + (i % 60)}`, "CI", i % 2 ? "ARR" : "DEP", "NRT", -30 + i * 0.3));
  rows.push(
    mk("KE2027", "KE", "ARR", "ICN", 10),
    mk("KE2028", "KE", "DEP", "ICN", 12),
    // 常態貨機：航司低頻但班號常態、門檻較高不得誤標
    mk("KZ241", "KZ", "ARR", "NRT", 8, { is_cargo: true }),
    mk("KZ242", "KZ", "DEP", "NRT", 14, { is_cargo: true })
  );
  const ev = detectUnusualEvents({ fidsRows: rows, adsbAircraft: [], nowEpoch: now });
  assert.deepEqual(ev.map((e) => e.flight_no).sort(), ["KE2027", "KE2028"]);
  assert.match(ev[0].category_label, /包機|加班/);
});

test("非常態偵測：低頻定期班不標（星悅型態）、一次性稀有班仍命中", () => {
  const now = Math.floor(Date.now() / 1000);
  const mk = (flight_no, airline_iata, direction, remote_iata, offsetH, extra = {}) => ({
    flight_no, airline_iata, airline_zh: airline_iata, direction, remote_iata,
    remote_city: remote_iata, terminal: "1", gate: "", aircraft: "A320-200",
    status_text: "準時ON TIME", scheduled_epoch: now + offsetH * 3600,
    estimated_epoch: now + offsetH * 3600, sort_epoch: now + offsetH * 3600, is_cargo: false, ...extra,
  });
  const rows = [];
  for (let i = 0; i < 220; i++) rows.push(mk(`CI${100 + (i % 60)}`, "CI", i % 2 ? "ARR" : "DEP", "NRT", -30 + i * 0.3));
  rows.push(
    // 低頻定期班：稀有航司／航線／航點，但班號常態、機型常見、有來回配對 → 不標
    mk("7G801", "7G", "ARR", "KKJ", 6),
    mk("7G800", "7G", "DEP", "KKJ", 8),
    // 疑似包機：同樣稀有但 2xxx 編號 → 命中
    mk("KE2027", "KE", "ARR", "ICN", 10),
    mk("KE2028", "KE", "DEP", "ICN", 12),
    // 一次性出現：稀有航司僅此一班、無回程配對 → 命中
    mk("XX123", "XX", "ARR", "XYZ", 14)
  );
  const ev = detectUnusualEvents({ fidsRows: rows, adsbAircraft: [], nowEpoch: now });
  assert.deepEqual(
    ev.map((e) => e.flight_no).sort(),
    ["KE2027", "KE2028", "XX123"],
    `低頻定期班 7G 不得命中，實際 ${JSON.stringify(ev.map((e) => e.flight_no))}`
  );
});



test("ICAO->IATA 對照查證：AIQ=FD、HKC=RH、APG=Z2 等不得亂猜", () => {
  const cases = {
    CPA407: "CX407", TVJ566: "VZ566", AIQ242: "FD242", AHK680: "LD680",
    JTA301: "NU301", MDA362: "AE362", APG124: "Z2124", CSS357: "O3357",
    HKC346: "RH346", SFJ800: "7G800", ESR782: "ZE782", JJA6164: "7C6164",
    YZR7401: "Y87401",
  };
  for (const [callsign, expected] of Object.entries(cases)) {
    assert.equal(callsignToFlightKey(callsign), expected, `${callsign} 應轉為 ${expected}`);
  }
  assert.equal(ICAO_TO_IATA.AIQ, "FD", "AIQ 是 Thai AirAsia FD，不是 QZ");
  assert.equal(ICAO_TO_IATA.HKC, "RH", "HKC 是 Hong Kong Air Cargo RH，不是 UO");
  assert.equal(ICAO_TO_IATA.HKE, "UO");
  assert.equal(ICAO_TO_IATA.AWQ, "QZ");
});

test("非常態 ADS-B：三碼呼號正常班全數對上 FIDS 不得誤標（含 codeshare 去重列）", () => {
  const now = Math.floor(Date.now() / 1000);
  const pairs = [
    ["CPA407", "CX407"], ["TVJ566", "VZ566"], ["AIQ242", "FD242"], ["AHK680", "LD680"],
    ["JTA301", "NU301"], ["MDA362", "AE362"], ["APG124", "Z2124"], ["CSS357", "O3357"],
    ["HKC346", "RH346"], ["SFJ800", "7G800"], ["ESR782", "ZE782"], ["JJA6164", "7C6164"],
    ["YZR7401", "Y87401"],
  ];
  const mkRow = (flight_no, remote_iata, extra = {}) => ({
    flight_no, airline_iata: flight_no.slice(0, 2), airline_zh: flight_no.slice(0, 2),
    direction: "ARR", remote_iata, remote_city: remote_iata, terminal: "1", gate: "",
    aircraft: "A320-200", status_text: "準時ON TIME",
    scheduled_epoch: now + 1800, estimated_epoch: now + 1800, sort_epoch: now + 1800,
    is_cargo: false, ...extra,
  });
  // CX407 與 BR407 同時間同航點：codeshare 去重會移除其中一列，原始列比對仍須命中
  const fidsRows = [mkRow("BR407", "HKG"), ...pairs.map(([_, fn], i) => mkRow(fn, i === 0 ? "HKG" : `X${i}`))];
  const adsb = pairs.map(([callsign], i) => ({
    flight: callsign, r: `B-TEST${i}`, t: "A320", hex: `abc00${i}`,
    lat: 25.0, lon: 121.02, alt_baro: 4000, gs: 190, track: 60, baro_rate: -900,
  }));
  const ev = detectUnusualEvents({ fidsRows, adsbAircraft: adsb, nowEpoch: now });
  assert.equal(ev.length, 0, `正常班不得誤標，實際 ${JSON.stringify(ev.map((e) => e.callsign))}`);
});

test("非常態 ADS-B：輔助比對（數字+方向+時間窗／前綴數字）、停場舊呼號、prev 誤判清除", () => {
  const now = Math.floor(Date.now() / 1000);
  const mkRow = (flight_no, direction = "ARR", offsetH = 1) => ({
    flight_no, airline_iata: flight_no.slice(0, 2), airline_zh: flight_no.slice(0, 2),
    direction, remote_iata: "NRT", remote_city: "東京", terminal: "1", gate: "",
    aircraft: "A320-200", status_text: "準時ON TIME",
    scheduled_epoch: now + offsetH * 3600, estimated_epoch: now + offsetH * 3600,
    sort_epoch: now + offsetH * 3600, is_cargo: false,
  });
  const descending = (flight, hex) => ({
    flight, r: "B-TESTX", t: "A320", hex, lat: 25.0, lon: 121.02,
    alt_baro: 4000, gs: 190, track: 60, baro_rate: -900,
  });
  const fidsRows = [mkRow("ZZ123"), mkRow("7C164"), mkRow("CX407", "ARR", 0.5)];
  const adsb = [
    descending("XXX123", "aa0001"), // 對照表未收錄航司，數字+方向+時間窗對上 ZZ123 -> 正常班
    descending("JJA6164", "aa0002"), // 呼號多一位前綴，對上 FIDS 7C164 -> 正常班
    descending("XXX124", "aa0003"), // 查無任何對應 -> 仍應命中
    // 停場靜止舊呼號（地面 gs=0、班表查無）-> 不得誤標
    { flight: "CPA999", r: "B-TESTP", t: "B77W", hex: "aa0004", lat: 25.0777, lon: 121.2328, alt_baro: "ground", gs: 0, track: 0 },
    // 地面滑行中且班表查無的 9xxx -> 仍應命中
    { flight: "DLH9911", r: "D-AIXA", t: "A359", hex: "aa0005", lat: 25.0777, lon: 121.2328, alt_baro: "ground", gs: 15, track: 50 },
  ];
  const prevEvents = [{
    dedupe_key: "ADSB|aa0009|ARR", direction: "ARR", flight_no: "CX407", callsign: "CPA407",
    reg: "B-TEST9", hex: "aa0009", sort_epoch: now - 3600, last_seen_epoch: now - 3600,
    status_text: "桃機地面（ADS-B）", category_label: "疑似維修／轉降抵達",
    live_adsb: { on_ground: true, gs_kt: 0 },
  }];
  const ev = detectUnusualEvents({ fidsRows, adsbAircraft: adsb, prevEvents, nowEpoch: now });
  assert.deepEqual(
    ev.map((e) => e.callsign).sort(),
    ["DLH9911", "XXX124"],
    `輔助比對／停場／prev 清除後應只剩真異常，實際 ${JSON.stringify(ev.map((e) => e.callsign))}`
  );
});

test("非常態 ADS-B：松山進出流量不誤標（MDA1263/MDA362 型態），真異常仍命中", () => {
  const now = Math.floor(Date.now() / 1000);
  const adsb = [
    // MDA1263 型態：松山起飛往澎湖，距桃機約 32 km、1,000 ft 爬升、航向 106
    { flight: "MDA1263", r: "B-16858", t: "AT76", hex: "89914d", lat: 25.06, lon: 121.55, alt_baro: 1000, gs: 105, track: 106, baro_rate: 800 },
    // MDA362 型態：國內線進松山，桃機西南約 17 km、5,975 ft 下降、航向 48（高度遠高於五邊剖面）
    { flight: "MDA362", r: "B-16867", t: "AT76", hex: "899150", lat: 24.96, lon: 121.11, alt_baro: 5975, gs: 195, track: 48, baro_rate: -900 },
    // 非 MDA 的松山離場（通用規則，非航司黑名單）
    { flight: "UIA8801", r: "B-17001", t: "AT76", hex: "899151", lat: 25.06, lon: 121.55, alt_baro: 1200, gs: 110, track: 100, baro_rate: 900 },
    // 松山東側進場（距松山明顯比桃機近、低空下降朝西）
    { flight: "UIA8802", r: "B-17002", t: "AT76", hex: "899152", lat: 25.07, lon: 121.75, alt_baro: 6000, gs: 190, track: 280, baro_rate: -900 },
    // 真異常進場：桃機五邊剖面內下降、班表查無 -> 命中
    { flight: "XXX124", r: "B-TESTX", t: "A320", hex: "aa0010", lat: 25.0, lon: 121.02, alt_baro: 4000, gs: 190, track: 60, baro_rate: -900 },
    // 真異常離場：桃機東北爬升、高度剖面合理、班表查無 -> 命中
    { flight: "XXX9911", r: "B-TESTY", t: "A359", hex: "aa0011", lat: 25.15, lon: 121.35, alt_baro: 5000, gs: 250, track: 50, baro_rate: 1500 },
  ];
  const prevEvents = [
    { dedupe_key: "ADSB|89914d|DEP", direction: "DEP", flight_no: "AE1263", callsign: "MDA1263", reg: "B-16858", hex: "89914d", sort_epoch: now - 1800, last_seen_epoch: now - 1800, status_text: "離場爬升中（ADS-B）", live_adsb: { distance_km: 34, alt_ft: 1000, gs_kt: 105, track: 106, on_ground: false } },
    { dedupe_key: "ADSB|899150|ARR", direction: "ARR", flight_no: "AE362", callsign: "MDA362", reg: "B-16867", hex: "899150", sort_epoch: now - 1800, last_seen_epoch: now - 1800, status_text: "進場中（ADS-B）", live_adsb: { distance_km: 18, alt_ft: 5975, gs_kt: 195, track: 48, on_ground: false } },
  ];
  const ev = detectUnusualEvents({ fidsRows: [], adsbAircraft: adsb, prevEvents, nowEpoch: now });
  assert.deepEqual(
    ev.map((e) => e.callsign).sort(),
    ["XXX124", "XXX9911"],
    `松山流量不得誤標、真異常須保留，實際 ${JSON.stringify(ev.map((e) => e.callsign))}`
  );
});

test("非常態 FIDS：SC4085/86 青島型態真異常保留", () => {
  const now = Math.floor(Date.now() / 1000);
  const mk = (flight_no, airline_iata, direction, remote_iata, offsetH) => ({
    flight_no, airline_iata, airline_zh: airline_iata, direction, remote_iata,
    remote_city: remote_iata, terminal: "1", gate: "", aircraft: "A320-200",
    status_text: "準時ON TIME", scheduled_epoch: now + offsetH * 3600,
    estimated_epoch: now + offsetH * 3600, sort_epoch: now + offsetH * 3600, is_cargo: false,
  });
  const rows = [];
  for (let i = 0; i < 220; i++) rows.push(mk(`CI${100 + (i % 60)}`, "CI", i % 2 ? "ARR" : "DEP", "NRT", -30 + i * 0.3));
  rows.push(mk("SC4085", "SC", "ARR", "TAO", 6), mk("SC4086", "SC", "DEP", "TAO", 8));
  const ev = detectUnusualEvents({ fidsRows: rows, adsbAircraft: [], nowEpoch: now });
  assert.deepEqual(ev.map((e) => e.flight_no).sort(), ["SC4085", "SC4086"]);
});

test("拍攝建議：太陽位置、05/23 拍攝點、順逆光、夜拍與明日註明", () => {
  const noonSummer = Math.floor(Date.parse("2026-06-21T12:00:00+08:00") / 1000);
  const sun = sunPosition(noonSummer);
  assert.ok(sun.altitude_deg > 70, `夏至正午台北太陽高度應 >70°，實際 ${sun.altitude_deg}`);
  const midnight = Math.floor(Date.parse("2026-12-17T02:00:00+08:00") / 1000);
  assert.ok(sunPosition(midnight).altitude_deg < 0, "深夜太陽高度應為負");

  const spotting05 = { active_flow: "05", visibility: "10+ km", flt_cat: "VFR", clouds: "FEW015", live_runway_ops: {} };
  const day = buildShootingAdvice(
    { direction: "ARR", estimated_epoch: noonSummer, aircraft_code: "A359" }, spotting05, noonSummer
  );
  assert.equal(day.night, false);
  assert.ok(["埔心", "戰備聯絡道", "二航觀景台"].includes(day.spot), `05 ARR 拍攝點異常: ${day.spot}`);
  assert.match(day.light, /順光|側光|逆光/);
  assert.match(day.focal, /mm/);
  assert.equal(day.runway, "05L");

  const night = buildShootingAdvice(
    { direction: "DEP", estimated_epoch: midnight, aircraft_code: "B77W" },
    { active_flow: "23", visibility: "10+ km", flt_cat: "VFR", clouds: "", live_runway_ops: {} },
    midnight
  );
  assert.equal(night.night, true);
  assert.equal(night.spot, "二航觀景台");
  assert.match(night.light, /夜拍/);
  assert.equal(night.runway, "23L");

  const tomorrow = buildShootingAdvice(
    { direction: "ARR", estimated_epoch: noonSummer + 86400, aircraft_code: "A320" }, spotting05, noonSummer
  );
  assert.match(tomorrow.note, /明日風向未定/);
  const lowVis = buildShootingAdvice(
    { direction: "ARR", estimated_epoch: noonSummer, aircraft_code: "A320" },
    { ...spotting05, visibility: "2 km", flt_cat: "IFR" }, noonSummer
  );
  assert.equal(lowVis.spot, "二航觀景台");
});

test("塗裝到期：valid_to 格式解析、90 天 expiring_soon 與 summary 清單", () => {
  assert.equal(parseValidToDate("2027-03"), "2027-03-31");
  assert.equal(parseValidToDate("2025"), "2025-12-31");
  assert.equal(parseValidToDate("2026-09-15"), "2026-09-15");
  assert.equal(parseValidToDate(null), null);
  const now = Math.floor(Date.parse("2026-12-17T09:00:00+08:00") / 1000);
  const soon = liveryExpiry("2027-01", now);
  assert.equal(soon.days_left, 45);
  assert.equal(soon.expiring_soon, true);
  assert.equal(liveryExpiry("2027-12", now).expiring_soon, false);
  assert.deepEqual(liveryExpiry(null, now), { valid_to: null, days_left: null, expiring_soon: false });
  const list = buildExpiringLiveries([
    { reg: "JA828J", livery_name: "A", valid_to: "2026-12", kind: "sticker" },
    { reg: "JA339J", livery_name: "B", valid_to: "2027-04", kind: "theme" },
    { reg: "B-OLD", livery_name: "C", valid_to: "2026-06", kind: "theme" },
    { reg: "B-NONE", livery_name: "D", valid_to: null, kind: "theme" },
  ], now);
  assert.deepEqual(list.map((x) => x.reg), ["JA828J"]);
  assert.equal(list[0].days_left, 14);
});

test("稀有度 history：去重、明日不入帳、180 天修剪、累積中誠實標示", () => {
  const now = Math.floor(Date.parse("2026-12-17T09:00:00+08:00") / 1000);
  const today = taipeiDateKey(now);
  const ev = (flight_no, reg, date) => ({
    flight_no, reg, direction: "ARR", remote_iata: "NRT", event_date_tpe: date,
    livery: { livery_name: "測試彩繪" },
  });
  const first = appendEventsToHistory([], [ev("CI100", "B-TEST1", today), ev("CI100", "B-TEST1", today)], now);
  assert.equal(first.entries.length, 1, "同日同航班同機號應去重");
  assert.equal(first.added, 1);
  const withTomorrow = appendEventsToHistory(first.entries, [ev("CI101", "B-TEST1", taipeiDateKey(now + 86400))], now);
  assert.equal(withTomorrow.entries.length, 1, "明日預告不得提前入帳");
  const old = { date: taipeiDateKey(now - 200 * 86400), flight_no: "CI1", reg: "B-OLD" };
  assert.equal(mergeHistoryEntries([old], first.entries, now).length, 1, "超過 180 天應修剪");
  assert.equal(historyCoverageDays(first.entries, now), 1);
  const accumulating = rarityForReg("B-TEST1", first.entries, now);
  assert.equal(accumulating.accumulating, true);
  assert.match(accumulating.label, /紀錄累積中/);
  assert.equal(accumulating.visits_30d, 1);
  assert.equal(accumulating.last_seen_tpe, today);

  // 累積滿 14 天後依實際次數標籤
  const mature = [];
  for (let d = 20; d >= 0; d -= 10) {
    mature.push({ date: taipeiDateKey(now - d * 86400), flight_no: `CI${100 + d}`, reg: "B-TEST1" });
  }
  mature.push({ date: taipeiDateKey(now - 20 * 86400), flight_no: "BR1", reg: "B-OTHER" });
  const rarity = rarityForReg("B-TEST1", mature, now);
  assert.equal(rarity.accumulating, false);
  assert.equal(rarity.visits_90d, 3);
  assert.match(rarity.label, /少見/);

  // publish_data union 合併：兩邊紀錄不互相洗掉
  const merged = mergeHistory(
    { updated_at_utc: "2026-12-17T01:00:00Z", entries: [{ date: today, flight_no: "CI100", reg: "B-TEST1" }] },
    { updated_at_utc: "2026-12-16T01:00:00Z", entries: [{ date: taipeiDateKey(now - 86400), flight_no: "CI100", reg: "B-TEST1" }] }
  );
  assert.equal(merged.entries.length, 2);
});

test("事件增補欄位：shooting_advice/rarity/livery_expiry 明日事件也有", () => {
  const now = Math.floor(Date.parse("2026-12-17T09:00:00+08:00") / 1000);
  const events = [{
    direction: "ARR", flight_no: "JL99", reg: "JA828J", aircraft_code: "B789",
    scheduled_epoch: now + 86400, estimated_epoch: now + 86400, sort_epoch: now + 86400,
    event_date_tpe: taipeiDateKey(now + 86400),
    livery: { livery_name: "ZIPAIR Sustainability", valid_to: "2026-12" },
  }];
  const annotated = annotateEventExtras(events, {
    spotting: { active_flow: "05", visibility: "10+ km", flt_cat: "VFR", clouds: "", live_runway_ops: {} },
    historyEntries: [], nowEpoch: now,
  });
  const tomorrow = buildTomorrowEvents(annotated, now);
  assert.equal(tomorrow.length, 1);
  assert.ok(tomorrow[0].shooting_advice.spot && tomorrow[0].shooting_advice.focal);
  assert.equal(tomorrow[0].rarity.accumulating, true);
  assert.equal(tomorrow[0].livery_expiry.expiring_soon, true);
});

test("全球明星機 live_worldwide：theme 精選、航線/下一站、查無誠實留空", () => {
  const now = Math.floor(Date.now() / 1000);
  const curated = new Map([
    ["B-THEME", { reg: "B-THEME", kind: "theme", livery_name: "主題彩繪", airline_iata: "CI", airline_name: "中華航空", aircraft: "A350-900" }],
    ["B-ALLI", { reg: "B-ALLI", kind: "alliance", livery_name: "聯盟彩繪", airline_iata: "BR", airline_name: "長榮航空", aircraft: "B777-300ER" }],
  ]);
  const live = [
    { reg: "B-ALLI", callsign: "EVA100", lat: 25.1, lon: 121.3, on_ground: false, at_tpe_ground: false, distance_km: 5, track: 50, aircraft_type: "B77W" },
    { reg: "B-THEME", callsign: "CAL101", lat: 35.0, lon: 140.0, on_ground: false, at_tpe_ground: false, distance_km: 2100, track: 230, aircraft_type: "A359" },
  ];
  const fidsRows = [{
    flight_no: "CI101", direction: "ARR", remote_iata: "NRT", remote_city: "東京",
    sort_epoch: now + 3600, scheduled_epoch: now + 3600,
  }];
  const out = buildLiveWorldwide(live, curated, { events: [], fidsRows, photosCache: {}, nowEpoch: now });
  assert.equal(out[0].reg, "B-THEME", "theme 精選飛行中應優先");
  assert.equal(out[0].featured_theme, true);
  assert.equal(out[0].route.from_iata, "NRT");
  assert.equal(out[0].route.to_iata, "TPE");
  assert.equal(out[0].next_stop_iata, "TPE");
  assert.deepEqual(out[0].position, { lat: 35.0, lon: 140.0 });
  assert.equal(out[1].route.source, null, "查無航線應誠實留空");
  assert.equal(out[1].next_stop, "");
});


test("卡片標籤精簡：表面最多狀態+提醒+信心，來源/種類不做膠囊", () => {
  const app = fs.readFileSync(path.join(ROOT, "assets", "app.js"), "utf8");
  for (const gone of ["badge-tier", "badge-kind", "badge-source", "badge-live", "精選核實</span>", "即將抵達 ARR", "即將出發 DEP"])
    assert.ok(!app.includes(gone), `不應再出現 ${gone}`);
  assert.ok(app.includes("來源："), "來源應收進詳情一行小字");
  // valid_to 2026-12 以月底計：2026-12-17 剩 14 天（不是 24）
  const now = Math.floor(Date.parse("2026-12-17T09:00:00+08:00") / 1000);
  assert.equal(liveryExpiry("2026-12", now).days_left, 14);
});

test("狀態膠囊：即將抵達/出發只在預計前 60 分鐘內，遠班不標", () => {
  const app = fs.readFileSync(path.join(ROOT, "assets", "app.js"), "utf8");
  const start = app.indexOf("function statusBadgeFor");
  assert.ok(start >= 0, "app.js 應有 statusBadgeFor");
  let depth = 0;
  let end = -1;
  for (let i = app.indexOf(") {", start) + 2; i < app.length; i++) {
    if (app[i] === "{") depth++;
    else if (app[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  const statusBadgeFor = new Function(`${app.slice(start, end)}; return statusBadgeFor;`)();
  const now = Math.floor(Date.parse("2026-12-17T10:01:00+08:00") / 1000);
  const base = { completed: false, delayed: false, approaching: false, nowSec: now };
  // 截圖案例：20:05 抵達 / 20:10 起飛（還有約 10 小時）不得標即將
  assert.equal(statusBadgeFor({ ...base, direction: "ARR", targetEpoch: now + 10 * 3600 }), null);
  assert.equal(statusBadgeFor({ ...base, direction: "DEP", targetEpoch: now + 10 * 3600 }), null);
  assert.equal(statusBadgeFor({ ...base, direction: "ARR", targetEpoch: now + 61 * 60 }), null);
  assert.equal(statusBadgeFor({ ...base, direction: "ARR", targetEpoch: now + 3600 }).label, "即將抵達");
  assert.equal(statusBadgeFor({ ...base, direction: "DEP", targetEpoch: now + 30 * 60 }).label, "即將出發");
  // 進場中 / 延誤中 / 已抵達不受 60 分鐘限制
  assert.equal(statusBadgeFor({ ...base, direction: "ARR", approaching: true, targetEpoch: now + 10 * 3600 }).label, "進場中");
  assert.equal(statusBadgeFor({ ...base, direction: "DEP", delayed: true, targetEpoch: now + 10 * 3600 }).label, "延誤中");
  assert.equal(statusBadgeFor({ ...base, direction: "ARR", completed: true, targetEpoch: now - 600 }).label, "已抵達");
  assert.equal(statusBadgeFor({ ...base, direction: "DEP", completed: true, targetEpoch: now - 600 }).label, "已起飛");
});

test("實際離地為準：JX804 推出≠起飛，剛起飛保留以離地起算", () => {
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  // 快照：actual_off 為實際離地，actual_out 只是推出
  const snap = snapshotFromFlightAware({ body: { scheduled_arrivals: [] } }, { body: { scheduled_departures: [{
    ident_iata: "JX804", registration: "B-58552", cancelled: false, status: "Departed",
    scheduled_gate_departure_at: { user_local: "2026-12-17T15:00:00+08:00" },
    estimated_gate_departure_at: { user_local: "2026-12-17T15:00:00+08:00" },
    actual_out: { user_local: "2026-12-17T14:58:00+08:00" },
    actual_off: { user_local: "2026-12-17T15:24:00+08:00" },
    destination: { code_iata: "NRT", city: "Tokyo" }, gate_origin: "B4",
  }] } }, db, at("2026-12-17T15:28:00+08:00"));
  assert.equal(snap.flights[0].actual_epoch, at("2026-12-17T15:24:00+08:00"));
  assert.equal(snap.flights[0].gate_epoch, at("2026-12-17T14:58:00+08:00"));
  // ADS-B 推估：15:29 距桃機約 15km、336kt → 離地約 4-5 分鐘前，不是 28 分鐘前
  const est = estimateActualRunwayEpoch({ direction: "DEP" }, { on_ground: false, distance_km: 15, gs_kt: 336 }, at("2026-12-17T15:29:00+08:00"));
  assert.ok(est >= at("2026-12-17T15:23:00+08:00") && est <= at("2026-12-17T15:26:00+08:00"), `ADS-B 推估離地 ${est}`);
  assert.equal(estimateActualRunwayEpoch({ direction: "DEP" }, { on_ground: true, distance_km: 1, gs_kt: 15 }, at("2026-12-17T15:10:00+08:00")), null);
  // 前端分類：滑行中不完成、離地4分鐘完成且保留、離地11分鐘不保留
  const app = fs.readFileSync(path.join(ROOT, "assets", "app.js"), "utf8");
  const grab = (name) => { const st = app.indexOf(`function ${name}`); let d=0,en=-1; for(let i=app.indexOf(") {",st)+2;i<app.length;i++){ if(app[i]==="{")d++; else if(app[i]==="}"&&--d===0){en=i+1;break;} } return app.slice(st,en); };
  const { isEventCompleted, isRecentlyCompleted } = new Function(`${grab("adsbDeparted")};${grab("isTaxiing")};${grab("isEventCompleted")};${grab("isRecentlyCompleted")};return {isEventCompleted,isRecentlyCompleted};`)();
  const now = at("2026-12-17T15:28:00+08:00");
  const taxi = { direction:"DEP", status_text:"出發DEPARTED", gate_epoch: at("2026-12-17T14:58:00+08:00"), scheduled_epoch: at("2026-12-17T15:00:00+08:00"), live_adsb:{ on_ground:true } };
  assert.equal(isEventCompleted(taxi, at("2026-12-17T15:10:00+08:00")), false, "推出滑行中不算已起飛");
  const airborne = { ...taxi, actual_epoch: at("2026-12-17T15:24:00+08:00"), live_adsb:{ on_ground:false } };
  assert.equal(isEventCompleted(airborne, now), true);
  assert.equal(isRecentlyCompleted(airborne, now), true, "離地4分鐘留在主清單");
  assert.equal(isRecentlyCompleted(airborne, at("2026-12-17T15:35:00+08:00")), false);
  const arrAir = { direction:"ARR", status_text:"已到ARRIVED", live_adsb:{ on_ground:false } };
  assert.equal(isEventCompleted(arrAir, now), false, "空中進場不算已落地");
});

test("滑行中過期覆寫：IT706 ADS-B 已空中不得顯示滑行中/下一班", () => {
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  // 資料層：推出 15:20、離地 15:42，15:50 ADS-B 80km/20000ft → 推估離地約 15:42
  const est = estimateActualRunwayEpoch(
    { direction: "DEP", gate_epoch: at("2026-12-17T15:20:00+08:00") },
    { on_ground: false, alt_ft: 20000, distance_km: 80, gs_kt: 420 },
    at("2026-12-17T15:50:00+08:00"));
  assert.ok(est >= at("2026-12-17T15:38:00+08:00") && est <= at("2026-12-17T15:46:00+08:00"), `IT706 推估離地 ${est}`);
  // 低空近距離不覆寫（剛離地未達門檻交給 actual_epoch）
  assert.equal(estimateActualRunwayEpoch({ direction:"DEP" }, { on_ground:false, alt_ft:800, distance_km:5, gs_kt:180 }, at("2026-12-17T15:43:00+08:00")), null);
  const app = fs.readFileSync(path.join(ROOT, "assets", "app.js"), "utf8");
  const grab = (name) => { const st = app.indexOf(`function ${name}`); let d=0,en=-1; for(let i=app.indexOf(") {",st)+2;i<app.length;i++){ if(app[i]==="{")d++; else if(app[i]==="}"&&--d===0){en=i+1;break;} } return app.slice(st,en); };
  const fns = new Function(`${grab("adsbDeparted")};${grab("isTaxiing")};${grab("isEventCompleted")};return {adsbDeparted,isTaxiing,isEventCompleted};`)();
  const base = { direction:"DEP", flight_no:"IT706", status_text:"出發DEPARTED", gate_epoch: at("2026-12-17T15:20:00+08:00"), scheduled_epoch: at("2026-12-17T15:05:00+08:00") };
  const airborne = { ...base, live_adsb:{ on_ground:false, alt_ft:20000, distance_km:80, gs_kt:420 } };
  assert.equal(fns.adsbDeparted(airborne), true);
  assert.equal(fns.isTaxiing(airborne), false, "已飛走不得滑行中");
  assert.equal(fns.isEventCompleted(airborne, at("2026-12-17T15:50:00+08:00")), true, "已飛走不選下一班");
  const ground = { ...base, live_adsb:{ on_ground:true, alt_ft:0, distance_km:1, gs_kt:0 } };
  assert.equal(fns.isTaxiing(ground), true);
  assert.equal(fns.isEventCompleted(ground, at("2026-12-17T15:37:00+08:00")), false);
  assert.ok(app.includes("滑行中 · 已推出"), "大卡片滑行中應顯示推出時間而非下一班表定");
});

console.log(`\n🎉 全部 ${passed} 項單元測試通過！`);

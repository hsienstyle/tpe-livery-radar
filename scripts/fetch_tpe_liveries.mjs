#!/usr/bin/env node
/**
 * 桃園機場彩繪機預告雷達 (TPE Livery Radar) — 零月費雙通道雲端採集引擎 (v2)
 *
 * 100% 合法公開、零 API Key 預設即可完整運作：
 * 1. 桃園機場官方即時客貨運排班 (taoyuan-airport.com a_flight_v4.txt + af_flight_v4.txt)
 *    → 官方最準確航廈 (T1/T2)、登機門、行李轉盤、中文城市名、表定/預計時間與航班狀態
 * 2. 免 Key 全球即時 ADS-B 雷達 (api.adsb.lol/v2/reg/...，備援 opendata.adsb.fi)
 *    → 追蹤全艦隊彩繪機即時呼號 (Callsign)、高度、航速、距桃機公里數，透過 ICAO→IATA 精準串接桃機官方班表！
 * 3. 選配官方預告升級插槽（GitHub Secrets，未設定自動跳過）：
 *    - AERODATABOX_API_KEY (RapidAPI)
 *    - AIRLABS_API_KEY
 *    → 啟用後可提前 24 小時取得尚未起飛之預派機號，並啟動全球 Livery 關鍵字自動偵測！
 * 4. 免 Key 真實機照增量快取 (api.planespotters.net)
 *    → 自動快取每架彩繪機高解析度實拍照片與攝影師署名
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const LIVERIES_PATH = path.join(DATA_DIR, "liveries.json");
const LIVE_OUT_PATH = path.join(DATA_DIR, "tpe_live.json");
const PHOTOS_CACHE_PATH = path.join(DATA_DIR, "photos_cache.json");

const TPE = { lat: 25.0777, lon: 121.2328, iata: "TPE", icao: "RCTP" };
const UA_BOT = "TPE-Livery-Radar/2.0 (+https://github.com/hsienstyle/tpe-livery-radar)";

// 常見執飛桃園機場航空公司 ICAO 3 碼呼號 -> IATA 2 碼對照表
const ICAO_TO_IATA = {
  CAL: "CI",
  EVA: "BR",
  SJX: "JX",
  TTW: "IT",
  UIA: "B7",
  MDA: "AE",
  ANA: "NH",
  AJX: "NQ",
  JAL: "JL",
  APJ: "MM",
  CPA: "CX",
  HKE: "UO",
  CRK: "HX",
  TGW: "TR",
  SIA: "SQ",
  UAE: "EK",
  KAL: "KE",
  AAR: "OZ",
  JJA: "7C",
  JNA: "LJ",
  TWB: "TW",
  ABL: "BX",
  THA: "TG",
  XAX: "D7",
  AXM: "AK",
  MAS: "MH",
  KLM: "KL",
  THY: "TK",
  UAL: "UA",
  DAL: "DL",
  PAL: "PR",
  CEB: "5J",
  HVN: "VN",
  VJC: "VJ",
  CES: "MU",
  CSN: "CZ",
  CCA: "CA",
  DKH: "HO",
  CQH: "9C",
  AMU: "NX",
  FDX: "FX",
  UPS: "5X",
  CLX: "CV",
  GTI: "5Y",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizeReg(reg) {
  if (!reg || typeof reg !== "string") return "";
  return reg.trim().toUpperCase().replace(/\s+/g, "");
}

/**
 * 將 ADS-B ICAO 呼號（如 "CAL0101", "SJX001", "EVA198", "TGW898"）轉成桃機標準鍵 "CI101", "JX1", "BR198", "TR898"
 */

export function normalizeFlightNo(flightNo) {
  if (!flightNo || typeof flightNo !== "string") return "";
  const clean = flightNo.trim().toUpperCase().replace(/[\s-]/g, "");
  const m = clean.match(/^([A-Z0-9]{2})0*([1-9][0-9]{0,3}[A-Z]?)$/);
  return m ? `${m[1]}${m[2]}` : clean;
}

export function isRegistryActive(entry) {
  return Boolean(entry) && entry.enabled !== false && !["removed", "expired", "retired"].includes(entry.status);
}

export function liveryFromRegistry(entry, matchMode = "curated") {
  if (!entry) return null;
  const tier = entry.tier ?? 1;
  return {
    reg: normalizeReg(entry.reg),
    match_mode: matchMode,
    auto_detected: false,
    is_curated: tier === 1,
    tier,
    tier_label: entry.tier_label || (tier === 2 ? "擴充名單" : "精選核實"),
    kind: entry.kind || "theme",
    source_url: entry.source_url || null,
    last_verified: entry.last_verified || null,
    status: entry.status || (tier === 2 ? "unverified" : "active"),
    valid_from: entry.valid_from || null,
    valid_to: entry.valid_to || null,
    airline_iata: entry.airline_iata || "",
    airline_name: entry.airline_name || "",
    aircraft: entry.aircraft || "",
    livery_name: entry.livery_name,
    livery_en: entry.livery_en || "",
    category: entry.category,
    accent: entry.accent,
    tags: entry.tags || [],
    notes: entry.notes || "",
  };
}

export function callsignToFlightKey(callsign, fallbackIata = "") {
  if (!callsign || typeof callsign !== "string") return "";
  const clean = callsign.trim().toUpperCase().replace(/\s+/g, "");
  // 格式 1：3 碼 ICAO + 數字（如 SJX001 / CAL164 / TGW898）
  const m3 = clean.match(/^([A-Z]{3})0*([1-9][0-9]{0,3}[A-Z]?)$/);
  if (m3) {
    const iata = ICAO_TO_IATA[m3[1]] || fallbackIata.toUpperCase();
    if (iata) return `${iata}${m3[2]}`;
  }
  // 格式 2：2 碼 IATA + 數字（如 CI101 / 7C2678）
  const m2 = clean.match(/^([A-Z0-9]{2})0*([1-9][0-9]{0,3}[A-Z]?)$/);
  if (m2) {
    return `${m2[1]}${m2[2]}`;
  }
  return "";
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function angleDiffDeg(a, b) {
  return Math.abs(((a - b + 540) % 360) - 180);
}

export function formatTaipeiISO(epochSec) {
  if (!epochSec || !Number.isFinite(epochSec)) return null;
  const dt = new Date(epochSec * 1000);
  const tpe = new Date(dt.getTime() + 8 * 3600 * 1000);
  return tpe.toISOString().replace("Z", "+08:00");
}

/** 台北日期鍵 YYYY-MM-DD */
export function taipeiDateKey(epochSec) {
  const iso = formatTaipeiISO(epochSec);
  return iso ? iso.slice(0, 10) : null;
}

/**
 * 事件信心等級：折返推估永遠不呈現為已確認。
 * confirmed=已公布機號 / inferred=折返推估 / pending=機號待公布
 */
export function eventConfidence(event) {
  if (event?.predicted_turnaround) {
    const legHint = event.direction === "DEP" ? "抵達外籍原機離場推估" : "去程原機折返推估";
    return {
      confidence: "inferred",
      confidence_label: "折返推估",
      confidence_basis: event.turnaround_from
        ? `依 ${event.turnaround_from} ${legHint}，機號尚未正式公布`
        : "依原機折返推估，機號尚未正式公布",
    };
  }
  if (event?.reg) {
    return { confidence: "confirmed", confidence_label: "已公布機號", confidence_basis: "預派機號已公布" };
  }
  return { confidence: "pending", confidence_label: "機號待公布", confidence_basis: "機號通常於起飛前數小時公布" };
}

export function annotateEventConfidence(event) {
  const epoch = event?.scheduled_epoch || event?.sort_epoch || event?.estimated_epoch;
  return { ...event, ...eventConfidence(event), event_date_tpe: taipeiDateKey(epoch) };
}

/** 明日（台北）事件：依表定時間日期篩選，附信心標籤，依時間排序。 */
export function buildTomorrowEvents(events, nowEpoch = Math.floor(Date.now() / 1000)) {
  const tomorrowKey = taipeiDateKey(nowEpoch + 24 * 3600);
  return (events || [])
    .map(annotateEventConfidence)
    .filter((e) => e.event_date_tpe === tomorrowKey)
    .sort((a, b) => (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12));
}

/** 明日分組：上午 <12 / 下午 12-18 / 晚上 >=18（台北時間） */
export function tomorrowGroup(epochSec) {
  const iso = formatTaipeiISO(epochSec);
  if (!iso) return "晚上";
  const hour = Number(iso.slice(11, 13));
  if (hour < 12) return "上午";
  if (hour < 18) return "下午";
  return "晚上";
}

/**
 * 解析桃園機場官方日期時間字串 ("2026/12/16", "14:25:00") 為 Unix Epoch (秒，基準 UTC+8)
 */
export function parseTaoyuanDateTime(dateStr, timeStr) {
  const d = (dateStr || "").trim();
  const t = (timeStr || "").trim();
  if (!d || !t || !/^\d{4}\/\d{2}\/\d{2}$/.test(d) || !/^\d{2}:\d{2}:\d{2}$/.test(t)) {
    return null;
  }
  const iso = `${d.replace(/\//g, "-")}T${t}+08:00`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * 核心雙引擎判斷：是否為彩繪機（精選中文圖鑑 OR 自動 Livery 關鍵字偵測）
 */
export function detectSpecialLivery(candidate, curatedMap, keywords) {
  const reg = normalizeReg(candidate.reg);
  const curatedEntry = reg ? curatedMap.get(reg) || null : null;
  if (curatedEntry && !isRegistryActive(curatedEntry)) return null;
  const curated = curatedEntry;

  const textPool = [
    candidate.owner_name || "",
    candidate.airline_name || "",
    candidate.aircraft_text || "",
    candidate.livery_hint || "",
  ]
    .filter(Boolean)
    .join(" | ");

  const lowerPool = textPool.toLowerCase();

  let extractedLiveryTag = "";
  const parenMatches = [...textPool.matchAll(/\(([^()]{3,80})\)/g)];
  for (const m of parenMatches) {
    const inner = m[1].trim();
    const innerLower = inner.toLowerCase();
    if (keywords.some((kw) => innerLower.includes(kw))) {
      extractedLiveryTag = inner;
      break;
    }
  }

  const matchedKeyword = keywords.find((kw) => lowerPool.includes(kw)) || null;
  const autoDetected = Boolean(extractedLiveryTag || matchedKeyword);

  if (!curated && !autoDetected) {
    return null;
  }

  const fallbackAccent =
    matchedKeyword?.includes("star") || matchedKeyword?.includes("skyteam")
      ? "#94A3B8"
      : matchedKeyword?.includes("pikachu") || matchedKeyword?.includes("pokemon")
        ? "#FACC15"
        : "#38BDF8";

  const inferredCategory = curated
    ? curated.category
    : /alliance|skyteam|oneworld/i.test(textPool)
      ? "聯盟彩繪"
      : /pikachu|pokemon|kitty|sanrio|disney|snoopy|peanuts|star wars/i.test(textPool)
        ? "動漫 IP"
        : /retro|anniversary|years/i.test(textPool)
          ? "復古紀念"
          : "特別彩繪";

  const cleanAirlineBase = (candidate.airline_name || candidate.owner_name || "")
    .replace(/\s*\([^)]*\)\s*/g, "")
    .trim();

  return {
    reg: reg || "UNKNOWN",
    match_mode: curated && autoDetected ? "both" : curated ? "curated" : "auto_livery",
    auto_detected: !curated,
    is_curated: curated ? (curated.tier ?? 1) === 1 : false,
    tier: curated ? curated.tier ?? 1 : 2,
    tier_label: curated ? curated.tier_label || ((curated.tier ?? 1) === 2 ? "擴充名單" : "精選核實") : "自動偵測",
    kind: curated?.kind || (/alliance|skyteam|oneworld/i.test(textPool) ? "alliance" : "theme"),
    source_url: curated?.source_url || null,
    last_verified: curated?.last_verified || null,
    status: curated?.status || "unverified",
    airline_iata: curated?.airline_iata || candidate.airline_iata || "",
    airline_name: curated?.airline_name || cleanAirlineBase || candidate.airline_iata || "未知航空",
    aircraft: curated?.aircraft || candidate.aircraft_code || candidate.aircraft_text || "未知機型",
    livery_name:
      curated?.livery_name ||
      extractedLiveryTag ||
      `${cleanAirlineBase || "特別"} 彩繪機 (${matchedKeyword})`,
    livery_en: extractedLiveryTag || curated?.livery_en || "",
    category: inferredCategory,
    accent: curated?.accent || fallbackAccent,
    tags: curated?.tags || ["✨ 自動偵測彩繪"],
    notes:
      curated?.notes ||
      `系統於桃園機場航班調度中自動偵測到「${extractedLiveryTag || matchedKeyword}」塗裝標記。`,
  };
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 桃園機場官方即時客貨運排班解析器 (Big5 CSV -> 索引 Map)
 */
export function parseTaoyuanFidsText(text, isCargo = false) {
  const rows = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const cols = rawLine.split(",");
    if (cols.length < 15) continue;

    const terminal = cols[0].trim();
    const dirRaw = cols[1].trim().toUpperCase();
    if (dirRaw !== "A" && dirRaw !== "D") continue;

    const airlineIata = cols[2].trim().toUpperCase();
    const airlineZh = cols[3].trim();
    const numRaw = cols[4].trim().replace(/^0+/, "");
    if (!airlineIata || !numRaw) continue;

    const flightKey = `${airlineIata}${numRaw}`;
    const gate = cols[5].trim();
    const schedEpoch = parseTaoyuanDateTime(cols[6], cols[7]);
    const estEpoch = parseTaoyuanDateTime(cols[8], cols[9]);
    const remoteIata = cols[10].trim().toUpperCase();
    const remoteEn = cols[11].trim();
    const remoteZh = cols[12].trim();
    const statusRaw = cols[13].trim();
    const aircraft = cols[14].trim();
    const baggage = (cols[18] || "").trim();

    const isActual = /已到|ARRIVED|出發|DEPARTED/i.test(statusRaw);

    rows.push({
      flight_key: flightKey,
      flight_no: flightKey,
      direction: dirRaw === "A" ? "ARR" : "DEP",
      airline_iata: airlineIata,
      airline_zh: airlineZh,
      terminal,
      gate,
      baggage,
      remote_iata: remoteIata,
      remote_city: remoteZh || remoteEn || remoteIata,
      remote_city_en: remoteEn,
      aircraft,
      status_text: statusRaw || "已排班",
      scheduled_epoch: schedEpoch,
      estimated_epoch: estEpoch || schedEpoch,
      actual_epoch: isActual ? estEpoch || schedEpoch : null,
      sort_epoch: estEpoch || schedEpoch,
      is_cargo: isCargo,
    });
  }
  return rows;
}

async function fetchTaoyuanOfficialFids() {
  const endpoints = [
    { url: "https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt", cargo: false },
    { url: "https://www.taoyuan-airport.com/uploads/flightx/af_flight_v4.txt", cargo: true },
  ];
  const allRows = [];
  const decoder = new TextDecoder("big5");

  for (const ep of endpoints) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(ep.url, { headers: { "User-Agent": UA_BOT }, signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const text = decoder.decode(buf);
      allRows.push(...parseTaoyuanFidsText(text, ep.cargo));
    } catch (err) {
      console.warn(`[taoyuan-fids] ${ep.url} failed: ${err.message}`);
    }
  }

  // 以 flight_key 建索引（同一航班號可能出現昨日/今日/明日共 2~3 筆）
  const byFlightKey = new Map();
  for (const row of allRows) {
    if (!byFlightKey.has(row.flight_key)) byFlightKey.set(row.flight_key, []);
    byFlightKey.get(row.flight_key).push(row);
  }
  return { rows: allRows, byFlightKey, totalFlights: allRows.length };
}

/**
 * 選配升級插槽 A：AeroDataBox (RapidAPI)
 */
async function fetchAeroDataBoxSchedules(apiKey, curatedMap, keywords) {
  const now = new Date();
  const fmt = (d) => d.toISOString().slice(0, 16);
  const windows = [
    [new Date(now.getTime() - 1 * 3600 * 1000), new Date(now.getTime() + 11 * 3600 * 1000)],
    [new Date(now.getTime() + 11 * 3600 * 1000), new Date(now.getTime() + 23 * 3600 * 1000)],
  ];

  const matched = [];
  let totalScanned = 0;

  for (const [start, end] of windows) {
    const url = `https://aerodatabox.p.rapidapi.com/flights/airports/iata/TPE/${fmt(start)}/${fmt(end)}?withLeg=true&direction=Both&withCancelled=false&withCodeshared=false&withCargo=true`;
    const json = await fetchJsonWithTimeout(url, {
      "x-rapidapi-key": apiKey,
      "x-rapidapi-host": "aerodatabox.p.rapidapi.com",
      Accept: "application/json",
    });

    for (const [key, direction] of [
      ["arrivals", "ARR"],
      ["departures", "DEP"],
    ]) {
      const list = json?.[key] || [];
      totalScanned += list.length;
      for (const f of list) {
        const reg = normalizeReg(f.aircraft?.reg || "");
        const movement = direction === "ARR" ? f.arrival : f.departure;
        const remote = direction === "ARR" ? f.departure : f.arrival;
        const schedIso = movement?.scheduledTime?.utc;
        const estIso = movement?.revisedTime?.utc || movement?.predictedTime?.utc;
        const schedSec = schedIso ? Math.floor(Date.parse(schedIso) / 1000) : null;
        const estSec = estIso ? Math.floor(Date.parse(estIso) / 1000) : null;

        const norm = {
          id: `${direction}_${(f.number || reg).replace(/\s+/g, "")}_${schedSec || "tbd"}`,
          direction,
          flight_no: (f.number || "").replace(/\s+/g, ""),
          callsign: f.callSign || "",
          reg,
          airline_iata: f.airline?.iata || "",
          airline_name: f.airline?.name || "",
          owner_name: "",
          aircraft_code: f.aircraft?.model || "",
          aircraft_text: f.aircraft?.model || "",
          remote_iata: remote?.airport?.iata || "",
          remote_city: remote?.airport?.municipalityName || remote?.airport?.name || "",
          remote_country: remote?.airport?.countryCode || "",
          terminal: movement?.terminal || "",
          gate: movement?.gate || "",
          baggage: movement?.baggageBelt || "",
          scheduled_epoch: schedSec,
          estimated_epoch: estSec,
          actual_epoch: null,
          sort_epoch: estSec || schedSec,
          scheduled_tpe: formatTaipeiISO(schedSec),
          estimated_tpe: formatTaipeiISO(estSec),
          status_text: f.status || "Scheduled",
          status_live: /enroute|approaching|departed/i.test(f.status || ""),
          source: "aerodatabox",
        };
        const livery = detectSpecialLivery(norm, curatedMap, keywords);
        if (livery) matched.push({ ...norm, livery });
      }
    }
    await sleep(400);
  }
  return { flights: matched, totalScanned, source: "aerodatabox" };
}

/**
 * 選配升級插槽 B：AirLabs Schedules
 */
async function fetchAirLabsSchedules(apiKey, curatedMap, keywords) {
  const matched = [];
  let totalScanned = 0;

  for (const [param, direction] of [
    ["arr_iata=TPE", "ARR"],
    ["dep_iata=TPE", "DEP"],
  ]) {
    const url = `https://airlabs.co/api/v9/schedules?${param}&api_key=${encodeURIComponent(apiKey)}`;
    const json = await fetchJsonWithTimeout(url, { Accept: "application/json" });
    const list = json?.response || [];
    totalScanned += list.length;

    for (const f of list) {
      const reg = normalizeReg(f.reg_number || "");
      const schedSec = direction === "ARR" ? f.arr_time_ts : f.dep_time_ts;
      const estSec = direction === "ARR" ? f.arr_estimated_ts : f.dep_estimated_ts;
      const norm = {
        id: `${direction}_${f.flight_iata || reg}_${schedSec || "tbd"}`,
        direction,
        flight_no: f.flight_iata || f.flight_icao || "",
        callsign: f.flight_icao || "",
        reg,
        airline_iata: f.airline_iata || "",
        airline_name: f.airline_iata || "",
        owner_name: "",
        aircraft_code: f.aircraft_icao || "",
        aircraft_text: f.aircraft_icao || "",
        remote_iata: direction === "ARR" ? f.dep_iata || "" : f.arr_iata || "",
        remote_city: direction === "ARR" ? f.dep_iata || "" : f.arr_iata || "",
        remote_country: "",
        terminal: (direction === "ARR" ? f.arr_terminal : f.dep_terminal) || "",
        gate: (direction === "ARR" ? f.arr_gate : f.dep_gate) || "",
        baggage: f.arr_baggage || "",
        scheduled_epoch: schedSec || null,
        estimated_epoch: estSec || null,
        actual_epoch: null,
        sort_epoch: estSec || schedSec || null,
        scheduled_tpe: formatTaipeiISO(schedSec),
        estimated_tpe: formatTaipeiISO(estSec),
        status_text: f.status || "scheduled",
        status_live: f.status === "active",
        source: "airlabs",
      };
      const livery = detectSpecialLivery(norm, curatedMap, keywords);
      if (livery) matched.push({ ...norm, livery });
    }
    await sleep(300);
  }
  return { flights: matched, totalScanned, source: "airlabs" };
}

/**
 * 100% 免費免 Key 全球雙網即時 ADS-B 雷達融合：
 * 永遠同時查詢 api.adsb.lol（歐美／東南亞覆蓋強）＋ opendata.adsb.fi（台灣／琉球／日本線覆蓋極強），取最新訊號合併！
 */
async function fetchAdsbLive(regs) {
  const uniqueRegs = [...new Set(regs.map(normalizeReg).filter(Boolean))];
  const liveByReg = new Map();
  const batchSize = 20;

  const parseAc = (ac, netName) => {
    const reg = normalizeReg(ac.r || "");
    if (!reg) return;
    const lat = typeof ac.lat === "number" ? ac.lat : null;
    const lon = typeof ac.lon === "number" ? ac.lon : null;
    const distKm = lat !== null && lon !== null ? Math.round(haversineKm(lat, lon, TPE.lat, TPE.lon)) : null;
    const track = typeof ac.track === "number" ? Math.round(ac.track) : null;
    const bearingToTpe = lat !== null && lon !== null ? bearingDeg(lat, lon, TPE.lat, TPE.lon) : null;
    const headingTowardTpe =
      track !== null && bearingToTpe !== null && angleDiffDeg(track, bearingToTpe) <= 42;
    const onGround =
      ac.alt_baro === "ground" ||
      (typeof ac.alt_baro === "number" && ac.alt_baro < 300 && (ac.gs || 0) < 60);
    const seenSec = typeof ac.seen === "number" ? Math.round(ac.seen) : 0;

    const prev = liveByReg.get(reg);
    // 若兩網皆收到同一架飛機，保留訊號較新或有座標的紀錄
    if (prev && prev.lat !== null && (lat === null || prev.seen_sec <= seenSec)) {
      return;
    }

    liveByReg.set(reg, {
      reg,
      hex: ac.hex || "",
      callsign: (ac.flight || "").trim(),
      aircraft_type: ac.t || "",
      lat,
      lon,
      alt_ft: typeof ac.alt_baro === "number" ? Math.round(ac.alt_baro) : onGround ? 0 : null,
      gs_kt: typeof ac.gs === "number" ? Math.round(ac.gs) : null,
      track,
      on_ground: onGround,
      distance_km: distKm,
      heading_toward_tpe: headingTowardTpe,
      at_tpe_ground: onGround && distKm !== null && distKm <= 8,
      seen_sec: seenSec,
      adsb_net: netName,
    });
  };

  let lolOk = false;
  let fiOk = false;

  // 網路 1：adsb.lol 批量查詢
  for (let i = 0; i < uniqueRegs.length; i += batchSize) {
    const batch = uniqueRegs.slice(i, i + batchSize);
    const url = `https://api.adsb.lol/v2/reg/${batch.map(encodeURIComponent).join(",")}`;
    try {
      const json = await fetchJsonWithTimeout(url, { Accept: "application/json" }, 12000);
      lolOk = true;
      for (const ac of json?.ac || []) parseAc(ac, "adsb.lol");
    } catch (err) {
      console.warn(`[adsb.lol] batch ${i / batchSize + 1} failed: ${err.message}`);
    }
    if (i + batchSize < uniqueRegs.length) await sleep(500);
  }

  // 網路 2：opendata.adsb.fi 批量融合查詢（補足台日／琉球／太平洋海域覆蓋）
  for (let i = 0; i < uniqueRegs.length; i += batchSize) {
    const batch = uniqueRegs.slice(i, i + batchSize);
    const url = `https://opendata.adsb.fi/api/v2/registration/${batch.map(encodeURIComponent).join(",")}`;
    try {
      const json = await fetchJsonWithTimeout(url, { Accept: "application/json" }, 12000);
      fiOk = true;
      for (const ac of json?.ac || []) parseAc(ac, "adsb.fi");
    } catch (err) {
      console.warn(`[adsb.fi] batch ${i / batchSize + 1} failed: ${err.message}`);
    }
    if (i + batchSize < uniqueRegs.length) await sleep(1050);
  }

  const activeSources = [lolOk ? "adsb.lol" : null, fiOk ? "adsb.fi" : null].filter(Boolean);
  return {
    liveByReg,
    source: activeSources.join("+") || "none",
    ok: lolOk || fiOk,
  };
}

/**
 * 核心創新：將 ADS-B 即時偵測到的彩繪機呼號，精準串接「桃園機場官方客貨運班表 (a_flight_v4.txt)」
 */
export function matchAdsbWithTaoyuanFids(liveByReg, fidsByFlightKey, curatedMap, nowEpoch = Math.floor(Date.now() / 1000)) {
  const matchedEvents = [];

  for (const [reg, live] of liveByReg.entries()) {
    const curated = curatedMap.get(reg);
    if (!isRegistryActive(curated)) continue;

    const flightKey = callsignToFlightKey(live.callsign, curated.airline_iata);
    if (!flightKey || !fidsByFlightKey.has(flightKey)) continue;

    // 找出距離「現在」物理合理且最接近的官方桃機班次（防昨日長程班機誤配今日同班號）
    const candidates = fidsByFlightKey.get(flightKey).filter((row) => {
      const ep = row.sort_epoch;
      if (!ep) return false;
      const diffHours = (ep - nowEpoch) / 3600;
      const dist = live.distance_km;

      if (row.direction === "DEP") {
        // 剛起飛（2 小時內）或即將起飛（2 小時內且飛機必須位於桃機周邊 <= 80 km）
        if (diffHours < -2 || diffHours > 2.5) return false;
        if (diffHours > 0.25 && dist !== null && dist > 80) return false;
        if (dist !== null && dist > 2200) return false;
        return true;
      }

      // ARR（抵達桃園）：允許剛落地 2 小時內 ～ 未來 17 小時內（涵蓋歐美長程剛起飛！）
      if (diffHours < -2 || diffHours > 17) return false;
      // 若飛機還在 3,000 km 以外，不可能在 2 小時內落地
      if (dist !== null && dist > 3000 && diffHours < 2) return false;
      return true;
    });
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => Math.abs(a.sort_epoch - nowEpoch) - Math.abs(b.sort_epoch - nowEpoch));
    const best = candidates[0];

    matchedEvents.push({
      id: `TPEFIDS_${best.direction}_${reg}_${best.scheduled_epoch || best.sort_epoch}`,
      direction: best.direction,
      flight_no: best.flight_no,
      callsign: live.callsign,
      reg,
      airline_iata: curated.airline_iata,
      airline_name: curated.airline_name,
      aircraft_code: curated.aircraft,
      aircraft_text: curated.aircraft,
      remote_iata: best.remote_iata,
      remote_city: best.remote_city,
      remote_country: "",
      terminal: best.terminal,
      gate: best.gate,
      baggage: best.baggage,
      scheduled_epoch: best.scheduled_epoch,
      estimated_epoch: best.estimated_epoch,
      actual_epoch: best.actual_epoch,
      sort_epoch: best.sort_epoch,
      scheduled_tpe: formatTaipeiISO(best.scheduled_epoch),
      estimated_tpe: formatTaipeiISO(best.estimated_epoch),
      status_text: best.status_text,
      status_live: true,
      source: "taoyuan_fids_adsb",
      livery: liveryFromRegistry(curated),
    });
  }

  return matchedEvents;
}

const TPE_HOME_CARRIERS = new Set(["CI", "BR", "JX", "IT", "B7", "AE"]);

/**
 * 原機折返（Turnaround）智慧預告引擎：
 * 台籍航空（CI/BR/JX/IT）執飛亞洲短中程去程航班（如 JX800/BR166/CI791/BR255）時，
 * 自動在桃園機場官方班表找出配對回程（±1 班號、同航點、+3.5h ~ +15.5h 內抵達），
 * 提前 4~12 小時精準預告該彩繪機返抵桃園的時間、航廈、登機門與行李轉盤！
 */
export function predictTurnaroundArrivals(liveByReg, fidsByFlightKey, curatedMap, nowEpoch = Math.floor(Date.now() / 1000)) {
  const predicted = [];

  for (const [reg, live] of liveByReg.entries()) {
    const curated = curatedMap.get(reg);
    if (!isRegistryActive(curated) || !TPE_HOME_CARRIERS.has(curated.airline_iata)) continue;
    // 僅針對短中程亞洲線（<= 5,000 km），排除跨洋長程班機誤配
    if (live.distance_km !== null && live.distance_km > 5000) continue;

    const flightKey = callsignToFlightKey(live.callsign, curated.airline_iata);
    if (!flightKey || !fidsByFlightKey.has(flightKey)) continue;

    // 找出該去程於過去 10 小時 ～ 未來 2 小時內自桃園起飛的官方班次
    const outboundDeps = fidsByFlightKey.get(flightKey).filter((row) => {
      if (row.direction !== "DEP" || !row.sort_epoch) return false;
      const diffH = (row.sort_epoch - nowEpoch) / 3600;
      return diffH >= -10 && diffH <= 2;
    });
    if (outboundDeps.length === 0) continue;

    outboundDeps.sort((a, b) => Math.abs(a.sort_epoch - nowEpoch) - Math.abs(b.sort_epoch - nowEpoch));
    const dep = outboundDeps[0];

    const m = flightKey.match(/^([A-Z0-9]{2})(\d+)$/);
    if (!m) continue;
    const [, airline, numStr] = m;
    const num = Number(numStr);
    const pairKeys = [`${airline}${num + 1}`, `${airline}${num - 1}`];

    let bestArr = null;
    for (const pk of pairKeys) {
      const arrCandidates = (fidsByFlightKey.get(pk) || []).filter((row) => {
        if (row.direction !== "ARR" || !row.sort_epoch) return false;
        if (row.remote_iata && dep.remote_iata && row.remote_iata !== dep.remote_iata) return false;
        const roundTripH = (row.sort_epoch - dep.sort_epoch) / 3600;
        if (roundTripH < 3.5 || roundTripH > 15.5) return false;
        if (row.sort_epoch < nowEpoch - 3600) return false;
        return true;
      });
      if (arrCandidates.length > 0) {
        arrCandidates.sort((a, b) => a.sort_epoch - b.sort_epoch);
        bestArr = arrCandidates[0];
        break;
      }
    }

    if (!bestArr) continue;

    predicted.push({
      id: `TURNAROUND_ARR_${reg}_${bestArr.scheduled_epoch || bestArr.sort_epoch}`,
      direction: "ARR",
      flight_no: bestArr.flight_no,
      callsign: "",
      reg,
      airline_iata: curated.airline_iata,
      airline_name: curated.airline_name,
      aircraft_code: curated.aircraft,
      aircraft_text: curated.aircraft,
      remote_iata: bestArr.remote_iata,
      remote_city: bestArr.remote_city,
      remote_country: "",
      terminal: bestArr.terminal,
      gate: bestArr.gate,
      baggage: bestArr.baggage,
      scheduled_epoch: bestArr.scheduled_epoch,
      estimated_epoch: bestArr.estimated_epoch,
      actual_epoch: bestArr.actual_epoch,
      sort_epoch: bestArr.sort_epoch,
      scheduled_tpe: formatTaipeiISO(bestArr.scheduled_epoch),
      estimated_tpe: formatTaipeiISO(bestArr.estimated_epoch),
      status_text: `${bestArr.status_text} · 原機折返 (${dep.flight_no})`,
      status_live: false,
      predicted_turnaround: true,
      turnaround_from: dep.flight_no,
      source: "taoyuan_turnaround_predict",
      livery: liveryFromRegistry(curated),
    });
  }

  return predicted;
}

/**
 * 外籍彩繪機「原機離場（Outbound Turnaround）」智慧預告引擎：
 * 當非台籍航空（如 EK / TG / TR / CX / NH / SQ / KL / MH / MU 等）確認飛來桃園（ARR），
 * 自動在桃園機場官方班表尋找落地後 +1.0h ~ +5.5h 之配對離場班次（±1 班號、同航點），
 * 零 API Key 提前 4~12 小時預告該外籍彩繪機的離場時間、航廈與登機門！
 */
export function predictForeignTurnaroundDepartures(inboundEvents, fidsByFlightKey, curatedMap, nowEpoch = Math.floor(Date.now() / 1000)) {
  const predicted = [];
  const seen = new Set();

  for (const arr of inboundEvents || []) {
    if (!arr || arr.direction !== "ARR" || !arr.sort_epoch) continue;
    const reg = normalizeReg(arr.reg || "");
    if (!reg) continue;
    const curated = curatedMap.get(reg);
    if (!isRegistryActive(curated)) continue;

    const airlineIata = (curated.airline_iata || arr.airline_iata || "").toUpperCase();
    // 台籍基地航空落地後常換班號或過夜，此引擎僅針對外籍航空原機折返離場
    if (!airlineIata || TPE_HOME_CARRIERS.has(airlineIata)) continue;

    const flightKey = normalizeFlightNo(arr.flight_no || "");
    const m = flightKey.match(/^([A-Z0-9]{2})(\d+)$/);
    if (!m) continue;
    const [, airline, numStr] = m;
    const num = Number(numStr);
    const pairKeys = [`${airline}${num + 1}`, `${airline}${num - 1}`];

    let bestDep = null;
    for (const pk of pairKeys) {
      const depCandidates = (fidsByFlightKey.get(pk) || []).filter((row) => {
        if (row.direction !== "DEP" || !row.sort_epoch) return false;
        if (row.remote_iata && arr.remote_iata && row.remote_iata !== arr.remote_iata) return false;
        const turnH = (row.sort_epoch - arr.sort_epoch) / 3600;
        if (turnH < 1.0 || turnH > 5.5) return false;
        if (row.sort_epoch < nowEpoch - 3600) return false;
        return true;
      });
      if (depCandidates.length > 0) {
        depCandidates.sort((a, b) => a.sort_epoch - b.sort_epoch);
        bestDep = depCandidates[0];
        break;
      }
    }
    if (!bestDep) continue;

    const dedupe = `${reg}|${bestDep.flight_no}|${bestDep.scheduled_epoch || bestDep.sort_epoch}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);

    predicted.push({
      id: `TURNAROUND_DEP_${reg}_${bestDep.scheduled_epoch || bestDep.sort_epoch}`,
      direction: "DEP",
      flight_no: bestDep.flight_no,
      callsign: "",
      reg,
      airline_iata: curated.airline_iata,
      airline_name: curated.airline_name,
      aircraft_code: curated.aircraft,
      aircraft_text: curated.aircraft,
      remote_iata: bestDep.remote_iata,
      remote_city: bestDep.remote_city,
      remote_country: "",
      terminal: bestDep.terminal,
      gate: bestDep.gate,
      baggage: bestDep.baggage,
      scheduled_epoch: bestDep.scheduled_epoch,
      estimated_epoch: bestDep.estimated_epoch,
      actual_epoch: bestDep.actual_epoch,
      sort_epoch: bestDep.sort_epoch,
      scheduled_tpe: formatTaipeiISO(bestDep.scheduled_epoch),
      estimated_tpe: formatTaipeiISO(bestDep.estimated_epoch),
      status_text: `${bestDep.status_text} · 外籍原機離場 (${arr.flight_no})`,
      status_live: false,
      predicted_turnaround: true,
      turnaround_from: arr.flight_no,
      source: "taoyuan_turnaround_predict",
      livery: liveryFromRegistry(curated),
    });
  }

  return predicted;
}

/**
 * 非常態班機偵測（疑似維修／調度／包機／轉降／政府專機／稀有航線）。
 * 官方班表不會標示「維修機」，以下全是推論訊號組合，寧可少報不要洗版：
 * 1) FIDS 路徑：先以「方向＋表定時間＋航點」把 codeshare 重複列去重（9xxx 絕大多數是
 *    codeshare 列，營運班號通常數字較短），再以全資料窗（約 3 天）內的航司／航線／
 *    機型出現次數評稀有度；但稀有度只是佐證，必須另有非常態訊號（2xxx+ 加班編號、
 *    9xxx 無 codeshare、稀有機型、或無回程配對的一次性出現）才命中——低頻定期班
 *    （如星悅北九州）航司／航線雖稀有、班號常態且有來回配對，不標示。貨機門檻更高。
 * 2) ADS-B 路徑：桃機附近低空進場／爬升離場／地面開機，但官方班表 ±6 小時查無此班。
 * 每筆附繁中判斷理由與信心標籤，不呈現為官方確認。
 */
const GOV_CALLSIGN_PATTERNS = [
  { re: /^(RCH|REACH)\d/, label: "美軍空運呼號（RCH）" },
  { re: /^(SAM|AF1|AF2|EXEC1F)\b/, label: "美國政府專機呼號" },
  { re: /^(ROCAF|ROCN|ROCA)\d/, label: "國軍呼號" },
  { re: /^(GAF|CFC|ASY|BAF|FAF|IAM|PLF|HUAF|SVF|NAF|RRR|KAF|QAF|UAEAF)\d/, label: "外國軍機呼號型態" },
];
const SMALL_GA_TYPES = new Set(["C172", "C152", "C182", "P28A", "DA40", "DA42", "SR22", "BE36", "PA34", "R44", "EC30", "B06", "S76", "UH60", "H60", "GLID", "ULAC"]);

export function dedupeFidsCodeshare(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    if (!row?.flight_no || !row.sort_epoch) continue;
    const key = `${row.direction}|${row.scheduled_epoch || row.sort_epoch}|${row.remote_iata || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const ops = [];
  for (const group of groups.values()) {
    const digits = (r) => (r.flight_no.match(/\d+/g) || [""]).join("").length;
    const sorted = [...group].sort(
      (a, b) => digits(a) - digits(b) || a.flight_no.localeCompare(b.flight_no)
    );
    ops.push({ ...sorted[0], codeshare_flight_nos: sorted.slice(1).map((r) => r.flight_no) });
  }
  return ops;
}

function unusualConfidence(score) {
  if (score >= 5) return { confidence: "high", confidence_label: "信心高" };
  if (score >= 3) return { confidence: "medium", confidence_label: "信心中" };
  return { confidence: "low", confidence_label: "信心低" };
}

export function detectUnusualEvents({ fidsRows = [], adsbAircraft = [], prevEvents = [], nowEpoch = Math.floor(Date.now() / 1000) } = {}) {
  const ops = dedupeFidsCodeshare(fidsRows);
  const countBy = (fn) => {
    const m = new Map();
    for (const r of ops) m.set(fn(r), (m.get(fn(r)) || 0) + 1);
    return m;
  };
  const airlineCount = countBy((r) => r.airline_iata);
  const routeCount = countBy((r) => `${r.airline_iata}|${r.remote_iata}`);
  const remoteCount = countBy((r) => r.remote_iata);
  const typeCount = countBy((r) => r.aircraft || "");
  const fidsKeys = new Set(ops.map((r) => `${r.direction}|${normalizeFlightNo(r.flight_no)}`));
  const fidsFlightNos = new Set((fidsRows || []).map((r) => normalizeFlightNo(r.flight_no)));

  const events = [];
  const seen = new Set();
  const push = (ev) => {
    const key = ev.dedupe_key;
    if (seen.has(key)) return;
    seen.add(key);
    events.push(ev);
  };

  // ── 路徑 1：FIDS 稀有航司／航線／非常態班號（資料窗太小時稀有度不可靠，整段跳過） ──
  for (const row of ops.length >= 200 ? ops : []) {
    if (!row.sort_epoch || row.sort_epoch < nowEpoch - 2 * 3600 || row.sort_epoch > nowEpoch + 36 * 3600) continue;
    if (/取消|CANCELLED/i.test(row.status_text || "")) continue;
    const num = Number((row.flight_no.slice(2).match(/\d+/) || [0])[0]);
    const aCnt = airlineCount.get(row.airline_iata) || 0;
    const rCnt = routeCount.get(`${row.airline_iata}|${row.remote_iata}`) || 0;
    const reasons = [];
    let score = 0;
    // 非常態訊號（稀有度不算）：低頻定期班只有稀有度、無訊號，不命中
    let hasUnusualSignal = false;
    if (aCnt <= 4 && rCnt <= 2) {
      score += 2;
      reasons.push(`近 3 天班表內 ${row.airline_zh || row.airline_iata} 僅出現 ${aCnt} 班、此航線僅 ${rCnt} 班，屬稀有航司／航線`);
    }
    if (!row.is_cargo && num >= 2000 && num < 9000) {
      score += 1;
      hasUnusualSignal = true;
      reasons.push(`航班號 ${row.flight_no} 為 2xxx 以上編號，常見於加班／包機（常態定期班多為 3 位數以下）`);
    }
    if (num >= 9000 && (row.codeshare_flight_nos || []).length === 0) {
      score += 2;
      hasUnusualSignal = true;
      reasons.push(`航班號 ${row.flight_no} 為 9xxx 且無 codeshare 重複列，疑似調度／維修 ferry 編號`);
    }
    if (row.aircraft && (typeCount.get(row.aircraft) || 0) <= 2) {
      score += 1;
      hasUnusualSignal = true;
      reasons.push(`機型 ${row.aircraft} 近 3 天班表內僅出現 ${typeCount.get(row.aircraft)} 次`);
    }
    if (row.remote_iata && (remoteCount.get(row.remote_iata) || 0) <= 4) {
      score += 1;
      reasons.push(`航點 ${row.remote_city || row.remote_iata} 近 3 天僅 ${remoteCount.get(row.remote_iata)} 班往返桃園`);
    }
    // 一次性出現：稀有航司在資料窗內只有這一班、無來回配對（低頻定期班必有配對）
    const hasPair = ops.some(
      (r) => r !== row && r.airline_iata === row.airline_iata &&
        r.remote_iata === row.remote_iata && r.direction !== row.direction
    );
    if (!hasPair && aCnt <= 2 && rCnt <= 1) {
      score += 1;
      hasUnusualSignal = true;
      reasons.push(`近 3 天班表內僅此一班、無對應回程配對，屬一次性出現`);
    }
    // 保守門檻：客機至少 3 分；貨機常態班次多，至少 4 分且航司極稀有才報。
    // 且必須有非常態訊號——單純稀有（低頻定期班）不標。
    const threshold = row.is_cargo ? 4 : 3;
    if (!hasUnusualSignal || score < threshold) continue;
    if (row.is_cargo && aCnt > 2) continue;
    const category =
      num >= 9000 ? { category: "ferry", category_label: "疑似維修／調度" }
      : num >= 2000 ? { category: "charter", category_label: "疑似包機／加班" }
      : { category: "rare", category_label: "稀有航線／航司" };
    push({
      id: `UNUSUAL_FIDS_${row.direction}_${row.flight_no}_${row.scheduled_epoch || row.sort_epoch}`,
      dedupe_key: `FIDS|${row.direction}|${row.flight_no}|${row.scheduled_epoch || row.sort_epoch}`,
      direction: row.direction,
      flight_no: row.flight_no,
      callsign: "",
      reg: "",
      hex: "",
      airline_iata: row.airline_iata,
      airline_name: row.airline_zh || row.airline_iata,
      aircraft: row.aircraft || "",
      remote_iata: row.remote_iata,
      remote_city: row.remote_city,
      terminal: row.terminal,
      gate: row.gate,
      scheduled_epoch: row.scheduled_epoch,
      estimated_epoch: row.estimated_epoch,
      sort_epoch: row.sort_epoch,
      scheduled_tpe: formatTaipeiISO(row.scheduled_epoch),
      estimated_tpe: formatTaipeiISO(row.estimated_epoch),
      status_text: row.status_text,
      is_cargo: Boolean(row.is_cargo),
      ...category,
      ...unusualConfidence(score),
      score,
      reasons,
      sources: ["taoyuan_fids"],
      note: "推論標示，非官方分類；新開航線首航等也可能被標示，低頻定期班不標。",
    });
  }

  // ── 路徑 2：ADS-B 桃機附近進離場但班表查無 ──
  const fidsNear = (direction, flightKey) => {
    if (!flightKey) return false;
    if (!fidsKeys.has(`${direction}|${flightKey}`) && !fidsFlightNos.has(flightKey)) return false;
    return ops.some(
      (r) => normalizeFlightNo(r.flight_no) === flightKey && Math.abs((r.sort_epoch || 0) - nowEpoch) <= 6 * 3600
    );
  };
  for (const ac of adsbAircraft || []) {
    const callsign = String(ac.flight || "").trim().toUpperCase();
    const reg = normalizeReg(ac.r || "");
    const type = String(ac.t || "").toUpperCase();
    if (!callsign || SMALL_GA_TYPES.has(type)) continue;
    if (typeof ac.lat !== "number" || typeof ac.lon !== "number") continue;
    const distKm = haversineKm(ac.lat, ac.lon, TPE.lat, TPE.lon);
    const altFt = typeof ac.alt_baro === "number" ? ac.alt_baro : ac.alt_baro === "ground" ? 0 : null;
    const gs = typeof ac.gs === "number" ? ac.gs : null;
    const track = typeof ac.track === "number" ? ac.track : null;
    const vr = typeof ac.baro_rate === "number" ? ac.baro_rate : typeof ac.geom_rate === "number" ? ac.geom_rate : null;
    const onGround = ac.alt_baro === "ground" || (altFt !== null && altFt < 300 && (gs || 0) < 80);
    const flightKey = callsignToFlightKey(callsign);
    const gov = GOV_CALLSIGN_PATTERNS.find((p) => p.re.test(callsign));

    let direction = null;
    const reasons = [];
    let score = 0;
    if (onGround && distKm <= 6) {
      direction = "ARR";
      reasons.push("ADS-B 顯示已在桃園機場地面，但官方客貨運班表 ±6 小時查無此班");
      score += 3;
    } else if (
      !onGround && distKm <= 70 && altFt !== null && altFt <= 12000 &&
      vr !== null && vr <= -300 && track !== null &&
      angleDiffDeg(track, bearingDeg(ac.lat, ac.lon, TPE.lat, TPE.lon)) <= 40
    ) {
      direction = "ARR";
      reasons.push(`ADS-B 低空下降進場中（距桃機 ${Math.round(distKm)} km、${altFt.toLocaleString()} ft），但官方班表 ±6 小時查無此班`);
      score += 3;
    } else if (
      !onGround && distKm <= 50 && altFt !== null && altFt <= 12000 &&
      vr !== null && vr >= 500 && track !== null &&
      angleDiffDeg(track, bearingDeg(TPE.lat, TPE.lon, ac.lat, ac.lon)) <= 50
    ) {
      direction = "DEP";
      reasons.push(`ADS-B 自桃機方向低空爬升離場（距桃機 ${Math.round(distKm)} km、${altFt.toLocaleString()} ft），但官方班表 ±6 小時查無此班`);
      score += 3;
    }
    if (!direction) continue;
    if (!gov && fidsNear(direction, flightKey)) continue;
    if (gov) {
      reasons.push(`呼號 ${callsign} 符合${gov.label}`);
      score += 2;
    }
    const num = Number((flightKey.slice(2).match(/\d+/) || [0])[0]);
    if (num >= 9000) {
      reasons.push(`航班編號 ${flightKey || callsign} 為 9xxx，常見於調度／維修 ferry`);
      score += 1;
    }
    const category = gov
      ? { category: "government", category_label: "疑似政府／軍機" }
      : direction === "ARR"
        ? { category: "ferry", category_label: "疑似維修／轉降抵達" }
        : { category: "ferry", category_label: "疑似調度離場" };
    push({
      id: `UNUSUAL_ADSB_${ac.hex || callsign}_${direction}`,
      dedupe_key: `ADSB|${ac.hex || callsign}|${direction}`,
      direction,
      flight_no: flightKey || callsign,
      callsign,
      reg,
      hex: String(ac.hex || "").toLowerCase(),
      airline_iata: flightKey.slice(0, 2),
      airline_name: "",
      aircraft: type,
      remote_iata: "",
      remote_city: direction === "ARR" ? "航線未公布（班表查無）" : "目的地未公布（班表查無）",
      terminal: "",
      gate: "",
      scheduled_epoch: null,
      estimated_epoch: nowEpoch,
      sort_epoch: nowEpoch,
      scheduled_tpe: null,
      estimated_tpe: formatTaipeiISO(nowEpoch),
      status_text: onGround ? "桃機地面（ADS-B）" : direction === "ARR" ? "進場中（ADS-B）" : "離場爬升中（ADS-B）",
      is_cargo: false,
      ...category,
      ...unusualConfidence(score),
      score,
      reasons,
      sources: ["adsb"],
      live_adsb: {
        distance_km: Math.round(distKm),
        alt_ft: altFt,
        gs_kt: gs !== null ? Math.round(gs) : null,
        track: track !== null ? Math.round(track) : null,
        on_ground: onGround,
      },
      last_seen_epoch: nowEpoch,
      note: "推論標示，非官方分類；也可能是轉降、訓練或班表未即時更新。",
    });
  }

  // ADS-B 事件保留 6 小時（落地後訊號消失仍可回顧），FIDS 事件每輪重算
  for (const prev of prevEvents || []) {
    if (!prev?.dedupe_key?.startsWith("ADSB|")) continue;
    if (nowEpoch - (prev.last_seen_epoch || prev.sort_epoch || 0) > 6 * 3600) continue;
    push({ ...prev, status_text: `${prev.status_text || ""}（稍早偵測）`.replace("（稍早偵測）（稍早偵測）", "（稍早偵測）") });
  }

  return events
    .map((ev) => ({
      ...ev,
      fr24_url: ev.reg
        ? `https://www.flightradar24.com/data/aircraft/${ev.reg.toLowerCase()}`
        : `https://www.flightradar24.com/data/flights/${(ev.flight_no || "").toLowerCase()}`,
      planespotters_url: ev.reg
        ? `https://www.planespotters.net/search?q=${encodeURIComponent(ev.reg)}`
        : "https://www.planespotters.net/",
    }))
    .sort((a, b) => (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12))
    .slice(0, 30);
}

/**
 * 嚴格判定即時 ADS-B 訊號是否確實屬於本班次，避免同一機身正在執飛今日航班時，
 * 誤把目前空中高度／距離掛載到 FlightAware 預排的明日班次（例如 CI21 誤掛到明日 CI100）。
 */
export function shouldAttachLiveAdsb(event, liveRaw, nowEpoch = Math.floor(Date.now() / 1000)) {
  if (!event || !liveRaw) return false;
  const diffHours = event.sort_epoch ? (event.sort_epoch - nowEpoch) / 3600 : 0;
  const liveKey = callsignToFlightKey(liveRaw.callsign, event.airline_iata || "");
  const evKey = normalizeFlightNo(event.flight_no || "");

  if (liveKey && evKey && liveKey === evKey) {
    if (event.direction === "DEP") {
      if (diffHours < -3 || diffHours > 3) return false;
      if (diffHours > 0.5 && liveRaw.distance_km !== null && liveRaw.distance_km > 120) return false;
      return true;
    }
    // ARR（含歐美長程提前 17 小時起飛）
    return diffHours >= -3 && diffHours <= 18;
  }

  // 未廣播相符呼號時，僅允許「已停在桃機地面開電」且離場時間在 2.5 小時內的非推估離場班次掛載
  if (
    event.direction === "DEP" &&
    !event.predicted_turnaround &&
    liveRaw.at_tpe_ground &&
    diffHours >= -0.5 &&
    diffHours <= 2.5
  ) {
    return true;
  }

  return false;
}

/**
 * 評估 FlightAware 預派快照新鮮度（預設超過 6 小時標記 stale）
 */
export function evaluateFlightAwareSnapshotHealth(snapshot, matchedCount, nowEpoch = Math.floor(Date.now() / 1000), staleHours = 6) {
  if (!snapshot) {
    return {
      present: false,
      generated_at: null,
      age_minutes: null,
      stale: false,
      scanned_arrivals: null,
      scanned_departures: null,
      matched_events: 0,
    };
  }
  const genEpoch = epochFromIso(snapshot.generated_at_utc || snapshot.generated_at);
  const ageMinutes = genEpoch !== null ? Math.max(0, Math.round((nowEpoch - genEpoch) / 60)) : null;
  return {
    present: true,
    generated_at: snapshot.generated_at || null,
    age_minutes: ageMinutes,
    stale: ageMinutes !== null && ageMinutes >= staleHours * 60,
    scanned_arrivals: snapshot.scanned?.arrivals ?? null,
    scanned_departures: snapshot.scanned?.departures ?? null,
    matched_events: matchedCount,
  };
}

/**
 * AeroDataBox 免費額度智慧節流（預設每 4 小時才重新呼叫一次，其餘每 20 分鐘沿用快取並同步桃機官方 FIDS）
 */
export function shouldFetchAeroDataBox(prevLastFetchedIso, nowEpoch = Math.floor(Date.now() / 1000), minIntervalHours = 4) {
  if (!prevLastFetchedIso) return true;
  const prevEpoch = epochFromIso(prevLastFetchedIso);
  if (prevEpoch === null) return true;
  return nowEpoch - prevEpoch >= minIntervalHours * 3600;
}

/**
 * 100% 免費免 Key：向官方 NOAA AviationWeather 取得桃園機場 (RCTP) 即時 METAR 天氣與跑道風向預判
 */
export function analyzeRctpMetar(metar) {
  if (!metar || typeof metar !== "object") return null;
  const wdir = typeof metar.wdir === "number" ? metar.wdir : null;
  const wspd = typeof metar.wspd === "number" ? metar.wspd : 0;
  // 桃園機場 05L/05R 朝東北 (054°)，23R/23L 朝西南 (234°)；風向 140°~319° 且風速 >= 4kt 使用 23 跑道，其餘為 05 跑道
  const use23 = wdir !== null && wdir >= 140 && wdir <= 319 && wspd >= 4;
  const activeFlow = use23 ? "23" : "05";

  const clouds = Array.isArray(metar.clouds)
    ? metar.clouds.map((c) => `${c.cover}${c.base ? Math.round(c.base / 100).toString().padStart(3, "0") : ""}`).join(" ")
    : metar.cover || "";

  return {
    icao: "RCTP",
    raw_metar: metar.rawOb || "",
    obs_time_tpe: metar.obsTime ? formatTaipeiISO(metar.obsTime) : null,
    wind_dir: wdir,
    wind_spd_kt: wspd,
    temp_c: typeof metar.temp === "number" ? metar.temp : null,
    dewp_c: typeof metar.dewp === "number" ? metar.dewp : null,
    visibility: metar.visib === "6+" || / 9999 /.test(metar.rawOb || "") ? "10+ km" : String(metar.visib || "--"),
    flt_cat: metar.fltCat || "VFR",
    clouds: clouds || "晴朗",
    active_flow: activeFlow,
    north_runway: activeFlow === "05" ? "05L" : "23R",
    south_runway: activeFlow === "05" ? "05R" : "23L",
    runway_summary:
      activeFlow === "05"
        ? "05L / 05R（東北風・西南端進場落地、東北端拉頭起飛）"
        : "23R / 23L（西南風・東北端進場落地、西南端起飛）",
    north_spots:
      activeFlow === "05"
        ? "二航廈北側觀景台 · 奇蹟咖啡 · 埔心進場端"
        : "奇蹟咖啡（23R 低空衝場）· 二航廈北側觀景台 · 沙崙",
    south_spots:
      activeFlow === "05"
        ? "二航廈南側觀景台 · 戰備跑道（華航園區側）"
        : "二航廈南側觀景台 · 菓林／坑口 23L 進場端",
  };
}

async function fetchRctpMetar() {
  try {
    const json = await fetchJsonWithTimeout(
      "https://aviationweather.gov/api/data/metar?ids=RCTP&format=json",
      { "User-Agent": UA_BOT, Accept: "application/json" },
      10000
    );
    const first = Array.isArray(json) ? json[0] : null;
    return analyzeRctpMetar(first);
  } catch (err) {
    console.warn(`[metar] RCTP failed: ${err.message}`);
    return null;
  }
}

// 桃園機場平行跑道精確幾何座標（北跑道 05L/23R 與南跑道 05R/23L 中心線間距 1,512 m，真方位 048.95° / 228.95°）
const TPE_RUNWAY_GEOM = {
  originLat: 25.07788,
  originLon: 121.23373,
  bearingDeg: 48.95,
  northCrossKm: -0.756,
  southCrossKm: 0.756,
  crossToleranceKm: 0.42,
};

function angularDiffDeg(a, b) {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

export function projectToTpeRunwayFrame(lat, lon) {
  const cosLat = Math.cos((TPE_RUNWAY_GEOM.originLat * Math.PI) / 180);
  const eastKm = (lon - TPE_RUNWAY_GEOM.originLon) * 111.32 * cosLat;
  const northKm = (lat - TPE_RUNWAY_GEOM.originLat) * 111.32;
  const rad = (TPE_RUNWAY_GEOM.bearingDeg * Math.PI) / 180;
  return {
    along_km: eastKm * Math.sin(rad) + northKm * Math.cos(rad),
    cross_km: eastKm * Math.cos(rad) - northKm * Math.sin(rad),
  };
}

/**
 * 依 ADS-B 低空五邊進場／初始爬升位置、航向與垂直速率，判定該航機正使用桃園北跑道 (05L/23R) 或南跑道 (05R/23L) 起飛或降落。
 */
export function classifyRunwayTrafficAircraft(ac, nowEpoch = Math.floor(Date.now() / 1000)) {
  if (!ac || typeof ac.lat !== "number" || typeof ac.lon !== "number") return null;
  if (ac.alt_baro === "ground") return null;

  const altFt =
    typeof ac.alt_baro === "number"
      ? ac.alt_baro
      : typeof ac.alt_geom === "number"
        ? ac.alt_geom
        : null;
  if (altFt === null || altFt < -500 || altFt > 6000) return null;

  const gs = typeof ac.gs === "number" ? ac.gs : null;
  if (gs === null || gs < 85 || gs > 310) return null;

  const trk = typeof ac.track === "number" ? ac.track : null;
  if (trk === null) return null;

  let flow = null;
  if (angularDiffDeg(trk, TPE_RUNWAY_GEOM.bearingDeg) <= 24) flow = "05";
  else if (angularDiffDeg(trk, TPE_RUNWAY_GEOM.bearingDeg + 180) <= 24) flow = "23";
  else return null;

  const { along_km, cross_km } = projectToTpeRunwayFrame(ac.lat, ac.lon);
  const distNorth = Math.abs(cross_km - TPE_RUNWAY_GEOM.northCrossKm);
  const distSouth = Math.abs(cross_km - TPE_RUNWAY_GEOM.southCrossKm);
  let side = null;
  if (distNorth <= TPE_RUNWAY_GEOM.crossToleranceKm && distNorth <= distSouth) side = "north";
  else if (distSouth <= TPE_RUNWAY_GEOM.crossToleranceKm && distSouth < distNorth) side = "south";
  else return null;

  // 統一座標：signedAlong < 0 為進場端，> 0 為離場爬升端
  const signedAlong = flow === "05" ? along_km : -along_km;
  if (signedAlong < -22 || signedAlong > 18) return null;

  const vr =
    typeof ac.baro_rate === "number"
      ? ac.baro_rate
      : typeof ac.geom_rate === "number"
        ? ac.geom_rate
        : null;

  let op = null;
  const isArr =
    signedAlong <= 1.2 &&
    signedAlong >= -22 &&
    altFt <= 4500 &&
    (vr !== null ? vr <= -150 : signedAlong <= 0.6);
  const isDep =
    signedAlong >= -1.2 &&
    signedAlong <= 18 &&
    (vr !== null ? vr >= 200 : signedAlong >= 1.8 && altFt >= 400);

  if (isArr && !isDep) op = "ARR";
  else if (isDep && !isArr) op = "DEP";
  else return null;

  const runway = flow === "05" ? (side === "north" ? "05L" : "05R") : side === "north" ? "23R" : "23L";
  return {
    ts: nowEpoch,
    hex: String(ac.hex || "").trim().toLowerCase(),
    callsign: String(ac.flight || "").trim().toUpperCase(),
    op,
    runway,
    side,
    flow,
  };
}

/**
 * 掃描桃園機場半徑 15 NM 內所有低空起降航機（不限彩繪機），作為即時跑道運作模式實測樣本。
 */
async function fetchTpeRunwayTraffic(nowEpoch) {
  // 50 NM 一次抓取同時供跑道實測（分類器自行過濾低空五邊）與非常態班機偵測
  const endpoints = [
    { name: "adsb.lol", url: `https://api.adsb.lol/v2/lat/${TPE.lat}/lon/${TPE.lon}/dist/50` },
    { name: "adsb.fi", url: `https://opendata.adsb.fi/api/v2/lat/${TPE.lat}/lon/${TPE.lon}/dist/50` },
  ];
  for (const ep of endpoints) {
    try {
      const json = await fetchJsonWithTimeout(ep.url, { "User-Agent": UA_BOT, Accept: "application/json" }, 10000);
      const list = Array.isArray(json?.ac) ? json.ac : Array.isArray(json?.aircraft) ? json.aircraft : [];
      const samples = list.map((ac) => classifyRunwayTrafficAircraft(ac, nowEpoch)).filter(Boolean);
      return { ok: true, source: ep.name, scanned: list.length, samples, aircraft: list };
    } catch (err) {
      console.warn(`[runway-adsb] ${ep.name} failed: ${err.message}`);
    }
  }
  return { ok: false, source: "none", scanned: 0, samples: [], aircraft: [] };
}

/**
 * 結合近 90 分鐘滾動 ADS-B 實測樣本與 METAR 風向，統計桃機當下實際跑道運作模式（南起北降／北起南降／混合／單跑道）。
 */
export function summarizeLiveRunwayOps(newSamples = [], prevSamples = [], metarInfo = null, nowEpoch = Math.floor(Date.now() / 1000)) {
  const WINDOW_SEC = 90 * 60;
  const DEDUP_SEC = 30 * 60;

  const validPrev = (Array.isArray(prevSamples) ? prevSamples : []).filter(
    (s) => s && typeof s.ts === "number" && nowEpoch - s.ts <= WINDOW_SEC && s.ts <= nowEpoch + 60 && s.op && s.side && s.flow
  );
  const combined = [...(Array.isArray(newSamples) ? newSamples : []), ...validPrev].sort((a, b) => b.ts - a.ts);

  // 30 分鐘內同機同方向去重，避免緩慢進場重複計票
  const deduped = [];
  for (const s of combined) {
    const key = `${s.hex || s.callsign || ""}_${s.op}`;
    if (key !== `_${s.op}` && deduped.some((x) => `${x.hex || x.callsign || ""}_${x.op}` === key && Math.abs(x.ts - s.ts) < DEDUP_SEC)) {
      continue;
    }
    deduped.push({
      ts: s.ts,
      hex: s.hex || "",
      callsign: s.callsign || "",
      op: s.op,
      runway: s.runway,
      side: s.side,
      flow: s.flow,
    });
    if (deduped.length >= 80) break;
  }

  // 判斷實測主風向／跑道方向（近 60 分鐘優先，至少 2 筆且多數 >= 75% 即覆寫 METAR 預估）
  const recent60 = deduped.filter((s) => nowEpoch - s.ts <= 60 * 60);
  const flowPool = recent60.length >= 2 ? recent60 : deduped;
  const flow05Count = flowPool.filter((s) => s.flow === "05").length;
  const flow23Count = flowPool.filter((s) => s.flow === "23").length;
  const flowTotal = flow05Count + flow23Count;

  let activeFlow = metarInfo?.active_flow || "05";
  let flowConfirmed = false;
  if (flowTotal >= 2) {
    if (flow05Count / flowTotal >= 0.75) {
      activeFlow = "05";
      flowConfirmed = true;
    } else if (flow23Count / flowTotal >= 0.75) {
      activeFlow = "23";
      flowConfirmed = true;
    }
  }

  const northRwy = activeFlow === "05" ? "05L" : "23R";
  const southRwy = activeFlow === "05" ? "05R" : "23L";
  const activeSamples = deduped.filter((s) => s.flow === activeFlow);

  const counts = {
    north_arr: activeSamples.filter((s) => s.side === "north" && s.op === "ARR").length,
    north_dep: activeSamples.filter((s) => s.side === "north" && s.op === "DEP").length,
    south_arr: activeSamples.filter((s) => s.side === "south" && s.op === "ARR").length,
    south_dep: activeSamples.filter((s) => s.side === "south" && s.op === "DEP").length,
  };
  const arrTotal = counts.north_arr + counts.south_arr;
  const depTotal = counts.north_dep + counts.south_dep;
  const sampleCount = arrTotal + depTotal;

  let mode = "insufficient";
  let modeLabel = "METAR 風向預估";
  let arrRunway = null;
  let depRunway = null;
  let displayRunways = `${northRwy} / ${southRwy}`;

  if (arrTotal >= 1 && depTotal >= 1) {
    if (counts.north_arr / arrTotal >= 0.75 && counts.south_dep / depTotal >= 0.75) {
      mode = "segregated_south_dep_north_arr";
      modeLabel = "ADS-B 實測：南起北降";
      arrRunway = northRwy;
      depRunway = southRwy;
      displayRunways = `${southRwy} 起飛 · ${northRwy} 降落`;
    } else if (counts.south_arr / arrTotal >= 0.75 && counts.north_dep / depTotal >= 0.75) {
      mode = "segregated_north_dep_south_arr";
      modeLabel = "ADS-B 實測：北起南降";
      arrRunway = southRwy;
      depRunway = northRwy;
      displayRunways = `${northRwy} 起飛 · ${southRwy} 降落`;
    } else if (counts.south_arr === 0 && counts.south_dep === 0 && sampleCount >= 3) {
      mode = "single_north";
      modeLabel = `ADS-B 實測：${northRwy} 單跑道`;
      arrRunway = northRwy;
      depRunway = northRwy;
      displayRunways = `${northRwy} 單跑道起降`;
    } else if (counts.north_arr === 0 && counts.north_dep === 0 && sampleCount >= 3) {
      mode = "single_south";
      modeLabel = `ADS-B 實測：${southRwy} 單跑道`;
      arrRunway = southRwy;
      depRunway = southRwy;
      displayRunways = `${southRwy} 單跑道起降`;
    } else {
      mode = "mixed";
      modeLabel = "ADS-B 實測：雙跑道混合";
      arrRunway = "both";
      depRunway = "both";
      displayRunways = `${northRwy} / ${southRwy} 混合`;
    }
  } else if (arrTotal >= 2 && depTotal === 0) {
    if (counts.north_arr / arrTotal >= 0.75) {
      mode = "partial";
      modeLabel = `ADS-B 實測：${northRwy} 降落為主`;
      arrRunway = northRwy;
      displayRunways = `${northRwy} 降落 · ${southRwy} 備用`;
    } else if (counts.south_arr / arrTotal >= 0.75) {
      mode = "partial";
      modeLabel = `ADS-B 實測：${southRwy} 降落為主`;
      arrRunway = southRwy;
      displayRunways = `${southRwy} 降落 · ${northRwy} 備用`;
    } else {
      mode = "mixed";
      modeLabel = "ADS-B 實測：雙跑道混合降落";
      arrRunway = "both";
      displayRunways = `${northRwy} / ${southRwy} 混合`;
    }
  } else if (depTotal >= 2 && arrTotal === 0) {
    if (counts.south_dep / depTotal >= 0.75) {
      mode = "partial";
      modeLabel = `ADS-B 實測：${southRwy} 起飛為主`;
      depRunway = southRwy;
      displayRunways = `${southRwy} 起飛 · ${northRwy} 備用`;
    } else if (counts.north_dep / depTotal >= 0.75) {
      mode = "partial";
      modeLabel = `ADS-B 實測：${northRwy} 起飛為主`;
      depRunway = northRwy;
      displayRunways = `${northRwy} 起飛 · ${southRwy} 備用`;
    } else {
      mode = "mixed";
      modeLabel = "ADS-B 實測：雙跑道混合起飛";
      depRunway = "both";
      displayRunways = `${northRwy} / ${southRwy} 混合`;
    }
  }

  return {
    active_flow: activeFlow,
    flow_confirmed: flowConfirmed,
    mode,
    mode_label: modeLabel,
    display_runways: displayRunways,
    arr_runway: arrRunway,
    dep_runway: depRunway,
    counts,
    sample_count: sampleCount,
    window_minutes: 90,
    observed_at_tpe: formatTaipeiISO(nowEpoch),
    samples: deduped,
  };
}

/**
 * 免 Key Planespotters.net 真實機照增量快取
 */
async function syncPhotosCache(regs) {
  let cache = {};
  if (fs.existsSync(PHOTOS_CACHE_PATH)) {
    try {
      cache = JSON.parse(fs.readFileSync(PHOTOS_CACHE_PATH, "utf8"));
    } catch {
      cache = {};
    }
  }

  const nowMs = Date.now();
  const maxAgeMs = 30 * 24 * 3600 * 1000;
  const uniqueRegs = [...new Set(regs.map(normalizeReg).filter(Boolean))];
  let fetchedCount = 0;

  for (const reg of uniqueRegs) {
    const existing = cache[reg];
    if (existing?.url && existing?.fetched_at && nowMs - Date.parse(existing.fetched_at) < maxAgeMs) {
      continue;
    }

    try {
      const url = `https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(reg)}`;
      const json = await fetchJsonWithTimeout(url, { "User-Agent": UA_BOT, Accept: "application/json" }, 10000);
      const photo = json?.photos?.[0];
      if (photo?.thumbnail_large?.src || photo?.thumbnail?.src) {
        cache[reg] = {
          url: photo.thumbnail_large?.src || photo.thumbnail?.src,
          link: photo.link || `https://www.planespotters.net/search?q=${encodeURIComponent(reg)}`,
          photographer: photo.photographer || "Planespotters.net",
          source: "planespotters",
          fetched_at: new Date().toISOString(),
        };
        fetchedCount++;
      }
      await sleep(250);
    } catch (err) {
      console.warn(`[planespotters] ${reg}: ${err.message}`);
    }
  }

  fs.writeFileSync(PHOTOS_CACHE_PATH, JSON.stringify(cache, null, 2) + "\n", "utf8");
  return { cache, fetchedCount };
}

/**
 * 合併排班與即時 ADS-B 資訊、去重與時間軸排序
 */


export const SOURCE_LABELS = {
  flightaware: "預派機號 FlightAware",
  taoyuan_fids: "官方班表",
  adsb: "ADS-B",
  turnaround: "折返預告",
  aerodatabox: "AeroDataBox",
  airlabs: "AirLabs",
};

export function eventSources(event) {
  const set = new Set(event?.sources || []);
  const src = event?.source || "";
  if (src.includes("flightaware")) set.add("flightaware");
  if (src.includes("taoyuan_fids")) set.add("taoyuan_fids");
  if (src.includes("adsb")) set.add("adsb");
  if (src.includes("turnaround") || event?.predicted_turnaround) set.add("turnaround");
  if (src === "aerodatabox") set.add("aerodatabox");
  if (src === "airlabs") set.add("airlabs");
  if (event?.live_adsb) set.add("adsb");
  return [...set].filter(Boolean);
}

function epochFromIso(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * 讀取 data/flightaware_snapshot.json（由 Muse 排程或 scripts/make_flightaware_snapshot.mjs 產生）：
 * FlightAware 預派機號比對分層名單，並以桃園官方 FIDS 補齊航廈／登機門／行李轉盤。
 */
export function loadFlightAwareSnapshot(snapshot, curatedMap, fidsRows = []) {
  if (!snapshot || !Array.isArray(snapshot.flights)) return [];
  const fidsByKey = new Map();
  for (const row of fidsRows || []) {
    if (!row?.flight_no) continue;
    const key = `${row.direction}|${normalizeFlightNo(row.flight_no)}`;
    if (!fidsByKey.has(key)) fidsByKey.set(key, []);
    fidsByKey.get(key).push(row);
  }
  const events = [];
  for (const flight of snapshot.flights) {
    const reg = normalizeReg(flight.registration || flight.reg || "");
    if (!reg || flight.cancelled) continue;
    const entry = curatedMap?.get(reg);
    if (!isRegistryActive(entry)) continue;
    const direction = flight.direction === "DEP" ? "DEP" : "ARR";
    const flightNo = normalizeFlightNo(flight.flight_no || "");
    const scheduledEpoch = flight.scheduled_epoch || epochFromIso(flight.scheduled_at);
    const estimatedEpoch = flight.estimated_epoch || epochFromIso(flight.estimated_at) || scheduledEpoch;
    const sortEpoch = flight.sort_epoch || estimatedEpoch || scheduledEpoch;
    if (!sortEpoch) continue;
    let official = null;
    for (const cand of fidsByKey.get(`${direction}|${flightNo}`) || []) {
      if (cand.sort_epoch && Math.abs(cand.sort_epoch - sortEpoch) <= 6 * 3600) { official = cand; break; }
    }
    events.push({
      id: `FA_${direction}_${flightNo}_${reg}_${sortEpoch}`,
      direction,
      flight_no: flightNo,
      callsign: flight.callsign || "",
      reg,
      airline_iata: entry.airline_iata || flight.airline_iata || "",
      airline_name: entry.airline_name || flight.airline_name || "",
      aircraft_code: entry.aircraft || flight.aircraft_type || "",
      aircraft_text: entry.aircraft || flight.aircraft_type || "",
      remote_iata: official?.remote_iata || flight.remote_iata || "",
      remote_city: official?.remote_city || flight.remote_city || flight.remote_iata || "",
      remote_country: "",
      terminal: official?.terminal || flight.terminal || "",
      gate: official?.gate || flight.gate || "",
      baggage: official?.baggage || "",
      scheduled_epoch: official?.scheduled_epoch || scheduledEpoch,
      estimated_epoch: estimatedEpoch,
      actual_epoch: flight.actual_epoch || official?.actual_epoch || null,
      sort_epoch: sortEpoch,
      scheduled_tpe: formatTaipeiISO(official?.scheduled_epoch || scheduledEpoch),
      estimated_tpe: formatTaipeiISO(estimatedEpoch),
      status_text: official?.status_text || flight.status_text || "預派機號已確認",
      status_live: Boolean(flight.status_live),
      predicted_turnaround: false,
      turnaround_from: null,
      source: "flightaware",
      sources: official ? ["flightaware", "taoyuan_fids"] : ["flightaware"],
      fa_flight_id: flight.fa_flight_id || null,
      livery: liveryFromRegistry(entry),
    });
  }
  return events;
}

export function eventDedupeKey(event) {
  const flightNo = normalizeFlightNo(event?.flight_no || "");
  const epoch = event?.sort_epoch || event?.estimated_epoch || event?.scheduled_epoch;
  if (flightNo) return `${event.direction}|${flightNo}|${taipeiDateKey(epoch)}`;
  return `${event.direction}|REG|${normalizeReg(event?.reg || "")}|${Math.floor((epoch || 0) / 3600)}`;
}

const SOURCE_PRIORITY = { taoyuan_fids: 5, flightaware: 4, aerodatabox: 3, airlabs: 3, adsb: 2, turnaround: 1 };

/** 同一班次（航班號＋方向＋台北日期）多來源合併：官方 gate/terminal 優先，來源徽章聯集，確認來源取代純折返預告。 */
export function mergeDuplicateEvents(events) {
  const byKey = new Map();
  for (const event of events || []) {
    const key = eventDedupeKey(event);
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, { ...event, sources: eventSources(event) }); continue; }
    const rank = (e) => Math.max(0, ...eventSources(e).map((src) => SOURCE_PRIORITY[src] ?? 0));
    const [base, extra] = rank(event) > rank(existing) ? [event, existing] : [existing, event];
    const merged = { ...extra, ...base };
    const official = [existing, event].find((e) => eventSources(e).includes("taoyuan_fids"));
    if (official) {
      for (const field of ["terminal", "gate", "baggage"]) {
        if (official[field]) merged[field] = official[field];
      }
    }
    for (const field of ["reg", "callsign", "aircraft_code", "remote_iata", "remote_city", "gate", "terminal", "baggage", "status_text", "scheduled_epoch", "estimated_epoch", "actual_epoch", "fa_flight_id", "turnaround_from"]) {
      if (!merged[field] && extra[field]) merged[field] = extra[field];
    }
    merged.predicted_turnaround = Boolean(existing.predicted_turnaround && event.predicted_turnaround);
    if (!merged.predicted_turnaround && /原機折返/.test(merged.status_text || "") && extra.status_text && !/原機折返/.test(extra.status_text)) {
      merged.status_text = extra.status_text;
    }
    merged.sources = [...new Set([...eventSources(existing), ...eventSources(event)])];
    merged.source = merged.sources.includes("flightaware") ? "flightaware" : base.source;
    const liveries = [existing.livery, event.livery].filter(Boolean);
    merged.livery = liveries.find((l) => !l.auto_detected) || liveries[0] || null;
    byKey.set(key, merged);
  }
  return [...byKey.values()];
}

export function mergeAndSortEvents(scheduleFlights, liveByReg, curatedMap, nowEpoch = Math.floor(Date.now() / 1000)) {
  const dedup = new Map();
  const minEpoch = nowEpoch - 2 * 3600;

  for (const f of mergeDuplicateEvents(scheduleFlights)) {
    if (f.sort_epoch && f.sort_epoch < minEpoch) continue;
    const key = `${f.direction}_${f.reg || f.flight_no}_${Math.floor((f.sort_epoch || nowEpoch) / 3600)}`;
    const liveRaw = f.reg ? liveByReg.get(f.reg) || null : null;
    // 嚴格判定即時 ADS-B 是否確實屬於本班次（防今日空中訊號誤掛到明日 FlightAware 預排班次）
    const live = shouldAttachLiveAdsb(f, liveRaw, nowEpoch) ? liveRaw : null;

    const merged = {
      ...f,
      live_adsb: live,
      fr24_url: f.reg
        ? `https://www.flightradar24.com/data/aircraft/${f.reg.toLowerCase()}`
        : `https://www.flightradar24.com/data/flights/${(f.flight_no || "").toLowerCase()}`,
      planespotters_url: f.reg
        ? `https://www.planespotters.net/search?q=${encodeURIComponent(f.reg)}`
        : "https://www.planespotters.net/",
    };

    const existing = dedup.get(key);
    // 實機已起飛的即時確認永遠覆蓋先前的折返預告
    const shouldReplace =
      !existing ||
      (existing.predicted_turnaround && !merged.predicted_turnaround) ||
      (merged.terminal && !existing.terminal);
    if (shouldReplace) {
      dedup.set(key, merged);
    }
  }

  // 僅針對「已停在桃園機場地面開機」但尚未命中 FIDS 班號的彩繪機由 ADS-B 補位；
  // 嚴禁將高空過境台灣（如 NRT→BOM 的 NH829）或飛往高雄／松山等其他機場之空中班機誤判為即將抵達桃機！
  const scheduledRegs = new Set([...dedup.values()].map((x) => x.reg).filter(Boolean));
  for (const [reg, live] of liveByReg.entries()) {
    const curated = curatedMap.get(reg);
    if (!isRegistryActive(curated) || scheduledRegs.has(reg)) continue;
    if (!live.at_tpe_ground) continue;

    const estEpoch = nowEpoch + 20 * 60;

    dedup.set(`ADSB_${reg}`, {
      id: `ADSB_${reg}_${nowEpoch}`,
      direction: "DEP",
      flight_no: callsignToFlightKey(live.callsign, curated.airline_iata) || live.callsign || reg,
      callsign: live.callsign || "",
      reg,
      airline_iata: curated.airline_iata,
      airline_name: curated.airline_name,
      aircraft_code: live.aircraft_type || curated.aircraft,
      aircraft_text: curated.aircraft,
      remote_iata: "",
      remote_city: "桃園機場地面開機滑行",
      remote_country: "",
      terminal: "",
      gate: "",
      baggage: "",
      scheduled_epoch: null,
      estimated_epoch: estEpoch,
      actual_epoch: null,
      sort_epoch: estEpoch,
      scheduled_tpe: null,
      estimated_tpe: formatTaipeiISO(estEpoch),
      status_text: "桃機地面開機中",
      status_live: true,
      source: "adsb_lol_radar",
      livery: liveryFromRegistry(curated),
      live_adsb: live,
      fr24_url: `https://www.flightradar24.com/data/aircraft/${reg.toLowerCase()}`,
      planespotters_url: `https://www.planespotters.net/search?q=${encodeURIComponent(reg)}`,
    });
  }

  return [...dedup.values()].sort((a, b) => (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12));
}

/**
 * CI（GitHub Actions）專用：自動資料存 data 分支單一 commit，不再 commit main。
 * 開始前把 data 分支現況（快照/照片/上次 live）還原到 data/ 供合併；
 * 結束後發布回 data 分支並還原 main 內的 fallback 檔案，使 workflow 的 commit 步驟無變更可提交。
 * （workflow 檔本身因 token 無 workflow scope 無法由 Muse 修改，故邏輯放在 fetch 腳本。）
 */
function restoreAutoDataFromDataBranch() {
  if (!process.env.CI) return;
  try {
    execFileSync("git", ["fetch", "--depth", "1", "origin", "data"], { cwd: ROOT_DIR, stdio: "pipe" });
    for (const f of ["tpe_live.json", "flightaware_snapshot.json", "photos_cache.json"]) {
      try {
        const content = execFileSync("git", ["show", `FETCH_HEAD:${f}`], { cwd: ROOT_DIR });
        fs.writeFileSync(path.join(DATA_DIR, f), content);
      } catch { /* data 分支無此檔，保留 main fallback */ }
    }
    console.log("[data-branch] 已還原 data 分支自動資料");
  } catch {
    console.log("[data-branch] data 分支尚不存在，使用 main fallback 資料");
  }
}

function publishAutoDataToDataBranch() {
  if (!process.env.CI) return;
  execFileSync("node", [path.join(__dirname, "publish_data.mjs")], { cwd: ROOT_DIR, stdio: "inherit" });
  // 還原 main 內 fallback 檔案，避免 workflow 把自動資料 commit 回 main
  execFileSync(
    "git",
    ["checkout", "--", "data/tpe_live.json", "data/photos_cache.json", "data/flightaware_snapshot.json"],
    { cwd: ROOT_DIR, stdio: "pipe" }
  );
}

async function main() {
  restoreAutoDataFromDataBranch();
  const db = JSON.parse(fs.readFileSync(LIVERIES_PATH, "utf8"));
  const curatedMap = new Map(db.aircraft.map((a) => [normalizeReg(a.reg), a]));
  const activeList = db.aircraft.filter(isRegistryActive);
  const tier1List = activeList.filter((a) => (a.tier ?? 1) === 1);
  const tier2List = activeList.filter((a) => a.tier === 2);
  const keywords = (db.auto_detect_keywords || ["livery", "special"]).map((k) => k.toLowerCase());

  const nowEpoch = Math.floor(Date.now() / 1000);
  let externalScheduleFlights = [];
  let scheduleSource = "taoyuan_fids_adsb";
  let scheduleError = null;
  let totalScanned = 0;

  // 1. 永遠並行抓取：桃園機場官方客貨運即時排班 (4,100+ 班) ＋ 雙網免費 ADS-B 雷達 ＋ RCTP 即時 METAR ＋ 桃機 15NM 起降跑道實測
  const [fidsResult, adsbResult, metarInfo, runwayTraffic] = await Promise.all([
    fetchTaoyuanOfficialFids(),
    // ADS-B 即時查詢僅限 Tier 1 精選核實，避免對 466 架擴充名單大量查詢；Tier 2 靠 FIDS／FlightAware 預派機號命中。
    fetchAdsbLive(tier1List.map((a) => a.reg)),
    fetchRctpMetar(),
    fetchTpeRunwayTraffic(nowEpoch),
  ]);
  totalScanned = fidsResult.totalFlights;

  // 先讀取既有快照以取得節流時間戳、近 90 分鐘跑道實測樣本與前次未過期紀錄
  let prevSnapshot = null;
  if (fs.existsSync(LIVE_OUT_PATH)) {
    try {
      prevSnapshot = JSON.parse(fs.readFileSync(LIVE_OUT_PATH, "utf8"));
    } catch {
      prevSnapshot = null;
    }
  }

  const liveRunwayOps = summarizeLiveRunwayOps(
    runwayTraffic.samples,
    prevSnapshot?.spotting?.live_runway_ops?.samples || [],
    metarInfo,
    nowEpoch
  );
  const spottingInfo = metarInfo
    ? {
        ...metarInfo,
        active_flow: liveRunwayOps.flow_confirmed ? liveRunwayOps.active_flow : metarInfo.active_flow,
        north_runway: (liveRunwayOps.flow_confirmed ? liveRunwayOps.active_flow : metarInfo.active_flow) === "05" ? "05L" : "23R",
        south_runway: (liveRunwayOps.flow_confirmed ? liveRunwayOps.active_flow : metarInfo.active_flow) === "05" ? "05R" : "23L",
        live_runway_ops: {
          ...liveRunwayOps,
          source: runwayTraffic.source,
        },
      }
    : {
        icao: "RCTP",
        raw_metar: "",
        obs_time_tpe: formatTaipeiISO(nowEpoch),
        wind_dir: null,
        wind_spd_kt: 0,
        temp_c: null,
        dewp_c: null,
        visibility: "--",
        flt_cat: "VFR",
        clouds: "",
        active_flow: liveRunwayOps.active_flow,
        north_runway: liveRunwayOps.active_flow === "05" ? "05L" : "23R",
        south_runway: liveRunwayOps.active_flow === "05" ? "05R" : "23L",
        runway_summary:
          liveRunwayOps.active_flow === "05"
            ? "05L / 05R（東北風・西南端進場落地、東北端拉頭起飛）"
            : "23R / 23L（西南風・東北端進場落地、西南端起飛）",
        north_spots:
          liveRunwayOps.active_flow === "05"
            ? "二航廈北側觀景台 · 奇蹟咖啡 · 埔心進場端"
            : "奇蹟咖啡（23R 低空衝場）· 二航廈北側觀景台 · 沙崙",
        south_spots:
          liveRunwayOps.active_flow === "05"
            ? "二航廈南側觀景台 · 戰備跑道（華航園區側）"
            : "二航廈南側觀景台 · 菓林／坑口 23L 進場端",
        live_runway_ops: {
          ...liveRunwayOps,
          source: runwayTraffic.source,
        },
      };
  console.log(
    `[runway-ops] ${liveRunwayOps.mode_label} (${liveRunwayOps.display_runways}) | new=${runwayTraffic.samples.length} rolling=${liveRunwayOps.sample_count} (N_ARR=${liveRunwayOps.counts.north_arr} N_DEP=${liveRunwayOps.counts.north_dep} S_ARR=${liveRunwayOps.counts.south_arr} S_DEP=${liveRunwayOps.counts.south_dep})`
  );

  // 2. 若有設定選配官方 API Key（AeroDataBox / AirLabs），自動疊加 24 小時預派機號與全球 Livery 自動發現！
  // AeroDataBox 啟用智慧節流（預設每 4 小時呼叫一次，其餘巡檢沿用快取並同步桃機 FIDS，確保免費額度可跑整月）
  const adbKey = process.env.AERODATABOX_API_KEY?.trim();
  const airlabsKey = process.env.AIRLABS_API_KEY?.trim();
  const adbIntervalHours = Number(process.env.AERODATABOX_MIN_INTERVAL_HOURS) || 4;
  let adbLastFetchedUtc = prevSnapshot?.health?.aerodatabox_last_fetched_utc || null;
  let adbThrottled = false;

  if (adbKey) {
    if (shouldFetchAeroDataBox(adbLastFetchedUtc, nowEpoch, adbIntervalHours)) {
      try {
        const res = await fetchAeroDataBoxSchedules(adbKey, curatedMap, keywords);
        externalScheduleFlights = res.flights;
        scheduleSource = "aerodatabox+taoyuan_fids";
        totalScanned = Math.max(totalScanned, res.totalScanned);
        adbLastFetchedUtc = new Date(nowEpoch * 1000).toISOString();
      } catch (err) {
        scheduleError = err.message;
        console.warn(`[aerodatabox] failed: ${err.message}`);
      }
    } else {
      adbThrottled = true;
      scheduleSource = "aerodatabox+taoyuan_fids";
      console.log(`[aerodatabox] throttled (last fetched ${adbLastFetchedUtc}, interval ${adbIntervalHours}h); reusing retained flights with fresh FIDS`);
    }
  } else if (airlabsKey) {
    try {
      const res = await fetchAirLabsSchedules(airlabsKey, curatedMap, keywords);
      externalScheduleFlights = res.flights;
      scheduleSource = "airlabs+taoyuan_fids";
      totalScanned = Math.max(totalScanned, res.totalScanned);
    } catch (err) {
      scheduleError = err.message;
      console.warn(`[airlabs] failed: ${err.message}`);
    }
  }

  // 3. 將 ADS-B 即時偵測到的彩繪機，以呼號精準串接桃園機場官方 FIDS ＋ 原機折返抵達預告
  const fidsMatched = matchAdsbWithTaoyuanFids(
    adsbResult.liveByReg,
    fidsResult.byFlightKey,
    curatedMap,
    nowEpoch
  );
  const turnaroundArrivals = predictTurnaroundArrivals(
    adsbResult.liveByReg,
    fidsResult.byFlightKey,
    curatedMap,
    nowEpoch
  );

  // 3b. FlightAware 預派機號快照（可選）：GitHub Actions 無法呼叫 Muse 的 FlightAware connector，
  // 快照由 Muse 排程更新並 push，或改用 AeroDataBox/AirLabs key；檔案不存在時自動跳過。
  let flightAwareSnapshot = null;
  let flightAwareEvents = [];
  const snapshotPath = path.join(DATA_DIR, "flightaware_snapshot.json");
  if (fs.existsSync(snapshotPath)) {
    try {
      flightAwareSnapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
      flightAwareEvents = loadFlightAwareSnapshot(flightAwareSnapshot, curatedMap, fidsResult.rows)
        .filter((e) => e.sort_epoch >= nowEpoch - 2 * 3600 && e.sort_epoch <= nowEpoch + 48 * 3600);
      if (flightAwareEvents.length) scheduleSource += "+flightaware_snapshot";
      console.log(`[flightaware-snapshot] ${flightAwareEvents.length} events (generated ${flightAwareSnapshot.generated_at || "unknown"})`);
    } catch (err) {
      console.warn(`[flightaware-snapshot] failed: ${err.message}`);
    }
  }

  // 3c. 外籍彩繪機抵達桃園後自動推算原機離場（DEP）預告（落地後 1.0h ~ 5.5h ±1 班號）
  const turnaroundForeignDepartures = predictForeignTurnaroundDepartures(
    [...fidsMatched, ...flightAwareEvents, ...externalScheduleFlights],
    fidsResult.byFlightKey,
    curatedMap,
    nowEpoch
  );

  // 4. 合併官方 FIDS 串接 ＋ 原機折返預告（ARR/DEP）＋ 選配外部預告 ＋ 先前未過期有效紀錄（並同步套用官方 FIDS 最新預計時間與登機門！）
  let retainedPrevious = [];
  if (Array.isArray(prevSnapshot?.events)) {
    retainedPrevious = prevSnapshot.events
      .filter(
        (e) =>
          e.source !== "adsb_lol_radar" &&
          e.sort_epoch &&
          e.sort_epoch >= nowEpoch - 2 * 3600 &&
          e.sort_epoch <= nowEpoch + 48 * 3600 &&
          (e.livery?.auto_detected || isRegistryActive(curatedMap.get(normalizeReg(e.reg))))
      )
      .map((e) => {
        // 若桃機官方 FIDS 有該班次更新狀態／登機門／預計時間，自動刷新保留項目
        const fidsList = fidsResult.byFlightKey.get(e.flight_no) || [];
        const match = fidsList.find(
          (r) => r.direction === e.direction && r.sort_epoch && Math.abs(r.sort_epoch - e.sort_epoch) < 6 * 3600
        );
        const registryEntry = curatedMap.get(normalizeReg(e.reg));
        const refreshed = isRegistryActive(registryEntry) ? { ...e, livery: liveryFromRegistry(registryEntry) } : e;
        if (!match) return refreshed;
        const turnSuffix = refreshed.direction === "DEP" ? "外籍原機離場" : "原機折返";
        return {
          ...refreshed,
          terminal: match.terminal || e.terminal,
          gate: match.gate || e.gate,
          baggage: match.baggage || e.baggage,
          estimated_epoch: match.estimated_epoch || e.estimated_epoch,
          actual_epoch: match.actual_epoch || e.actual_epoch,
          sort_epoch: match.sort_epoch || e.sort_epoch,
          estimated_tpe: formatTaipeiISO(match.estimated_epoch || e.estimated_epoch),
          status_text: refreshed.predicted_turnaround
            ? `${match.status_text} · ${turnSuffix} (${refreshed.turnaround_from || ""})`
            : match.status_text,
        };
      });
  }

  const combinedSchedule = [
    ...fidsMatched,
    ...turnaroundArrivals,
    ...turnaroundForeignDepartures,
    ...flightAwareEvents,
    ...externalScheduleFlights,
    ...retainedPrevious,
  ];

  // 5. 增量快取 Planespotters.net 真實照片
  // 照片快取僅處理 Tier 1 ＋ 實際命中班次，避免數百次 Planespotters 請求。
  const allRegs = [
    ...tier1List.map((a) => a.reg),
    ...combinedSchedule.map((f) => f.reg).filter(Boolean),
  ];
  const { cache: photosCache, fetchedCount } = await syncPhotosCache(allRegs);

  // 6. 合併去重排序
  const mergedEvents = mergeAndSortEvents(combinedSchedule, adsbResult.liveByReg, curatedMap, nowEpoch);
  const events = mergedEvents.map(annotateEventConfidence);
  for (const ev of events) {
    if (ev.reg && photosCache[ev.reg]) {
      ev.photo = photosCache[ev.reg];
    }
  }
  const tomorrowEvents = buildTomorrowEvents(events, nowEpoch);
  const tomorrowDate = taipeiDateKey(nowEpoch + 24 * 3600);

  // 非常態班機（疑似維修／調度／包機／轉降）：FIDS 稀有度 + ADS-B 班表查無，推論標示
  const unusualEvents = detectUnusualEvents({
    fidsRows: fidsResult.rows,
    adsbAircraft: runwayTraffic.aircraft || [],
    prevEvents: prevSnapshot?.unusual_events || [],
    nowEpoch,
  });
  for (const ev of unusualEvents) {
    if (ev.reg && photosCache[ev.reg]) ev.photo = photosCache[ev.reg];
  }
  console.log(`[unusual] ${unusualEvents.length} events: ${unusualEvents.map((e) => `${e.flight_no}(${e.category_label})`).join(", ") || "none"}`);

  const liveWorldwide = [...adsbResult.liveByReg.values()]
    .map((live) => {
      const curated = curatedMap.get(live.reg);
      const flightNo = callsignToFlightKey(live.callsign, curated?.airline_iata || "") || live.callsign;
      return {
        ...live,
        flight_no: flightNo,
        livery_name: curated?.livery_name || live.reg,
        livery_en: curated?.livery_en || "",
        airline_name: curated?.airline_name || "",
        airline_iata: curated?.airline_iata || "",
        aircraft: curated?.aircraft || live.aircraft_type || "",
        category: curated?.category || "特別彩繪",
        tier: curated?.tier ?? 1,
        kind: curated?.kind || "theme",
        accent: curated?.accent || "#38BDF8",
        photo: photosCache[live.reg] || null,
        fr24_url: `https://www.flightradar24.com/data/aircraft/${live.reg.toLowerCase()}`,
      };
    })
    .sort((a, b) => (a.distance_km ?? 99999) - (b.distance_km ?? 99999));

  const arrCount = events.filter((e) => e.direction === "ARR").length;
  const depCount = events.filter((e) => e.direction === "DEP").length;
  const autoCount = events.filter((e) => e.livery?.auto_detected).length;

  const output = {
    updated_at_utc: new Date(nowEpoch * 1000).toISOString(),
    updated_at_tpe: formatTaipeiISO(nowEpoch),
    airport: db.airport,
    spotting: spottingInfo,
    summary: {
      total_events: events.length,
      arrivals: arrCount,
      departures: depCount,
      auto_detected_count: autoCount,
      live_adsb_count: liveWorldwide.length,
      tracked_curated_count: activeList.length,
      registry_total_count: db.aircraft.length,
      tier1_count: tier1List.length,
      tier2_count: tier2List.length,
      active_verified_count: db.aircraft.filter((a) => a.status === "active").length,
      unverified_count: db.aircraft.filter((a) => a.status === "unverified").length,
      excluded_count: (db.excluded_liveries || []).length,
      kind_counts: {
        theme: activeList.filter((a) => (a.kind || "theme") === "theme").length,
        alliance: activeList.filter((a) => a.kind === "alliance").length,
        sticker: activeList.filter((a) => a.kind === "sticker").length,
      },
      tier1_event_count: events.filter((e) => e.livery?.tier === 1).length,
      tier2_event_count: events.filter((e) => e.livery?.tier === 2 && !e.livery?.auto_detected).length,
      flightaware_snapshot_events: flightAwareEvents.length,
      tomorrow_date: tomorrowDate,
      tomorrow_events_count: tomorrowEvents.length,
      unusual_events_count: unusualEvents.length,
      tomorrow_confirmed_count: tomorrowEvents.filter((e) => e.confidence === "confirmed").length,
      tomorrow_inferred_count: tomorrowEvents.filter((e) => e.confidence === "inferred").length,
      flights_scanned: totalScanned,
    },
    health: {
      schedule_source: scheduleSource,
      schedule_ok: totalScanned > 0,
      schedule_error: scheduleError,
      used_cached_fallback: false,
      adsb_source: adsbResult.source,
      adsb_ok: adsbResult.ok,
      flightaware_snapshot: evaluateFlightAwareSnapshotHealth(flightAwareSnapshot, flightAwareEvents.length, nowEpoch),
      aerodatabox_last_fetched_utc: adbLastFetchedUtc,
      aerodatabox_throttled: adbThrottled,
      photos_cached_count: Object.keys(photosCache).length,
      photos_new_fetched: fetchedCount,
    },
    events,
    tomorrow_date: tomorrowDate,
    tomorrow_events: tomorrowEvents,
    unusual_events: unusualEvents,
    live_worldwide: liveWorldwide,
  };

  fs.writeFileSync(LIVE_OUT_PATH, JSON.stringify(output, null, 2) + "\n", "utf8");
  publishAutoDataToDataBranch();

  console.log(
    `[TPE Livery Radar] Done! FIDS=${totalScanned} (${scheduleSource}) | Events=${events.length} (ARR=${arrCount}, DEP=${depCount}, AutoLivery=${autoCount}) | Tomorrow(${tomorrowDate})=${tomorrowEvents.length} | LiveADSB=${liveWorldwide.length} (${adsbResult.source}) | Photos=${Object.keys(photosCache).length} (+${fetchedCount})`
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error("[TPE Livery Radar] Fatal:", err);
    process.exit(1);
  });
}

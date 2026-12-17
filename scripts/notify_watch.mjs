#!/usr/bin/env node
/**
 * 必拍 / 換機通知偵測（notify_watch）
 *
 * 讀目前的 tpe_live.json（可選前一份快照 prev），比對必拍清單（watchlist），
 * 把「這次新產生、且以前沒通知過」的通知以 JSON 陣列印到 stdout。
 * 本腳本只負責偵測，不負責送通知；呼叫端（cron / agent）拿到非空陣列後自行轉送。
 *
 * 用法：
 *   node scripts/notify_watch.mjs \
 *     --live data/tpe_live.json \
 *     --prev /path/to/prev_tpe_live.json \
 *     --watchlist ~/workspace/goals/tpe/hidden_files/watchlist.json \
 *     [--state ~/workspace/goals/tpe/hidden_files/notify_state.json] \
 *     [--now 2026-12-17T08:00:00+08:00] [--dry-run] [--time-change-minutes 10]
 *
 * 參數：
 *   --live     目前 tpe_live.json 路徑（預設 <repo>/data/tpe_live.json）。讀不到或 JSON 壞掉 → exit 1。
 *   --prev     前一份快照路徑（可選）。沒有 prev 就無法判斷登機門/時間變更與換機，
 *              只做必拍階段提醒。檔案不存在或 JSON 壞掉 → stderr 警告，視為沒有 prev。
 *   --watchlist 必拍清單 JSON：{ "registrations": ["B-XXXXX"], "flights": ["CI101"] }
 *              兩個欄位都可缺失；檔案不存在或 JSON 壞掉 → stderr 警告，視為空清單。
 *   --state    已通知指紋狀態檔（預設 ~/workspace/goals/tpe/hidden_files/notify_state.json）。
 *              檔案不存在/壞掉視為空狀態；寫入時自動建目錄、原子寫入（tmp + rename），
 *              並清掉 7 天前的指紋避免無限膨脹。
 *   --now      覆寫「現在時間」（ISO 字串或 epoch 秒/毫秒），主要供測試與重播。
 *   --dry-run  只輸出通知，不寫狀態檔（同樣的通知下次還會再出現）。
 *   --time-change-minutes  時間變更通知門檻（預設 10 分鐘，避免預計時間小幅抖動洗版）。
 *
 * 通知規則：
 *   1. 必拍提醒 type=watchlist：必拍機號或航班出現在 events / tomorrow_events，
 *      依班次時間（實際 > 預計 > 表定）與現在的距離分兩段：
 *        距離 1h < delta <= 3h → stage "3h"；-1h <= delta <= 1h → stage "1h"。
 *      delta > 3h 先不發（等進 3h 窗口，15 分鐘排程會接住）；delta < -1h 視為過期不發。
 *      同班次同段只發一次（狀態檔指紋去重）；第一次看到就已在 1h 內只發 1h 段。
 *      機號變更（換機）後同段會以新機號再發一次。
 *   2. 登機門變更 type=gate_change：僅限必拍班次，比對 prev 同航班
 *      （航班號+方向+日期）的 gate。含「公布」（空→有）與「取消未定」（有→空）。
 *   3. 時間變更 type=time_change：僅限必拍班次，預計時間（無則表定）變化 >= 門檻分鐘。
 *   4. 換機 type=aircraft_swap：prev 與 live 同航班（航班號+方向+日期）機號不同，
 *      且至少一邊是彩繪機。彩繪身分用 events 是否命中判斷：events/tomorrow_events
 *      的 entry 帶 livery 物件 = 彩繪；livery 為 null = 普通機。
 *      若輸入另含全航班清單（flights / all_flights / schedule 陣列），會一併納入比對，
 *      清單中的班次若同時命中 events（同航班+同機號）或自帶 livery 物件也算彩繪。
 *      prev 沒有此班不算換機；普通→普通不通知（與拍機無關）。
 *      swap_kind: livery_to_ordinary | ordinary_to_livery | livery_to_livery。
 *
 * 已知限制（目前 tpe_live.json 的資料形狀）：
 *   events / tomorrow_events 只列彩繪機班次，沒有普通機班次。因此在真實資料上：
 *   - 彩繪→另一彩繪：可偵測（prev/live 都有此班、機號不同）。
 *   - 彩繪→普通：班次會直接從 live 消失，無法與「班次結束/資料移除」區分，
 *     本腳本不猜測、不通知；普通→彩繪同理（prev 無此班，依規格不算）。
 *   - 必拍「航班」若當天由普通機執飛，不會出現在 events，也就不會提醒；
 *     必拍航班提醒實質是「此航班今天由彩繪機執飛時提醒」。
 *   若日後 tpe_live 增加全航班清單欄位，上述三種換機即可完整偵測，腳本不需改。
 *
 * 輸出：stdout 一個 JSON 陣列，無通知輸出 []。每筆至少含
 *   { type, flight, registration, message, direction, date, event_epoch,
 *     minutes_until, gate, terminal, livery_name, fingerprint, ...type 專屬欄位 }
 * 錯誤與警告一律走 stderr，stdout 只放 JSON，方便排程端直接 parse。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

export const DEFAULT_LIVE_PATH = path.join(ROOT, "data", "tpe_live.json");
export const DEFAULT_STATE_PATH = path.join(
  os.homedir(),
  "workspace",
  "goals",
  "tpe",
  "hidden_files",
  "notify_state.json"
);

const HOUR = 3600;
const STATE_RETENTION_SEC = 7 * 24 * HOUR;
const TYPE_ORDER = { watchlist: 0, aircraft_swap: 1, gate_change: 2, time_change: 3 };

// 與 fetch_tpe_liveries.mjs 的 normalizeReg / normalizeFlightNo 保持一致（獨立複製，避免 import 整支抓取腳本）。
export function normalizeReg(reg) {
  if (!reg || typeof reg !== "string") return "";
  return reg.trim().toUpperCase().replace(/\s+/g, "");
}

export function normalizeFlightNo(flightNo) {
  if (!flightNo || typeof flightNo !== "string") return "";
  const clean = flightNo.trim().toUpperCase().replace(/[\s-]/g, "");
  const m = clean.match(/^([A-Z0-9]{2})0*([1-9][0-9]{0,3}[A-Z]?)$/);
  return m ? `${m[1]}${m[2]}` : clean;
}

function expandHome(p) {
  if (typeof p !== "string") return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** 把 epoch 秒 / epoch 毫秒 / ISO 字串統一成 epoch 秒；無法解析回 null。 */
export function parseEpoch(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return parseEpoch(Number(trimmed));
    const t = Date.parse(trimmed);
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
  }
  return null;
}

// 台北固定 UTC+8、無日光節約，直接位移計算即可。
function taipeiParts(epoch) {
  const d = new Date((epoch + 8 * HOUR) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    md: `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`,
    hm: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  };
}

export function taipeiDateKey(epoch) {
  return epoch == null ? "" : taipeiParts(epoch).date;
}

function formatTaipei(epoch) {
  if (epoch == null) return "時間未定";
  const p = taipeiParts(epoch);
  return `${p.md} ${p.hm}`;
}

function normalizeDirection(raw) {
  const d = String(raw || "").trim().toUpperCase();
  if (["ARR", "A", "ARRIVAL", "ARRIVALS", "IN"].includes(d)) return "ARR";
  if (["DEP", "D", "DEPARTURE", "DEPARTURES", "OUT"].includes(d)) return "DEP";
  return d;
}

/**
 * 把一筆原始 event 正規化成內部形狀。source: "events" | "tomorrow_events" | "board"。
 * 彩繪身分：entry 帶 livery 物件 = 彩繪；livery 明確為 null = 普通；
 * 沒有 livery 欄位時，events/tomorrow_events 來源視為彩繪、全航班清單視為普通
 * （之後 collectFlights 會用 events 命中再升級）。
 */
function normalizeEvent(raw, source) {
  if (!raw || typeof raw !== "object") return null;
  const flight = normalizeFlightNo(raw.flight_no || raw.flight || raw.flight_number || "");
  if (!flight) return null;
  const direction = normalizeDirection(raw.direction);
  const reg = normalizeReg(raw.reg || raw.registration || "");
  const scheduledEpoch = parseEpoch(raw.scheduled_epoch ?? raw.scheduled_tpe ?? raw.scheduled_at);
  const estimatedEpoch = parseEpoch(raw.estimated_epoch ?? raw.estimated_tpe ?? raw.estimated_at);
  const actualEpoch = parseEpoch(raw.actual_epoch ?? raw.actual_tpe ?? raw.actual_at);
  const sortEpoch = parseEpoch(raw.sort_epoch);
  // 提醒時機看「實際 > 預計 > 表定」；時間變更比對看「預計 > 表定」（避免起飛/抵達瞬間誤報）。
  const epoch = actualEpoch ?? estimatedEpoch ?? sortEpoch ?? scheduledEpoch;
  const plannedEpoch = estimatedEpoch ?? scheduledEpoch ?? sortEpoch;
  const date =
    (typeof raw.event_date_tpe === "string" && raw.event_date_tpe.slice(0, 10)) ||
    (typeof raw.scheduled_tpe === "string" && raw.scheduled_tpe.slice(0, 10)) ||
    taipeiDateKey(scheduledEpoch ?? epoch);
  const hasLiveryField = "livery" in raw;
  const isLivery = hasLiveryField ? Boolean(raw.livery) : source !== "board";
  const confidence = typeof raw.confidence === "string" ? raw.confidence : "";
  return {
    key: `${flight}|${direction}|${date}`,
    flight,
    direction,
    date,
    reg,
    gate: String(raw.gate || "").trim().toUpperCase(),
    terminal: String(raw.terminal || "").trim(),
    epoch,
    plannedEpoch,
    scheduledEpoch,
    isLivery,
    liveryName: raw.livery?.livery_name || raw.livery_name || "",
    confidence,
    confidenceLabel: raw.confidence_label || "",
    remoteIata: raw.remote_iata || "",
    remoteCity: raw.remote_city || "",
    airlineName: raw.airline_name || "",
    aircraft: raw.aircraft_text || raw.aircraft_code || raw.aircraft_type || "",
    source,
    score: confidence === "confirmed" ? 2 : confidence === "inferred" ? 1 : 0,
  };
}

/** 合併同一航班的兩筆資料：分數高者（已公布機號）為主，另一筆只補缺漏欄位。 */
function mergeEvents(a, b) {
  const [base, other] = a.score >= b.score ? [a, b] : [b, a];
  const merged = { ...base };
  for (const field of ["reg", "gate", "terminal", "liveryName", "confidenceLabel", "remoteIata", "remoteCity", "airlineName", "aircraft"]) {
    if (!merged[field] && other[field]) merged[field] = other[field];
  }
  for (const field of ["epoch", "plannedEpoch", "scheduledEpoch"]) {
    if (merged[field] == null && other[field] != null) merged[field] = other[field];
  }
  merged.isLivery = a.isLivery || b.isLivery;
  if (!merged.liveryName) merged.liveryName = other.liveryName || "";
  return merged;
}

/**
 * 從一份 tpe_live 文件收集航班表：key = 航班號|方向|日期。
 * 來源優先序：全航班清單（若有）先放，tomorrow_events、events 後放並覆蓋/補齊；
 * 全航班清單中同航班+同機號命中 events 者，彩繪身分升級為彩繪。
 */
export function collectFlights(doc) {
  const map = new Map();
  if (!doc || typeof doc !== "object") return map;
  const add = (raw, source) => {
    const ev = normalizeEvent(raw, source);
    if (!ev) return;
    const existing = map.get(ev.key);
    map.set(ev.key, existing ? mergeEvents(existing, ev) : ev);
  };
  for (const field of ["flights", "all_flights", "schedule"]) {
    if (Array.isArray(doc[field])) for (const raw of doc[field]) add(raw, "board");
  }
  if (Array.isArray(doc.tomorrow_events)) for (const raw of doc.tomorrow_events) add(raw, "tomorrow_events");
  if (Array.isArray(doc.events)) for (const raw of doc.events) add(raw, "events");
  return map;
}

/** 必拍清單正規化：容忍缺欄位、非陣列、entry 為物件等形狀。 */
export function normalizeWatchlist(raw) {
  const registrations = new Set();
  const flights = new Set();
  if (raw && typeof raw === "object") {
    const regList = raw.registrations ?? raw.regs ?? raw.aircraft ?? [];
    const flightList = raw.flights ?? raw.flight_nos ?? raw.flight_numbers ?? [];
    if (Array.isArray(regList)) {
      for (const item of regList) {
        const reg = normalizeReg(typeof item === "string" ? item : item?.reg || item?.registration || "");
        if (reg) registrations.add(reg);
      }
    }
    if (Array.isArray(flightList)) {
      for (const item of flightList) {
        const flight = normalizeFlightNo(
          typeof item === "string" ? item : item?.flight || item?.flight_no || item?.flight_number || ""
        );
        if (flight) flights.add(flight);
      }
    }
  }
  return { registrations, flights };
}

function matchedBy(ev, watchlist) {
  const matched = [];
  if (ev.reg && watchlist.registrations.has(ev.reg)) matched.push("registration");
  if (watchlist.flights.has(ev.flight)) matched.push("flight");
  return matched;
}

/** 必拍階段：距離班次時間 1~3 小時為 "3h"，1 小時內（含剛過 1 小時內）為 "1h"，其餘不發。 */
export function stageFor(deltaSec) {
  if (deltaSec == null || !Number.isFinite(deltaSec)) return null;
  if (deltaSec > 3 * HOUR) return null;
  if (deltaSec > 1 * HOUR) return "3h";
  if (deltaSec >= -1 * HOUR) return "1h";
  return null;
}

function directionText(ev) {
  return ev.direction === "ARR" ? "抵達" : ev.direction === "DEP" ? "出發" : "";
}

function remoteText(ev) {
  if (!ev.remoteIata && !ev.remoteCity) return "";
  const place = [ev.remoteIata, ev.remoteCity].filter(Boolean).join(" ");
  return ev.direction === "ARR" ? `自 ${place} ` : ev.direction === "DEP" ? `飛往 ${place}，` : `${place} `;
}

function gateText(ev) {
  if (!ev.gate) return "登機門未定";
  return `登機門 ${ev.gate}${ev.terminal ? `（航廈 ${ev.terminal}）` : ""}`;
}

function liveryText(name) {
  return name ? `（${name}）` : "";
}

function confidenceText(ev) {
  // 推估機號必須標明，不能當已公布呈現。
  if (ev.confidence === "inferred" || ev.confidenceLabel.includes("推估")) {
    return `，${ev.confidenceLabel || "折返推估"}，機號尚未公布`;
  }
  return "";
}

function baseNotification(type, ev, nowEpoch, fingerprint, message, extra = {}) {
  return {
    type,
    flight: ev.flight,
    registration: ev.reg || null,
    message,
    direction: ev.direction || null,
    date: ev.date || null,
    event_epoch: ev.epoch,
    minutes_until: ev.epoch == null ? null : Math.round((ev.epoch - nowEpoch) / 60),
    gate: ev.gate || null,
    terminal: ev.terminal || null,
    livery_name: ev.liveryName || null,
    fingerprint,
    ...extra,
  };
}

/**
 * 核心偵測（純函式，供測試直接呼叫）。
 * notified: Set<string> 或狀態物件 { notified: { [fingerprint]: iso } }。
 * 回傳這次應發出的通知陣列（已排除 notified 內與本次重複的指紋）。
 */
export function detectNotifications({
  live,
  prev = null,
  watchlist = null,
  notified = new Set(),
  nowEpoch = Math.floor(Date.now() / 1000),
  timeChangeMinutes = 10,
} = {}) {
  const wl =
    watchlist && watchlist.registrations instanceof Set ? watchlist : normalizeWatchlist(watchlist);
  const notifiedSet =
    notified instanceof Set
      ? notified
      : new Set(Object.keys(notified?.notified || notified || {}));
  const liveFlights = collectFlights(live);
  const prevFlights = prev ? collectFlights(prev) : new Map();
  const notifications = [];
  const seenThisRun = new Set();

  const emit = (notification) => {
    if (notifiedSet.has(notification.fingerprint)) return;
    if (seenThisRun.has(notification.fingerprint)) return;
    seenThisRun.add(notification.fingerprint);
    notifications.push(notification);
  };

  for (const ev of liveFlights.values()) {
    const prevEv = prevFlights.get(ev.key) || null;
    const matched = matchedBy(ev, wl);
    const isWatchlist = matched.length > 0;
    const deltaSec = ev.epoch == null ? null : ev.epoch - nowEpoch;
    const stale = deltaSec != null && deltaSec < -1 * HOUR;

    // 1) 必拍階段提醒
    if (isWatchlist && !stale) {
      const stage = stageFor(deltaSec);
      if (stage) {
        const stageLabel = stage === "3h" ? "提前 3 小時" : "提前 1 小時";
        const message =
          `必拍提醒（${stageLabel}）：${ev.flight} ${remoteText(ev)}預計 ${formatTaipei(ev.epoch)} ${directionText(ev)} TPE，` +
          `機號 ${ev.reg || "未公布"}${liveryText(ev.liveryName)}，${gateText(ev)}${confidenceText(ev)}`;
        emit(
          baseNotification("watchlist", ev, nowEpoch, `watchlist|${ev.key}|${ev.reg}|${stage}`, message, {
            stage,
            matched_by: matched,
            confidence_label: ev.confidenceLabel || null,
          })
        );
      }
    }

    if (!prevEv || stale) continue;

    // 2) 換機（不限必拍；prev 無此班不算，普通→普通不通知）
    if (prevEv.reg && ev.reg && prevEv.reg !== ev.reg && (prevEv.isLivery || ev.isLivery)) {
      const swapKind =
        prevEv.isLivery && !ev.isLivery
          ? "livery_to_ordinary"
          : !prevEv.isLivery && ev.isLivery
            ? "ordinary_to_livery"
            : "livery_to_livery";
      const fromText = prevEv.isLivery
        ? `彩繪機 ${prevEv.reg}${liveryText(prevEv.liveryName)}`
        : `普通機 ${prevEv.reg}`;
      const toText = ev.isLivery
        ? `彩繪機 ${ev.reg}${liveryText(ev.liveryName)}`
        : `普通機 ${ev.reg}`;
      const message =
        `換機：${ev.flight} ${remoteText(ev)}預計 ${formatTaipei(ev.epoch)} ${directionText(ev)} TPE，` +
        `${fromText} → ${toText}，${gateText(ev)}${confidenceText(ev)}`;
      emit(
        baseNotification(
          "aircraft_swap",
          ev,
          nowEpoch,
          `aircraft_swap|${ev.key}|${prevEv.reg}|${ev.reg}`,
          message,
          {
            swap_kind: swapKind,
            previous_registration: prevEv.reg,
            previous_livery_name: prevEv.liveryName || null,
          }
        )
      );
    }

    if (!isWatchlist) continue;

    // 3) 登機門變更（僅必拍）
    if (prevEv.gate !== ev.gate) {
      const message = !prevEv.gate
        ? `登機門公布：${ev.flight}（${ev.reg || "機號未公布"}）${gateText(ev)}，預計 ${formatTaipei(ev.epoch)} ${directionText(ev)}`
        : !ev.gate
          ? `登機門取消未定：${ev.flight}（${ev.reg || "機號未公布"}）原登機門 ${prevEv.gate}，預計 ${formatTaipei(ev.epoch)} ${directionText(ev)}`
          : `登機門變更：${ev.flight}（${ev.reg || "機號未公布"}）${prevEv.gate} → ${ev.gate}，預計 ${formatTaipei(ev.epoch)} ${directionText(ev)}`;
      emit(
        baseNotification(
          "gate_change",
          ev,
          nowEpoch,
          `gate_change|${ev.key}|${prevEv.gate}|${ev.gate}`,
          message,
          { old_gate: prevEv.gate || null, new_gate: ev.gate || null }
        )
      );
    }

    // 4) 時間變更（僅必拍，達門檻才發）
    if (prevEv.plannedEpoch != null && ev.plannedEpoch != null) {
      const deltaMinutes = Math.round((ev.plannedEpoch - prevEv.plannedEpoch) / 60);
      if (Math.abs(deltaMinutes) >= timeChangeMinutes) {
        const trend = deltaMinutes > 0 ? `延後 ${deltaMinutes} 分鐘` : `提前 ${-deltaMinutes} 分鐘`;
        const message =
          `時間變更：${ev.flight}（${ev.reg || "機號未公布"}）預計 ${formatTaipei(prevEv.plannedEpoch)} → ` +
          `${formatTaipei(ev.plannedEpoch)}（${trend}），${gateText(ev)}`;
        emit(
          baseNotification(
            "time_change",
            ev,
            nowEpoch,
            `time_change|${ev.key}|${prevEv.plannedEpoch}|${ev.plannedEpoch}`,
            message,
            {
              old_epoch: prevEv.plannedEpoch,
              new_epoch: ev.plannedEpoch,
              delta_minutes: deltaMinutes,
            }
          )
        );
      }
    }
  }

  notifications.sort((a, b) => {
    const ea = a.event_epoch ?? Number.MAX_SAFE_INTEGER;
    const eb = b.event_epoch ?? Number.MAX_SAFE_INTEGER;
    if (ea !== eb) return ea - eb;
    return (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9);
  });
  return notifications;
}

// ---- 狀態檔 ----

export function emptyState() {
  return { version: 1, updated_at: null, notified: {} };
}

/** 讀狀態檔：不存在或壞掉都回空狀態（不讓狀態檔問題擋住通知偵測）。 */
export function loadState(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(expandHome(statePath), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.notified && typeof parsed.notified === "object") {
      return { version: 1, updated_at: parsed.updated_at || null, notified: { ...parsed.notified } };
    }
  } catch {
    // 視為空狀態
  }
  return emptyState();
}

/** 清掉超過保留期的指紋，回傳清掉的數量。 */
export function pruneState(state, nowEpoch) {
  let pruned = 0;
  for (const [fingerprint, iso] of Object.entries(state.notified)) {
    const t = parseEpoch(iso);
    if (t == null || nowEpoch - t > STATE_RETENTION_SEC) {
      delete state.notified[fingerprint];
      pruned++;
    }
  }
  return pruned;
}

/** 原子寫入狀態檔（先寫 tmp 再 rename），自動建父目錄。 */
export function saveState(statePath, state) {
  const target = expandHome(statePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, target);
}

// ---- CLI ----

const USAGE = `用法：
  node scripts/notify_watch.mjs --live <tpe_live.json> [--prev <prev.json>]
      [--watchlist <watchlist.json>] [--state <notify_state.json>]
      [--now <ISO|epoch>] [--dry-run] [--time-change-minutes <n>]

輸出 stdout JSON 通知陣列，無通知輸出 []。詳見檔案開頭註解。`;

export function parseArgs(argv) {
  const args = {
    live: DEFAULT_LIVE_PATH,
    prev: null,
    watchlist: null,
    state: DEFAULT_STATE_PATH,
    now: null,
    dryRun: false,
    timeChangeMinutes: 10,
    help: false,
  };
  const valueFlags = {
    "--live": "live",
    "--prev": "prev",
    "--watchlist": "watchlist",
    "--state": "state",
    "--now": "now",
    "--time-change-minutes": "timeChangeMinutes",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg in valueFlags) {
      const value = argv[i + 1];
      if (value == null || value.startsWith("--")) throw new Error(`${arg} 缺少參數值`);
      args[valueFlags[arg]] = value;
      i++;
    } else {
      throw new Error(`未知參數：${arg}`);
    }
  }
  args.timeChangeMinutes = Number(args.timeChangeMinutes);
  if (!Number.isFinite(args.timeChangeMinutes) || args.timeChangeMinutes < 0) {
    throw new Error("--time-change-minutes 必須是非負數字");
  }
  return args;
}

function readJsonRequired(filePath, label) {
  const target = expandHome(filePath);
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (err) {
    throw new Error(`讀不到${label}檔案 ${target}：${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${label}檔案 JSON 解析失敗 ${target}：${err.message}`);
  }
}

function readJsonOptional(filePath, label) {
  if (!filePath) return null;
  try {
    return readJsonRequired(filePath, label);
  } catch (err) {
    console.error(`[notify_watch] 警告：${err.message}，視為沒有${label}繼續。`);
    return null;
  }
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[notify_watch] ${err.message}\n${USAGE}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }

  let live;
  try {
    live = readJsonRequired(args.live, "live");
  } catch (err) {
    console.error(`[notify_watch] ${err.message}`);
    process.exit(1);
  }
  const prev = readJsonOptional(args.prev, "prev 快照");
  const watchlist = readJsonOptional(args.watchlist, "必拍清單");

  const nowEpoch = args.now != null ? parseEpoch(args.now) : Math.floor(Date.now() / 1000);
  if (nowEpoch == null) {
    console.error(`[notify_watch] --now 無法解析：${args.now}`);
    process.exit(2);
  }

  const state = loadState(args.state);
  const notifications = detectNotifications({
    live,
    prev,
    watchlist,
    notified: state,
    nowEpoch,
    timeChangeMinutes: args.timeChangeMinutes,
  });

  // 先輸出再寫狀態：寧可重複通知，不要遺失必拍提醒（at-least-once）。
  console.log(JSON.stringify(notifications, null, 2));

  if (!args.dryRun) {
    const nowIso = new Date(nowEpoch * 1000).toISOString();
    for (const n of notifications) state.notified[n.fingerprint] = nowIso;
    const pruned = pruneState(state, nowEpoch);
    const stateExists = fs.existsSync(expandHome(args.state));
    if (notifications.length > 0 || pruned > 0 || !stateExists) {
      state.updated_at = nowIso;
      try {
        saveState(args.state, state);
      } catch (err) {
        console.error(
          `[notify_watch] 狀態檔寫入失敗（通知已輸出，下次可能重複）：${err.message}`
        );
        process.exit(1);
      }
    }
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) main();

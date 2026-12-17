#!/usr/bin/env node
/**
 * 產生 data/flightaware_snapshot.json
 *
 * 用途：GitHub Actions 本身無法呼叫 Muse 的 FlightAware connector，
 * 因此由 Muse（本機或核准後的排程）先用 FlightAware CLI 抓 RCTP
 * scheduled-arrivals / scheduled-departures，再用本腳本比對分層名單
 * （data/liveries.json），輸出預派機號快照供 fetch_tpe_liveries.mjs 合併。
 * 另一條路是設定 AeroDataBox / AirLabs API key（既有支援），不需快照。
 *
 * 用法：
 *   flightaware airport-flights RCTP scheduled-arrivals   --max-pages 24 --compact > /tmp/fa_arr.json
 *   flightaware airport-flights RCTP scheduled-departures --max-pages 24 --compact > /tmp/fa_dep.json
 *   node scripts/make_flightaware_snapshot.mjs --arrivals /tmp/fa_arr.json --departures /tmp/fa_dep.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeReg, normalizeFlightNo, isRegistryActive, formatTaipeiISO } from "./fetch_tpe_liveries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function argValue(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function epochOf(field) {
  if (!field) return null;
  if (typeof field === "number") return field;
  const iso = field.user_local || field.utc || field.local || null;
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

export function snapshotFromFlightAware(arrivalsJson, departuresJson, registry, nowEpoch = Math.floor(Date.now() / 1000)) {
  const curatedMap = new Map((registry.aircraft || []).map((a) => [normalizeReg(a.reg), a]));
  const flights = [];
  const seen = new Set();
  const scanned = { arrivals: 0, departures: 0, arrivals_with_reg: 0, departures_with_reg: 0 };

  const ingest = (list, direction) => {
    for (const f of list || []) {
      scanned[direction === "ARR" ? "arrivals" : "departures"]++;
      const reg = normalizeReg(f.registration || "");
      if (reg) scanned[direction === "ARR" ? "arrivals_with_reg" : "departures_with_reg"]++;
      if (!reg || f.cancelled) continue;
      const entry = curatedMap.get(reg);
      if (!isRegistryActive(entry)) continue;

      const flightNo = normalizeFlightNo(f.ident_iata || f.ident || "");
      const scheduledEpoch = epochOf(direction === "ARR" ? f.scheduled_gate_arrival_at : f.scheduled_gate_departure_at);
      const estimatedEpoch =
        epochOf(direction === "ARR" ? f.estimated_gate_arrival_at : f.estimated_gate_departure_at) || scheduledEpoch;
      // actual_off/actual_on = 實際離地/落地（跑道時間）；actual_out/actual_in 只是推出/入位，不可冒充起飛
      const actualEpoch = epochOf(direction === "ARR" ? f.actual_on : f.actual_off);
      const gateEpoch = epochOf(direction === "ARR" ? f.actual_in : f.actual_out);
      const sortEpoch = estimatedEpoch || scheduledEpoch;
      if (!sortEpoch) continue;
      // 只保留近 2 小時～未來 48 小時，避免快照塞入過期班次
      if (sortEpoch < nowEpoch - 2 * 3600 || sortEpoch > nowEpoch + 48 * 3600) continue;

      const key = `${direction}|${flightNo}|${formatTaipeiISO(sortEpoch)?.slice(0, 10)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const remote = direction === "ARR" ? f.origin : f.destination;
      flights.push({
        direction,
        flight_no: flightNo,
        callsign: f.ident_icao || f.ident || "",
        registration: reg,
        airline_iata: entry.airline_iata || (flightNo.match(/^[A-Z0-9]{2}/)?.[0] ?? ""),
        airline_name: entry.airline_name || "",
        aircraft_type: entry.aircraft || f.aircraft_type || "",
        remote_iata: remote?.code_iata || "",
        remote_city: remote?.city || remote?.name || remote?.code_iata || "",
        terminal: "",
        gate: (direction === "ARR" ? f.gate_destination : f.gate_origin) || "",
        scheduled_epoch: scheduledEpoch,
        estimated_epoch: estimatedEpoch,
        actual_epoch: actualEpoch,
        actual_source: actualEpoch ? "flightaware_runway" : null,
        gate_epoch: gateEpoch,
        sort_epoch: sortEpoch,
        scheduled_at: formatTaipeiISO(scheduledEpoch),
        estimated_at: formatTaipeiISO(estimatedEpoch),
        status_text: f.status || "",
        status_live: /en route|active|taxiing|departed/i.test(f.status || ""),
        cancelled: false,
        fa_flight_id: f.fa_flight_id || null,
        tier: entry.tier ?? 1,
        kind: entry.kind || "theme",
      });
    }
  };

  ingest(arrivalsJson?.body?.scheduled_arrivals || arrivalsJson?.scheduled_arrivals || [], "ARR");
  ingest(departuresJson?.body?.scheduled_departures || departuresJson?.scheduled_departures || [], "DEP");
  flights.sort((a, b) => a.sort_epoch - b.sort_epoch);

  return {
    generated_at: formatTaipeiISO(nowEpoch),
    generated_at_utc: new Date(nowEpoch * 1000).toISOString(),
    source: "FlightAware scheduled arrivals/departures (RCTP) matched by registration against data/liveries.json",
    airport: "TPE/RCTP",
    scanned,
    matched_count: flights.length,
    flights,
  };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const arrivalsPath = argValue("--arrivals", "/tmp/fa_arr.json");
  const departuresPath = argValue("--departures", "/tmp/fa_dep.json");
  const outPath = argValue("--out", path.join(ROOT_DIR, "data/flightaware_snapshot.json"));
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data/liveries.json"), "utf8"));
  const arrivals = JSON.parse(fs.readFileSync(arrivalsPath, "utf8"));
  const departures = JSON.parse(fs.readFileSync(departuresPath, "utf8"));
  const snapshot = snapshotFromFlightAware(arrivals, departures, registry);
  fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  console.log(
    `[flightaware-snapshot] scanned ARR=${snapshot.scanned.arrivals} DEP=${snapshot.scanned.departures} | matched=${snapshot.matched_count} -> ${outPath}`
  );
  for (const f of snapshot.flights) {
    console.log(`  ${f.direction} ${f.flight_no} ${f.registration} tier${f.tier}/${f.kind} ${f.estimated_at} gate=${f.gate || "-"}`);
  }
}

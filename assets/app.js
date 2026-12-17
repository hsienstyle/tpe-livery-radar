/**
 * 桃園機場彩繪機預告雷達 (TPE Livery Radar) — 前端時間軸與圖鑑控制器
 */

// 自動資料（tpe_live / photos_cache）存於 data 分支單一 commit，不再 commit main；
// 本機 data/ 同名檔案僅作 fallback（遷移期保留的舊快照）。
const DATA_BRANCH_BASE = "https://raw.githubusercontent.com/hsienstyle/tpe-livery-radar/data/";
const STAR_STORAGE_KEY = "tpe_livery_radar_stars_v1";
const PREFS_STORAGE_KEY = "tpe_livery_radar_prefs_v1";
const CATALOG_PAGE_SIZE = 72;
const renderedEventsById = new Map();

function loadStars() {
  try {
    const raw = localStorage.getItem(STAR_STORAGE_KEY);
    if (!raw) return new Set(["B-58554", "B-58553", "B-18916"]);
    return new Set(JSON.parse(raw));
  } catch {
    return new Set(["B-58554", "B-58553", "B-18916"]);
  }
}

function saveStars(starSet) {
  try {
    localStorage.setItem(STAR_STORAGE_KEY, JSON.stringify([...starSet]));
  } catch {
    // ignore storage quota errors
  }
}

function loadPrefs() {
  const defaults = { kindFilters: ["theme", "alliance", "sticker"], showTier2: false, showCompleted: false };
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const validKinds = Array.isArray(parsed.kindFilters)
      ? parsed.kindFilters.filter((k) => ["theme", "alliance", "sticker"].includes(k))
      : defaults.kindFilters;
    return {
      kindFilters: validKinds,
      showTier2: Boolean(parsed.showTier2),
      showCompleted: Boolean(parsed.showCompleted),
    };
  } catch {
    return defaults;
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        kindFilters: [...state.kindFilters],
        showTier2: state.showTier2,
        showCompleted: state.showCompleted,
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

const initialPrefs = loadPrefs();
const state = {
  liveData: null,
  liveriesDb: null,
  liveriesPromise: null,
  photosCache: {},
  stars: loadStars(),
  activeTab: "timeline",
  dirFilter: "ALL",
  airlineFilter: "ALL",
  catalogCat: "ALL",
  catalogTier: "ALL",
  catalogKind: "ALL",
  catalogLimit: CATALOG_PAGE_SIZE,
  kindFilters: new Set(initialPrefs.kindFilters),
  showTier2: initialPrefs.showTier2,
  showCompleted: initialPrefs.showCompleted,
  searchQuery: "",
};

const el = {
  clock: document.getElementById("tpe-clock"),
  utcClock: document.getElementById("utc-clock"),
  btnRefresh: document.getElementById("btn-refresh"),
  statArr: document.getElementById("stat-arrivals"),
  statDep: document.getElementById("stat-departures"),
  statRegistry: document.getElementById("stat-registry"),
  statRegistryHint: document.getElementById("stat-registry-hint"),
  heroNext: document.getElementById("hero-next"),
  catalogNote: document.getElementById("catalog-note"),
  catalogMoreWrap: document.getElementById("catalog-more-wrap"),
  btnCatalogMore: document.getElementById("btn-catalog-more"),
  statLive: document.getElementById("stat-live"),
  spottingBrief: document.getElementById("spotting-brief"),
  spotRunwayLabel: document.getElementById("spot-runway-label"),
  spotRunwayMode: document.getElementById("spot-runway-mode"),
  spotRunway: document.getElementById("spot-runway"),
  spotWind: document.getElementById("spot-wind"),
  spotSun: document.getElementById("spot-sun"),
  spotLightTip: document.getElementById("spot-light-tip"),
  spotWeather: document.getElementById("spot-weather"),
  spotClouds: document.getElementById("spot-clouds"),
  spotPlaces: document.getElementById("spot-places"),
  spotMetarRaw: document.getElementById("spot-metar-raw"),
  healthDot: document.getElementById("health-dot"),
  healthText: document.getElementById("health-text"),
  updatedAt: document.getElementById("updated-at-label"),
  tabTimelineCount: document.getElementById("tab-timeline-count"),
  tabTomorrowCount: document.getElementById("tab-tomorrow-count"),
  viewTomorrow: document.getElementById("view-tomorrow"),
  tomorrowList: document.getElementById("tomorrow-list"),
  tomorrowTitle: document.getElementById("tomorrow-title"),
  tomorrowSub: document.getElementById("tomorrow-sub"),
  tabUnusualCount: document.getElementById("tab-unusual-count"),
  viewUnusual: document.getElementById("view-unusual"),
  unusualList: document.getElementById("unusual-list"),
  tabCatalogCount: document.getElementById("tab-catalog-count"),
  searchInput: document.getElementById("search-input"),
  timelineFilters: document.getElementById("timeline-filters"),
  catalogFilters: document.getElementById("catalog-filters"),
  viewTimeline: document.getElementById("view-timeline"),
  viewCatalog: document.getElementById("view-catalog"),
  timelineList: document.getElementById("timeline-list"),
  worldwideSection: document.getElementById("worldwide-section"),
  worldwideList: document.getElementById("worldwide-list"),
  expiringList: document.getElementById("expiring-list"),
  catalogGrid: document.getElementById("catalog-grid"),
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}


const KIND_LABELS = { theme: "主題彩繪", alliance: "聯盟塗裝", sticker: "小貼紙" };
const SOURCE_LABELS = {
  flightaware: "預派機號",
  taoyuan_fids: "官方班表",
  adsb: "ADS-B",
  turnaround: "折返推估",
  aerodatabox: "AeroDataBox",
  airlabs: "AirLabs",
};
const PLANE_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true"><path d="M21.5 12.6 12 3.4l-1.5 1.2 2.1 5.2-5.9 1.4-2-1.7-1.6.5 1.3 3.9-1.3 3.9 1.6.5 2-1.7 5.9 1.4-2.1 5.2L12 20.6l9.5-8Z" fill="currentColor"/></svg>`;
const CAMERA_SVG = `<svg viewBox="0 0 24 24" width="34" height="34" fill="none" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2.5" fill="#162a44" opacity=".14"/><path d="M8.5 7 10 4.5h4L15.5 7" stroke="#162a44" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="13.5" r="3.6" stroke="#c73e2e" stroke-width="2.2"/></svg>`;
const CAMERA_SMALL_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><path d="M8.5 7 10 4.5h4L15.5 7" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><rect x="3" y="7" width="18" height="13" rx="2.5" fill="currentColor"/><circle cx="12" cy="13.5" r="3.4" fill="#fff"/><circle cx="12" cy="13.5" r="1.7" fill="currentColor"/></svg>`;
const PIN_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11Z" fill="currentColor" opacity=".18"/><path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11Z" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="10" r="2.6" fill="currentColor"/></svg>`;
const MOON_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" fill="currentColor"/></svg>`;
const CLOCK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="2"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;

/** 必拍星號按鈕（44px 觸控範圍，手機好點） */
function starButtonHtml(regKey) {
  if (!regKey) return "";
  const starred = state.stars.has(regKey);
  return `<button type="button" class="btn-star ${starred ? "starred" : ""}" data-star="${escapeHtml(regKey)}" aria-pressed="${starred}" aria-label="${starred ? "取消必拍" : "加入必拍"} ${escapeHtml(regKey)}" title="加入／取消我的必拍清單">${starred ? "★" : "☆"}</button>`;
}

/** 日期欄位容錯：接受 "2026-12-01"、ISO 字串、epoch 秒；回傳 YYYY/MM/DD 或 null */
function formatDateOnly(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date((value > 1e12 ? value : value * 1000));
    if (Number.isNaN(d.getTime())) return null;
    return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" })
      .format(d)
      .replace(/\//g, "/");
  }
  const str = String(value).trim();
  const m = str.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (m) return m[3] ? `${m[1]}/${m[2]}/${m[3]}` : `${m[1]}/${m[2]}`;
  const d = new Date(str);
  if (!Number.isNaN(d.getTime()))
    return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  return str;
}

function toFiniteNumber(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function daysLeftText(daysLeft) {
  const d = toFiniteNumber(daysLeft);
  if (d === null) return null;
  if (d < 0) return `已到期 ${Math.abs(Math.round(d))} 天`;
  if (d === 0) return "今天到期";
  return `剩 ${Math.round(d)} 天`;
}

/** summary.expiring_liveries → Map<REG, entry>（欄位缺失時回空 Map） */
function expiringLiveriesMap() {
  const list = state.liveData?.summary?.expiring_liveries;
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    const reg = String(item?.registration || item?.reg || "").trim().toUpperCase();
    if (reg) map.set(reg, item);
  }
  return map;
}

/**
 * 塗裝到期資訊：優先 event.livery_expiry，缺失時用 summary.expiring_liveries 以機號補。
 * 回傳 { validTo, daysLeft, expiringSoon } 或 null。
 */
/** valid_to（YYYY / YYYY-MM / YYYY-MM-DD）→ 到期日（該期間最後一天，台北）與剩餘天數。
 *  前端以今天重算，不直接信任快照裡的 days_left，避免舊快照顯示過期天數。 */
function expiryFromValidTo(validTo) {
  const raw = String(validTo || "").trim();
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let dateStr = m ? raw : null;
  if (!dateStr && (m = raw.match(/^(\d{4})-(\d{2})$/))) {
    const last = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
    dateStr = `${m[1]}-${m[2]}-${String(last).padStart(2, "0")}`;
  }
  if (!dateStr && (m = raw.match(/^(\d{4})$/))) dateStr = `${m[1]}-12-31`;
  if (!dateStr) return null;
  const todayKey = tpeDateKey(Math.floor(Date.now() / 1000));
  const daysLeft = Math.round((Date.parse(`${dateStr}T00:00:00Z`) - Date.parse(`${todayKey}T00:00:00Z`)) / 86400000);
  return { validTo: raw, daysLeft, expiringSoon: daysLeft >= 0 && daysLeft <= 90 };
}

function liveryExpiryOf(evOrAc, reg) {
  const raw = evOrAc?.livery_expiry;
  if (raw && typeof raw === "object" && raw.valid_to) return expiryFromValidTo(raw.valid_to);
  const direct = evOrAc?.valid_to || evOrAc?.livery?.valid_to;
  if (direct) return expiryFromValidTo(direct);
  const regKey = String(reg || evOrAc?.reg || "").trim().toUpperCase();
  const hit = regKey ? expiringLiveriesMap().get(regKey) : null;
  if (hit?.valid_to) return expiryFromValidTo(hit.valid_to);
  return null;
}

function expiryBadgeHtml(evOrAc, reg) {
  const expiry = liveryExpiryOf(evOrAc, reg);
  if (!expiry?.expiringSoon) return "";
  const dl = daysLeftText(expiry.daysLeft);
  return `<span class="badge badge-expiring">${CLOCK_SVG}塗裝將到期${dl ? ` · ${escapeHtml(dl)}` : ""}</span>`;
}

/** 稀有度標籤正規化：label 可能是中英文；缺 label 時不臆測門檻，只顯示次數 */
function rarityLabelText(rarity) {
  const raw = String(rarity?.label || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (raw.includes("稀有") || lower.includes("rare")) return "稀有";
  if (raw.includes("常見") || lower.includes("common") || lower.includes("frequent")) return "常見";
  if (raw.includes("普通") || lower.includes("uncommon") || lower.includes("occasional")) return "偶爾來";
  return raw;
}

/** 稀有度 + 到期資訊列（卡片內，欄位缺失就不顯示該段） */
function insightRowHtml(evOrAc, reg) {
  const chips = [];
  const rarity = evOrAc?.rarity;
  if (rarity && typeof rarity === "object") {
    const label = rarityLabelText(rarity);
    const lastSeen = formatDateOnly(rarity.last_seen_tpe);
    const visits30 = toFiniteNumber(rarity.visits_30d);
    const visits90 = toFiniteNumber(rarity.visits_90d);
    const parts = [];
    if (rarity.accumulating && !(label || "").includes("累積")) parts.push("紀錄累積中");
    if (label) parts.push(label);
    if (lastSeen) parts.push(`上次來台 ${lastSeen}`);
    else if (!rarity.accumulating && (visits30 !== null || visits90 !== null)) parts.push("上次來台紀錄待確認");
    if (visits90 !== null) parts.push(`近 90 天 ${Math.round(visits90)} 次`);
    else if (visits30 !== null) parts.push(`近 30 天 ${Math.round(visits30)} 次`);
    if (parts.length) {
      const cls = rarity.accumulating
        ? "insight-chip insight-accumulating"
        : label === "稀有"
          ? "insight-chip insight-rare"
          : "insight-chip insight-common";
      chips.push(`<span class="insight-text">${escapeHtml(parts.join(" · "))}</span>`);
    }
  }
  const expiry = liveryExpiryOf(evOrAc, reg);
  if (expiry?.expiringSoon) {
    const validTo = formatDateOnly(expiry.validTo);
    const dl = daysLeftText(expiry.daysLeft);
    const parts = ["塗裝將到期", dl, validTo ? `至 ${validTo}` : null].filter(Boolean);
    chips.push(`<span class="insight-text insight-text-expiring">${escapeHtml(parts.join(" · "))}</span>`);
  }
  return chips.length ? `<div class="insight-row">${chips.join("")}</div>` : "";
}

/**
 * 拍攝建議列：建議點 · 順逆光 · 焦段，夜間標夜拍；有 note 時整列可展開。
 * shooting_advice 缺失回傳 ""，由呼叫端 fallback 舊版光線／跑道列。
 */
function shootingAdviceHtml(ev, extraChipsHtml = "") {
  const advice = ev?.shooting_advice;
  if (!advice || typeof advice !== "object") return "";
  const segments = [advice.spot, advice.light, advice.focal]
    .map((v) => (v === null || v === undefined ? "" : String(v).trim()))
    .filter(Boolean);
  const note = advice.note ? String(advice.note).trim() : "";
  if (!segments.length && !note && !advice.night) return "";
  const nightBadge = advice.night ? `<span class="night-text">· 夜拍</span>` : "";
  const mainLine = `
    <span class="shooting-icon" aria-hidden="true">${CAMERA_SMALL_SVG}</span>
    <span class="shooting-main"><strong>拍攝建議</strong>${segments.length ? ` ${escapeHtml(segments.join(" · "))}` : ""}</span>
    ${nightBadge}${extraChipsHtml}`;
  if (!note) {
    return `<div class="shooting-advice ${advice.night ? "is-night" : ""}">${mainLine}</div>`;
  }
  return `
    <details class="shooting-advice shooting-details ${advice.night ? "is-night" : ""}">
      <summary class="shooting-summary">${mainLine}<span class="shooting-toggle" aria-hidden="true">詳情</span></summary>
      <p class="shooting-note">${escapeHtml(note)}</p>
    </details>`;
}

/** 種類小字（主題彩繪／聯盟塗裝／小貼紙），接在塗裝名後，不做膠囊 */
function kindText(livery) {
  const kind = livery?.kind || "theme";
  return KIND_LABELS[kind] || kind;
}
/** 來源一行小字，收進卡片詳情：來源：官方班表＋ADS-B */
function eventSourceLine(ev) {
  const set = new Set(ev.sources || []);
  const src = ev.source || "";
  if (src.includes("flightaware")) set.add("flightaware");
  if (src.includes("taoyuan_fids")) set.add("taoyuan_fids");
  if (src.includes("adsb")) set.add("adsb");
  if (src.includes("turnaround") || ev.predicted_turnaround) set.add("turnaround");
  if (src === "aerodatabox") set.add("aerodatabox");
  if (src === "airlabs") set.add("airlabs");
  if (ev.live_adsb || ev.status_live) set.add("adsb");
  const labels = [...set].map((k) => SOURCE_LABELS[k] || k);
  return labels.length ? `來源：${labels.join("＋")}` : "";
}
function sourceLine(livery) {
  if (!livery) return "";
  const parts = [];
  if (livery.last_verified) parts.push(`<span>最後核實 ${escapeHtml(livery.last_verified)}</span>`);
  if (livery.status === "unverified") parts.push(`<span>待核實：塗裝存續未確認</span>`);
  if (livery.source_url) parts.push(`<a href="${escapeHtml(livery.source_url)}" target="_blank" rel="noopener noreferrer">查證來源</a>`);
  return parts.length ? `<p class="source-line">${parts.join("")}</p>` : "";
}
function isVisibleEvent(ev) {
  const livery = ev.livery || {};
  if (!state.showTier2 && livery.status === "unverified") return false;
  if (!state.kindFilters.has(livery.kind || "theme")) return false;
  return true;
}

function tpeDateKey(epochSec) {
  if (!epochSec) return null;
  const d = new Date(epochSec * 1000 + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
function tomorrowDateKey() {
  return tpeDateKey(Math.floor(Date.now() / 1000) + 24 * 3600);
}
function eventDateKey(ev) {
  return ev.event_date_tpe || tpeDateKey(ev.scheduled_epoch || ev.sort_epoch || ev.estimated_epoch);
}
function confidenceOf(ev) {
  if (ev.confidence) return ev;
  if (ev.predicted_turnaround)
    return { ...ev, confidence: "inferred", confidence_label: "折返推估", confidence_basis: ev.turnaround_from ? `依 ${ev.turnaround_from} 去程原機折返推估，機號尚未正式公布` : "依原機折返推估，機號尚未正式公布" };
  if (ev.reg) return { ...ev, confidence: "confirmed", confidence_label: "已公布機號", confidence_basis: "預派機號已公布" };
  return { ...ev, confidence: "pending", confidence_label: "機號待公布", confidence_basis: "機號通常於起飛前數小時公布" };
}
function tomorrowEvents() {
  const key = state.liveData?.tomorrow_date || tomorrowDateKey();
  const src = Array.isArray(state.liveData?.tomorrow_events)
    ? state.liveData.tomorrow_events
    : (state.liveData?.events || []).filter((ev) => eventDateKey(ev) === key);
  return src.map(confidenceOf).sort((a, b) => (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12));
}
function formatTpeTime(epochSec) {
  if (!epochSec) return "--:--";
  const d = new Date(epochSec * 1000);
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function formatTpeDateShort(epochSec) {
  if (!epochSec) return "";
  const d = new Date(epochSec * 1000);
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function formatTpeFull(isoStr) {
  if (!isoStr) return "--";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function formatCountdown(epochSec, direction, actualEpoch) {
  if (!epochSec) {
    return { text: direction === "ARR" ? "預計抵達時間待確認" : "預計出發時間待確認", cls: "countdown-past" };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const diff = epochSec - nowSec;
  const verb = direction === "ARR" ? "抵達桃園" : "自桃園出發";
  const pastVerb = direction === "ARR" ? "已落地" : "已起飛";

  if (actualEpoch && actualEpoch <= nowSec) {
    const agoMin = Math.max(1, Math.round((nowSec - actualEpoch) / 60));
    const agoStr = agoMin >= 60 ? `${Math.floor(agoMin / 60)} 小時 ${agoMin % 60} 分` : `${agoMin} 分鐘`;
    return { text: `${pastVerb} ${agoStr}前`, cls: "countdown-past" };
  }

  if (diff <= 0) {
    // 無實際離地/落地時間時不拿表定/預計冒充「已起飛 X 分鐘前」
    if (actualEpoch === "completed-unknown") return { text: pastVerb, cls: "countdown-past" };
    const agoMin = Math.round(Math.abs(diff) / 60);
    if (agoMin <= 5) {
      return {
        text: direction === "ARR" ? "即刻進場降落中" : "即刻準備起飛",
        cls: direction === "ARR" ? "countdown-arr" : "countdown-dep",
      };
    }
    return { text: `約 ${agoMin} 分前（${verb}）`, cls: "countdown-past" };
  }

  const hrs = Math.floor(diff / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  const secs = diff % 60;
  let timeText = "";
  if (hrs >= 24) {
    const days = Math.floor(hrs / 24);
    timeText = `${days} 天 ${hrs % 24} 小時 ${mins} 分`;
  } else if (hrs > 0) {
    timeText = `${hrs} 小時 ${String(mins).padStart(2, "0")} 分`;
  } else {
    timeText = `${mins} 分 ${String(secs).padStart(2, "0")} 秒`;
  }

  return {
    text: `還有 ${timeText} ${verb}`,
    cls: direction === "ARR" ? "countdown-arr" : "countdown-dep",
  };
}

function renderPhotoBlock(reg, liveryName, accent, photo, badgesHtml) {
  const safeReg = escapeHtml(reg);
  const safeName = escapeHtml(liveryName);
  const safeAccent = escapeHtml(accent || "#162a44");

  if (photo?.url) {
    const credit = escapeHtml(photo.photographer || "Aviation Spotter");
    const creditLink = escapeHtml(photo.link || "#");
    return `
      <div class="card-media">
        <img
          src="${escapeHtml(photo.url)}"
          alt="${safeName} (${safeReg})"
          loading="lazy"
          referrerpolicy="no-referrer"
          onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');"
        />
        <div class="media-fallback hidden" style="border-bottom: 2px solid ${safeAccent};">
          <div class="media-fallback-icon">${PLANE_SVG}</div>
          <div class="media-fallback-reg mono">${safeReg}</div>
          <div class="airline-meta">${safeName}</div>
        </div>
        <div class="media-overlay-top">${badgesHtml}</div>
        <a class="photo-credit" href="${creditLink}" target="_blank" rel="noopener noreferrer">© ${credit}</a>
      </div>
    `;
  }

  return `
    <div class="card-media">
      <div class="media-fallback" style="background: linear-gradient(135deg, #eef2f7, ${safeAccent}26);">
        <div class="media-fallback-icon">${PLANE_SVG}</div>
        <div class="media-fallback-reg mono">${safeReg}</div>
        <div class="airline-meta">${safeName}</div>
      </div>
      <div class="media-overlay-top">${badgesHtml}</div>
    </div>
  `;
}

function buildLiveMapUrls(reg, callsign, liveAdsb) {
  const cleanCallsign = String(callsign || liveAdsb?.callsign || "").trim().toUpperCase();
  const cleanReg = String(reg || "").trim().toLowerCase();
  const hex = String(liveAdsb?.hex || "").trim().toLowerCase();
  const hasCoords = typeof liveAdsb?.lat === "number" && typeof liveAdsb?.lon === "number";
  const isAirborne = Boolean(liveAdsb && !liveAdsb.on_ground && cleanCallsign);

  // 僅於「真正空中飛行中」直連 FR24 /<CALLSIGN>；地面開機/剛停靠改連機身排班頁（避免 FR24 跳 Live flight not found）
  const fr24LiveUrl = isAirborne
    ? `https://www.flightradar24.com/${encodeURIComponent(cleanCallsign)}`
    : `https://www.flightradar24.com/data/aircraft/${encodeURIComponent(cleanReg)}`;

  const fr24HistoryUrl = cleanReg
    ? `https://www.flightradar24.com/data/aircraft/${encodeURIComponent(cleanReg)}`
    : fr24LiveUrl;

  const adsbGlobeUrl = hex
    ? `https://globe.adsb.lol/?icao=${encodeURIComponent(hex)}`
    : hasCoords
      ? `https://globe.adsb.lol/?lat=${liveAdsb.lat.toFixed(3)}&lon=${liveAdsb.lon.toFixed(3)}&zoom=11`
      : null;

  return {
    fr24LiveUrl,
    fr24HistoryUrl,
    adsbGlobeUrl,
    isAirborne,
    isLive: Boolean(cleanCallsign || hex || hasCoords),
    onGround: Boolean(liveAdsb?.on_ground),
  };
}

// ADS-B 已明確離場：空中且高度 >1,000 ft 或距桃機 >10 km。
// 即使班表/快照 actual_epoch 尚未更新，也覆寫「滑行中」舊狀態（IT706 案例）。
function adsbDeparted(ev) {
  const live = ev?.live_adsb;
  return Boolean(
    ev?.direction === "DEP" && live && !live.on_ground &&
    ((live.alt_ft ?? 0) > 1000 || (live.distance_km ?? 0) > 10)
  );
}

function isTaxiing(ev) {
  return Boolean(
    ev?.direction === "DEP" && !adsbDeparted(ev) && ev.live_adsb?.on_ground &&
    (ev.gate_epoch || /出發|DEPARTED/i.test(ev.status_text || ""))
  );
}

function isEventCompleted(ev, nowSec = Math.floor(Date.now() / 1000)) {
  // 以實際離地/落地（actual_epoch，跑道時間）為準；推出(off-block)不算起飛。
  if (ev.actual_epoch && ev.actual_epoch <= nowSec) return true;
  if (adsbDeparted(ev)) return true; // ADS-B 空中覆寫未更新的滑行狀態
  const live = ev.live_adsb;
  if (live) {
    if (ev.direction === "DEP" && !live.on_ground) return true; // 已離地
    if (ev.direction === "ARR" && live.on_ground) return true; // 已落地滑行
    return false; // DEP 地面滑行中 / ARR 空中進場：尚未起降，不進已完成
  }
  const status = String(ev.status_text || "");
  if (/已到|ARRIVED|出發|DEPARTED/i.test(status)) return true;
  const target = ev.estimated_epoch || ev.scheduled_epoch;
  if (target && target < nowSec - 600) return true;
  return false;
}

// 剛起飛/剛落地 10 分鐘內留在主清單（以實際離地/落地時間起算）
function isRecentlyCompleted(ev, nowSec = Math.floor(Date.now() / 1000)) {
  return Boolean(ev.actual_epoch && ev.actual_epoch <= nowSec && nowSec - ev.actual_epoch <= 600);
}

// 狀態膠囊：「即將抵達／即將出發」只在預計時間前 60 分鐘內顯示；
// 更遠的未來班次不加狀態膠囊（倒數文字已說明還有多久），維持卡片精簡。
// 進場中（ADS-B）、延誤中、已抵達／已起飛不受 60 分鐘限制。
function statusBadgeFor({ direction, completed, delayed, approaching, targetEpoch, nowSec }) {
  const isArr = direction === "ARR";
  if (completed) return { label: isArr ? "已抵達" : "已起飛", cls: "badge-done" };
  if (delayed) return { label: "延誤中", cls: "badge-delayed" };
  if (approaching) return { label: "進場中", cls: "badge-status" };
  if (!targetEpoch || targetEpoch - nowSec > 3600) return null;
  return { label: isArr ? "即將抵達" : "即將出發", cls: "badge-status" };
}

/**
 * 桃園機場 (25.0777°N, 121.2328°E, UTC+8) 精準日出日落計算（分鐘數，0~1440）
 */
function computeTaoyuanSunMinutes(dateObj = new Date()) {
  const tpeMs = dateObj.getTime() + 8 * 3600 * 1000;
  const tpeDate = new Date(tpeMs);
  const startOfYear = Date.UTC(tpeDate.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((Date.UTC(tpeDate.getUTCFullYear(), tpeDate.getUTCMonth(), tpeDate.getUTCDate()) - startOfYear) / 86400000) + 1;

  const latRad = (25.0777 * Math.PI) / 180;
  const lon = 121.2328;
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  const zenith = (90.833 * Math.PI) / 180;
  const cosHa = Math.cos(zenith) / (Math.cos(latRad) * Math.cos(decl)) - Math.tan(latRad) * Math.tan(decl);
  const haDeg = (Math.acos(Math.max(-1, Math.min(1, cosHa))) * 180) / Math.PI;

  const solarNoonMin = 720 - 4 * lon - eqTime + 8 * 60;
  const sunriseMin = Math.round(solarNoonMin - haDeg * 4);
  const sunsetMin = Math.round(solarNoonMin + haDeg * 4);
  return { sunriseMin, sunsetMin };
}

function minToHHMM(totalMin) {
  const m = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function evaluateSpottingLight(epochSec) {
  if (!epochSec) return null;
  const d = new Date(epochSec * 1000);
  const { sunriseMin, sunsetMin } = computeTaoyuanSunMinutes(d);
  const tpe = new Date(d.getTime() + 8 * 3600 * 1000);
  const curMin = tpe.getUTCHours() * 60 + tpe.getUTCMinutes();

  if (curMin < sunriseMin - 20 || curMin > sunsetMin + 20) {
    return { label: "夜間拍機（大光圈／機坪長曝）", cls: "night-mode" };
  }
  if (curMin <= sunriseMin + 85) {
    return { label: "清晨斜光（東側／南側順光）", cls: "golden-mode" };
  }
  if (curMin >= sunsetMin - 85) {
    return { label: "黃金夕陽光（西側／北側順光）", cls: "golden-mode" };
  }
  return {
    label: curMin < 12 * 60 ? "上午好拍（南側順光）" : "下午好拍（北側順光）",
    cls: "",
  };
}

function classifyGateSide(gate) {
  const g = String(gate || "").trim().toUpperCase();
  if (!g) return null;
  if (g.startsWith("A") || g.startsWith("D") || /^5\d{2}/.test(g)) return "north";
  if (g.startsWith("B") || g.startsWith("C") || /^6\d{2}/.test(g)) return "south";
  return null;
}

function formatGatePillText(terminal, gate) {
  const t = terminal ? `T${String(terminal).replace(/^T/i, "")}` : "";
  const g = String(gate || "").trim().toUpperCase();
  const side = classifyGateSide(g);
  const sideTag = side === "north" ? "（北側）" : side === "south" ? "（南側）" : "";
  if (t && g) return `登機門 ${t} · ${g}${sideTag}`;
  if (g) return `登機門 ${g}${sideTag}`;
  if (t) return `${t} · 登機門待公告`;
  return "登機門待公告";
}

function spotHintForSide(side, flow) {
  if (side === "north") {
    return flow === "05" ? "二航北觀景台／奇蹟咖啡" : "奇蹟咖啡 23R／二航北觀景台";
  }
  if (side === "south") {
    return flow === "05" ? "二航南觀景台／戰備跑道" : "二航南觀景台／菓林進場";
  }
  return "二航南／北觀景台";
}

function evaluateGateRunwaySpot(gate, spotting, direction = "", targetEpoch = null, terminal = "") {
  const flow = spotting?.active_flow || "05";
  const northRwy = spotting?.north_runway || (flow === "05" ? "05L" : "23R");
  const southRwy = spotting?.south_runway || (flow === "05" ? "05R" : "23L");
  const gateSide = classifyGateSide(gate);
  const gateText = formatGatePillText(terminal, gate);
  const isArr = direction === "ARR";
  const isDep = direction === "DEP";
  const nowSec = Math.floor(Date.now() / 1000);
  const isNearTerm = !targetEpoch || (targetEpoch >= nowSec - 2 * 3600 && targetEpoch <= nowSec + 6 * 3600);

  // 1. 優先採用近 90 分鐘 ADS-B 實測之當下桃機跑道分流（僅套用於近 6 小時內班次，避免拿現在實測硬套明日）
  const liveOps = spotting?.live_runway_ops;
  if (isNearTerm && liveOps && liveOps.mode && liveOps.mode !== "insufficient") {
    const observedRwy = isArr ? liveOps.arr_runway : isDep ? liveOps.dep_runway : null;
    if (observedRwy && observedRwy !== "both") {
      const obsSide = observedRwy === northRwy ? "north" : "south";
      const sideLabel = obsSide === "north" ? "北跑道" : "南跑道";
      const opLabel = isArr ? "降落" : isDep ? "起飛" : "";
      return {
        runwayHint: `實測${sideLabel} ${observedRwy}${opLabel ? ` ${opLabel}` : ""}`,
        gateText,
        spotHint: spotHintForSide(obsSide, flow),
        isLive: true,
      };
    }
    if (observedRwy === "both" && gateSide) {
      const rwy = gateSide === "north" ? northRwy : southRwy;
      return {
        runwayHint: `混合運作 · 靠${gateSide === "north" ? "北" : "南"} ${rwy}`,
        gateText,
        spotHint: spotHintForSide(gateSide, flow),
        isLive: true,
      };
    }
  }

  // 2. 降級／遠期班次：依登機門南北位置推估
  if (gateSide === "north") {
    return {
      runwayHint: `靠北跑道 ${northRwy}`,
      gateText,
      spotHint: spotHintForSide("north", flow),
      isLive: false,
    };
  }
  if (gateSide === "south") {
    return {
      runwayHint: `靠南跑道 ${southRwy}`,
      gateText,
      spotHint: spotHintForSide("south", flow),
      isLive: false,
    };
  }
  return {
    runwayHint: `預估跑道 ${northRwy}/${southRwy}`,
    gateText,
    spotHint: "二航南／北觀景台",
    isLive: false,
  };
}

function formatIcsUtc(epochSec) {
  return new Date(epochSec * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeIcsText(str) {
  return String(str ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function downloadEventIcs(ev) {
  const targetEpoch = ev.actual_epoch || ev.estimated_epoch || ev.scheduled_epoch;
  if (!targetEpoch) return;
  const isArr = ev.direction === "ARR";
  const livery = ev.livery || {};
  const airline = livery.airline_name || ev.airline_name || "";
  const liveryName = livery.livery_name || "特別彩繪機";
  const flightNo = ev.flight_no || ev.reg || "LIVERY";
  const reg = ev.reg || "TBD";
  const termGate = [ev.terminal ? `T${String(ev.terminal).replace(/^T/i, "")}` : "", ev.gate ? `Gate ${ev.gate}` : ""]
    .filter(Boolean)
    .join(" ");
  const rwySpot = evaluateGateRunwaySpot(ev.gate, state.liveData?.spotting, ev.direction, targetEpoch, ev.terminal);
  const lightInfo = evaluateSpottingLight(targetEpoch);

  const summary = `${isArr ? "🛬 抵達" : "🛫 出發"} ${flightNo} ${airline} ${liveryName} (${reg})`;
  const location = `臺灣桃園國際機場 TPE${termGate ? ` ${termGate}` : ""} · ${rwySpot.spotHint}`;
  const descLines = [
    `航班：${flightNo}（${isArr ? `${ev.remote_iata || "---"} → TPE` : `TPE → ${ev.remote_iata || "---"}`}）`,
    `機身：${reg} · ${livery.aircraft || ev.aircraft_code || ""}`,
    `塗裝：${liveryName}${livery.livery_en ? ` (${livery.livery_en})` : ""}`,
    `航廈登機門：${termGate || "待公告"}`,
    `拍機建議：${rwySpot.runwayHint}｜${rwySpot.spotHint}${lightInfo ? `｜${lightInfo.label}` : ""}`,
    ev.shooting_advice
      ? `拍攝建議：${[ev.shooting_advice.spot, ev.shooting_advice.light, ev.shooting_advice.focal, ev.shooting_advice.night ? "夜拍" : ""].filter(Boolean).join(" · ")}${ev.shooting_advice.note ? `（${ev.shooting_advice.note}）` : ""}`
      : "",
    rarityLabelText(ev.rarity) ? `稀有度：${rarityLabelText(ev.rarity)}${ev.rarity?.last_seen_tpe ? `，上次來台 ${formatDateOnly(ev.rarity.last_seen_tpe)}` : ""}` : "",
    ev.fr24_url ? `FR24：${ev.fr24_url}` : "",
    "資料來源：桃園機場彩繪機儀表板（實際起降與登機門請以桃機公告為準）",
  ].filter(Boolean);

  const uid = `${(ev.id || `${flightNo}_${reg}_${targetEpoch}`).replace(/[^A-Za-z0-9_-]/g, "_")}@tpe-livery-radar`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TPE Livery Radar//Plane Spotting Reminder//ZH",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${formatIcsUtc(Math.floor(Date.now() / 1000))}`,
    `DTSTART:${formatIcsUtc(targetEpoch)}`,
    `DTEND:${formatIcsUtc(targetEpoch + 1800)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `LOCATION:${escapeIcsText(location)}`,
    `DESCRIPTION:${escapeIcsText(descLines.join("\n"))}`,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${escapeIcsText(`${summary} 將於 45 分鐘後${isArr ? "抵達" : "起飛"}`)}`,
    "TRIGGER:-PT45M",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ];

  const blob = new Blob([lines.join("\r\n") + "\r\n"], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${flightNo}_${reg}.ics`.replace(/[^A-Za-z0-9._-]/g, "_");
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderEventCard(ev, opts = {}) {
  const livery = ev.livery || {};
  const isArr = ev.direction === "ARR";
  const completed = isEventCompleted(ev);
  const targetEpoch = ev.actual_epoch || ev.estimated_epoch || ev.scheduled_epoch;
  const evKey = ev.id || `${ev.direction}_${ev.flight_no || ""}_${ev.reg || ""}_${targetEpoch || ""}`;
  renderedEventsById.set(evKey, ev);
  const cd = formatCountdown(targetEpoch, ev.direction, ev.actual_epoch || (completed ? "completed-unknown" : null));
  const photo = ev.photo || (ev.reg ? state.photosCache[ev.reg] : null);
  const maps = buildLiveMapUrls(ev.reg, ev.callsign, ev.live_adsb);

  // 卡片表面最多 3 個膠囊：狀態 + 一個最重要的提醒 + 信心（僅推估／待公布）
  const taxiing = !completed && isTaxiing(ev);
  const delayed = !completed && !taxiing && /延誤|delay/i.test(ev.status_text || "");
  const approaching = !completed && isArr && ev.live_adsb && !ev.live_adsb.on_ground;
  const status = taxiing ? { label: "滑行中", cls: "badge-status" } : statusBadgeFor({
    direction: ev.direction,
    completed,
    delayed,
    approaching,
    targetEpoch: ev.estimated_epoch || ev.scheduled_epoch,
    nowSec: Math.floor(Date.now() / 1000),
  });
  const statusBadge = status ? `<span class="badge ${status.cls}">${status.label}</span>` : "";

  const conf = opts.tomorrow ? confidenceOf(ev) : null;
  const regKeyEarly = (ev.reg || "").toUpperCase();
  const alertBadge =
    expiryBadgeHtml(ev, ev.reg) ||
    (regKeyEarly && state.stars.has(regKeyEarly) ? `<span class="badge badge-star">必拍</span>` : "") ||
    (ev.shooting_advice?.night && !completed ? `<span class="badge badge-night">${MOON_SVG}夜拍</span>` : "");
  const confBadge =
    conf && conf.confidence !== "confirmed"
      ? `<span class="badge badge-${conf.confidence}">${escapeHtml(conf.confidence_label)}</span>`
      : "";
  const leftBadges = [statusBadge, alertBadge, confBadge].filter(Boolean).join("");

  const badgesHtml = leftBadges ? `<div class="badge-row">${leftBadges}</div>` : "";

  const originIata = isArr ? ev.remote_iata || "---" : "TPE";
  const originCity = isArr ? ev.remote_city || "起飛機場" : "桃園國際機場";
  const destIata = isArr ? "TPE" : ev.remote_iata || "---";
  const destCity = isArr ? "桃園國際機場" : ev.remote_city || "目的機場";

  const schedStr = ev.scheduled_epoch
    ? `${formatTpeDateShort(ev.scheduled_epoch)} ${formatTpeTime(ev.scheduled_epoch)}`
    : "--:--";
  const estEpoch = ev.estimated_epoch;
  const estStr = estEpoch ? formatTpeTime(estEpoch) : formatTpeTime(ev.scheduled_epoch);
  const termGate = [ev.terminal ? `T${String(ev.terminal).replace(/^T/i, "")}` : "", ev.gate ? `Gate ${ev.gate}` : ""]
    .filter(Boolean)
    .join(" · ") || "待公告";

  const telemetryHtml = ev.live_adsb
    ? `<div class="telemetry-strip mono">
        <span class="tel-accent">ADS-B</span>
        <span>${ev.live_adsb.on_ground ? "GND 地面" : `ALT ${(ev.live_adsb.alt_ft ?? 0).toLocaleString()} ft`}</span>
        ${ev.live_adsb.gs_kt !== null ? `<span>· GS ${ev.live_adsb.gs_kt} kt</span>` : ""}
        ${ev.live_adsb.distance_km !== null ? `<span>· 距桃機 ${ev.live_adsb.distance_km.toLocaleString()} km</span>` : ""}
      </div>`
    : "";

  const tagsText = (livery.tags || []).slice(0, 4).join(" · ");

  const progressPct = completed ? 100 : isArr ? 62 : 28;
  const headerCallsign = ev.callsign || ev.flight_no || ev.reg || "LIVE";
  const regKey = (ev.reg || "").toUpperCase();
  const isStarred = regKey && state.stars.has(regKey);

  // Plane Spotting 拍機光線、跑道實測與登機門卡位建議
  const lightInfo = evaluateSpottingLight(targetEpoch);
  const rwySpot = evaluateGateRunwaySpot(ev.gate, state.liveData?.spotting, ev.direction, targetEpoch, ev.terminal);
  const headerGateChip = ev.gate
    ? `${ev.terminal ? `T${String(ev.terminal).replace(/^T/i, "")} · ` : ""}Gate ${ev.gate}`
    : ev.terminal
      ? `T${String(ev.terminal).replace(/^T/i, "")}`
      : "";
  // 有資料層拍攝建議（建議點·順逆光·焦段）時以它為主列，跑道／登機門作輔助 chip，避免與舊光線列重複；
  // 欄位缺失時 fallback 舊版光線＋跑道＋卡位列。
  const shootingHtml = !completed
    ? shootingAdviceHtml(
        ev,
        `<span class="spot-text mono">· ${escapeHtml(rwySpot.runwayHint)} · ${escapeHtml(rwySpot.gateText)}</span>`
      )
    : "";
  const spotAdvisorHtml =
    shootingHtml ||
    (!completed && lightInfo
      ? `<div class="spot-advisor ${lightInfo.cls}">
          <span class="spot-pill-light">${escapeHtml(lightInfo.label)}</span>
          <span class="spot-text mono">· ${escapeHtml(rwySpot.runwayHint)} · ${escapeHtml(rwySpot.gateText)}</span>
          <span>${escapeHtml(rwySpot.spotHint)}</span>
        </div>`
      : "");

  return `
    <article class="flight-card ${completed ? "is-completed" : ""}" data-epoch="${targetEpoch || ""}" data-dir="${ev.direction}" data-actual="${ev.actual_epoch || ""}">
      <div class="fr-card-header">
        <div class="fr-head-top">
          <div class="fr-id-group">
            <span class="fr-callsign mono">${escapeHtml(headerCallsign)}</span>
            <span class="fr-chip-flight mono">${escapeHtml(ev.flight_no || "--")}</span>
            <span class="fr-chip-type mono">${escapeHtml(livery.aircraft || ev.aircraft_code || "")}</span>
            ${headerGateChip ? `<span class="fr-chip-gate mono" title="桃園機場官方航廈與登機門">${escapeHtml(headerGateChip)}</span>` : ""}
          </div>
          <div class="fr-right-tools">
            <span class="fr-reg-pill mono">${escapeHtml(ev.reg || "TBD")}</span>
            ${starButtonHtml(regKey)}
          </div>
        </div>
        <div class="fr-livery-line">
          <span>${escapeHtml(livery.airline_name || ev.airline_name || "")} · ${escapeHtml(livery.livery_name || "特別彩繪機")}</span>
          <span class="fr-kind-text">${escapeHtml(kindText(livery))}</span>
          ${livery.livery_en ? `<span class="fr-livery-en">(${escapeHtml(livery.livery_en)})</span>` : ""}
        </div>
      </div>

      ${renderPhotoBlock(ev.reg || ev.flight_no, livery.livery_name || ev.flight_no, livery.accent, photo, badgesHtml)}

      ${spotAdvisorHtml}

      <div class="fr-route-sheet">
        <div class="route-side">
          <div class="route-iata mono">${escapeHtml(originIata)}</div>
          <div class="route-city">${escapeHtml(originCity)}</div>
          <div class="route-tz mono">${originIata === "TPE" ? "CST (UTC+08:00)" : ""}</div>
        </div>
        <div class="route-plane-badge" aria-hidden="true">${PLANE_SVG}</div>
        <div class="route-side">
          <div class="route-iata mono">${escapeHtml(destIata)}</div>
          <div class="route-city">${escapeHtml(destCity)}</div>
          <div class="route-tz mono">${destIata === "TPE" ? "CST (UTC+08:00)" : ""}</div>
        </div>
      </div>

      <div class="meta-grid">
        <div class="meta-cell">
          <div class="meta-k">SCHEDULED 表定</div>
          <div class="meta-v mono">${escapeHtml(schedStr)}</div>
        </div>
        <div class="meta-cell">
          <div class="meta-k">${ev.actual_epoch ? "ACTUAL 實際" : "ESTIMATED 預計"}</div>
          <div class="meta-v mono">
            <span class="dot-inline ${completed ? "dot-green" : "dot-amber"}"></span>
            ${escapeHtml(estStr)}
          </div>
        </div>
        <div class="meta-cell">
          <div class="meta-k">TERMINAL · GATE</div>
          <div class="meta-v mono">${escapeHtml(termGate)}</div>
        </div>
      </div>

      <div class="countdown-bar ${cd.cls}">
        <div class="fr-progress-track">
          <div class="fr-progress-fill" style="width: ${progressPct}%;"></div>
        </div>
        <div class="countdown-row">
          <span class="countdown-text mono">${escapeHtml(cd.text)}</span>
          <span class="countdown-status">${escapeHtml(ev.status_text || "")}</span>
        </div>
      </div>

      <div class="card-body">
        ${insightRowHtml(ev, ev.reg)}
        ${telemetryHtml}
        <details class="card-details">
          <summary>詳情</summary>
          ${conf?.confidence_basis ? `<p class="confidence-basis">${escapeHtml(conf.confidence_basis)}</p>` : ""}
          ${eventSourceLine(ev) ? `<p class="source-line">${escapeHtml(eventSourceLine(ev))}</p>` : ""}
          ${sourceLine(livery)}
          ${tagsText ? `<p class="tags-text">${escapeHtml(tagsText)}</p>` : ""}
        </details>

        <div class="card-actions">
          <a class="action-link primary" href="${escapeHtml(maps.fr24LiveUrl)}" target="_blank" rel="noopener noreferrer">${maps.isAirborne ? "FR24 Live Map" : "FR24 排班動態"}</a>
          ${
            maps.adsbGlobeUrl
              ? `<a class="action-link" href="${escapeHtml(maps.adsbGlobeUrl)}" target="_blank" rel="noopener noreferrer">${maps.onGround ? "ADS-B 機坪位置" : "ADS-B 地圖"}</a>`
              : ""
          }
          ${maps.isAirborne ? `<a class="action-link" href="${escapeHtml(maps.fr24HistoryUrl)}" target="_blank" rel="noopener noreferrer">歷史排班</a>` : ""}
          ${!completed && targetEpoch ? `<button type="button" class="action-link action-btn-cal" data-ics="${escapeHtml(evKey)}" title="下載 .ics 行事曆提醒（起降前 45 分鐘通知）">加入行事曆</button>` : ""}
        </div>
      </div>
    </article>
  `;
}

function renderCatalogCard(ac, liveMap) {
  const reg = ac.reg.toUpperCase();
  const live = liveMap.get(reg) || null;
  const photo = state.photosCache[reg] || null;
  const maps = buildLiveMapUrls(reg, live?.callsign, live);

  const statusBadge = live
    ? `<span class="badge badge-status">${live.on_ground ? "地面開機" : "飛行中"}</span>`
    : "";
  const alertBadge =
    expiryBadgeHtml(ac, reg) ||
    (state.stars.has(reg) ? `<span class="badge badge-star">必拍</span>` : "");
  const badgesHtml = `<div class="badge-row">${statusBadge}${alertBadge}</div>`;

  const telemetryHtml = live
    ? `<div class="telemetry-strip mono">
        <span class="tel-accent">${escapeHtml(live.callsign || reg)}</span>
        <span>· ${live.on_ground ? "GND 地面" : `ALT ${(live.alt_ft ?? 0).toLocaleString()} ft`}</span>
        ${live.gs_kt !== null ? `<span>· ${live.gs_kt} kt</span>` : ""}
        ${live.distance_km !== null ? `<span>· 距桃機 ${live.distance_km.toLocaleString()} km</span>` : ""}
      </div>`
    : "";

  const tagsText = (ac.tags || []).join(" · ");
  const isStarred = state.stars.has(reg);

  return `
    <article class="flight-card">
      <div class="fr-card-header">
        <div class="fr-head-top">
          <div class="fr-id-group">
            <span class="fr-callsign mono">${escapeHtml(reg)}</span>
            <span class="fr-chip-flight mono">${escapeHtml(ac.airline_iata)}</span>
            <span class="fr-chip-type mono">${escapeHtml(ac.aircraft)}</span>
          </div>
          <div class="fr-right-tools">
            ${starButtonHtml(reg)}
          </div>
        </div>
        <div class="fr-livery-line">
          <span>${escapeHtml(ac.airline_name)} · ${escapeHtml(ac.livery_name)}</span>
          <span class="fr-kind-text">${escapeHtml(kindText(ac))}</span>
          ${ac.livery_en ? `<span class="fr-livery-en">(${escapeHtml(ac.livery_en)})</span>` : ""}
        </div>
      </div>

      ${renderPhotoBlock(reg, ac.livery_name, ac.accent, photo, badgesHtml)}

      <div class="card-body">
        ${insightRowHtml(ac, reg)}
        ${telemetryHtml}
        <p class="card-notes">${escapeHtml(ac.notes || "")}</p>
        <details class="card-details">
          <summary>詳情</summary>
          ${sourceLine(ac)}
          ${tagsText ? `<p class="tags-text">${escapeHtml(tagsText)}</p>` : ""}
        </details>

        <div class="card-actions">
          <a class="action-link primary" href="${escapeHtml(maps.isAirborne ? maps.fr24LiveUrl : maps.fr24HistoryUrl)}" target="_blank" rel="noopener noreferrer">${maps.isAirborne ? "FR24 Live Map" : maps.onGround ? "FR24 查下一班" : "查 FR24 排班"}</a>
          ${
            maps.adsbGlobeUrl
              ? `<a class="action-link" href="${escapeHtml(maps.adsbGlobeUrl)}" target="_blank" rel="noopener noreferrer">${maps.onGround ? "ADS-B 地面位置" : "ADS-B 地圖"}</a>`
              : `<a class="action-link" href="https://www.planespotters.net/search?q=${encodeURIComponent(reg)}" target="_blank" rel="noopener noreferrer">機身照片檔案</a>`
          }
        </div>
      </div>
    </article>
  `;
}

function matchesSearch(haystack, query) {
  if (!query) return true;
  return haystack.toLowerCase().includes(query.toLowerCase());
}

function matchesTimelineEventFilters(ev, q) {
  if (!isVisibleEvent(ev)) return false;
  const regKey = (ev.reg || "").toUpperCase();
  if (state.dirFilter === "ARR" && ev.direction !== "ARR") return false;
  if (state.dirFilter === "DEP" && ev.direction !== "DEP") return false;
  if (state.dirFilter === "STARRED" && !state.stars.has(regKey)) return false;
  if (state.dirFilter === "LIVE" && !ev.status_live && !ev.live_adsb) return false;
  if (state.dirFilter === "AUTO" && !ev.livery?.auto_detected) return false;

  const iata = (ev.livery?.airline_iata || ev.airline_iata || "").toUpperCase();
  if (state.airlineFilter === "JX" && iata !== "JX") return false;
  if (state.airlineFilter === "CI" && iata !== "CI") return false;
  if (state.airlineFilter === "BR" && iata !== "BR") return false;
  if (state.airlineFilter === "INTL" && ["JX", "CI", "BR", "IT"].includes(iata)) return false;

  const searchable = [
    ev.flight_no,
    ev.reg,
    ev.remote_iata,
    ev.remote_city,
    ev.livery?.livery_name,
    ev.livery?.livery_en,
    ev.livery?.airline_name,
    ev.livery?.aircraft,
    ev.confidence_label,
    rarityLabelText(ev.rarity) || "",
    ev.rarity?.accumulating ? "紀錄累積中" : "",
    liveryExpiryOf(ev, ev.reg)?.expiringSoon ? "塗裝將到期 即將到期" : "",
    ev.shooting_advice?.night ? "夜拍" : "",
    ev.shooting_advice?.spot || "",
    KIND_LABELS[ev.livery?.kind || "theme"],
    ev.livery?.status === "unverified" ? "待核實" : (ev.livery?.tier ?? 1) === 2 ? "擴充名單 已核實" : "精選核實",
    ...(ev.livery?.tags || []),
  ].join(" ");
  return matchesSearch(searchable, q);
}

/** 由經緯度粗略推估所在區域（僅供概覽，不假裝精確地名） */
function regionFromCoords(lat, lon) {
  if (typeof lat !== "number" || typeof lon !== "number") return null;
  if (lat >= 21.5 && lat <= 25.5 && lon >= 119.5 && lon <= 122.5) return "台灣上空";
  if (lat >= 24 && lat <= 26.5 && lon >= 122.5 && lon <= 130) return "琉球群島上空";
  if (lat >= 30 && lat <= 46 && lon >= 129 && lon <= 146) return "日本上空";
  if (lat >= 33 && lat <= 40 && lon >= 124 && lon < 129.5) return "韓國上空";
  if (lat >= 18 && lat <= 54 && lon >= 73 && lon < 135) return "中國大陸上空";
  if (lat >= 5 && lat < 24 && lon >= 92 && lon <= 122) return "東南亞上空";
  if (lat >= -11 && lat < 5 && lon >= 95 && lon <= 141) return "印尼／馬來西亞上空";
  if (lat >= 5 && lat <= 37 && lon >= 60 && lon < 92) return "南亞上空";
  if (lat >= 36 && lat <= 71 && lon >= -25 && lon < 45) return "歐洲上空";
  if (lat >= 15 && lat <= 72 && lon >= -170 && lon <= -50) return "北美上空";
  if (lat >= -40 && lat < 15 && lon >= -90 && lon <= -30) return "南美上空";
  if (lat >= -50 && lat < 0 && lon >= 110 && lon <= 180) return "澳洲／紐西蘭上空";
  if (lon > 140 || lon < -140) return "太平洋上空";
  if (lon >= 45 && lon < 60) return "中東上空";
  return "飛行中";
}

function formatCoords(lat, lon) {
  if (typeof lat !== "number" || typeof lon !== "number") return null;
  return `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? "E" : "W"}`;
}

/**
 * 全球明星機航線／下一站：優先 live_worldwide 自帶航線欄位（多種命名容錯），
 * 其次以機號／航班號比對今日＋明日班表推導；都抓不到回傳 null，UI 誠實標示未提供。
 */
function worldwideRouteOf(ac) {
  const origin = ac.origin_iata || ac.from_iata || ac.departure_iata || ac.origin || ac.from || null;
  const dest = ac.destination_iata || ac.dest_iata || ac.to_iata || ac.arrival_iata || ac.next_iata || ac.destination || ac.to || null;
  const nextName = ac.next_destination || ac.next_stop || ac.destination_city || ac.dest_city || null;
  if (origin || dest || nextName) {
    return {
      routeText: origin && dest ? `${origin} → ${dest}` : null,
      nextText: nextName || dest || null,
    };
  }
  if (typeof ac.route === "string" && ac.route.trim()) return { routeText: ac.route.trim(), nextText: null };

  const reg = String(ac.reg || "").toUpperCase();
  const flightNo = String(ac.flight_no || "").toUpperCase();
  const pool = [...(state.liveData?.events || []), ...(state.liveData?.tomorrow_events || [])];
  const match =
    pool.find((ev) => flightNo && String(ev.flight_no || "").toUpperCase() === flightNo && String(ev.reg || "").toUpperCase() === reg) ||
    pool.find((ev) => reg && String(ev.reg || "").toUpperCase() === reg && !isEventCompleted(ev));
  if (!match) return null;
  const isArr = match.direction === "ARR";
  const remote = match.remote_iata || "---";
  const remoteCity = match.remote_city || "";
  const eta = match.estimated_epoch || match.scheduled_epoch;
  return {
    routeText: isArr ? `${remote} ${remoteCity} → TPE 桃園` : `TPE 桃園 → ${remote} ${remoteCity}`,
    nextText: isArr
      ? `下一站 桃園 TPE${eta ? ` · 預計 ${formatTpeTime(eta)} 抵達` : ""}`
      : `下一站 ${remoteCity || remote}${eta ? ` · 預計 ${formatTpeTime(eta)} 起飛` : ""}`,
  };
}

function renderWorldwide() {
  if (!el.worldwideSection || !el.worldwideList) return;
  const raw = state.liveData?.live_worldwide;
  el.worldwideSection.classList.remove("hidden");
  if (!Array.isArray(raw)) {
    el.worldwideList.innerHTML = `
      <div class="empty-state worldwide-empty">
        <div>${CAMERA_SVG}</div>
        <h3>全球明星機資料尚未提供</h3>
        <p>本次資料未包含 live_worldwide 飛行中清單，無法顯示位置與航線；待下一次資料更新後再看。</p>
      </div>`;
    return;
  }
  // 精選主題彩繪優先：只列 theme，依距桃機由近到遠（無距離者排後）
  const themeLive = raw
    .filter((ac) => (ac.kind || "theme") === "theme")
    .slice()
    .sort((a, b) => (a.distance_km ?? 9e9) - (b.distance_km ?? 9e9));
  if (themeLive.length === 0) {
    el.worldwideList.innerHTML = `
      <div class="empty-state worldwide-empty">
        <div>${CAMERA_SVG}</div>
        <h3>目前沒有飛行中的主題彩繪機</h3>
        <p>ADS-B 本次共偵測到 ${raw.length} 架追蹤名單飛機開機／飛行中，但其中沒有主題彩繪（可能都在地面或訊號未涵蓋）；聯盟與小貼紙塗裝仍可在名單頁「目前飛行中」查看。</p>
      </div>`;
    return;
  }
  el.worldwideList.innerHTML = themeLive
    .slice(0, 9)
    .map((ac) => {
      const reg = String(ac.reg || "").toUpperCase();
      const maps = buildLiveMapUrls(ac.reg, ac.callsign, ac);
      const route = worldwideRouteOf(ac);
      const region = ac.at_tpe_ground ? "桃園機場地面" : regionFromCoords(ac.lat, ac.lon);
      const coords = formatCoords(ac.lat, ac.lon);
      const positionParts = [
        region,
        ac.distance_km !== null && ac.distance_km !== undefined ? `距桃機 ${Number(ac.distance_km).toLocaleString()} km` : null,
        coords,
      ].filter(Boolean);
      const flightParts = [
        ac.flight_no || ac.callsign || null,
        ac.on_ground ? "地面開機" : ac.alt_ft !== null && ac.alt_ft !== undefined ? `${Number(ac.alt_ft).toLocaleString()} ft` : null,
        !ac.on_ground && ac.gs_kt ? `${ac.gs_kt} kt` : null,
        ac.heading_toward_tpe ? "朝桃園方向" : null,
        typeof ac.seen_sec === "number" ? `訊號 ${ac.seen_sec} 秒前` : null,
      ].filter(Boolean);
      const photoHtml = ac.photo?.url
        ? `<div class="mini-photo"><img src="${escapeHtml(ac.photo.url)}" alt="${escapeHtml(ac.livery_name || reg)} (${escapeHtml(reg)})" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentElement.classList.add('hidden')" /><span class="mini-photo-credit">© ${escapeHtml(ac.photo.photographer || "Planespotters")}</span></div>`
        : "";
      return `
      <article class="mini-card worldwide-card">
        ${photoHtml}
        <div class="mini-body">
          <div class="mini-top">
            <span class="mini-reg mono">${escapeHtml(reg)}</span>
            <span class="badge badge-status">${ac.on_ground ? "地面開機" : "飛行中"}</span>
            ${expiryBadgeHtml(ac, reg) || (state.stars.has(reg) ? `<span class="badge badge-star">必拍</span>` : "")}
            <span class="mini-star">${starButtonHtml(reg)}</span>
          </div>
          <div class="mini-name">${escapeHtml(ac.livery_name || "主題彩繪機")}</div>
          <div class="mini-meta">${escapeHtml([ac.airline_name, ac.aircraft, ac.category].filter(Boolean).join(" · "))}</div>
          <div class="mini-line"><span class="mini-line-icon">${PIN_SVG}</span><span>${positionParts.length ? escapeHtml(positionParts.join(" · ")) : "位置資料未提供"}</span></div>
          <div class="mini-line"><span class="mini-line-icon">${PLANE_SVG}</span><span>${route?.routeText ? escapeHtml(route.routeText) : "航線資料未提供"}${route?.nextText ? ` · ${escapeHtml(route.nextText)}` : route?.routeText ? "" : " · 下一站未提供"}</span></div>
          <div class="mini-meta mono">${escapeHtml(flightParts.join(" · ") || "飛行狀態待確認")}</div>
          ${insightRowHtml(ac, reg)}
          <div class="mini-actions">
            <a class="action-link primary" href="${escapeHtml(maps.fr24LiveUrl)}" target="_blank" rel="noopener noreferrer">${maps.isAirborne ? "FR24 Live Map" : "FR24 排班動態"}</a>
            ${maps.adsbGlobeUrl ? `<a class="action-link" href="${escapeHtml(maps.adsbGlobeUrl)}" target="_blank" rel="noopener noreferrer">ADS-B 地圖</a>` : ""}
          </div>
        </div>
      </article>`;
    })
    .join("");
}

/** 名單頁「即將到期」清單（summary.expiring_liveries；缺失／空清單誠實顯示空狀態） */
function renderExpiringLiveries() {
  if (!el.expiringList) return;
  const raw = state.liveData?.summary?.expiring_liveries;
  if (!Array.isArray(raw)) {
    el.expiringList.innerHTML = `
      <div class="empty-state expiring-empty">
        <h3>到期資料尚未提供</h3>
        <p>本次資料未包含塗裝到期清單（summary.expiring_liveries），無法判斷哪些塗裝即將到期；待資料更新後會自動顯示在這裡。</p>
      </div>`;
    return;
  }
  const items = raw
    .filter((item) => item && (item.registration || item.reg))
    .slice()
    .sort((a, b) => (toFiniteNumber(a.days_left) ?? 9e9) - (toFiniteNumber(b.days_left) ?? 9e9));
  if (items.length === 0) {
    el.expiringList.innerHTML = `
      <div class="empty-state expiring-empty">
        <h3>目前沒有即將到期的塗裝</h3>
        <p>追蹤名單中暫無期限將屆的彩繪塗裝；若之後有塗裝合約或展示期限接近，會依剩餘天數列在這裡提醒把握拍攝機會。</p>
      </div>`;
    return;
  }
  el.expiringList.innerHTML = items
    .map((item) => {
      const reg = String(item.registration || item.reg).trim().toUpperCase();
      const validTo = formatDateOnly(item.valid_to);
      const expiry = expiryFromValidTo(item.valid_to);
      const dl = daysLeftText(expiry?.daysLeft);
      const urgent = (expiry?.daysLeft ?? 9e9) <= 30;
      return `
      <article class="expiring-card ${urgent ? "is-urgent" : ""}">
        <div class="expiring-main">
          <div class="expiring-top">
            <span class="mini-reg mono">${escapeHtml(reg)}</span>
            <span class="badge badge-expiring">${CLOCK_SVG}塗裝將到期${dl ? ` · ${escapeHtml(dl)}` : ""}</span>
            <span class="mini-star">${starButtonHtml(reg)}</span>
          </div>
          <div class="mini-name">${escapeHtml(item.livery_name || "彩繪塗裝")}</div>
          <div class="mini-meta">${validTo ? `塗裝期限至 ${escapeHtml(validTo)}` : "到期日未提供"}${item.airline_name ? ` · ${escapeHtml(item.airline_name)}` : ""}</div>
        </div>
      </article>`;
    })
    .join("");
}

function renderTimeline() {
  const events = state.liveData?.events || [];
  const q = state.searchQuery.trim();

  // 主時間軸預設只顯示今日「尚未起降」的待拍彩繪機；開啟「顯示近期已起降」可一併檢視近 2 小時已完成班次；明日班次在「明日預告」頁籤
  const todayKey = tpeDateKey(Math.floor(Date.now() / 1000));
  const todayEvents = events.filter(
    (ev) => eventDateKey(ev) <= todayKey && (state.showCompleted || !isEventCompleted(ev) || isRecentlyCompleted(ev))
  );

  const filtered = todayEvents.filter((ev) => matchesTimelineEventFilters(ev, q));

  // 未起降的「即將到來／出發」一律排在最前面，剛完成起降的排在後面
  filtered.sort((a, b) => {
    const ca = isEventCompleted(a) ? 1 : 0;
    const cb = isEventCompleted(b) ? 1 : 0;
    if (ca !== cb) return ca - cb;
    return (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12);
  });

  if (filtered.length === 0) {
    const scanned = state.liveData?.summary?.flights_scanned || 0;
    const isFilterEmpty = todayEvents.length > 0;
    el.timelineList.innerHTML = `
      <div class="empty-state">
        <div>${CAMERA_SVG}</div>
        <h3>${isFilterEmpty ? "沒有符合目前篩選條件的待拍彩繪機" : "目前無即將到離場的彩繪機"}</h3>
        <p>
          ${
            isFilterEmpty
              ? "請試著切回「全部待拍」、調整塗裝種類開關或清除搜尋關鍵字。"
              : `本次已比對桃園機場官方 ${scanned.toLocaleString()} 班與 FlightAware 預派機號；可開啟「顯示近期已起降」或「顯示待核實名單」查看更多班次。`
          }
        </p>
      </div>
    `;
  } else {
    el.timelineList.innerHTML = filtered.map((ev) => renderEventCard(ev)).join("");
  }

  // 全球明星機（主題彩繪飛行中）補充區塊
  renderWorldwide();
}

function renderTomorrow() {
  if (!el.tomorrowList) return;
  const key = state.liveData?.tomorrow_date || tomorrowDateKey();
  const q = state.searchQuery.trim();
  const all = tomorrowEvents();
  const visible = all.filter((ev) => matchesTimelineEventFilters(ev, q));
  const confirmed = visible.filter((e) => e.confidence === "confirmed").length;
  const inferred = visible.filter((e) => e.confidence === "inferred").length;
  if (el.tomorrowTitle) el.tomorrowTitle.textContent = `明日預告 · ${key.slice(5).replace("-", "/")}`;
  if (el.tomorrowSub)
    el.tomorrowSub.textContent = `已公布機號 ${confirmed} 班 · 折返推估 ${inferred} 班。機號通常於起飛前數小時才公布，越接近起降越完整；折返推估僅供提前卡位，不代表已確認執飛。`;
  if (visible.length === 0) {
    const hasAny = all.some(isVisibleEvent);
    el.tomorrowList.innerHTML = `
      <div class="empty-state">
        <div>${CAMERA_SVG}</div>
        <h3>${hasAny ? "沒有符合目前篩選條件的明日班次" : "明日尚無已公布的彩繪機班次"}</h3>
        <p>${
          hasAny
            ? "請試著切回「全部待拍」／「全部航空」或清除搜尋關鍵字。"
            : "預派機號通常在起飛前數小時才公布，今晚或明早再看會更完整。少數待核實名單預設隱藏，可開啟「顯示待核實名單」查看。"
        }</p>
      </div>`;
    return;
  }
  const groups = [["上午", []], ["下午", []], ["晚上", []]];
  for (const ev of visible) {
    const hour = Number(formatTpeTime(ev.scheduled_epoch || ev.sort_epoch).slice(0, 2));
    groups[hour < 12 ? 0 : hour < 18 ? 1 : 2][1].push(ev);
  }
  el.tomorrowList.innerHTML = groups
    .filter(([, list]) => list.length)
    .map(([label, list]) => `
      <section class="tomorrow-group">
        <h3 class="tomorrow-group-title">${label} <span class="tab-badge mono">${list.length}</span></h3>
        <div class="cards-grid">${list.map((ev) => renderEventCard(ev, { tomorrow: true })).join("")}</div>
      </section>`)
    .join("");
}

function unusualEvents() {
  return (Array.isArray(state.liveData?.unusual_events) ? state.liveData.unusual_events : [])
    .slice()
    .sort((a, b) => (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12));
}

function renderUnusualCard(ev) {
  const isArr = ev.direction === "ARR";
  const schedStr = ev.scheduled_epoch
    ? `${formatTpeDateShort(ev.scheduled_epoch)} ${formatTpeTime(ev.scheduled_epoch)}`
    : "未公布";
  const estStr = ev.estimated_epoch
    ? `${formatTpeDateShort(ev.estimated_epoch)} ${formatTpeTime(ev.estimated_epoch)}`
    : "--:--";
  const originIata = isArr ? ev.remote_iata || "---" : "TPE";
  const destIata = isArr ? "TPE" : ev.remote_iata || "---";
  const reasons = (ev.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("");
  const telemetry = ev.live_adsb
    ? `<div class="telemetry-strip mono"><span class="tel-accent">ADS-B</span><span>${ev.live_adsb.on_ground ? "GND 地面" : `ALT ${(ev.live_adsb.alt_ft ?? 0).toLocaleString()} ft`}</span>${ev.live_adsb.distance_km !== null ? `<span>· 距桃機 ${ev.live_adsb.distance_km} km</span>` : ""}</div>`
    : "";
  return `
    <article class="flight-card unusual-card">
      <div class="fr-card-header">
        <div class="fr-head-top">
          <div class="fr-id-group">
            <span class="fr-callsign mono">${escapeHtml(ev.callsign || ev.flight_no || "--")}</span>
            <span class="fr-chip-flight mono">${escapeHtml(ev.flight_no || "--")}</span>
            ${ev.aircraft ? `<span class="fr-chip-type mono">${escapeHtml(ev.aircraft)}</span>` : ""}
            ${ev.gate ? `<span class="fr-chip-gate mono">Gate ${escapeHtml(ev.gate)}</span>` : ""}
          </div>
          <div class="fr-right-tools"><span class="fr-reg-pill mono">${escapeHtml(ev.reg || "機號未公布")}</span></div>
        </div>
        <div class="fr-livery-line"><span>${escapeHtml(ev.airline_name || ev.airline_iata || "")} · ${escapeHtml(ev.remote_city || "")}${ev.is_cargo ? " · 貨機" : ""}</span></div>
      </div>
      <div class="badge-row unusual-badges">
        <span class="badge badge-status">${isArr ? "抵達" : "出發"}</span>
        <span class="badge badge-unusual">${escapeHtml(ev.category_label || "非常態")}</span>
        ${ev.confidence_label ? `<span class="badge badge-inferred">${escapeHtml(ev.confidence_label)}</span>` : ""}
      </div>
      <div class="fr-route-sheet">
        <div class="route-side"><div class="route-iata mono">${escapeHtml(originIata)}</div><div class="route-city">${escapeHtml(isArr ? ev.remote_city || "起飛機場" : "桃園國際機場")}</div></div>
        <div class="route-plane-badge" aria-hidden="true">${PLANE_SVG}</div>
        <div class="route-side"><div class="route-iata mono">${escapeHtml(destIata)}</div><div class="route-city">${escapeHtml(isArr ? "桃園國際機場" : ev.remote_city || "目的機場")}</div></div>
      </div>
      <div class="meta-grid">
        <div class="meta-cell"><div class="meta-k">表定${isArr ? "抵達" : "起飛"}</div><div class="meta-v mono">${escapeHtml(schedStr)}</div></div>
        <div class="meta-cell"><div class="meta-k">預計${isArr ? "抵達" : "起飛"}</div><div class="meta-v mono">${escapeHtml(estStr)}</div></div>
        <div class="meta-cell"><div class="meta-k">狀態</div><div class="meta-v">${escapeHtml(ev.status_text || "--")}</div></div>
      </div>
      <div class="card-body">
        <p class="unusual-reasons-title">判斷理由（推論）</p>
        <ul class="unusual-reasons">${reasons}</ul>
        ${telemetry}
        ${ev.note ? `<p class="confidence-basis">${escapeHtml(ev.note)}</p>` : ""}
        ${eventSourceLine(ev) ? `<p class="source-line">${escapeHtml(eventSourceLine(ev))}</p>` : ""}
        <div class="card-actions">
          <a class="action-link primary" href="${escapeHtml(ev.fr24_url || "#")}" target="_blank" rel="noopener noreferrer">FR24</a>
          ${ev.reg ? `<a class="action-link" href="${escapeHtml(ev.planespotters_url || "#")}" target="_blank" rel="noopener noreferrer">Planespotters</a>` : ""}
        </div>
      </div>
    </article>`;
}

function renderUnusual() {
  if (!el.unusualList) return;
  const q = state.searchQuery.trim().toLowerCase();
  const all = unusualEvents();
  const visible = q
    ? all.filter((ev) => [ev.flight_no, ev.callsign, ev.reg, ev.airline_name, ev.remote_city, ev.category_label, ...(ev.reasons || [])].join(" ").toLowerCase().includes(q))
    : all;
  if (visible.length === 0) {
    el.unusualList.innerHTML = `
      <div class="empty-state">
        <div>${CAMERA_SVG}</div>
        <h3>${all.length ? "沒有符合搜尋的非常態班機" : "目前沒有偵測到非常態班機"}</h3>
        <p>偵測方式：官方班表先去除 codeshare 重複列，再看航司／航線／機型在近 3 天是否極稀有、航班號是否為加班或調度編號；同時看 ADS-B 是否有飛機在桃機附近進離場、但官方班表查無此班。門檻刻意保守，寧可少報；有疑似維修機、包機或轉降時會出現在這裡並附理由。</p>
      </div>`;
    return;
  }
  el.unusualList.innerHTML = visible.map(renderUnusualCard).join("");
}

async function ensureLiveriesDb() {
  if (state.liveriesDb) return state.liveriesDb;
  if (!state.liveriesPromise) {
    state.liveriesPromise = fetch("data/liveries.json")
      .then((res) => {
        if (!res.ok) throw new Error(`liveries.json HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        state.liveriesDb = json;
        return json;
      })
      .catch((err) => {
        state.liveriesPromise = null;
        throw err;
      });
  }
  return state.liveriesPromise;
}

function renderCatalog() {
  renderExpiringLiveries();
  if (!state.liveriesDb) {
    if (el.catalogNote) el.catalogNote.textContent = "正在載入完整彩繪機名單…";
    if (el.catalogMoreWrap) el.catalogMoreWrap.classList.add("hidden");
    el.catalogGrid.innerHTML = `
      <div class="empty-state">
        <div>${CAMERA_SVG}</div>
        <h3>正在載入完整彩繪機名單…</h3>
        <p>首屏採按需延遲載入以節省行動網路流量，請稍候片刻。</p>
      </div>
    `;
    ensureLiveriesDb()
      .then(() => {
        renderStatsAndHealth();
        renderCatalog();
      })
      .catch((err) => {
        el.catalogGrid.innerHTML = `
          <div class="empty-state">
            <div>${CAMERA_SVG}</div>
            <h3>名單載入失敗</h3>
            <p>${escapeHtml(err.message)}</p>
          </div>
        `;
      });
    return;
  }

  const list = (state.liveriesDb?.aircraft || []).filter((ac) => ac.status !== "removed" && ac.enabled !== false);
  const excludedCount = state.liveriesDb?.excluded_liveries?.length || 0;
  const verifiedInList = list.filter((ac) => ac.status === "active").length;
  const unverifiedInList = list.filter((ac) => ac.status === "unverified").length;
  const liveMap = new Map((state.liveData?.live_worldwide || []).map((a) => [a.reg.toUpperCase(), a]));
  const q = state.searchQuery.trim();

  const filtered = list.filter((ac) => {
    const reg = ac.reg.toUpperCase();
    if (state.catalogTier !== "ALL" && String(ac.tier ?? 1) !== state.catalogTier) return false;
    if (state.catalogKind !== "ALL" && (ac.kind || "theme") !== state.catalogKind) return false;
    if (state.catalogCat === "STARRED" && !state.stars.has(reg)) return false;
    if (state.catalogCat === "LIVE_ONLY" && !liveMap.has(reg)) return false;
    if (
      state.catalogCat !== "ALL" &&
      state.catalogCat !== "LIVE_ONLY" &&
      state.catalogCat !== "STARRED" &&
      ac.category !== state.catalogCat
    ) {
      return false;
    }
    const searchable = [
      ac.reg, ac.airline_iata, ac.airline_name, ac.airline_en, ac.aircraft,
      ac.livery_name, ac.livery_en, ac.category, ac.notes,
      KIND_LABELS[ac.kind || "theme"],
      ac.status === "unverified" ? "待核實" : (ac.tier ?? 1) === 2 ? "擴充名單 已核實" : "精選核實",
      ...(ac.tags || []),
    ].join(" ");
    return matchesSearch(searchable, q);
  });

  // 精選核實優先、飛行中優先，其餘依航空公司與機號
  filtered.sort((a, b) => {
    const ta = (a.tier ?? 1) - (b.tier ?? 1);
    if (ta) return ta;
    const la = liveMap.has(a.reg.toUpperCase()) ? 0 : 1;
    const lb = liveMap.has(b.reg.toUpperCase()) ? 0 : 1;
    if (la !== lb) return la - lb;
    return `${a.airline_name}${a.reg}`.localeCompare(`${b.airline_name}${b.reg}`, "zh-Hant");
  });

  const shown = filtered.slice(0, state.catalogLimit);
  if (el.catalogNote) {
    el.catalogNote.textContent =
      `顯示 ${shown.length} / ${filtered.length} 架（名單共 ${list.length} 架：已核實 ${verifiedInList} 架` +
      (unverifiedInList ? `、待核實 ${unverifiedInList} 架` : "") +
      `，另有 ${excludedCount} 架已移除／退役已排除）。`;
  }

  if (el.catalogMoreWrap && el.btnCatalogMore) {
    const remaining = filtered.length - shown.length;
    el.catalogMoreWrap.classList.toggle("hidden", remaining <= 0);
    if (remaining > 0) {
      el.btnCatalogMore.textContent = `載入更多彩繪機（剩餘 ${remaining} 架）`;
    }
  }

  if (filtered.length === 0) {
    el.catalogGrid.innerHTML = `
      <div class="empty-state">
        <div>${CAMERA_SVG}</div>
        <h3>查無符合條件的彩繪機</h3>
        <p>可嘗試搜尋「皮卡丘」、「大藍鯨」、「空山」、「Kitty」或機號如「B-18007」。已移除塗裝（如 B-18055 動物方城市 2）不會出現在名單中。</p>
      </div>
    `;
  } else {
    el.catalogGrid.innerHTML = shown.map((ac) => renderCatalogCard(ac, liveMap)).join("");
  }
}

function renderSpottingBrief() {
  const sp = state.liveData?.spotting;
  const now = new Date();
  const { sunriseMin, sunsetMin } = computeTaoyuanSunMinutes(now);
  const tpeNow = new Date(now.getTime() + 8 * 3600 * 1000);
  const curMin = tpeNow.getUTCHours() * 60 + tpeNow.getUTCMinutes();
  const isAfternoon = curMin >= 12 * 60;

  if (!sp) {
    el.spottingBrief.classList.add("hidden");
    return;
  }

  el.spottingBrief.classList.remove("hidden");
  const liveOps = sp.live_runway_ops;
  const hasLiveOps = Boolean(liveOps && liveOps.mode && liveOps.mode !== "insufficient" && liveOps.sample_count > 0);
  if (el.spotRunwayLabel) {
    el.spotRunwayLabel.textContent = hasLiveOps ? "實測使用跑道" : "預估使用跑道";
  }
  if (el.spotRunwayMode) {
    el.spotRunwayMode.classList.remove("hidden", "mode-est");
    if (hasLiveOps) {
      el.spotRunwayMode.textContent = liveOps.mode_label;
    } else {
      el.spotRunwayMode.textContent = "METAR 風向預估";
      el.spotRunwayMode.classList.add("mode-est");
    }
  }
  el.spotRunway.textContent = hasLiveOps && liveOps.display_runways
    ? liveOps.display_runways
    : `${sp.north_runway} / ${sp.south_runway}`;

  const windText =
    sp.wind_dir !== null
      ? `風向 ${String(sp.wind_dir).padStart(3, "0")}° · ${sp.wind_spd_kt} kt（${sp.active_flow === "05" ? "東北風" : "西南風"}）`
      : `風速 ${sp.wind_spd_kt} kt`;
  if (hasLiveOps && liveOps.counts) {
    const c = liveOps.counts;
    const obsParts = [];
    if (c.north_arr) obsParts.push(`${sp.north_runway} 降 ${c.north_arr}`);
    if (c.south_arr) obsParts.push(`${sp.south_runway} 降 ${c.south_arr}`);
    if (c.south_dep) obsParts.push(`${sp.south_runway} 起 ${c.south_dep}`);
    if (c.north_dep) obsParts.push(`${sp.north_runway} 起 ${c.north_dep}`);
    el.spotWind.textContent = `${windText}｜近${liveOps.window_minutes || 90}分實測：${obsParts.join(" · ")}`;
  } else {
    el.spotWind.textContent = windText;
  }

  el.spotSun.textContent = `日出 ${minToHHMM(sunriseMin)} · 日落 ${minToHHMM(sunsetMin)}`;
  el.spotLightTip.textContent = `黃金光 ${minToHHMM(sunsetMin - 85)}–${minToHHMM(sunsetMin + 10)}｜${
    isAfternoon ? "下午順光在北／西側" : "上午順光在南／東側"
  }`;

  el.spotWeather.textContent = `${sp.flt_cat} · 能見度 ${sp.visibility} · ${sp.temp_c ?? "--"}°C`;
  el.spotClouds.textContent = `雲況：${sp.clouds || "晴朗"}`;

  el.spotPlaces.textContent = isAfternoon ? sp.north_spots : sp.south_spots;
  el.spotMetarRaw.textContent = sp.raw_metar || "";
}


function nextVisibleEvent() {
  const events = (state.liveData?.events || [])
    .filter((ev) => !isEventCompleted(ev) && isVisibleEvent(ev))
    .sort((a, b) => (a.sort_epoch || 9e12) - (b.sort_epoch || 9e12));
  return events[0] || null;
}

function renderHero() {
  if (!el.heroNext) return;
  const ev = nextVisibleEvent();
  if (!ev) {
    el.heroNext.innerHTML = `
      <p class="hero-next-label">下一班彩繪機</p>
      <p class="hero-next-main">目前沒有即將到離場的彩繪機</p>
      <p class="hero-next-sub">可開啟下方「顯示近期已起降」或「顯示待核實名單」，或切至「明日預告」查看。</p>`;
    return;
  }
  const taxiing = isTaxiing(ev);
  const target = taxiing ? ev.gate_epoch : ev.actual_epoch || ev.estimated_epoch || ev.scheduled_epoch;
  const cd = taxiing
    ? { text: `已推出 ${formatTpeTime(ev.gate_epoch)} · 滑行中` }
    : formatCountdown(target, ev.direction, ev.actual_epoch);
  const isArr = ev.direction === "ARR";
  const route = isArr
    ? `${ev.remote_iata || "---"} ${ev.remote_city || ""} → TPE 桃園`
    : `TPE 桃園 → ${ev.remote_iata || "---"} ${ev.remote_city || ""}`;
  const gate = [ev.terminal ? `T${String(ev.terminal).replace(/^T/i, "")}` : "", ev.gate ? `Gate ${ev.gate}` : ""].filter(Boolean).join(" · ");
  const heroRwy = evaluateGateRunwaySpot(ev.gate, state.liveData?.spotting, ev.direction, target, ev.terminal);
  const heroStatus = statusBadgeFor({
    direction: ev.direction,
    completed: false,
    delayed: /延誤|delay/i.test(ev.status_text || ""),
    approaching: isArr && ev.live_adsb && !ev.live_adsb.on_ground,
    targetEpoch: ev.estimated_epoch || ev.scheduled_epoch,
    nowSec: Math.floor(Date.now() / 1000),
  });
  el.heroNext.innerHTML = `
    <p class="hero-next-label">${taxiing ? `滑行中 · 已推出 ${formatTpeTime(ev.gate_epoch)}` : `下一班彩繪機 · ${heroStatus ? heroStatus.label : isArr ? "抵達" : "出發"}`} ${escapeHtml(ev.flight_no || "")}</p>
    <p class="hero-next-main">${escapeHtml(ev.livery?.airline_name || ev.airline_name || "")} ${escapeHtml(ev.livery?.livery_name || "特別彩繪機")}
      <span class="hero-count mono" data-hero-epoch="${taxiing ? "" : target || ""}" data-hero-dir="${ev.direction}">${escapeHtml(cd.text)}</span></p>
    <p class="hero-next-sub mono">${escapeHtml(ev.reg || "TBD")} · ${escapeHtml(route)} · ${formatTpeDateShort(target)} ${formatTpeTime(target)} · ${escapeHtml(heroRwy.runwayHint)} · ${escapeHtml(gate || "登機門待公告")}</p>`;
}

function renderStatsAndHealth() {
  renderSpottingBrief();
  const summary = state.liveData?.summary || {};
  const health = state.liveData?.health || {};
  const events = state.liveData?.events || [];

  // 主時間軸預設只計精選核實（擴充名單待核實預設隱藏，開啟開關後才計入）
  const todayKey = tpeDateKey(Math.floor(Date.now() / 1000));
  const visible = events.filter((e) => !isEventCompleted(e) && isVisibleEvent(e) && eventDateKey(e) <= todayKey);
  const upcomingArr = visible.filter((e) => e.direction === "ARR").length;
  const upcomingDep = visible.filter((e) => e.direction === "DEP").length;

  el.statArr.textContent = upcomingArr;
  el.statDep.textContent = upcomingDep;
  const registryCounts = state.liveriesDb?.registry?.counts || {};
  const verified = summary.active_verified_count ?? registryCounts.active_verified ?? 0;
  const unverified = summary.unverified_count ?? registryCounts.unverified ?? 0;
  const tier1Count = summary.tier1_count ?? registryCounts.tier1 ?? 0;
  const tier2Verified = Math.max(0, verified - tier1Count);
  el.statRegistry.textContent = verified + unverified;
  if (el.statRegistryHint) {
    el.statRegistryHint.textContent = tier1Count
      ? `精選 ${tier1Count} · 擴充已核實 ${tier2Verified}${unverified ? ` · 待核實 ${unverified}` : ""} · 點擊查看`
      : `已核實 ${verified}${unverified ? ` · 待核實 ${unverified}` : ""} · 點擊查看`;
  }
  el.statLive.textContent = summary.live_adsb_count ?? 0;

  el.tabTimelineCount.textContent = upcomingArr + upcomingDep;
  if (el.tabTomorrowCount) el.tabTomorrowCount.textContent = tomorrowEvents().filter(isVisibleEvent).length;
  if (el.tabUnusualCount) el.tabUnusualCount.textContent = unusualEvents().length;
  el.tabCatalogCount.textContent = verified + unverified;
  renderHero();

  const srcParts = ["桃園官方班表", "ADS-B 雙網"];
  if (health.flightaware_snapshot?.present) srcParts.push("FlightAware 預派機號");
  if (String(health.schedule_source || "").includes("aerodatabox")) srcParts.push("AeroDataBox");
  if (String(health.schedule_source || "").includes("airlabs")) srcParts.push("AirLabs");
  const srcName = srcParts.join(" ＋ ");
  const scanned = summary.flights_scanned ?? 0;

  const fa = health.flightaware_snapshot;
  const faGenMs = fa?.generated_at ? Date.parse(fa.generated_at) : NaN;
  const faAgeHours = !Number.isNaN(faGenMs)
    ? Math.max(0, (Date.now() - faGenMs) / 3600000)
    : typeof fa?.age_minutes === "number"
      ? fa.age_minutes / 60
      : null;
  const faStale = Boolean(fa?.present && (fa.stale || (faAgeHours !== null && faAgeHours >= 6)));

  if (health.schedule_ok) {
    el.healthDot.className = faStale ? "status-dot dot-warn" : "status-dot dot-ok";
    const faText = fa?.present
      ? faStale
        ? `｜FlightAware 快照已逾 ${Math.floor(faAgeHours ?? 6)} 小時（${formatTpeFull(fa.generated_at)}），離場預告可能不完整`
        : `｜FlightAware 快照 ${formatTpeFull(fa.generated_at)}（命中 ${fa.matched_events} 班）`
      : "";
    el.healthText.textContent = `${faStale ? "預派快照偏舊" : "資料正常"}｜已比對桃機官方 ${scanned.toLocaleString()} 班（${srcName}）${faText}`;
  } else {
    el.healthDot.className = "status-dot dot-warn";
    el.healthText.textContent = `排班通道暫時降級（${health.used_cached_fallback ? "已保留前次快取" : "僅啟用 ADS-B 即時雷達"}）`;
  }

  el.updatedAt.textContent = `更新時間：${formatTpeFull(state.liveData?.updated_at_tpe || state.liveData?.updated_at_utc)} TWN`;
}

function tickClockAndCountdowns() {
  const now = new Date();
  if (el.clock) {
    el.clock.textContent = new Intl.DateTimeFormat("zh-TW", {
      timeZone: "Asia/Taipei",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(now);
  }
  if (el.utcClock) {
    el.utcClock.textContent = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
  }

  const heroCount = document.querySelector("[data-hero-epoch]");
  if (heroCount) {
    const epoch = Number(heroCount.dataset.heroEpoch || 0);
    if (epoch) heroCount.textContent = formatCountdown(epoch, heroCount.dataset.heroDir || "ARR", null).text;
  }

  document.querySelectorAll("#timeline-list .flight-card, #tomorrow-list .flight-card").forEach((card) => {
    const epoch = Number(card.dataset.epoch || 0);
    const dir = card.dataset.dir || "ARR";
    const actual = Number(card.dataset.actual || 0) || null;
    if (!epoch) return;
    const cd = formatCountdown(epoch, dir, actual);
    const bar = card.querySelector(".countdown-bar");
    const txt = card.querySelector(".countdown-text");
    if (bar && txt) {
      bar.className = `countdown-bar ${cd.cls}`;
      txt.textContent = cd.text;
    }
  });
}

async function loadAllData() {
  el.btnRefresh.classList.add("loading");
  const bust = `?t=${Date.now()}`;
  try {
    // 首屏僅抓取 tpe_live.json + photos_cache.json（省下 448 KB liveries.json 流量）；切至名單頁籤時按需載入並快取
    const fetchDataFile = async (name) => {
      try {
        const res = await fetch(`${DATA_BRANCH_BASE}${name}${bust}`);
        if (res.ok) return res;
      } catch { /* fall through to local fallback */ }
      return fetch(`data/${name}${bust}`);
    };
    const [liveRes, photoRes] = await Promise.all([
      fetchDataFile("tpe_live.json"),
      fetchDataFile("photos_cache.json").catch(() => null),
    ]);

    if (!liveRes.ok) throw new Error(`tpe_live.json HTTP ${liveRes.status}`);

    state.liveData = await liveRes.json();
    state.photosCache = photoRes && photoRes.ok ? await photoRes.json() : {};

    renderStatsAndHealth();
    renderTimeline();
    renderTomorrow();
    renderUnusual();
    renderExpiringLiveries();
    if (state.activeTab === "catalog" || state.liveriesDb) {
      renderCatalog();
    }
  } catch (err) {
    el.healthDot.className = "status-dot dot-warn";
    el.healthText.textContent = `資料讀取失敗：${err.message}`;
  } finally {
    el.btnRefresh.classList.remove("loading");
  }
}

function switchTab(target) {
  state.activeTab = target;
  document.querySelectorAll(".tab-btn").forEach((b) => {
    const active = b.dataset.tab === target;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  el.viewTimeline.classList.toggle("hidden", target !== "timeline");
  if (el.viewTomorrow) el.viewTomorrow.classList.toggle("hidden", target !== "tomorrow");
  if (el.viewUnusual) el.viewUnusual.classList.toggle("hidden", target !== "unusual");
  el.viewCatalog.classList.toggle("hidden", target !== "catalog");
  el.timelineFilters.classList.toggle("hidden", target === "catalog" || target === "unusual");
  el.catalogFilters.classList.toggle("hidden", target !== "catalog");
  if (target === "catalog") {
    renderCatalog();
  }
}

function syncPreferencePills() {
  document.querySelectorAll("[data-kind]").forEach((btn) => {
    const active = state.kindFilters.has(btn.dataset.kind);
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  const tier2Btn = document.getElementById("btn-tier2");
  if (tier2Btn) {
    tier2Btn.classList.toggle("active", state.showTier2);
    tier2Btn.setAttribute("aria-pressed", String(state.showTier2));
    tier2Btn.textContent = state.showTier2 ? "隱藏待核實名單" : "顯示待核實名單";
  }
  const completedBtn = document.getElementById("btn-completed");
  if (completedBtn) {
    completedBtn.classList.toggle("active", state.showCompleted);
    completedBtn.setAttribute("aria-pressed", String(state.showCompleted));
    completedBtn.textContent = state.showCompleted ? "隱藏近期已起降" : "顯示近期已起降";
  }
}

function bindEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // 頂部 4 張 KPI 統計卡點擊快速跳轉篩選
  document.querySelectorAll("[data-quick]").forEach((card) => {
    card.addEventListener("click", () => {
      const action = card.dataset.quick;
      if (action === "CATALOG") {
        state.catalogLimit = CATALOG_PAGE_SIZE;
        switchTab("catalog");
        el.viewCatalog.scrollIntoView({ behavior: "smooth", block: "start" });
      } else if (action === "LIVE_CATALOG") {
        state.catalogCat = "LIVE_ONLY";
        state.catalogLimit = CATALOG_PAGE_SIZE;
        document.querySelectorAll("[data-cat]").forEach((b) =>
          b.classList.toggle("active", b.dataset.cat === "LIVE_ONLY")
        );
        switchTab("catalog");
        el.viewCatalog.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        switchTab("timeline");
        state.dirFilter = action;
        document.querySelectorAll("[data-dir]").forEach((b) =>
          b.classList.toggle("active", b.dataset.dir === action)
        );
        renderTimeline();
        renderTomorrow();
        el.viewTimeline.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });

  document.querySelectorAll("[data-dir]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.dirFilter = btn.dataset.dir;
      document.querySelectorAll("[data-dir]").forEach((b) => b.classList.toggle("active", b === btn));
      renderTimeline();
      renderTomorrow();
    });
  });

  document.querySelectorAll("[data-airline]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.airlineFilter = btn.dataset.airline;
      document.querySelectorAll("[data-airline]").forEach((b) => b.classList.toggle("active", b === btn));
      renderTimeline();
      renderTomorrow();
    });
  });

  document.querySelectorAll("[data-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.kind;
      if (state.kindFilters.has(kind)) state.kindFilters.delete(kind);
      else state.kindFilters.add(kind);
      savePrefs();
      syncPreferencePills();
      renderTimeline();
      renderTomorrow();
      renderStatsAndHealth();
    });
  });

  const tier2Btn = document.getElementById("btn-tier2");
  if (tier2Btn) {
    tier2Btn.addEventListener("click", () => {
      state.showTier2 = !state.showTier2;
      savePrefs();
      syncPreferencePills();
      renderTimeline();
      renderTomorrow();
      renderStatsAndHealth();
    });
  }

  const completedBtn = document.getElementById("btn-completed");
  if (completedBtn) {
    completedBtn.addEventListener("click", () => {
      state.showCompleted = !state.showCompleted;
      savePrefs();
      syncPreferencePills();
      renderTimeline();
    });
  }

  document.querySelectorAll("[data-tier]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.catalogTier = btn.dataset.tier;
      state.catalogLimit = CATALOG_PAGE_SIZE;
      document.querySelectorAll("[data-tier]").forEach((b) => b.classList.toggle("active", b === btn));
      renderCatalog();
    });
  });

  document.querySelectorAll("[data-cat-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.catalogKind = btn.dataset.catKind;
      state.catalogLimit = CATALOG_PAGE_SIZE;
      document.querySelectorAll("[data-cat-kind]").forEach((b) => b.classList.toggle("active", b === btn));
      renderCatalog();
    });
  });

  document.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.catalogCat = btn.dataset.cat;
      state.catalogLimit = CATALOG_PAGE_SIZE;
      document.querySelectorAll("[data-cat]").forEach((b) => b.classList.toggle("active", b === btn));
      renderCatalog();
    });
  });

  if (el.btnCatalogMore) {
    el.btnCatalogMore.addEventListener("click", () => {
      state.catalogLimit += CATALOG_PAGE_SIZE;
      renderCatalog();
    });
  }

  el.searchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    state.catalogLimit = CATALOG_PAGE_SIZE;
    renderTimeline();
    renderTomorrow();
    renderUnusual();
    if (state.activeTab === "catalog" || state.liveriesDb) {
      renderCatalog();
    }
  });

  el.btnRefresh.addEventListener("click", () => loadAllData());

  // 收藏／必拍星號 & 加入行事曆 (.ics) 點擊（事件代理）
  document.addEventListener("click", (e) => {
    const icsBtn = e.target.closest("[data-ics]");
    if (icsBtn) {
      e.preventDefault();
      const ev = renderedEventsById.get(icsBtn.dataset.ics);
      if (ev) downloadEventIcs(ev);
      return;
    }
    const starBtn = e.target.closest("[data-star]");
    if (!starBtn) return;
    e.preventDefault();
    const reg = starBtn.dataset.star.toUpperCase();
    if (state.stars.has(reg)) {
      state.stars.delete(reg);
    } else {
      state.stars.add(reg);
    }
    saveStars(state.stars);
    renderTimeline();
    renderTomorrow();
    renderExpiringLiveries();
    if (state.activeTab === "catalog" || state.liveriesDb) {
      renderCatalog();
    }
  });
}

// 註冊 PWA Service Worker 並於新版啟用時自動無縫更新
if ("serviceWorker" in navigator) {
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("sw.js")
      .then((reg) => reg.update())
      .catch(() => {});
  });
}

bindEvents();
syncPreferencePills();
if (location.hash === "#tomorrow") switchTab("tomorrow");
else if (location.hash === "#unusual") switchTab("unusual");
else if (location.hash === "#catalog") switchTab("catalog");
loadAllData();
// 頁面開著時每 5 分鐘重抓資料，避免滑行中等狀態過期太久（背景分頁不抓）
setInterval(() => { if (!document.hidden) loadAllData(); }, 5 * 60 * 1000);
tickClockAndCountdowns();
setInterval(tickClockAndCountdowns, 1000);

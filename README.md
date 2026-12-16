# 桃園機場彩繪機儀表板（TPE Livery Radar）

專為桃園國際機場（`TPE / RCTP`）航空迷打造的彩繪機拍機儀表板：下一班彩繪機倒數、即將抵達／出發時間軸、分層名單搜尋，支援 PWA 加到手機主畫面。

🌐 **線上版**：https://hsienstyle.github.io/tpe-livery-radar/

> 合併版（Muse 儀表板 × 本站）：淺色 Muse 設計系統、分層名單、FlightAware 預派機號快照、`main` / `data` 雙分支架構。

## 系統架構（`main` / `data` 雙分支）

本專案採 **零伺服器成本** 的靜態雙分支架構：程式碼與彩繪機名單留在 `main` 分支（由 GitHub Pages 託管），每 20 分鐘自動產生的即時班表與快照則透過 `scripts/publish_data.mjs` 以 **orphan 單一 commit 覆寫** 發布到獨立的 `data` 分支，徹底避免自動 commit 洗版 `main`、與開發推送互撞，或觸發無謂的 Pages 重建。

```mermaid
flowchart TB
  subgraph L1["1. 外部資料來源"]
    FIDS["桃園機場官方 FIDS (客貨運 4,100+ 班)"]
    ADSB["雙網免費 ADS-B (adsb.lol + adsb.fi)"]
    METAR["NOAA RCTP METAR 即時天氣風向"]
    PHOTOS["Planespotters.net 實拍機照 API"]
    FA["FlightAware 預派機號 (Muse 排程 CLI)"]
    OPT["選配 API (AeroDataBox 4h 節流 / AirLabs)"]
  end

  subgraph L2["2. 雲端採集、融合與發布引擎 (GitHub Actions 每 20 分鐘)"]
    FETCH["scripts/fetch_tpe_liveries.mjs (多來源融合 / 雙向原機折返推算 / 防誤判去重)"]
    SNAP["scripts/make_flightaware_snapshot.mjs (比對名單並排除已移除塗裝)"]
    PUB["scripts/publish_data.mjs (時間戳較新優先 + 照片聯集合併)"]
    TEST["scripts/verify.mjs (22 項單元與迴歸測試)"]
  end

  subgraph L3["3. GitHub 雙分支靜態儲存層"]
    DATA_BR["data 分支 (orphan 單一 commit 覆寫): tpe_live.json / flightaware_snapshot.json / photos_cache.json"]
    MAIN_BR["main 分支 (GitHub Pages): index.html / assets/* / scripts/* / data/liveries.json"]
  end

  subgraph L4["4. 前端 iOS PWA (hsienstyle.github.io/tpe-livery-radar)"]
    UI["首屏直讀 raw.githubusercontent.com/.../data (失敗自動降級 main)"]
    LAZY["切至彩繪機名單時按需延遲載入 liveries.json (省約 80% 首屏流量)"]
  end

  FIDS --> FETCH
  ADSB --> FETCH
  METAR --> FETCH
  PHOTOS --> FETCH
  OPT -.-> FETCH
  FA --> SNAP

  DATA_BR -. "執行前還原既有快照" .-> FETCH
  FETCH --> PUB
  SNAP -- "--only flightaware_snapshot.json" --> PUB
  PUB -- "force push 單一 commit (零洗版 main)" --> DATA_BR
  TEST -. "驗證名單 / 防誤判 / 發布邏輯" .-> FETCH

  DATA_BR -- "raw.githubusercontent.com/data" --> UI
  MAIN_BR -- "GitHub Pages 託管 + 遷移期 fallback" --> UI
  MAIN_BR -- "按需延遲載入" --> LAZY
  UI --> LAZY
```

### `main` 與 `data` 分支分工

| 分支 | 存放內容 | 更新方式與頻率 | 前端讀取路徑 |
| :--- | :--- | :--- | :--- |
| **`main`** | 網站程式碼（`index.html`、`assets/`、`sw.js`）、採集腳本（`scripts/`）、分層名單（`data/liveries.json`，482 追蹤＋17 排除） | 僅在改版、修 Bug 或更新名單時手動提交；自動部署至 GitHub Pages | `https://hsienstyle.github.io/tpe-livery-radar/`（名單頁籤按需載入） |
| **`data`** | 自動產生的即時快照：`tpe_live.json`、`flightaware_snapshot.json`、`photos_cache.json` | GitHub Actions 每 20 分鐘與 Muse 排程透過 `publish_data.mjs` 以 **orphan 單一 commit 覆寫**（保留較新時間戳＋照片聯集，CI 完成後自動還原 `main` 工作區避免回寫） | `https://raw.githubusercontent.com/hsienstyle/tpe-livery-radar/data/<file>`（讀取失敗時自動降級回 `main` 同名 fallback） |

### 核心品質與防誤判護欄
- **禁止過境盲猜抵達**：僅列出命中桃機官方 FIDS、FlightAware／外部預排、原機折返推算，或真正停在桃機地面開機（`at_tpe_ground`）之彩繪機，杜絕高空過境或飛往他場航班誤列。
- **嚴格 ADS-B 遙測掛載**：比對呼號與時間窗口，避免今日空中訊號誤掛到明日預排班次。
- **雙向原機折返推算**：台籍彩繪機亞洲線去程自動配對回程抵達（`ARR`），外籍彩繪機抵達桃機自動配對原機離場（`DEP`）；若有確認來源即自動升級覆蓋並優先採用官方登機門。
- **排除清單墓碑保護**：已移除塗裝或退役機（`excluded_liveries`）於抓取與快照產生階段全面過濾，防止限時彩繪重新出現。

## 資料來源（多來源合併去重）

1. **桃園機場官方客貨運 FIDS**（`a_flight_v4.txt` + `af_flight_v4.txt`）：官方航廈、登機門、行李轉盤、表定／預計時間，GitHub Actions 每 20 分鐘更新。
2. **雙網 ADS-B**（`api.adsb.lol` + `opendata.adsb.fi`）：精選核實機隊即時呼號、高度、距桃機距離，與官方班表串接。
3. **原機折返預告**：台籍航空彩繪機執飛亞洲短中程去程時，自動配對官方回程，提前預告返抵時間與登機門（例如空山銀 JX800 → JX801）。
4. **FlightAware 預派機號快照**（`data/flightaware_snapshot.json`，可選）：提前取得尚未起飛班次的預派註冊編號，與官方班表／ADS-B／折返預告依「航班號＋方向＋台北日期」去重合併，官方登機門優先，每班標示來源徽章（預派機號 FlightAware／官方班表／ADS-B／折返預告）。
5. **NOAA RCTP METAR**：風向預判 05／23 跑道、能見度、日出日落黃金光與卡位建議；每張卡片另有拍攝光線徽章。
6. **Planespotters.net 照片快取**：精選機隊與實際命中班次的實拍照片與攝影師署名。

### FlightAware 快照如何更新

GitHub Actions 本身**無法**呼叫 Muse 的 FlightAware connector，因此快照有兩種更新方式：

- **Muse 排程**（核准後設定）：定期用 FlightAware CLI 抓 RCTP scheduled arrivals/departures，執行 `node scripts/make_flightaware_snapshot.mjs` 比對名單產生快照，再以 `node scripts/publish_data.mjs --only flightaware_snapshot.json` 發布到 `data` 分支並觸發 Actions 合併產出 `tpe_live.json`。
- **AeroDataBox / AirLabs API key**（既有支援）：在 repo Secrets 設定 `AERODATABOX_API_KEY` 或 `AIRLABS_API_KEY`，Actions 直接取得預派機號，不需快照。

快照檔案不存在時，抓取腳本會自動跳過，其餘功能不受影響。Repo 內不存放任何 API key 或 secret。

### 自動資料分支（data）

自動產生的 `tpe_live.json`、`flightaware_snapshot.json`、`photos_cache.json` 存於 `data` 分支（orphan 單一 commit，每次由 `scripts/publish_data.mjs` 覆蓋），不再 commit `main`，避免自動 commit 洗版。`main` 只留程式碼與 `data/liveries.json` 名單；`main` 內的 `data/tpe_live.json` 等同名檔案僅作遷移期 fallback（前端讀不到 data 分支時使用，內容不再更新）。前端資料 URL：`https://raw.githubusercontent.com/hsienstyle/tpe-livery-radar/data/tpe_live.json`。

## 分層名單（`data/liveries.json`）

- **Tier 1 精選核實**：人工精選並查證現役，含中文名、備註、查證來源（`source_url`）與最後核實日期（`last_verified`）。
- **Tier 2 擴充名單**：2026-12-16 已全面逐架核實 455 架（AirportWebcams Special Liveries 資料庫 2026-12-01 更新＋2026 年照片／航班／機隊狀態交叉查核）：443 架確認現役升為 `active` 並附來源與核實日期，主時間軸預設顯示；10 架長期封存／轉籍移入排除清單；2 架證據衝突維持 `unverified`，主時間軸預設隱藏，開啟「顯示待核實名單」才會出現。
- **種類 kind**：`theme` 主題彩繪／`alliance` 聯盟塗裝／`sticker` 小貼紙，可個別開關，預設全部顯示並清楚標示。
- **狀態 status**：`active` 現役核實／`unverified` 待核實／`removed` 塗裝已移除或飛機退役。`removed` 條目保留為停用紀錄並列入 `excluded_liveries`（機號、塗裝、移除日期、原因、來源），抓取與快照比對會自動排除，避免限時塗裝被重新加入。例如華航 B-18055《動物方城市 2》塗裝已於 2026 年 6 月移除、長榮 B-16331 酷企鵝郊遊機已退役，皆不再出現。

## 功能

- 下一班彩繪機倒數 hero、抵達／出發／名單／空中 ADS-B 統計卡
- **明日預告**頁籤：明日（台北）彩繪機到離場依上午／下午／晚上分組，每班標示信心等級——已公布機號／折返推估（附推估依據）／機號待公布，推估不呈現為已確認
- 方向（全部／抵達／起飛／我的必拍／飛行中）、塗裝種類、航空公司篩選
- 名單搜尋與分層／種類／分類篩選（精選優先，單次渲染上限避免手機負擔）
- 每張卡片：航線、表定／預計時間、航廈登機門、倒數、光線與跑道卡位建議、來源與核實資訊、FR24／ADS-B 連結、我的必拍收藏（localStorage）

## 本機開發與測試

```bash
# 單元測試（名單 schema、排除邏輯、快照轉換、去重合併、FIDS/ADS-B/折返/METAR）
node scripts/verify.mjs

# 抓取最新官方班表、ADS-B、METAR、照片並合併 FlightAware 快照
node scripts/fetch_tpe_liveries.mjs

# 產生 FlightAware 預派機號快照（需先用 FlightAware CLI 抓 arrivals/departures JSON）
node scripts/make_flightaware_snapshot.mjs --arrivals /tmp/fa_arr.json --departures /tmp/fa_dep.json

# 本機預覽
python3 -m http.server 8000
```

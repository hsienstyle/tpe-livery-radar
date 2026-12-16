# ✈️ 桃園機場彩繪機預告雷達（TPE Livery Radar）

零月費、24/7 雲端自動更新的桃園國際機場（`TPE / RCTP`）彩繪機預告網頁（支援 iOS PWA 加到手機主畫面）。

## 核心特色
1. **全球 `Livery` 關鍵字全自動偵測**：掃描桃園機場即將抵達（ARR）與出發（DEP）航班時，自動擷取營運商／塗裝欄位中的 `Livery` 標記（例如 `STARLUX (AIRSORAYAMA GOLD LIVERY)`），就連外籍臨時突襲或剛出廠交機的新彩繪機也不漏接。
2. **38 架桃機明星彩繪機中文圖鑑強化**：涵蓋星宇空山金／空山銀、華航皮卡丘 CI / CI2 / 帝雉 / 藍鵲 / Airbus 碳纖、長榮三麗鷗全家族、全日空寶可夢綠 / 皮卡丘 / 伊布 / R2-D2、酷航皮卡丘、阿聯酋彩繪 A380、荷航橘色榮耀等。
3. **零月費混合雙通道**：
   - **排班預告層**：預設使用免 Key 公開場站排班，並預留 **AeroDataBox (RapidAPI)** 與 **AirLabs** 免費額度插槽（於 GitHub Secrets 設定 `AERODATABOX_API_KEY` 或 `AIRLABS_API_KEY` 即自動啟用，免改程式碼）。
   - **即時 ADS-B 雷達層**：整合免 Key 的 `airplanes.live` v2 API，顯示飛行高度、地速與距離桃園機場公里數。
   - **實拍照片快取**：自動由 `Planespotters.net` 公開 API 增量快取實拍美照與攝影師署名。

## 本機執行與驗證
```bash
# 執行自動化單元測試與資料完整性驗證
node scripts/verify.mjs

# 抓取最新桃機彩繪機預告與即時 ADS-B 快照
node scripts/fetch_tpe_liveries.mjs
```

## 選配：升級官方穩定排班 API（免費額度）
若希望在公開排班限流時自動切換至官方穩定通道，可至 GitHub Repo 的 **Settings → Secrets and variables → Actions** 新增任一 Secret：
- `AERODATABOX_API_KEY`（RapidAPI AeroDataBox 免費額度）
- `AIRLABS_API_KEY`（AirLabs 免費額度）

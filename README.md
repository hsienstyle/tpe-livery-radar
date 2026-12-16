# ✈️ 桃園機場彩繪機24（TPE Livery Radar）

專為桃園國際機場（`TPE / RCTP`）航空迷打造的 **零月費、24/7 雲端自動更新** 彩繪機拍機雷達（Flightradar24 視覺風格，支援 iOS PWA 加到手機主畫面）。

🌐 **線上立即使用**：https://hsienstyle.github.io/tpe-livery-radar/

## 核心特色（v10 Plane Spotting 專業版）
1. **桃園官方班表 × 雙網 ADS-B 永久融合（100% 免 API Key）**：
   - 桃園機場官方客貨運 FIDS（`a_flight_v4.txt` + `af_flight_v4.txt`，涵蓋 4,100+ 班次官方航廈、登機門、表定／預計時間）。
   - 並行融合 **`api.adsb.lol`** ＋ **`opendata.adsb.fi`**（補足台灣／琉球／日本太平洋航段覆蓋），取最新訊號與座標。
2. **🔄 原機折返智慧預告引擎（Turnaround Prediction）**：
   - 偵測台籍航空（華航 / 長榮 / 星宇 / 虎航）彩繪機執飛亞洲短中程去程後，自動匹配桃機官方配對回程，提前 **5～10 小時**預告返抵桃園時間與登機門。
3. **📸 桃機即時拍機戰情條（NOAA `RCTP` METAR）**：
   - 自動依即時風向預判 **`05L/05R`（東北風）** 或 **`23R/23L`（西南風）** 跑道，顯示能見度、氣溫、桃園今日日出日落與黃金光線時段。
   - 每張待拍卡片自動計算 **拍攝光線徽章**（`🌅 清晨斜光` / `☀️ 白天好拍` / `🌇 黃金夕陽光` / `🌙 夜間拍機`）與依登機門推估之跑道側及觀景台建議。
4. **Flightradar24 風格 ＋ 零干擾待拍視野**：
   - 霧面炭黑 × 琥珀黃 `#F4B800` × 純白航班資料表、`TWN | UTC` 雙時鐘。
   - 主時間軸自動隱藏已離場／已落地班次；支援 **`⭐ 我的必拍`** 本機收藏與一鍵直開 **FR24 Live Map**／**ADS-B 地圖**。
   - 24 架 2026 年底核實現役彩繪機，照片由 `Planespotters.net` 增量快取並完整署名。

## 本機開發與測試
```bash
# 執行 10 項自動化單元測試
node scripts/verify.mjs

# 抓取最新桃機班表、雙網 ADS-B、RCTP METAR 與機照快取
node scripts/fetch_tpe_liveries.mjs
```

## 選配：升級 24 小時前預派機號 ＋ 全球 `Livery` 自動發現
至 GitHub Repo 的 **Settings → Secrets and variables → Actions** 填入任一免費額度 Key（免改程式碼自動啟用）：
- `AERODATABOX_API_KEY`（RapidAPI AeroDataBox）
- `AIRLABS_API_KEY`（AirLabs Schedules）

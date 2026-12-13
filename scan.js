/* ══════════════════════════════════════════════════════════════════════
   scan.js — 條件篩選器（v110）
   ──────────────────────────────────────────────────────────────────
   ★ 定位（v195）：依有全市場回測的中期因子排序——回答「這些股票裡，哪幾檔屬於歷史上之後3個月表現較好／較差的那一組」。
     是分組的歷史平均，不是個股預測；短線型態（勢能、主力意圖等）回測都沒有方向優勢，不進排序。最後決定與下單仍然是你。
   ──────────────────────────────────────────────────────────────────
   運作方式：後端 action=scan 批次取K線（20檔/批）→ 前端逐檔跑既有引擎
   （盤勢、中期因子、量價狀態、量價事件）→ 依中期分組的歷史超額排序。
   所有引擎都是純前端計算，掃描不需要額外的籌碼API（太重且T+1）。
   ⚠️ 排序值是「該組歷史平均」，不是此股的預測。
   ══════════════════════════════════════════════════════════════════════ */
/* v163 檔案版本宣告：讓前端能查出「站上哪個檔案沒更新到」。
   改這個檔時一併把數字改成當版；config.js 的 FILE_VERS 必須同步（自我檢查會擋）。 */
try { (window.SR_FV = window.SR_FV || {})['scan.js'] = 232; } catch (e) {}

/* v115修：前端原送15檔/批，但 Code.gs（GAS後端）上限只取前10檔——
   使用GAS的人每批會默默遺失5檔（不成功也不算失敗，直接消失，總數對不上）。
   統一降為10檔，同時相容 worker.js(上限20) 與 Code.gs(上限10)。
   代價是批次數增加，但正確性優先。 */
const SCAN_BATCH = 10;          // 兩種後端的共同安全值

/* ── 內建掃描池（v111，v166起降為「備援」）─────────────────────────────
   v166：主要來源已改為動態池（見 fetchDynamicPool）——後端每次掃描前抓
   上市＋上櫃當日全市場成交行情，依成交金額取前N名。這解決了靜態清單
   必然過時的問題（成分股調整、下市、合併、新上市）。
   本清單保留為 API 失敗時的備援，而且用到它時畫面會明講「這次用的是
   內建備援清單（可能已過時）」——不讓它變成另一種靜默降級。
   ⚠️ 這是「候選池」不是「推薦清單」——池子只決定掃描範圍，篩選仍由
      條件引擎逐檔判定。
   ──────────────────────────────────────────────────────────────── */
const TW_POOL = [
  // 半導體/電子權值
  '2330','2454','2303','2308','2317','2382','2357','2377','2379','2408','2409','2412','3034','3037','3231','3711','2474','2376','3008','2327','2385','6669','3661','3443','5269','6415','8069','3529','4938','2356','2324','2347','3045','2345','6285','2049','1590','2360','3702','2301',
  // 金融
  '2881','2882','2883','2884','2885','2886','2887','2890','2891','2892','2880','2801','2809','2812','2834','5871','5880','2889',
  // 傳產/塑化/鋼鐵/水泥
  '1301','1303','1326','1216','1101','1102','2002','2027','2015','1605','1802','1717','9945',
  // 航運/觀光/生技
  '2603','2609','2615','2610','2618','2606','5608','2727','2707','1707','1789','4162','6446','4174','1737',
  // 中小型熱門/題材
  '2313','3481','6116','6505','6508','2498','2337','2344','2451','3260','6182','8046','1519','2367','3005','6206','3583','8299','3105','5347','6239','2383','2371','2352','2353'
].filter(c => /^\d{4}$/.test(c));

let _scanAbort = false;

/* 單檔條件評估：回傳通過的條件與未通過的原因（dir: -1做空 / 1做多）*/

/* ── 前置流動性/炒作門檻（v112）─────────────────────────────────────────
   在跑完整條件引擎「之前」先擋掉不該碰的標的，理由都是實務而非理論：
     ① 日均成交額門檻：流動性不足＝借券借不到、下單推動價格、停損時滑價
        吃掉利潤。做空尤其致命（借不到券根本做不了）。台股18檔實測：
        台灣50/中型100成分股日均成交額 7.7~931億，1億門檻不會誤殺熱門股，
        但能擋掉自行貼入的冷門股。
     ② 炒作偵測：近20日漲幅過大＋單日爆量＝短線資金炒作，波動不可預測、
        軋空風險最高。這類標的無論多空都不適合紀律交易。
     ③ 波動下限：ATR%過低＝沒有波動就沒有價差空間，2-10日週期做不出來。
   ⚠️ 與 Amihud 不衝突：Amihud 是「該股相對自身歷史」的流動性百分位，
      此處是「跨股絕對門檻」，兩者互補（前者看變化、後者看夠不夠大）。
   ──────────────────────────────────────────────────────────────── */
const SCAN_MIN_TURNOVER = 1e8;   // 日均成交額下限：1億台幣（美股以美元計，門檻另計）
function prefilterStock(D) {
  try {
    const c = D.rawCloses || D.closes, h = D.rawHighs || D.highs, l = D.rawLows || D.lows, v = D.volumes;
    const n = c.length;
    if (n < 60) return { pass: false, why: '資料不足60日' };
    // ① 日均成交額（近20日）
    let amt = 0;
    for (let i = n - 20; i < n; i++) amt += c[i] * v[i];
    amt /= 20;
    const minAmt = D.currency === 'TWD' ? SCAN_MIN_TURNOVER : 1e7;   // 美股門檻 1000萬美元
    if (amt < minAmt) return { pass: false, why: `日均成交額 ${(amt / 1e8).toFixed(2)}億${D.currency === 'TWD' ? '' : '美元'}，低於門檻（流動性不足：借券難、滑價大）`, amt };
    // ② 炒作偵測：20日漲幅>40% 且 近5日有單日量>20日均量4倍
    const chg20 = (c[n - 1] - c[n - 21]) / c[n - 21] * 100;
    const vol20 = v.slice(n - 21, n - 1).reduce((a, b) => a + b, 0) / 20;
    const maxV5 = Math.max(...v.slice(n - 5));
    if (chg20 > 40 && vol20 > 0 && maxV5 > vol20 * 4) return { pass: false, why: `20日漲${chg20.toFixed(0)}%＋單日爆量${(maxV5 / vol20).toFixed(1)}倍＝疑似短線炒作（波動不可測、軋空風險高）`, amt };
    // ③ 波動下限：ATR% < 1.2% 代表幾乎不動，短線做不出價差
    let atr = 0;
    for (let k = n - 14; k < n; k++) atr += Math.max(h[k] - l[k], Math.abs(h[k] - c[k - 1]), Math.abs(l[k] - c[k - 1]));
    atr /= 14;
    const atrPct = atr / c[n - 1] * 100;
    if (atrPct < 1.2) return { pass: false, why: `ATR僅 ${atrPct.toFixed(2)}%（波動過低，2-10日週期做不出價差）`, amt };
    return { pass: true, amt, atrPct, chg20 };
  } catch (e) { return { pass: false, why: '前置檢查失敗' }; }
}

/* v195 只用有回測的條件：中期因子（查過情報面的股票用四因子合成，否則只用52週高點）該組之後3個月的歷史超額排序；
   量價狀態、量價事件、高波動放空列為逆風（v218 高波動放空由禁止改提醒，不再排到最後）。原本的尾端、Amihud、急跌階段、此股突破率、勢能都沒有回測，移出掃描（個股頁卡片仍在） */
function evalScanConditions(D, dir) {
  const pass = [], fail = [], info = [];
  let regime = null, ex = null;
  try { regime = computeRegime(D); } catch (e) {}
  if (regime && regime.regime === '高波動危險' && dir === -1 && D.currency === 'TWD') fail.push('高波動危險態（全市場19年實測放空每筆−1.70%，大部分是大盤時機；要放空部位減半）');
  const mid = midFactors(D);
  if (mid && !mid.why) {
    const k = mid.comp != null ? 'comp' : 'hi52', q = midQ(mid[k], MID_EV[k].cut); ex = MID_EV[k].ex[q];
    (k === 'comp' && (q === 4 || q === 0) ? (ex * dir > 0 ? pass : fail) : info).push(   // 中間三組超額接近 0；只有 52 週高點一項時與個股頁一致（待定），只列出不算順逆風
      `${k === 'comp' ? '中期四因子合成' : `距52週高點 ${((mid.hi52 - 1) * 100).toFixed(1)}%（月營收未載入，只看這一項）`}：第 ${q + 1}／5 組，該組之後3個月平均超額 ${ex > 0 ? '+' : ''}${ex}%`);
  } else info.push(mid ? `中期因子不計算：${mid.why}` : '美股沒有中期因子回測');
  try { const pv = pvSummary(D); if (pv && (pv.side === 1 || dir === 1)) (pv.side === dir ? pass : fail).push(`量價狀態${pv.txt}`); } catch (e) {}
  try { const ve = volEvent(D); if (ve && dir === 1) fail.push(VOL_EV[ve]); } catch (e) {}
  return { pass, fail, info, ex, score: ex == null ? -50 : ex * dir };
}

/* 掃描主流程：分批取K線 → 逐檔評估 → 排序顯示 */

/* v114 主入口：選方向就直接掃內建池，使用者完全不必碰代碼。
   （舊的 runScan 保留給「進階：自訂清單」使用，兩者共用同一套掃描核心） */
/* ── v165 死代碼自動略過 ────────────────────────────────────────────────
   內建池是靜態清單，下市／合併／改代碼一定會發生（1704、2888 都已手動移除過）。
   每次都要人工來修不切實際，所以改成：某檔「連續兩次掃描都查無K線」就記起來，
   之後自動略過並在結果上方明講略過了哪幾檔，附一鍵復原。
   ⚠️ 為什麼要連續兩次：Yahoo 偶發限流也會回查無K線，一次就除名會誤殺活股。
   ⚠️ 只有「查無K線」算數；「不足60日」是真的資料不夠，不是死代碼，不列入。 */
const DEAD_KEY = 'sr_dead_codes';
function loadDead() { try { return JSON.parse(localStorage.getItem(DEAD_KEY) || '{}'); } catch (e) { return {}; } }
function saveDead(m) { try { localStorage.setItem(DEAD_KEY, JSON.stringify(m)); } catch (e) {} }
function resetDead() { try { localStorage.removeItem(DEAD_KEY); } catch (e) {} const b = document.getElementById('scan-result'); if (b) b.innerHTML = '<div style="font-size:12px;color:var(--muted)">已復原被略過的代碼，請重新掃描。</div>'; }

/* ── v166 動態掃描池 ───────────────────────────────────────────────────
   使用者問的是「內建池的檔數能不能浮動，系統自己抓台灣50及中型股來跑分數」。
   做法：後端 action=pool 抓上市(STOCK_DAY_ALL)＋上櫃(tpex_mainboard_daily_close_quotes)
   當日全市場行情，依「當日成交金額」排序取前N名。
   ⚠️ 為什麼用成交金額排序，而不是真的去抓台灣50/中型100成分股：
      官方沒有免費的成分股清單API（成分只在PDF/付費源），而池子存在的理由
      本來就是流動性（借得到券、滑價小）——成交金額是直接量測這件事，
      而且永遠不會過期。台灣50與中型100的成分股本來就會落在成交金額前段。
   ⚠️ 單日成交金額只是「候選產生器」。真正的流動性門檻仍是前置的20日均額≥1億，
      所以某天爆量的冷門股進得了候選、過不了門檻——不會因此放寬標準。
   ⚠️ 失敗一定要吵：回 null，由呼叫端改用 TW_POOL 並在結果上方紅字說明。 */
let _poolNote = '';      // 這次掃描的池子來源說明（渲染在結果上方）
let _autoPool = false;   // 這次的代碼是系統產生的→不要寫進「使用者自訂清單」

function poolN() {
  const s = document.getElementById('scan-pool-n');
  const n = parseInt((s && s.value) || '150', 10);
  return (n >= 20 && n <= 300) ? n : 150;
}

async function fetchDynamicPool(n) {
  const r = await fetchT(`${GAS_URL}?action=pool&n=${n}`, {}, 30000);
  if (!r.ok) throw new Error(`後端 HTTP ${r.status}${r.status === 404 ? '（找不到端點——後端未部署或網址錯誤）' : ''}`);
  const txt = await r.text();
  let j;
  try { j = JSON.parse(txt); }
  catch (pe) { throw new Error(`後端回傳的不是 JSON（開頭：${txt.slice(0, 40).replace(/</g, '&lt;')}…）——多半是後端尚未部署 v166 的 pool 端點`); }
  if (!j.ok) throw new Error(j.error || '後端錯誤');
  if (!Array.isArray(j.codes) || !j.codes.length) throw new Error('後端無 codes 欄位——後端（worker.js / Code.gs）尚未更新到含 pool 端點的版本，請重新部署');
  return j;
}

/* ⚠️ 同一時間只能跑一輪掃描。v166 把抓池子的網路請求放在鎖住之前，那幾秒內再按一次就會同時跑兩輪，
   兩輪共用 _poolNote 與同一個結果區，先跑完的會配到另一輪的池子說明。
   v183：原本只鎖「找做空／找做多」，「用此清單掃描」沒鎖——自動池抓取中按它、或手動掃描中按找做多，
   照樣兩輪同時跑。三顆按鈕共用同一把鎖 */
let _scanBusy = false;
async function scanLock(fn) {
  if (_scanBusy) return;   // 已經在跑了，忽略重複點擊
  _scanBusy = true;
  const btns = ['scan-short', 'scan-long', 'scan-run'].map(id => document.getElementById(id)).filter(Boolean);
  btns.forEach(b => { b.disabled = true; });
  try { await fn(); } finally { _scanBusy = false; btns.forEach(b => { b.disabled = false; }); }
}
function runScanAuto(dirStr) { return scanLock(() => runScanAutoInner(dirStr)); }
function runScan() { return scanLock(runScanInner); }

async function runScanAutoInner(dirStr) {
  const ta = document.getElementById('scan-codes');
  const dead = loadDead();
  const sel = document.getElementById('scan-dir');
  if (sel) sel.value = dirStr;                    // 同步方向
  const box = document.getElementById('scan-result');
  const n = poolN();
  let pool = null;
  _poolNote = '';
  if (box) box.innerHTML = '<div style="font-size:12px;color:var(--muted)">正在抓取今日全市場成交排行，組成掃描池…</div>';
  try {
    const p = await fetchDynamicPool(n);
    pool = p.codes.filter(c => !(dead[c] >= 2));
    /* 新鮮度：dataDate 是交易所當日行情日期。比今天舊很多代表連假或來源沒更新，
       這會直接影響「前N名」的組成，所以要講出來而不是默默用舊排行。 */
    const dd = p.dataDate || '';
    const fresh = dd ? `${dd.slice(0, 4)}/${dd.slice(4, 6)}/${dd.slice(6, 8)}` : '日期不明';
    _poolNote = `<div style="margin-bottom:8px;padding:8px 10px;background:var(--bg);border:1px dashed var(--bd2);border-radius:7px;font-size:10px;color:var(--muted);line-height:1.6">
      📊 <b>動態掃描池</b>：取 ${fresh} 上市＋上櫃成交金額前 ${n} 名（全市場符合條件個股 ${p.universe} 檔，第 ${n} 名當日成交金額 ${(p.cutoff / 1e8).toFixed(2)} 億）。
      已排除 ETF／特別股／DR（只留四位數字、非 00 開頭的代碼）。${p.via === 'GAS' ? 'Worker 抓不到上櫃（櫃買中心擋雲端主機），這份排行改由 GAS 取得。' : ''}<b>這只是候選範圍，不是推薦</b>——流動性門檻仍以20日均額≥1億逐檔判定。
      ${p.srcErrors ? `<div style="color:var(--warn);margin-top:4px">⚠️ 其中有來源沒拿到，這次的排行<b>不含</b>它：${escI(p.srcErrors.join('；'))}</div>` : ''}
    </div>`;
  } catch (e) {
    /* 備援必須吵。靜默改用靜態清單＝使用者以為自己掃的是今日熱門股，
       其實掃的是可能已過時的寫死清單。 */
    pool = TW_POOL.filter(c => !(dead[c] >= 2));
    _poolNote = `<div style="margin-bottom:8px;padding:8px 10px;background:var(--warn-d);border:1px solid var(--warn);border-radius:7px;font-size:10px;color:var(--muted);line-height:1.6">
      ⚠️ <b>這次用的是內建備援清單（${pool.length} 檔），不是今日成交排行</b>——動態池取得失敗：${escI(e && e.message || e)}<br>
      備援清單是寫死的，可能已過時（成分調整／下市／新上市都不會反映）。若你的後端尚未部署 v166，請重新部署 worker.js 或 Code.gs 後再掃一次。
    </div>`;
  }
  if (ta) ta.value = pool.join(' ');          // 填入這次實際使用的池子
  _autoPool = true;                           // 系統產生的清單不覆蓋使用者自訂清單
  await runScanInner();
}

async function runScanInner() {
  /* ⚠️ 旗標要在任何 return 之前就取走。放在後面的話，只要走到「超過上限」那種
     提前 return，_autoPool 會卡在 true，下一次手動掃描就會被當成自動池：
     不存檔、而且沿用上一輪的池子說明——等於畫面在講一個不是這次用的池子。 */
  const autoPool = _autoPool; _autoPool = false;
  const raw = document.getElementById('scan-codes').value || '';
  let codes = [...new Set(raw.split(/[\s,，、]+/).map(s => s.trim().toUpperCase()).filter(Boolean))];   // v183：去重（重複代碼會顯示兩次、查無K線也被算兩次）
  if (!codes.length) codes = TW_POOL.slice();   // v114：留空＝自動用內建熱門池（使用者不必準備清單）
  const dir = document.getElementById('scan-dir').value === 'short' ? -1 : 1;
  const box = document.getElementById('scan-result');
  if (!codes.length) { box.innerHTML = '<div style="color:var(--warn);font-size:12px">內建池異常且未輸入代碼——請於「進階」貼上股票代碼</div>'; return; }   // TW_POOL 異常時的最後防線
  /* v166：上限從130放寬到300，配合動態池可選到300檔。
     成本是等待時間（每10檔一批，實測約1.5秒/批 → 300檔約45秒），
     使用者明確表示「讀取資料久點沒關係」，但不能無上限（後端與Yahoo限流）。 */
  if (codes.length > 300) { box.innerHTML = '<div style="color:var(--warn);font-size:12px">一次最多300檔（避免後端負擔過重與被來源限流）</div>'; return; }

  if (!autoPool) { _poolNote = ''; saveScanPool(); }   // 手動清單才存檔，系統產生的池子不覆蓋使用者自訂清單
  else markAutoFilled();                               // 標記輸入框內容是系統產生的（關閉面板時不可存檔）
  const deadTrack = loadDead();   // v165：累計「查無K線」次數，滿2次才自動略過
  _scanAbort = false;
  document.getElementById('scan-stop').style.display = 'inline-block';
  const rows = [];
  const t0 = Date.now();

  for (let i = 0; i < codes.length; i += SCAN_BATCH) {
    if (_scanAbort) break;
    const batch = codes.slice(i, i + SCAN_BATCH);
    box.innerHTML = `<div style="font-size:12px;color:var(--muted)">掃描中… ${Math.min(i + SCAN_BATCH, codes.length)}/${codes.length} 檔（已耗時 ${((Date.now() - t0) / 1000).toFixed(0)}秒）</div>`;
    try {
      // v152：後端改為限流併發＋失敗重試，單批最久可能到 40 秒，逾時上限放寬到 120 秒
      const r = await fetchT(`${GAS_URL}?action=scan&codes=${encodeURIComponent(batch.join(','))}`, {}, 120000);
      /* v116：原本直接 r.json()，後端若回 404 或 HTML 錯誤頁會拋出
         「Unexpected token <」這種無用訊息。先看 HTTP 狀態、再確認是不是 JSON，
         讓錯誤訊息直接指向真正的原因（端點不存在／未部署／回傳非JSON）。 */
      if (!r.ok) throw new Error(`後端 HTTP ${r.status}${r.status === 404 ? '（找不到端點——後端未部署或網址錯誤）' : ''}`);
      const txt = await r.text();
      let j;
      try { j = JSON.parse(txt); }
      catch (pe) { throw new Error(`後端回傳的不是 JSON（開頭：${txt.slice(0, 40).replace(/</g, '&lt;')}…）——多半是後端未部署 scan 端點，或 GAS 部署權限設定錯誤`); }
      if (!j.ok) throw new Error(j.error || '後端錯誤');
      if (!Array.isArray(j.results)) throw new Error('後端無 results 欄位——你的後端（Cloudflare Worker / GAS）可能尚未更新到含 scan 端點的版本，請重新部署 worker.js 或 Code.gs');
      if (j.results.length < batch.length) {
        const got = new Set(j.results.map(x => x.code));
        batch.filter(c => !got.has(c)).forEach(c => rows.push({ code: c, err: true, errMsg: `後端未回傳此檔（送出${batch.length}檔僅回${j.results.length}檔，可能後端批次上限較低）` }));
      }
      for (const item of (j.results || [])) {
        // v152：後端現在會逐檔回傳失敗原因，別再丟掉（丟掉就只剩「ok:false」這種無用訊息）
        if (!item.ok) { rows.push({ code: item.code, err: true, errMsg: item.error }); continue; }
        if (deadTrack[item.code]) delete deadTrack[item.code];   // v165：這次抓到了就清除失敗紀錄
        /* v142：掃描也套用「盤中丟棄未完成K棒」（與個股查詢同一函式），
           否則同一時刻掃描用今日未收K、個股頁用前一日完成K，兩邊結論會不一致 */
        const it = (typeof trimIntradayBar === 'function') ? trimIntradayBar({ ...item, currency: /^\d/.test(item.code) ? 'TWD' : 'USD' }) : item;
        const D = {
          code: it.code, currency: it.currency,   // v187：與個股頁同一個判斷（首字是數字＝台股；原本要全數字，00632R 這類 ETF 被當美股）
          closes: it.closes, highs: it.highs, lows: it.lows, volumes: it.volumes,
          opens: it.opens || undefined, price: it.price, lastDate: it.lastDate, _intraday: it._intraday,   // v184 量價判斷要知道最後一根是昨天（barPx）
          // v182：勢能分用「今天漲還是跌」判斷量價；原本沒給前一日收盤→ price > undefined 永遠 false，量增一律算成「量增價跌」
          dates: it.dates, gaps: it.gaps,
          prevClose: it.prevClose === null ? null : it.closes[it.closes.length - (it._trimmed ? 1 : 2)],
          /* v152：原本把「還原價」直接當成 rawCloses 塞進去，於是掃描用還原價算
             ATR／20日高低，個股頁用原始價，同一檔兩邊結論可能不同。後端已補傳原始價；
             ||closes 是相容舊後端的退路（舊後端沒這欄位時至少不會壞掉）。 */
          rawCloses: it.rawCloses || it.closes, rawHighs: it.rawHighs || it.highs,
          rawLows: it.rawLows || it.lows,
        };
        const gaps = recentKlineGaps(D);
        const pf = prefilterStock(D);
        if (!pf.pass) { rows.push({ code: item.code, price: item.price, filtered: true, why: pf.why, gaps }); continue; }
        const ev = evalScanConditions(D, dir);
        rows.push({ code: item.code, price: item.price, turnover: pf.amt, cur: D.currency, gaps, ...ev });
      }
    } catch (e) {
      batch.forEach(c => rows.push({ code: c, err: true, errMsg: e.message }));
    }
  }

  /* v165：把本輪「查無K線」的累計次數寫回；抓得到的已在上面清除。
     只認查無K線，不足60日與其他錯誤不計入（那些不是死代碼）。 */
  for (const r of rows) if (r.err && /查無K線|查無此代碼/.test(r.errMsg || '')) deadTrack[r.code] = (deadTrack[r.code] || 0) + 1;
  saveDead(deadTrack);

  document.getElementById('scan-stop').style.display = 'none';
  renderScanResult(rows, dir, ((Date.now() - t0) / 1000).toFixed(0), deadTrack);
}

function stopScan() { _scanAbort = true; }

function renderScanResult(rows, dir, secs, deadTrack) {
  const box = document.getElementById('scan-result');
  const good = rows.filter(r => !r.err && !r.filtered).sort((a, b) => b.score - a.score);
  const errs = rows.filter(r => r.err);
  const filt = rows.filter(r => r.filtered);   // v112：前置門檻擋掉的（流動性/炒作/波動）
  const dirTxt = dir === -1 ? '做空' : '做多';
  let h = _poolNote || '';   // v166：池子從哪來、資料哪一天、門檻在哪——一律講清楚
  h += `<div style="font-size:11px;color:var(--muted);margin-bottom:8px">
    ${dirTxt}條件掃描完成｜${good.length} 檔通過前置${filt.length ? ` / ${filt.length} 檔被門檻擋下` : ''}${errs.length ? ` / ${errs.length} 檔失敗` : ''}｜耗時 ${secs} 秒
    ${(() => {
      /* v115：以前只顯示「N檔失敗」，使用者無從得知原因。這裡把後端實際回傳的
         錯誤攤開——全部失敗且耗時極短，幾乎都是後端沒有 scan 端點（未重新部署）。 */
      const msgs = [...new Set(errs.map(e => e.errMsg).filter(Boolean))];
      if (!errs.length) return '';
      const allFail = good.length === 0 && filt.length === 0;
      return `<div style="margin-top:6px;padding:8px 10px;background:var(--sell-d);border:1px solid var(--sell);border-radius:7px;font-size:10px;color:var(--muted);line-height:1.6">
        <b style="color:var(--sell)">失敗原因</b>：${msgs.length ? msgs.map(m => `<div>・${escI(m)}</div>`).join('') : '<div>・後端未回報原因——你的後端尚未更新到 v152（舊版失敗時不會說明原因），請重新部署 worker.js 或 Code.gs</div>'}
        ${allFail ? `<div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--line)">
          <b>全部失敗且耗時 ${secs} 秒（極短）＝請求被立即拒絕</b>，最常見原因：<br>
          ① <b>後端尚未重新部署</b>：scan 是新端點，舊版 worker.js / Code.gs 不認得 action=scan，會直接回錯。單筆查詢正常不代表後端是新版（單筆走的是另一條路由）。<br>
          ② 檢查方式：把這個網址貼到瀏覽器看回傳內容 →<br>
          <span style="font-family:var(--mono);font-size:9px;word-break:break-all;color:var(--accent)">${(typeof GAS_URL !== 'undefined' ? GAS_URL : '{你的後端網址}')}?action=scan&codes=2330</span><br>
          回傳含 <b>"results"</b> ＝後端已是新版；若回傳錯誤或一般股票資料 ＝ 需重新部署。
        </div>` : ''}
      </div>`;
    })()}
    <div style="font-size:10px;color:var(--muted2);margin-top:4px">依中期因子分組的歷史 3 個月超額排序（只有 52 週高點時用它；查過個股頁的情報面就用四因子合成）。<b>這是分組平均，不是此股的預測</b>，最終仍須逐檔開啟完整分析與紀律門確認。</div>
  </div>`;

  // v165：明講這次自動略過了哪幾檔死代碼，並提供一鍵復原（不要讓它變成另一種靜默）
  const skipped = Object.keys(deadTrack || {}).filter(c => deadTrack[c] >= 2);
  if (skipped.length) h += `<div style="margin-top:6px;padding:8px 10px;background:var(--bg);border:1px dashed var(--bd2);border-radius:7px;font-size:10px;color:var(--muted);line-height:1.6">
    ℹ️ 已自動略過 ${skipped.length} 檔連續查無K線的代碼（多半是下市／合併／改代碼）：<b>${skipped.join('、')}</b>
    <button onclick="resetDead()" style="margin-left:6px;background:transparent;border:1px solid var(--bd2);color:var(--acc);border-radius:5px;font-size:10px;padding:2px 8px;cursor:pointer">復原</button></div>`;

  if (!good.length) h += '<div style="font-size:12px;color:var(--warn)">沒有成功取得資料的股票</div>';

  good.forEach(r => {
    const col = r.score >= 1 ? 'var(--buy)' : r.score > 0 ? 'var(--warn)' : 'var(--muted)';
    h += `<div style="border:1px solid ${col}40;border-radius:8px;padding:9px 11px;margin-bottom:7px;background:${col}08">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
        <span style="font-size:13px;font-weight:700">${r.code} <span style="font-family:var(--mono);font-size:11px;color:var(--muted)">${r.price != null ? fmt(r.price) : ''}</span>${r.gaps && r.gaps.length ? ` <span style="font-size:10px;color:var(--warn)">K線缺日 ${r.gaps.map(d => d.slice(4, 6) + '/' + d.slice(6)).join('、')}</span>` : ''}${r.turnover ? `<span style="font-size:10px;color:var(--muted2);margin-left:6px">日均${(r.turnover / 1e8).toFixed(1)}億${r.cur === 'TWD' ? '' : '美元'}</span>` : ''}</span>
        <span style="font-size:11px;font-weight:700;color:${col}">${r.ex == null ? '無中期分組' : `該組3個月 ${r.ex > 0 ? '+' : ''}${r.ex}%`}｜順風 ${r.pass.length}／逆風 ${r.fail.length}</span>
      </div>
      ${r.pass.map(p => `<div style="font-size:10px;color:var(--buy);line-height:1.5">✓ ${p}</div>`).join('')}
      ${r.fail.map(f => `<div style="font-size:10px;color:var(--sell);line-height:1.5">✗ ${f}</div>`).join('')}
      ${r.info.map(f => `<div style="font-size:10px;color:var(--muted);line-height:1.5">・${f}</div>`).join('')}
      <div style="margin-top:5px"><button onclick="document.getElementById('ticker-input').value='${r.code}';closeScan();go();" style="font-size:10px;padding:3px 9px;border-radius:5px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer">開啟完整分析 →</button></div>
    </div>`;
  });

  // v152：逐檔列出真正原因，而不是把所有失敗混成一句「代碼錯誤或資料不足」
  if (errs.length) h += `<details style="margin-top:6px"><summary style="font-size:11px;color:var(--muted2);cursor:pointer">取得失敗的 ${errs.length} 檔（點開看原因）</summary>
    <div style="margin-top:6px">${errs.map(e => `<div style="font-size:10px;color:var(--muted2);line-height:1.6">・<b>${e.code}</b>：${e.errMsg || '後端未回報原因'}</div>`).join('')}</div></details>`;
  if (filt.length) {
    /* v113 防禦：若「成交額不足」佔了絕大多數，比較可能是資料單位或後端版本問題，
       而不是這些熱門股真的都沒量——寧可提示使用者查證，也不要默默把全部擋光。 */
    const liqFail = filt.filter(f => f.why && f.why.indexOf('成交額') >= 0).length;
    const totalScanned = good.length + filt.length;
    if (totalScanned >= 10 && liqFail / totalScanned > 0.7) {
      h += `<div style="margin-top:10px;padding:8px 10px;background:var(--warn-d);border:1px solid var(--warn);border-radius:8px;font-size:10px;color:var(--muted);line-height:1.6">
        ⚠️ 有 ${liqFail}/${totalScanned} 檔因「成交額不足」被擋——若這些是你熟悉的熱門股，代表資料量單位可能異常（例如後端回傳「張」而非「股」），並非它們真的沒量。
        請先確認後端已更新至最新版；若持續如此，暫時把此結果視為不可用，改用逐檔分析。</div>`;
    }
    h += `<details style="margin-top:10px"><summary style="font-size:11px;color:var(--muted2);cursor:pointer">被前置門檻擋下的 ${filt.length} 檔（點開看原因）</summary>
      <div style="margin-top:6px">${filt.map(f => `<div style="font-size:10px;color:var(--muted2);line-height:1.6">・<b>${f.code}</b>：${f.why}${f.gaps && f.gaps.length ? '｜K線缺日 ' + f.gaps.map(d => d.slice(4, 6) + '/' + d.slice(6)).join('、') : ''}</div>`).join('')}</div>
      <div style="font-size:9px;color:var(--muted2);margin-top:6px">門檻：日均成交額≥1億（借券/滑價）、非短線炒作（20日漲>40%＋爆量4倍）、ATR≥1.2%（要有波動才做得出價差）</div></details>`;
  }
  box.innerHTML = h;
}

/* v113：記住使用者編輯後的清單（靜態池會過時，使用者自訂的才是長期可用的） */
/* ⚠️ v166 起輸入框可能是「系統自動填入的動態池」。那是某一天的成交排行，
   不是使用者維護的清單，存進 scanPool 會在下次開啟時被當成自訂清單還原，
   使用者按「用此清單掃描」就會拿舊排行去掃——又是一次靜默的過時資料。
   所以自動填入後標記 data-auto，內容一被人改動就解除標記（那才是使用者的清單）。 */
function markAutoFilled() {
  const ta = document.getElementById('scan-codes');
  if (!ta) return;
  ta.dataset.auto = '1';
  if (!ta._autoWatch) { ta._autoWatch = true; ta.addEventListener('input', () => { delete ta.dataset.auto; }); }
}
function saveScanPool() {
  try {
    const ta = document.getElementById('scan-codes');
    if (ta && !ta.dataset.auto) localStorage.setItem('scanPool', ta.value);
  } catch (e) {}
}
function openScan() {
  const ov = document.getElementById('scan-overlay');
  if (ov) ov.style.display = 'block';
  mlRender();
  try {   // v113：沿用上次編輯過的清單（比靜態池可靠，因為你會維護它）
    const saved = localStorage.getItem('scanPool');
    const ta = document.getElementById('scan-codes');
    if (saved && ta && !ta.value.trim()) ta.value = saved;
  } catch (e) {}
}
/* v202 月度多空名單：電腦版（StockRadar-Desktop 的 sr.js，與回測同一套算法：成交值前 500 名池、中期四因子合成）產生 JSON，手機匯入顯示；
   v204 在電腦版（localhost）開啟時直接讀電腦版資料庫算好的名單，不用匯入。
   App 不自己算：掃描只抓 K 線、拿不到逐檔月營收歷史；第九輪實測只用 App 拿得到的因子，多空對沖夏普從 0.85 掉到 0.18～0.60，未通過。回測：多空對沖 年化 +9.4%、夏普 0.85、最大回撤 −23%、三段都賺 */
const ML_KEY = 'sr_monthly_list', ML_LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
function mlHTML(j, now = Date.now()) {
  if (!j) return '<div style="font-size:11px;color:var(--muted2);line-height:1.6">尚未匯入。電腦版每次更新資料後，會在 output 資料夾產生 monthly_list_YYYY-MM.json，匯入即可。</div>';
  const cur = new Date(now + 8 * 3600000).toISOString().slice(0, 7);
  const chip = (x, col) => /^\d{4}$/.test(x.code) ? `<button onclick="closeScan();qs('${x.code}')" style="margin:2px;padding:4px 7px;border-radius:6px;border:1px solid ${col};background:transparent;color:var(--fg);font-size:11px;cursor:pointer">${x.code} ${escI(x.name || '')}</button>` : '';
  return `<div style="font-size:11px;color:var(--muted);line-height:1.6;margin-bottom:6px">適用 <b>${escI(j.use)}</b>（${escI(j.sig)} 月底資料，資料到 ${escI(j.lastDate)}，股票池 ${+j.poolN || '—'} 檔）</div>
    ${j.use !== cur ? `<div style="font-size:11px;color:var(--sell);margin-bottom:6px">⚠️ 這份是 ${escI(j.use)} 的名單，現在是 ${cur}——請在電腦更新資料（更新資料.bat）後重新匯入</div>` : ''}
    ${mlHedge(j.hedge)}
    <div style="font-size:11px;font-weight:700;color:var(--buy)">📈 做多 ${j.long.length} 檔（中期分數最高）</div><div>${j.long.map(x => chip(x, 'var(--buy)')).join('')}</div>
    <div style="font-size:11px;font-weight:700;color:var(--sell);margin-top:6px">📉 放空 ${j.short.length} 檔（中期分數最低、股價 ≥10 元）</div><div>${j.short.map(x => chip(x, 'var(--sell)')).join('')}</div>
    <div style="font-size:10px;color:var(--muted2);line-height:1.6;margin-top:6px">做法：月初第一個交易日開盤換股，兩邊各半資金、等權，續抱的不動，不設停損。回測（2006~2026，只含現存股票）：多空對沖年化 +9.4%、夏普 0.85、最大回撤 −23%、三段都賺；單獨放空為負。放空前確認券源、停券期間與借券費。點代碼看個股分析。</div>`;
}
// v203 大盤避險訊號 H（電腦算好隨名單匯入；回測：只做多最強 20 檔 年化 +16.2%／回撤 −61% → 加 H 後 +18.6%／−31%）
function mlHedge(h) {
  if (!h || !Array.isArray(h.items)) return '<div style="font-size:11px;color:var(--sell);margin-bottom:6px">⚠️ 這份名單沒有大盤避險訊號（舊版程式產生），請用電腦版重新產生</div>';
  const L = ['全市場指數跌破 200 日線', '站上 50 日線的股票 < 40%', '大盤波動在近 3 年前 20%'], n = h.items.filter(Boolean).length;
  return `<div style="font-size:11px;line-height:1.6;margin-bottom:6px;padding:6px;border-radius:6px;border:1px solid ${h.on ? 'var(--sell)' : 'var(--line)'}">
    <b style="color:${h.on ? 'var(--sell)' : 'var(--buy)'}">🛡️ 大盤避險訊號：${h.on ? '偏空' : '正常'}（${n}／3 項）</b>${h.breadth != null ? `｜站上 50 日線 ${Math.round(h.breadth * 100)}%` : ''}<br>
    ${h.items.map((b, k) => (b ? '✔ ' : '✘ ') + L[k]).join('　')}<br>
    <span style="color:var(--muted2)">${h.on ? '只做多的人：這個月放空等額大盤（台指期或反向 ETF）。' : '只做多的人：這個月不需避險。'}多空對沖名單本身已對沖，不用再加。</span></div>`;
}
function mlRender(j) {
  const box = document.getElementById('ml-box'); if (!box) return;
  if (j === undefined && ML_LOCAL) {
    box.innerHTML = '<div style="font-size:11px;color:var(--muted2)">讀取電腦版名單…</div>';
    mlSync().then(x => { box.innerHTML = '<div style="font-size:10px;color:var(--muted2);margin-bottom:4px">💻 電腦版資料庫自動讀取</div>' + mlHTML(x); pfRender(x); })
      .catch(e => { box.innerHTML = `<div style="font-size:11px;color:var(--sell)">⚠️ 讀不到電腦版名單：${escI(e.message)}</div>`; pfRender(null); });
    return;
  }
  if (j === undefined) try { j = JSON.parse(localStorage.getItem(ML_KEY) || 'null'); } catch (e) { j = null; }
  box.innerHTML = mlHTML(j);
  pfRender(j);
}
function mlImport(inp) {
  const f = inp.files && inp.files[0]; if (!f) return;
  f.text().then(t => { const j = JSON.parse(t);
    if (!mlValid(j)) throw new Error('不是電腦版產生的月度名單檔');
    try { localStorage.setItem(ML_KEY, JSON.stringify(j)); } catch (e) {}
    mlRender(j); })
    .catch(e => { document.getElementById('ml-box').innerHTML = `<div style="font-size:11px;color:var(--sell)">⚠️ 匯入失敗：${escI(e.message)}</div>`; })
    .finally(() => { inp.value = ''; });
}
/* v232 投組檢視（T-014）：使用者自己輸入持股（每行「代碼 股數 每股成本」，後兩項可省略），對照本月月度名單、算集中度、帶出避險訊號。
   只顯示、不計分；不抓即時股價，占比用成本計算（沒填股數或成本的持股不算占比）。對照基準是名單的回測做法：20 檔等權（每檔 5%）、月初換股。 */
const PF_KEY = 'sr_portfolio';
function pfParse(text) {
  const out = [], bad = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/[,，、\t]/g, ' ').trim(); if (!line) continue;
    const [c, s, p] = line.split(/\s+/), code = String(c || '').toUpperCase(), sh = s == null ? null : +s, px = p == null ? null : +p;
    if (!/^\d{4,6}[A-Z]?$/.test(code) || (sh != null && !(sh > 0)) || (px != null && !(px > 0))) { bad.push(raw.trim()); continue; }
    const ex = out.find(x => x.code === code);   // 同一檔分批買：股數相加、成本加權
    if (ex && ex.shares != null && sh != null && ex.px != null && px != null) { ex.px = (ex.px * ex.shares + px * sh) / (ex.shares + sh); ex.shares += sh; }
    else if (ex) bad.push(raw.trim() + '（重複，且股數或成本沒填齊，無法合併）');
    else out.push({ code, shares: sh, px });
  }
  return { list: out, bad };
}
function pfHTML(text, j, now = Date.now()) {
  const { list, bad } = pfParse(text);
  if (!list.length) return `<div style="font-size:11px;color:var(--muted2);line-height:1.6">${bad.length ? `⚠️ 看不懂的行：${bad.map(escI).join('、')}<br>` : ''}還沒有持股。每行輸入「代碼 股數 每股成本」，例如：2330 1000 580。</div>`;
  const okL = j && Array.isArray(j.long) && Array.isArray(j.short), cur = new Date(now + 8 * 3600000).toISOString().slice(0, 7);
  const amt = x => x.shares != null && x.px != null ? x.shares * x.px : null, tot = list.reduce((a, x) => a + (amt(x) || 0), 0), nAmt = list.filter(x => amt(x) != null).length;
  const fmt = v => Math.round(v).toLocaleString('en-US'), pct = v => (v * 100).toFixed(1) + '%';
  let inL = 0, inS = 0;
  const rows = list.map(x => {
    const iL = okL ? j.long.findIndex(y => y.code === x.code) : -1, iS = okL ? j.short.findIndex(y => y.code === x.code) : -1, a = amt(x);
    if (iL >= 0) inL++; if (iS >= 0) inS++;
    const st = !okL ? '—' : iL >= 0 ? `<span style="color:var(--buy)">做多名單第 ${iL + 1}</span>` : iS >= 0 ? `<span style="color:var(--sell)">放空名單第 ${iS + 1}</span>` : '<span style="color:var(--muted2)">不在名單</span>';
    const nm = typeof twName === 'function' ? twName(x.code, '') : '';
    return `<tr><td style="padding:3px 4px">${escI(x.code)} ${escI(nm)}</td><td style="padding:3px 4px;text-align:right">${x.shares != null ? fmt(x.shares) : '—'}</td><td style="padding:3px 4px;text-align:right">${a != null ? fmt(a) : '—'}</td><td style="padding:3px 4px;text-align:right">${a != null && tot > 0 ? pct(a / tot) : '—'}</td><td style="padding:3px 4px">${st}</td></tr>`;
  }).join('');
  const w = list.map(amt).filter(v => v != null).map(v => v / tot).sort((a, b) => b - a), sum = [];
  if (nAmt && tot > 0) {
    const eff = 1 / w.reduce((a, v) => a + v * v, 0);
    sum.push(`成本合計 ${fmt(tot)} 元（${nAmt} 檔有股數與成本）｜最大一檔 ${pct(w[0])}、前三檔 ${pct(w.slice(0, 3).reduce((a, v) => a + v, 0))}｜等效檔數 ${eff.toFixed(1)}`);
    sum.push(`<span style="color:var(--muted2)">對照：月度名單回測做法是 20 檔等權（每檔 5%，等效 20 檔）。等效檔數＝1／Σ(占比²)，越小代表越集中。</span>`);
  }
  if (nAmt < list.length) sum.push(`<span style="color:var(--muted2)">${list.length - nAmt} 檔沒填股數或成本，不算占比。</span>`);
  if (okL) {
    sum.push(`本月做多名單 ${inL} 檔、放空名單 ${inS} 檔、不在名單 ${list.length - inL - inS} 檔（共 ${list.length} 檔）。名單做法：月初第一個交易日開盤換股，不在做多名單的會換出。`);
    if (j.use !== cur) sum.push(`<span style="color:var(--sell)">⚠️ 對照的是 ${escI(j.use)} 的名單，現在是 ${cur}，請先更新名單</span>`);
    const h = j.hedge;
    if (h && Array.isArray(h.items)) sum.push(h.on ? `<b style="color:var(--sell)">🛡️ 大盤避險訊號偏空</b>：只做多的人這個月放空等額大盤${tot > 0 ? `（以成本計約 ${fmt(tot)} 元）` : ''}；多空對沖不用再加。` : '<span style="color:var(--buy)">🛡️ 大盤避險訊號正常</span>：只做多也不需避險。');
  } else sum.push('<span style="color:var(--muted2)">還沒有月度名單，先匯入才能對照名單與避險訊號。</span>');
  if (bad.length) sum.push(`<span style="color:var(--sell)">⚠️ 看不懂的行（沒有算進去）：${bad.map(escI).join('、')}</span>`);
  return `<table style="width:100%;border-collapse:collapse;font-size:11px;margin-bottom:6px"><tr style="color:var(--muted2);text-align:left"><th style="padding:3px 4px">股票</th><th style="padding:3px 4px;text-align:right">股數</th><th style="padding:3px 4px;text-align:right">成本</th><th style="padding:3px 4px;text-align:right">占比</th><th style="padding:3px 4px">名單</th></tr>${rows}</table>
    <div style="font-size:11px;color:var(--muted);line-height:1.7">${sum.join('<br>')}<br><span style="font-size:10px;color:var(--muted2)">占比用成本算，不是市值（這裡不抓即時股價）。只顯示，不計分、不下單。持股只存在這支手機。</span></div>`;
}
function pfRender(j) {
  const box = document.getElementById('pf-box'), ta = document.getElementById('pf-input'); if (!box || !ta) return;
  let t = ''; try { t = localStorage.getItem(PF_KEY) || ''; } catch (e) {}
  if (!ta.value.trim() && t) ta.value = t;
  if (j === undefined) try { j = JSON.parse(localStorage.getItem(ML_KEY) || 'null'); } catch (e) { j = null; }
  box.innerHTML = pfHTML(ta.value, j);
}
function pfSave() {
  const ta = document.getElementById('pf-input'); if (!ta) return;
  try { localStorage.setItem(PF_KEY, ta.value); } catch (e) {}
  pfRender();
}
// 電腦版：讀資料庫算好的名單並存到本機（個股頁的名單提醒也讀這份）；開啟時先同步一次，失敗原因在名單區顯示
/* v207 與匯入檔同一道格式檢查：原本自動讀取不驗格式，舊版／壞掉的名單直接存進本機，名單區與個股頁提醒一起壞；
   回應不是 JSON（舊版電腦版把 /local/… 轉去 GitHub Pages 回 404 文字）時原本只顯示「Unexpected token」 */
const mlValid = j => j && j.kind === 'stockradar-monthly-list' && Array.isArray(j.long) && Array.isArray(j.short);
const mlSync = () => fetch('/local/monthly', { cache: 'no-store' }).then(r => r.text().then(t => {
  let x; try { x = JSON.parse(t); } catch (e) { throw new Error(`電腦版回應不是 JSON（HTTP ${r.status}）：${t.slice(0, 60)}——請更新電腦版程式`); }
  if (x.error) throw new Error(x.error);
  if (!mlValid(x)) throw new Error('電腦版回傳的不是月度名單格式——請重新執行 更新資料.bat');
  try { localStorage.setItem(ML_KEY, JSON.stringify(x)); } catch (e) {} return x; }));
if (ML_LOCAL) mlSync().catch(() => {});
/* v205 個股頁提醒：此股在本月做多／放空名單第幾名＋操作；大盤避險訊號偏空時提醒只做多者。沒有名單、不在名單且避險正常＝不顯示 */
function mlStockNote(code, now = Date.now()) {
  let j = null; try { j = JSON.parse(localStorage.getItem(ML_KEY) || 'null'); } catch (e) {}
  if (!j || !Array.isArray(j.long) || !Array.isArray(j.short)) return '';
  const c = String(code).replace(/\..*$/, ''), iL = j.long.findIndex(x => x.code === c), iS = j.short.findIndex(x => x.code === c), h = j.hedge, out = [];
  const cur = new Date(now + 8 * 3600000).toISOString().slice(0, 7), stale = j.use !== cur ? `（⚠️ 這是 ${escI(j.use)} 的名單，現在是 ${cur}，請先更新）` : '';
  if (iL >= 0) out.push(`<b style="color:var(--buy)">📅 本月做多名單第 ${iL + 1}／${j.long.length}</b>${stale}<br>操作：月初第一個交易日開盤買進，與放空名單各半資金、等權；月底重排，還在名單就續抱，換出才賣；不設短線停損（回測：停損會砍掉優勢）。只做多時看下方大盤避險訊號。`);
  if (iS >= 0) out.push(`<b style="color:var(--sell)">📅 本月放空名單第 ${iS + 1}／${j.short.length}</b>${stale}<br>操作：只在「做多名單＋放空名單」各半資金對沖時放空（回測：單獨放空扣成本為負）；放空前確認券源、停券期間與借券費。`);
  if (h && Array.isArray(h.items) && (h.on || iL >= 0)) out.push(`<b style="color:${h.on ? 'var(--sell)' : 'var(--buy)'}">🛡️ 大盤避險訊號：${h.on ? '偏空' : '正常'}（${h.items.filter(Boolean).length}／3 項）</b>${h.on ? '：只做多的人這個月放空等額大盤（台指期或反向 ETF）；多空對沖不用再加。' : '：只做多也不需避險。'}`);
  if (!out.length) return '';
  return `<div style="margin-top:8px;padding:9px 11px;background:var(--bg);border:1px solid var(--bd);border-radius:9px;font-size:11px;color:var(--muted);line-height:1.8">${out.join('<br>')}
    <br><span style="font-size:10px;color:var(--muted2)">月度名單（${escI(j.sig)} 月底資料，電腦版四因子、成交值前 500 名池）回測：多空對沖年化 +9.4%、夏普 0.85、最大回撤 −23%；投組層級統計，不是個股預測。</span></div>`;
}
function closeScan() {
  saveScanPool();
  const ov = document.getElementById('scan-overlay');
  if (ov) ov.style.display = 'none';
}

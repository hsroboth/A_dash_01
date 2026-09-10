
'use strict';
/* =====================================================================
 * 实时股票指标看板 (stock-indicator.html)
 * 数据源策略（基于实战经验）：
 *   腾讯 qt.gtimg.cn        —— 实时行情/指数 主力（GBK编码，fetch+JSONP双通道）
 *   腾讯 web.ifzq.gtimg.cn  —— 分时图 / K线（fetch，CORS友好）
 *   新浪 hq.sinajs.cn       —— 行情备用
 *   东财 push2/searchapi    —— 搜索/板块资金/个股资金（JSONP cb参数 + fetch+Referer 双通道）
 * 单位约定：东财 push2 未加 fltt=2 时价格类字段×100需÷100；腾讯行情 f47手×100=股、f37万×1e4=元
 * ===================================================================== */

/* ---------------------- 全局状态 ---------------------- */
let currentStock = null;        // {secid, fullCode, code, name}
let pendingStock = null;        // 当前正在分析的股票（含未成功时的重试信息）
let currentQuote = null;        // 最新行情快照
let currentActiveData = {};     // 东财主动性/资金流（尽力而为，可能为空）
let klineStore = {};            // period -> {data, indicators, scoreResult, dumpRisk, ts}
let currentChartMode = 'minute';
let chartInst = null;           // 主图表 ECharts 实例
let scoreRingInst = null;
let sectorInInst = null;
let sectorOutInst = null;
let minuteCache = { data: null, ts: 0, fullCode: null };
let minuteState = null;  // 分时图增量渲染状态（同花顺式）
let klineZoomStart = null;  // K线缩放位置记忆（实时刷新时保留用户缩放）
let marketCache = null;
let liveBusy = false;
let timerLast = { index: 0, quote: 0, kline: 0, wl: 0, sector: 0, active: 0, minute: 0, board: 0, fiveDay: 0, realtime: 0, monitor: 0 };
// 自选股监控提醒状态
let watchMonitorState = {};
let watchMonitorInitialized = false;
let watchMonitorBusy = false;
let notifySeq = 0;
let highlightDate = null; // 点击提醒记录后，K线高亮该日期
let highlightMinute = null; // 点击提醒记录后，分时图竖线标记该时刻
let monitorIntervalMs = 15000; // 自选股监控扫描间隔（毫秒），可在页面调整
let echartsLoaded = false;

/* ---------------------- 工具函数 ---------------------- */
function fmt(n, d) {
  if (n == null || isNaN(n)) return '--';
  return Number(n).toFixed(d == null ? 2 : d);
}
function fmtMoney(n) {
  if (n == null || isNaN(n)) return '--';
  if (Math.abs(n) >= 1e8) return fmt(n / 1e8, 2) + '亿';
  if (Math.abs(n) >= 1e4) return fmt(n / 1e4, 2) + '万';
  return fmt(n, 2);
}
function fmtVol(n) { // 股
  if (n == null || isNaN(n)) return '--';
  if (n >= 1e8) return fmt(n / 1e8, 2) + '亿股';
  if (n >= 1e4) return fmt(n / 1e4, 2) + '万股';
  return Math.round(n) + '股';
}
function fmtHands(n) { // 股 -> 手
  if (n == null || isNaN(n)) return '--';
  const hands = n / 100;
  if (hands >= 1e8) return fmt(hands / 1e8, 2) + '亿手';
  if (hands >= 1e4) return fmt(hands / 1e4, 2) + '万手';
  return Math.round(hands) + '手';
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function jsStr(s) {
  return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function getDaysAgo(n) {
  const d = new Date(); d.setDate(d.getDate() - n);
  return d.toISOString().slice(0,10).replace(/-/g,'');
}
function getToday() {
  return new Date().toISOString().slice(0,10).replace(/-/g,'');
}

/* ---------------------- 网络层 ---------------------- */
async function fetchGBK(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 8000);
  try {
    const resp = await fetch(url, { signal: controller.signal, cache: 'no-cache' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const buf = await resp.arrayBuffer();
    return new TextDecoder('gbk').decode(buf);
  } finally { clearTimeout(timer); }
}

async function fetchJSON(url, referer, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 10000);
  const opts = { signal: controller.signal, cache: 'no-cache', headers: { Accept: 'application/json' } };
  // 关键：Referer 是 forbidden header，放 headers 里会被浏览器静默忽略；
  // 必须用 fetch 的 referrer 选项才能真正携带 Referer（东财接口依赖它返回数据）。
  if (referer) opts.referrer = referer;
  try {
    const resp = await fetch(url, opts);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return await resp.json();
  } finally { clearTimeout(timer); }
}

function jsonpWithParam(url, param, timeoutMs, charset) {
  return new Promise((resolve, reject) => {
    const cbName = '__jp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    const sep = url.indexOf('?') >= 0 ? '&' : '?';
    const script = document.createElement('script');
    if (charset) script.charset = charset;
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      if (script.parentNode) script.parentNode.removeChild(script);
      try { delete window[cbName]; } catch (e) {}
      clearTimeout(timer);
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error('JSONP超时')), timeoutMs || 10000);
    window[cbName] = (data) => finish(resolve, data);
    script.onerror = () => finish(reject, new Error('JSONP加载失败'));
    script.src = url + sep + param + '=' + cbName;
    document.head.appendChild(script);
  });
}
// 东财系 JSONP（callback 参数名 cb）
function jsonp(url, timeoutMs) {
  return jsonpWithParam(url, 'cb', timeoutMs, null);
}
// 腾讯系 JSONP（GBK 编码，需 charset + 兼容多个参数名）
async function tencentJSONP(url) {
  let lastErr = null;
  for (const p of ['cb', 'callback', 'jsonp']) {
    try { return await jsonpWithParam(url, p, 8000, 'gbk'); } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('腾讯JSONP失败');
}
// 通用 JSONP：兼容多个 callback 参数名（cb / callback / jsonp），UTF-8
async function jsonpAny(url, timeoutMs) {
  let lastErr = null;
  for (const p of ['cb', 'callback', 'jsonp']) {
    try { return await jsonpWithParam(url, p, timeoutMs || 10000, null); } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('JSONP失败');
}

/* ---------------------- 行情数据源 ---------------------- */
function secidToFullCode(secid) {
  const parts = String(secid).split('.');
  return (parts[0] === '1' ? 'sh' : 'sz') + parts[1];
}
function secidToSecuCode(secid) {
  const parts = String(secid).split('.');
  if (parts.length < 2) return null;
  return parts[1] + '.' + (parts[0] === '1' ? 'SH' : 'SZ');
}

// 腾讯实时行情（主力）
async function fetchTencentQuote(fullCode) {
  for (let i = 0; i < 3; i++) {
    try {
      let text;
      try { text = await fetchGBK('https://qt.gtimg.cn/q=' + fullCode, 8000); }
      catch (e) { text = await tencentJSONP('https://qt.gtimg.cn/q=' + fullCode); }
      const m = text.match(/="([^"]+)"/);
      if (!m) continue;
      const f = m[1].split('~');
      if (f.length < 50) continue;
      return {
        f57: f[2], f58: f[1],                 // 代码 / 名称
        f43: +f[3], f60: +f[4], f46: +f[5],   // 最新价 / 昨收 / 今开
        f47: (+f[6] || 0) * 100,              // 成交量 手->股
        f48: (+f[37] || 0) * 1e4,             // 成交额 万->元
        f44: +f[33], f45: +f[34],             // 最高 / 最低
        f169: +f[31], f170: +f[32],           // 涨跌额 / 涨跌幅%
        f167: +f[38], f162: +f[39],           // 换手率% / 市盈率
        f116: (+f[45] || 0) * 1e8, f117: (+f[44] || 0) * 1e8, // 总市值 / 流通市值
        f168: +f[49],                         // 量比
        f51: +f[51],                          // 均价
        f50: +f[50],                          // 委差
        amp: +f[43],                          // 振幅%
        f7: +f[7], f8: +f[8],                 // 外盘 / 内盘（手）
        f69: +f[38],                          // 换手率别名
        pb: +f[46] || 0,                      // 市净率
        ztPrice: +f[47] || 0,                 // 涨停价
        dtPrice: +f[48] || 0,                 // 跌停价
        _source: 'tencent'
      };
    } catch (e) { /* retry */ }
    if (i < 2) await sleep(400);
  }
  return null;
}

// 新浪实时行情（备用）
async function fetchSinaQuote(fullCode) {
  for (let i = 0; i < 2; i++) {
    try {
      const text = await fetchGBK('https://hq.sinajs.cn/list=' + fullCode, 8000);
      const m = text.match(/="([^"]+)"/);
      if (!m) continue;
      const f = m[1].split(',');
      if (f.length < 10) continue;
      const cur = +f[3], prevClose = +f[2], open = +f[1];
      return {
        f57: fullCode.slice(2), f58: f[0],
        f43: cur, f60: prevClose, f46: open,
        f47: +f[8], f48: +f[9], f44: +f[4], f45: +f[5],
        f169: cur - prevClose,
        f170: prevClose ? (cur - prevClose) / prevClose * 100 : 0,
        f167: 0, f162: 0, f168: 0, f116: 0, f117: 0,
        f51: 0, f50: 0, f7: 0, f8: 0, f69: 0,
        _source: 'sina'
      };
    } catch (e) { /* retry */ }
    if (i < 1) await sleep(400);
  }
  return null;
}

// 东方财富实时行情（最后备用；无 fltt=2 时价格类字段×100需÷100）
async function fetchEastmoneyQuote(secid) {
  const fields = 'f43,f44,f45,f46,f47,f48,f50,f51,f52,f55,f57,f58,f60,f62,f64,f65,f66,f69,f116,f117,f162,f167,f168,f169,f170,f171';
  const urls = [
    'https://push2.eastmoney.com/api/qt/stock/get?secid=' + secid + '&fields=' + fields,
    'https://hsmarketwg.eastmoney.com/api/qt/stock/get?secid=' + secid + '&fields=' + fields
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of urls) {
      try {
        const json = await jsonp(url, 10000);
        if (json && json.data && json.data.f43 != null) {
          const d = json.data;
          const scaleFields = ['f43','f44','f45','f46','f51','f52','f55','f60','f50','f162','f167','f168','f169','f170','f171'];
          scaleFields.forEach(f => { if (d[f] != null && d[f] !== '-' && !isNaN(d[f])) d[f] = d[f] / 100; });
          d.f7 = d.f49; d.f8 = d.f161; // 外盘/内盘（若返回）
          d._source = 'eastmoney';
          return d;
        }
      } catch (e) { /* next */ }
    }
    if (attempt < 1) await sleep(700);
  }
  return null;
}

// 综合行情：腾讯 -> 新浪 -> 东财
async function fetchQuote(secid, fullCode) {
  const fc = fullCode || secidToFullCode(secid);
  let q = await fetchTencentQuote(fc);
  if (q && q.f43) return q;
  q = await fetchSinaQuote(fc);
  if (q && q.f43) return q;
  q = await fetchEastmoneyQuote(secid);
  return q;
}

/* ---------------------- K线数据源 ---------------------- */
// 腾讯K线（主力）：param=sh600519,day,,,250,qfq；period: day/week/month
async function fetchTencentKline(fullCode, period, count) {
  const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=' + fullCode + ',' + period + ',,,' + count + ',qfq';
  for (let i = 0; i < 3; i++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const resp = await fetch(url, { signal: controller.signal, cache: 'no-cache' });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const json = await resp.json();
      if (json && json.code === 0 && json.data && json.data[fullCode]) {
        const stock = json.data[fullCode];
        const keys = ['qfq' + period, period];
        let klines = null;
        for (const k of keys) { if (stock[k] && stock[k].length) { klines = stock[k]; break; } }
        if (!klines) continue;
        const result = [];
        for (let j = 0; j < klines.length; j++) {
          const k = klines[j];
          const prev = j > 0 ? +klines[j - 1][2] : null;
          const close = +k[2];
          result.push({
            date: String(k[0]),
            open: +k[1], close: close, high: +k[3], low: +k[4],
            volume: (+k[5] || 0) * 100,          // 手->股
            amount: 0,
            amplitude: prev ? (+k[3] - +k[4]) / prev * 100 : 0,
            changePct: prev ? (close - prev) / prev * 100 : 0,
            change: prev ? close - prev : 0,
            turnover: 0
          });
        }
        if (result.length) return result;
      }
    } catch (e) { /* retry */ }
    if (i < 2) await sleep(700);
  }
  return [];
}

// 东财K线（备用）：klt 101日/102周/103月，前复权
async function fetchEastmoneyKline(secid, period, count) {
  const kltMap = { day: 101, week: 102, month: 103 };
  const klt = kltMap[period] || 101;
  const fields1 = 'f1,f2,f3,f4,f5,f6';
  const fields2 = 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';
  const urls = [
    'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + secid + '&fields1=' + fields1 + '&fields2=' + fields2 + '&klt=' + klt + '&fqt=1&lmt=' + count + '&end=20500101',
    'https://push2delay.eastmoney.com/api/qt/stock/kline/get?secid=' + secid + '&fields1=' + fields1 + '&fields2=' + fields2 + '&klt=' + klt + '&fqt=1&lmt=' + count + '&end=20500101'
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of urls) {
      try {
        let json = null;
        try { json = await fetchJSON(url); }
        catch (e) { json = await jsonp(url, 12000); }
        if (json && json.data && json.data.klines && json.data.klines.length) {
          return json.data.klines.map(line => {
            const p = line.split(',');
            return {
              date: p[0], open: +p[1], close: +p[2], high: +p[3], low: +p[4],
              volume: +p[5], amount: +p[6], amplitude: +p[7],
              changePct: +p[8], change: +p[9], turnover: +p[10]
            };
          });
        }
      } catch (e) { /* next */ }
    }
    if (attempt < 1) await sleep(900);
  }
  return [];
}

async function fetchKline(secid, fullCode, period, count) {
  const fc = fullCode || secidToFullCode(secid);
  let k = await fetchTencentKline(fc, period, count);
  if (k.length >= 40) return k;
  k = await fetchEastmoneyKline(secid, period, count);
  return k;
}

/* ---------------------- 分时数据源（腾讯） ---------------------- */
async function fetchMinuteData(fullCode) {
  for (let i = 0; i < 3; i++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const resp = await fetch('https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=' + fullCode, { signal: controller.signal, cache: 'no-cache' });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const json = await resp.json();
      const dataObj = json && json.data;
      if (!dataObj || json.code !== 0) continue;
      const stockKey = Object.keys(dataObj).find(k => k.toLowerCase() === fullCode.toLowerCase());
      if (!stockKey) continue;
      const stock = dataObj[stockKey];
      const raw = (stock.data && stock.data.data) || [];
      if (!raw.length) continue;
      const qtObj = stock.qt || {};
      const qt = qtObj[stockKey] || [];
      const prevClose = qt[4] ? +qt[4] : null;
      const curPrice = qt[3] ? +qt[3] : null;
      const minutes = [];
      for (const line of raw) {
        const parts = line.split(/\s+/);
        if (parts.length < 4) continue;
        let time = parts[0];
        if (time.length < 4) time = time.padStart(4, '0'); // 规范化早盘 "930" -> "0930"
        const price = +parts[1];
        const vol = +parts[2];      // 股
        const amount = +parts[3];   // 元
        if (!price || isNaN(price)) continue;
        // 均价 = 累计成交额 / 累计成交量；单位异常时回退到现价
        let avgPrice = price;
        if (vol > 0 && amount > 0) {
          const rawAvg = amount / vol;
          if (Math.abs(rawAvg - price) / price < 0.5) avgPrice = rawAvg;
          else if (Math.abs(rawAvg / 100 - price) / price < 0.5) avgPrice = rawAvg / 100;
          else if (Math.abs(rawAvg * 100 - price) / price < 0.5) avgPrice = rawAvg * 100;
          else avgPrice = rawAvg;
        }
        minutes.push({ time, price, volume: vol, amount, avgPrice });
      }
      if (minutes.length) return { minutes, prevClose, currentPrice: curPrice };
    } catch (e) { /* retry */ }
    if (i < 2) await sleep(700);
  }
  return null;
}

/* ---------------------- 市场概览（腾讯指数） ---------------------- */
async function fetchMarketOverview() {
  const codes = ['sh000001', 'sz399001', 'sz399006', 'sz399106']; // 上证/深成/创业板/深证综指
  for (let i = 0; i < 2; i++) {
    try {
      let text;
      try { text = await fetchGBK('https://qt.gtimg.cn/q=' + codes.join(','), 8000); }
      catch (e) { text = await tencentJSONP('https://qt.gtimg.cn/q=' + codes.join(',')); }
      const indexes = [];
      for (const code of codes) {
        const m = text.match(new RegExp('v_' + code + '="([^"]+)"'));
        if (!m) continue;
        const f = m[1].split('~');
        if (f.length < 40) continue;
        indexes.push({
          code: f[2], name: f[1],
          point: +f[3],
          changePct: +f[32],
          amount: (+f[37] || 0) / 1e4      // 万元->亿
        });
      }
      if (indexes.length) {
        const sh = indexes.find(x => x.code === '000001');
        const sz = indexes.find(x => x.code === '399106');
        const total = (sh ? sh.amount : 0) + (sz ? sz.amount : 0);
        return { indexes, totalAmount: total };
      }
    } catch (e) { /* retry */ }
    if (i < 1) await sleep(500);
  }
  return null;
}

/* ---------------------- 板块资金流向（东财 clist） ---------------------- */
async function fetchMoneyFlow() {
  const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=60&po=1&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:2&fields=f2,f3,f6,f8,f12,f14,f62';
  let json = null;
  try { json = await fetchJSON(url, 'https://data.eastmoney.com/'); }
  catch (e) { try { json = await jsonp(url, 12000); } catch (e2) {} }
  if (!json || !json.data) return { inflow: [], outflow: [] };
  let diff = json.data.diff;
  if (!Array.isArray(diff)) diff = diff ? Object.values(diff) : [];
  const inflow = [], outflow = [];
  for (const d of diff) {
    const f62 = +d.f62 || 0;
    const item = {
      code: d.f12, name: d.f14,
      inflow: f62 / 1e8,
      changePct: +d.f3 || 0,
      amount: (+d.f6 || 0) / 1e8,
      turnover: +d.f8 || 0
    };
    if (f62 > 0) inflow.push(item); else if (f62 < 0) outflow.push(item);
  }
  inflow.sort((a, b) => b.inflow - a.inflow);
  outflow.sort((a, b) => a.inflow - b.inflow);
  return { inflow: inflow.slice(0, 10), outflow: outflow.slice(0, 10) };
}

/* ---------------------- 个股主动性与资金流（东财，尽力而为） ---------------------- */
async function fetchStockActiveData(secid) {
  const result = { outer: null, inner: null, mainInflow: null, bigInflow: null, superInflow: null, smallInflow: null,
    inflow: null, outflow: null, bigInflowAmt: null, bigOutflowAmt: null };
  // 1. 外盘/内盘 + 资金流明细（主力流入/流出 f135/f136、大单流入/流出 f139/f140、主力净流入 f62）
  const urlsOI = [
    'https://push2.eastmoney.com/api/qt/stock/get?secid=' + secid + '&fields=f49,f161,f62,f135,f136,f139,f140',
    'https://hsmarketwg.eastmoney.com/api/qt/stock/get?secid=' + secid + '&fields=f49,f161,f62,f135,f136,f139,f140'
  ];
  for (const url of urlsOI) {
    try {
      const json = await jsonp(url, 8000);
      if (json && json.data) {
        const d = json.data;
        if (d.f49 != null) result.outer = d.f49;
        if (d.f161 != null) result.inner = d.f161;
        if (d.f135 != null) result.inflow = d.f135 / 1e8;
        if (d.f136 != null) result.outflow = d.f136 / 1e8;
        if (d.f139 != null) result.bigInflowAmt = d.f139 / 1e8;
        if (d.f140 != null) result.bigOutflowAmt = d.f140 / 1e8;
        if (d.f62 != null) result.mainInflow = d.f62 / 1e8;
        break;
      }
    } catch (e) { /* next */ }
  }
  // 2. 资金流 fflow kline（当日累计）
  const fflowUrls = [
    'https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=1&klt=1&secid=' + secid + '&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56',
    'https://hsmarketwg.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=1&klt=1&secid=' + secid + '&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56'
  ];
  for (const url of fflowUrls) {
    try {
      const json = await jsonp(url, 10000);
      const klines = (json && json.data && json.data.klines) || [];
      if (klines.length) {
        const p = klines[klines.length - 1].split(',');
        if (p.length >= 6) {
          result.mainInflow = (+p[1] || 0) / 1e8;
          result.smallInflow = (+p[2] || 0) / 1e8;
          result.bigInflow = (+p[4] || 0) / 1e8;
          result.superInflow = (+p[5] || 0) / 1e8;
          break;
        }
      }
    } catch (e) { /* next */ }
  }
  return result;
}

/* ---------------------- 所属板块（push2 slist，同时含涨跌幅+主力净流入） ---------------------- */
// 东财 push2 slist/get：spt=1 行业、spt=2 概念、spt=3 地域；一次返回板块名+行情，支持 JSONP
async function fetchStockBoardsWithMarket(secid) {
  const result = { industry: [], concept: [], region: [] };
  const getJSON = async (url) => {
    try { return await fetchJSON(url, 'https://quote.eastmoney.com/'); }
    catch (e) { try { return await jsonp(url, 12000); } catch (e2) { return null; } }
  };
  const parseDiff = (json) => {
    let diff = (json && json.data && json.data.diff) || [];
    if (!Array.isArray(diff)) diff = Object.values(diff);
    return diff;
  };
  const groups = [
    { key: 'industry', spt: 1 },
    { key: 'concept', spt: 2 },
    { key: 'region', spt: 3 }
  ];
  for (const g of groups) {
    try {
      const url = 'https://push2.eastmoney.com/api/qt/slist/get?secid=' + secid + '&spt=' + g.spt + '&fltt=2&invt=2&fields=f12,f14,f3,f62&po=1&fid=f62&pz=50&np=1&pn=1';
      const json = await getJSON(url);
      for (const d of parseDiff(json)) {
        result[g.key].push({
          name: d.f14,
          code: d.f12,
          changePct: (+d.f3 || 0),
          mainInflow: (+d.f62 || 0) / 1e8
        });
      }
    } catch (e) { /* ignore */ }
  }
  return result;
}

function renderBoardCard(boards) {
  const el = document.getElementById('boardContent');
  if (!el) return;
  const sec = (title, rows) => {
    if (!rows || !rows.length) return '';
    const body = rows.map(b => {
      const up = b.changePct >= 0;
      const mUp = b.mainInflow >= 0;
      return `<div class="board-row">
        <span class="board-name" title="${esc(b.name)}">${esc(b.name)}</span>
        <span class="board-pct ${up ? 'up' : 'down'}">${up ? '+' : ''}${fmt(b.changePct)}%</span>
        <span class="board-flow ${mUp ? 'up' : 'down'}">${mUp ? '+' : ''}${fmt(b.mainInflow)}亿</span>
      </div>`;
    }).join('');
    return '<div class="board-sec">' + title + '</div>' + body;
  };
  let html = '';
  html += sec('行业板块', boards.industry);
  html += sec('概念板块', (boards.concept || []).slice(0, 12));
  html += sec('地域板块', (boards.region || []).slice(0, 5));
  if (!html) html = '<div style="color:var(--dim);font-size:12px;padding:8px 2px;">板块数据获取失败或暂不可用</div>';
  el.innerHTML = html;
}

async function loadAndRenderBoards(secid) {
  try {
    const boards = await fetchStockBoardsWithMarket(secid);
    renderBoardCard(boards);
  } catch (e) { /* ignore */ }
}

/* ---------------------- 搜索（东财 searchapi） ---------------------- */
// 拼音首字母映射（覆盖 A 股股票名常见用字）
const PINYIN_INITIAL_MAP = {
  '中':'z','国':'g','华':'h','银':'y','行':'h','证':'z','券':'q','保':'b','险':'x','茅':'m','台':'t','五':'w','粮':'l','液':'y',
  '宁':'n','德':'d','时':'s','代':'d','比':'b','亚':'y','迪':'d','平':'p','安':'a','招':'z','商':'s','科':'k','技':'j','电':'d','子':'z',
  '半':'b','导':'d','体':'t','材':'c','料':'l','药':'y','业':'y','生':'s','物':'w','能':'n','源':'y','新':'x','汽':'q','车':'c','医':'y',
  '疗':'l','金':'j','融':'r','地':'d','产':'c','钢':'g','铁':'t','煤':'m','炭':'t','石':'s','油':'y','化':'h','工':'g','机':'j','械':'x',
  '设':'s','备':'b','建':'j','筑':'z','交':'j','通':'t','运':'y','输':'s','航':'h','空':'k','天':'t','军':'j','软':'r','件':'j','信':'x',
  '息':'x','网':'w','络':'l','讯':'x','家':'j','食':'s','品':'p','饮':'y','酒':'j','乳':'r','制':'z','纺':'f','织':'z','服':'f','装':'z',
  '造':'z','纸':'z','印':'y','刷':'s','居':'j','零':'l','售':'s','批':'p','发':'f','贸':'m','易':'y','流':'l','港':'g','口':'k','城':'c',
  '投':'t','环':'h','水':'s','务':'w','燃':'r','气':'q','力':'l','核':'h','光':'g','伏':'f','风':'f','储':'c','锂':'l','池':'c','芯':'x',
  '片':'p','集':'j','成':'c','路':'l','显':'x','示':'s','面':'m','板':'b','学':'x','仪':'y','表':'b','检':'j','测':'c','认':'r','计':'j',
  '算':'s','云':'y','人':'r','智':'z','大':'d','数':'s','据':'j','联':'l','区':'q','块':'k','链':'l','游':'y','戏':'x','传':'c','媒':'m',
  '文':'w','影':'y','视':'s','出':'c','版':'b','教':'j','育':'y','培':'p','训':'x','旅':'l','店':'d','餐':'c','农':'n','林':'l','牧':'m',
  '渔':'y','种':'z','养':'y','殖':'z','饲':'s','兽':'s','肥':'f','程':'c','勘':'k','察':'c','监':'j','理':'l','咨':'z','询':'x','服':'f',
  '外':'w','包':'b','自':'z','动':'d','器':'q','无':'w','动':'d','船':'c','舶':'b','重':'z','武':'w','装':'z','互':'h','商':'s','创':'c',
  '上':'s','海':'h','深':'s','北':'b','京':'j','广':'g','东':'d','江':'j','苏':'s','浙':'z','福':'f','湖':'h','南':'n','山':'s','西':'x',
  '河':'h','川':'c','渝':'y','皖':'w','闽':'m','赣':'g','鲁':'l','豫':'y','鄂':'e','湘':'x','粤':'y','桂':'g','琼':'q','黔':'q','滇':'d',
  '藏':'z','陕':'s','甘':'g','青':'q','蒙':'m','疆':'j','澳':'a','光':'g','明':'m','康':'k','美':'m','丽':'l','智':'z','慧':'h','仁':'r',
  '恒':'h','瑞':'r','立':'l','永':'y','龙':'l','凤':'f','金':'j','海':'h','森':'s','正':'z','新':'x','隆':'l','泰':'t','达':'d','力':'l'
};
function getPinyinInitials(name) {
  let result = '';
  for (const ch of String(name || '')) {
    result += PINYIN_INITIAL_MAP[ch] || ch.toLowerCase();
  }
  return result.toLowerCase();
}

// 全市场股票代码表（东财 clist 一次性拉取，本地缓存，供中文/拼音/代码本地解析）
let allStocksCache = null;

// 内置常用股票代码表（不依赖网络搜索接口的兜底）
const BUILTIN_STOCKS = [
  ['600519','贵州茅台'],['000858','五粮液'],['000568','泸州老窖'],['600809','山西汾酒'],['002304','洋河股份'],
  ['300750','宁德时代'],['002594','比亚迪'],['601012','隆基绿能'],['300274','阳光电源'],['300014','亿纬锂能'],
  ['002460','赣锋锂业'],['002466','天齐锂业'],['601318','中国平安'],['600036','招商银行'],['601398','工商银行'],
  ['601939','建设银行'],['601288','农业银行'],['601988','中国银行'],['600030','中信证券'],['300059','东方财富'],
  ['688981','中芯国际'],['603501','韦尔股份'],['002371','北方华创'],['603986','兆易创新'],['300782','卓胜微'],
  ['300661','圣邦股份'],['600584','长电科技'],['002409','雅克科技'],['300346','南大光电'],['688126','沪硅产业'],
  ['600276','恒瑞医药'],['603259','药明康德'],['300760','迈瑞医疗'],['600436','片仔癀'],['300015','爱尔眼科'],
  ['300122','智飞生物'],['000661','长春高新'],['002415','海康威视'],['002475','立讯精密'],['000725','京东方A'],
  ['000063','中兴通讯'],['002230','科大讯飞'],['002049','紫光国微'],['000333','美的集团'],['000651','格力电器'],
  ['600690','海尔智家'],['600887','伊利股份'],['603288','海天味业'],['300999','金龙鱼'],['000895','双汇发展'],
  ['601888','中国中免'],['601633','长城汽车'],['600104','上汽集团'],['601238','广汽集团'],['601127','赛力斯'],
  ['601857','中国石油'],['600028','中国石化'],['600019','宝钢股份'],['601899','紫金矿业'],['601088','中国神华'],
  ['600309','万华化学'],['000002','万科A'],['600048','保利发展'],['001979','招商蛇口'],['002352','顺丰控股'],
  ['601668','中国建筑'],['601766','中国中车'],['601919','中远海控'],['600031','三一重工'],['002271','东方雨虹'],
  ['000100','TCL科技'],['600438','通威股份'],['002714','牧原股份'],['300498','温氏股份'],['600900','长江电力'],
  ['600585','海螺水泥'],['601601','中国太保'],['000001','平安银行'],['002142','宁波银行'],['601166','兴业银行'],
  ['600000','浦发银行'],['601088','中国神华'],['600050','中国联通'],['601728','中国电信'],['600941','中国移动'],
  ['601138','工业富联'],['688111','金山办公'],['002241','歌尔股份'],['603160','汇顶科技'],['300433','蓝思科技'],
  ['002812','恩捷股份'],['300124','汇川技术'],['002129','TCL中环'],['601615','明阳智能'],['002074','国轩高科']
].map(p => ({ code: p[0], name: p[1], market: /^(6|9|5)/.test(p[0]) ? 1 : 0 }));

async function fetchAllStocks() {
  if (allStocksCache && allStocksCache.length) return allStocksCache;
  // 1. localStorage 缓存（上次拉取成功的结果，持久化）
  try {
    const cached = JSON.parse(localStorage.getItem('allStocksCache') || '[]');
    if (cached.length > 1000) { allStocksCache = cached; return allStocksCache; }
  } catch (e) {}
  // 2. 腾讯全市场列表（一次拉取，GBK 编码，list_data 格式）
  const txUrl = 'https://stock.gtimg.cn/data/index.php?appn=rank&t=rankhs/all&p=1&o=0&l=6000&v=list_data';
  try {
    const text = await fetchGBK(txUrl, 15000);
    const m = text.match(/list_data="([^"]*)"/);
    if (m) {
      const list = [];
      const rows = m[1].split('|');
      for (const row of rows) {
        const f = row.split('~');
        if (f.length < 4) continue;
        const fullCode = f[1].toLowerCase();
        const name = f[2];
        const code = f[3];
        if (!/^(sh|sz)\d{6}$/.test(fullCode)) continue;
        if (!/^\d{6}$/.test(code)) continue;
        list.push({ code: code, name: name, market: fullCode.startsWith('sh') ? 1 : 0 });
      }
      if (list.length > 1000) {
        allStocksCache = list;
        try { localStorage.setItem('allStocksCache', JSON.stringify(list)); } catch (e) {}
        return allStocksCache;
      }
    }
  } catch (e) { /* fallthrough */ }
  // 3. 东财 clist 分页兜底
  const emList = [];
  for (let pn = 1; pn <= 12; pn++) {
    const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=' + pn + '&pz=500&po=1&np=1&fltt=2&invt=2&fid=f12&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f12,f14';
    let json = null;
    try { json = await fetchJSON(url, 'https://quote.eastmoney.com/'); }
    catch (e) { try { json = await jsonp(url, 12000); } catch (e2) {} }
    if (!json || !json.data || !json.data.diff) break;
    let diff = json.data.diff;
    if (!Array.isArray(diff)) diff = Object.values(diff);
    for (const d of diff) {
      const code = String(d.f12 || '');
      emList.push({ code: code, name: String(d.f14 || ''), market: /^(6|9|5)/.test(code) ? 1 : 0 });
    }
    if (diff.length < 500) break;
  }
  if (emList.length > 1000) {
    allStocksCache = emList;
    try { localStorage.setItem('allStocksCache', JSON.stringify(emList)); } catch (e) {}
    return allStocksCache;
  }
  allStocksCache = [];
  return allStocksCache;
}

// 本地股票搜索：中文名包含 / 代码 / 拼音首字母
function localSearchStocks(keyword, stocks) {
  const kw = String(keyword).trim();
  const lower = kw.toLowerCase();
  const results = [];
  for (const s of stocks) {
    const py = getPinyinInitials(s.name);
    if (s.name.indexOf(kw) >= 0 || s.code.indexOf(kw) >= 0 || py.indexOf(lower) >= 0) {
      results.push({
        code: s.code,
        market: s.market,
        name: s.name,
        fullCode: (s.market === 1 ? 'sh' : 'sz') + s.code,
        secid: (s.market === 1 ? '1.' : '0.') + s.code
      });
      if (results.length >= 10) break;
    }
  }
  return results;
}

async function searchStock(keyword) {
  // 1. 本地缓存代码表（已加载时最快）
  if (allStocksCache && allStocksCache.length) {
    const local = localSearchStocks(keyword, allStocksCache);
    if (local.length) return local;
  }
  // 2. 腾讯 smartbox 搜索（稳定，支持中文/代码/拼音）
  const t = await searchTencent(keyword);
  if (t.length) return t;
  // 3. 内置常用股票兜底（不依赖网络搜索接口，确保中文名一定能出结果）
  const builtin = localSearchStocks(keyword, BUILTIN_STOCKS);
  if (builtin.length) return builtin;
  // 4. 东财全市场列表（首次拉取，慢，成功后本地缓存）
  const all = await fetchAllStocks();
  if (all.length) {
    const local = localSearchStocks(keyword, all);
    if (local.length) return local;
  }
  const baseUrl = 'https://searchapi.eastmoney.com/api/suggest/get?input=' + encodeURIComponent(keyword) +
    '&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=8';
  const parse = (json) => {
    if (json && json.QuotationCodeTable && json.QuotationCodeTable.Data) {
      return json.QuotationCodeTable.Data
        .filter(d => (d.SecurityTypeName === 'A股' || d.SecurityTypeName === '沪A' || d.SecurityTypeName === '深A') && (d.Market === 'SH' || d.Market === 'SZ'))
        .map(d => ({
          code: d.Code,
          market: d.Market === 'SH' ? 1 : 0,
          name: d.Name,
          fullCode: (d.Market === 'SH' ? 'sh' : 'sz') + d.Code,
          secid: (d.Market === 'SH' ? '1.' : '0.') + d.Code
        }));
    }
    return [];
  };
  for (let i = 0; i < 2; i++) {
    try { const json = await jsonp(baseUrl, 8000); const r = parse(json); if (r.length) return r; } catch (e) {}
    try { const json = await fetchJSON(baseUrl); const r = parse(json); if (r.length) return r; } catch (e2) {}
    if (i < 1) await sleep(600);
  }
  return [];
}

// 腾讯股票搜索（smartbox，返回 v_hint="sh600519~贵州茅台~600519~...^..."，GBK 编码）
async function searchTencent(keyword) {
  const url = 'https://smartbox.gtimg.cn/s3/?v=2&q=' + encodeURIComponent(keyword) + '&t=all';
  for (let i = 0; i < 2; i++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const resp = await fetch(url, { signal: controller.signal, cache: 'no-cache' });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const buf = await resp.arrayBuffer();
      const text = new TextDecoder('gbk').decode(buf);
      const m = text.match(/v_hint="([^"]*)"/);
      if (!m) continue;
      const results = [];
      const items = m[1].split('^');
      for (const item of items) {
        const f = item.split('~');
        if (f.length < 3) continue;
        const fullCode = f[0].toLowerCase();
        const name = f[1];
        const code = f[2];
        if (!/^(sh|sz)\d{6}$/.test(fullCode)) continue;
        if (!/^\d{6}$/.test(code)) continue;
        results.push({
          code: code,
          market: fullCode.startsWith('sh') ? 1 : 0,
          name: name,
          fullCode: fullCode,
          secid: (fullCode.startsWith('sh') ? '1.' : '0.') + code
        });
        if (results.length >= 10) break;
      }
      if (results.length) return results;
    } catch (e) { /* try next */ }
    if (i < 1) await sleep(400);
  }
  return [];
}

/* ---------------------- 技术指标计算 ---------------------- */
function calcMA(data, period) {
  const result = new Array(data.length).fill(null);
  for (let i = period - 1; i < data.length; i++) {
    let sum = 0;
    for (let j = 0; j < period; j++) sum += data[i - j].close;
    result[i] = sum / period;
  }
  return result;
}
function calcEMA(data, period) {
  const result = new Array(data.length).fill(null);
  const k = 2 / (period + 1);
  let ema = data.slice(0, period).reduce((s, d) => s + d.close, 0) / period;
  result[period - 1] = ema;
  for (let i = period; i < data.length; i++) {
    ema = data[i].close * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
}
function calcMACD(data, fast, slow, signal) {
  fast = fast || 12; slow = slow || 26; signal = signal || 9;
  const emaFast = calcEMA(data, fast);
  const emaSlow = calcEMA(data, slow);
  const dif = data.map((_, i) => (emaFast[i] != null && emaSlow[i] != null) ? emaFast[i] - emaSlow[i] : null);
  const dea = new Array(data.length).fill(null);
  // DEA = DIF 的 EMA(signal)，初值采用前 signal 个 DIF 的 SMA（与同花顺/东财标准 MACD 一致，
  // 避免不同软件因初值算法不同导致的数值/金叉死叉观感差异）
  let deaVal = 0, firstIdx = -1, sum = 0, count = 0;
  for (let i = 0; i < dif.length; i++) {
    if (dif[i] != null) {
      if (firstIdx === -1) { firstIdx = i; sum = 0; count = 0; }
      sum += dif[i]; count++;
      if (count < signal) { dea[i] = null; }            // 前 signal 根仅用于平滑初值
      else if (count === signal) { deaVal = sum / signal; dea[i] = deaVal; }
      else { deaVal = dif[i] * (2 / (signal + 1)) + deaVal * (1 - 2 / (signal + 1)); dea[i] = deaVal; }
    }
  }
  const macd = dif.map((d, i) => (d != null && dea[i] != null) ? (d - dea[i]) * 2 : null);
  return { dif, dea, macd };
}
function calcRSI(data, period) {
  period = period || 14;
  const result = new Array(data.length).fill(null);
  if (data.length <= period) return result;
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const change = data[i].close - data[i - 1].close;
    if (change > 0) avgGain += change; else avgLoss += Math.abs(change);
  }
  avgGain /= period; avgLoss /= period;
  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < data.length; i++) {
    const change = data[i].close - data[i - 1].close;
    avgGain = (avgGain * (period - 1) + (change > 0 ? change : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (change < 0 ? Math.abs(change) : 0)) / period;
    result[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return result;
}
function calcKDJ(data, period, m1, m2) {
  period = period || 9; m1 = m1 || 3; m2 = m2 || 3;
  const k = new Array(data.length).fill(null);
  const d = new Array(data.length).fill(null);
  const j = new Array(data.length).fill(null);
  for (let i = period - 1; i < data.length; i++) {
    let highest = -Infinity, lowest = Infinity;
    for (let t = i - period + 1; t <= i; t++) {
      if (data[t].high > highest) highest = data[t].high;
      if (data[t].low < lowest) lowest = data[t].low;
    }
    const rsv = lowest === highest ? 50 : ((data[i].close - lowest) / (highest - lowest)) * 100;
    if (i === period - 1) {
      k[i] = (rsv + 2 * 50) / 3;
      d[i] = (k[i] + 2 * 50) / 3;
    } else {
      k[i] = (rsv + (m1 - 1) * k[i - 1]) / m1;
      d[i] = (k[i] + (m2 - 1) * d[i - 1]) / m2;
    }
    j[i] = 3 * k[i] - 2 * d[i];
  }
  return { k, d, j };
}
function calcBollinger(data, period, multiplier) {
  period = period || 20; multiplier = multiplier || 2;
  const mid = calcMA(data, period);
  const upper = new Array(data.length).fill(null);
  const lower = new Array(data.length).fill(null);
  for (let i = period - 1; i < data.length; i++) {
    let sumSq = 0;
    for (let j = 0; j < period; j++) sumSq += Math.pow(data[i - j].close - mid[i], 2);
    const std = Math.sqrt(sumSq / period);
    upper[i] = mid[i] + multiplier * std;
    lower[i] = mid[i] - multiplier * std;
  }
  return { mid, upper, lower };
}
function calcOBV(data) {
  const obv = new Array(data.length).fill(0);
  for (let i = 1; i < data.length; i++) {
    if (data[i].close > data[i - 1].close) obv[i] = obv[i - 1] + data[i].volume;
    else if (data[i].close < data[i - 1].close) obv[i] = obv[i - 1] - data[i].volume;
    else obv[i] = obv[i - 1];
  }
  return obv;
}

// ATR 真实波幅（Wilder 平滑，衡量波动率）
function calcATR(data, period) {
  period = period || 14;
  const atr = new Array(data.length).fill(null);
  if (data.length < 1) return atr;
  let prevAtr = data[0].high - data[0].low;
  atr[0] = prevAtr;
  for (let i = 1; i < data.length; i++) {
    const tr = Math.max(
      data[i].high - data[i].low,
      Math.abs(data[i].high - data[i - 1].close),
      Math.abs(data[i].low - data[i - 1].close)
    );
    prevAtr = (prevAtr * (period - 1) + tr) / period;
    atr[i] = prevAtr;
  }
  return atr;
}

// ADX 趋势强度（>25 有明确趋势，<20 震荡）
function calcADX(data, period) {
  period = period || 14;
  const n = data.length;
  const plusDM = new Array(n).fill(0);
  const minusDM = new Array(n).fill(0);
  const trArr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = data[i].high - data[i - 1].high;
    const down = data[i - 1].low - data[i].low;
    plusDM[i] = (up > down && up > 0) ? up : 0;
    minusDM[i] = (down > up && down > 0) ? down : 0;
    trArr[i] = Math.max(
      data[i].high - data[i].low,
      Math.abs(data[i].high - data[i - 1].close),
      Math.abs(data[i].low - data[i - 1].close)
    );
  }
  const smooth = (arr) => {
    const res = new Array(n).fill(0);
    let sum = 0;
    for (let i = 1; i <= period && i < n; i++) sum += arr[i];
    if (period < n) res[period] = sum;
    for (let i = period + 1; i < n; i++) res[i] = res[i - 1] - res[i - 1] / period + arr[i];
    return res;
  };
  const atr = smooth(trArr);
  const sPlus = smooth(plusDM);
  const sMinus = smooth(minusDM);
  const plusDI = new Array(n).fill(null);
  const minusDI = new Array(n).fill(null);
  const dx = new Array(n).fill(null);
  for (let i = period; i < n; i++) {
    if (atr[i] > 0) {
      plusDI[i] = sPlus[i] / atr[i] * 100;
      minusDI[i] = sMinus[i] / atr[i] * 100;
      const sumDI = plusDI[i] + minusDI[i];
      if (sumDI > 0) dx[i] = Math.abs(plusDI[i] - minusDI[i]) / sumDI * 100;
    }
  }
  const adx = new Array(n).fill(null);
  let sum = 0, cnt = 0;
  for (let i = period; i < period * 2 && i < n; i++) {
    if (dx[i] != null) { sum += dx[i]; cnt++; }
  }
  if (cnt > 0) adx[period * 2 - 1] = sum / cnt;
  for (let i = period * 2; i < n; i++) {
    if (adx[i - 1] != null && dx[i] != null) adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period;
  }
  return { adx, plusDI, minusDI };
}

function computeIndicators(data) {
  const macd = calcMACD(data);
  const kdj = calcKDJ(data);
  const boll = calcBollinger(data);
  const adxR = calcADX(data, 14);
  return {
    ma5: calcMA(data, 5), ma10: calcMA(data, 10), ma20: calcMA(data, 20), ma60: calcMA(data, 60),
    dif: macd.dif, dea: macd.dea, macd: macd.macd,
    rsi6: calcRSI(data, 6), rsi12: calcRSI(data, 12), rsi14: calcRSI(data, 14), rsi24: calcRSI(data, 24),
    kdjK: kdj.k, kdjD: kdj.d, kdjJ: kdj.j,
    bollMid: boll.mid, bollUpper: boll.upper, bollLower: boll.lower,
    obv: calcOBV(data),
    atr: calcATR(data, 14),
    adx: adxR.adx, plusDI: adxR.plusDI, minusDI: adxR.minusDI
  };
}

/* ---------------------- 强弱评分（6维度加权） ---------------------- */
function calcStrengthScore(data, indicators) {
  const last = data.length - 1;
  const scores = {};
  // 1. 均线趋势 (25)
  const ma5 = indicators.ma5[last], ma10 = indicators.ma10[last], ma20 = indicators.ma20[last], ma60 = indicators.ma60[last];
  let trendScore = 10;
  if (ma5 != null && ma10 != null && ma20 != null && ma60 != null) {
    if (ma5 > ma10 && ma10 > ma20 && ma20 > ma60) trendScore = 25;
    else if (ma5 > ma10 && ma10 > ma20) trendScore = 20;
    else if (ma5 > ma10) trendScore = 16;
    else if (ma5 < ma10 && ma10 < ma20 && ma20 < ma60) trendScore = 5;
    else if (ma5 < ma10 && ma10 < ma20) trendScore = 8;
    else trendScore = 12;
  }
  scores.trend = trendScore;
  // 2. MACD动能 (20)
  const dif = indicators.dif[last], dea = indicators.dea[last], macd = indicators.macd[last];
  let macdScore = 10;
  if (dif != null && dea != null) {
    if (dif > dea && dif > 0 && macd > 0 && indicators.macd[last - 1] != null && macd > indicators.macd[last - 1]) macdScore = 20;
    else if (dif > dea && dif > 0) macdScore = 18;
    else if (dif > 0) macdScore = 14;
    else if (dif > dea) macdScore = 12;
    else if (dif < 0) macdScore = 5;
    else macdScore = 8;
  }
  scores.macd = macdScore;
  // 3. RSI强度 (15)
  const rsi = indicators.rsi14[last];
  let rsiScore = 8;
  if (rsi != null) {
    if (rsi >= 50 && rsi < 70) rsiScore = 15;
    else if (rsi >= 70 && rsi < 80) rsiScore = 12;
    else if (rsi >= 30 && rsi < 50) rsiScore = 9;
    else if (rsi < 30) rsiScore = 5;
    else rsiScore = 7;
  }
  scores.rsi = rsiScore;
  // 4. 成交量配合 (15)
  const recentVol = data.slice(-5);
  const avgVol = recentVol.length ? recentVol.reduce((s, d) => s + (d.volume || 0), 0) / recentVol.length : 0;
  const prevVol = data.slice(-10, -5);
  const prevAvgVol = prevVol.length ? prevVol.reduce((s, d) => s + (d.volume || 0), 0) / prevVol.length : avgVol;
  const priceUp = data[last].close > data[last - 5].close;
  const volUp = avgVol > prevAvgVol * 1.1;
  let volScore = 10;
  if (priceUp && volUp) volScore = 15;
  else if (priceUp && !volUp) volScore = 12;
  else if (!priceUp && volUp) volScore = 6;
  else volScore = 8;
  scores.volume = volScore;
  // 5. 布林位置 (10)
  const bollM = indicators.bollMid[last], bollU = indicators.bollUpper[last], bollL = indicators.bollLower[last];
  let bollScore = 6;
  if (bollM != null && bollU != null && bollL != null && bollU > bollL) {
    const pos = (data[last].close - bollL) / (bollU - bollL);
    if (pos >= 0.5 && pos < 0.8) bollScore = 10;
    else if (pos >= 0.8) bollScore = 8;
    else if (pos >= 0.3 && pos < 0.5) bollScore = 6;
    else bollScore = 4;
  }
  scores.boll = bollScore;
  // 6. 近期涨幅 (15)
  let pctScore = 10;
  if (data.length >= 20) {
    const pct5 = (data[last].close - data[last - 5].close) / data[last - 5].close * 100;
    const pct10 = (data[last].close - data[last - 10].close) / data[last - 10].close * 100;
    const pct20 = (data[last].close - data[last - 20].close) / data[last - 20].close * 100;
    const avgPct = pct5 * 0.5 + pct10 * 0.3 + pct20 * 0.2;
    if (avgPct > 10) pctScore = 15;
    else if (avgPct > 5) pctScore = 14;
    else if (avgPct > 0) pctScore = 12;
    else if (avgPct > -5) pctScore = 8;
    else pctScore = 5;
  }
  scores.pct = pctScore;

  // 7. 当日涨跌约束：综合评分反映"中期趋势强度"，但当日大幅波动需单独计入，
  //    避免"当日大跌却评强势"的观感矛盾（评分≠当日买卖建议）
  const todayPct = (data[last] && data[last].changePct != null) ? data[last].changePct : 0;
  let todayAdj = 0;
  if (todayPct <= -5) todayAdj = -12;
  else if (todayPct <= -3) todayAdj = -8;
  else if (todayPct <= -1.5) todayAdj = -4;
  else if (todayPct >= 5) todayAdj = 3;
  else if (todayPct >= 3) todayAdj = 2;
  scores.today = todayAdj;

  let total = scores.trend + scores.macd + scores.rsi + scores.volume + scores.boll + scores.pct + todayAdj;
  total = Math.max(0, Math.min(100, Math.round(total)));
  let grade, gradeColor, star;
  if (total >= 80) { grade = '强势'; gradeColor = 'var(--red)'; star = '⭐⭐⭐⭐⭐'; }
  else if (total >= 60) { grade = '偏强'; gradeColor = 'var(--orange)'; star = '⭐⭐⭐⭐'; }
  else if (total >= 40) { grade = '中性'; gradeColor = 'var(--sub)'; star = '⭐⭐⭐'; }
  else if (total >= 20) { grade = '偏弱'; gradeColor = 'var(--green)'; star = '⭐⭐'; }
  else { grade = '弱势'; gradeColor = 'var(--green)'; star = '⭐'; }

  // 评级与当日走势的语义提示，消解"强弱评分 vs 当日涨跌"的观感冲突
  let note = '';
  if (total >= 80 && todayPct < -1) note = '中期趋势强，但当日回调 ' + todayPct.toFixed(2) + '%';
  else if (total >= 60 && todayPct <= -3) note = '中期偏强，当日明显走弱';
  else if (todayPct > 3 && total < 50) note = '当日强势，但中期趋势偏弱';

  const signals = [];
  [['短', 5], ['中', 10], ['长', 20]].forEach(([period, lookback]) => {
    if (data.length > lookback) {
      const maShort = indicators['ma' + lookback] && indicators['ma' + lookback][last];
      const pricePos = maShort != null ? data[last].close - maShort : 0;
      const recentPct = (data[last].close - data[last - lookback].close) / data[last - lookback].close * 100;
      if (pricePos > 0 && recentPct > 0 && indicators.dif[last] > indicators.dea[last]) signals.push({ period, action: '买入', cls: 'tag-buy' });
      else if (pricePos < 0 && recentPct < -3) signals.push({ period, action: '卖出', cls: 'tag-sell' });
      else signals.push({ period, action: '持有', cls: 'tag-hold' });
    }
  });
  return { total, scores, grade, gradeColor, star, signals, note };
}

/* ---------------------- 砸盘出货风险（5维度） ---------------------- */
function calcDumpRisk(data, indicators) {
  const last = data.length - 1;
  const d = data[last];
  const prev = data[last - 1] || d;
  const scores = {};
  // 1. 价格跌幅 (30)
  const pct = d.changePct != null ? d.changePct : (prev.close ? (d.close - prev.close) / prev.close * 100 : 0);
  let pctScore = 0;
  if (pct < -7) pctScore = 30;
  else if (pct < -5) pctScore = 25;
  else if (pct < -3) pctScore = 20;
  else if (pct < -1) pctScore = 10;
  else if (pct < 0) pctScore = 5;
  scores.decline = pctScore;
  // 2. 放量下跌 (25)
  let volScore = 0;
  if (pct < 0) {
    const recent5Vol = data.slice(-6, -1).reduce((s, k) => s + k.volume, 0) / 5;
    const volRatio = recent5Vol > 0 ? d.volume / recent5Vol : 1;
    if (volRatio > 2.5) volScore = 25;
    else if (volRatio > 1.8) volScore = 20;
    else if (volRatio > 1.3) volScore = 15;
    else if (volRatio > 1.0) volScore = 8;
    else volScore = 3;
  }
  scores.volume = volScore;
  // 3. 振幅杀跌 (15)
  const amplitude = d.amplitude || (prev.close ? (d.high - d.low) / prev.close * 100 : 0);
  let ampScore = 0;
  if (d.close < d.open) {
    if (amplitude > 8) ampScore = 15;
    else if (amplitude > 5) ampScore = 12;
    else if (amplitude > 3) ampScore = 8;
    else ampScore = 4;
  } else ampScore = 2;
  scores.amplitude = ampScore;
  // 4. 连续阴线 (15)
  let streak = 0;
  for (let i = last; i >= 0; i--) {
    if (data[i].close < data[i].open) streak++; else break;
  }
  let streakScore = 0;
  if (streak >= 5) streakScore = 15;
  else if (streak >= 3) streakScore = 10;
  else if (streak >= 2) streakScore = 5;
  else if (streak >= 1) streakScore = 3;
  scores.streak = streakScore;
  // 5. 均线破位 (15)
  let breakout = 0;
  const price = d.close;
  if (indicators.ma5[last] != null && price < indicators.ma5[last]) breakout++;
  if (indicators.ma10[last] != null && price < indicators.ma10[last]) breakout++;
  if (indicators.ma20[last] != null && price < indicators.ma20[last]) breakout++;
  let breakScore = 0;
  if (breakout >= 3) breakScore = 15;
  else if (breakout >= 2) breakScore = 12;
  else if (breakout >= 1) breakScore = 6;
  scores.breakout = breakScore;

  const total = scores.decline + scores.volume + scores.amplitude + scores.streak + scores.breakout;
  let level, levelClass, icon;
  if (total >= 70) { level = '高度疑似砸盘出货'; levelClass = 'risk-high'; icon = '🔴'; }
  else if (total >= 45) { level = '较高风险，需警惕'; levelClass = 'risk-mid'; icon = '🟠'; }
  else if (total >= 25) { level = '需关注'; levelClass = 'risk-mid'; icon = '🟡'; }
  else if (total >= 10) { level = '低风险'; levelClass = 'risk-low'; icon = '🟢'; }
  else { level = '正常，无明显砸盘迹象'; levelClass = 'risk-normal'; icon = '✅'; }
  return { total, scores, level, levelClass, icon, amplitude, streak };
}

/* ---------------------- 追高/过热风险（与砸盘风险对称） ---------------------- */
function calcChaseRisk(data, indicators) {
  const last = data.length - 1;
  const d = data[last];
  const scores = {};

  // 1. 短期涨幅过热（35分）
  let pct5 = 0, pct10 = 0, pct20 = 0;
  if (data.length >= 6) pct5 = (d.close - data[last - 5].close) / data[last - 5].close * 100;
  if (data.length >= 11) pct10 = (d.close - data[last - 10].close) / data[last - 10].close * 100;
  if (data.length >= 21) pct20 = (d.close - data[last - 20].close) / data[last - 20].close * 100;
  let pctScore = 0;
  if (pct5 > 20 || pct10 > 30 || pct20 > 40) pctScore = 35;
  else if (pct5 > 12 || pct10 > 20 || pct20 > 28) pctScore = 28;
  else if (pct5 > 8 || pct10 > 12 || pct20 > 18) pctScore = 20;
  else if (pct5 > 5 || pct10 > 8 || pct20 > 12) pctScore = 12;
  else if (pct5 > 3) pctScore = 5;
  scores.pct = pctScore;

  // 2. 乖离率 BIAS（偏离20日线，25分）
  const ma20 = indicators.ma20[last];
  let bias = 0;
  if (ma20 != null && ma20 > 0) bias = (d.close - ma20) / ma20 * 100;
  let biasScore = 0;
  if (bias > 18) biasScore = 25;
  else if (bias > 13) biasScore = 20;
  else if (bias > 10) biasScore = 15;
  else if (bias > 7) biasScore = 10;
  else if (bias > 5) biasScore = 5;
  scores.bias = biasScore;

  // 3. RSI 超买（20分）
  const rsi = indicators.rsi14[last];
  let rsiScore = 0;
  if (rsi != null) {
    if (rsi > 85) rsiScore = 20;
    else if (rsi > 80) rsiScore = 16;
    else if (rsi > 75) rsiScore = 12;
    else if (rsi > 70) rsiScore = 8;
    else if (rsi > 65) rsiScore = 4;
  }
  scores.rsi = rsiScore;

  // 4. 天量长上影（见顶信号，20分）
  let volumeScore = 0;
  const recent5Vol = data.slice(-6, -1).reduce((s, k) => s + k.volume, 0) / 5;
  const volRatio = recent5Vol > 0 ? d.volume / recent5Vol : 1;
  const range = d.high - d.low || 1;
  const upperShadow = (d.high - Math.max(d.open, d.close)) / range;
  if (volRatio > 2.5 && upperShadow > 0.4) volumeScore = 20;
  else if (volRatio > 2 && upperShadow > 0.3) volumeScore = 15;
  else if (volRatio > 1.8) volumeScore = 10;
  else if (volRatio > 1.3) volumeScore = 5;
  scores.volume = volumeScore;

  const total = scores.pct + scores.bias + scores.rsi + scores.volume;
  let level, levelClass, icon;
  if (total >= 70) { level = '严重追高，警惕见顶'; levelClass = 'risk-high'; icon = '🔴'; }
  else if (total >= 50) { level = '明显过热，勿追高'; levelClass = 'risk-mid'; icon = '🟠'; }
  else if (total >= 30) { level = '偏热，谨慎追涨'; levelClass = 'risk-mid'; icon = '🟡'; }
  else if (total >= 15) { level = '温和，尚可'; levelClass = 'risk-low'; icon = '🟢'; }
  else { level = '无过热，正常'; levelClass = 'risk-normal'; icon = '✅'; }

  return { total, scores, level, levelClass, icon, pct5, pct10, pct20, bias, rsi, volRatio };
}

/* ---------------------- 量价资金 + 主力分歧度 ---------------------- */
function calcMoneyFlow(data, quote, activeData) {
  const last5 = data.slice(-5);
  const last = data[data.length - 1] || {};
  const prev = data[data.length - 2] || last;
  const avg5vol = last5.reduce((s, d) => s + (d.volume || 0), 0) / Math.max(1, last5.length);
  const kVolRatio = avg5vol > 0 ? (last.volume || 0) / avg5vol : 1;
  const priceUp = (last.close || 0) >= (prev.close || 0);
  const volUp = (last.volume || 0) > (prev.volume || 0);

  const q = quote || {};
  const act = activeData || {};
  const mainInflow = act.mainInflow != null ? act.mainInflow : (q.f62 != null && !isNaN(q.f62) ? q.f62 / 1e8 : null);
  const superInflow = act.superInflow != null ? act.superInflow : (q.f66 != null && !isNaN(q.f66) ? q.f66 / 1e8 : null);
  const bigInflow = act.bigInflow != null ? act.bigInflow : (q.f64 != null && !isNaN(q.f64) ? q.f64 / 1e8 : null);
  const midSmallInflow = (mainInflow != null && superInflow != null && bigInflow != null)
    ? mainInflow - superInflow - bigInflow : null;
  const outer = act.outer != null ? act.outer : (q.f7 != null ? q.f7 : null);
  const inner = act.inner != null ? act.inner : (q.f8 != null ? q.f8 : null);
  const activeRatio = (outer != null && inner != null && inner > 0) ? outer / inner : null;
  const realRatio = q.f168 > 0 ? q.f168 : kVolRatio;
  // 资金流入/流出/净流入（亿元）：优先东财主力流入/流出明细，兜底腾讯外盘/内盘×现价换算
  const price = q.f43 != null ? q.f43 : last.close;
  const inflow = act.inflow != null ? act.inflow
    : (outer != null && price > 0 ? outer * 100 * price / 1e8 : null);
  const outflow = act.outflow != null ? act.outflow
    : (inner != null && price > 0 ? inner * 100 * price / 1e8 : null);
  const netInflow = (inflow != null && outflow != null) ? inflow - outflow : null;
  // 万手大单：东财大单流入+流出金额 ÷ 均价 ÷ 100股/手 ÷ 10000
  let bigHands = null;
  if (act.bigInflowAmt != null && act.bigOutflowAmt != null) {
    const avgPrice = q.f51 > 0 ? q.f51 : price;
    if (avgPrice > 0) bigHands = (act.bigInflowAmt + act.bigOutflowAmt) * 1e8 / avgPrice / 100 / 10000;
  }
  const volRatio = kVolRatio;

  // 量价形态分类
  let pvPattern = { label: '平量整理', dot: 'warn', color: '#f0b90b' };
  if (volRatio >= 1.5) {
    if (priceUp) pvPattern = { label: '放量上涨', dot: 'ok', color: '#ff4d4f' };
    else pvPattern = { label: '放量下跌', dot: 'bad', color: '#00c48c' };
  } else if (volRatio < 0.8) {
    if (priceUp) pvPattern = { label: '缩量上涨', dot: 'warn', color: '#f0b90b' };
    else pvPattern = { label: '缩量下跌', dot: 'warn', color: '#f0b90b' };
  } else {
    if (priceUp) pvPattern = { label: '平量上涨', dot: 'ok', color: '#ff4d4f' };
    else pvPattern = { label: '平量下跌', dot: 'warn', color: '#f0b90b' };
  }

  // 主力分歧度（0-100）
  const todayChangePct = last.changePct != null ? last.changePct
    : (prev.close ? (last.close - prev.close) / prev.close * 100 : 0);
  const divReasons = [];
  let divergence = 0;
  const pvL = pvPattern.label;
  if (pvL === '放量上涨' || pvL === '缩量下跌') { /* 一致 */ }
  else if (pvL === '平量上涨' || pvL === '平量下跌' || pvL === '平量整理') { divergence += 10; divReasons.push('量价中性'); }
  else if (pvL === '缩量上涨') { divergence += 30; divReasons.push('缩量上涨，上攻乏力'); }
  else if (pvL === '放量下跌') { divergence += 35; divReasons.push('放量下跌，抛压分歧'); }
  if (volRatio >= 1.5 && Math.abs(todayChangePct) < 1) { divergence += 40; divReasons.push('放量滞涨，多空激战'); }
  if (mainInflow != null) {
    if ((mainInflow > 0) !== (todayChangePct > 0)) { divergence += 30; divReasons.push('主力资金与价格背离'); }
  }
  if (activeRatio != null) {
    if (activeRatio >= 0.9 && activeRatio <= 1.1) { divergence += 20; divReasons.push('买卖力量拉锯'); }
    else if (activeRatio >= 0.85 && activeRatio <= 1.15) { divergence += 10; }
  }
  if (superInflow != null && bigInflow != null) {
    if ((superInflow > 0) !== (bigInflow > 0)) { divergence += 10; divReasons.push('超大单与大单反向'); }
  }
  divergence = Math.max(0, Math.min(100, divergence));
  let divLevel, divDot, divColor;
  if (divergence >= 75) { divLevel = '严重分歧'; divDot = 'bad'; divColor = '#00c48c'; }
  else if (divergence >= 50) { divLevel = '明显分歧'; divDot = 'warn'; divColor = '#f0b90b'; }
  else if (divergence >= 25) { divLevel = '轻度分歧'; divDot = 'warn'; divColor = '#f0b90b'; }
  else { divLevel = '主力一致'; divDot = 'ok'; divColor = '#ff4d4f'; }
  const divergenceInfo = { score: divergence, level: divLevel, dot: divDot, color: divColor, reasons: divReasons };

  // 信号集合
  const signals = [];
  signals.push({ dot: divDot, text: '主力分歧度 ' + divergence + ' 分（' + divLevel + '）' });
  signals.push({ dot: pvPattern.dot, text: '量价形态：' + pvPattern.label });
  if (realRatio >= 2) signals.push({ dot: 'ok', text: '放量上攻（量比 ' + realRatio.toFixed(2) + '）' });
  else if (realRatio >= 1.2) signals.push({ dot: 'ok', text: '温和放量（量比 ' + realRatio.toFixed(2) + '）' });
  else if (realRatio < 0.6) signals.push({ dot: 'warn', text: '缩量整理（量比 ' + realRatio.toFixed(2) + '）' });
  else signals.push({ dot: 'warn', text: '量能正常（量比 ' + realRatio.toFixed(2) + '）' });
  if (priceUp && volUp) signals.push({ dot: 'ok', text: '量价齐升，趋势向好' });
  else if (priceUp && !volUp) signals.push({ dot: 'warn', text: '价升量缩，上涨乏力' });
  else if (!priceUp && volUp) signals.push({ dot: 'bad', text: '价跌量增，恐慌出货' });
  else signals.push({ dot: 'warn', text: '价跌量缩，缩量回调' });
  if (mainInflow != null) {
    if (mainInflow > 0.5) signals.push({ dot: 'ok', text: '主力净流入 +' + mainInflow.toFixed(2) + '亿' });
    else if (mainInflow < -0.5) signals.push({ dot: 'bad', text: '主力净流出 ' + mainInflow.toFixed(2) + '亿' });
    else signals.push({ dot: 'warn', text: '主力资金基本平衡 (' + (mainInflow >= 0 ? '+' : '') + mainInflow.toFixed(2) + '亿)' });
  }

  return {
    volRatio, realRatio, pvPattern, divergenceInfo, signals,
    mainInflow, superInflow, bigInflow, midSmallInflow,
    outer, inner, activeRatio, amount: q.f48 != null ? q.f48 / 1e8 : null,
    inflow, outflow, netInflow, bigHands
  };
}

/* ---------------------- 交易决策引擎 ---------------------- */
function calcTradingSignal(data, indicators, scoreResult, dumpRisk, chaseRisk, moneyFlow) {
  const last = data.length - 1;
  const d = data[last];
  const reasons = [];
  let score = 50;

  // 看涨/看跌因素
  if (scoreResult.total >= 80) { score += 20; reasons.push({ tag: 'bull', text: '强弱评分 ' + scoreResult.total + ' 分（' + scoreResult.grade + '）' }); }
  else if (scoreResult.total >= 60) { score += 12; reasons.push({ tag: 'bull', text: '强弱评分 ' + scoreResult.total + ' 分（' + scoreResult.grade + '）' }); }
  else if (scoreResult.total >= 40) { score += 4; reasons.push({ tag: 'neutral', text: '强弱评分 ' + scoreResult.total + ' 分（' + scoreResult.grade + '）' }); }
  else { score -= 12; reasons.push({ tag: 'bear', text: '强弱评分 ' + scoreResult.total + ' 分（' + scoreResult.grade + '）' }); }

  const pattern = moneyFlow.pvPattern ? moneyFlow.pvPattern.label : '';
  if (pattern === '放量上涨') { score += 12; reasons.push({ tag: 'bull', text: '量价形态：放量上涨，主力进场' }); }
  else if (pattern === '平量上涨') { score += 6; reasons.push({ tag: 'bull', text: '量价形态：平量上涨' }); }
  else if (pattern === '缩量上涨') { score += 2; reasons.push({ tag: 'neutral', text: '量价形态：缩量上涨，力度不足' }); }
  else if (pattern === '放量下跌') { score -= 12; reasons.push({ tag: 'bear', text: '量价形态：放量下跌，恐慌出货' }); }
  else if (pattern === '平量下跌') { score -= 6; reasons.push({ tag: 'bear', text: '量价形态：平量下跌' }); }
  else if (pattern === '缩量下跌') { score -= 2; reasons.push({ tag: 'neutral', text: '量价形态：缩量下跌' }); }

  if (moneyFlow.mainInflow != null) {
    if (moneyFlow.mainInflow > 1) { score += 12; reasons.push({ tag: 'bull', text: '主力净流入 +' + moneyFlow.mainInflow.toFixed(2) + '亿' }); }
    else if (moneyFlow.mainInflow > 0.5) { score += 8; reasons.push({ tag: 'bull', text: '主力净流入 +' + moneyFlow.mainInflow.toFixed(2) + '亿' }); }
    else if (moneyFlow.mainInflow < -1) { score -= 12; reasons.push({ tag: 'bear', text: '主力净流出 ' + moneyFlow.mainInflow.toFixed(2) + '亿' }); }
    else if (moneyFlow.mainInflow < -0.5) { score -= 8; reasons.push({ tag: 'bear', text: '主力净流出 ' + moneyFlow.mainInflow.toFixed(2) + '亿' }); }
  }

  const dif = indicators.dif[last], dea = indicators.dea[last], macd = indicators.macd[last];
  const macdPrev = indicators.macd[last - 1];
  if (dif != null && dea != null) {
    if (dif > dea) { score += 8; reasons.push({ tag: 'bull', text: 'MACD 金叉（DIF>DEA）' }); }
    else { score -= 8; reasons.push({ tag: 'bear', text: 'MACD 死叉（DIF<DEA）' }); }
    if (macd != null && macdPrev != null && macd > macdPrev) { score += 4; reasons.push({ tag: 'bull', text: 'MACD 柱放大，动能增强' }); }
    else if (macd != null && macdPrev != null && macd < macdPrev) { score -= 4; reasons.push({ tag: 'bear', text: 'MACD 柱收缩，动能减弱' }); }
  }

  const ma5 = indicators.ma5[last], ma10 = indicators.ma10[last], ma20 = indicators.ma20[last];
  if (ma5 != null && ma10 != null && ma20 != null) {
    if (ma5 > ma10 && ma10 > ma20) { score += 8; reasons.push({ tag: 'bull', text: '均线多头排列（MA5>MA10>MA20）' }); }
    else if (ma5 < ma10 && ma10 < ma20) { score -= 8; reasons.push({ tag: 'bear', text: '均线空头排列（MA5<MA10<MA20）' }); }
  }

  const rsi = indicators.rsi14[last];
  if (rsi != null) {
    if (rsi >= 70) { score -= 5; reasons.push({ tag: 'bear', text: 'RSI ' + rsi.toFixed(1) + ' 超买，回调风险' }); }
    else if (rsi < 30) { score -= 3; reasons.push({ tag: 'neutral', text: 'RSI ' + rsi.toFixed(1) + ' 超卖，可能反弹' }); }
    else if (rsi >= 50) { score += 4; reasons.push({ tag: 'bull', text: 'RSI ' + rsi.toFixed(1) + ' 强势区' }); }
  }

  if (dumpRisk && dumpRisk.total != null) {
    if (dumpRisk.total >= 70) { score -= 25; reasons.push({ tag: 'bear', text: '砸盘风险 ' + dumpRisk.total + ' 分（' + dumpRisk.level + '）' }); }
    else if (dumpRisk.total >= 50) { score -= 15; reasons.push({ tag: 'bear', text: '砸盘风险 ' + dumpRisk.total + ' 分（' + dumpRisk.level + '）' }); }
    else if (dumpRisk.total >= 30) { score -= 8; reasons.push({ tag: 'neutral', text: '砸盘风险 ' + dumpRisk.total + ' 分（' + dumpRisk.level + '）' }); }
  }

  if (chaseRisk && chaseRisk.total != null) {
    if (chaseRisk.total >= 70) { score -= 20; reasons.push({ tag: 'bear', text: '追高风险 ' + chaseRisk.total + ' 分（' + chaseRisk.level + '）' }); }
    else if (chaseRisk.total >= 50) { score -= 12; reasons.push({ tag: 'bear', text: '追高风险 ' + chaseRisk.total + ' 分（' + chaseRisk.level + '）' }); }
    else if (chaseRisk.total >= 30) { score -= 5; reasons.push({ tag: 'neutral', text: '追高风险 ' + chaseRisk.total + ' 分（' + chaseRisk.level + '）' }); }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  let action, actionClass, actionColor;
  if (score >= 80) { action = '强烈买入'; actionClass = 'buy-strong'; actionColor = '#ff4d4f'; }
  else if (score >= 65) { action = '买入'; actionClass = 'buy'; actionColor = '#ff4d4f'; }
  else if (score >= 45) { action = '观望'; actionClass = 'hold'; actionColor = '#f0b90b'; }
  else if (score >= 30) { action = '卖出'; actionClass = 'sell'; actionColor = '#00c48c'; }
  else { action = '强烈卖出'; actionClass = 'sell-strong'; actionColor = '#00c48c'; }

  // 砸盘出货风险硬否决：风险高时强制降级建议，避免"风险高却建议买入"的矛盾
  const actionRank = { '强烈卖出': 0, '卖出': 1, '观望': 2, '买入': 3, '强烈买入': 4 };
  const actionMeta = {
    '强烈卖出': ['sell-strong', '#00c48c'], '卖出': ['sell', '#00c48c'], '观望': ['hold', '#f0b90b'],
    '买入': ['buy', '#ff4d4f'], '强烈买入': ['buy-strong', '#ff4d4f']
  };
  let maxRank = 4;
  if (dumpRisk && dumpRisk.total >= 70) { maxRank = Math.min(maxRank, 1); reasons.push({ tag: 'bear', text: '⚠ 高度疑似砸盘出货，强制降级为卖出（禁止买入）' }); }
  else if (dumpRisk && dumpRisk.total >= 45) { maxRank = Math.min(maxRank, 2); reasons.push({ tag: 'bear', text: '⚠ 砸盘风险偏高，建议降级为观望' }); }
  if (chaseRisk && chaseRisk.total >= 70) { maxRank = Math.min(maxRank, 2); reasons.push({ tag: 'bear', text: '⚠ 严重追高，强制降级为观望（勿追高）' }); }
  else if (chaseRisk && chaseRisk.total >= 50) { maxRank = Math.min(maxRank, 3); reasons.push({ tag: 'bear', text: '⚠ 追高过热，不建议强烈买入' }); }

  // 资金/当日一致性硬约束：避免"主力净流出且当日下跌却买入"的硬矛盾
  const sigTodayPct = (data[last] && data[last].changePct != null) ? data[last].changePct : 0;
  if (moneyFlow && moneyFlow.mainInflow != null && moneyFlow.mainInflow < -1 && sigTodayPct < 0) {
    maxRank = Math.min(maxRank, 2);
    reasons.push({ tag: 'bear', text: '⚠ 主力净流出 ' + moneyFlow.mainInflow.toFixed(2) + '亿 且当日下跌，信号与资金面背离，降级为观望' });
  }

  if (actionRank[action] > maxRank) {
    action = ['强烈卖出', '卖出', '观望', '买入', '强烈买入'][maxRank];
    actionClass = actionMeta[action][0];
    actionColor = actionMeta[action][1];
  }

  // 趋势预测
  const ma5Prev = indicators.ma5[last - 5];
  const ma5Slope = (ma5 != null && ma5Prev != null) ? ((ma5 - ma5Prev) / ma5Prev) * 100 : 0;
  let shortTrend, shortCls;
  if (dif > dea && ma5Slope > 0) { shortTrend = '看涨 ↑'; shortCls = 'up'; }
  else if (dif < dea && ma5Slope < 0) { shortTrend = '看跌 ↓'; shortCls = 'down'; }
  else if (pattern === '放量上涨' || pattern === '放量下跌') { shortTrend = pattern === '放量上涨' ? '偏多 →' : '偏空 →'; shortCls = pattern === '放量上涨' ? 'up' : 'down'; }
  else { shortTrend = '震荡 ↔'; shortCls = 'flat'; }

  const ma20Prev = indicators.ma20[last - 10];
  const ma20Slope = (ma20 != null && ma20Prev != null) ? ((ma20 - ma20Prev) / ma20Prev) * 100 : 0;
  let midTrend, midCls;
  if (ma20Slope > 0.5 && scoreResult.total >= 60) { midTrend = '看涨 ↑'; midCls = 'up'; }
  else if (ma20Slope < -0.5 && scoreResult.total < 40) { midTrend = '看跌 ↓'; midCls = 'down'; }
  else if (ma20Slope > 0) { midTrend = '偏多 →'; midCls = 'up'; }
  else if (ma20Slope < 0) { midTrend = '偏空 →'; midCls = 'down'; }
  else { midTrend = '震荡 ↔'; midCls = 'flat'; }

  return { score, action, actionClass, actionColor, shortTrend, shortCls, midTrend, midCls, reasons };
}

/* ==================== 渲染层 ==================== */

function renderIndexStrip(market) {
  const strip = document.getElementById('indexStrip');
  if (!market || !market.indexes || !market.indexes.length) {
    strip.innerHTML = '<div class="index-card"><span class="index-name">指数数据获取失败</span></div>';
    return;
  }
  const defs = { '000001': '上证指数', '399001': '深证成指', '399006': '创业板指' };
  const cards = [];
  for (const idx of market.indexes) {
    if (idx.code === '399106') continue; // 深证综指仅用于成交额合计
    const name = defs[idx.code] || idx.name;
    const cls = idx.changePct >= 0 ? 'up' : 'down';
    const sign = idx.changePct >= 0 ? '+' : '';
    cards.push(`<div class="index-card">
      <span class="index-name">${esc(name)}</span>
      <div class="index-right">
        <div class="index-point ${cls}">${fmt(idx.point)}</div>
        <div class="index-pct ${cls}">${sign}${fmt(idx.changePct)}%</div>
      </div>
    </div>`);
  }
  const up = market.indexes.filter(x => x.code !== '399106' && x.changePct > 0).length;
  const down = market.indexes.filter(x => x.code !== '399106' && x.changePct < 0).length;
  let senti = '市场分化';
  if (up === 3) senti = '市场普涨';
  else if (down === 3) senti = '市场普跌';
  cards.push(`<div class="index-card">
    <span class="index-name">沪深两市成交额</span>
    <div class="index-right">
      <div class="index-point" style="color:var(--gold)">${fmt(market.totalAmount, 0)}亿</div>
      <div class="index-pct">${senti}</div>
    </div>
  </div>`);
  strip.innerHTML = cards.join('');
}

function renderQuoteHeader(quote) {
  if (!quote) return;
  const up = quote.f169 >= 0;
  const color = up ? 'var(--red)' : 'var(--green)';
  const sign = up ? '+' : '';
  document.getElementById('qsName').textContent = quote.f58;
  document.getElementById('qsCode').textContent = quote.f57;
  document.getElementById('qPrice').textContent = fmt(quote.f43);
  document.getElementById('qPrice').style.color = color;
  document.getElementById('qChange').textContent = sign + fmt(quote.f169) + '  ' + sign + fmt(quote.f170) + '%';
  document.getElementById('qChange').style.color = color;
  const set = (id, v, c) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = v;
    if (c) el.style.color = c;
  };
  set('qOpen', fmt(quote.f46));
  set('qPrevClose', fmt(quote.f60));
  set('qHigh', fmt(quote.f44), 'var(--red)');
  set('qLow', fmt(quote.f45), 'var(--green)');
  set('qVol', fmtHands(quote.f47));
  set('qAmount', fmtMoney(quote.f48));
  set('qTurnover', fmt(quote.f167) + '%');
  set('qLiangbi', fmt(quote.f168));
  set('qTime', new Date().toTimeString().slice(0, 8));
}

function flashEl(el) {
  if (!el) return;
  el.style.transition = 'none';
  el.style.color = '#f0b90b';
  setTimeout(() => { el.style.color = ''; el.style.transition = 'color 1s'; }, 60);
}

function updateLiveQuote(quote) {
  if (!quote) return;
  const up = quote.f169 >= 0;
  const color = up ? 'var(--red)' : 'var(--green)';
  const sign = up ? '+' : '';
  const upd = (id, val) => {
    const el = document.getElementById(id);
    if (!el) return;
    const txt = typeof val === 'function' ? val() : val;
    if (el.textContent.trim() !== txt) { el.textContent = txt; flashEl(el); }
  };
  upd('qPrice', fmt(quote.f43));
  upd('qChange', sign + fmt(quote.f169) + '  ' + sign + fmt(quote.f170) + '%');
  upd('qHigh', fmt(quote.f44));
  upd('qLow', fmt(quote.f45));
  upd('qVol', fmtHands(quote.f47));
  upd('qAmount', fmtMoney(quote.f48));
  upd('qTurnover', fmt(quote.f167) + '%');
  upd('qLiangbi', fmt(quote.f168));
  upd('qTime', new Date().toTimeString().slice(0, 8));
  const pe = document.getElementById('qPrice');
  const ce = document.getElementById('qChange');
  if (pe) pe.style.color = color;
  if (ce) ce.style.color = color;
}

function renderScore(scoreResult) {
  if (!scoreResult) return;
  const { total, scores, grade, gradeColor, star, signals } = scoreResult;
  const labelEl = document.getElementById('scoreLabel');
  labelEl.textContent = total + ' 分';
  labelEl.style.color = gradeColor;
  let descHtml = '<span style="color:' + gradeColor + ';font-size:17px;font-weight:800;">' + esc(grade) + '</span> ' + star;
  if (scoreResult.note) descHtml += ' <span style="color:#f0b90b;font-size:11px;">⚠ ' + esc(scoreResult.note) + '</span>';
  document.getElementById('scoreDesc').innerHTML = descHtml;

  if (window.echarts && !scoreRingInst) scoreRingInst = echarts.init(document.getElementById('scoreRing'));
  if (scoreRingInst) {
    scoreRingInst.setOption({
      series: [{
        type: 'gauge', startAngle: 210, endAngle: -30,
        center: ['50%', '55%'], radius: '92%', min: 0, max: 100,
        axisLine: { lineStyle: { width: 10, color: [[total / 100, gradeColor], [1, '#223047']] } },
        pointer: { show: false },
        axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false },
        detail: { show: true, valueAnimation: true, formatter: '{value}', color: gradeColor, fontSize: 26, fontWeight: 800, offsetCenter: [0, '55%'] },
        data: [{ value: total }]
      }]
    }, true);
  }

  const breakdown = [
    { label: '均线趋势', score: scores.trend, max: 25, color: 'var(--blue)' },
    { label: 'MACD动能', score: scores.macd, max: 20, color: 'var(--purple)' },
    { label: 'RSI强度', score: scores.rsi, max: 15, color: 'var(--orange)' },
    { label: '量价配合', score: scores.volume, max: 15, color: 'var(--gold)' },
    { label: '布林位置', score: scores.boll, max: 10, color: 'var(--blue)' },
    { label: '近期涨幅', score: scores.pct, max: 15, color: 'var(--red)' },
    { label: '当日涨跌', score: (scores.today != null ? Math.max(0, Math.min(12, scores.today + 6)) : 6), max: 12, color: 'var(--red)' }
  ];
  document.getElementById('scoreBreakdown').innerHTML = breakdown.map(b => `
    <div class="score-bar-item">
      <span class="score-bar-label">${b.label}</span>
      <div class="score-bar-track"><div class="score-bar-fill" style="width:${Math.round(b.score / b.max * 100)}%;background:${b.color}"></div></div>
      <span class="score-bar-num">${b.score}</span>
    </div>`).join('');

  document.getElementById('signalBox').innerHTML = signals.map(s => `
    <div class="signal-item">
      <span class="signal-period">${s.period}期</span>
      <span class="tag ${s.cls}">${s.action}</span>
    </div>`).join('') || '<span style="font-size:11px;color:var(--dim)">数据不足</span>';
}

function renderIndicators(data, ind, quote) {
  const last = data.length - 1;
  const q = quote || {};
  const val = (arr, i, d) => (arr && arr[i] != null ? fmt(arr[i], d == null ? 2 : d) : '--');
  const price = data[last].close;
  const online = (arr, i) => arr[i] != null
    ? (price >= arr[i] ? '<span class="tag tag-buy">线上</span>' : '<span class="tag tag-sell">线下</span>')
    : '';
  const dif = ind.dif[last], dea = ind.dea[last];
  const macdTag = (dif != null && dea != null) ? (dif > dea ? '<span class="tag tag-buy">金叉</span>' : '<span class="tag tag-sell">死叉</span>') : '';
  const rsi = ind.rsi14[last];
  const rsiTag = rsi != null ? (rsi > 70 ? '<span class="tag tag-strong">超买</span>' : rsi < 30 ? '<span class="tag tag-sell">超卖</span>' : '') : '';
  const k = ind.kdjK[last], d = ind.kdjD[last];
  const kdjTag = (k != null && d != null) ? (k > d ? '<span class="tag tag-buy">金叉</span>' : '<span class="tag tag-sell">死叉</span>') : '';
  const j = ind.kdjJ[last];
  const jTag = j != null ? (j > 100 ? '<span class="tag tag-strong">超买</span>' : j < 0 ? '<span class="tag tag-sell">超卖</span>' : '') : '';
  const activeRatio = (q.f7 != null && q.f8 != null && q.f8 > 0) ? q.f7 / q.f8 : null;

  const item = (name, v, tagHtml) => `<div class="ind-item"><span class="ind-name">${name}</span><span class="ind-val">${v}${tagHtml || ''}</span></div>`;
  const sec = t => `<div class="ind-sec">${t}</div>`;
  let html = '';
  html += sec('均线系统 MA');
  html += '<div class="indicator-grid">';
  html += item('MA5', val(ind.ma5, last), online(ind.ma5, last));
  html += item('MA10', val(ind.ma10, last), online(ind.ma10, last));
  html += item('MA20', val(ind.ma20, last), online(ind.ma20, last));
  html += item('MA60', val(ind.ma60, last), online(ind.ma60, last));
  html += '</div>';
  html += sec('趋势动能 MACD');
  html += '<div class="indicator-grid">';
  html += item('DIF', val(ind.dif, last), macdTag);
  html += item('DEA', val(ind.dea, last));
  html += item('MACD柱', val(ind.macd, last));
  html += item('RSI(14)', val(ind.rsi14, last, 1), rsiTag);
  html += '</div>';
  html += sec('摆动指标 KDJ');
  html += '<div class="indicator-grid">';
  html += item('K', val(ind.kdjK, last, 1));
  html += item('D', val(ind.kdjD, last, 1));
  html += item('J', val(ind.kdjJ, last, 1), jTag);
  html += item('RSI(6/12/24)', val(ind.rsi6, last, 1) + ' / ' + val(ind.rsi12, last, 1) + ' / ' + val(ind.rsi24, last, 1));
  html += '</div>';
  html += sec('布林通道 BOLL');
  html += '<div class="indicator-grid">';
  html += item('上轨', val(ind.bollUpper, last));
  html += item('中轨', val(ind.bollMid, last));
  html += item('下轨', val(ind.bollLower, last));
  html += item('带宽', (ind.bollUpper[last] != null && ind.bollLower[last] != null) ? fmt(ind.bollUpper[last] - ind.bollLower[last]) : '--');
  html += '</div>';
  html += sec('盘口与资金（实时）');
  html += '<div class="indicator-grid">';
  html += item('量比', q.f168 > 0 ? fmt(q.f168, 2) : '--');
  html += item('换手率', q.f167 != null ? fmt(q.f167) + '%' : '--');
  html += item('振幅', q.amp != null ? fmt(q.amp) + '%' : '--');
  html += item('均价', q.f51 > 0 ? fmt(q.f51) : '--');
  html += item('外盘', q.f7 != null ? fmtHands(q.f7 * 100) : '--');
  html += item('内盘', q.f8 != null ? fmtHands(q.f8 * 100) : '--');
  html += item('主动买卖比', activeRatio != null ? fmt(activeRatio, 2) : '--');
  html += item('总/流通市值', fmtMoney(q.f116) + ' / ' + fmtMoney(q.f117));
  html += '</div>';

  html += sec('交易参考');
  html += '<div class="indicator-grid">';
  html += item('涨停价', q.ztPrice > 0 ? fmt(q.ztPrice) : '--');
  html += item('跌停价', q.dtPrice > 0 ? fmt(q.dtPrice) : '--');
  const ztSpace = (q.ztPrice > 0 && q.f43 > 0) ? ((q.ztPrice - q.f43) / q.f43 * 100) : null;
  html += item('距涨停', ztSpace != null ? fmt(ztSpace) + '%' : '--');
  html += item('市净率PB', q.pb > 0 ? fmt(q.pb, 2) : '--');
  html += item('ATR(14)', val(ind.atr, last, 2));
  const w60 = data.slice(-60);
  const mn60 = Math.min.apply(null, w60.map(x => x.low));
  const mx60 = Math.max.apply(null, w60.map(x => x.high));
  const pct60 = (mx60 > mn60) ? (price - mn60) / (mx60 - mn60) * 100 : null;
  html += item('60日分位', pct60 != null ? fmt(pct60, 0) + '%' : '--');
  const adxVal = ind.adx[last];
  const adxTag = adxVal != null ? (adxVal >= 25 ? '<span class="tag tag-buy">趋势明确</span>' : adxVal >= 20 ? '<span class="tag tag-hold">偏强</span>' : '<span class="tag tag-sell">震荡</span>') : '';
  html += item('ADX趋势', val(ind.adx, last, 1), adxTag);
  html += item('DMI(+/−)', val(ind.plusDI, last, 1) + ' / ' + val(ind.minusDI, last, 1));
  html += '</div>';
  document.getElementById('indicatorContent').innerHTML = html;
}

function renderMoneyCard(money, quote) {
  const q = quote || {};
  let html = '';
  if (money.pvPattern) {
    html += `<div class="mp-badge" style="background:${money.pvPattern.color}18;border:1px solid ${money.pvPattern.color}55;color:${money.pvPattern.color}">量价形态：${money.pvPattern.label}</div>`;
  }
  const div = money.divergenceInfo;
  if (div) {
    html += `<div class="mp-row"><span>主力分歧度</span><span style="color:${div.color};font-weight:700">${div.score} 分 · ${div.level}</span></div>`;
    if (div.reasons && div.reasons.length) {
      html += '<div class="mp-reasons">' + div.reasons.map(r => `<span class="reason-chip">${esc(r)}</span>`).join('') + '</div>';
    }
  }
  html += '<div class="mp-grid">';
  const cell = (label, v, color) => `<div class="mp-cell"><div class="mp-cell-label">${label}</div><div class="mp-cell-val" style="color:${color}">${v}</div></div>`;
  const flowVal = (v) => v == null ? '<span style="color:var(--dim);font-size:11px;">数据受限</span>' : (v >= 0 ? '+' : '') + v.toFixed(2) + '亿';
  const flowColor = (v) => v == null ? 'var(--sub)' : (v >= 0 ? 'var(--red)' : 'var(--green)');
  html += cell('主力净流入', flowVal(money.mainInflow), flowColor(money.mainInflow));
  html += cell('超大单', flowVal(money.superInflow), flowColor(money.superInflow));
  html += cell('大单', flowVal(money.bigInflow), flowColor(money.bigInflow));
  html += cell('中单+小单', flowVal(money.midSmallInflow), flowColor(money.midSmallInflow));
  html += cell('资金流入', flowVal(money.inflow), flowColor(money.inflow));
  html += cell('资金流出', flowVal(money.outflow), flowColor(money.outflow));
  html += cell('净流入', flowVal(money.netInflow), flowColor(money.netInflow));
  html += cell('万手大单', money.bigHands != null ? fmt(money.bigHands, 2) + '万手' : '--', 'var(--purple)');
  html += cell('外盘', money.outer != null ? fmtHands(money.outer * 100) : '--', 'var(--text)');
  html += cell('内盘', money.inner != null ? fmtHands(money.inner * 100) : '--', 'var(--text)');
  html += cell('主动买卖比', money.activeRatio != null ? fmt(money.activeRatio, 2) : '--', money.activeRatio != null ? (money.activeRatio >= 1 ? 'var(--red)' : 'var(--green)') : 'var(--sub)');
  html += cell('实时量比', money.realRatio > 0 ? fmt(money.realRatio, 2) : '--', 'var(--gold)');
  html += '</div>';
  if (money.signals && money.signals.length) {
    html += '<div class="mp-signals">' + money.signals.slice(0, 5).map(s =>
      `<div class="mp-signal"><span class="dot ${s.dot}"></span><span>${esc(s.text)}</span></div>`).join('') + '</div>';
  }
  if (money.mainInflow == null) {
    html += '<div style="font-size:10px;color:var(--dim);margin-top:6px;">⚠ 东财个股资金流接口受风控，主力资金暂缺（不影响其他指标）</div>';
  }
  document.getElementById('moneyContent').innerHTML = html;
}

function renderTradeCard(signal, risk, chaseRisk) {
  if (!signal) return;
  let html = '';
  html += `<div class="trade-action ${signal.actionClass}">
    <div class="ta-label">${signal.action}</div>
    <div class="ta-score">综合决策得分 ${signal.score} / 100</div>
  </div>`;
  html += `<div class="trends-row">
    <div class="trend-item"><span class="trend-period">短期趋势（3-5天）</span><span class="trend-val ${signal.shortCls}">${signal.shortTrend}</span></div>
    <div class="trend-item"><span class="trend-period">中期趋势（1-2周）</span><span class="trend-val ${signal.midCls}">${signal.midTrend}</span></div>
  </div>`;
  if (risk) {
    html += `<div class="risk-line ${risk.levelClass}">${risk.icon} 砸盘出货风险：${risk.total}分 · ${risk.level}</div>`;
  }
  if (chaseRisk) {
    html += `<div class="risk-line ${chaseRisk.levelClass}">${chaseRisk.icon} 追高热度：${chaseRisk.total}分 · ${chaseRisk.level}</div>`;
  }
  html += '<div class="trade-reasons">' + signal.reasons.map(r => `
    <div class="trade-reason">
      <span class="trade-reason-tag ${r.tag}">${r.tag === 'bull' ? '看涨' : r.tag === 'bear' ? '看跌' : '中性'}</span>
      <span>${esc(r.text)}</span>
    </div>`).join('') + '</div>';
  document.getElementById('tradeContent').innerHTML = html;
}

/* ---------------------- 突破形态检测 ---------------------- */
// 检测「周线放量上涨 → 日线缩量回调 → 今日放量突破」形态（利用多周期K线，无需聚合）
function calcBreakoutPattern(dayStore, weekStore) {
  const dayData = dayStore.data, weekData = weekStore.data;
  const dayInd = dayStore.indicators;
  const last = dayData.length - 1;
  const d = dayData[last];
  const prev = dayData[last - 1] || d;
  const ma60 = dayInd.ma60[last];

  const r = {
    weeklyUp: false, weeklyVolUp: false,
    dailyVolShrink: false, dailyPullback: false,
    todayUp: false, todayVolUp: false,
    aboveMa60: false, crossMa60: false, breakPlatform: false,
    score: 0, level: '', color: '', items: []
  };

  // 1. 周K放量上涨（最近1根完成周K，不含本周）
  const wlen = weekData.length;
  if (wlen >= 3) {
    const wk1 = weekData[wlen - 2], wk2 = weekData[wlen - 3];
    const base = weekData.slice(Math.max(0, wlen - 6), wlen - 2);
    const avgVol = base.reduce((s, w) => s + (w.volume || 0), 0) / Math.max(1, base.length);
    r.weeklyUp = wk1.close > wk2.close;
    r.weeklyVolUp = wk1.volume > avgVol * 1.2;
    r.weekDetail = { close: wk1.close, prevClose: wk2.close, volume: wk1.volume, avgVol };
  }

  // 2. 日K缩量回调（近3天，不含今日）
  if (dayData.length >= 10) {
    const recent = dayData.slice(-4, -1);
    const recentVol = recent.reduce((s, x) => s + (x.volume || 0), 0) / 3;
    const prevVol = dayData.slice(-10, -4).reduce((s, x) => s + (x.volume || 0), 0) / 6;
    const recentHigh = Math.max(...recent.map(x => x.high));
    r.dailyVolShrink = recentVol > 0 && recentVol < prevVol * 0.9;
    r.dailyPullback = prev.close < recentHigh;
    r.pullbackDetail = { recentVol, prevVol, recentHigh, lastClose: prev.close };
  }

  // 3. 今日放量上涨 + 站上60日线/突破小平台
  const recent3Vol = dayData.slice(-4, -1).reduce((s, x) => s + (x.volume || 0), 0) / Math.max(1, Math.min(3, dayData.length - 1));
  r.todayUp = d.close > prev.close;
  r.todayVolUp = d.volume > recent3Vol * 1.5;
  r.aboveMa60 = ma60 != null && d.close > ma60;
  r.crossMa60 = ma60 != null && d.close > ma60 && prev.close <= ma60;
  const lookback = Math.min(20, dayData.length - 1);
  const platformHigh = Math.max(...dayData.slice(-lookback - 1, -1).map(x => x.high));
  r.breakPlatform = d.close > platformHigh;
  r.todayDetail = { close: d.close, prevClose: prev.close, volume: d.volume, recent3Vol, ma60, platformHigh, platformDays: lookback };

  // 评分（4条件各25分）
  if (r.weeklyUp && r.weeklyVolUp) r.score += 25; else if (r.weeklyUp || r.weeklyVolUp) r.score += 12;
  if (r.dailyVolShrink && r.dailyPullback) r.score += 25; else if (r.dailyVolShrink || r.dailyPullback) r.score += 12;
  if (r.todayUp && r.todayVolUp) r.score += 25; else if (r.todayUp) r.score += 12;
  if (r.breakPlatform || r.crossMa60) r.score += 25; else if (r.aboveMa60) r.score += 12;

  // 等级
  if (r.score >= 75) { r.level = '形态成立 · 强势突破'; r.color = 'var(--red)'; }
  else if (r.score >= 50) { r.level = '形态基本成立（缺部分条件）'; r.color = 'var(--orange)'; }
  else { r.level = '形态未成立'; r.color = 'var(--sub)'; }

  // 组装明细项（图标 + 文案）
  const fv = (v) => v == null ? '--' : (v / 1e8).toFixed(2) + '亿';
  const fp = (a, b) => (b == null || b === 0) ? '--' : ((a - b) / b * 100 >= 0 ? '+' : '') + ((a - b) / b * 100).toFixed(2) + '%';
  const mk = (ok, half, txt) => ({ dot: ok ? 'ok' : (half ? 'warn' : 'bad'), text: txt });

  r.items = [];
  if (r.weekDetail) r.items.push(mk(r.weeklyUp && r.weeklyVolUp, r.weeklyUp || r.weeklyVolUp,
    `周K放量上涨：近周K ${fp(r.weekDetail.close, r.weekDetail.prevClose)}，量 ${fv(r.weekDetail.volume)} vs 均 ${fv(r.weekDetail.avgVol)}`));
  if (r.pullbackDetail) r.items.push(mk(r.dailyVolShrink && r.dailyPullback, r.dailyVolShrink || r.dailyPullback,
    `日K缩量回调：近3日均量 ${fv(r.pullbackDetail.recentVol)} vs 前段 ${fv(r.pullbackDetail.prevVol)}，高点 ${r.pullbackDetail.recentHigh.toFixed(2)}→昨收 ${r.pullbackDetail.lastClose.toFixed(2)}`));
  if (r.todayDetail) r.items.push(mk(r.todayUp && r.todayVolUp, r.todayUp,
    `今日放量上涨：今收 ${r.todayDetail.close.toFixed(2)} vs 昨收 ${r.todayDetail.prevClose.toFixed(2)}，量 ${fv(r.todayDetail.volume)} vs 近3日均 ${fv(r.todayDetail.recent3Vol)}`));
  if (r.todayDetail) {
    const ma60v = r.todayDetail.ma60, ph = r.todayDetail.platformHigh;
    r.items.push(mk(r.breakPlatform || r.crossMa60, r.aboveMa60,
      `站上60日线/突破平台：60日线 ${ma60v != null ? ma60v.toFixed(2) : '--'}（${r.crossMa60 ? '今日站上' : r.aboveMa60 ? '已在线上' : '未站上'}）；近${r.todayDetail.platformDays}日平台高点 ${ph.toFixed(2)}（${r.breakPlatform ? '今日突破' : '未突破'}）`));
  }

  return r;
}

function renderBreakoutCard(result) {
  const el = document.getElementById('breakoutContent');
  if (!el || !result) return;
  let html = `<div class="mp-badge" style="background:${result.color}18;border:1px solid ${result.color}55;color:${result.color}">形态评分 ${result.score}/100 · ${result.level}</div>`;
  if (result.items && result.items.length) {
    html += '<div class="mp-signals">' + result.items.map(it =>
      `<div class="mp-signal"><span class="dot ${it.dot}"></span><span>${esc(it.text)}</span></div>`).join('') + '</div>';
  }
  html += '<div style="font-size:10px;color:var(--dim);margin-top:6px;">形态逻辑：周线放量启动 → 日线缩量洗盘 → 今日放量突破关键位（60日线或平台），4条件共振胜率更高。</div>';
  el.innerHTML = html;
}

// 加载指定周期数据到 klineStore（不触发主图表重绘）
// 带股票标识校验：切换股票后旧数据不会误用
async function loadPeriodData(period) {
  if (!pendingStock) return;
  const cached = klineStore[period];
  // 缓存命中且是同一只股票且60秒内，直接复用
  if (cached && cached.fullCode === pendingStock.fullCode && Date.now() - cached.ts < 60000) return;
  const count = period === 'day' ? 250 : 160;
  const k = await fetchKline(pendingStock.secid, pendingStock.fullCode, period, count);
  if (!k || k.length < 40) return;
  const indicators = computeIndicators(k);
  klineStore[period] = {
    fullCode: pendingStock.fullCode,
    data: k, indicators,
    scoreResult: calcStrengthScore(k, indicators),
    dumpRisk: calcDumpRisk(k, indicators),
    ts: Date.now()
  };
}

// 刷新突破形态检测（确保日K + 周K数据就绪，且均为当前股票）
async function refreshBreakoutPattern() {
  const el = document.getElementById('breakoutContent');
  if (!el || !pendingStock) return;
  await loadPeriodData('day');
  await loadPeriodData('week');
  const day = klineStore['day'], week = klineStore['week'];
  const ok = day && week &&
    day.fullCode === pendingStock.fullCode && week.fullCode === pendingStock.fullCode &&
    day.data.length >= 20 && week.data.length >= 3;
  if (!ok) {
    el.innerHTML = '<span style="color:var(--dim);font-size:12px;">周K/日K数据加载中…</span>';
    return;
  }
  renderBreakoutCard(calcBreakoutPattern(day, week));
}

/* ---------------------- 指标一致性自检 ---------------------- */
// 自动检测页面多组指标之间是否存在矛盾/背离，返回警告列表
function calcConsistencyCheck(data, ind, scoreResult, moneyFlow, signalResult) {
  const last = data.length - 1;
  const todayPct = (data[last] && data[last].changePct != null) ? data[last].changePct : 0;
  const warnings = [];
  // 1. 强势评级但当日下跌
  if (scoreResult.total >= 80 && todayPct < -1) {
    warnings.push({ level: 'warn', text: '综合评级「强势」但当日下跌 ' + todayPct.toFixed(2) + '%，评分偏重中期趋势，注意当日回调风险' });
  }
  // 2. 买入建议但主力净流出
  if (signalResult && (signalResult.action === '买入' || signalResult.action === '强烈买入') &&
      moneyFlow && moneyFlow.mainInflow != null && moneyFlow.mainInflow < -0.5) {
    warnings.push({ level: 'bad', text: '交易建议「' + signalResult.action + '」但主力资金净流出 ' + moneyFlow.mainInflow.toFixed(2) + '亿，量价与资金面背离' });
  }
  // 3. 摆动指标分歧：KDJ 超买但 RSI 中性
  const k = ind.kdjK[last], d = ind.kdjD[last], j = ind.kdjJ[last], rsi = ind.rsi14[last];
  if (j != null && j > 90 && rsi != null && rsi < 55) {
    warnings.push({ level: 'warn', text: 'KDJ 已进入超买区（J=' + j.toFixed(1) + '）但 RSI(' + rsi.toFixed(1) + ') 仍中性，摆动指标分歧，警惕假突破' });
  }
  // 4. 缩量下跌但评级偏强
  if (moneyFlow && moneyFlow.pvPattern && moneyFlow.pvPattern.label === '缩量下跌' && scoreResult.total >= 60) {
    warnings.push({ level: 'warn', text: '量价形态为「缩量下跌」但综合评分偏强，动能不足，反弹需放量确认' });
  }
  return warnings;
}

function renderConsistency(warnings) {
  const box = document.getElementById('consistencyBox');
  if (!box) return;
  if (!warnings || !warnings.length) {
    box.innerHTML = '<div class="consistency-ok">✓ 各项指标无明显矛盾</div>';
    return;
  }
  box.innerHTML = warnings.map(w => {
    const cls = w.level === 'bad' ? 'consistency-bad' : 'consistency-warn';
    const icon = w.level === 'bad' ? '⛔' : '⚠';
    return '<div class="' + cls + '">' + icon + ' ' + esc(w.text) + '</div>';
  }).join('');
}

function renderRightPanels(liveOverride) {
  const period = effectivePeriod();
  const store = klineStore[period];
  if (!store) return;
  const data = liveOverride ? liveOverride.data : store.data;
  const ind = liveOverride ? liveOverride.indicators : store.indicators;
  const score = liveOverride ? calcStrengthScore(data, ind) : store.scoreResult;
  const risk = liveOverride ? calcDumpRisk(data, ind) : store.dumpRisk;
  const chase = calcChaseRisk(data, ind);
  const money = calcMoneyFlow(data, currentQuote || {}, currentActiveData || {});
  const signal = calcTradingSignal(data, ind, score, risk, chase, money);
  const consistency = calcConsistencyCheck(data, ind, score, money, signal);
  renderConsistency(consistency);
  renderScore(score);
  renderIndicators(data, ind, currentQuote || {});
  renderMoneyCard(money, currentQuote || {});
  renderTradeCard(signal, risk, chase);
  const src = currentQuote ? currentQuote._source : null;
  document.getElementById('srcBadge').textContent = '数据源：' + (src === 'tencent' ? '腾讯' : src === 'sina' ? '新浪' : src === 'eastmoney' ? '东财' : '--');
}

function effectivePeriod() {
  return currentChartMode === 'minute' ? 'day' : currentChartMode;
}

/* ---------------------- 主图表渲染 ---------------------- */
function ensureChart() {
  if (!window.echarts) return null;
  if (!chartInst || chartInst.isDisposed()) chartInst = echarts.init(document.getElementById('mainChart'));
  return chartInst;
}

function showChartLoading() {
  const inst = ensureChart();
  if (!inst) return;
  inst.clear();
  inst.showLoading('default', { text: '正在加载数据...', color: '#4da3ff', textColor: '#8b9ab0', fontSize: 13, maskColor: 'rgba(10,14,20,0.35)' });
}

function showChartError(msg) {
  const inst = ensureChart();
  if (!inst) return;
  inst.clear();
  inst.hideLoading();
  inst.setOption({
    backgroundColor: 'transparent',
    title: { text: msg || '暂无数据', left: 'center', top: 'middle', textStyle: { color: '#5f6f85', fontSize: 14 } }
  });
}

function renderWelcome() {
  const inst = ensureChart();
  if (!inst) return;
  inst.clear();
  inst.setOption({
    backgroundColor: 'transparent',
    title: {
      text: '📈  输入股票名称或代码开始分析',
      subtext: '支持：茅台 / 600519 / sh600519  ·  数据实时刷新',
      left: 'center', top: 'middle',
      textStyle: { color: '#8b9ab0', fontSize: 18 },
      subtextStyle: { color: '#5f6f85', fontSize: 12 }
    }
  });
}

function renderMinuteChart(md, fullCode) {
  const inst = ensureChart();
  if (!inst || !md || !md.minutes || !md.minutes.length) {
    showChartError(md ? '分时数据为空（非交易时段或停牌）' : '分时数据加载失败');
    return;
  }
  inst.hideLoading(); // 关闭加载转圈（分时渲染成功）
  if (!minuteState || minuteState.fullCode !== fullCode) {
    renderMinuteChartFull(md, fullCode);
    return;
  }
  updateMinuteIncremental(md);
}

// 分时图全量渲染（首次 / 换股票 / 跨天 / 数据重建）
function renderMinuteChartFull(md, fullCode) {
  const inst = ensureChart();
  if (!inst) return;
  const { minutes, prevClose, currentPrice } = md;
  const base = prevClose || minutes[0].price;
  const cur = currentPrice || minutes[minutes.length - 1].price;
  minuteState = {
    fullCode: fullCode,
    base: base,
    times: minutes.map(m => m.time.slice(0, 2) + ':' + m.time.slice(2)),
    prices: minutes.map(m => m.price),
    avgPrices: minutes.map(m => m.avgPrice),
    volumes: minutes.map(m => m.volume),
    lastTime: minutes[minutes.length - 1].time,
    cur: cur,
    up: cur >= base,
    highlightMinute: highlightMinute || null
  };
  highlightMinute = null; // 已存入 state，清除全局
  inst.setOption(minuteOption(), true);
}

// 分时图增量更新（同花顺式：末点实时跳动 + 右侧追加新分钟点，历史不重绘）
function updateMinuteIncremental(md) {
  const inst = chartInst;
  if (!inst || !md || !md.minutes || !md.minutes.length) return;
  const { minutes, prevClose, currentPrice } = md;
  const st = minuteState;
  const base = prevClose || minutes[0].price;
  // 昨收变化（跨天）→ 全量重建
  if (Math.abs(base - st.base) > 1e-9) { renderMinuteChartFull(md, st.fullCode); return; }
  // 定位与上次渲染相同的时间点
  let sameIdx = -1;
  for (let i = 0; i < minutes.length; i++) {
    if (minutes[i].time === st.lastTime) { sameIdx = i; break; }
  }
  if (sameIdx < 0) { renderMinuteChartFull(md, st.fullCode); return; }
  // 更新当前分钟点最新值（末端快速跳动）
  st.prices[sameIdx] = minutes[sameIdx].price;
  st.avgPrices[sameIdx] = minutes[sameIdx].avgPrice;
  st.volumes[sameIdx] = minutes[sameIdx].volume;
  // 追加新走完的分钟点
  for (let i = sameIdx + 1; i < minutes.length; i++) {
    st.times.push(minutes[i].time.slice(0, 2) + ':' + minutes[i].time.slice(2));
    st.prices.push(minutes[i].price);
    st.avgPrices.push(minutes[i].avgPrice);
    st.volumes.push(minutes[i].volume);
  }
  st.lastTime = minutes[minutes.length - 1].time;
  st.cur = currentPrice || st.prices[st.prices.length - 1];
  st.up = st.cur >= st.base;
  // merge 模式局部更新：不 clear、不 notMerge，缩放/历史数据保持不变
  inst.setOption(minuteOption());
}

function minuteOption() {
  const st = minuteState;
  const base = st.base, cur = st.cur, isUp = st.up;
  const lineColor = '#4da3ff';  // 分时价线：蓝色（同花顺风格）
  const dirColor = isUp ? '#ff4d4f' : '#00c48c';  // 涨跌色（标题）
  const pMin = Math.min.apply(null, st.prices);
  const pMax = Math.max.apply(null, st.prices);
  const pad = Math.max((pMax - pMin) * 0.1, base * 0.005);
  const maxPrice = Math.max(pMax, base) + pad;
  const minPrice = Math.min(pMin, base) - pad;
  const interval = Math.max(1, Math.floor(st.times.length / 8));
  return {
    backgroundColor: 'transparent',
    title: {
      text: '昨收 ' + fmt(base) + '   现价 ' + fmt(cur) + '   ' + (isUp ? '+' : '') + fmt(cur - base) + '   ' + (isUp ? '+' : '') + fmt((cur - base) / base * 100) + '%',
      left: 'center', top: 2,
      textStyle: { color: dirColor, fontSize: 13, fontWeight: 700 }
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(17,24,38,0.96)', borderColor: '#223047', textStyle: { color: '#e2e9f3', fontSize: 12 },
      axisPointer: { type: 'cross', lineStyle: { color: '#f0b90b', type: 'dashed' } },
      formatter: (params) => {
        const p = params[0];
        if (!p) return '';
        const idx = p.dataIndex;
        const s = minuteState;
        const price = s.prices[idx];
        const chg = price - s.base;
        const pct = chg / s.base * 100;
        const dir = chg >= 0 ? '+' : '';
        const clr = chg >= 0 ? '#ff4d4f' : '#00c48c';
        return `<div style="font-size:12px;">
          <div style="color:#f0b90b;font-weight:700;margin-bottom:4px;">${s.times[idx]}</div>
          <div>价格: <b style="color:${clr}">${price.toFixed(2)}</b></div>
          <div>均价: ${s.avgPrices[idx].toFixed(2)}</div>
          <div>涨跌: <span style="color:${clr}">${dir}${chg.toFixed(2)} (${dir}${pct.toFixed(2)}%)</span></div>
          <div>成交量: ${fmtHands(s.volumes[idx])}</div>
        </div>`;
      }
    },
    legend: { data: ['分时价', '均价'], textStyle: { color: '#8b9ab0', fontSize: 11 }, top: 26, right: 20 },
    grid: [
      { left: 58, right: 20, top: 56, height: '58%' },
      { left: 58, right: 20, top: '78%', height: '16%' }
    ],
    xAxis: [
      { type: 'category', data: st.times, gridIndex: 0, boundaryGap: false,
        axisLine: { lineStyle: { color: '#223047' } }, axisTick: { show: false },
        axisLabel: { color: '#7d8ca3', fontSize: 10, interval: interval } },
      { type: 'category', data: st.times, gridIndex: 1, boundaryGap: false,
        axisLine: { lineStyle: { color: '#223047' } }, axisTick: { show: false }, axisLabel: { show: false } }
    ],
    yAxis: [
      { type: 'value', scale: true, min: minPrice, max: maxPrice, gridIndex: 0,
        splitLine: { lineStyle: { color: '#1a2436', type: 'dashed' } },
        axisLabel: { color: '#7d8ca3', fontSize: 10 }, splitNumber: 4 },
      { type: 'value', gridIndex: 1, splitLine: { show: false }, axisLabel: { color: '#7d8ca3', fontSize: 10 } }
    ],
    series: [
      {
        name: '分时价', type: 'line', data: st.prices, smooth: false, symbol: 'none',
        lineStyle: { width: 1.6, color: lineColor },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: 'rgba(77,163,255,0.22)' },
            { offset: 1, color: 'rgba(77,163,255,0)' }
          ])
        },
        markLine: {
          symbol: 'none', silent: true,
          lineStyle: { color: '#f0b90b', type: 'dashed', width: 1 },
          data: [
            { yAxis: base, label: { formatter: '昨收 ' + fmt(base), color: '#f0b90b', position: 'insideEndTop', fontSize: 10 } }
          ].concat((st.highlightMinute && st.times.indexOf(st.highlightMinute) >= 0) ? [{
            xAxis: st.highlightMinute,
            lineStyle: { color: '#ff9f0a', width: 1.5 },
            label: { formatter: '提醒 ' + st.highlightMinute, color: '#ff9f0a', fontSize: 10, position: 'insideEndTop' }
          }] : [])
        },
        markPoint: {
          symbol: 'pin', symbolSize: 26,
          data: [
            { type: 'max', name: '最高', itemStyle: { color: '#ff4d4f' } },
            { type: 'min', name: '最低', itemStyle: { color: '#00c48c' } }
          ]
        }
      },
      {
        name: '均价', type: 'line', data: st.avgPrices, smooth: true, symbol: 'none',
        lineStyle: { width: 1, color: '#f0b90b', type: 'dashed' }
      },
      {
        name: '成交量', type: 'bar', data: st.volumes, xAxisIndex: 1, yAxisIndex: 1,
        itemStyle: {
          color: (params) => {
            const p = st.prices[params.dataIndex];
            return p >= st.base ? 'rgba(255,77,79,0.55)' : 'rgba(0,196,140,0.55)';
          }
        },
        barWidth: '60%'
      }
    ]
  };
}

function renderKlineChart(store) {
  const inst = ensureChart();
  if (!inst) return;
  const data = store.data;
  const ind = store.indicators;
  if (!data || data.length < 2) { showChartError('K线数据不足'); return; }
  inst.hideLoading();

  const dates = data.map(d => d.date);
  const kData = data.map(d => [d.open, d.close, d.low, d.high]);
  const volData = data.map((d, i) => ({
    value: d.volume,
    itemStyle: { color: d.close >= (i > 0 ? data[i - 1].close : d.open) ? '#ff4d4f' : '#00c48c' }
  }));
  const axisLine = { lineStyle: { color: '#223047' } };
  const splitLine = { splitLine: { lineStyle: { color: '#1a2436', type: 'dashed' } } };
  const grids = [
    { left: 60, right: 16, top: 24, height: '44%' },
    { left: 60, right: 16, top: '52%', height: '12%' },
    { left: 60, right: 16, top: '66%', height: '13%' },
    { left: 60, right: 16, top: '81%', height: '13%' }
  ];
  const xAxes = [0, 1, 2, 3].map(g => ({
    type: 'category', gridIndex: g, data: dates, boundaryGap: true,
    axisLine: axisLine, axisTick: { show: false },
    axisLabel: g === 3 ? { color: '#7d8ca3', fontSize: 10 } : { show: false }
  }));
  const startPct = Math.max(0, Math.min(70, 100 - (140 / data.length) * 100));
  const zoomStart = klineZoomStart != null ? klineZoomStart : startPct;

  const mkLine = (name, arr, color, g) => ({
    name: name, type: 'line', data: arr, symbol: 'none', xAxisIndex: g, yAxisIndex: g,
    lineStyle: { width: 1.1, color: color }, z: 5
  });

  inst.setOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(17,24,38,0.96)', borderColor: '#223047', textStyle: { color: '#e2e9f3', fontSize: 12 },
      axisPointer: { type: 'cross', link: [{ xAxisIndex: 'all' }], label: { backgroundColor: '#2a3a52' } },
      formatter: (params) => {
        const p = params[0];
        if (!p) return '';
        const i = p.dataIndex;
        const d = data[i];
        const prev = i > 0 ? data[i - 1].close : d.open;
        const pct = prev ? (d.close - prev) / prev * 100 : 0;
        const up = d.close >= prev;
        const c = up ? '#ff4d4f' : '#00c48c';
        const row = (l, v, col) => `<div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#7d8ca3">${l}</span><span style="color:${col || '#e2e9f3'};font-weight:600;">${v}</span></div>`;
        const ma = (arr) => (arr && arr[i] != null) ? fmt(arr[i]) : '--';
        let h = '<div style="font-size:12px;min-width:215px;">';
        h += `<div style="font-weight:700;margin-bottom:4px;color:#f0b90b">${d.date}</div>`;
        h += row('开 / 收', fmt(d.open) + ' / ' + fmt(d.close), c);
        h += row('高 / 低', fmt(d.high) + ' / ' + fmt(d.low));
        h += row('涨跌幅', (pct >= 0 ? '+' : '') + fmt(pct) + '%', c);
        h += row('成交量', fmtHands(d.volume));
        h += row('MA5/10/20/60', ma(ind.ma5) + ' / ' + ma(ind.ma10) + ' / ' + ma(ind.ma20) + ' / ' + ma(ind.ma60));
        h += row('MACD', fmt(ind.dif[i]) + ' / ' + fmt(ind.dea[i]) + ' / ' + fmt(ind.macd[i]));
        h += row('RSI14', fmt(ind.rsi14[i], 1));
        h += row('KDJ', fmt(ind.kdjK[i], 1) + ' / ' + fmt(ind.kdjD[i], 1) + ' / ' + fmt(ind.kdjJ[i], 1));
        h += '</div>';
        return h;
      }
    },
    legend: {
      data: ['MA5', 'MA10', 'MA20', 'MA60', 'BOLL上', 'BOLL中', 'BOLL下'],
      textStyle: { color: '#7d8ca3', fontSize: 10 }, top: 0, left: 8, itemWidth: 14, itemHeight: 8
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    grid: grids,
    xAxis: xAxes,
    yAxis: [
      Object.assign({ type: 'value', scale: true, gridIndex: 0, splitNumber: 4, axisLabel: { color: '#7d8ca3', fontSize: 10 } }, splitLine, axisLine),
      Object.assign({ type: 'value', gridIndex: 1, axisLabel: { color: '#7d8ca3', fontSize: 9, formatter: v => fmtHands(v).replace('手', '') } }, splitLine, axisLine),
      Object.assign({ type: 'value', gridIndex: 2, axisLabel: { color: '#7d8ca3', fontSize: 9 }, axisLine: axisLine }, splitLine),
      Object.assign({ type: 'value', gridIndex: 3, min: 0, max: 100, axisLabel: { color: '#7d8ca3', fontSize: 9 } }, splitLine, axisLine)
    ],
    dataZoom: [
      { type: 'inside', xAxisIndex: [0, 1, 2, 3], start: zoomStart, end: 100 },
      { type: 'slider', xAxisIndex: [0, 1, 2, 3], start: zoomStart, end: 100, bottom: 1, height: 12,
        borderColor: '#223047', backgroundColor: '#0d1522', fillerColor: 'rgba(77,163,255,0.15)',
        handleStyle: { color: '#4da3ff' }, textStyle: { color: '#5f6f85', fontSize: 9 },
        dataBackground: { lineStyle: { color: '#223047' }, areaStyle: { color: '#1a2436' } } }
    ],
    series: [
      {
        name: 'K线', type: 'candlestick', data: kData,
        xAxisIndex: 0, yAxisIndex: 0,
        itemStyle: {
          color: '#ff4d4f', color0: '#00c48c',
          borderColor: '#ff4d4f', borderColor0: '#00c48c'
        },
        barWidth: '62%',
        markLine: (highlightDate && dates.indexOf(highlightDate) >= 0) ? {
          symbol: 'none',
          lineStyle: { color: '#f0b90b', type: 'dashed', width: 1.5 },
          label: { formatter: '提醒日 ' + highlightDate, color: '#f0b90b', fontSize: 10, position: 'insideEndTop' },
          data: [{ xAxis: highlightDate }]
        } : undefined
      },
      mkLine('MA5', ind.ma5, '#f0b90b', 0),
      mkLine('MA10', ind.ma10, '#4da3ff', 0),
      mkLine('MA20', ind.ma20, '#b37feb', 0),
      mkLine('MA60', ind.ma60, '#ff9f0a', 0),
      mkLine('BOLL上', ind.bollUpper, 'rgba(240,185,11,0.45)', 0),
      mkLine('BOLL中', ind.bollMid, 'rgba(240,185,11,0.35)', 0),
      mkLine('BOLL下', ind.bollLower, 'rgba(240,185,11,0.45)', 0),
      { name: '成交量', type: 'bar', data: volData, xAxisIndex: 1, yAxisIndex: 1, barWidth: '62%' },
      { name: 'OBV', type: 'line', data: ind.obv, symbol: 'none', xAxisIndex: 1, yAxisIndex: 1,
        lineStyle: { width: 1, color: '#b37feb', opacity: 0.8 } },
      {
        name: 'MACD', type: 'bar', xAxisIndex: 2, yAxisIndex: 2, barWidth: '55%',
        data: ind.macd.map(v => v == null ? null : ({ value: v, itemStyle: { color: v >= 0 ? 'rgba(255,77,79,0.75)' : 'rgba(0,196,140,0.75)' } }))
      },
      { name: 'DIF', type: 'line', data: ind.dif, symbol: 'none', xAxisIndex: 2, yAxisIndex: 2, lineStyle: { width: 1.1, color: '#f0b90b' } },
      { name: 'DEA', type: 'line', data: ind.dea, symbol: 'none', xAxisIndex: 2, yAxisIndex: 2, lineStyle: { width: 1.1, color: '#4da3ff' } },
      { name: 'RSI6', type: 'line', data: ind.rsi6, symbol: 'none', xAxisIndex: 3, yAxisIndex: 3, lineStyle: { width: 1, color: '#f0b90b' } },
      { name: 'RSI12', type: 'line', data: ind.rsi12, symbol: 'none', xAxisIndex: 3, yAxisIndex: 3, lineStyle: { width: 1, color: '#4da3ff' } },
      { name: 'RSI24', type: 'line', data: ind.rsi24, symbol: 'none', xAxisIndex: 3, yAxisIndex: 3, lineStyle: { width: 1, color: '#b37feb' } },
      { name: 'KDJ-K', type: 'line', data: ind.kdjK, symbol: 'none', xAxisIndex: 3, yAxisIndex: 3, lineStyle: { width: 1, color: '#ff4d4f' } },
      { name: 'KDJ-D', type: 'line', data: ind.kdjD, symbol: 'none', xAxisIndex: 3, yAxisIndex: 3, lineStyle: { width: 1, color: '#00c48c' } },
      { name: 'KDJ-J', type: 'line', data: ind.kdjJ, symbol: 'none', xAxisIndex: 3, yAxisIndex: 3, lineStyle: { width: 1, color: '#e2e9f3', opacity: 0.7 } }
    ]
  }, true);
  highlightDate = null; // 高亮已应用，清除（下次点击记录再设置）
  // 记住用户缩放，实时刷新时不重置
  inst.off('datazoom');
  inst.on('datazoom', () => {
    const dz = inst.getOption().dataZoom;
    if (dz && dz[0] && dz[0].start != null) klineZoomStart = dz[0].start;
  });
}

/* ---------------------- 板块资金流向渲染 ---------------------- */
function renderSectorFlow(data) {
  if (!window.echarts) return;
  if (!sectorInInst) sectorInInst = echarts.init(document.getElementById('moneyInChart'));
  if (!sectorOutInst) sectorOutInst = echarts.init(document.getElementById('moneyOutChart'));
  const timeStr = new Date().toTimeString().slice(0, 8);
  const draw = (inst, items, title, color) => {
    if (!items || !items.length) {
      inst.clear();
      inst.setOption({ backgroundColor: 'transparent',
        title: { text: title + ' · 暂无数据（接口受限或休市）', left: 'center', top: 'middle', textStyle: { color: '#5f6f85', fontSize: 12 } } });
      return;
    }
    const names = items.map(d => d.name);
    const values = items.map(d => Math.abs(d.inflow));
    inst.setOption({
      backgroundColor: 'transparent',
      title: { text: title + ' · ' + timeStr, left: 'center', top: 0, textStyle: { color: '#8b9ab0', fontSize: 11, fontWeight: 600 } },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'shadow' },
        backgroundColor: 'rgba(17,24,38,0.96)', borderColor: '#223047', textStyle: { color: '#e2e9f3', fontSize: 12 },
        formatter: (params) => {
          const d = items[params[0].dataIndex];
          return `<div style="font-size:12px;">
            <div style="font-weight:700;margin-bottom:4px;">${esc(d.name)} · ${esc(d.code)}</div>
            <div>${d.inflow >= 0 ? '主力净流入' : '主力净流出'}: <b style="color:${color}">${Math.abs(d.inflow).toFixed(2)}亿</b></div>
            <div>涨跌幅: ${(d.changePct >= 0 ? '+' : '') + d.changePct.toFixed(2)}%</div>
            <div>板块成交额: ${d.amount.toFixed(2)}亿</div>
            <div>换手率: ${d.turnover.toFixed(2)}%</div>
          </div>`;
        }
      },
      grid: { left: 96, right: 64, top: 26, bottom: 10 },
      xAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: '#1a2436', type: 'dashed' } },
        axisLabel: { color: '#7d8ca3', fontSize: 10, formatter: v => v.toFixed(0) + '亿' },
        axisLine: { lineStyle: { color: '#223047' } }
      },
      yAxis: {
        type: 'category', data: names, inverse: true,
        axisLine: { lineStyle: { color: '#223047' } },
        axisLabel: { color: '#8b9ab0', fontSize: 10 },
        axisTick: { show: false }
      },
      series: [{
        type: 'bar', barWidth: '55%',
        data: values.map(v => ({ value: v, itemStyle: { color: color, borderRadius: [0, 3, 3, 0] } })),
        label: {
          show: true, position: 'right', color: '#8b9ab0', fontSize: 10,
          formatter: (p) => items[p.dataIndex].inflow.toFixed(2) + '亿'
        }
      }]
    }, true);
  };
  draw(sectorInInst, data ? data.inflow : null, '行业板块 · 主力净流入 TOP10', '#ff4d4f');
  draw(sectorOutInst, data ? data.outflow : null, '行业板块 · 主力净流出 TOP10', '#00c48c');
}

/* ---------------------- 5日资金流热门板块 ---------------------- */
let fiveDayFlowInst = null;

async function fetchFiveDaySectorFlow() {
  const urls = [
    'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f164&fs=m:90+t:2&fields=f12,f14,f3,f62,f164',
    'https://hsmarketwg.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f164&fs=m:90+t:2&fields=f12,f14,f3,f62,f164'
  ];
  let diff = null;
  // 双 host + 重试：东财 clist 接口偶发风控，多试几次提升成功率
  for (let attempt = 0; attempt < 3 && !diff; attempt++) {
    for (const url of urls) {
      let json = null;
      try { json = await fetchJSON(url, 'https://data.eastmoney.com/'); }
      catch (e) { try { json = await jsonp(url, 12000); } catch (e2) {} }
      if (json && json.data && json.data.diff) { diff = json.data.diff; break; }
    }
    if (!diff) await sleep(900 * (attempt + 1));
  }
  if (!diff) return { inflow: [], outflow: [] };
  if (!Array.isArray(diff)) diff = Object.values(diff);
  const inflow = [], outflow = [];
  for (const d of diff) {
    const f5 = +d.f164 || 0;  // f164 = 5日主力净流入
    const item = { name: d.f14, code: d.f12, changePct: +d.f3 || 0, today: (+d.f62 || 0) / 1e8, fiveDay: f5 / 1e8 };
    if (f5 > 0) inflow.push(item); else if (f5 < 0) outflow.push(item);
  }
  inflow.sort((a, b) => b.fiveDay - a.fiveDay);
  outflow.sort((a, b) => a.fiveDay - b.fiveDay);
  return { inflow: inflow.slice(0, 10), outflow: outflow.slice(0, 10) };
}

function renderFiveDayFlow(data) {
  if (!window.echarts) return;
  if (!fiveDayFlowInst) fiveDayFlowInst = echarts.init(document.getElementById('fiveDayFlowChart'));
  const items = [...(data.inflow || []), ...(data.outflow || [])].sort((a, b) => a.fiveDay - b.fiveDay);
  if (!items.length) {
    fiveDayFlowInst.clear();
    fiveDayFlowInst.setOption({ backgroundColor: 'transparent', title: { text: '5日资金流暂无数据（接口受限或休市）', left: 'center', top: 'middle', textStyle: { color: '#5f6f85', fontSize: 12 } } });
    return;
  }
  const names = items.map(d => d.name);
  const timeStr = new Date().toTimeString().slice(0, 8);
  fiveDayFlowInst.setOption({
    backgroundColor: 'transparent',
    title: { text: '行业板块 · 5日主力净流入排行 · ' + timeStr, left: 'center', top: 0, textStyle: { color: '#8b9ab0', fontSize: 11, fontWeight: 600 } },
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(17,24,38,0.96)', borderColor: '#223047', textStyle: { color: '#e2e9f3', fontSize: 12 },
      formatter: (params) => {
        const d = items[params[0].dataIndex];
        return `<div style="font-size:12px;">
          <div style="font-weight:700;margin-bottom:4px;">${esc(d.name)} · ${esc(d.code)}</div>
          <div>5日主力净流入: <b style="color:${d.fiveDay >= 0 ? '#ff4d4f' : '#4da3ff'}">${(d.fiveDay >= 0 ? '+' : '') + d.fiveDay.toFixed(2)}亿</b></div>
          <div>今日主力净流入: ${(d.today >= 0 ? '+' : '') + d.today.toFixed(2)}亿</div>
          <div>今日涨跌幅: ${(d.changePct >= 0 ? '+' : '') + d.changePct.toFixed(2)}%</div>
        </div>`;
      }
    },
    grid: { left: 100, right: 84, top: 28, bottom: 8 },
    xAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: '#1a2436', type: 'dashed' } },
      axisLabel: { color: '#7d8ca3', fontSize: 10, formatter: v => v.toFixed(0) + '亿' },
      axisLine: { lineStyle: { color: '#223047' } }
    },
    yAxis: {
      type: 'category', data: names,
      axisLine: { lineStyle: { color: '#223047' } },
      axisLabel: { color: '#8b9ab0', fontSize: 10 },
      axisTick: { show: false }
    },
    series: [{
      type: 'bar', barWidth: '55%',
      data: items.map(d => ({ value: d.fiveDay, itemStyle: { color: d.fiveDay >= 0 ? '#ff4d4f' : '#4da3ff', borderRadius: d.fiveDay >= 0 ? [0, 3, 3, 0] : [3, 0, 0, 3] } })),
      label: {
        show: true, color: '#8b9ab0', fontSize: 10,
        position: 'right',
        distance: 6,
        formatter: (p) => items[p.dataIndex].fiveDay.toFixed(2) + '亿'
      }
    }]
  }, true);
}

async function refreshFiveDayFlow() {
  const data = await fetchFiveDaySectorFlow();
  renderFiveDayFlow(data || { inflow: [], outflow: [] });
}

/* ---------------------- 实时资金流入板块（动态图） ---------------------- */
let realtimeFlowInst = null;

async function fetchRealtimeInflow() {
  const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=10&po=1&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:2&fields=f12,f14,f3,f62';
  let json = null;
  try { json = await fetchJSON(url, 'https://data.eastmoney.com/'); }
  catch (e) { try { json = await jsonp(url, 12000); } catch (e2) {} }
  if (!json || !json.data) return [];
  let diff = json.data.diff;
  if (!Array.isArray(diff)) diff = diff ? Object.values(diff) : [];
  return diff
    .map(d => ({ name: d.f14, code: d.f12, changePct: +d.f3 || 0, inflow: (+d.f62 || 0) / 1e8 }))
    .filter(d => d.inflow > 0)
    .slice(0, 10);
}

function renderRealtimeFlow(data) {
  if (!window.echarts) return;
  if (!realtimeFlowInst) realtimeFlowInst = echarts.init(document.getElementById('realtimeFlowChart'));
  if (!data || !data.length) {
    realtimeFlowInst.clear();
    realtimeFlowInst.setOption({ backgroundColor: 'transparent', title: { text: '实时资金流入暂无数据（接口受限或休市）', left: 'center', top: 'middle', textStyle: { color: '#5f6f85', fontSize: 12 } } });
    return;
  }
  const names = data.map(d => d.name);
  const timeStr = new Date().toTimeString().slice(0, 8);
  realtimeFlowInst.setOption({
    backgroundColor: 'transparent',
    title: { text: '行业板块 · 实时主力净流入 TOP10 · ' + timeStr, left: 'center', top: 0, textStyle: { color: '#8b9ab0', fontSize: 11, fontWeight: 600 } },
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(17,24,38,0.96)', borderColor: '#223047', textStyle: { color: '#e2e9f3', fontSize: 12 },
      formatter: (params) => {
        const d = data[params[0].dataIndex];
        return `<div style="font-size:12px;">
          <div style="font-weight:700;margin-bottom:4px;">${esc(d.name)} · ${esc(d.code)}</div>
          <div>实时主力净流入: <b style="color:#ff4d4f">+${d.inflow.toFixed(2)}亿</b></div>
          <div>涨跌幅: ${(d.changePct >= 0 ? '+' : '') + d.changePct.toFixed(2)}%</div>
        </div>`;
      }
    },
    grid: { left: 100, right: 72, top: 28, bottom: 8 },
    xAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: '#1a2436', type: 'dashed' } },
      axisLabel: { color: '#7d8ca3', fontSize: 10, formatter: v => v.toFixed(0) + '亿' },
      axisLine: { lineStyle: { color: '#223047' } }
    },
    yAxis: {
      type: 'category', data: names, inverse: true,
      axisLine: { lineStyle: { color: '#223047' } },
      axisLabel: { color: '#8b9ab0', fontSize: 10 },
      axisTick: { show: false }
    },
    series: [{
      type: 'bar', barWidth: '55%',
      data: data.map(d => ({ value: d.inflow, itemStyle: { color: '#ff4d4f', borderRadius: [0, 3, 3, 0] } })),
      label: { show: true, position: 'right', color: '#8b9ab0', fontSize: 10, formatter: (p) => data[p.dataIndex].inflow.toFixed(2) + '亿' },
      animationDuration: 700,
      animationDurationUpdate: 700
    }]
  }, true);
}

async function refreshRealtimeFlow() {
  const data = await fetchRealtimeInflow();
  renderRealtimeFlow(data || []);
}

/* ---------------------- 自选股 ---------------------- */
const WATCHLIST_KEY = 'stockWatchlist';

function getWatchlist() {
  try { return JSON.parse(localStorage.getItem(WATCHLIST_KEY) || '[]'); } catch (e) { return []; }
}
function saveWatchlist(list) {
  localStorage.setItem(WATCHLIST_KEY, JSON.stringify(list));
  renderWatchlist();
}
function addToWatchlist(secid, code, name, fullCode) {
  const list = getWatchlist();
  const item = { secid, code, name, fullCode };
  saveWatchlist([item, ...list.filter(s => s.code !== code)]);
}
function removeFromWatchlist(code, e) {
  if (e) e.stopPropagation();
  saveWatchlist(getWatchlist().filter(s => s.code !== code));
}
function addCurrentToWatchlist() {
  if (!pendingStock || !pendingStock.secid) return;
  const quoteCode = pendingStock.fullCode.slice(2);
  const name = (currentStock && currentStock.name) || pendingStock.name;
  addToWatchlist(pendingStock.secid, quoteCode, name, pendingStock.fullCode);
  refreshWatchlistPrices();
}

function renderWatchlist() {
  const list = getWatchlist();
  const container = document.getElementById('watchlistList');
  if (!list.length) {
    container.innerHTML = `<div class="watchlist-empty">
      <div>暂无自选股</div>
      <div style="font-size:11px;margin-top:4px;color:var(--dim);">分析任意股票后点击右上角「＋ 加入自选」</div>
    </div>`;
    return;
  }
  const curCode = pendingStock ? pendingStock.fullCode.slice(2) : null;
  const wl = window.__wlData || {};
  container.innerHTML = list.map(s => {
    const active = s.code === curCode ? ' active' : '';
    const data = wl[s.code];
    const price = data ? fmt(data.price) : '--';
    const pct = data ? (data.change >= 0 ? '+' : '') + fmt(data.change) + '%' : '--';
    const pctCls = data ? (data.change >= 0 ? 'up' : 'down') : '';
    const displayName = (data && data.name) ? data.name : s.name;
    const mon = watchMonitorState[s.code];
    const star = (mon && mon.action === '强烈买入') ? ' <span class="wl-star" title="强烈买入">⭐</span>' : '';
    return `<div class="watchlist-item${active}" onclick="analyzeStock('${jsStr(s.secid)}','${jsStr(displayName)}','${jsStr(s.fullCode)}')">
      <div class="watchlist-info">
        <div class="watchlist-name">${esc(displayName)}${star}</div>
        <div class="watchlist-code">${esc(s.code)}</div>
      </div>
      <div class="watchlist-price-box">
        <div class="watchlist-price" data-wl-price="${esc(s.code)}">${price}</div>
        <div class="watchlist-pct ${pctCls}" data-wl-pct="${esc(s.code)}">${pct}</div>
      </div>
      <button class="watchlist-del" onclick="removeFromWatchlist('${jsStr(s.code)}',event)" title="删除">×</button>
    </div>`;
  }).join('');
}

async function refreshWatchlistPrices() {
  const list = getWatchlist();
  if (!list.length) return;
  const codes = list.map(s => s.fullCode).join(',');
  try {
    let text;
    try { text = await fetchGBK('https://qt.gtimg.cn/q=' + codes, 8000); }
    catch (e) { text = await tencentJSONP('https://qt.gtimg.cn/q=' + codes); }
    window.__wlData = {};
    const matches = text.matchAll(/v_(\w+)="([^"]+)"/g);
    for (const m of matches) {
      const fc = m[1];
      const code = fc.slice(2);
      const f = m[2].split('~');
      if (f.length < 40) continue;
      const realName = f[1];
      window.__wlData[code] = { price: +f[3], change: +f[32], name: realName };
      const stored = getWatchlist();
      const item = stored.find(s => s.code === code);
      if (item && realName && item.name !== realName) {
        item.name = realName;
        localStorage.setItem(WATCHLIST_KEY, JSON.stringify(stored));
      }
    }
    for (const code of Object.keys(window.__wlData)) {
      const priceEl = document.querySelector(`[data-wl-price="${code}"]`);
      const pctEl = document.querySelector(`[data-wl-pct="${code}"]`);
      if (!priceEl || !pctEl) continue;
      const d = window.__wlData[code];
      priceEl.textContent = fmt(d.price);
      pctEl.textContent = (d.change >= 0 ? '+' : '') + fmt(d.change) + '%';
      pctEl.className = 'watchlist-pct ' + (d.change >= 0 ? 'up' : 'down');
    }
  } catch (e) { /* silent */ }
}

/* ---------------------- 自选股监控提醒 ---------------------- */
function setMonitorInterval(val) {
  monitorIntervalMs = parseInt(val, 10) || 15000;
  try { localStorage.setItem('monitorIntervalMs', String(monitorIntervalMs)); } catch (e) {}
  timerLast.monitor = 0; // 立即按新频率对齐下一轮
}

const ALERT_HISTORY_KEY = 'stockAlertHistory';
const MAX_ALERT_HISTORY = 60;

function formatAlertTime(ts) {
  const d = new Date(ts);
  const m = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  const hh = d.getHours().toString().padStart(2, '0');
  const mm = d.getMinutes().toString().padStart(2, '0');
  return m + '-' + day + ' ' + hh + ':' + mm;
}

function recordAlert(stock, type, text) {
  if (!stock) return;
  let history = [];
  try { history = JSON.parse(localStorage.getItem(ALERT_HISTORY_KEY) || '[]'); } catch (e) {}
  const now = new Date();
  const timeStr = now.getHours().toString().padStart(2, '0') + ':' + now.getMinutes().toString().padStart(2, '0');
  history.unshift({ time: now.getTime(), timeStr: timeStr, date: now.toISOString().slice(0, 10), secid: stock.secid, code: stock.code, name: stock.name || stock.code, fullCode: stock.fullCode, type: type, text: text });
  // 当天的记录全部保留，仅对历史日期记录做数量上限（避免当天的提醒被挤掉）
  const today = now.toISOString().slice(0, 10);
  const todayItems = history.filter(h => h.date === today);
  const pastItems = history.filter(h => h.date !== today);
  history = todayItems.concat(pastItems.slice(0, MAX_ALERT_HISTORY));
  try { localStorage.setItem(ALERT_HISTORY_KEY, JSON.stringify(history)); } catch (e) {}
  renderAlertHistory();
}

function clearAlertHistory() {
  try { localStorage.removeItem(ALERT_HISTORY_KEY); } catch (e) {}
  renderAlertHistory();
}

function focusAlertGroup(code) {
  if (!code) return;
  const list = document.getElementById('alertHistoryList');
  if (!list) return;
  const group = document.getElementById('alert-group-' + code);
  if (!group) return;
  list.querySelectorAll('.alert-history-group').forEach(g => g.classList.remove('alert-group-active'));
  group.classList.add('alert-group-active');
  const listTop = list.getBoundingClientRect().top;
  const groupTop = group.getBoundingClientRect().top;
  list.scrollTop += (groupTop - listTop) - 4;
}

function jumpToAlert(secid, name, fullCode, date, timeStr) {
  highlightDate = date || null;
  highlightMinute = timeStr || null;
  currentChartMode = 'minute';
  document.querySelectorAll('#chartTabs .tab').forEach(t => t.classList.toggle('active', t.dataset.mode === 'minute'));
  document.getElementById('chartTitleText').textContent = '分时图 · 当日走势（实时刷新）';
  analyzeStock(secid, name, fullCode);
}

function renderAlertHistory() {
  const el = document.getElementById('alertHistoryList');
  if (!el) return;
  let history = [];
  try { history = JSON.parse(localStorage.getItem(ALERT_HISTORY_KEY) || '[]'); } catch (e) {}
  if (!history.length) {
    el.innerHTML = '<div class="alert-history-empty">暂无提醒记录</div>';
    return;
  }
  // 按股票分组存放
  const groups = {};
  for (const h of history) {
    if (!groups[h.code]) groups[h.code] = { name: h.name, secid: h.secid, fullCode: h.fullCode, items: [] };
    groups[h.code].items.push(h);
  }
  el.innerHTML = Object.keys(groups).map(code => {
    const g = groups[code];
    const items = g.items.map(h => {
      const clickable = h.secid && h.fullCode;
      let tStr = h.timeStr || '';
      if (!tStr && h.time) {
        const td = new Date(h.time);
        tStr = td.getHours().toString().padStart(2, '0') + ':' + td.getMinutes().toString().padStart(2, '0');
      }
      const onClick = clickable ? `onclick="jumpToAlert('${jsStr(h.secid)}','${jsStr(h.name)}','${jsStr(h.fullCode)}','${jsStr(h.date || '')}','${jsStr(tStr)}')"` : '';
      return `<div class="alert-history-item ${esc(h.type || '')}">
        <span class="alert-history-time">${formatAlertTime(h.time)}</span>
        <span class="alert-history-text" ${onClick}>${esc(h.text)}</span>
      </div>`;
    }).join('');
    return `<div class="alert-history-group" id="alert-group-${esc(code)}">
      <div class="alert-history-group-head">${esc(g.name)} <span class="alert-history-group-code">${esc(code)}</span></div>
      ${items}
    </div>`;
  }).join('');
}

function notify(text, stock, type) {
  // 15:00 收盘后（及午休/盘前/周末等非交易时段）不弹窗提醒
  if (!isTradingNow()) return;
  const box = document.getElementById('toastBox');
  if (!box) return;
  const id = 'toast_' + (++notifySeq) + '_' + Date.now();
  const div = document.createElement('div');
  div.className = 'toast ' + (type || '');
  div.id = id;
  div.textContent = text;
  div.title = stock ? '点击查看该股票' : '';
  div.onclick = function () {
    if (stock) { analyzeStock(stock.secid, stock.name, stock.fullCode); }
    div.remove();
  };
  box.appendChild(div);
  setTimeout(function () { const el = document.getElementById(id); if (el) el.remove(); }, 8000);
  if (stock) recordAlert(stock, type, text); // 记录提醒历史
}

// 监控自选股：砸盘出货风险 / 买入建议 / 放量上涨，信号由"未触发→触发"时弹窗提醒
async function runWatchMonitor() {
  if (watchMonitorBusy || document.hidden) return;
  watchMonitorBusy = true;
  try {
    const list = getWatchlist();
    const period = effectivePeriod(); // 与交易决策卡片同周期，保证得分/决策一致
    for (const s of list.slice(0, 20)) {
      try {
        let data, indicators, score, dumpRisk, money;
        const isCurrent = pendingStock && pendingStock.fullCode === s.fullCode;
        if (isCurrent && klineStore[period] && klineStore[period].data && klineStore[period].data.length >= 40) {
          // 与交易决策同步：用实时价 patch 最后一根K线并重算（避免监控与决策不同步）
          data = klineStore[period].data.map(x => Object.assign({}, x));
          if (currentQuote && currentQuote.f43 != null) {
            const lk = data[data.length - 1];
            lk.close = currentQuote.f43;
            if (currentQuote.f43 > lk.high) lk.high = currentQuote.f43;
            if (currentQuote.f43 < lk.low) lk.low = currentQuote.f43;
            lk.volume = currentQuote.f47;
            lk.change = currentQuote.f169;
            lk.changePct = currentQuote.f170;
          }
          indicators = computeIndicators(data);
          score = calcStrengthScore(data, indicators);
          dumpRisk = calcDumpRisk(data, indicators);
          money = calcMoneyFlow(data, currentQuote || {}, currentActiveData || {});
        } else {
          const cnt = period === 'day' ? 250 : 160;
          data = await fetchKline(s.secid, s.fullCode, period, cnt);
          if (!data || data.length < 40) continue;
          indicators = computeIndicators(data);
          score = calcStrengthScore(data, indicators);
          dumpRisk = calcDumpRisk(data, indicators);
          money = calcMoneyFlow(data, {}, {});
        }
        const chase = calcChaseRisk(data, indicators);
        const signal = calcTradingSignal(data, indicators, score, dumpRisk, chase, money);
        // 当前股票：弹窗触发时同步刷新决策栏，确保弹窗得分与决策栏在触发瞬间一致
        if (isCurrent) renderRightPanels({ data: data, indicators: indicators });
        const code = s.code;
        const prev = watchMonitorState[code] || { dump: false, buy: false, volumeUp: false };
        const now = {
          dump: dumpRisk.total >= 45,
          buy: signal.action === '买入' || signal.action === '强烈买入',
          sell: signal.action === '卖出' || signal.action === '强烈卖出',
          volumeUp: money.pvPattern && money.pvPattern.label === '放量上涨',
          action: signal.action
        };
        const name = s.name || s.code;
        // 首次扫描只记录基线状态、不弹窗；之后信号"翻转"才弹窗提醒
        if (watchMonitorInitialized) {
          if (now.dump && !prev.dump) notify('⚠️ ' + name + ' 砸盘出货风险升高（' + dumpRisk.total + '分 · ' + dumpRisk.level + '）', s, 'toast-risk');
          else if (!now.dump && prev.dump) notify('✅ ' + name + ' 砸盘风险解除（' + dumpRisk.total + '分 · ' + dumpRisk.level + '）', s, 'toast-safe');
          if (now.buy && !prev.buy) notify('🔴 ' + name + ' 转为买入建议（' + signal.action + '，综合 ' + signal.score + '分）', s, 'toast-buy');
          if (now.sell && !prev.sell) notify('🟢 ' + name + ' 转为卖出建议（' + signal.action + '，综合 ' + signal.score + '分）', s, 'toast-sell');
          if (now.volumeUp && !prev.volumeUp) notify('📈 ' + name + ' 出现放量上涨信号', s, 'toast-volume');
        }
        watchMonitorState[code] = now;
      } catch (e) { /* 单只失败忽略 */ }
      await sleep(250);
    }
    if (!watchMonitorInitialized) watchMonitorInitialized = true;
    renderWatchlist(); // 刷新自选股的 ⭐ 标记
  } finally {
    watchMonitorBusy = false;
  }
}

/* ---------------------- 历史记录 ---------------------- */
const HISTORY_KEY = 'stockHistory';
const MAX_HISTORY = 8;

function saveHistory(name, code, fullCode, secid) {
  let history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
  history = history.filter(h => h.code !== code);
  history.unshift({ name, code, fullCode, secid, time: Date.now() });
  if (history.length > MAX_HISTORY) history = history.slice(0, MAX_HISTORY);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  renderHistoryChips();
}

function clearHistory() {
  localStorage.removeItem(HISTORY_KEY);
  renderHistoryChips();
}

function renderHistoryChips() {
  const history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
  const row = document.getElementById('historyRow');
  const chips = document.getElementById('historyChips');
  if (!history.length) { row.style.display = 'none'; return; }
  row.style.display = 'flex';
  chips.innerHTML = history.map(h => `
    <span class="chip" onclick="analyzeStock('${jsStr(h.secid)}','${jsStr(h.name)}','${jsStr(h.fullCode)}')">
      ${esc(h.name)} <span style="color:var(--dim);font-size:10px;">${esc(h.code)}</span>
    </span>`).join('') +
    '<span class="chip chip-clear" onclick="clearHistory()" title="清空历史">✕ 清空</span>';
}

/* ---------------------- 错误提示 ---------------------- */
function showError(msg, canRetry) {
  const banner = document.getElementById('errorBanner');
  const target = pendingStock || currentStock;
  const retry = (canRetry && target)
    ? `<button onclick="analyzeStock('${jsStr(target.secid)}','${jsStr(target.name)}','${jsStr(target.fullCode)}')">重试</button>` : '';
  banner.innerHTML = '⚠️ ' + esc(msg) + retry;
  banner.style.display = 'flex';
}
function hideError() {
  document.getElementById('errorBanner').style.display = 'none';
}

/* ==================== 主流程 ==================== */
async function analyzeStock(secid, name, fullCode) {
  pendingStock = { secid, name, fullCode };
  hideError();
  minuteState = null; // 切换股票，重置分时增量状态
  klineZoomStart = null; // 切换股票，重置K线缩放
  if (!window.echarts) { showError('图表库未加载，请检查网络后刷新页面', false); return; }
  showChartLoading();
  document.getElementById('watchlistAddBtn').disabled = true;

  // 并行拉取：行情 / 分时 / 市场概览
  const [quote, minuteP, market] = await Promise.all([
    fetchQuote(secid, fullCode),
    fetchMinuteData(fullCode),
    fetchMarketOverview()
  ]);
  renderIndexStrip(market);
  if (market) marketCache = market;

  if (quote && quote.f43 != null) {
    currentQuote = quote;
    currentStock = { secid, fullCode, code: quote.f57, name: quote.f58 || name };
    pendingStock.name = quote.f58 || name;
    renderQuoteHeader(quote);
    document.getElementById('chartStockTag').textContent = quote.f58 + ' · ' + quote.f57;
    document.getElementById('watchlistAddBtn').disabled = false;
  } else {
    showError('实时行情获取失败（已尝试腾讯/新浪/东方财富），K线仍可分析', true);
  }

  // 分时图立即渲染
  if (currentChartMode === 'minute' && minuteP) {
    minuteCache = { data: minuteP, ts: Date.now(), fullCode };
    renderMinuteChart(minuteP, fullCode);
  } else if (currentChartMode === 'minute') {
    showChartError('分时数据暂不可用（停牌或接口受限），可切换到日K视图');
  }

  // K线（当前周期）
  await loadKlineForPeriod(effectivePeriod(), true);

  // 突破形态检测（需日K + 周K，独立异步加载）
  refreshBreakoutPattern();

  // 所属板块（行业 + 概念，含涨跌幅与主力净流入）
  loadAndRenderBoards(secid);
  refreshFiveDayFlow();
  refreshRealtimeFlow();

  // 主动性与资金流（东财，尽力而为）
  fetchStockActiveData(secid).then(act => {
    currentActiveData = act || {};
    renderRightPanels();
  }).catch(() => {});

  renderWatchlist();
  focusAlertGroup(fullCode.slice(2));
  refreshWatchlistPrices();
  if (quote) saveHistory(quote.f58 || name, quote.f57, fullCode, secid);

  // 定时器立即对齐（保证下一次刷新是新鲜的）
  const now = Date.now();
  timerLast.quote = now; timerLast.kline = now - 55000; timerLast.wl = now; timerLast.sector = now; timerLast.active = now;
}

async function loadKlineForPeriod(period, force) {
  if (!pendingStock) return;
  const cached = klineStore[period];
  // 缓存命中需同一只股票，否则重新加载
  if (cached && cached.fullCode === pendingStock.fullCode && !force && Date.now() - cached.ts < 60000) {
    if (currentChartMode === period) renderKlineChart(cached);
    renderRightPanels();
    return;
  }
  if (!cached && currentChartMode === period) showChartLoading();
  const count = period === 'day' ? 250 : 160;
  const k = await fetchKline(pendingStock.secid, pendingStock.fullCode, period, count);
  if (!k || k.length < 40) {
    if (currentChartMode === period) showChartError('K线数据不足（新股/停牌或接口受限）');
    return;
  }
  const indicators = computeIndicators(k);
  const store = {
    fullCode: pendingStock.fullCode,
    data: k, indicators,
    scoreResult: calcStrengthScore(k, indicators),
    dumpRisk: calcDumpRisk(k, indicators),
    ts: Date.now()
  };
  klineStore[period] = store;
  // 仅当当前图表模式就是该周期时才绘制K线（分时模式下只更新右侧分析面板）
  if (currentChartMode === period) renderKlineChart(store);
  renderRightPanels();
}

async function switchChartMode(mode) {
  currentChartMode = mode;
  document.querySelectorAll('#chartTabs .tab').forEach(t => t.classList.toggle('active', t.dataset.mode === mode));
  const titles = { minute: '分时图 · 当日走势（实时刷新）', day: '日K线 · 均线/BOLL/量/OBV/MACD/RSI/KDJ', week: '周K线 · 中期趋势', month: '月K线 · 长期趋势' };
  document.getElementById('chartTitleText').textContent = titles[mode] || '';
  if (mode === 'minute') {
    if (pendingStock && minuteCache.fullCode === pendingStock.fullCode && minuteCache.data) {
      renderMinuteChart(minuteCache.data, pendingStock.fullCode);
    } else if (pendingStock) {
      showChartLoading();
      const md = await fetchMinuteData(pendingStock.fullCode);
      if (md) {
        minuteCache = { data: md, ts: Date.now(), fullCode: pendingStock.fullCode };
        renderMinuteChart(md, pendingStock.fullCode);
      } else showChartError('分时数据加载失败');
    } else renderWelcome();
  } else {
    minuteState = null; // 离开分时，下次切回时全量重绘
    await loadKlineForPeriod(mode, false);
  }
}

/* ---------------------- 实时刷新（心跳） ---------------------- */
function isTradingNow(d) {
  d = d || new Date();
  const day = d.getDay();
  if (day === 0 || day === 6) return false;
  const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  return (m >= 570 && m < 690) || (m >= 780 && m < 900);
}
function marketStatusInfo(d) {
  d = d || new Date();
  const day = d.getDay();
  if (day === 0 || day === 6) return { text: '周末休市', dot: 'closed' };
  const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  if (m < 570) return { text: '未开盘', dot: 'closed', nextIn: 570 - m };
  if (m < 690) return { text: '交易中', dot: 'live', until: 690 - m };
  if (m < 780) return { text: '午间休市', dot: 'closed', nextIn: 780 - m };
  if (m < 900) return { text: '交易中', dot: 'live', until: 900 - m };
  return { text: '已收盘', dot: 'closed' };
}

function updateClock() {
  const now = new Date();
  document.getElementById('clockText').textContent = now.toTimeString().slice(0, 8);
  const st = marketStatusInfo(now);
  const dot = document.getElementById('marketStatusDot');
  dot.className = 'status-dot ' + st.dot;
  document.getElementById('marketStatusText').textContent = st.text;
  let cd = '';
  if (st.until != null) cd = '距收盘 ' + Math.ceil(st.until) + '分';
  else if (st.nextIn != null) cd = '距开盘 ' + Math.ceil(st.nextIn) + '分';
  document.getElementById('countdownText').textContent = cd;
}

async function refreshLiveQuote() {
  if (!pendingStock || liveBusy) return;
  liveBusy = true;
  try {
    const q = await fetchQuote(pendingStock.secid, pendingStock.fullCode);
    if (!q || q.f43 == null) return;
    currentQuote = q;
    updateLiveQuote(q);

    // 右栏基于最新价实时重算（用当前周期K线，patch 最后一根）
    const period = effectivePeriod();
    const store = klineStore[period];
    if (store && store.data.length >= 40) {
      const liveK = store.data.map(x => Object.assign({}, x));
      const last = liveK[liveK.length - 1];
      last.close = q.f43;
      if (q.f43 > last.high) last.high = q.f43;
      if (q.f43 < last.low) last.low = q.f43;
      last.volume = q.f47;
      last.change = q.f169;
      last.changePct = q.f170;
      const ind = computeIndicators(liveK);
      renderRightPanels({ data: liveK, indicators: ind });
    }
  } catch (e) { /* 单次刷新失败忽略 */ }
  finally { liveBusy = false; }
}

// 分时图独立极速刷新（交易时段 2s，增量更新末端）
async function refreshMinuteTick() {
  if (!pendingStock || currentChartMode !== 'minute') return;
  const md = await fetchMinuteData(pendingStock.fullCode);
  if (md) {
    minuteCache = { data: md, ts: Date.now(), fullCode: pendingStock.fullCode };
    if (currentChartMode === 'minute') renderMinuteChart(md, pendingStock.fullCode);
  }
}

async function refreshKlineTick() {
  if (!pendingStock) return;
  const period = effectivePeriod();
  await loadKlineForPeriod(period, true);
}

async function refreshIndexStrip() {
  const market = await fetchMarketOverview();
  if (market) { marketCache = market; renderIndexStrip(market); }
}

async function refreshSectorFlow() {
  const data = await fetchMoneyFlow();
  renderSectorFlow(data || { inflow: [], outflow: [] });
}

function manualRefresh() {
  const now = Date.now();
  timerLast.index = 0; timerLast.quote = 0; timerLast.kline = 0; timerLast.wl = 0; timerLast.sector = 0; timerLast.active = 0; timerLast.minute = 0; timerLast.board = 0; timerLast.fiveDay = 0; timerLast.realtime = 0; timerLast.monitor = 0;
  tick();
}

/* 主心跳：1s 一次，按需分发任务 */
function tick() {
  if (document.hidden) return;
  const now = Date.now();
  const trading = isTradingNow();
  // 核心实时：行情 / 指数 / 自选股（交易时段 3s，休市 60s）
  const coreMs = trading ? 3000 : 60000;
  if (now - timerLast.index >= coreMs) { timerLast.index = now; refreshIndexStrip(); }
  if (pendingStock && now - timerLast.quote >= coreMs) { timerLast.quote = now; refreshLiveQuote(); }
  if (now - timerLast.wl >= (trading ? 6000 : 120000)) { timerLast.wl = now; refreshWatchlistPrices(); }
  // 分时：交易时段 2s 极速
  if (pendingStock && currentChartMode === 'minute' && now - timerLast.minute >= (trading ? 2000 : 60000)) { timerLast.minute = now; refreshMinuteTick(); }
  // 中频：K线 / 板块资金流 / 所属板块 / 个股资金流（交易时段 30s，休市 300s）
  const midMs = trading ? 30000 : 300000;
  if (pendingStock && now - timerLast.kline >= midMs) { timerLast.kline = now; refreshKlineTick(); }
  if (now - timerLast.sector >= midMs) { timerLast.sector = now; refreshSectorFlow(); }
  if (pendingStock && now - timerLast.active >= midMs) { timerLast.active = now; fetchStockActiveData(pendingStock.secid).then(a => { currentActiveData = a || {}; renderRightPanels(); }).catch(() => {}); }
  if (pendingStock && now - timerLast.board >= midMs) { timerLast.board = now; loadAndRenderBoards(pendingStock.secid); }
  if (now - timerLast.fiveDay >= (trading ? 60000 : 300000)) { timerLast.fiveDay = now; refreshFiveDayFlow(); }
  if (now - timerLast.realtime >= (trading ? 10000 : 60000)) { timerLast.realtime = now; refreshRealtimeFlow(); }
  if (now - timerLast.monitor >= (trading ? monitorIntervalMs : 60000)) { timerLast.monitor = now; runWatchMonitor(); }
  updateClock();
}

/* ---------------------- 搜索交互 ---------------------- */
let searchTimer = null;
function bindSearch() {
  const input = document.getElementById('searchInput');
  input.addEventListener('input', function () {
    clearTimeout(searchTimer);
    const val = this.value.trim();
    if (val.length < 1) { document.getElementById('suggestList').style.display = 'none'; return; }
    searchTimer = setTimeout(() => searchSuggest(val), 300);
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') doSearch();
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.search-box')) document.getElementById('suggestList').style.display = 'none';
  });
}

async function searchSuggest(keyword) {
  const list = document.getElementById('suggestList');
  if (/^\d{6}$/.test(keyword)) {
    const mkt = (keyword.startsWith('6') || keyword.startsWith('5') || keyword.startsWith('9')) ? '1' : '0';
    list.innerHTML = `<div class="suggest-item" onclick="analyzeStock('${mkt}.${keyword}','股票${keyword}','${mkt === '1' ? 'sh' : 'sz'}${keyword}')">
      <span>🔍 直接查询代码 ${keyword}</span><span class="suggest-code">${mkt === '1' ? '沪市' : '深市'}</span></div>`;
    list.style.display = 'block';
    return;
  }
  // 拼音/拼音首字母搜索：本地匹配自选股 + 历史记录
  if (/^[a-zA-Z]+$/.test(keyword)) {
    const kw = keyword.toLowerCase();
    const cand = [];
    const seen = new Set();
    const addCand = (stocks) => {
      for (const s of (stocks || [])) {
        if (!s || !s.code || seen.has(s.code)) continue;
        const py = getPinyinInitials(s.name);
        if (py.includes(kw) || (s.name && s.name.toLowerCase().includes(kw)) || s.code.includes(kw)) {
          seen.add(s.code);
          cand.push(s);
        }
      }
    };
    addCand(getWatchlist());
    try { addCand(JSON.parse(localStorage.getItem('stockHistory') || '[]')); } catch (e) {}
    if (cand.length) {
      list.innerHTML = cand.slice(0, 8).map(s => `
        <div class="suggest-item" onclick="analyzeStock('${jsStr(s.secid)}','${jsStr(s.name)}','${jsStr(s.fullCode)}')">
          <span>${esc(s.name)}</span><span class="suggest-code">${esc(s.fullCode.toUpperCase())}</span>
        </div>`).join('');
      list.style.display = 'block';
      return;
    }
  }
  const results = await searchStock(keyword);
  if (!results.length) {
    list.innerHTML = '<div class="suggest-item" style="color:var(--dim)">未找到匹配股票</div>';
  } else {
    list.innerHTML = results.map(r => `
      <div class="suggest-item" onclick="analyzeStock('${jsStr(r.secid)}','${jsStr(r.name)}','${jsStr(r.fullCode)}')">
        <span>${esc(r.name)}</span><span class="suggest-code">${esc(r.fullCode.toUpperCase())}</span>
      </div>`).join('');
  }
  list.style.display = 'block';
}

function doSearch() {
  const val = document.getElementById('searchInput').value.trim();
  if (!val) return;
  document.getElementById('suggestList').style.display = 'none';
  if (/^\d{6}$/.test(val)) {
    const mkt = (val.startsWith('6') || val.startsWith('5') || val.startsWith('9')) ? '1' : '0';
    analyzeStock(mkt + '.' + val, '股票' + val, (mkt === '1' ? 'sh' : 'sz') + val);
  } else {
    searchStock(val).then(results => {
      if (results.length) analyzeStock(results[0].secid, results[0].name, results[0].fullCode);
      else showError('未找到匹配的股票，请尝试输入6位代码', false);
    });
  }
}

/* ---------------------- 初始化 ---------------------- */
const ECHARTS_CDNS = [
  'https://cdn.jsdelivr.net/npm/echarts@5.5.0/dist/echarts.min.js',
  'https://cdn.bootcdn.net/ajax/libs/echarts/5.5.0/echarts.min.js',
  'https://unpkg.com/echarts@5.5.0/dist/echarts.min.js',
  'https://staticfile.org/libs/echarts/5.5.0/echarts.min.js'
];

function loadECharts(done) {
  let i = 0;
  const next = () => {
    if (i >= ECHARTS_CDNS.length) { done(false); return; }
    const s = document.createElement('script');
    s.src = ECHARTS_CDNS[i++];
    s.onload = () => done(true);
    s.onerror = () => { if (s.parentNode) s.parentNode.removeChild(s); next(); };
    document.head.appendChild(s);
  };
  next();
}

window.addEventListener('resize', () => {
  if (chartInst) chartInst.resize();
  if (scoreRingInst) scoreRingInst.resize();
  if (sectorInInst) sectorInInst.resize();
  if (sectorOutInst) sectorOutInst.resize();
  if (fiveDayFlowInst) fiveDayFlowInst.resize();
  if (realtimeFlowInst) realtimeFlowInst.resize();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    // 回到前台立即对齐所有刷新点
    timerLast.index = 0; timerLast.quote = 0; timerLast.kline = 0; timerLast.wl = 0; timerLast.sector = 0; timerLast.active = 0; timerLast.minute = 0; timerLast.board = 0; timerLast.fiveDay = 0; timerLast.realtime = 0; timerLast.monitor = 0;
    tick();
  }
});

function initApp() {
  bindSearch();
  renderHistoryChips();
  renderWatchlist();
  renderAlertHistory();
  renderWelcome();
  updateClock();

  // 后台预加载全市场股票代码表（不阻塞，成功后本地缓存，供中文/拼音搜索）
  fetchAllStocks().catch(function () {});

  // 恢复监控频率设置
  try { const saved = parseInt(localStorage.getItem('monitorIntervalMs'), 10); if (saved > 0) monitorIntervalMs = saved; } catch (e) {}
  const miSel = document.getElementById('monitorInterval');
  if (miSel) miSel.value = String(monitorIntervalMs);

  // 默认自选股
  const list = getWatchlist();
  if (!list.length) {
    saveWatchlist([
      { secid: '1.600519', code: '600519', name: '贵州茅台', fullCode: 'sh600519' },
      { secid: '0.300750', code: '300750', name: '宁德时代', fullCode: 'sz300750' },
      { secid: '0.002594', code: '002594', name: '比亚迪', fullCode: 'sz002594' },
      { secid: '1.601318', code: '601318', name: '中国平安', fullCode: 'sh601318' },
      { secid: '0.000858', code: '000858', name: '五粮液', fullCode: 'sz000858' },
      { secid: '1.600036', code: '600036', name: '招商银行', fullCode: 'sh600036' }
    ]);
  } else {
    refreshWatchlistPrices();
  }

  // 指数条首次加载
  refreshIndexStrip();
  refreshSectorFlow();
  refreshFiveDayFlow();
  refreshRealtimeFlow();

  // 有历史记录则恢复最近查看，否则自动加载贵州茅台
  const history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
  if (history.length) {
    const h = history[0];
    analyzeStock(h.secid, h.name, h.fullCode);
  } else {
    analyzeStock('1.600519', '贵州茅台', 'sh600519');
  }

  // 主心跳
  setInterval(tick, 1000);
}

// PWA：注册 Service Worker（部署到 HTTPS 或 localhost 后生效，支持"添加到主屏幕"）
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('./sw.js').catch(function () { /* 非 HTTPS 或 file 协议时忽略 */ });
  });
}

loadECharts(ok => {
  echartsLoaded = ok;
  if (!ok) showError('ECharts 图表库加载失败（CDN不可达），请检查网络后刷新页面', false);
  initApp();
});

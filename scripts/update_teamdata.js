#!/usr/bin/env node
/* HELIX 团队战报 · 每日增量更新
 * 用法：node scripts/update_teamdata.js
 * 读取仓库根目录 teamdata.js（上次的数据，作为缓存），
 * 只扫描「上次最后一天 ~ 当前协议日」的链上存入/绑定事件，滚动 14 天窗口，
 * 写出新的 teamdata.js（页面直接加载）与 teamdata.json（调试用）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const TEAMDATA_JS = path.join(ROOT, 'teamdata.js');
const TEAMDATA_JSON = path.join(ROOT, 'teamdata.json');
const RPC_LIST = (process.env.ANUBIS_RPC || 'https://browser.anubispace.org/api/eth-rpc').split(',').map(s => s.trim()).filter(Boolean);
const BIND = '0xc9f9a8a2dbf8188ad6610e0239105cabe67c4993';
const BTOPIC = '0xd12045cbb824dccd3bf8edffc06c251eca57b57aa8af4b78ab2f2653007c808c';
const POWER = '0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b';
const DTOPIC = '0x41fd86243836b698405554ae311d223dec7e355200f05fd658fb3adffe567668';
const DAY0 = Date.UTC(2026, 11, 14, 16, 0, 0) / 1000; // 协议日 79 的开始（UTC 16:00 = SGT 00:00）
const DAY0_NUM = 79;
const WINDOW_DAYS = 14;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(s) { console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + s); }

let rpcIdx = 0;
async function rpc(method, params, timeout = 60000) {
  let lastErr;
  for (let k = 0; k < 4; k++) {
    const url = RPC_LIST[(rpcIdx + k) % RPC_LIST.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout) });
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 120));
      if (j.result == null) throw new Error('null result');
      rpcIdx = (rpcIdx + k) % RPC_LIST.length;
      return j.result;
    } catch (e) { lastErr = e; await sleep(800 * (k + 1)); }
  }
  throw lastErr;
}
const toT = a => '0x000000000000000000000000' + String(a).slice(2).toLowerCase();
function dayDate(d) {
  const t = Date.UTC(2026, 11, 15) + (d - DAY0_NUM) * 86400000;
  const dt = new Date(t);
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0'), dd = String(dt.getUTCDate()).padStart(2, '0');
  const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getUTCDay()];
  return { mmdd: mm + '-' + dd, cn: (dt.getUTCMonth() + 1) + '月' + dt.getUTCDate() + '日' + wk };
}
async function blockTs(bn) { const b = await rpc('eth_getBlockByNumber', ['0x' + bn.toString(16), false], 25000); return parseInt(b.timestamp, 16); }
async function findBlockByTs(ts) {
  const latest = parseInt(await rpc('eth_blockNumber', [], 20000), 16);
  let lo = 1, hi = latest;
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); const t = await blockTs(mid); if (t < ts) lo = mid + 1; else hi = mid; }
  return lo;
}
async function getLogsPaged(address, topic, from, to, opts = {}) {
  const out = []; let cur = from, chunk = opts.chunk || 20000;
  const minSpan = opts.minSpan || 2000;
  while (cur <= to) {
    const end = Math.min(cur + chunk - 1, to);
    let logs = null;
    try { logs = await rpc('eth_getLogs', [{ address, topics: [topic], fromBlock: '0x' + cur.toString(16), toBlock: '0x' + end.toString(16) }], opts.timeout || 60000); } catch (e) { logs = null; }
    if ((logs == null || logs.length >= 1000) && (end - cur + 1) > minSpan) { chunk = Math.max(Math.floor(chunk / 2), 200); await sleep(120); continue; }
    if (logs == null) { await sleep(1500); continue; }
    out.push(...logs); cur = end + 1; await sleep(60);
  }
  return out;
}

(async () => {
  // 1) 读取旧数据（作为缓存）
  if (!fs.existsSync(TEAMDATA_JS)) throw new Error('teamdata.js not found in repo root');
  const raw = fs.readFileSync(TEAMDATA_JS, 'utf8');
  const jsonStr = raw.slice(raw.indexOf('=') + 1).replace(/;\s*$/, '');
  const old = JSON.parse(jsonStr);
  const oldFrom = old.updated.from, oldTo = old.updated.to;
  log('old teamdata: D' + oldFrom + '..D' + oldTo + ' asOf ' + old.updated.asOf);

  const nowSec = Math.floor(Date.now() / 1000);
  const currentDay = DAY0_NUM + Math.floor((nowSec - DAY0) / 86400);
  const newTo = currentDay;
  const newFrom = currentDay - (WINDOW_DAYS - 1);
  const scanFrom = Math.max(oldTo, newFrom);
  const scanDays = [];
  for (let d = scanFrom; d <= newTo; d++) scanDays.push(d);
  log('currentDay D' + currentDay + ' | new window D' + newFrom + '..D' + newTo + ' | scan days: ' + scanDays.join(','));

  // 2) 需要的日边界：本窗口起始、要扫描的天、以及最后一天结束
  const needBounds = new Set();
  needBounds.add(newFrom);
  scanDays.forEach(d => { needBounds.add(d); needBounds.add(d + 1); });
  const bounds = {};
  if (old.bounds) for (const k of Object.keys(old.bounds)) bounds[k] = old.bounds[k];
  const latest = parseInt(await rpc('eth_blockNumber', [], 20000), 16);
  const boundsNeeded = [...needBounds].filter(d => bounds[d] === undefined).sort((a, b) => a - b);
  log('computing ' + boundsNeeded.length + ' day boundaries: ' + boundsNeeded.join(','));
  let bi = 0;
  async function bw() {
    while (bi < boundsNeeded.length) {
      const d = boundsNeeded[bi++];
      if (d > currentDay + 1) { bounds[d] = latest + 1; continue; }
      const ts = DAY0 + (d - DAY0_NUM) * 86400;
      bounds[d] = await findBlockByTs(ts);
    }
  }
  await Promise.all([bw(), bw(), bw()]);
  log('bounds: ' + [newFrom, ...scanDays].map(d => 'D' + d + '=' + bounds[d]).join(' '));

  // 3) 扫描扫描日：存入事件 + 绑定事件
  const depDays = {}; // d -> [[u, dai, n]]
  for (const d of scanDays) {
    const from = bounds[d], to = Math.min(bounds[d + 1] - 1, latest);
    if (from > to) { depDays[d] = []; continue; }
    const logs = await getLogsPaged(POWER, DTOPIC, from, to, { chunk: 20000, minSpan: 2500 });
    const m = new Map();
    for (const l of logs) {
      const u = '0x' + l.topics[1].slice(26).toLowerCase();
      const dai = BigInt('0x' + l.data.slice(2, 66));
      const x = m.get(u) || { dai: 0n, n: 0 }; x.dai += dai; x.n++; m.set(u, x);
    }
    depDays[d] = [...m.entries()].map(([u, v]) => [u, Number(v.dai / 10000000000000000n) / 100, v.n]);
    log('scan deposits D' + d + ': ' + logs.length + ' events, ' + m.size + ' addrs');
  }
  // 绑定事件（扫描区间内），映射到日
  const parent = new Map();
  if (old.nodes && old.par) { for (let i = 0; i < old.nodes.length; i++) if (old.par[i] >= 0) parent.set(old.nodes[i], old.nodes[old.par[i]]); }
  const seen = new Set();
  const bindDays = {};
  {
    const from = bounds[scanFrom], to = latest;
    const logs = await getLogsPaged(BIND, BTOPIC, from, to, { chunk: 25000, minSpan: 700 });
    for (const l of logs) {
      const blk = parseInt(l.blockNumber, 16);
      const u = '0x' + l.topics[1].slice(26).toLowerCase();
      const p = '0x' + l.topics[2].slice(26).toLowerCase();
      const k = u + '|' + blk; if (seen.has(k)) continue; seen.add(k);
      parent.set(u, p);
      let d = scanFrom; for (let x = scanToBound(blk); x >= scanFrom; x--) { if (blk >= bounds[x]) { d = x; break; } }
      if (blk >= bounds[scanFrom]) { (bindDays[d] = bindDays[d] || []).push(u); }
    }
    function scanToBound(blk) { for (let x = newTo; x >= scanFrom; x--) if (bounds[x] !== undefined && blk >= bounds[x]) return x; return scanFrom; }
    log('scan binds: ' + logs.length + ' events');
  }

  // 4) 合并窗口内每天的存入/绑定
  const dep = {}, binds = {}, net = {};
  for (let d = newFrom; d <= newTo; d++) {
    if (depDays[d]) { dep[d] = depDays[d]; binds[d] = bindDays[d] || []; }
    else if (old.dep && old.dep[d]) { dep[d] = old.dep[d]; binds[d] = (old.binds && old.binds[d]) || []; }
    else throw new Error('missing data for day D' + d + '（旧数据不含该日，需要扩大扫描范围）');
    if (depDays[d] || !old.net || old.net[d] === undefined) net[d] = Math.round(dep[d].reduce((s, x) => s + Number(x[1]), 0) * 100) / 100; else net[d] = old.net[d];
  }
  const seeds = new Set();
  for (let d = newFrom; d <= newTo; d++) { dep[d].forEach(x => seeds.add(x[0])); binds[d].forEach(u => seeds.add(u)); }
  log('window: ' + seeds.size + ' seeds | D' + newTo + ' net ' + net[newTo]);

  // 5) 补全推荐关系（缺失父节点：链上批量查 + 官方 API 兜底）
  async function resolveChain(list) {
    let found = 0; const batchSize = 300;
    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      let logs;
      try { logs = await rpc('eth_getLogs', [{ address: BIND, topics: [BTOPIC, batch.map(toT)], fromBlock: '0x0', toBlock: 'latest' }], 60000); } catch (e) { logs = []; }
      for (const l of logs) { const u = '0x' + l.topics[1].slice(26).toLowerCase(); parent.set(u, '0x' + l.topics[2].slice(26).toLowerCase()); found++; }
      if (i % 900 === 0 && list.length > 400) log('  resolve chain ' + Math.min(i + batchSize, list.length) + '/' + list.length + ' found ' + found);
    }
    return found;
  }
  async function resolveApi(list) {
    let ok = 0, idx = 0;
    async function wk() {
      while (idx < list.length) {
        const a = list[idx++];
        try {
          const r = await fetch('https://awakehelix.io/api/v1/community/' + a, { signal: AbortSignal.timeout(12000) });
          const j = await r.json();
          if (j && j.referrer && j.referrer !== '0x0000000000000000000000000000000000000000') { parent.set(a, j.referrer.toLowerCase()); ok++; }
        } catch (e) {}
        await sleep(100);
      }
    }
    await Promise.all([wk(), wk(), wk(), wk(), wk(), wk()]);
    return ok;
  }
  for (let round = 0; round < 12; round++) {
    const missing = new Set();
    for (const s of seeds) {
      let cur = s, hops = 0;
      while (cur && hops < 90) {
        const p = parent.get(cur);
        if (!p) { missing.add(cur); break; }
        cur = p; hops++;
      }
    }
    log('round ' + round + ': closure missing ' + missing.size);
    if (!missing.size) break;
    const f1 = await resolveChain([...missing]);
    if (f1 === 0) {
      const still = [...missing];
      let f2 = 0;
      if (still.length <= 400) f2 = await resolveApi(still);
      log('  api resolved ' + f2);
      if (f2 === 0) break;
    }
  }
  const closure = new Map();
  for (const s of seeds) {
    let cur = s, hops = 0;
    while (cur && hops < 90) {
      const p = parent.get(cur);
      if (!p) break;
      closure.set(cur, p); cur = p; hops++;
    }
  }
  const nodeIdx = new Map(), nodes = [];
  for (const u of closure.keys()) if (!nodeIdx.has(u)) { nodeIdx.set(u, nodes.length); nodes.push(u); }
  for (const p of closure.values()) if (!nodeIdx.has(p)) { nodeIdx.set(p, nodes.length); nodes.push(p); }
  const par = new Array(nodes.length).fill(-1);
  for (const [u, p] of closure) par[nodeIdx.get(u)] = nodeIdx.get(p);
  log('closure: ' + closure.size + ' edges, ' + nodes.length + ' nodes');

  // 6) 首次存入（newAddrs：{地址: 首次存入的协议日}，只保留首次发生在当前窗口内的）
  const oldNewMap = {};
  if (Array.isArray(old.newAddrs)) {
    // 旧格式：数组（没有日期）→ 用旧窗口里的首次出现日推断
    const firstWin = new Map();
    for (let d = oldFrom; d <= oldTo; d++) for (const x of (old.dep[d] || [])) if (!firstWin.has(x[0])) firstWin.set(x[0], d);
    for (const u of old.newAddrs) if (firstWin.has(u)) oldNewMap[u] = firstWin.get(u);
  } else if (old.newAddrs && typeof old.newAddrs === 'object') {
    Object.assign(oldNewMap, old.newAddrs);
  }
  // 旧数据里在窗口内保留的日子（未被重新扫描的）
  const keptOldDays = [];
  for (let d = newFrom; d <= newTo; d++) if (old.dep && old.dep[d] && !depDays[d]) keptOldDays.push(d);
  const keptSet = new Set();
  for (const d of keptOldDays) for (const x of old.dep[d]) keptSet.add(x[0]);
  const newAddrs = {};
  for (const u of Object.keys(oldNewMap)) { if (oldNewMap[u] >= newFrom) newAddrs[u] = oldNewMap[u]; }
  // 新扫描日期里出现、且不在保留窗口里的地址 → 判断是否「窗口前已有存入」
  const cand = new Set();
  for (const d of scanDays) for (const x of depDays[d]) if (!keptSet.has(x[0])) cand.add(x[0]);
  const candList = [...cand];
  log('first-deposit candidates: ' + candList.length);
  const early = new Set();
  if (candList.length) {
    const windowStartBlock = bounds[newFrom] - 1;
    const batchSize = 300;
    for (let i = 0; i < candList.length; i += batchSize) {
      let batch = candList.slice(i, i + batchSize);
      // 单个 batch 可能超过 1000 条日志 → 递归拆分
      const queue = [batch];
      while (queue.length) {
        const b = queue.pop();
        if (!b.length) continue;
        let logs = null;
        try { logs = await rpc('eth_getLogs', [{ address: POWER, topics: [DTOPIC, b.map(toT)], fromBlock: '0x0', toBlock: '0x' + windowStartBlock.toString(16) }], 60000); } catch (e) { logs = null; }
        if (logs == null) { await sleep(1200); queue.push(b); continue; }
        if (logs.length >= 1000 && b.length > 1) { const mid = Math.floor(b.length / 2); queue.push(b.slice(0, mid), b.slice(mid)); continue; }
        for (const l of logs) early.add('0x' + l.topics[1].slice(26).toLowerCase());
        if (b.length === 1 && logs.length >= 1000) early.add(b[0]); // 单地址也超 1000：视为有历史存入
      }
    }
  }
  log('pre-window depositors among candidates: ' + early.size);
  const firstScanDay = new Map();
  for (const d of scanDays) for (const x of depDays[d]) if (!firstScanDay.has(x[0])) firstScanDay.set(x[0], d);
  for (const u of candList) {
    if (early.has(u)) continue;
    const fd = firstScanDay.get(u);
    if (fd !== undefined) newAddrs[u] = fd;
  }
  log('newAddrs: ' + Object.keys(newAddrs).length);

  // 7) 写出
  const out = {
    updated: { latestDay: newTo, asOf: new Date().toISOString(), from: newFrom, to: newTo },
    days: [], net: {}, dep: {}, binds: {}, nodes: nodes, par: par, newAddrs: newAddrs,
    bounds: {}
  };
  for (let d = newFrom; d <= newTo; d++) { const dt = dayDate(d); out.days.push({ d, mmdd: dt.mmdd, cn: dt.cn }); out.net[d] = net[d]; out.dep[d] = dep[d]; out.binds[d] = binds[d]; }
  for (let d = newFrom; d <= newTo + 1; d++) if (bounds[d] !== undefined) out.bounds[d] = bounds[d];
  const json = JSON.stringify(out);
  fs.writeFileSync(TEAMDATA_JS, 'window.TEAM_DATA=' + json + ';\n');
  fs.writeFileSync(TEAMDATA_JSON, json);
  log('DONE → teamdata.js ' + (fs.statSync(TEAMDATA_JS).size / 1048576).toFixed(2) + ' MB | D' + newFrom + '..D' + newTo + ' | ' + nodes.length + ' nodes');
})().catch(e => { console.error('ERR', e && e.stack || e); process.exit(1); });

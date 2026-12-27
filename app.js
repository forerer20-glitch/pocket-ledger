/* 口袋帳本：手機記帳 PWA。資料只存在這支手機的瀏覽器儲存空間（localStorage），不上傳。 */
'use strict';

const STORE_KEY = 'pocketLedger.v1';
const BACKUP_REMIND_DAYS = 7;
const DATA_SHEET = '_還原資料';
const CHUNK = 30000; // Excel 一格上限 32,767 字

const DEFAULT_CATEGORIES = {
  income: ['薪資', '顧問費', '一次性收入', '其他收入'],
  expense: ['固定', '不定期', '治裝', '牙齒', '其他'],
};

/* ---------- 工具 ---------- */
const $ = (s, el = document) => el.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const parseD = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const monthKey = (s) => s.slice(0, 7);
const daysIn = (y, m) => new Date(y, m + 1, 0).getDate(); // m: 0-based
const dayOf = (y, m, day) => new Date(y, m, Math.min(day, daysIn(y, m)));
const fmt = (n) => (n < 0 ? '-' : '') + '$' + Math.round(Math.abs(n)).toLocaleString('en-US');
const md = (s) => { const d = parseD(s); return `${d.getMonth() + 1}/${d.getDate()}`; };
const daysBetween = (a, b) => Math.round((parseD(b) - parseD(a)) / 86400000);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.add('hidden'), 2200);
}

/* ---------- 資料 ---------- */
function emptyState() {
  return {
    version: 1,
    settings: { categories: structuredClone(DEFAULT_CATEGORIES), budgets: { 不定期: 8000 }, lastBackup: null, createdAt: today() },
    accounts: [{ id: uid(), name: '現金', kind: 'cash', opening: 0 }],
    txns: [], fixed: [], plans: [], goals: [],
  };
}
let S = load();
function load() {
  try { const raw = localStorage.getItem(STORE_KEY); if (raw) return normalize(JSON.parse(raw)); } catch (e) { console.warn(e); }
  return emptyState();
}
function normalize(d) {
  const e = emptyState();
  const s = { ...e, ...d, settings: { ...e.settings, ...(d.settings || {}) } };
  for (const k of ['accounts', 'txns', 'fixed', 'plans', 'goals']) if (!Array.isArray(s[k])) s[k] = [];
  s.goals.forEach((g) => { if (!Array.isArray(g.contributions)) g.contributions = []; });
  // 一次性升級（2026-12-27 主公決定）：外幣改成換算後計入合計，原本設成「不計入」的美金帳戶改為計入
  s.settings.migrations = s.settings.migrations || {};
  if (!s.settings.migrations.fxIncluded) {
    s.accounts.forEach((a) => { if (a.excludeTotal && /美金|美元|USD/i.test(a.name)) a.excludeTotal = false; });
    s.settings.migrations.fxIncluded = true;
  }
  return s;
}
function save() { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }
const acc = (id) => S.accounts.find((a) => a.id === id);
const liveAccounts = (kind) => S.accounts.filter((a) => !a.archived && (!kind || (kind === 'money' ? a.kind !== 'card' : a.kind === kind)));

/* ---------- 外幣 ----------
   外幣帳戶的期初與每筆紀錄都用原幣記；合計時用匯率換成台幣。
   匯率來源：ExchangeRate-API 免費版（open.er-api.com，每天更新一次，免金鑰）。只送出「TWD」這個查詢，不送任何帳戶或金額。 */
const FX_URL = 'https://open.er-api.com/v6/latest/TWD';
const FX_REFRESH_MS = 6 * 3600 * 1000;
const CURRENCIES = [['TWD', '台幣'], ['USD', '美元'], ['JPY', '日圓'], ['EUR', '歐元'], ['CNY', '人民幣'], ['HKD', '港幣'], ['GBP', '英鎊'], ['AUD', '澳幣'], ['SGD', '新加坡幣'], ['KRW', '韓元']];
const curOf = (a) => (a && a.currency) || 'TWD';
const isForeign = (a) => curOf(a) !== 'TWD';
/* 1 單位外幣＝幾台幣；沒有匯率回傳 null */
function twdPer(cur) {
  if (cur === 'TWD') return 1;
  const r = S.settings.fx && S.settings.fx.rates && S.settings.fx.rates[cur];
  return r ? 1 / r : null;
}
const toTwd = (amt, cur) => { const k = twdPer(cur); return k == null ? null : amt * k; };
/* 帳戶餘額換成台幣（算合計用）；外幣沒匯率時回傳 null */
const balanceTwd = (a) => toTwd(balance(a), curOf(a));
/* 一筆紀錄在 a 帳戶那一邊的金額（跨幣別轉帳，轉入方用 toAmount） */
const sideAmt = (t, a) => (t.type === 'transfer' && t.to === a.id && t.toAmount != null ? num(t.toAmount) : num(t.amount));
/* 一筆紀錄的台幣金額（算預算、月收支用） */
const txnTwd = (t) => { const v = toTwd(num(t.amount), curOf(acc(t.account))); return v == null ? 0 : v; };
function fmtCur(n, cur) {
  if (cur === 'TWD' || !cur) return fmt(n);
  const dp = cur === 'JPY' || cur === 'KRW' ? 0 : 2;
  return (n < 0 ? '-' : '') + cur + ' ' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
const fxDate = () => (S.settings.fx && S.settings.fx.updated ? md(ymd(new Date(S.settings.fx.updated * 1000))) : '');
async function refreshFx(force) {
  if (!S.accounts.some((a) => isForeign(a) && !a.archived)) return;
  const fx = S.settings.fx;
  if (!force && fx && Date.now() - (fx.fetchedAt || 0) < FX_REFRESH_MS) return;
  try {
    const r = await fetch(FX_URL, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    const d = await r.json();
    if (d.result !== 'success' || !d.rates || !d.rates.USD) throw new Error('bad response');
    S.settings.fx = { rates: d.rates, updated: d.time_last_update_unix, fetchedAt: Date.now() };
    save(); render();
  } catch (e) {
    console.warn('匯率更新失敗，沿用上次匯率', e);
    if (force) toast(fx ? `連不上匯率網站，沿用 ${fxDate()} 的匯率` : '連不上匯率網站，稍後再試');
  }
}

/* 帳戶餘額。銀行／現金：期初＋收入−支出−轉出＋轉入。信用卡：未繳金額＝刷卡−退款−繳款。 */
function balance(a, until) {
  let b = num(a.opening); // 信用卡的 opening＝開始使用時尚未繳的帳單
  for (const t of S.txns) {
    if (until && t.date > until) continue;
    const amt = sideAmt(t, a);
    if (a.kind === 'card') {
      if (t.account === a.id && t.type === 'expense') b += amt;
      if (t.account === a.id && t.type === 'income') b -= amt;
      if (t.type === 'transfer' && t.to === a.id) b -= amt;
      if (t.type === 'transfer' && t.account === a.id) b += amt;
    } else {
      if (t.account === a.id && t.type === 'income') b += amt;
      if (t.account === a.id && t.type === 'expense') b -= amt;
      if (t.type === 'transfer' && t.account === a.id) b -= amt;
      if (t.type === 'transfer' && t.to === a.id) b += amt;
    }
  }
  return b;
}

/* 信用卡帳期：最近一次結單日、下次結單日、該期扣款日 */
function cardCycle(card, ref = today()) {
  const r = parseD(ref), y = r.getFullYear(), m = r.getMonth();
  let last = dayOf(y, m, card.statementDay);
  if (last > r) last = dayOf(y, m - 1, card.statementDay);
  const next = dayOf(last.getFullYear(), last.getMonth() + 1, card.statementDay);
  // 扣款日：結單後第一個「扣款日」
  let due = dayOf(last.getFullYear(), last.getMonth(), card.dueDay);
  if (due <= last) due = dayOf(last.getFullYear(), last.getMonth() + 1, card.dueDay);
  const lastS = ymd(last);
  const owed = balance(card);
  const owedAtStatement = balance(card, lastS);
  // 結單後已繳的錢
  const paidSince = S.txns.filter((t) => t.type === 'transfer' && t.to === card.id && t.date > lastS).reduce((s, t) => s + num(t.amount), 0);
  const billLeft = Math.max(0, owedAtStatement - paidSince);
  const cycleSpend = S.txns.filter((t) => t.account === card.id && t.type === 'expense' && t.date > lastS).reduce((s, t) => s + num(t.amount), 0);
  return { last: lastS, next: ymd(next), due: ymd(due), owed, bill: owedAtStatement, billLeft, cycleSpend };
}

/* 預算可以把別的分類算進來，例如「其他」算進「不定期」 */
const budgetCats = (cat) => [cat, ...((S.settings.budgetIncludes || {})[cat] || [])];
function monthSpend(cat, mk = monthKey(today())) {
  const cats = budgetCats(cat);
  return S.txns.filter((t) => t.type === 'expense' && cats.includes(t.category) && monthKey(t.date) === mk).reduce((s, t) => s + txnTwd(t), 0);
}
function fixedDoneThisMonth(f, mk = monthKey(today())) { return S.txns.some((t) => t.fixedId === f.id && monthKey(t.date) === mk); }
function goalProgress(g) {
  if (g.linkAccount && acc(g.linkAccount)) return balance(acc(g.linkAccount));
  return g.contributions.reduce((s, c) => s + num(c.amount), 0);
}

/* 未來 N 天要付的：固定支出、預計支出、卡費 */
function upcoming(days = 31) {
  const t0 = today(), r = parseD(t0), end = ymd(new Date(r.getFullYear(), r.getMonth(), r.getDate() + days));
  const out = [];
  for (const f of S.fixed) {
    if (f.active === false) continue;
    for (let k = 0; k < 2; k++) {
      const d = ymd(dayOf(r.getFullYear(), r.getMonth() + k, f.day));
      const mk = monthKey(d);
      if (d > end) continue;
      if (fixedDoneThisMonth(f, mk)) continue;
      if (k === 1 && d < t0) continue;
      if (f.since && d < f.since) continue; // 建立前的不算
      out.push({ kind: 'fixed', date: d, name: f.name, amount: num(f.amount), ref: f, overdue: d < t0 });
    }
  }
  for (const p of S.plans) if (!p.done && p.date <= end) out.push({ kind: 'plan', date: p.date, name: p.name, amount: num(p.amount), ref: p, overdue: p.date < t0 });
  for (const c of liveAccounts('card')) {
    const cy = cardCycle(c);
    if (cy.billLeft > 0) out.push({ kind: 'card', date: cy.due, name: `${c.name} 卡費`, amount: cy.billLeft, ref: c, overdue: cy.due < t0 });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/* ---------- 畫面切換 ---------- */
let TAB = 'home';
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.tab === 'add') return openTxnForm();
  go(b.dataset.tab);
}));
function go(tab) {
  TAB = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  render();
  window.scrollTo(0, 0);
}
function render() {
  const titles = { home: '口袋帳本', list: '明細', plan: '規劃', settings: '設定' };
  $('#title').textContent = titles[TAB];
  $('#view').innerHTML = ({ home: viewHome, list: viewList, plan: viewPlan, settings: viewSettings })[TAB]();
}
function openSheet(html) { $('#sheetBox').innerHTML = html; $('#sheet').classList.remove('hidden'); }
function closeSheet() { $('#sheet').classList.add('hidden'); $('#sheetBox').innerHTML = ''; }
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
const sheetHead = (t) => `<h3>${esc(t)}<button data-act="close">✕</button></h3>`;

/* ---------- 首頁 ---------- */
function viewHome() {
  const money = liveAccounts('money'), cards = liveAccounts('card');
  const counted = money.filter((a) => !a.excludeTotal);
  const noRate = counted.filter((a) => balanceTwd(a) == null);
  const cash = counted.reduce((s, a) => s + (balanceTwd(a) || 0), 0);
  const hasFx = money.some(isForeign);
  const owed = cards.reduce((s, a) => s + balance(a), 0);
  const up = upcoming(31);
  const due = up.reduce((s, u) => s + u.amount, 0);
  let h = '';

  const lb = S.settings.lastBackup;
  if (S.txns.length && (!lb || daysBetween(lb, today()) >= BACKUP_REMIND_DAYS)) {
    h += `<div class="banner">${lb ? `上次備份是 ${md(lb)}，已經 ${daysBetween(lb, today())} 天了。` : '還沒有備份過。'}手機遺失或刪掉主畫面圖示，資料就會不見，請匯出 Excel 存到雲端硬碟。<br><button class="btn sm" data-act="backup">現在備份</button></div>`;
  }
  if (!money.length || (S.accounts.length === 1 && !S.txns.length)) {
    h += `<div class="banner">第一次使用：先到「設定」新增您的銀行帳戶、信用卡和期初餘額。<br><button class="btn sm" data-act="gotoSettings">前往設定</button></div>`;
  }

  h += `<div class="card"><div class="muted">帳戶合計（銀行＋現金）</div><div class="big">${fmt(cash)}</div>
    <div class="muted">信用卡未繳 ${fmt(owed)}　·　31 天內要付 ${fmt(due)}</div>
    <div class="muted">扣掉卡費與要付的，可動用約 <b class="${cash - due < 0 ? 'neg' : ''}">${fmt(cash - due)}</b></div></div>`;

  h += `<div class="card"><h2>各帳戶餘額<small>點帳戶可對帳</small></h2>`;
  for (const a of money) {
    const b = balance(a), bt = balanceTwd(a);
    const right = isForeign(a) ? `${fmtCur(b, curOf(a))}<div class="muted">${bt == null ? '尚無匯率' : '≈ ' + fmt(bt)}</div>` : fmt(b);
    h += `<div class="row tap" data-act="account" data-id="${a.id}"><div class="l"><div class="t">${esc(a.name)}${a.excludeTotal ? '<span class="tag">不計入合計</span>' : ''}</div></div><div class="r ${b < 0 ? 'neg' : ''}">${right}</div></div>`;
  }
  if (hasFx) h += `<div class="muted" style="margin-top:6px">${S.settings.fx ? `外幣按 ${fxDate()} 匯率換算` : '外幣匯率尚未取得'}・<a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Rates By Exchange Rate API</a></div>`;
  if (noRate.length) h += `<div class="muted neg">還沒有匯率，${noRate.map((a) => esc(a.name)).join('、')} 暫時沒算進合計</div>`;
  if (!money.length) h += `<div class="empty">尚未設定帳戶</div>`;
  h += `</div>`;

  if (cards.length) {
    h += `<div class="card"><h2>信用卡</h2>`;
    for (const c of cards) {
      const cy = cardCycle(c);
      h += `<div class="row tap" data-act="account" data-id="${c.id}"><div class="l"><div class="t">${esc(c.name)}</div>
        <div class="muted">本期已刷 ${fmt(cy.cycleSpend)}，${md(cy.next)} 結單${cy.billLeft > 0 ? `｜上期帳單 ${fmt(cy.billLeft)}，${md(cy.due)} 扣款` : ''}</div></div>
        <div class="r">${fmt(cy.owed)}<div class="muted">未繳</div></div></div>`;
    }
    h += `</div>`;
  }

  const budgets = Object.entries(S.settings.budgets || {}).filter(([, v]) => num(v) > 0);
  if (budgets.length) {
    h += `<div class="card"><h2>本月預算<small>${new Date().getMonth() + 1} 月</small></h2>`;
    for (const [cat, lim] of budgets) {
      const used = monthSpend(cat), pct = used / num(lim) * 100;
      const cls = pct > 100 ? 'bad' : pct >= 80 ? 'warn' : '';
      h += `<div style="margin:6px 0 10px"><div class="row" style="border:0;padding:0"><div class="l">${esc(cat)}${budgetCats(cat).length > 1 ? `<span class="muted">（含${esc(budgetCats(cat).slice(1).join('、'))}）</span>` : ''}</div><div class="r">${fmt(used)} / ${fmt(num(lim))}　<b class="${cls === 'bad' ? 'neg' : ''}">${Math.round(pct)}%</b></div></div>
        <div class="bar ${cls}"><i style="width:${Math.min(100, pct)}%"></i></div>
        <div class="muted">${pct > 100 ? `已超支 ${fmt(used - num(lim))}` : `還剩 ${fmt(num(lim) - used)}`}</div></div>`;
    }
    h += `</div>`;
  }

  h += `<div class="card"><h2>接下來要付<small>31 天內</small></h2>`;
  if (!up.length) h += `<div class="empty">沒有待付項目</div>`;
  for (const u of up) {
    const dd = daysBetween(today(), u.date);
    const when = u.overdue ? `<span class="neg">已過 ${-dd} 天</span>` : dd === 0 ? '<b>今天</b>' : `${dd} 天後`;
    const tag = u.kind === 'fixed' ? '固定' : u.kind === 'plan' ? '預計' : '卡費';
    h += `<div class="row"><div class="l"><div class="t">${esc(u.name)}<span class="tag ${u.kind === 'card' ? 'card' : ''}">${tag}</span></div><div class="muted">${md(u.date)}・${when}</div></div>
      <div class="r">${fmt(u.amount)}<br><button class="btn sm sec" data-act="pay-${u.kind}" data-id="${u.ref.id}" data-date="${u.date}">記入</button></div></div>`;
  }
  h += `</div>`;

  const goals = S.goals;
  if (goals.length) {
    h += `<div class="card"><h2>目標</h2>`;
    for (const g of goals) h += goalRow(g);
    h += `</div>`;
  }
  return h;
}
function goalRow(g) {
  const p = goalProgress(g), pct = num(g.target) ? p / num(g.target) * 100 : 0;
  let sub = `${fmt(p)} / ${fmt(num(g.target))}（${Math.round(pct)}%）`;
  if (g.deadline && p < num(g.target)) {
    const r = parseD(today()), d = parseD(g.deadline);
    const months = Math.max(1, (d.getFullYear() - r.getFullYear()) * 12 + d.getMonth() - r.getMonth());
    sub += `｜${g.deadline.replace(/-/g, '/')} 前每月需 ${fmt((num(g.target) - p) / months)}`;
  }
  return `<div class="tap" data-act="goal" data-id="${g.id}" style="margin:6px 0 12px"><div class="row" style="border:0;padding:0"><div class="l">${esc(g.name)}<span class="tag">${esc(g.type || '儲蓄')}</span></div><div class="r">${Math.round(pct)}%</div></div>
    <div class="bar"><i style="width:${Math.min(100, pct)}%"></i></div><div class="muted">${sub}${g.linkAccount && acc(g.linkAccount) ? `｜看「${esc(acc(g.linkAccount).name)}」餘額` : ''}</div></div>`;
}

/* ---------- 明細 ---------- */
let LIST_MONTH = monthKey(today());
function viewList() {
  const [y, m] = LIST_MONTH.split('-').map(Number);
  const items = S.txns.filter((t) => monthKey(t.date) === LIST_MONTH).sort((a, b) => b.date.localeCompare(a.date) || (b.ts || 0) - (a.ts || 0));
  const inc = items.filter((t) => t.type === 'income').reduce((s, t) => s + txnTwd(t), 0);
  const exp = items.filter((t) => t.type === 'expense').reduce((s, t) => s + txnTwd(t), 0);
  let h = `<div class="card"><div class="row" style="border:0"><button class="btn sm sec" data-act="month" data-d="-1">‹</button>
    <b>${y} 年 ${m} 月</b><button class="btn sm sec" data-act="month" data-d="1">›</button></div>
    <div class="two"><div><div class="muted">收入</div><b class="pos">${fmt(inc)}</b></div><div><div class="muted">支出</div><b class="neg">${fmt(exp)}</b></div><div><div class="muted">結餘</div><b>${fmt(inc - exp)}</b></div></div></div>`;
  if (!items.length) return h + `<div class="empty">這個月沒有紀錄</div>`;
  let cur = '';
  h += `<div class="card">`;
  for (const t of items) {
    if (t.date !== cur) { cur = t.date; h += `<div class="daygrp">${md(t.date)}</div>`; }
    const a = acc(t.account), to = acc(t.to);
    const sign = t.type === 'income' ? 'pos' : t.type === 'expense' ? 'neg' : '';
    const title = t.type === 'transfer' ? `${a ? a.name : '?'} → ${to ? to.name : '?'}` : (t.item || t.category);
    const sub = t.type === 'transfer' ? (t.item || '轉帳') : `${t.category}${a ? '・' + a.name : ''}`;
    h += `<div class="row tap" data-act="edit" data-id="${t.id}"><div class="l"><div class="t">${esc(title)}</div><div class="muted">${esc(sub)}${t.note ? '・' + esc(t.note) : ''}</div></div>
      <div class="r ${sign}">${t.type === 'expense' ? '-' : t.type === 'income' ? '+' : ''}${fmtCur(num(t.amount), curOf(a))}${t.type === 'transfer' && t.toAmount != null ? `<div class="muted">→ ${fmtCur(num(t.toAmount), curOf(to))}</div>` : ''}</div></div>`;
  }
  return h + `</div>`;
}

/* ---------- 記帳表單 ---------- */
let F = null; // 表單暫存
function openTxnForm(preset = {}) {
  const existing = preset.id ? S.txns.find((t) => t.id === preset.id) : null;
  F = existing ? { ...existing } : { type: 'expense', date: today(), amount: '', category: '', item: '', note: '', account: lastUsedAccount(), to: '', ...preset };
  if (!F.category && F.type !== 'transfer') F.category = S.settings.categories[F.type][0];
  drawTxnForm(!!existing);
}
function lastUsedAccount() {
  const t = [...S.txns].reverse().find((x) => x.type === 'expense' && acc(x.account) && !acc(x.account).archived);
  return t ? t.account : (liveAccounts()[0] || {}).id || '';
}
function accountOptions(sel, filter) {
  return S.accounts.filter((a) => !a.archived || a.id === sel).filter(filter || (() => true))
    .map((a) => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}${a.kind === 'card' ? '（信用卡）' : ''}</option>`).join('');
}
function drawTxnForm(isEdit) {
  const types = [['expense', '支出'], ['income', '收入'], ['transfer', '轉帳／繳卡費']];
  let h = sheetHead(isEdit ? '修改紀錄' : '記一筆');
  h += `<div class="seg">${types.map(([k, v]) => `<button data-act="ftype" data-v="${k}" class="${F.type === k ? 'on' : ''}">${v}</button>`).join('')}</div>`;
  h += `<input class="amt" id="fAmount" inputmode="decimal" placeholder="0" value="${esc(F.amount)}">`;
  if (F.type !== 'transfer') {
    h += `<label class="f">分類</label><div class="chips">${S.settings.categories[F.type].map((c) => `<button data-act="fcat" data-v="${esc(c)}" class="${F.category === c ? 'on' : ''}">${esc(c)}</button>`).join('')}</div>`;
    h += `<label class="f">項目</label><input id="fItem" placeholder="例如：午餐、捷運" value="${esc(F.item)}">`;
    h += `<label class="f">${F.type === 'expense' ? '從哪裡付（刷卡就選信用卡）' : '存入哪個帳戶'}</label><select id="fAccount">${accountOptions(F.account)}</select>`;
  } else {
    h += `<div class="two"><div><label class="f">從</label><select id="fAccount">${accountOptions(F.account)}</select></div>
      <div><label class="f">到（繳卡費選信用卡）</label><select id="fTo">${accountOptions(F.to)}</select></div></div>`;
    h += `<div id="fToAmtBox" class="${curOf(acc(F.account)) !== curOf(acc(F.to)) ? '' : 'hidden'}"><label class="f">轉入金額（換匯：上面填轉出的原幣金額，這裡填轉入帳戶收到的金額）</label><input id="fToAmt" inputmode="decimal" value="${esc(F.toAmount ?? '')}"></div>`;
    h += `<label class="f">說明</label><input id="fItem" placeholder="例如：繳卡費、轉房租" value="${esc(F.item)}">`;
  }
  h += `<div class="two"><div><label class="f">日期</label><input type="date" id="fDate" value="${F.date}"></div><div><label class="f">備註</label><input id="fNote" value="${esc(F.note)}"></div></div>`;
  h += `<button class="btn full" data-act="fsave">儲存</button>`;
  if (isEdit) h += `<button class="btn full danger" data-act="fdel">刪除這筆</button>`;
  openSheet(h);
  if (!isEdit) setTimeout(() => $('#fAmount') && $('#fAmount').focus(), 50);
}
function readTxnForm() {
  F.amount = $('#fAmount').value; F.item = $('#fItem').value.trim(); F.date = $('#fDate').value || today();
  F.note = $('#fNote').value.trim(); F.account = $('#fAccount').value; if ($('#fTo')) F.to = $('#fTo').value;
  F.toAmount = $('#fToAmt') && $('#fToAmt').value !== '' ? $('#fToAmt').value : null;
}
function saveTxn() {
  readTxnForm();
  const amount = num(F.amount);
  if (!(amount > 0)) return toast('請輸入金額');
  if (!F.account) return toast('請先到設定新增帳戶');
  if (F.type === 'transfer' && (!F.to || F.to === F.account)) return toast('轉入、轉出要選不同帳戶');
  const t = { ...F, amount };
  const cross = t.type === 'transfer' && curOf(acc(t.account)) !== curOf(acc(t.to));
  if (cross && !(num(t.toAmount) > 0)) return toast('換匯請填轉入金額');
  if (cross) t.toAmount = num(t.toAmount); else delete t.toAmount;
  if (t.type !== 'transfer') delete t.to;
  const i = S.txns.findIndex((x) => x.id === t.id);
  if (i >= 0) S.txns[i] = t; else { t.id = uid(); t.ts = Date.now(); S.txns.push(t); }
  if (t.planId) { const p = S.plans.find((x) => x.id === t.planId); if (p) p.done = true; }
  save(); closeSheet(); render(); toast(i >= 0 ? '已修改' : '已記帳');
}

/* ---------- 規劃：固定支出、預計支出、目標 ---------- */
function viewPlan() {
  let h = `<div class="card"><h2>固定支出<button class="btn sm sec" data-act="fixedForm">＋ 新增</button></h2>
    <div class="muted">每月同一天要付的錢（房租、學貸、手機費…）。到期會出現在首頁，按「記入」才算付了。</div>`;
  if (!S.fixed.length) h += `<div class="empty">尚未設定</div>`;
  let total = 0;
  for (const f of S.fixed) {
    if (f.active !== false) total += num(f.amount);
    const a = acc(f.account);
    h += `<div class="row tap" data-act="fixedForm" data-id="${f.id}"><div class="l"><div class="t">${esc(f.name)}${f.active === false ? '<span class="tag">暫停</span>' : ''}${fixedDoneThisMonth(f) ? '<span class="tag">本月已付</span>' : ''}</div>
      <div class="muted">每月 ${f.day} 日・${esc(f.category)}${a ? '・' + esc(a.name) : ''}</div></div><div class="r">${fmt(num(f.amount))}</div></div>`;
  }
  if (S.fixed.length) h += `<div class="muted" style="text-align:right">每月合計 ${fmt(total)}</div>`;
  h += `</div>`;

  h += `<div class="card"><h2>預先規劃的支出<button class="btn sm sec" data-act="planForm">＋ 新增</button></h2>
    <div class="muted">未來某一天會花的一次性支出（看牙、旅遊、繳稅…）。</div>`;
  const plans = [...S.plans].sort((a, b) => (a.done - b.done) || a.date.localeCompare(b.date));
  if (!plans.length) h += `<div class="empty">尚未設定</div>`;
  for (const p of plans) {
    h += `<div class="row tap" data-act="planForm" data-id="${p.id}"><div class="l"><div class="t">${esc(p.name)}${p.done ? '<span class="tag">已付</span>' : ''}</div>
      <div class="muted">${p.date.replace(/-/g, '/')}・${esc(p.category)}</div></div><div class="r">${fmt(num(p.amount))}</div></div>`;
  }
  h += `</div>`;

  h += `<div class="card"><h2>目標（儲蓄、投資…）<button class="btn sm sec" data-act="goalForm">＋ 新增</button></h2>`;
  if (!S.goals.length) h += `<div class="empty">尚未設定</div>`;
  for (const g of S.goals) h += goalRow(g);
  return h + `</div>`;
}

function categoryOptions(type, sel) { return S.settings.categories[type].map((c) => `<option ${c === sel ? 'selected' : ''}>${esc(c)}</option>`).join(''); }

function fixedForm(id) {
  const f = S.fixed.find((x) => x.id === id) || { name: '', amount: '', day: 1, category: '固定', account: (liveAccounts()[0] || {}).id, active: true };
  openSheet(`${sheetHead(id ? '修改固定支出' : '新增固定支出')}
    <label class="f">名稱</label><input id="xName" value="${esc(f.name)}" placeholder="例如：房租">
    <div class="two"><div><label class="f">金額</label><input id="xAmt" inputmode="decimal" value="${esc(f.amount)}"></div>
    <div><label class="f">每月幾號</label><input id="xDay" type="number" min="1" max="31" value="${f.day}"></div></div>
    <div class="two"><div><label class="f">分類</label><select id="xCat">${categoryOptions('expense', f.category)}</select></div>
    <div><label class="f">從哪裡付</label><select id="xAcc">${accountOptions(f.account)}</select></div></div>
    <label class="f"><input type="checkbox" id="xActive" style="width:auto" ${f.active !== false ? 'checked' : ''}> 啟用中</label>
    <button class="btn full" data-act="fixedSave" data-id="${id || ''}">儲存</button>
    ${id ? `<button class="btn full danger" data-act="fixedDel" data-id="${id}">刪除</button>` : ''}`);
}
function planForm(id) {
  const p = S.plans.find((x) => x.id === id) || { name: '', amount: '', date: today(), category: '其他', account: (liveAccounts()[0] || {}).id };
  openSheet(`${sheetHead(id ? '修改預計支出' : '新增預計支出')}
    <label class="f">名稱</label><input id="xName" value="${esc(p.name)}" placeholder="例如：牙齒第 3 期">
    <div class="two"><div><label class="f">金額</label><input id="xAmt" inputmode="decimal" value="${esc(p.amount)}"></div>
    <div><label class="f">預計日期</label><input id="xDate" type="date" value="${p.date}"></div></div>
    <div class="two"><div><label class="f">分類</label><select id="xCat">${categoryOptions('expense', p.category)}</select></div>
    <div><label class="f">從哪裡付</label><select id="xAcc">${accountOptions(p.account)}</select></div></div>
    <button class="btn full" data-act="planSave" data-id="${id || ''}">儲存</button>
    ${id ? `<button class="btn full danger" data-act="planDel" data-id="${id}">刪除</button>` : ''}`);
}
function goalForm(id) {
  const g = S.goals.find((x) => x.id === id) || { name: '', type: '儲蓄', target: '', deadline: '', linkAccount: '', contributions: [] };
  const types = ['儲蓄', '投資', '緊急預備金', '其他'];
  let contrib = '';
  if (id && !g.linkAccount) {
    contrib = `<div class="card" style="margin-top:12px"><h2>存入紀錄<small>合計 ${fmt(goalProgress(g))}</small></h2>
      <div class="two"><input id="cAmt" inputmode="decimal" placeholder="金額"><input id="cDate" type="date" value="${today()}"></div>
      <button class="btn sm sec" style="margin-top:6px" data-act="goalAdd" data-id="${id}">＋ 記一筆存入</button> <button class="btn sm danger" style="margin-top:6px" data-act="goalAdd" data-id="${id}" data-sign="-1">－ 記一筆領出</button>
      ${[...g.contributions].reverse().map((c, i) => `<div class="row"><div class="l">${c.date.replace(/-/g, '/')}</div><div class="r">${fmt(num(c.amount))} <button class="btn sm danger" data-act="goalDelC" data-id="${id}" data-i="${g.contributions.length - 1 - i}">刪</button></div></div>`).join('')}</div>`;
  }
  openSheet(`${sheetHead(id ? '修改目標' : '新增目標')}
    <label class="f">名稱</label><input id="xName" value="${esc(g.name)}" placeholder="例如：第一桶金、ETF">
    <div class="two"><div><label class="f">類型</label><select id="xType">${types.map((t) => `<option ${t === g.type ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <div><label class="f">目標金額</label><input id="xAmt" inputmode="decimal" value="${esc(g.target)}"></div></div>
    <label class="f">期限（可不填）</label><input id="xDate" type="date" value="${g.deadline || ''}">
    <label class="f">進度怎麼算</label><select id="xLink"><option value="">我自己記存入金額</option>${accountOptions(g.linkAccount, (a) => a.kind !== 'card').replace(/<option value="/g, '<option value="').replace(/>([^<]+)<\/option>/g, '>看「$1」的帳戶餘額</option>')}</select>
    <button class="btn full" data-act="goalSave" data-id="${id || ''}">儲存</button>
    ${id ? `<button class="btn full danger" data-act="goalDel" data-id="${id}">刪除</button>` : ''}${contrib}`);
}

/* 一鍵記入：固定、預計、卡費 */
function payFixed(id, date) {
  const f = S.fixed.find((x) => x.id === id);
  openTxnForm({ type: 'expense', amount: f.amount, category: f.category, item: f.name, account: f.account, date: date <= today() ? date : today(), fixedId: f.id });
}
function payPlan(id) {
  const p = S.plans.find((x) => x.id === id);
  openTxnForm({ type: 'expense', amount: p.amount, category: p.category, item: p.name, account: p.account, date: today(), planId: p.id });
}
function payCard(id) {
  const c = acc(id), cy = cardCycle(c);
  openTxnForm({ type: 'transfer', amount: cy.billLeft, account: c.payFrom || (liveAccounts('money')[0] || {}).id, to: c.id, item: `繳${c.name}卡費`, date: today() });
}

/* ---------- 帳戶詳情與對帳 ---------- */
function accountSheet(id) {
  const a = acc(id), b = balance(a);
  const recent = S.txns.filter((t) => t.account === id || t.to === id).sort((x, y) => y.date.localeCompare(x.date)).slice(0, 15);
  let h = sheetHead(a.name);
  if (a.kind === 'card') {
    const cy = cardCycle(a);
    h += `<div class="card"><div class="muted">未繳金額</div><div class="big">${fmt(b)}</div>
      <div class="muted">結單日每月 ${a.statementDay} 日、扣款日每月 ${a.dueDay} 日<br>上次結單 ${md(cy.last)}：帳單 ${fmt(cy.bill)}，尚未繳 ${fmt(cy.billLeft)}（${md(cy.due)} 扣款）<br>本期已刷 ${fmt(cy.cycleSpend)}，${md(cy.next)} 結單</div>
      ${cy.billLeft > 0 ? `<button class="btn full sec" data-act="pay-card" data-id="${id}">記錄繳卡費 ${fmt(cy.billLeft)}</button>` : ''}</div>`;
  } else {
    h += `<div class="card"><div class="muted">帳上餘額</div><div class="big">${fmtCur(b, curOf(a))}</div>${isForeign(a) ? `<div class="muted">${balanceTwd(a) == null ? '尚無匯率' : `≈ ${fmt(balanceTwd(a))}（${fxDate()} 匯率 1 ${curOf(a)} = ${twdPer(curOf(a)).toFixed(4)} 台幣）`}</div>` : ''}</div>`;
  }
  h += `<div class="card"><h2>對帳</h2><div class="muted">${a.kind === 'card' ? '輸入銀行 APP 顯示的未繳金額' : '輸入銀行 APP（或錢包）的實際餘額'}，看帳有沒有對上。</div>
    <div class="two" style="margin-top:6px"><input id="rActual" inputmode="decimal" placeholder="實際金額"><button class="btn" data-act="recon" data-id="${id}">核對</button></div><div id="rOut"></div></div>`;
  h += `<div class="card"><h2>最近紀錄</h2>${recent.length ? recent.map((t) => {
    const out = (a.kind === 'card') ? (t.type === 'expense' || (t.type === 'transfer' && t.account === id)) : (t.type === 'expense' || (t.type === 'transfer' && t.account === id));
    return `<div class="row tap" data-act="edit" data-id="${t.id}"><div class="l"><div class="t">${esc(t.item || t.category || '轉帳')}</div><div class="muted">${md(t.date)}</div></div><div class="r ${out ? 'neg' : 'pos'}">${out ? (a.kind === 'card' ? '+' : '-') : (a.kind === 'card' ? '-' : '+')}${fmtCur(sideAmt(t, a), curOf(a))}</div></div>`;
  }).join('') : '<div class="empty">沒有紀錄</div>'}</div>`;
  openSheet(h);
}
function doRecon(id) {
  const a = acc(id), book = balance(a), actual = num($('#rActual').value);
  if ($('#rActual').value === '') return toast('請輸入實際金額');
  const diff = actual - book;
  a.lastRecon = { date: today(), actual, book }; save();
  const c = curOf(a), f = (n) => fmtCur(n, c);
  if (Math.abs(diff) < (isForeign(a) ? 0.005 : 0.5)) { $('#rOut').innerHTML = `<p class="pos">✓ 對上了，帳上 ${f(book)}。</p>`; return; }
  const what = a.kind === 'card' ? (diff > 0 ? '實際多欠，可能有刷卡沒記' : '實際少欠，可能有退款或繳款沒記') : (diff > 0 ? '實際比帳上多，可能有收入沒記' : '實際比帳上少，可能有支出沒記');
  $('#rOut').innerHTML = `<p>帳上 ${f(book)}，實際 ${f(actual)}，差 <b class="neg">${f(diff)}</b>。${what}。</p>
    <button class="btn sm sec" data-act="reconFix" data-id="${id}" data-diff="${Math.round(diff * 100) / 100}">先補一筆「對帳差額」讓帳對上</button>`;
}
function reconFix(id, diff) {
  const a = acc(id);
  let type = diff > 0 ? 'income' : 'expense';
  if (a.kind === 'card') type = diff > 0 ? 'expense' : 'income';
  S.txns.push({ id: uid(), ts: Date.now(), type, amount: Math.abs(diff), category: type === 'income' ? '其他收入' : '其他', item: '對帳差額', note: '對帳自動補記', account: id, date: today() });
  save(); closeSheet(); render(); toast('已補記差額');
}

/* ---------- 設定 ---------- */
function viewSettings() {
  let h = `<div class="card"><h2>銀行帳戶與現金<button class="btn sm sec" data-act="accForm" data-kind="bank">＋ 新增</button></h2>`;
  for (const a of S.accounts.filter((x) => x.kind !== 'card')) h += `<div class="row tap" data-act="accForm" data-id="${a.id}"><div class="l"><div class="t">${esc(a.name)}${a.archived ? '<span class="tag">已停用</span>' : ''}</div><div class="muted">期初 ${fmt(num(a.opening))}</div></div><div class="r">${fmt(balance(a))}</div></div>`;
  h += `</div><div class="card"><h2>信用卡<button class="btn sm sec" data-act="accForm" data-kind="card">＋ 新增</button></h2>`;
  const cards = S.accounts.filter((x) => x.kind === 'card');
  if (!cards.length) h += `<div class="empty">尚未新增信用卡</div>`;
  for (const a of cards) h += `<div class="row tap" data-act="accForm" data-id="${a.id}"><div class="l"><div class="t">${esc(a.name)}${a.archived ? '<span class="tag">已停用</span>' : ''}</div><div class="muted">結單 ${a.statementDay} 日・扣款 ${a.dueDay} 日${acc(a.payFrom) ? '・從' + esc(acc(a.payFrom).name) + '扣' : ''}</div></div><div class="r">${fmt(balance(a))}</div></div>`;
  h += `</div><div class="card"><h2>每月預算<button class="btn sm sec" data-act="budgetForm">修改</button></h2>`;
  const bs = Object.entries(S.settings.budgets).filter(([, v]) => num(v) > 0);
  h += bs.length ? bs.map(([k, v]) => `<div class="row"><div class="l">${esc(k)}</div><div class="r">${fmt(num(v))}</div></div>`).join('') : '<div class="empty">未設定</div>';
  h += `</div><div class="card"><h2>備份與還原</h2>
    <div class="muted">資料只在這支手機裡。請每週匯出一次 Excel，存到 Google 雲端硬碟。換手機時用「從 Excel 還原」。${S.settings.lastBackup ? `上次備份：${S.settings.lastBackup.replace(/-/g, '/')}` : '還沒有備份過。'}</div>
    <button class="btn full" data-act="backup">匯出 Excel 備份</button>
    <button class="btn full sec" data-act="restore">從 Excel 還原</button>
    <input type="file" id="restoreFile" accept=".xlsx" style="display:none">
    </div>${S.accounts.some(isForeign) ? `<div class="card"><h2>外幣匯率</h2><div class="muted">${S.settings.fx ? `目前用 ${fxDate()} 的匯率（每天更新一次，APP 打開時自動抓）` : '尚未取得匯率'}。只向匯率網站查匯率，不會送出您的帳戶或金額。<br>資料來源：<a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Rates By Exchange Rate API</a></div><button class="btn full sec" data-act="fxRefresh">立即更新匯率</button></div>` : ''}<div class="card"><h2>其他</h2>
    <div class="muted" id="persistInfo">儲存狀態檢查中…</div>
    <button class="btn full danger" data-act="wipe">清除這支手機上的全部資料</button>
    <div class="muted" style="margin-top:8px">口袋帳本 v1.3・資料 ${S.txns.length} 筆</div></div>`;
  setTimeout(showPersist, 0);
  return h;
}
async function showPersist() {
  const el = $('#persistInfo'); if (!el) return;
  const standalone = window.navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  let p = false;
  try { p = navigator.storage && (await navigator.storage.persisted()); } catch (e) { /* 不支援 */ }
  el.innerHTML = `${standalone ? '✓ 從主畫面開啟' : '⚠️ 目前是在瀏覽器分頁開啟，請改用「加入主畫面」的圖示，資料才會放在同一個地方，也比較不會被系統清掉'}<br>${p ? '✓ 已取得持久儲存' : '持久儲存：未取得（系統自行決定，不影響使用）'}`;
}

function accForm(id, kind) {
  const a = acc(id) || { name: '', kind: kind || 'bank', opening: 0, statementDay: 23, dueDay: 11, payFrom: '' };
  const isCard = a.kind === 'card';
  openSheet(`${sheetHead(id ? '修改' + (isCard ? '信用卡' : '帳戶') : '新增' + (isCard ? '信用卡' : '帳戶'))}
    <label class="f">名稱</label><input id="xName" value="${esc(a.name)}" placeholder="${isCard ? '例如：國泰世華卡' : '例如：中國信託'}">
    ${isCard ? `<div class="two"><div><label class="f">結單日（每月）</label><input id="xS" type="number" min="1" max="31" value="${a.statementDay}"></div>
      <div><label class="f">扣款日（每月）</label><input id="xD" type="number" min="1" max="31" value="${a.dueDay}"></div></div>
      <label class="f">從哪個帳戶扣款</label><select id="xPay"><option value="">（不指定）</option>${accountOptions(a.payFrom, (x) => x.kind !== 'card')}</select>
      <label class="f">開始用 APP 時，已出帳還沒扣款的帳單金額</label><input id="xOpen" inputmode="decimal" value="${esc(id ? (a.opening || 0) : '')}" placeholder="0">
      <div class="muted">這一期還沒結單的刷卡，請一筆一筆用「記帳」記在這張卡上。</div>`
    : `<label class="f">幣別</label><select id="xCur">${CURRENCIES.map(([c, n]) => `<option value="${c}" ${curOf(a) === c ? 'selected' : ''}>${n}（${c}）</option>`).join('')}</select>
      <div class="muted">外幣帳戶：期初和之後每筆都用原幣填，首頁自動換成台幣。</div>
      <label class="f">類型</label><select id="xKind"><option value="bank" ${a.kind === 'bank' ? 'selected' : ''}>銀行帳戶</option><option value="cash" ${a.kind === 'cash' ? 'selected' : ''}>現金</option></select>
      <label class="f">期初餘額（開始用 APP 那天的餘額）</label><input id="xOpen" inputmode="decimal" value="${esc(a.opening)}">`}
    ${!isCard ? `<label class="f"><input type="checkbox" id="xExcl" style="width:auto" ${a.excludeTotal ? 'checked' : ''}> 不計入帳戶合計（例如外幣帳戶）</label>` : ''}
    ${id ? `<label class="f"><input type="checkbox" id="xArch" style="width:auto" ${a.archived ? 'checked' : ''}> 停用（不再顯示，舊紀錄保留）</label>` : ''}
    <button class="btn full" data-act="accSave" data-id="${id || ''}" data-kind="${a.kind}">儲存</button>
    ${id && !S.txns.some((t) => t.account === id || t.to === id) ? `<button class="btn full danger" data-act="accDel" data-id="${id}">刪除</button>` : ''}`);
}
function accSave(id, kind) {
  const name = $('#xName').value.trim(); if (!name) return toast('請輸入名稱');
  let a = acc(id);
  if (!a) { a = { id: uid(), kind }; S.accounts.push(a); }
  a.name = name;
  if (a.kind === 'card') {
    a.statementDay = Math.min(31, Math.max(1, num($('#xS').value) || 1));
    a.dueDay = Math.min(31, Math.max(1, num($('#xD').value) || 1));
    a.payFrom = $('#xPay').value;
    a.opening = num($('#xOpen').value);
  } else {
    a.kind = $('#xKind').value; a.opening = num($('#xOpen').value); a.excludeTotal = $('#xExcl').checked;
    const cur = $('#xCur').value; if (cur === 'TWD') delete a.currency; else a.currency = cur;
  }
  if ($('#xArch')) a.archived = $('#xArch').checked;
  save(); closeSheet(); render(); toast('已儲存');
  if (isForeign(a)) refreshFx(!S.settings.fx);
}
function budgetForm() {
  const cats = S.settings.categories.expense;
  openSheet(`${sheetHead('每月預算')}<div class="muted">只填要控管的分類，0 或空白就不顯示。</div>
    ${cats.map((c) => `<label class="f">${esc(c)}</label><input data-bud="${esc(c)}" inputmode="decimal" value="${esc(S.settings.budgets[c] || '')}">`).join('')}
    <button class="btn full" data-act="budgetSave">儲存</button>`);
}

/* ---------- 備份（Excel）---------- */
function buildWorkbook() {
  const wb = XLSX.utils.book_new();
  const name = (id) => (acc(id) || {}).name || '';
  const typeName = { income: '收入', expense: '支出', transfer: '轉帳' };
  const add = (rows, title) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{ '（無資料）': '' }]), title);
  add([...S.txns].sort((a, b) => a.date.localeCompare(b.date)).map((t) => ({ 日期: t.date, 收支: typeName[t.type], 類別: t.category || '', 項目: t.item || '', 金額: num(t.amount), 帳戶: name(t.account), 轉入帳戶: t.to ? name(t.to) : '', 備註: t.note || '' })), '交易明細');
  add(S.accounts.map((a) => ({ 名稱: a.name, 類型: a.kind === 'card' ? '信用卡' : a.kind === 'cash' ? '現金' : '銀行', 幣別: curOf(a), 期初: num(a.opening), 目前餘額或未繳: balance(a), 結單日: a.statementDay || '', 扣款日: a.dueDay || '', 停用: a.archived ? '是' : '' })), '帳戶');
  add(S.fixed.map((f) => ({ 名稱: f.name, 金額: num(f.amount), 每月幾號: f.day, 類別: f.category, 帳戶: name(f.account), 啟用: f.active === false ? '否' : '是' })), '固定支出');
  add(S.plans.map((p) => ({ 名稱: p.name, 金額: num(p.amount), 日期: p.date, 類別: p.category, 帳戶: name(p.account), 已付: p.done ? '是' : '' })), '預計支出');
  add(S.goals.map((g) => ({ 名稱: g.name, 類型: g.type, 目標金額: num(g.target), 期限: g.deadline || '', 目前進度: goalProgress(g), 進度依據: g.linkAccount ? name(g.linkAccount) + '餘額' : '自行記錄' })), '目標');
  const json = JSON.stringify(S), rows = [['這一頁是還原用的資料，請勿修改']];
  for (let i = 0; i < json.length; i += CHUNK) rows.push([json.slice(i, i + CHUNK)]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), DATA_SHEET);
  return wb;
}
async function doBackup() {
  const prev = S.settings.lastBackup;
  S.settings.lastBackup = today(); // 先寫入，讓備份檔還原後不會又跳提醒
  const wb = buildWorkbook();
  const fname = `口袋帳本備份_${today().replace(/-/g, '')}.xlsx`;
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const file = new File([buf], fname, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  let ok = false;
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: fname }); ok = true; } catch (e) { if (e.name === 'AbortError') { S.settings.lastBackup = prev; return toast('已取消'); } }
  }
  if (!ok) {
    const url = URL.createObjectURL(file), a = document.createElement('a');
    a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000); ok = true;
  }
  save(); render(); toast('已匯出，記得存到雲端硬碟');
}
function doRestore(file) {
  const r = new FileReader();
  r.onload = () => {
    try {
      const wb = XLSX.read(new Uint8Array(r.result), { type: 'array' });
      const ws = wb.Sheets[DATA_SHEET];
      if (!ws) throw new Error('找不到還原資料頁');
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
      const json = rows.slice(1).map((x) => x[0] || '').join('');
      const data = normalize(JSON.parse(json));
      if (!confirm(`要用這個檔案取代手機上的資料嗎？\n檔案內有 ${data.txns.length} 筆紀錄、${data.accounts.length} 個帳戶。\n目前手機上的 ${S.txns.length} 筆會被取代。`)) return;
      S = data; save(); go('home'); toast('已還原');
    } catch (e) { console.error(e); alert('這個檔案無法還原：' + e.message + '\n請選口袋帳本匯出的 Excel 檔。'); }
  };
  r.readAsArrayBuffer(file);
}

/* ---------- 事件 ---------- */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const { act, id } = el.dataset;
  const h = {
    close: closeSheet,
    gotoSettings: () => go('settings'),
    backup: doBackup,
    restore: () => $('#restoreFile').click(),
    account: () => accountSheet(id),
    edit: () => { closeSheet(); openTxnForm({ id }); },
    month: () => { const [y, m] = LIST_MONTH.split('-').map(Number); const d = new Date(y, m - 1 + Number(el.dataset.d), 1); LIST_MONTH = ymd(d).slice(0, 7); render(); },
    ftype: () => { readTxnForm(); F.type = el.dataset.v; F.category = F.type === 'transfer' ? '' : S.settings.categories[F.type][0]; drawTxnForm(!!S.txns.find((t) => t.id === F.id)); },
    fcat: () => { F.category = el.dataset.v; document.querySelectorAll('[data-act=fcat]').forEach((b) => b.classList.toggle('on', b === el)); },
    fsave: saveTxn,
    fdel: () => { if (!confirm('確定刪除這筆？')) return; S.txns = S.txns.filter((t) => t.id !== F.id); if (F.planId) { const p = S.plans.find((x) => x.id === F.planId); if (p) p.done = false; } save(); closeSheet(); render(); toast('已刪除'); },
    'pay-fixed': () => payFixed(id, el.dataset.date),
    'pay-plan': () => payPlan(id),
    'pay-card': () => { closeSheet(); payCard(id); },
    recon: () => doRecon(id),
    reconFix: () => reconFix(id, Number(el.dataset.diff)),
    fixedForm: () => fixedForm(id),
    fixedSave: () => {
      const name = $('#xName').value.trim(), amount = num($('#xAmt').value); if (!name || !(amount > 0)) return toast('請填名稱與金額');
      let f = S.fixed.find((x) => x.id === id); if (!f) { f = { id: uid(), since: today() }; S.fixed.push(f); }
      Object.assign(f, { name, amount, day: Math.min(31, Math.max(1, num($('#xDay').value) || 1)), category: $('#xCat').value, account: $('#xAcc').value, active: $('#xActive').checked });
      save(); closeSheet(); render(); toast('已儲存');
    },
    fixedDel: () => { if (!confirm('刪除這個固定支出？（已記的帳不會刪）')) return; S.fixed = S.fixed.filter((x) => x.id !== id); save(); closeSheet(); render(); },
    planForm: () => planForm(id),
    planSave: () => {
      const name = $('#xName').value.trim(), amount = num($('#xAmt').value); if (!name || !(amount > 0)) return toast('請填名稱與金額');
      let p = S.plans.find((x) => x.id === id); if (!p) { p = { id: uid(), done: false }; S.plans.push(p); }
      Object.assign(p, { name, amount, date: $('#xDate').value || today(), category: $('#xCat').value, account: $('#xAcc').value });
      save(); closeSheet(); render(); toast('已儲存');
    },
    planDel: () => { if (!confirm('刪除這個預計支出？')) return; S.plans = S.plans.filter((x) => x.id !== id); save(); closeSheet(); render(); },
    goal: () => goalForm(id),
    goalForm: () => goalForm(id),
    goalSave: () => {
      const name = $('#xName').value.trim(), target = num($('#xAmt').value); if (!name || !(target > 0)) return toast('請填名稱與目標金額');
      let g = S.goals.find((x) => x.id === id); if (!g) { g = { id: uid(), contributions: [] }; S.goals.push(g); }
      Object.assign(g, { name, target, type: $('#xType').value, deadline: $('#xDate').value, linkAccount: $('#xLink').value });
      save(); closeSheet(); render(); toast('已儲存');
    },
    goalDel: () => { if (!confirm('刪除這個目標？')) return; S.goals = S.goals.filter((x) => x.id !== id); save(); closeSheet(); render(); },
    goalAdd: () => { const g = S.goals.find((x) => x.id === id), amount = num($('#cAmt').value); if (!amount) return toast('請輸入金額'); g.contributions.push({ date: $('#cDate').value || today(), amount: Math.abs(amount) * (el.dataset.sign === '-1' ? -1 : 1) }); save(); goalForm(id); render(); },
    goalDelC: () => { const g = S.goals.find((x) => x.id === id); g.contributions.splice(Number(el.dataset.i), 1); save(); goalForm(id); render(); },
    accForm: () => accForm(id, el.dataset.kind),
    accSave: () => accSave(id, el.dataset.kind),
    accDel: () => { if (!confirm('刪除這個帳戶？')) return; S.accounts = S.accounts.filter((a) => a.id !== id); save(); closeSheet(); render(); },
    budgetForm,
    fxRefresh: () => refreshFx(true),
    budgetSave: () => { document.querySelectorAll('[data-bud]').forEach((i) => { S.settings.budgets[i.dataset.bud] = num(i.value); }); save(); closeSheet(); render(); toast('已儲存'); },
    wipe: () => { if (!confirm('確定清除？沒備份的資料會永久消失。')) return; if (!confirm('再確認一次：真的要清除全部資料？')) return; S = emptyState(); save(); go('home'); },
  }[act];
  if (h) { e.preventDefault(); h(); }
});
document.addEventListener('change', (e) => {
  if ((e.target.id === 'fAccount' || e.target.id === 'fTo') && $('#fToAmtBox')) $('#fToAmtBox').classList.toggle('hidden', curOf(acc($('#fAccount').value)) === curOf(acc($('#fTo').value))); if (e.target.id === 'restoreFile' && e.target.files[0]) { doRestore(e.target.files[0]); e.target.value = ''; } });

/* ---------- 啟動 ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if (new URLSearchParams(location.search).has('demo') && !S.txns.length) { S = demoState(); save(); }
render();
refreshFx();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshFx(); });

/* 示範用假資料（網址加 ?demo 才會載入，且手機上沒資料時才會） */
function demoState() {
  const s = emptyState(), d = (n) => ymd(new Date(Date.now() - n * 86400000));
  const cash = s.accounts[0]; cash.opening = 2000;
  const bankA = { id: uid(), name: '示範銀行A', kind: 'bank', opening: 50000 };
  const bankB = { id: uid(), name: '示範銀行B', kind: 'bank', opening: 20000 };
  const card = { id: uid(), name: '示範信用卡', kind: 'card', statementDay: 23, dueDay: 11, payFrom: bankA.id, opening: 4200 };
  s.accounts.push(bankA, bankB, card);
  const T = (n, type, amount, category, item, account, extra = {}) => s.txns.push({ id: uid(), ts: n, type, amount, category, item, account, note: '', date: d(n), ...extra });
  T(9, 'expense', 120, '固定', '早餐', cash.id); T(8, 'expense', 1800, '不定期', '聚餐', card.id);
  T(6, 'expense', 3200, '不定期', '買鞋', card.id); T(5, 'income', 30000, '薪資', '示範薪資', bankA.id);
  T(3, 'expense', 450, '不定期', '電影', card.id); T(2, 'transfer', 10000, '', '存起來', bankA.id, { to: bankB.id }); T(1, 'expense', 85, '固定', '捷運', cash.id);
  s.fixed.push({ id: uid(), name: '房租（示範）', amount: 9000, day: 1, category: '固定', account: bankA.id, active: true });
  s.fixed.push({ id: uid(), name: '手機費（示範）', amount: 599, day: 15, category: '固定', account: cash.id, active: true });
  s.plans.push({ id: uid(), name: '看牙（示範）', amount: 5000, date: d(-20), category: '其他', account: bankA.id, done: false });
  s.goals.push({ id: uid(), name: '緊急預備金（示範）', type: '緊急預備金', target: 100000, deadline: d(-240), linkAccount: bankB.id, contributions: [] });
  s.goals.push({ id: uid(), name: 'ETF（示範）', type: '投資', target: 60000, deadline: '', linkAccount: '', contributions: [{ date: d(4), amount: 5000 }] });
  s.settings.budgets = { 不定期: 8000 };
  return s;
}

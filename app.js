'use strict';
/* PWA：localhost/https 下注册离线缓存（file:// 打开时静默跳过） */
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  navigator.serviceWorker.register('sw.js')
    .then(function () { console.log('SW OK'); })
    .catch(function () {});
  var swRefreshed = sessionStorage.getItem('swRefreshed');
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (!swRefreshed) { sessionStorage.setItem('swRefreshed', '1'); location.reload(); }
  });
}

/* 星星罐 — 打卡项可自定义版
   模型：items 为配置（图标/名称/加减值），days 按日期存 {weight, marks:{itemId:'done'|'miss'}}
   经济：星星完全由打卡记录 + 配置推导，补记/改配置自动重算 */
const LS_KEY = 'bobaFast.v1'; /* 复用旧 key，内含 v2 结构则直接用，v1 结构则迁移 */
const $ = s => document.querySelector(s);
const EMOJI_FX = ['⭐', '✨', '💗', '🌟', '🍬'];
const EMOJI_CHOICES = ['🌙', '⏰', '🌅', '😴', '🛏️',
  '🏃', '🤸', '🧘', '🚴', '🏊', '💪', '🚶', '🏋️', '⚽', '🏀', '🏸', '🥊',
  '🥗', '🍎', '🥦', '🍊', '🥛', '💧', '☕', '🍵', '🧋', '🍬', '💊', '🦷', '🚭', '🚱',
  '📖', '✍️', '📚', '🎵', '🎹', '🎨', '🗣️', '💻', '📝', '🧠',
  '🧹', '💰', '🛒', '🌱', '🐕', '🐈', '🧴', '🛀', '📵', '🎮', '❤️'];
const DEFAULT_ITEMS = [
  { id: 'dinner', name: '不吃晚饭', icon: '🌙', gain: 1, miss: -1, spend: false, mode: 'fixed' },
  { id: 'tea', name: '喝奶茶', icon: '🧋', spend: true, cost: 10, mode: 'fixed' }
];
const SHEET_IDS = { weight: '#weightSheet', settings: '#settingsSheet', trend: '#trendSheet' };
const GAIN_MIN = -5, GAIN_MAX = 5, GOAL_MIN = 2, GOAL_MAX = 30;

/* ---------- 日期工具（必须先于状态初始化：todayStr 依赖 fmtKey，避免 TDZ） ---------- */
const pad = n => String(n).padStart(2, '0');
const fmtKey = (y, m, d) => y + '-' + pad(m) + '-' + pad(d);
function todayStr() { const t = new Date(); return fmtKey(t.getFullYear(), t.getMonth() + 1, t.getDate()); }
function currentMonth() { const t = new Date(); return { y: t.getFullYear(), m: t.getMonth() + 1 }; }

/* ---------- 状态 ---------- */
let goal = 10;
let items = [];
let days = {};
let view = currentMonth();
let selDate = todayStr();
let lastEco = null;
let sheetOpen = null; /* null | 'weight' | 'settings' */
let settingsView = 'list'; /* list | edit */
let draft = null; /* 设置编辑器草稿 */
let meta = {}; /* 杂项状态（最近导出日期等），随数据一起存 */
let fxCtx = null;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const s = JSON.parse(raw);
      if (s && s.v === 2 && Array.isArray(s.items) && s.days) {
        /* 旧数据整备：清理 v7 过渡文案；消费项补 cost（星星经济） */
        const its = s.items.map(it => {
          let fixed = it;
          if (it.id === 'dinner') {
            fixed = Object.assign({}, it);
            if (fixed.name === '晚饭') fixed.name = '不吃晚饭';
            if (fixed.doneText === '没吃' && fixed.missText === '吃了') { delete fixed.doneText; delete fixed.missText; }
          }
          if (fixed.spend && !fixed.cost) {
            fixed = Object.assign({}, fixed, { cost: 10 });
            delete fixed.miss;
          }
          if (!fixed.mode) fixed.mode = 'fixed';
          return fixed;
        });
        return { items: its, days: s.days, goal: clampGoal(s.goal), meta: s.meta || {} };
      }
      if (s && s.days) return migrateV1(s);
    }
  } catch (e) { /* 数据损坏时静默重置 */ }
  return { items: DEFAULT_ITEMS.map(x => Object.assign({}, x)), days: {}, goal: 10 };
}
function clampGoal(g) { g = parseInt(g, 10); if (isNaN(g)) return 10; return Math.min(GOAL_MAX, Math.max(GOAL_MIN, g)); }
function migrateV1(old) {
  const its = DEFAULT_ITEMS.map(x => Object.assign({}, x));
  const ds = {};
  for (const k of Object.keys(old.days)) {
    const r = old.days[k];
    const marks = {};
    if (r.dinner === 'skipped') marks.dinner = 'done';
    else if (r.dinner === 'ate') marks.dinner = 'miss';
    if (r.milkTea) marks.tea = 'done';
    if (r.weight != null || Object.keys(marks).length) {
      ds[k] = { weight: r.weight != null ? r.weight : null, marks: marks };
    }
  }
  return { items: its, days: ds, goal: 10 };
}
/* ---------- 数据维护：每日滚动备份 + 导出/导入 ---------- */
const BACKUP_PREFIX = 'bobaFast.backup.';
const BACKUP_KEEP = 5;
function stateSnapshot() {
  return { v: 2, savedAt: todayStr() + ' ' + new Date().toTimeString().slice(0, 5), items: items, days: days, goal: goal, meta: meta };
}
function dailyBackup() {
  try {
    const k = BACKUP_PREFIX + todayStr();
    if (localStorage.getItem(k)) return; /* 今日已备 */
    localStorage.setItem(k, JSON.stringify(stateSnapshot()));
    const ks = Object.keys(localStorage).filter(x => x.indexOf(BACKUP_PREFIX) === 0).sort();
    while (ks.length > BACKUP_KEEP) localStorage.removeItem(ks.shift());
  } catch (e) { /* 忽略配额错误 */ }
}
function exportData() {
  const data = JSON.stringify(Object.assign({ exportedAt: new Date().toISOString() }, stateSnapshot()));
  const name = '星星罐备份-' + todayStr() + '.json';
  const markDone = function () { meta.lastExport = todayStr(); persist(); toast('📤 已导出，记得存网盘或发给自己'); };
  try {
    const file = new File([data], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: name }).then(markDone).catch(function () { /* 用户取消分享 */ });
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    markDone();
  } catch (e) { toast('❌ 导出失败，试试长按复制数据'); }
}
function importData(fileOrText) {
  /* 支持文件或 JSON 字符串（字符串便于测试与将来粘贴导入） */
  const apply = function (text) {
    try {
      const s = JSON.parse(text);
      if (!s || s.v !== 2 || !Array.isArray(s.items) || !s.days || typeof s.days !== 'object') { toast('❌ 文件格式不对，确认是导出的备份'); return; }
      const nMarked = Object.keys(s.days).filter(k => Object.keys(s.days[k].marks || {}).length).length;
      if (!confirm('备份里有 ' + nMarked + ' 天打卡记录，导入会覆盖当前数据（当前数据先自动留存一份）。确定导入？')) return;
      try { localStorage.setItem('bobaFast.preImport', JSON.stringify(stateSnapshot())); } catch (e) { /* 忽略 */ }
      items = s.items;
      days = s.days;
      goal = clampGoal(s.goal || 10);
      meta = s.meta || {};
      persist();
      settingsView = 'list';
      renderAll();
      toast('✅ 导入完成，数据已恢复');
    } catch (e) { toast('❌ 文件读不出来，确认是备份 JSON'); }
  };
  if (typeof fileOrText === 'string') { apply(fileOrText); return; }
  const rd = new FileReader();
  rd.onload = function () { apply(rd.result); };
  rd.onerror = function () { toast('❌ 文件读不出来，确认是备份 JSON'); };
  rd.readAsText(fileOrText);
}
function backupReminder() {
  try {
    const n = Object.keys(days).length;
    const last = meta.lastExport;
    if (n >= 7 && (!last || dayDiffFrom(last) > 30)) toast('⭐ 已打卡 ' + n + ' 天啦，记得去设置里导出备份～');
  } catch (e) { /* 忽略 */ }
}
function persist() {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ v: 2, items: items, days: days, goal: goal, meta: meta })); } catch (e) { /* 忽略配额错误 */ }
}
function shiftMonth(delta) {
  let y = view.y, m = view.m + delta;
  if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
  view = { y: y, m: m };
}

/* ---------- 星星经济：打卡得星，奖励消耗星；满 goal 星=满罐，可消费；不够则欠星（负数） ---------- */
function computeEconomy() {
  let stars = 0;
  for (const key of Object.keys(days).sort()) {
    const marks = days[key].marks || {};
    for (const it of items) {
      const m = marks[it.id];
      if (!m) continue;
      if (it.spend) stars -= (Number(m) || it.cost || 10);
      else {
        var v = Number(m);
        stars += (isFinite(v)) ? v : (m === 'done' ? it.gain : it.miss);
      }
    }
  }
  return { stars: stars };
}
function findItem(id) { for (const it of items) if (it.id === id) return it; return null; }

function streakOf() {
  const keys = Object.keys(days).sort();
  if (!keys.length) return 0;
  const earliest = keys[0];
  const d = new Date(); d.setHours(12, 0, 0, 0);
  let s = 0;
  while (fmtKey(d.getFullYear(), d.getMonth() + 1, d.getDate()) >= earliest) {
    const rec = days[fmtKey(d.getFullYear(), d.getMonth() + 1, d.getDate())];
    const n = rec ? Object.keys(rec.marks || {}).length : 0;
    if (rec && hasDone(rec)) s++;
    else if (n > 0) break; /* 记了但全没完成 → 断 */
    d.setDate(d.getDate() - 1); /* 未记录的天跳过不打断 */
  }
  return s;
}
function hasDone(rec) {
  const marks = rec.marks || {};
  for (const id of Object.keys(marks)) if (marks[id] === 'done') return true;
  return false;
}

/* ---------- 数据变更 ---------- */
function recOf(key) { return days[key] || { weight: null, marks: {} }; }
let spendTarget = null;
let spendKind = 'done';
function openSpendPanel(it, kind) {
  spendTarget = it;
  spendKind = kind || (it.spend ? 'done' : 'done');
  var isHabit = !it.spend;
  $('#spendTitle').textContent = (it.icon || '') + ' ' + it.name + (isHabit ? ' · 打卡得多少糖果' : ' · 本次消耗多少糖果');
  $('#spendBal').textContent = computeEconomy().stars;
  var last = null;
  for (var k = Object.keys(days).sort().reverse(), i = 0; i < k.length; i++) {
    var m = (days[k[i]].marks || {})[it.id];
    if (m != null) { last = Number(m); break; }
  }
  if (last == null) last = isHabit ? (spendKind === 'miss' ? it.miss : it.gain) : (it.cost || 10);
  $('#spendAmount').value = last;
  $('#spendAmount').min = isHabit ? -10 : 1;
  $('#backdrop').hidden = false;
  requestAnimationFrame(function () { $('#backdrop').classList.add('open'); });
  $('#spendSheet').hidden = false;
  requestAnimationFrame(function () { $('#spendSheet').classList.add('open'); });
  setTimeout(function () { $('#spendAmount').focus(); }, 300);
}
function closeSpend() {
  $('#spendSheet').classList.remove('open');
  $('#backdrop').classList.remove('open');
  setTimeout(function () { $('#spendSheet').hidden = true; $('#backdrop').hidden = true; }, 260);
}
function confirmSpend() {
  const it = spendTarget;
  if (!it) return;
  var amount = parseInt($('#spendAmount').value, 10);
  if (isNaN(amount)) { toast('请输入数量'); return; }
  var isHabit = !it.spend;
  if (isHabit) amount = Math.min(10, Math.max(-10, amount));
  else if (amount < 1) { toast('请输入消耗数量'); return; }
  spendTarget = null;
  var mark = amount === 0 ? null : amount;
  fxCtx = { kind: 'mark', item: it, mark: mark };
  closeSpend();
  setMark(selDate, it.id, mark);
  if (mark === null) toast('已清除该天此项');
}
function setMark(key, itemId, mark) {
  const rec = recOf(key);
  const marks = Object.assign({}, rec.marks);
  if (mark) marks[itemId] = mark; else delete marks[itemId];
  applyRec(key, rec.weight, marks);
}
function setWeight(key, w) {
  const rec = recOf(key);
  applyRec(key, w, rec.marks || {});
}
function applyRec(key, weight, marks) {
  const next = { weight: weight == null ? null : weight, marks: marks };
  if (next.weight == null && !Object.keys(marks).length) delete days[key];
  else days[key] = next;
  persist();
  renderAll();
}

/* ---------- 渲染 ---------- */
function renderAll() {
  const eco = computeEconomy();
  renderHeader(eco);
  renderJar(eco);
  renderQuick();
  renderCalendar();
  renderStats(eco);
  if (sheetOpen === 'settings') renderSettingsBody();
  feedback(eco);
}

function renderHeader(eco) {
  $('#starNum').textContent = '× ' + eco.stars;
  $('#topJar').classList.toggle('owe', eco.stars < 0);
}

const JAR_H = 70, JAR_EMPTY = 92;
function renderJar(eco) {
  const frac = Math.max(0, Math.min(1, eco.stars / goal));
  $('#liquid').style.transform = 'translateY(' + (JAR_EMPTY - frac * JAR_H) + 'px)';
  $('#jarSvg').classList.toggle('has-liquid', eco.stars >= 1);
}

function fmtN(n) { return n > 0 ? '+' + n : String(n); }
function qbtnHTML(it, marks) {
  const m = marks[it.id];
  const head = '<span class="q-ico">' + it.icon + '</span><span class="q-name">' + esc(it.name) + '</span>';
  if (it.spend) {
    const on = !!m;
    const label = it.mode === 'custom' ? '自定义用量' : '消耗 ' + (it.cost || 10) + ' ⭐';
    return '<div class="qbtn qsplit' + (on ? ' spend-done' : '') + '">' + head +
      '<span class="q-acts"><button type="button" class="q-act' + (on ? ' is-spend' : '') +
      '" data-act="item" data-id="' + it.id + '" data-m="done">' + label + '</button></span></div>';
  }
  if (it.mode === 'custom') {
    const doneOn = !!m && m !== 'miss';
    const missOn = m === 'miss';
    return '<div class="qbtn qsplit' + (doneOn ? ' done' : '') + (missOn ? ' miss' : '') + '">' + head +
      '<span class="q-acts">' +
      '<button type="button" class="q-act' + (doneOn ? ' is-done' : '') + '" data-act="item" data-id="' + it.id + '" data-m="done">✓</button>' +
      '<button type="button" class="q-act' + (missOn ? ' is-miss' : '') + '" data-act="item" data-id="' + it.id + '" data-m="miss">✗</button>' +
      '</span></div>';
  }
  return '<div class="qbtn qsplit">' + head +
    '<span class="q-acts">' +
    '<button type="button" class="q-act' + (m === 'done' ? ' is-done' : '') + '" data-act="item" data-id="' + it.id + '" data-m="done">✓ ' + fmtN(it.gain) + '</button>' +
      (it.miss ? '<button type="button" class="q-act' + (m === 'miss' ? ' is-miss' : '') + '" data-act="item" data-id="' + it.id + '" data-m="miss">✗ ' + fmtN(it.miss) + '</button>' : '') +
    '</span></div>';
}
function renderQuick() {
  const r = recOf(selDate);
  const marks = r.marks || {};
  const habits = items.filter(it => !it.spend);
  const spends = items.filter(it => it.spend);
  const w = r.weight;
  const weightBtn = '<button type="button" class="qbtn qweight' + (w != null ? ' set' : '') + '" data-act="weight">' +
    '<span class="q-ico">⚖️</span><span class="q-name">记体重</span>' +
    '<span class="q-state">' + (w != null ? w + ' kg' : '') + '</span></button>';
  let h = '<div class="qgroup"><div class="qg-cap">🔥 习惯打卡</div><div class="qg-row">' +
    habits.map(it => qbtnHTML(it, marks)).join('') + weightBtn + '</div></div>';
  if (spends.length) {
    h += '<div class="qgroup"><div class="qg-cap">🛍️ 奖励消费</div><div class="qg-row">' +
      spends.map(it => qbtnHTML(it, marks)).join('') + '</div></div>';
  }
  $('#quickbar').innerHTML = h;
}

/* ---------- iOS 日历风格：周列表 + 彩色文字标签 ---------- */
const CHIP_COLORS = [
  ['#CFE8FA', '#1B6AA8'], /* 蓝 */
  ['#FCD5CE', '#B03A2E'], /* 红粉 */
  ['#EFD3F7', '#7D3C98'], /* 紫 */
  ['#FFF0A8', '#9A7D0A'], /* 黄 */
  ['#D4F0DC', '#1E8449'], /* 绿 */
  ['#FFE0C7', '#B9770E'], /* 橙 */
  ['#D1F2EB', '#148F77'], /* 青 */
  ['#FADBD8', '#943126']  /* 玫红 */
];
function chipHtml(id, mark) {
  const it = items.find(x => x.id === id);
  if (!it) return '';
  const idx = items.findIndex(x => x.id === id);
  const c = CHIP_COLORS[(idx < 0 ? 0 : idx) % CHIP_COLORS.length];
  if (mark === 'miss') return '<span class="chip chip-miss">' + esc(it.name) + '</span>';
  return '<span class="chip" style="background:' + c[0] + ';color:' + c[1] + '">' + esc(it.name) + '</span>';
}
function renderCalendar() {
  const y = view.y, m = view.m;
  $('#monthLabel').textContent = y + '年' + m + '月';
  const grid = $('#calGrid');
  grid.innerHTML = '';
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7; /* 周一开头 */
  const dim = new Date(y, m, 0).getDate();
  const today = todayStr();
  for (let i = 0; i < offset; i++) {
    const sp = document.createElement('span');
    sp.className = 'acell pad';
    grid.append(sp);
  }
  for (let d = 1; d <= dim; d++) {
    const key = fmtKey(y, m, d);
    const r = recOf(key);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'acell';
    b.setAttribute('data-date', key);
    if (key === today) b.classList.add('is-today');
    if (key > today) { b.classList.add('future'); b.disabled = true; }
    if (key === selDate) b.classList.add('sel');
    b.setAttribute('aria-label', m + '月' + d + '日' + ariaBits(r));
    let inner = '<span class="anum">' + d + '</span>';
    if (r.weight != null) inner += '<span class="d-weight">' + r.weight + '</span>';
    const marks = r.marks || {};
    for (const it of items) {
      const mk = marks[it.id];
      if (mk === 'miss') inner += chipHtml(it.id, 'miss');
      else if (mk) inner += chipHtml(it.id, 'done');
    }
    b.innerHTML = inner;
    b.addEventListener('click', function () {
      selDate = key;
      renderCalendar();
      renderQuick();
    });
    grid.append(b);
  }
  var tb = $('#todayBtn');
  if (tb) { if (selDate === todayStr()) tb.classList.add('active'); else tb.classList.remove('active'); }

}

function ariaBits(r) {
  const marks = r.marks || {};
  const bits = [];
  for (const it of items) {
    const mk = marks[it.id];
    if (mk === 'done') bits.push(it.name + '打卡');
    else if (mk === 'miss') bits.push(it.name + '未完成');
  }
  if (r.weight != null) bits.push('体重' + r.weight + '公斤');
  return bits.length ? '，' + bits.join('，') : '，未记录';
}

function renderStats(eco) {
  $('#stStreak').textContent = streakOf();
  const prefix = view.y + '-' + pad(view.m);
  let done = 0;
  for (const k of Object.keys(days)) {
    if (k.indexOf(prefix) !== 0) continue;
    const marks = days[k].marks || {};
    if (items.some(function (it) { return !it.spend && marks[it.id] === 'done'; })) done++;
  }
  $('#stMonth').textContent = done;
  const wKeys = Object.keys(days).filter(k => days[k].weight != null).sort();
  const wEl = $('#stWeight'), dEl = $('#stDelta');
  if (wKeys.length) {
    const lastKey = wKeys[wKeys.length - 1];
    const cur = days[lastKey].weight;
    wEl.textContent = cur;
    const diff = dayDiffFrom(lastKey);
    const ago = diff <= 0 ? '今天' : (diff === 1 ? '昨天' : diff + '天前');
    if (wKeys.length > 1) {
      const dd = +(cur - days[wKeys[wKeys.length - 2]].weight).toFixed(1);
      if (dd === 0) { dEl.textContent = '持平 · ' + ago; dEl.className = ''; }
      else if (dd < 0) { dEl.textContent = '↓' + (-dd) + ' · ' + ago; dEl.className = 'down'; }
      else { dEl.textContent = '↑' + dd + ' · ' + ago; dEl.className = 'up'; }
    } else { dEl.textContent = ago; dEl.className = ''; }
  } else {
    wEl.textContent = '--'; dEl.textContent = '体重'; dEl.className = '';
  }
}

/* ---------- 体重趋势（近半年折线） ---------- */
function dayDiffFrom(key) {
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const d = new Date(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10));
  return Math.round((base - d) / 86400000);
}
function renderTrend() {
  const body = $('#trendBody');
  const pts = Object.keys(days)
    .filter(function (k) { return days[k].weight != null && dayDiffFrom(k) <= 182; })
    .sort();
  if (pts.length < 2) {
    body.innerHTML = '<p class="rule-hint">' + (pts.length ? '再记录一次就能看到趋势啦' : '还没有体重记录，先记一次吧') + '</p>';
    return;
  }
  const W = 560, H = 250, L = 46, R = 16, T = 20, B = 34;
  const ws = pts.map(function (k) { return days[k].weight; });
  let lo = Math.min.apply(null, ws), hi = Math.max.apply(null, ws);
  const span = Math.max(hi - lo, 2);
  lo = Math.floor((lo - span * 0.15) * 2) / 2;
  hi = Math.ceil((hi + span * 0.15) * 2) / 2;
  const X = function (i) { return L + (W - L - R) * i / (pts.length - 1); };
  const Y = function (v) { return T + (H - T - B) * (1 - (v - lo) / (hi - lo)); };
  let g = '';
  for (let t = 0; t <= 2; t++) {
    const v = lo + (hi - lo) * t / 2;
    const y = (Y(v)).toFixed(1);
    g += '<line x1="' + L + '" y1="' + y + '" x2="' + (W - R) + '" y2="' + y + '" stroke="rgba(91,68,54,.14)" stroke-width="1" stroke-dasharray="4 5"/>' +
      '<text x="' + (L - 6) + '" y="' + (+y + 4) + '" text-anchor="end" class="tl">' + (Math.round(v * 10) / 10) + '</text>';
  }
  const xy = ws.map(function (v, i) { return [X(i), Y(v)]; });
  const line = xy.map(function (p) { return p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join(' ');
  const area = 'M' + xy[0][0].toFixed(1) + ',' + (H - B) + ' L' + line.split(' ').join(' L') + ' L' + xy[xy.length - 1][0].toFixed(1) + ',' + (H - B) + ' Z';
  let dots = '';
  xy.forEach(function (p, i) {
    dots += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="' + (i === xy.length - 1 ? 4.5 : 3) + '" fill="#FFFDF8" stroke="#FF8FAE" stroke-width="2.5"/>';
  });
  const d0 = pts[0].slice(5).replace('-', '/'), d1 = pts[pts.length - 1].slice(5).replace('-', '/');
  body.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="trend-svg" role="img" aria-label="体重折线趋势图">' + g +
    '<path d="' + area + '" fill="rgba(255,143,174,.13)"/>' +
    '<polyline points="' + line + '" fill="none" stroke="#FF8FAE" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>' +
    dots +
    '<text x="' + L + '" y="' + (H - 10) + '" class="tl">' + d0 + '</text>' +
    '<text x="' + (W - R) + '" y="' + (H - 10) + '" text-anchor="end" class="tl">' + d1 + '</text>' +
    '</svg>';
}

/* ---------- 弹层 ---------- */
function showSheet(sh) {
  $('#backdrop').hidden = false;
  sh.hidden = false;
  requestAnimationFrame(function () {
    $('#backdrop').classList.add('open');
    sh.classList.add('open');
  });
}
function openSheet(name) {
  closeSheets(true);
  sheetOpen = name;
  if (name === 'weight') {
    const w = recOf(selDate).weight;
    $('#quickWeightInput').value = w != null ? w : '';
    const parts = selDate.split('-');
    $('#weightTitle').textContent = selDate === todayStr() ? '今日体重' : parseInt(parts[1], 10) + '月' + parseInt(parts[2], 10) + '日体重';
  }
  if (name === 'settings') { settingsView = 'list'; renderSettingsBody(); }
  if (name === 'trend') renderTrend();
  showSheet($(SHEET_IDS[name]));
}
function closeSheets(instant) {
  const wasOpen = sheetOpen !== null;
  sheetOpen = null;
  $('#backdrop').classList.remove('open');
  for (const k of Object.keys(SHEET_IDS)) $(SHEET_IDS[k]).classList.remove('open');
  const hide = function () {
    $('#backdrop').hidden = true;
    for (const k of Object.keys(SHEET_IDS)) $(SHEET_IDS[k]).hidden = true;
  };
  if (instant || !wasOpen) hide();
  else setTimeout(hide, 260);
}

/* ---------- 设置页 ---------- */
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function bindStepVal(id, apply) {
  const el = $('#' + id);
  if (!el) return;
  el.addEventListener('change', function () {
    const n = parseInt(this.value, 10);
    if (isNaN(n)) { renderSettingsBody(); return; } /* 清空后回填原值 */
    apply(n);
    persist();
    renderAll();
  });
}
function renderSettingsBody() {
  const box = $('#settingsBody');
  /* 编辑态只留「保存」，隐藏弹层底部「完成」防止误触丢编辑 */
  const doneBtn = $('#settingsDoneBtn');
  if (doneBtn) doneBtn.style.display = settingsView === 'edit' ? 'none' : '';
  if (settingsView === 'list') {
    const habits = items.filter(it => !it.spend);
    const spends = items.filter(it => it.spend);
    const liHTML = it => {
      const sum = it.spend ? '消耗 ' + (it.cost || 10) + ' ⭐' : (it.miss ? '✓ ' + fmtN(it.gain) + ' · ✗ ' + fmtN(it.miss) : '✓ ' + fmtN(it.gain));
      return '<button type="button" class="item-li" data-act="edit" data-id="' + it.id + '">' +
        '<span class="il-ico">' + it.icon + '</span><span class="il-name">' + esc(it.name) + '</span>' +
        '<span class="il-sum">' + sum + '</span></button>';
    };
    let h = '<div class="set-goal"><span class="sg-label">罐子容量（满罐即可消费奖励）<small>当前满罐 = ' + goal + ' 颗星</small></span>' +
      '<div class="stepper"><button type="button" data-act="goal-dec" aria-label="减少">−</button><input id="goalVal" class="step-val" type="number" inputmode="numeric" min="2" max="30" value="' + goal + '"><button type="button" data-act="goal-inc" aria-label="增加">＋</button></div></div>';
    h += '<p class="group-cap">习惯项</p>';
    h += habits.map(liHTML).join('');
    h += '<button type="button" class="item-li add" data-act="add" data-type="habit"><span class="il-ico">＋</span><span class="il-name">添加习惯项</span></button>';
    h += '<p class="group-cap">奖励消费</p>';
    h += spends.map(liHTML).join('');
    h += '<button type="button" class="item-li add is-spend" data-act="add" data-type="spend"><span class="il-ico">＋</span><span class="il-name">添加奖励消费</span></button>';
    h += '<p class="hint">点打卡项可修改图标、名称和加减值；删除后其历史打卡不再计入。</p>';
    h += '<div class="row2"><button type="button" class="mini-btn" data-act="export">📤 导出数据</button>' +
      '<button type="button" class="mini-btn" data-act="import">📥 导入数据</button></div>' +
      '<input type="file" id="importFile" accept=".json,application/json" hidden>';
    h += '<p class="hint">数据只存在本机：换手机/清缓存前记得导出。每天自动留 5 份本机快照。</p>';
    box.innerHTML = h;
    bindStepVal('goalVal', function (n) { goal = clampGoal(n); });
    const f = $('#importFile');
    if (f) f.addEventListener('change', function () { if (this.files && this.files[0]) importData(this.files[0]); this.value = ''; });
    return;
  }
  /* 编辑视图 */
  const it = draft;
  let h = '<button type="button" class="back-li" data-act="back">← 返回列表</button>';
  h += '<div class="ic-grid">';
  for (const e of EMOJI_CHOICES) {
    h += '<button type="button" class="ic' + (e === it.icon ? ' sel' : '') + '" data-act="icon" data-icon="' + e + '">' + e + '</button>';
  }
  h += '</div>';
  h += '<div class="field"><label for="itemNameInput">名称</label><input id="itemNameInput" type="text" maxlength="8" value="' + esc(it.name) + '" placeholder="如：不吃晚饭"></div>';
  h += '<div class="mode-seg">' +
    '<button type="button" data-act="mode-fixed"' + (it.mode !== 'custom' ? ' class="active"' : '') + '>固定数量</button>' +
    '<button type="button" data-act="mode-custom"' + (it.mode === 'custom' ? ' class="active"' : '') + '>每次自定义</button></div>';
  if (it.spend) {
    if (it.mode !== 'custom') {
      h += '<div class="stepper-row"><span class="sr-label">打卡时 · 消耗星星</span><div class="stepper">' +
        '<button type="button" data-act="cost-dec">−</button><input id="costVal" class="step-val" type="number" inputmode="numeric" min="1" max="30" value="' + (it.cost || 10) + '"><button type="button" data-act="cost-inc">＋</button></div></div>';
    }
    h += '<p class="hint">固定数量=点按钮直接扣；每次自定义=点按钮后自己输入本次消耗。星星不够也会欠星（负数）。</p>';
  } else {
    if (it.mode !== 'custom') {
      h += '<div class="stepper-row"><span class="sr-label">打卡 ✓ 时</span><div class="stepper">' +
        '<button type="button" data-act="gain-dec">−</button><input id="gainVal" class="step-val" type="number" inputmode="numeric" min="-5" max="5" value="' + it.gain + '"><button type="button" data-act="gain-inc">＋</button></div></div>';
      h += '<div class="stepper-row"><span class="sr-label">没打卡 ✗ 时</span><div class="stepper">' +
        '<button type="button" data-act="miss-dec">−</button><input id="missVal" class="step-val" type="number" inputmode="numeric" min="-5" max="5" value="' + it.miss + '"><button type="button" data-act="miss-inc">＋</button></div></div>';
    }
    h += '<p class="hint">每次自定义=点 ✓ 后输入本次得多少糖果（可负数当罚星）；未记录的天不加不扣。</p>';
  }
  h += '<div class="row2 full"><button type="button" class="done-btn" data-act="save">保存</button>';
  if (!it.isNew) h += '<button type="button" class="danger-btn" data-act="del">删除</button>';
  else h += '<span></span>';
  h += '</div>';
  box.innerHTML = h;
  const nameInput = $('#itemNameInput');
  if (nameInput) {
    nameInput.addEventListener('input', function () { draft.name = this.value; });
  }
  bindStepVal('costVal', function (n) { draft.cost = clampCost(n); });
  bindStepVal('gainVal', function (n) { draft.gain = clampGain(n); });
  bindStepVal('missVal', function (n) { draft.miss = clampMiss(n); });
}
function openEditor(id, spend) {
  if (id === 'new') {
    const isSpend = spend === true;
    draft = isSpend
      ? { id: 'i' + Date.now().toString(36), name: '', icon: '🛍️', spend: true, cost: 10, isNew: true }
      : { id: 'i' + Date.now().toString(36), name: '', icon: '⭐', gain: 1, miss: 0, spend: false, isNew: true };
  } else {
    const it = findItem(id);
    if (!it) return;
    draft = Object.assign({ isNew: false, mode: 'fixed' }, it);
    if (draft.spend && !draft.cost) draft.cost = 10;
  }
  settingsView = 'edit';
  renderSettingsBody();
}
function clampGain(v) { return Math.min(GAIN_MAX, Math.max(GAIN_MIN, v)); }
function clampMiss(v) { return Math.min(GAIN_MAX, Math.max(GAIN_MIN, v)); }
function clampCost(v) { return Math.min(GOAL_MAX, Math.max(1, v)); }
function saveDraft() {
  if (!draft.name.trim()) draft.name = '打卡项';
  let rec;
  if (draft.spend) rec = { id: draft.id, name: draft.name.trim(), icon: draft.icon, spend: true, cost: clampCost(draft.cost || 10), mode: draft.mode || 'fixed' };
  else rec = { id: draft.id, name: draft.name.trim(), icon: draft.icon, spend: false, gain: draft.gain, miss: draft.miss, mode: draft.mode || 'fixed' };
  if (draft.isNew) items.push(rec);
  else {
    const it = findItem(draft.id);
    if (it) {
      it.name = rec.name; it.icon = rec.icon; it.spend = rec.spend;
      if (rec.spend) { it.cost = rec.cost; it.mode = rec.mode || 'fixed'; delete it.gain; delete it.miss; }
      else { it.gain = rec.gain; it.miss = rec.miss; delete it.cost; }
    }
  }
  settingsView = 'list';
  fxCtx = { kind: 'config' };
  persist();
  renderAll();
}
function deleteDraft() {
  if (!confirm('删除「' + draft.name + '」？其历史打卡将不再计入。')) return;
  items = items.filter(it => it.id !== draft.id);
  settingsView = 'list';
  fxCtx = { kind: 'config' };
  persist();
  renderAll();
}
function changeGoal(delta) {
  goal = clampGoal(goal + delta);
  fxCtx = { kind: 'goal' };
  persist();
  renderAll();
}

/* ---------- 反馈动效 ---------- */
function bounceJar() {
  replay($('#jarSvg'), 'bounce');
}
function feedback(eco) {
  const old = lastEco;
  lastEco = eco;
  const ctx = fxCtx;
  fxCtx = null;
  if (old === null) return; /* 首次渲染不播报 */
  if (ctx && ctx.kind === 'weight') { toast('⚖️ 体重已记录'); return; }
  const ds = eco.stars - old.stars;
  const crossedFull = old.stars < goal && eco.stars >= goal;
  if (crossedFull) {
    confetti(); bounceJar();
    toast('⭐ 满罐！攒够 ' + goal + ' 星，可以兑换奖励啦');
    return;
  }
  const isCancel = ctx && ctx.kind === 'mark' && ctx.mark === null;
  if (ds < 0) {
    if (isCancel) { toast('已取消，星星已恢复'); return; }
    replay($('#jarSvg'), 'shake');
    if (eco.stars < 0) toast('😭 星星不够也消费了，欠 ' + (-eco.stars) + ' 星…攒回来！');
    else if (ctx && ctx.kind === 'mark' && ctx.item && ctx.item.spend) toast(ctx.item.icon + ' ' + ctx.item.name + ' 消耗 ' + (ctx.item.cost || 10) + ' 星，尽情享受～');
    else if (ctx && ctx.kind === 'mark' && ctx.item) toast(ctx.item.icon + ' ' + ctx.item.name + ' ' + fmtN(ds) + ' 星');
    else toast('−' + (-ds) + ' 星，补回来！');
  } else if (ds > 0) {
    if (isCancel) { toast('已取消，星星已恢复'); return; }
    bounceJar();
    if (ctx && ctx.kind === 'mark' && ctx.item) toast(ctx.item.icon + ' ' + ctx.item.name + ' ＋' + ds + ' 星，离满罐更近啦');
    else toast('⭐ ＋' + ds + ' 星，离满罐更近啦');
  } else if (ctx && ctx.kind === 'mark') {
    toast(isCancel ? '已取消' : '已记录 ✓');
  } else if (ctx && (ctx.kind === 'config' || ctx.kind === 'goal')) {
    toast('设置已保存，账目已重算');
  }
}
function replay(el, cls) {
  el.classList.remove(cls);
  requestAnimationFrame(function () {
    requestAnimationFrame(function () { el.classList.add(cls); });
  });
}
let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('show');
  void t.offsetWidth;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2200);
}
function confetti() {
  if (reduceMotion) return;
  const box = $('#fx');
  for (let i = 0; i < 16; i++) {
    const b = document.createElement('b');
    b.textContent = EMOJI_FX[i % EMOJI_FX.length];
    b.style.left = (28 + Math.random() * 44) + '%';
    b.style.setProperty('--dx', (Math.random() * 160 - 80) + 'px');
    b.style.setProperty('--rt', (Math.random() * 360 - 180) + 'deg');
    b.style.animationDuration = (0.9 + Math.random() * 0.6) + 's';
    b.addEventListener('animationend', function () { b.remove(); });
    box.append(b);
  }
}

/* ---------- 事件绑定 ---------- */
/* 快捷栏：操作的是日历选中的日期（selDate）；点选项记录，再点同选项取消 */
$('#quickbar').addEventListener('click', function (ev) {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'weight') { openSheet('weight'); return; }
  if (act === 'item') {
    const it = findItem(btn.dataset.id);
    if (!it) return;
    if (it.spend && it.mode === 'custom') { openSpendPanel(it, btn.dataset.m); return; }
    if (!it.spend && it.mode === 'custom') { openSpendPanel(it, btn.dataset.m); return; }
    const cur = (recOf(selDate).marks || {})[it.id];
    const want = btn.dataset.m === 'miss' ? 'miss' : 'done';
    const next = cur === want ? null : want;
    fxCtx = { kind: 'mark', item: it, mark: next };
    setMark(selDate, it.id, next);
  }
});
/* 设置页 */
$('#settingsBody').addEventListener('click', function (ev) {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'edit') openEditor(btn.dataset.id);
  else if (act === 'add') openEditor('new', btn.dataset.type === 'spend');
  else if (act === 'export') exportData();
  else if (act === 'import') { const f = $('#importFile'); if (f) f.click(); }
  else if (act === 'back') { settingsView = 'list'; renderSettingsBody(); }
  else if (act === 'icon') { draft.icon = btn.dataset.icon; renderSettingsBody(); }
  else if (act === 'mode-fixed') { draft.mode = 'fixed'; if (!draft.cost) draft.cost = 10; renderSettingsBody(); }
  else if (act === 'mode-custom') { draft.mode = 'custom'; renderSettingsBody(); }
  else if (act === 'gain-dec') { draft.gain = clampGain(draft.gain - 1); renderSettingsBody(); }
  else if (act === 'gain-inc') { draft.gain = clampGain(draft.gain + 1); renderSettingsBody(); }
  else if (act === 'miss-dec') { draft.miss = clampMiss(draft.miss - 1); renderSettingsBody(); }
  else if (act === 'miss-inc') { draft.miss = clampMiss(draft.miss + 1); renderSettingsBody(); }
  else if (act === 'cost-dec') { draft.cost = clampCost((draft.cost || 10) - 1); renderSettingsBody(); }
  else if (act === 'cost-inc') { draft.cost = clampCost((draft.cost || 10) + 1); renderSettingsBody(); }
  else if (act === 'save') saveDraft();
  else if (act === 'del') deleteDraft();
  else if (act === 'goal-dec') changeGoal(-1);
  else if (act === 'goal-inc') changeGoal(1);
});
/* 体重输入 */
$('#quickWeightInput').addEventListener('change', function () {
  const v = parseFloat(this.value);
  fxCtx = { kind: 'weight' };
  setWeight(selDate, isNaN(v) ? null : Math.min(200, Math.max(30, Math.round(v * 10) / 10)));
});
/* 弹层开关 */
$('#settingsBtn').addEventListener('click', function () { openSheet('settings'); });
$('#stWeight').addEventListener('click', function () { openSheet('trend'); });
$('#backdrop').addEventListener('click', function () { closeSheets(); });
$('#spendGo').addEventListener('click', confirmSpend);
$('#spendAmount').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') confirmSpend(); });
document.querySelectorAll('.sheet-close2').forEach(function (b) { b.addEventListener('click', function () { closeSheets(); closeSpend(); }); });
document.querySelectorAll('.sheet-close').forEach(function (b) {
  b.addEventListener('click', function () { closeSheets(); });
});
/* 日历导航 */
$('#prevM').addEventListener('click', function () { shiftMonth(-1); renderCalendar(); renderStats(computeEconomy()); });
$('#nextM').addEventListener('click', function () { shiftMonth(1); renderCalendar(); renderStats(computeEconomy()); });
$('#todayBtn').addEventListener('click', function () {
  view = currentMonth(); selDate = todayStr();
  renderCalendar(); renderStats(computeEconomy());
});

/* ---------- 启动 ---------- */
(function init() {
  const s = loadState();
  items = s.items;
  days = s.days;
  goal = s.goal;
  meta = s.meta || {};
  lastEco = null;
  renderAll();
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* 不支持则忽略 */ }
  dailyBackup();
  setTimeout(backupReminder, 1200);
})();

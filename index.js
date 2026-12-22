require('dotenv').config();
const {
  Client, GatewayIntentBits, MessageType, REST, Routes,
  ActionRowBuilder, SlashCommandBuilder,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
  UserSelectMenuBuilder,
  ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder,
  EmbedBuilder, PermissionFlagsBits, Events, MessageFlags, AttachmentBuilder
} = require('discord.js');
const express = require('express');
const admin = require('firebase-admin');
const cron = require('node-cron');
const util = require('util');
const fs = require('fs');
const path = require('path');

// ==========================================
// 0. 全域防崩潰守護
// ==========================================
// Logs 不能出現互動 token（拿到的人可以在 15 分鐘內冒用機器人回覆）。
// 套件丟出的錯誤物件會帶著完整網址，所以在輸出前統一遮掉。
const redactTokens = (text) => text
  .replace(/(\/(?:webhooks|interactions)\/\d+\/)[A-Za-z0-9_\-.%]{20,}/g, '$1***')
  .replace(/aW50ZXJhY3Rpb246[A-Za-z0-9_\-.=]+/g, '***');
for (const level of ['log', 'info', 'warn', 'error']) {
  const write = console[level].bind(console);
  console[level] = (...args) => write(redactTokens(util.format(...args)));
}

process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ 攔截到未處理的 Promise 拒絕:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️ 攔截到未捕獲的例外異常:', err);
});

// ==========================================
// 1. 喚醒伺服器設定 (Express)
// ==========================================
const app = express();
app.get('/', (req, res) => res.send('Auto-Bot Server is Online!'));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ 網頁伺服器已啟動於 Port ${PORT}`));

const REPORT_CHANNEL_ID = process.env.REPORT_CHANNEL_ID || '1476762995454640159';
const WELCOME_REGISTER_CHANNEL_ID = '1540052273743532122';
const SUPER_ADMIN_ID = '923054816937254932';

const ROLES = {
  VERIFIED: '1540053101120323685',
  UNVERIFIED: '1540053110846791762',
  RETIRED: '1540327837947396166',
  WARDEN_200: '1540337376994402376',
  JOBS: {
    '黑騎士': '1540050432796266526', '聖騎士': '1540051178396844153', '英雄': '1540051228459929631',
    '箭神': '1540051260005154967', '神射手': '1540051322525716601', '冰雷': '1540051347376832594',
    '火毒': '1540051370416017449', '主教': '1540051392138444880', '槍神': '1540051430050897921',
    '拳霸': '1540051450904969317', '刀賊': '1540051596518494228', '鏢賊': '1540051618345652275'
  }
};

// 隊伍 Buff 標準清單
const STANDARD_PARTY_BUFFS = ['眼', '速', '火', '祈禱', '楓祝', '煙霧彈', '置換', '極速'];

// 每個 Buff 的圖示（隊長設定需求時用 icon 點選增減）
const PARTY_BUFF_ICONS = {
  '眼': '🎯', '速': '⚡', '火': '🔥', '祈禱': '✨',
  '楓祝': '🍁', '煙霧彈': '💨', '置換': '🔄', '極速': '🥊'
};
function buffIcon(name) { return PARTY_BUFF_ICONS[name] || '✨'; }

// 使用者自填的暱稱／角色名可能含反引號或 *_~ 之類的 Markdown 符號。
// 只要有一個反引號，後面整段名冊的程式碼區塊就會錯位，排版全部跑掉。
// codeSafe：要放進 `...` 裡的字串，反引號換成外觀相近的全形撇號
function codeSafe(s) {
  return String(s ?? '').replace(/`/g, '＇').replace(/[\r\n]+/g, ' ');
}
// mdSafe：直接露在文字裡的字串，把 Markdown 符號逐一跳脫
function mdSafe(s) {
  return String(s ?? '').replace(/([\\`*_~|<>])/g, '\\$1').replace(/[\r\n]+/g, ' ');
}

const PITY_QUOTES = [
  "贊助苦主一包強力吸水面紙擦眼淚...",
  "全爆補助金：給老哥買碗暖心熱湯喝...",
  "給鐵匠維修槌子的磨損費與精神賠償...",
  "贊助苦主吸收技能書灰燼的心理治療費...",
  "技能書爆破受害者保護協會急難救助金...",
  "給可憐人買本初級教科書冷靜一下...",
  "贊助苦主打不到寶的洗面乳 (洗把臉再來)...",
  "空包彈受害者急難救助金 (請節哀)...",
  "贊助苦主打怪打到手抽筋的特效酸痛貼布...",
  "施捨一張回家卷軸買水錢，兄弟撐住！"
];

// 賭局選項數量上下限：上限 10 是因為面板最多排兩列按鈕（每列 5 顆）
const BET_MIN_OPTIONS = 2;
const BET_MAX_OPTIONS = 10;

// 把發起人填的「每行一個選項」轉成選項陣列
function parseBetOptions(raw) {
  const seen = new Set(), out = [];
  (raw || '').split(/\r?\n/).forEach(line => {
    const name = line.trim().slice(0, 80);          // 80 是 Discord 按鈕文字上限
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;                       // 同名選項只留一個
    seen.add(key);
    out.push({ name, pool: 0, bets: {} });
  });
  return out.slice(0, BET_MAX_OPTIONS);
}

const BOOK_SUCCESS_QUOTES = [
  "給你機會你不中用呀！竟然點過了，善款沒收省下一筆！",
  "恭喜點過！這筆善款是要捐給難民的，看來你不需要了～",
  "可惡！本來想看煙火的，省下一筆急難救助金！",
  "算你運氣好！這筆心靈撫慰金留給下一個爆書的苦主吧！",
  "居然過了！？救濟金自動退回慈善家口袋～"
];

const wizardSessionMap = new Map();
// 剛建完檔的人（userId → 時間）。建完會清掉暫存，舊卡片若還被按到，不能說「流程中斷」嚇人
const wizardDoneMap = new Map();
const WIZ_DONE_TTL_MS = 10 * 60000;
const WIZ_SAVING_TTL_MS = 30000;   // 建檔中擋連按；超過這個時間視為上次卡住，放行
function wizLostMsg(userId) {
  return Date.now() - (wizardDoneMap.get(userId) || 0) < WIZ_DONE_TTL_MS
    ? '✅ 剛剛已經建好了，不用再按。要改資料請重新點一次報到。'
    : '❌ 報到流程已中斷（機器人可能剛重啟），請重新點一次報到。';
}
const userChoiceMap = new Map();

function getRandomPityQuote() { return PITY_QUOTES[Math.floor(Math.random() * PITY_QUOTES.length)]; }
function getRandomBookSuccessQuote() { return BOOK_SUCCESS_QUOTES[Math.floor(Math.random() * BOOK_SUCCESS_QUOTES.length)]; }
function isSuperAdmin(userId, perms) { return userId === SUPER_ADMIN_ID || perms?.has(PermissionFlagsBits.Administrator); }

// ==========================================
// 2. Firebase 初始化連線
// ==========================================
let db;
try {
  if (process.env.FIREBASE_CREDENTIALS) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_CREDENTIALS);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    db = admin.firestore();
    console.log('✅ Firebase Firestore 連線成功');
  } else {
    console.log('⚠️ 未偵測到 FIREBASE_CREDENTIALS，跳過資料庫連線');
  }
} catch (error) {
  console.error('❌ Firebase 初始化失敗:', error.message);
}

// ==========================================
// 3. Client 實例建立
// ==========================================
const client = new Client({
  // GuildMessages 只讓機器人知道「誰標記／回覆了誰」；沒開 MessageContent，所以讀不到訊息文字
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages]
});
client.on('error', (err) => console.error('⚠️ Discord Client 發生錯誤:', err));

// Discord 限流診斷：套件遇到限流會安靜地睡到時間到才重送，畫面就一直「正在思考」且沒有任何紀錄。
// 收到 429 後的那段等待不會觸發 rateLimited，只有 response 事件看得到，所以失敗回應要在這裡記。
// req.route 是套件已把 id 與 token 換掉的樣板路徑；不要改記 req.path（內含互動 token）。
client.rest.on('response', (req, res) => {
  if (res.status < 400) return;
  const h = (k) => res.headers?.get(k) ?? '-';
  console.warn(`🚦 Discord 回應失敗：${req.method} ${req.route} → ${res.status}（retry-after=${h('retry-after')}, scope=${h('x-ratelimit-scope')}, global=${h('x-ratelimit-global')}, via=${h('via')}, server=${h('server')}）`);
});
// 網址裡的互動 token 不能寫進 Logs，一律遮掉。
const maskRoute = (r) => String(r || '').replace(/[A-Za-z0-9_\-.]{40,}/g, '***');
client.rest.on('rateLimited', (i) => {
  console.warn(`🚦 Discord 限流：${i.method} ${maskRoute(i.route)} 等 ${Math.round(i.retryAfter)}ms（global=${i.global}, scope=${i.scope}）`);
});
client.rest.on('invalidRequestWarning', (i) => {
  console.warn(`🚦 Discord 無效請求累計 ${i.count} 次，剩餘 ${Math.round(i.remainingTime)}ms`);
});
client.rest.options.invalidRequestWarningInterval = 50;
// 互動回覆的網址（/webhooks）曾被封鎖 35 分鐘，套件預設會一直睡到解除，醒來時 token 早已過期。
// 要等超過 10 秒就直接放棄、讓錯誤進 Logs；一般幾秒的限流照常等待重送。
const WEBHOOK_GIVE_UP_MS = 10000;
client.rest.options.rejectOnRateLimit = (d) => d.route.startsWith('/webhooks') && d.retryAfter > WEBHOOK_GIVE_UP_MS;

// ==========================================
// 4. 輔助計算工具與里程碑判定
// ==========================================
async function checkLevelMilestone(guild, user, prevLevel, newLevel, mainIgn, job) {
  const pL = parseInt(prevLevel) || 0;
  const nL = parseInt(newLevel) || 0;
  if (nL <= pL) return null;

  let privateEmbed = null;

  if (pL < 70 && nL >= 70) {
    privateEmbed = new EmbedBuilder()
      .setColor(0x9B59B6)
      .setTitle('🎖️【三轉強者誕生】達成 70 級重大突破！')
      .setDescription(`恭喜 <@${user.id}>（\`${mainIgn}\`）順利突破 70 級！\n正式踏入 ${job} 的高階冒險領域，向更強大的首領邁進吧！✨`);
  }

  const prevDecade = Math.floor(pL / 10);
  const newDecade = Math.floor(nL / 10);

  // 200 不在這裡發：由登頂大卡（lv199Transition → lvSendSummit）處理
  if (newDecade > prevDecade && nL >= 120 && nL < 200) {
    const milestoneLevel = newDecade * 10;
    try {
      const channel = await guild.channels.fetch(REPORT_CHANNEL_ID).catch(() => null);
      if (channel?.isTextBased()) {
        const publicEmbed = new EmbedBuilder()
          .setColor(0xE67E22)
          .setTitle('🎉【榮耀里程碑】等級重大突破！')
          .setDescription(`冒險家 <@${user.id}>（\`${mainIgn}\`）達成 **Lv.${milestoneLevel} ${job}** 壯舉！（目前已達 Lv.${nL}）\n全體成員為這份堅持與熱血喝采！🔥`)
          .setTimestamp();

        await channel.send({ embeds: [publicEmbed] });
      }
    } catch (e) { console.error('發送升級祝賀失敗:', e); }
  }

  return privateEmbed;
}

// ==========================================
// 台北時區工具：Render 主機跑 UTC，所有「牆上時間」都必須明確換算
// 台灣無日光節約時間，固定 UTC+8
// ==========================================
const TPE_OFFSET_MS = 8 * 60 * 60 * 1000;

// 把「台北的年月日時分」轉成正確的 epoch 毫秒
function tpeWallClockToMs(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - TPE_OFFSET_MS;
}

// 取得「現在」在台北是幾年幾月幾日
function tpeToday(nowMs = Date.now()) {
  const d = new Date(nowMs + TPE_OFFSET_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function parseDeadline(inputStr) {
  if (!inputStr) return null;
  const str = inputStr.trim().toLowerCase();
  const now = new Date();
  const rel = str.match(/^(\d+)(m|h|d|min|hr|day|分|小時|天)$/);
  if (rel) {
    const val = parseInt(rel[1]);
    const u = rel[2];
    if (u.startsWith('m') || u === '分') return now.getTime() + val * 60000;
    if (u.startsWith('h') || u === '小時') return now.getTime() + val * 3600000;
    if (u.startsWith('d') || u === '天') return now.getTime() + val * 86400000;
  }
  const time = str.match(/^(\d{1,2}):(\d{2})$/);
  if (time) {
    const hh = parseInt(time[1]), mm = parseInt(time[2]);
    if (hh > 23 || mm > 59) return null;
    const t = tpeToday(now.getTime());
    let ms = tpeWallClockToMs(t.year, t.month, t.day, hh, mm);
    if (ms <= now.getTime()) ms += 86400000; // 已過就算明天同一時刻
    return ms;
  }
  // 完整日期一律當台北時間（Render 跑 UTC，用 Date.parse 會整整差 8 小時）。
  // 已經過去的日期直接視為無效，不再掉到下面變成「2026 分鐘後」。
  const abs = rotParseWhen(inputStr, now.getTime(), false);
  if (abs !== null) return abs > now.getTime() ? abs : null;
  // 只有純數字才當作「幾分鐘後」
  if (/^\d+$/.test(str) && parseInt(str) > 0) return now.getTime() + parseInt(str) * 60000;
  return null;
}

// 嚴格日期時間解析與驗證函式
function parseStrictPartyTimestamp(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const dStr = dateStr.trim();
  const tStr = timeStr.trim();

  // 正則檢查格式：YYYY-MM-DD 與 HH:mm (24小時制)
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

  if (!dateRegex.test(dStr) || !timeRegex.test(tStr)) return null;

  const [year, month, day] = dStr.split('-').map(Number);
  const [hour, minute] = tStr.split(':').map(Number);

  // 驗證月日有效性 (防呆：例如 2026-02-31)
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== (month - 1) || probe.getUTCDate() !== day) {
    return null;
  }

  // 隊長填的是台北時間，必須明確換算，否則在 UTC 主機上會整整差 8 小時
  const ms = tpeWallClockToMs(year, month, day, hour, minute);
  return isNaN(ms) ? null : ms;
}

const MONEY_MAX = 1e13;   // 單筆金額上限（10 兆），超過視為輸入錯誤

// 寬鬆版：看不懂就回 0，給經驗值等「0 也沒關係」的地方用。
// 支援 1.5w、150萬、2e、1億500萬 這類寫法，結果一律四捨五入成整數。
function parseMoneyInput(rawStr) {
  if (!rawStr) return 0;
  const s = String(rawStr).toLowerCase().replace(/[,，\s]/g, '');
  const yi = s.match(/(\d+(?:\.\d+)?)(?:億|e)/);
  const wan = s.match(/(\d+(?:\.\d+)?)(?:萬|w)/);
  if (yi || wan) {
    const t = (yi ? parseFloat(yi[1]) * 100000000 : 0) + (wan ? parseFloat(wan[1]) * 10000 : 0);
    return Number.isFinite(t) ? Math.round(t) : 0;
  }
  const n = parseInt(s.replace(/[^0-9]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

// 嚴格版：用在會動到錢的地方。
// 空白 → null；有填但看不懂（「abc」「五千萬」「免費」）→ null；超過上限 → null。
// 呼叫端遇到 null 要退回表單提示，不可以悄悄當成 0。「0」本身是合法的。
function parseMoneyStrict(rawStr, { max = MONEY_MAX } = {}) {
  const s = String(rawStr ?? '').trim().toLowerCase().replace(/[,，\s]/g, '');
  if (!s) return null;
  if (!/^(\d+(?:\.\d+)?(?:億|萬|e|w)?)+$/.test(s)) return null;
  const v = parseMoneyInput(s);
  if (!Number.isFinite(v) || v < 0 || v > max) return null;
  return v;
}

function formatMeso(amount) {
  if (amount >= 100000000) return `${(amount / 100000000).toFixed(2)} 億`;
  if (amount >= 10000) return `${(amount / 10000).toFixed(0)} 萬`;
  return (amount || 0).toLocaleString();
}

function calculateMinTransfers(balances) {
  const debtors = [], creditors = [];
  for (const [id, data] of Object.entries(balances)) {
    const net = Math.round(data.net);
    if (net < -1) debtors.push({ id, ign: data.ign, amount: -net });
    else if (net > 1) creditors.push({ id, ign: data.ign, amount: net });
  }
  debtors.sort((a, b) => b.amount - a.amount);
  creditors.sort((a, b) => b.amount - a.amount);
  const transfers = [];
  let d = 0, c = 0;
  while (d < debtors.length && c < creditors.length) {
    const amt = Math.min(debtors[d].amount, creditors[c].amount);
    if (amt > 0) {
      transfers.push({ from: debtors[d].ign, to: creditors[c].ign, amount: amt });
      debtors[d].amount -= amt;
      creditors[c].amount -= amt;
    }
    if (debtors[d].amount === 0) d++;
    if (creditors[c].amount === 0) c++;
  }
  return transfers;
}

// ========== 名冊讀取：慢沒關係，但絕不假裝使用者沒資料 ==========
// Discord 規則：interaction 要在 3 秒內回應或 defer；defer 過後有 15 分鐘可用。
// 所以「已 defer 的路徑」可以慢慢讀，只有「要跳表單」的路徑才需要搶 3 秒。
const PROFILE_SLOW_MS = 10000;    // 已 defer：給 10 秒，不夠再重試
const PROFILE_FAST_MS = 2500;     // 要跳表單：搶在 Discord 3 秒上限內
const PROFILE_CACHE_TTL = 60000;  // 快取 60 秒；任何寫入都會讓它失效
const PROFILE_STALE_MS = 300000;  // 真的讀不到時，5 分鐘內的舊快取總比空白好
const PROFILE_CACHE = new Map();

const DB_SLOW_MSG = '⏳ 資料庫這次沒回應（伺服器剛喚醒時比較慢），請再按一次。你的資料沒有遺失。';

function cacheProfile(userId, data) {
  if (userId && data) PROFILE_CACHE.set(userId, { data, at: Date.now() });
}
function getCachedProfile(userId, maxAgeMs = PROFILE_CACHE_TTL) {
  const hit = PROFILE_CACHE.get(userId);
  if (!hit || Date.now() - hit.at > maxAgeMs) return null;
  return hit.data;
}
function invalidateProfile(userId) { if (userId) PROFILE_CACHE.delete(userId); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function withTimeout(promise, ms, label = 'Timeout') {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })
  ]);
}

// 回傳 { ok, exists, data, stale }
//   ok:false     → 真的讀不到（逾時／斷線）→ 呼叫端要說「資料庫沒回應」，不是「你沒報到」
//   exists:false → 連線正常，但這個人確實沒有名冊
async function fetchProfile(userId, opts = {}) {
  const { timeoutMs = PROFILE_SLOW_MS, retries = 1, useCache = false } = opts;
  if (!db || !userId) return { ok: false, exists: false, data: {}, reason: 'NO_DB' };

  if (useCache) {
    const cached = getCachedProfile(userId);
    if (cached) return { ok: true, exists: true, data: cached, cached: true };
  }

  for (let i = 0; i <= retries; i++) {
    try {
      const doc = await withTimeout(db.collection('member_profiles').doc(userId).get(), timeoutMs);
      const data = doc?.exists ? doc.data() : null;
      if (data) cacheProfile(userId, data); else invalidateProfile(userId);
      return { ok: true, exists: !!data, data: data || {} };
    } catch (e) {
      console.error(`讀取名冊失敗 (${userId}) 第 ${i + 1} 次：${e.message}`);
      if (i < retries) await sleep(500);
    }
  }

  const stale = getCachedProfile(userId, PROFILE_STALE_MS);
  if (stale) return { ok: true, exists: true, data: stale, stale: true };
  return { ok: false, exists: false, data: {}, reason: 'TIMEOUT' };
}

// 要跳表單的路徑用這個：先吃快取（剛開面板時已經讀過），讀不到也不會卡死 3 秒
async function fetchProfileFast(userId) {
  return fetchProfile(userId, { timeoutMs: PROFILE_FAST_MS, retries: 0, useCache: true });
}

// 舊介面，既有呼叫點沿用；底層已經變成 10 秒 + 重試 + 舊快取保底
async function fetchUserDocSafe(userId) {
  return (await fetchProfile(userId)).data;
}

// 等級一律夾在 1 ~ 200。原本只濾掉非數字，打成 1550 會原封不動存進去。
function clampLevel(raw, fallback = '120') {
  const n = parseInt(String(raw ?? '').replace(/[^0-9]/g, ''), 10);
  if (!Number.isFinite(n) || n <= 0) return String(fallback);
  return String(Math.min(200, Math.max(1, n)));
}

// ── 共用視覺元件：面板一致的分隔線與進度條 ──
const PANEL_DIV = '━━━━━━━━━━━━━━━━';

// ANSI 進度條，用在突襲總計與揪團人數
function ansiBar(done, total, width = 16) {
  const t = Math.max(1, total);
  const filled = Math.max(0, Math.min(width, Math.round((done / t) * width)));
  const pct = Math.round((done / t) * 100);
  const color = pct >= 100 ? 32 : (pct >= 50 ? 33 : 31);
  return '\u001b[' + color + 'm' + '█'.repeat(filled) + '\u001b[30m' + '░'.repeat(width - filled)
    + '\u001b[0m ' + String(pct).padStart(3) + '%';
}

function tpeClock(ms = Date.now()) {
  const d = new Date(ms + TPE_OFFSET_MS);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

// 📤 分享面板：只貼「當下狀態的快照」，不帶任何按鈕。
// 帶按鈕的話，別人按下去動到的是他自己的資料，或是產生第二份不會同步的活面板。
async function sharePanelSnapshot(interaction, embeds, opts = {}) {
  const parts = [`📤 由 <@${interaction.user.id}> 分享　‧　<t:${Math.floor(Date.now() / 1000)}:t>`];

  if (opts.hint) parts.push(opts.hint);
  try {
    const ch = interaction.channel;
    if (!ch?.isTextBased()) throw new Error('這裡不能發訊息');
    // 連結做成按鈕比藏在文字裡的 markdown 連結好按太多了
    const components = opts.jumpUrl
      ? [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel('🔗 前往原面板（可操作）').setStyle(ButtonStyle.Link).setURL(opts.jumpUrl)
        )]
      : [];
    await ch.send({
      content: parts.join('　‧　'),
      embeds, components,
      allowedMentions: { parse: [] }   // 快照不要真的 tag 到人
    });
    return true;
  } catch (e) {
    console.error('分享面板失敗:', e.message);
    return false;
  }
}

async function replyShareResult(interaction, okFlag) {
  const msg = okFlag ? '📤 已把目前的畫面公開貼到這個頻道了。' : '❌ 分享失敗，機器人可能沒有在這個頻道發言的權限。';
  try {
    if (interaction.deferred || interaction.replied) await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral });
    else await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
  } catch { /* ignore */ }
}

// 面板重繪失敗時，至少讓操作者知道（原本是 .catch(() => {}) 全部吞掉）
async function warnRefreshFailed(interaction, what) {
  if (!interaction) return;
  const msg = `⚠️ ${what}面板重繪失敗，但**資料已經存好了**。請按面板上的 🔄 即時更新 重新抓一次。`;
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
    }
  } catch { /* 連通知都送不出去就算了 */ }
}

async function getActiveBetDoc() {
  if (!db) return null;
  try {
    const snap = await db.collection('active_bets').where('isSettled', '==', false).limit(1).get();
    return snap.empty ? null : snap.docs[0];
  } catch { return null; }
}

// 伺服器暱稱的固定格式：綽號[等級_職業]，上限 32 字是 Discord 的硬限制
// 賭局結算租約：結算進行中（settlingAt 在 90 秒內）就不收下注與抖內。
// 租約會過期，所以機器人在結算途中當掉也不會永遠卡死。
const BET_SETTLE_LEASE_MS = 90000;
function betIsSettling(bet, nowMs = Date.now()) {
  return !!bet?.settlingAt && nowMs - bet.settlingAt < BET_SETTLE_LEASE_MS;
}

function rosterNickname(profile) {
  const nick = String(profile?.nickname || '').trim();
  const lv = String(profile?.mainLevel || '').trim();
  const job = String(profile?.mainJob || '').trim();
  // 三樣缺一樣就不組。以前綽號空白時會組出「[187_黑騎士]」這種開頭是方括號的暱稱，
  // 看起來像名字被清空；寧可回空字串讓呼叫端講出原因，也不要寫進一個怪名字。
  if (!nick || !lv || !job) return '';
  const tail = `[${lv}_${job}]`;
  // 超長時截的是綽號，不是尾巴 —— 整串硬切 32 字會把「]」切掉
  const head = [...nick].slice(0, Math.max(1, 32 - tail.length)).join('');
  return `${head}${tail}`.substring(0, 32);
}

// 改暱稱很常失敗，而 Discord 只會回一句「Missing Permissions」，查不出是哪一種。
// 所以動手前自己先判斷，把原因翻成可以照做的白話。
// 以前這裡是 .catch(() => {})，失敗完全無聲，使用者還會收到「暱稱已同步更新」。
async function applyNickname(guild, userId, nick) {
  const name = String(nick || '').trim().substring(0, 32);
  if (!guild) return { ok: false, reason: '讀不到伺服器資料' };
  if (!name) return { ok: false, reason: '名冊裡缺綽號、等級或本尊職業，組不出暱稱（請他按「🏷️ 補填暱稱」填綽號，或用 /名冊 報到）' };

  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return { ok: false, reason: '這個人已經不在伺服器裡' };
  if (member.nickname === name) return { ok: true, skipped: true, name };

  const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
  if (!me) return { ok: false, reason: '讀不到機器人自己的成員資料' };
  if (!me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
    return { ok: false, reason: '機器人沒有「管理暱稱」權限（伺服器設定 → 身分組 → 機器人的身分組 → 打開「管理暱稱」）' };
  }
  if (userId === guild.ownerId) {
    return { ok: false, owner: true, reason: '對方是伺服器擁有者 —— Discord 規定任何機器人都改不了擁有者的暱稱，這個無解，只能請他自己改' };
  }
  if (!member.manageable) {
    const top = member.roles.highest;
    const mine = me.roles.highest;
    return {
      ok: false, hierarchy: true,
      reason: `機器人的身分組「${mine?.name || '?'}」排在對方的「${top?.name || '最高身分組'}」下面，改不動。`
        + `請到 伺服器設定 → 身分組，把機器人的身分組拖到「${top?.name || '那個身分組'}」上面`
    };
  }

  try {
    await member.setNickname(name);
    return { ok: true, name };
  } catch (e) {
    console.error(`改暱稱失敗（${userId} ➔ ${name}）:`, e?.message || e);
    return { ok: false, reason: `Discord 回報：${e?.message || '不明錯誤'}` };
  }
}

async function syncMemberRoles(guild, userId, profileData) {
  try {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return;

    // 退休只是「多一個標記」：職業身分組、已認證、Lv200 典獄長一律保留不動。
    // 200 等不代表退休，很多人還在玩小號，所以不會因為等級自動被標記。
    if (ROLES.RETIRED) {
      const hasRetired = member.roles.cache.has(ROLES.RETIRED);
      if (profileData.isRetired && !hasRetired) {
        await member.roles.add(ROLES.RETIRED).catch(() => {});
      } else if (!profileData.isRetired && hasRetired) {
        await member.roles.remove(ROLES.RETIRED).catch(() => {});
      }
    }

    const activeJobs = new Set();
    if (profileData.mainJob) activeJobs.add(profileData.mainJob);
    (profileData.subs || []).forEach(s => {
      if (s?.job) activeJobs.add(s.job);
    });

    const rolesToAdd = [ROLES.VERIFIED];
    activeJobs.forEach(jobName => {
      if (ROLES.JOBS[jobName]) rolesToAdd.push(ROLES.JOBS[jobName]);
    });
    if (parseInt(profileData.mainLevel) >= 200) rolesToAdd.push(ROLES.WARDEN_200);

    const safeRolesToAdd = rolesToAdd.filter(Boolean);
    const allJobIds = Object.values(ROLES.JOBS).filter(Boolean);
    const rolesToRemove = member.roles.cache.filter(r =>
      (allJobIds.includes(r.id) && !safeRolesToAdd.includes(r.id)) ||
      r.id === ROLES.UNVERIFIED ||
      (r.id === ROLES.WARDEN_200 && parseInt(profileData.mainLevel) < 200)
    );

    if (rolesToRemove.size) await member.roles.remove(rolesToRemove).catch(() => {});
    if (safeRolesToAdd.length) await member.roles.add(safeRolesToAdd).catch(() => {});
  } catch (e) { console.error('身分組同步異常:', e.message); }
}

// ==========================================
// 5. UI 模組建構
// ==========================================
function buildRegisterPanelEmbed() {
  return new EmbedBuilder()
    .setColor(0x57F287)
    .setTitle('📝【冒險家名冊登記 / 更新中心】')
    .setDescription(
      `歡迎來到冒險者名冊！這裡是**名冊自助中心** —— 下面每一顆按鈕都只會動到**你自己**的資料。\n\n` +
      `📝 **報到 / 更新名冊** —— 第一次來、或要加分身小號\n` +
      `🪪 **我的名片** —— 看自己的資料，裡面還能管分身、看突襲進度與行程\n` +
      `🆙 **更新等級** —— 升級了就來按，所有角色一次改完\n` +
      `✏️ **改角色名** —— 遊戲裡改名後同步過來，職業與等級不會變\n\n` +
      `✨ **機器人自動執行**：\n` +
      `• 自動將伺服器暱稱更新為 \`綽號[等級_職業]\`。\n` +
      `• 自動發放本尊與分身專屬職業身分組。`
    )
    .setFooter({ text: '所有按鈕的回覆都只有你自己看得到，不會洗頻' });
}

function buildRegisterPanelComponents() {
  // 這張面板是公開貼在頻道的，誰都會按到，所以每一顆都必須「只動按的人自己」，
  // 而且回覆一律是私密的。特別注意：名片上的 refresh_card 用的是 deferUpdate，
  // 會去編輯按鈕所在的那則訊息 —— 放到公開面板上會把面板覆蓋成某個人的名片，
  // 所以這裡用獨立的 panel_my_card，改成私密回覆。
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_trigger_wizard_main').setLabel('📝 報到 / 更新名冊').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('panel_my_card').setLabel('🪪 我的名片').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('card_btn_update_level').setLabel('🆙 更新等級').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('card_btn_rename_char').setLabel('✏️ 改角色名').setStyle(ButtonStyle.Secondary)
    )
  ];
}

// 表單裡的職業下拉選單。current 有值才預選；沒有就一定要自己點，不替任何人決定職業
// 不設成必填：舊版手機 Discord App 看不到表單裡的下拉選單，必填會讓整張表單送不出去
// （畫面只跳「出問題了，再試一次」，機器人完全收不到）。沒選到的由送出後的流程補選或說明。
function jobSelectLabel(customId, label, current) {
  const menu = new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder('🔽 點此選擇職業').setRequired(false)
    .addOptions(Object.keys(ROLES.JOBS).map(j => new StringSelectMenuOptionBuilder().setLabel(j).setValue(j).setDefault(current === j)));
  return new LabelBuilder().setLabel(label).setStringSelectMenuComponent(menu);
}

// 表單送出卻沒有職業：多半是沒點選單，或手機 App 太舊、表單裡根本看不到選單
const NO_JOB_MSG = '❌ 沒有收到職業。\n'
  + '・表單裡有職業選單：重新開一次表單，記得點選職業。\n'
  + '・表單裡**看不到**職業選單：手機的 Discord App 版本太舊，請到 App Store／Google Play 更新，或改用電腦版再試。';

// 部署前就開著的舊表單沒有下拉欄位，回傳空字串讓呼叫端處理
function pickedJob(interaction, customId) {
  try { return interaction.fields.getStringSelectValues(customId)[0] || ''; } catch { return ''; }
}

function buildWizardConfigCard(userId) {
  const session = wizardSessionMap.get(userId);
  if (!session) return null;
  const isMain = session.step === 'MAIN';
  const char = isMain ? session.main : session.currentSub;

  const jobOptions = Object.keys(ROLES.JOBS).map(j =>
    new StringSelectMenuOptionBuilder().setLabel(j).setValue(j).setDefault(char.job === j)
  );

  const rowJob = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('wiz_select_job').setPlaceholder(`🔽 選擇 ${char.ign} 的職業 (目前: ${char.job || '未選擇'})`).addOptions(jobOptions)
  );
  // 新人常在第一頁送出後就以為填完了，其實什麼都還沒存。
  // 所以：建檔按鈕獨立一排、整張卡片只有它是綠色，卡片上方再用大字講「還沒存檔」。
  const rowBtns = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('wiz_btn_add_sub').setLabel('➕ 加填分身角色').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('wiz_btn_retire')
      .setLabel(session.isRetired ? '🚪 退休中（點此改回現役）' : '🟢 現役中（點此標記退休）')
      .setStyle(ButtonStyle.Secondary)
  );
  const rowFinish = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('wiz_btn_finish').setLabel('💾 立即建檔（按了才會存）').setStyle(ButtonStyle.Success)
  );

  const embed = new EmbedBuilder()
    .setColor(0xE67E22)
    .setTitle(`⚠️ 尚未存檔｜正在設定：${isMain ? '👑 本尊角色' : `⚔️ 分身角色 #${session.subs.length + 1}`}`)
    .setDescription(
      `🎯 **目標登記成員**：<@${session.targetUserId}>\n` +
      (isMain ? `🏷️ **本人綽號**：\`${session.nickname || '未填'}\`\n` : '') +
      `🔹 **角色ID**：\`${char.ign}\`\n` +
      `🔹 **職業**：\`${char.job || '請在下方選單選擇'}\`\n` +
      `🔹 **等級**：\`Lv. ${char.level}\`\n` +
      (isMain ? `📌 **狀態**：${session.isRetired ? '🚪 退休（只多一個標記，身分組不會被拔掉）' : '🟢 現役'}\n` : '') +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      (session.subs.length
        ? `📒 **已登記的分身（會一併保留）**：${session.subs.map(x => `\`${x.ign} Lv.${x.level}\``).join('、')}\n`
        : '') +
      `🆙 *只是要改等級的話不用走這裡 —— 用 \`/名冊\` 的「更新等級」一次改完更快。*`
    );

  const content = '## ⚠️ 還沒完成！名冊尚未存檔\n'
    + `**①** 確認下拉選單的職業是對的（目前：**${char.job || '未選擇'}**）\n`
    + '**②** 按最下面綠色的 **「💾 立即建檔」**，按了才算報到完成';

  return { content, embeds: [embed], components: [rowJob, rowBtns, rowFinish] };
}

// ==========================================
// 揪團面板建構：簡化面板 (隊長、日期、時間、總人數、隊伍Buff、參加成員)
// ==========================================
function createPartyEmbed(partyData) {
  const members = partyData.members || [];
  const currentHeadCount = members.length;
  const isFull = currentHeadCount >= partyData.maxCount;

  // 整理所有隊員提供的隊伍 Buff
  const buffMap = new Map();
  members.forEach(m => {
    if (m.buffs && typeof m.buffs === 'object') {
      Object.entries(m.buffs).forEach(([bName, bLv]) => {
        if (!buffMap.has(bName)) buffMap.set(bName, new Set());
        buffMap.get(bName).add(`${bName}(${bLv})`);
      });
    }
  });

  const buffDisplayList = [];
  buffMap.forEach((valSet) => {
    buffDisplayList.push(Array.from(valSet).join('/'));
  });

  // 參加成員清單
  let memberListText = members.length === 0 ? '• 尚無成員加入' : '';
  members.forEach((m, idx) => {
    const bText = Object.entries(m.buffs || {}).map(([k, v]) => `${k}:${v}`).join(', ');
    memberListText += `${idx + 1}. **${m.ign}** (${m.job} Lv.${m.level}) - <@${m.userId}>` +
                      (bText ? `\n    └ 💡 Buff：\`${bText}\`\n` : '\n');
  });

  const embed = new EmbedBuilder()
    .setColor(partyData.isClosed ? 0x95A5A6 : (isFull ? 0xF1C40F : 0x00AE86))
    .setTitle(`⚔️【${mdSafe(partyData.kind || '組隊')} - 招募】${mdSafe(partyData.target)}`)
    .addFields(
      { name: '隊長', value: `<@${partyData.creatorId}>`, inline: true },
      { name: '日期', value: `${partyData.date}`, inline: true },
      { name: '時間', value: `${partyData.startTime}`, inline: true },
      { name: '總人數', value: `${currentHeadCount} / ${partyData.maxCount} 人 ${partyData.isClosed ? '🔒 (已關閉招募)' : (isFull ? '🔴 (已滿員)' : '🟢 (招募中)')}`, inline: true }
    );

  // 隊長設定的需求 Buff：已有的打勾、缺的留空格，一眼看出還缺什麼
  const reqBuffs = partyData.reqBuffs || [];
  if (reqBuffs.length > 0) {
    const reqText = reqBuffs.map(b => {
      const has = buffMap.has(b);
      return `${has ? '✅' : '⬜'} ${buffIcon(b)}${b}`;
    }).join('　');
    const missing = reqBuffs.filter(b => !buffMap.has(b));
    embed.addFields({
      name: missing.length ? `需求Buff（還缺 ${missing.length} 項）` : '需求Buff（已到齊 🎉）',
      value: reqText,
      inline: false
    });
  }

  // 若有填寫/提供隊伍 Buff 則顯示，若完全沒填寫則不顯示
  if (buffDisplayList.length > 0) {
    embed.addFields({
      name: '現有 Buff',
      value: buffDisplayList.join('、'),
      inline: false
    });
  }

  // 將原本名冊敘述改成「參加成員」
  embed.addFields({
    name: '參加成員',
    value: memberListText.substring(0, 1024),
    inline: false
  });

  if (partyData.bindReq && partyData.bindReq !== '無') {
    embed.setFooter({ text: `📌 備註：${partyData.bindReq}` });
  }

  return embed;
}

function createPartyComponents(partyId, isClosed = false, isFull = false) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`party_join_${partyId}`).setLabel('✋ 報名加入').setStyle(ButtonStyle.Success).setDisabled(isClosed || isFull),
    new ButtonBuilder().setCustomId(`party_set_buff_${partyId}`).setLabel('🪄 設定/更新我的隊伍Buff').setStyle(ButtonStyle.Primary).setDisabled(isClosed),
    new ButtonBuilder().setCustomId(`party_leave_select_${partyId}`).setLabel('❌ 退出/修改角色').setStyle(ButtonStyle.Secondary).setDisabled(isClosed),
    new ButtonBuilder().setCustomId(`party_refresh_${partyId}`).setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`share_party_${partyId}`).setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
  );

  // 隊長控管列
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`party_add_member_${partyId}`).setLabel('👥 隊長加人').setStyle(ButtonStyle.Primary).setDisabled(isClosed),
    new ButtonBuilder().setCustomId(`party_kick_${partyId}`).setLabel('🚫 隊長踢人').setStyle(ButtonStyle.Danger).setDisabled(isClosed),
    new ButtonBuilder().setCustomId(`party_req_buff_${partyId}`).setLabel('🎯 設定需求Buff').setStyle(ButtonStyle.Primary).setDisabled(isClosed)
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`party_edit_info_${partyId}`).setLabel('✏️ 修改揪團').setStyle(ButtonStyle.Secondary).setDisabled(isClosed),
    new ButtonBuilder().setCustomId(`party_close_${partyId}`).setLabel('🚪 關閉招募').setStyle(ButtonStyle.Secondary).setDisabled(isClosed),
    new ButtonBuilder().setCustomId(`party_delete_${partyId}`).setLabel('🗑️ 刪除揪團').setStyle(ButtonStyle.Danger)
  );

  return [row1, row2, row3];
}

// embed 全部欄位加起來有 6000 字上限，留 4200 給下注清單，其餘讓給標題與狀態列
const BET_FIELD_TOTAL = 4200;
const BET_REPORT_ROWS = 20;         // 結算報告每一區最多列幾行，再多就請他看「下注明細」

function createMultiBetEmbed(betData) {
  let playerPool = 0;
  betData.options.forEach(opt => playerPool += (opt.pool || 0));
  const totalPool = playerPool + (betData.seedMoney || 0);
  const isExpired = Date.now() >= betData.deadline;

  const embed = new EmbedBuilder()
    .setColor(betData.isVoided ? 0x95A5A6 : (betData.isPaused ? 0xE74C3C : (isExpired ? 0x95A5A6 : 0xE67E22)))
    .setTitle(`🎲【社群競猜】${betData.title}`)
    .setDescription(
      `👑 **發起人**：<@${betData.creatorId}> | 🎁 **底池加碼**：\`${formatMeso(betData.seedMoney || 0)}\`\n` +
      `⏳ **截止時間**：<t:${Math.floor(betData.deadline / 1000)}:R> | 💰 **公開總彩池**：\`${formatMeso(totalPool)} 楓幣\`\n` +
      `狀態：${betData.isVoided ? '🗑️ **已廢除**（下注全部作廢，不用付錢）' : betData.isPaused ? '⏸️ **暫停下注**' : (isExpired ? '🔴 **已截止**' : '🟢 **下注進行中**')}\n━━━━━━━━━━━━━━━━━━━━`
    );

  // 直接把「誰下注多少」寫在面板上。只寫事實，不寫賠率或預估賺賠——
  // 那是結算才該出現的東西，提前寫會誤導人。
  // 這份清單同時是保命索：就算結算流程壞掉，帳還在面板上看得到。
  let budget = BET_FIELD_TOTAL;
  betData.options.forEach((opt) => {
    const bets = Object.values(opt.bets || {}).filter(b => b && b.amount > 0);
    const head = `💵 彩池：\`${formatMeso(opt.pool || 0)}\`　‧　${bets.length} 人下注`;
    let body = head;

    if (bets.length && budget > head.length + 40) {
      const lines = bets
        .slice()
        .sort((a, b) => (b.amount || 0) - (a.amount || 0))
        .map(b => `‧ ${mdSafe(b.ign)} 已下注 \`${formatMeso(b.amount)}\``);
      const shown = [];
      let len = head.length;
      for (const l of lines) {
        if (len + l.length + 1 > Math.min(1000, budget)) break;
        shown.push(l); len += l.length + 1;
      }
      if (shown.length) body += '\n' + shown.join('\n');
      if (shown.length < lines.length) body += `\n…還有 ${lines.length - shown.length} 人（按「📋 下注明細」看完整帳本）`;
    } else if (!bets.length) {
      body += '\n（還沒有人下注）';
    }

    budget -= body.length;
    embed.addFields({ name: `🎯 ${opt.name}`.substring(0, 256), value: body.substring(0, 1024), inline: false });
  });

  const pity = Object.values(betData.pityDonations || {}).filter(b => b && b.amount > 0);
  if (pity.length) {
    embed.addFields({
      name: '🩹 同情抖內',
      value: pity.map(b => `‧ ${mdSafe(b.ign)} 抖了 \`${formatMeso(b.amount)}\``).join('\n').substring(0, 1024),
      inline: false
    });
  }
  return embed;
}

function createMultiBetComponents(betId, options, isSettled = false) {
  // 結算之後只留明細按鈕。結算報告萬一出問題，帳本還查得到，可以手動派彩。
  if (isSettled) {
    return [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`bet_ledger_${betId}`).setLabel('📋 下注明細').setStyle(ButtonStyle.Secondary)
    )];
  }
  const rows = [];
  // 選項按鈕：每列最多 5 顆，最多兩列
  for (let i = 0; i < options.length; i += 5) {
    const row = new ActionRowBuilder();
    options.slice(i, i + 5).forEach((opt, k) => {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`bet_opt_${betId}_${i + k}`)
          .setLabel(opt.name.substring(0, 80))
          .setStyle(ButtonStyle.Primary)
      );
    });
    rows.push(row);
  }
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`bet_pity_${betId}`).setLabel('🩹 同情抖內').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`bet_settle_${betId}`).setLabel('⚖️ 結算').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`bet_del_${betId}`).setLabel('🗑️ 廢除').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`bet_refresh_${betId}`).setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`share_bet_${betId}`).setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
  ));
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`bet_ledger_${betId}`).setLabel('📋 下注明細').setStyle(ButtonStyle.Secondary)
  ));
  return rows;
}

async function generateJobEmbed(targetJob) {
  if (!db) return new EmbedBuilder().setColor(0xED4245).setDescription('❌ 資料庫連線異常');
  const snapshot = await db.collection('member_profiles').get();
  if (snapshot.empty) return new EmbedBuilder().setColor(0x3498DB).setTitle('📋 名冊總覽').setDescription('尚無紀錄。');

  const members = [];
  snapshot.forEach(doc => members.push(doc.data()));

  if (targetJob === 'WARDEN_LIST') {
    const wardens = members.filter(m => parseInt(m.mainLevel) >= 200);
    const desc = wardens.length
      ? wardens.map((m, i) => `${i + 1}. 👑 \`${codeSafe(m.mainJob)}\` ${mdSafe(m.mainIgn)} — <@${m.userId}>${m.isRetired ? ' 🚪' : ''}`).join('\n')
      : '目前尚未誕生 Lv 200 典獄長！';
    return new EmbedBuilder().setColor(0xF1C40F).setTitle('👑【尊榮的 Lv 200_典獄長】傳奇名冊').setDescription(desc);
  }

  if (targetJob === 'ALL_JOBS_LIST') {
    const embed = new EmbedBuilder().setColor(0x3498DB).setTitle('📋【全伺服器職業名冊總覽】')
      .setDescription('👑 本尊　‧　↳ 分身（箭頭後面是本尊名）　‧　🚪 已退休');
    let fCount = 0;
    for (const j of Object.keys(ROLES.JOBS)) {
      const charList = [];
      members.forEach(m => {
        const retiredTag = m.isRetired ? ' 🚪' : '';
        // @標註本身就會顯示「暱稱[等級_職業]」，所以不再重複印一次前綴，
        // 不然名字長一點就會被 Discord 折到第二行。
        if (m.mainJob === j) charList.push({ text: `\`Lv.${codeSafe(m.mainLevel)}\` ${mdSafe(m.mainIgn)} — <@${m.userId}> 👑${retiredTag}`, lv: parseInt(m.mainLevel) || 0 });
        (m.subs || []).forEach(s => {
          if (s?.job === j) charList.push({ text: `\`Lv.${codeSafe(s.level)}\` ${mdSafe(s.ign)} — <@${m.userId}> ↳${mdSafe(m.mainIgn)}${retiredTag}`, lv: parseInt(s.level) || 0 });
        });
      });
      if (charList.length && fCount < 24) {
        charList.sort((a, b) => b.lv - a.lv);
        embed.addFields({ name: `⚔️ ${j} (${charList.length})`, value: charList.map(c => `• ${c.text}`).join('\n').substring(0, 1024), inline: false });
        fCount++;
      }
    }
    return embed;
  }

  const list = [];
  members.forEach(m => {
    const retiredTag = m.isRetired ? ' 🚪' : '';
    if (m.mainJob === targetJob) list.push({ text: `\`Lv.${codeSafe(m.mainLevel)}\` ${mdSafe(m.mainIgn)} — <@${m.userId}> 👑${retiredTag}`, lv: parseInt(m.mainLevel) || 0 });
    (m.subs || []).forEach(s => {
      if (s?.job === targetJob) list.push({ text: `\`Lv.${codeSafe(s.level)}\` ${mdSafe(s.ign)} — <@${m.userId}> ↳${mdSafe(m.mainIgn)}${retiredTag}`, lv: parseInt(s.level) || 0 });
    });
  });
  list.sort((a, b) => b.lv - a.lv);
  return new EmbedBuilder()
    .setColor(0x3498DB)
    .setTitle(`📋【${targetJob}】名冊 (共 ${list.length} 位)`)
    .setDescription(list.length ? list.map((item, idx) => `${idx + 1}. ${item.text}`).join('\n').substring(0, 4000) : `尚無【${targetJob}】登記。`);
}

function buildJobQueryMenu() {
  const options = [
    new StringSelectMenuOptionBuilder().setLabel('📋 全部人員 (依職業分組)').setValue('ALL_JOBS_LIST'),
    new StringSelectMenuOptionBuilder().setLabel('👑 Lv 200 典獄長名冊').setValue('WARDEN_LIST')
  ];
  Object.keys(ROLES.JOBS).forEach(j => {
    options.push(new StringSelectMenuOptionBuilder().setLabel(j).setValue(j));
  });
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('select_profile_job_view').setPlaceholder('🔍 按職業分類或查看全部人員').addOptions(options.slice(0, 25))
  );
}

// ==========================================
// 6. 頂層指令清單
// ==========================================
const commands = [
  new SlashCommandBuilder()
    .setName('名冊')
    .setDescription('我的名片、報到登記、突襲進度、角色管理與成員名冊'),

  new SlashCommandBuilder()
    .setName('突襲進度')
    .setDescription('看自己本週的突襲次數、更新進度、記突襲行程（只有自己看得到）'),

  new SlashCommandBuilder()
    .setName('賭局')
    .setDescription('發起社群競猜 - 題目與選項都自己寫'),

  new SlashCommandBuilder()
    .setName('揪團')
    .setDescription('不填參數＝看進行中的團；填了地點日期時間＝開新團')
    .addStringOption(o => o.setName('地點或名稱').setDescription('要開新團才填。例如：忘卻6、闇黑龍王、羅密歐').setRequired(false))
    .addStringOption(o => o.setName('類型').setDescription('例如：突襲王、團練、付費吸趴。不填預設「組隊」').setRequired(false))
    .addStringOption(o => o.setName('日期').setDescription('開打日期 (格式：YYYY-MM-DD，例如 2026-09-15)').setRequired(false))
    .addStringOption(o => o.setName('時間').setDescription('開打時間 (24小時制，格式：HH:mm，例如 20:00)').setRequired(false))
    .addIntegerOption(o => o.setName('需要人數').setDescription('人數預設 6 人').setRequired(false).setMinValue(2).setMaxValue(30))
    .addStringOption(o => o.setName('備註').setDescription('例如：需洗血、純打王 (選填)').setRequired(false)),

  new SlashCommandBuilder()
    .setName('地圖')
    .setDescription('地圖｜接圖排隊 — 放圖交接、輪流排隊'),

  new SlashCommandBuilder()
    .setName('幸運頻道')
    .setDescription('抽取今日幸運頻道')
    .addIntegerOption(o => o.setName('最大頻道').setDescription('最大頻道數').setRequired(true).setMinValue(1)),

  new SlashCommandBuilder()
    .setName('管理員功能')
    .setDescription('【超級管理員專用】')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(o => o.setName('模式').setDescription('選擇管理操作').setRequired(true)
      .addChoices(
        { name: '📝 代填/代更新成員名冊', value: 'ADMIN_PROXY_REGISTER' },
        { name: '👥 管理員代管專用控制台 (代添/代更/代刪)', value: 'ADMIN_ROSTER_PANEL' },
        { name: '🔎 用角色名稱搜尋並刪除（退群的人也找得到）', value: 'ADMIN_DEL_BY_IGN' },
        { name: '🔒 一鍵標記未報到成員為「未認證」', value: 'ADMIN_SET_UNVERIFIED_ALL' },
        { name: '📌 張貼公開的「報到登記面板」到本頻道', value: 'ADMIN_POST_REGISTER' },
        { name: '⚔️ 查看全體成員的突襲王進度', value: 'ADMIN_RAID_OVERVIEW' },
        { name: '🔎 張貼「暱稱補填」面板＋列出暱稱不對的人', value: 'ADMIN_POST_NICK_FIX' },
        { name: '📢 管理自動廣播（查看／開關／改時間／新增／刪除）', value: 'ADMIN_BROADCASTS' }
      )
    )
    .addUserOption(o => o.setName('對象成員').setDescription('代填名冊時選擇對象成員 (@成員)').setRequired(false))
].map(c => c.toJSON());

client.once(Events.ClientReady, async () => {
  console.log(`✅ 機器人已成功上線，登入身分：${client.user.tag}`);
  try {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(client.user.id), { body: [] });
    for (const guild of client.guilds.cache.values()) {
      await rest.put(Routes.applicationGuildCommands(client.user.id, guild.id), { body: commands });
    }
    console.log('✅ 指令註冊更新完成');
  } catch (e) { console.error('❌ 指令註冊失敗:', e); }

  // 每分鐘定時檢查：開打前 30 分鐘提醒 & 開打後 2 天自動刪除
  cron.schedule('* * * * *', async () => {
    if (!db) return;
    try {
      const now = Date.now();
      // 只讀「已經開打、或 31 分鐘內要開打」的團，不再每分鐘讀整個集合
      // （每天 1440 次 × 團數，約 35 個團就會用完 Firestore 免費額度）。
      // 開打超過 48 小時的團也在這個範圍內，所以自動刪除照常運作。
      const partyDocs = (await db.collection('party_trainings')
        .where('startTimestamp', '<=', now + 31 * 60000).get()).docs;
      // 舊資料沒有 startTimestamp 欄位，範圍查詢撈不到，每小時整點另外掃一次補上
      if (new Date(now).getUTCMinutes() === 0) {
        const have = new Set(partyDocs.map(d => d.id));
        const all = await db.collection('party_trainings').get();
        all.docs.forEach(d => { if (!have.has(d.id) && !d.data().startTimestamp) partyDocs.push(d); });
      }

      for (const doc of partyDocs) {
        const p = doc.data();
        const startTs = p.startTimestamp || parseStrictPartyTimestamp(p.date, p.startTime);
        if (!startTs) continue;

        // 1. 開打前 30 分鐘提醒 (30 分鐘以內且仍在開打前)
        const diffMs = startTs - now;
        const diffMin = Math.floor(diffMs / 60000);

        if (diffMin <= 30 && diffMin > 0 && !p.reminded30m) {
          await db.collection('party_trainings').doc(doc.id).update({ reminded30m: true });
          if (p.channelId) {
            const ch = await client.channels.fetch(p.channelId).catch(() => null);
            if (ch && ch.isTextBased()) {
              const members = p.members || [];
              const mentions = members.map(m => `<@${m.userId}>`).join(' ') || `<@${p.creatorId}>`;
              const reminderEmbed = createPartyEmbed(p);

              await ch.send({
                content: `⏰ **【出團提醒】距離開打僅剩 30 分鐘，請大家準備準時參與！**\n名冊成員：${mentions}`,
                embeds: [reminderEmbed],
                components: p.messageId ? [new ActionRowBuilder().addComponents(
                  new ButtonBuilder().setLabel('🔗 前往原面板').setStyle(ButtonStyle.Link)
                    .setURL(`https://discord.com/channels/${ch.guildId}/${p.channelId}/${p.messageId}`)
                )] : []
              }).catch(() => {});
            }
          }
        }

        // 2. 開打時間過後 2 天 (48 小時) 自動刪除
        const twoDaysAfterMs = startTs + (48 * 60 * 60 * 1000);
        if (now >= twoDaysAfterMs) {
          if (p.channelId && p.messageId) {
            const ch = await client.channels.fetch(p.channelId).catch(() => null);
            if (ch && ch.isTextBased()) {
              const m = await ch.messages.fetch(p.messageId).catch(() => null);
              if (m) await m.delete().catch(() => {});
            }
          }
          await db.collection('party_trainings').doc(doc.id).delete().catch(() => {});
        }
      }
    } catch (e) { console.error('揪團排程檢測異常:', e.message); }
  });

  // 定時巡檢 (賭局逾時與角色逾時)
  cron.schedule('*/15 * * * *', async () => {
    if (!db) return;
    try {
      const now = Date.now();

      // (A) 賭局催促
      const snapBet = await db.collection('active_bets').where('isSettled', '==', false).get();
      for (const doc of snapBet.docs) {
        const d = doc.data();
        if (now >= d.deadline) {
          const promptCount = (d.promptCount || 0) + 1;
          const isOver2Hours = (now - d.deadline) >= 7200000;

          if (promptCount <= 4) {
            const creator = await client.users.fetch(d.creatorId).catch(() => null);
            if (creator) {
              await creator.send(`🔔 **【賭局結算提醒 (${promptCount}/4)】** 您發起的社群賭局 **【${d.title}】** 已到達截止時間\n請盡速前往頻道點擊「⚖️ 結算」進行派彩！`).catch(() => {});
            }
            if (d.channelId) {
              const ch = await client.channels.fetch(d.channelId).catch(() => null);
              if (ch && ch.isTextBased()) {
                await ch.send(`📢 **【賭局截止催促】** <@${d.creatorId}> 發起的賭局 **【${d.title}】** 已截止下注\n請發起人或管理員盡速點擊下方「⚖️ 結算」按鈕派彩！`).catch(() => {});
              }
            }
            await db.collection('active_bets').doc(doc.id).update({ promptCount });
          } else if (isOver2Hours && !d.adminNotified) {
            const superAdmin = await client.users.fetch(SUPER_ADMIN_ID).catch(() => null);
            if (superAdmin) {
              await superAdmin.send(`🚨 **【管理員介入通報】** 發起人 <@${d.creatorId}> 的賭局 **【${d.title}】** 已截止超過 2 小時仍未結算，請管理員前往頻道協助強制派彩或廢除！`).catch(() => {});
            }
            await db.collection('active_bets').doc(doc.id).update({ adminNotified: true });
          }
        }
      }

    } catch (e) { console.error('15分鐘定時巡檢異常:', e.message); }
  });

  // 公開廣播（199 倒數、週一突襲、週二名冊、每晚突襲提醒＋自訂廣播）
  // 已改成由 initBroadcasts() 依 Firestore 設定排程，管理員可用「📢 管理自動廣播」開關、改時間、新增、刪除。
  await initBroadcasts();

  // 200 登頂卡沒送成功的，啟動時與每 10 分鐘補發
  lvRetrySummits();
  cron.schedule('*/10 * * * *', lvRetrySummits);

  // 每分鐘：突襲行程開打前 30 分鐘與 5 分鐘的私訊提醒
  cron.schedule('* * * * *', () => rsTick(), { timezone: 'Asia/Taipei' });

  // 每分鐘：熱門地圖排隊的換班提醒、30 分鐘預告、空格求援
  cron.schedule('* * * * *', async () => {
    if (!db) return;
    try {
      // 一定要在查詢端過濾。撈整個集合的話，已結束的排班表每分鐘還是照算
      // Firestore 讀取次數，幾個月後會燒穿免費額度，而失敗被 catch 吞掉，
      // 所有排班提醒會靜默停擺。建表時一定寫入 isClosed，所以這個 where 安全。
      const snap = await db.collection('map_rotations').where('isClosed', '==', false).get();
      const now = Date.now();
      for (const doc of snap.docs) {
        const rot = doc.data();
        const idx = rotCurrentIndex(rot, now);

        // ── 開打前 30 分鐘提醒 ──
        // 每格只提醒一次，用 preNotified 記住已經通知過的格子索引。
        const pre = Array.isArray(rot.preNotified) ? rot.preNotified.slice() : [];
        const due = [];
        for (let k = Math.max(0, idx); k < rot.slotCount; k++) {
          const left = rotSlotMs(rot, k) - now;
          if (left <= 0) continue;
          if (left > ROT_PRE_NOTIFY_MS) break;          // 格子按時間遞增，超過就不用再看了
          if (pre.includes(k)) continue;
          const sl = rotSlotUsers(rot, k);
          // 只把「有人認領」的格子標記成已通知。空格子留著不標，
          // 這樣有人在 T-20 才搶進來，下一分鐘照樣收得到提醒。
          if (!sl.length) continue;
          // 已經在前一格打的人不用預告，他人就在現場
          const prevSl = rotSlotUsers(rot, k - 1);
          const toTell = sl.filter(u => !prevSl.some(p => p.userId === u.userId));
          pre.push(k);
          if (!toTell.length) continue;
          due.push({ k, sl: toTell });
        }
        if (pre.length !== (rot.preNotified || []).length) {
          await doc.ref.update({ preNotified: pre }).catch(() => {});
        }
        for (const { k, sl } of due) {
          const ch2 = await client.channels.fetch(rot.channelId).catch(() => null);
          if (!ch2?.isTextBased()) continue;
          await ch2.send({
            content: `⏰ ${sl.map(u => `<@${u.userId}>`).join(' ')} 快輪到你了（<t:${Math.floor(rotSlotMs(rot, k) / 1000)}:R>）！\n` +
              `🗺️ **${rot.mapName}** ${rotChanLabel(rot)}　‧　` +
              `${rotDayLabel(rotSlotMs(rot, k))} ${rotSlotLabel(rot, k)}`
          }).catch(() => {});
        }

        // ── 空格求援：快到的時段沒人排，問後面有排的人能不能卡一下 ──
        const asked = Array.isArray(rot.gapAsked) ? rot.gapAsked.slice() : [];
        for (let k = Math.max(0, idx); k < rot.slotCount; k++) {
          const left = rotSlotMs(rot, k) - now;
          if (left <= 0) continue;
          if (left > ROT_PRE_NOTIFY_MS) break;
          if (asked.includes(k)) continue;
          if (rotSlotUsers(rot, k).length) continue;      // 有人排就不用求援

          // 找出後面還有排班的人，請他們評估能不能往前卡
          const later = [...new Set(
            Array.from({ length: rot.slotCount - k - 1 }, (_, n) => k + 1 + n)
              .flatMap(i => rotSlotUsers(rot, i).map(u => u.userId))
          )];
          asked.push(k);
          if (!later.length) continue;

          const chGap = await client.channels.fetch(rot.channelId).catch(() => null);
          if (!chGap?.isTextBased()) continue;
          await chGap.send({
            content: `${later.map(u => `<@${u}>`).join(' ')}\n`
              + `⚠️ **【缺人卡圖】${rot.mapName} ${rotChanLabel(rot)}**\n`
              + `${rotDayLabel(rotSlotMs(rot, k))} ${rotSlotLabel(rot, k)}（<t:${Math.floor(rotSlotMs(rot, k) / 1000)}:R>）**沒有人排**。\n`
              + `後面有排班的朋友，方便往前卡這一段嗎？可以的話到面板上點「✋ 我要接這段」。`
          }).catch(() => {});
        }
        if (asked.length !== (rot.gapAsked || []).length) {
          await doc.ref.update({ gapAsked: asked }).catch(() => {});
        }

        if (idx < 0 || idx >= rot.slotCount) continue;
        if (rot.notifiedIdx === idx) continue;

        await doc.ref.update({ notifiedIdx: idx }).catch(() => {});
        const curUsers = rotSlotUsers(rot, idx);
        await refreshRotationMessage(doc.id, { ...rot, notifiedIdx: idx });
        if (!curUsers.length) continue;
        const cur = curUsers[0];

        // 上一格跟這一格是同一批人 → 根本沒換人，不用叫他
        const prevUsers = rotSlotUsers(rot, idx - 1);
        const sameCrew = prevUsers.length === curUsers.length
          && prevUsers.every(p => curUsers.some(c2 => c2.userId === p.userId));
        if (sameCrew) continue;

        const ch = await client.channels.fetch(rot.channelId).catch(() => null);
        if (!ch?.isTextBased()) continue;

        let nextIdx = -1;
        for (let i = idx + 1; i < rot.slotCount; i++) { if (rotSlotOf(rot, i)) { nextIdx = i; break; } }
        const prev = rotSlotOf(rot, idx - 1);
        await ch.send({
          content: `🔔 **【接圖交接】${rot.mapName} ${rotChanLabel(rot)}**\n` +
            `輪到 ${curUsers.map(u => `<@${u.userId}>（\`${u.ign}\`）`).join('、')} 了！`
            + (curUsers.length > 1 ? '（團練）' : '') +
            (prev ? `　上一棒：<@${prev.userId}>` : '') +
            (nextIdx >= 0
              ? `\n⏭️ 下一棒：${rotSlotUsers(rot, nextIdx).map(u => `<@${u.userId}>`).join('、')}　${rotSlotLabel(rot, nextIdx)}`
              : '\n（後面沒有人排了，散場前記得喊一聲）')
        }).catch(() => {});
      }
    } catch (e) { console.error('熱門地圖排隊提醒異常:', e.message); }
  }, { timezone: 'Asia/Taipei' });

  // 每天清掉已結束超過 7 天的排班表。
  // 不刪的話文件只增不減，而每分鐘的 cron 會一直撈，遲早燒穿 Firestore 免費額度。
  cron.schedule('0 10 4 * * *', async () => {
    if (!db) return;
    try {
      const snap = await db.collection('map_rotations').where('isClosed', '==', true).limit(300).get();
      const cutoff = Date.now() - 7 * 86400000;
      let removed = 0;
      for (const doc of snap.docs) {
        const rot = doc.data();
        const endMs = (rot.startMs || 0) + (rot.slotCount || 0) * rotSlotLen(rot) * 60000;
        if (endMs && endMs > cutoff) continue;
        await doc.ref.delete().catch(() => {});
        ROT_CACHE.delete(doc.id);
        removed++;
      }
      if (removed) console.log(`🧹 已清理 ${removed} 張過期排班表`);
    } catch (e) { console.error('清理排班表異常:', e.message); }
    await rsCleanup();
  }, { timezone: 'Asia/Taipei' });

});

client.on(Events.MessageCreate, (message) => {
  mnHandleMessage(message).catch(e => console.error('標記通知異常:', e.message));
});

client.on(Events.GuildMemberAdd, async (member) => {
  member.roles.add(ROLES.UNVERIFIED).catch(() => {});
  try {
    const welcome = await client.channels.fetch(WELCOME_REGISTER_CHANNEL_ID).catch(() => null);
    if (welcome && welcome.isTextBased()) {
      const embed = new EmbedBuilder().setColor(0x57F287).setTitle('🎉 歡迎新冒險家！').setDescription(`歡迎 <@${member.id}> 加入！請點擊下方按鈕完成 **名冊報到登記**！`);
      const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('btn_trigger_wizard_main').setLabel('📝 填寫表單').setStyle(ButtonStyle.Success));
      await welcome.send({ content: `<@${member.id}>`, embeds: [embed], components: [row] }).catch(() => {});
    }
  } catch {}
});

// ==========================================
// 7. 核心互動監聽
// ==========================================
// 「Auto-Bot 正在思考…」保險絲：deferReply 之後超過時限還沒回覆，就把轉圈換成說明文字，
// 並在 Render Logs 記下是哪個指令／按鈕。之後真正的結果出來，一樣會蓋掉這段文字。
// deferUpdate（沒有轉圈、改的是原面板）不處理，免得把公開面板蓋掉。
const SLOW_REPLY_MS = 20000;
const SLOW_REPLY_MSG = '⏳ 這一步花的時間比平常久，你的動作**可能已經完成了**。\n'
  + '請稍後重新打開面板或名片確認，**不要直接重按**，以免重複送出。';

// 延遲 defer：回覆走兩條路。第一次回應（reply／update）一直很穩；
// defer 之後的 editReply 走 /webhooks，這條在 Render 上會被 Cloudflare 暫時封鎖。
// 所以收到 defer 先不送出，1.8 秒內做完就直接當第一次回應送出；做不完才真的 defer（Discord 時限 3 秒）。
const LAZY_DEFER_MS = 1800;

function installLazyDefer(interaction, ms = LAZY_DEFER_MS) {
  if (typeof interaction.deferReply !== 'function') return async () => {};
  const receivedAt = Date.now();
  const label = interaction.commandName || interaction.customId || 'unknown';
  const real = {};
  for (const name of ['deferReply', 'deferUpdate', 'reply', 'update', 'editReply', 'followUp', 'deleteReply', 'fetchReply']) {
    if (typeof interaction[name] === 'function') real[name] = interaction[name].bind(interaction);
  }
  let pending = null;          // 還沒送出的 defer：{ type, args }
  let sending = null;          // 正在送出的第一次回應
  let timer = null;

  const idle = async () => { while (sending) await sending.catch(() => {}); };

  const arm = () => {
    timer = setTimeout(() => {
      flush().catch(e => console.error(`延遲 defer 送出失敗（${label}）：`, e.message));
    }, Math.max(0, ms - (Date.now() - receivedAt)));
  };

  // 送出第一次回應。等待期間讓 interaction.deferred 保持 true，其他程式才不會又回應一次。
  async function respond(op, isDefer) {
    const waiting = pending;
    pending = null;
    clearTimeout(timer);
    interaction.deferred = false;      // 套件的方法會檢查這個旗標
    const job = op(waiting);
    interaction.deferred = true;
    sending = job;
    try {
      const result = await job;
      interaction.deferred = isDefer;
      return result;
    } catch (e) {
      interaction.deferred = !isDefer;
      if (!isDefer) { pending = waiting; arm(); }   // 內容送不出去：回到等待中，錯誤處理還能回覆
      throw e;
    } finally {
      sending = null;
    }
  }

  async function flush() {
    await idle();
    if (pending) await respond((p) => real[p.type](...p.args), true);
  }

  for (const type of ['deferReply', 'deferUpdate']) {
    if (!real[type]) continue;
    interaction[type] = async (...args) => {
      if (interaction.deferred || interaction.replied) return real[type](...args);  // 照套件原本的方式報錯
      pending = { type, args };
      interaction.deferred = true;
      arm();
    };
  }

  interaction.editReply = async (options) => {
    await idle();
    const o = typeof options === 'string' ? { content: options } : options;
    if (pending && !o.message) {
      const result = await respond((p) => p.type === 'deferReply'
        ? real.reply({ ...o, flags: p.args[0]?.flags, withResponse: true })
        : real.update({ ...o, withResponse: true }), false);
      return result?.resource?.message;
    }
    await flush();
    return real.editReply(options);
  };

  // 補訊息之前一定先真的確認：若拿它當第一次回覆，後面的 editReply 就改不到原面板
  interaction.followUp = async (options) => { await flush(); return real.followUp(options); };

  for (const name of ['deleteReply', 'fetchReply']) {
    if (!real[name]) continue;
    interaction[name] = async (...args) => { await flush(); return real[name](...args); };
  }

  return flush;
}

function armSlowReplyGuard(interaction, ms = SLOW_REPLY_MS) {
  if (typeof interaction.deferReply !== 'function') return;
  const label = interaction.commandName || interaction.customId || 'unknown';
  const deferReply = interaction.deferReply.bind(interaction);
  interaction.deferReply = async (...args) => {
    const startedAt = Date.now();
    const result = await deferReply(...args);
    setTimeout(async () => {
      if (interaction.replied) return;
      console.error(`⏱️ 互動超過 ${Date.now() - startedAt}ms 未回覆：${label}（使用者 ${interaction.user?.id}）`);
      // 送出前再看一次，避免蓋掉剛好同時送達的正式結果
      if (!interaction.replied) {
        await interaction.editReply({ content: SLOW_REPLY_MSG })
          .catch(e => console.error(`逾時提示送出失敗（${label}）：`, e.message));
      }
    }, ms).unref();
    return result;
  };
}

client.on(Events.InteractionCreate, async (interaction) => {
  armSlowReplyGuard(interaction);
  const flushDefer = installLazyDefer(interaction);   // 要裝在保險絲之後
  try {
    // ----------------------------------------
    // [A] 斜線指令分派
    // ----------------------------------------
    if (interaction.isChatInputCommand()) {
      const { commandName } = interaction;

      // 1. /名冊（報到、我的名片、角色管理、成員名冊）
      if (commandName === '名冊') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await fetchProfile(interaction.user.id);
        // 讀取失敗 ≠ 沒報到。不區分的話，資料庫一慢就會把老成員當新人。
        if (!r.ok) return await interaction.editReply(DB_SLOW_MSG);
        const d = r.data;
        if (!d.mainIgn) {
          // 還沒建檔：直接給他報到入口，不要只丟一句「請先去某某指令」
          return await interaction.editReply({
            embeds: [buildRegisterPanelEmbed()],
            components: buildRegisterPanelComponents()
          });
        }
        return await interaction.editReply(buildMyCardPayload(d));
      }

      // /突襲進度：跟名片裡的「⚔️ 突襲進度」是同一個面板，只是不用先開名片
      if (commandName === '突襲進度') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await fetchProfile(interaction.user.id);
        if (!r.ok) return await interaction.editReply(DB_SLOW_MSG);
        if (!r.data.mainIgn && !(r.data.subs || []).length) {
          return await interaction.editReply({ embeds: [buildRegisterPanelEmbed()], components: buildRegisterPanelComponents() });
        }
        return await interaction.editReply(await raidPanel(interaction, r.data));
      }

      // 6. /揪團 (嚴格日期時間格式驗證)
      if (commandName === '揪團') {
        if (!db) return interaction.reply({ content: '❌ 資料庫未連線', flags: MessageFlags.Ephemeral });

        const target = interaction.options.getString('地點或名稱');
        const rawDateOpt = interaction.options.getString('日期');
        const rawTimeOpt = interaction.options.getString('時間');

        // 什麼都沒填 = 看進行中的團
        if (!target && !rawDateOpt && !rawTimeOpt) {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const snap = await db.collection('party_trainings').where('isClosed', '==', false).get();
          if (snap.empty) {
            return interaction.editReply('📜 目前沒有招募中的隊伍。\n想開一團？打 `/揪團 地點或名稱:… 日期:… 時間:…`');
          }
          const selectOptions = snap.docs.slice(0, 25).map((doc, idx) => {
            const d = doc.data();
            const count = (d.members || []).length;
            return new StringSelectMenuOptionBuilder()
              .setLabel(`[${idx + 1}] ${d.target} (${count}/${d.maxCount}人)`.substring(0, 100))
              .setDescription(`時間: ${d.date} ${d.startTime}`.substring(0, 100))
              .setValue(`view_party_${doc.id}`);
          });
          const row = new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId('select_view_party_panel')
              .setPlaceholder('🔽 請選擇你要查看/參與的揪團').addOptions(selectOptions)
          );
          return await interaction.editReply({
            content: `⚔️ **【進行中揪團】共 ${snap.size} 團，選一個調出面板：**`,
            components: [row]
          });
        }

        // 要開團就三個都要填
        if (!target || !rawDateOpt || !rawTimeOpt) {
          return await interaction.reply({
            content: '❌ 要開新團的話，**地點或名稱／日期／時間**三個都要填。\n只想看進行中的團，直接打 `/揪團` 不要帶參數。',
            flags: MessageFlags.Ephemeral
          });
        }
        const rawDate = rawDateOpt.trim();
        const rawTime = rawTimeOpt.trim();
        const bindReq = interaction.options.getString('備註') || '無';
        const maxCount = interaction.options.getInteger('需要人數') || 6;

        // 嚴格檢驗日期與時間格式
        const startTimestamp = parseStrictPartyTimestamp(rawDate, rawTime);
        if (!startTimestamp) {
          return await interaction.reply({
            content: `❌ **日期或時間格式填寫錯誤！**\n` +
                     `• **日期** 請嚴格依照 \`YYYY-MM-DD\` 格式（例如：\`2026-09-15\`）\n` +
                     `• **時間** 請嚴格依照 24 小時制 \`HH:mm\` 格式（例如：\`20:00\`、\`09:30\`）\n` +
                     `完整範例：日期填 \`2026-09-15\`，時間填 \`20:00\``,
            flags: MessageFlags.Ephemeral
          });
        }

        await interaction.deferReply();

        const pRef = db.collection('party_trainings').doc();
        const pData = {
          id: pRef.id,
          creatorId: interaction.user.id,
          target,
          kind: (interaction.options.getString('類型') || '').trim() || '組隊',
          date: rawDate,
          startTime: rawTime,
          startTimestamp,
          bindReq,
          maxCount,
          members: [],
          reqBuffs: [],
          isClosed: false,
          reminded30m: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        };

        const msg = await interaction.editReply({ embeds: [createPartyEmbed(pData)], components: createPartyComponents(pRef.id, false, false) });
        pData.channelId = interaction.channelId;
        pData.messageId = msg.id;
        await pRef.set(pData);
        return;
      }

      // 7. /賭局
      if (commandName === '賭局') {
        if (!db) return interaction.reply({ content: '❌ 資料庫未連線', flags: MessageFlags.Ephemeral });
        // 已有進行中的賭局就直接把那局叫出來（可直接下注），不用再開一個查看指令
        const activeBet = await getActiveBetDoc();
        if (activeBet) {
          const d = activeBet.data();
          return await interaction.reply({
            content: '🎲 **目前進行中的賭局**（想開新局請等這局結算）：',
            embeds: [createMultiBetEmbed(d)],
            components: createMultiBetComponents(d.id, d.options, d.isSettled),
            flags: MessageFlags.Ephemeral
          });
        }

        const modal = new ModalBuilder().setCustomId('modal_bet_create').setTitle('發起賭局');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('bet_title').setLabel('題目（大家要猜什麼？）')
              .setPlaceholder('例如：這本天使祝福點不點得過？').setStyle(TextInputStyle.Short).setRequired(true)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('bet_options').setLabel(`選項：每行一個（${BET_MIN_OPTIONS}~${BET_MAX_OPTIONS} 個）`)
              .setPlaceholder('🟢 過\n🔴 不過').setStyle(TextInputStyle.Paragraph).setRequired(true)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('bet_deadline').setLabel('截止時間（15m、1h、21:30）')
              .setValue('30m').setStyle(TextInputStyle.Short).setRequired(true)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('bet_seed').setLabel('底池加碼（選填，例 500w）')
              .setStyle(TextInputStyle.Short).setRequired(false)
          )
        );
        return await interaction.showModal(modal);
      }

      // 8. /管理員功能
      if (commandName === '管理員功能') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        const mode = interaction.options.getString('模式');

        if (mode === 'ADMIN_POST_REGISTER') {
          await interaction.reply({
            embeds: [buildRegisterPanelEmbed()],
            components: buildRegisterPanelComponents()
          });
          return;
        }

        if (mode === 'ADMIN_SET_UNVERIFIED_ALL') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const snap = await db.collection('member_profiles').get();
          const registeredUids = new Set();
          snap.forEach(doc => {
            const data = doc.data();
            if (data.mainIgn) registeredUids.add(doc.id); // 退休者仍是已報到的成員
          });

          const members = await interaction.guild.members.fetch();
          let count = 0;

          for (const member of members.values()) {
            if (member.user.bot) continue;
            if (!registeredUids.has(member.id)) {
              if (!member.roles.cache.has(ROLES.UNVERIFIED)) {
                await member.roles.add(ROLES.UNVERIFIED).catch(() => {});
                count++;
              }
            }
          }

          return await interaction.editReply(`🔒 **一鍵標記完成！** 已成功為伺服器內 **${count}** 位尚未完成報到的成員添加【未認證】身分組！`);
        }

        if (mode === 'ADMIN_BROADCASTS') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          await initBroadcasts();       // 重新讀設定，面板看到的一定是最新的
          return await interaction.editReply(bcPanelPayload());
        }

        // 🔎 暱稱補填：公開貼一個按鈕讓大家自己填綽號，並私下列出「現在暱稱不對」的人給管理員看。
        // 不會 tag 任何人，也不會動任何人的暱稱，由成員自己按按鈕補填。
        if (mode === 'ADMIN_POST_NICK_FIX') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const guild = interaction.guild;
          const snap = await db.collection('member_profiles').get();
          const members = await guild.members.fetch();
          const blank = [], wrong = [], noNick = [];
          let okCount = 0, skipped = 0;

          snap.forEach(docSnap => {
            const d = docSnap.data();
            if (!d.mainIgn) return;
            const m = members.get(docSnap.id);
            if (!m) { skipped++; return; }          // 已退群，不用管
            const want = rosterNickname(d);
            if (!want) { noNick.push(`• <@${docSnap.id}>（名冊缺綽號、等級或職業）`); return; }
            if (m.nickname === want) { okCount++; return; }
            const line = `• <@${docSnap.id}>　目前「${codeSafe(m.nickname || '空白')}」 ➔ \`${codeSafe(want)}\``;
            (m.nickname ? wrong : blank).push(line);
          });

          let panelNote = '';
          try {
            const ch = interaction.channel;
            if (!ch?.isTextBased()) throw new Error('這裡不能發訊息');
            await ch.send({
              embeds: [new EmbedBuilder()
                .setColor(0x57F287)
                .setTitle('🏷️【伺服器暱稱補填】')
                .setDescription(
                  '你的伺服器暱稱還不是 `綽號[等級_職業]` 的格式嗎？\n'
                  + '按下面的按鈕**填一個綽號**，機器人會依你名冊裡的**等級與本尊職業**自動組好、改好。\n'
                  + '‧ 綽號請填你想被大家叫的名字，**不要**填 Discord 帳號名\n'
                  + '‧ 還沒報到過的人，請先用 `/名冊` 報到'
                )],
              components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('btn_nick_fix').setLabel('🏷️ 補填暱稱').setStyle(ButtonStyle.Success)
              )]
            });
            panelNote = '✅ 面板已貼到本頻道。';
          } catch (e) {
            console.error('張貼暱稱補填面板失敗:', e.message);
            panelNote = `❌ 面板貼不出去：${e.message}（機器人可能沒有這個頻道的發言權限）`;
          }

          const section = (title, arr) => arr.length
            ? `\n**${title}（${arr.length}）**\n${arr.slice(0, 12).join('\n')}${arr.length > 12 ? `\n…還有 ${arr.length - 12} 位` : ''}`
            : '';
          let out = `${panelNote}\n暱稱正確 **${okCount}** 位${skipped ? `　‧　已退群略過 ${skipped} 位` : ''}`
            + section('暱稱是空白（從沒被設定過）', blank)
            + section('暱稱跟名冊不一致', wrong)
            + section('名冊資料不完整，組不出暱稱', noNick)
            + '\n\n💡 請上面列出的成員按面板填綽號，機器人就會把暱稱改好。';
          if (out.length > 1900) out = out.slice(0, 1880) + '\n…（太長已截斷）';
          return await interaction.editReply(out);
        }

        if (mode === 'ADMIN_RAID_OVERVIEW') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          return await interaction.editReply(await buildRaidAdminOverview());
        }

        // 代管控制台只選得到還在群裡的人；退群的人要靠這裡用角色名稱找
        if (mode === 'ADMIN_DEL_BY_IGN') {
          const modal = new ModalBuilder().setCustomId('modal_del_search_ign').setTitle('用角色名稱搜尋');
          modal.addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('del_search_ign')
                .setLabel('角色名稱（可只打一部分）')
                .setPlaceholder('例如：沁霜　‧　打「霜」也找得到')
                .setStyle(TextInputStyle.Short).setRequired(true)
            )
          );
          return await interaction.showModal(modal);
        }

        if (mode === 'ADMIN_ROSTER_PANEL') {
          const rowUser = new ActionRowBuilder().addComponents(
            new UserSelectMenuBuilder().setCustomId('admin_select_user_for_panel').setPlaceholder('👥 選擇要管理名冊的 Discord 成員').setMinValues(1).setMaxValues(1)
          );
          return await interaction.reply({ content: '👉 **【管理員代管專區】請先選擇目標成員：**', components: [rowUser], flags: MessageFlags.Ephemeral });
        }

        if (mode === 'ADMIN_PROXY_REGISTER') {
          const targetUser = interaction.options.getUser('對象成員');
          if (!targetUser) return interaction.reply({ content: '❌ 請選擇要代為登記的成員！', flags: MessageFlags.Ephemeral });

          // 一定要把對方現有的資料帶進來。原本寫死空白，代填一次就把人家
          // 既有的分身全部清掉，而且無法復原。
          // 用 Fast 版本是因為接下來要 showModal，跳表單前不能超過 Discord 的 3 秒上限。
          // 讀取失敗（≠ 對方沒資料）一定要中止，不然會拿空資料去蓋掉對方的分身
          const prevProxyRes = await fetchProfileFast(targetUser.id);
          if (!prevProxyRes.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
          const prevProxy = prevProxyRes.data;
          wizardSessionMap.set(interaction.user.id, {
            userId: interaction.user.id,
            targetUserId: targetUser.id,
            step: 'MAIN',
            nickname: prevProxy.nickname || targetUser.username,
            isRetired: !!prevProxy.isRetired,
            main: {
              ign: prevProxy.mainIgn || '',
              job: prevProxy.mainJob || '',
              level: prevProxy.mainLevel || '120'
            },
            subs: dedupeSubs(prevProxy.subs, prevProxy.mainIgn),
            currentSub: null
          });

          const subCount = (prevProxy.subs || []).length;
          const modal = new ModalBuilder().setCustomId('modal_wizard_step1_main')
            .setTitle(`代填【${(prevProxy.nickname || targetUser.username).substring(0, 20)}】本尊資料`);
          modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_nickname').setLabel('本人綽號 / 稱呼 (必填)').setValue(prevProxy.nickname || targetUser.username).setStyle(TextInputStyle.Short).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_main_ign').setLabel(subCount ? `本尊遊戲 ID (既有 ${subCount} 隻分身會保留)` : '本尊遊戲 ID (必填)').setValue(prevProxy.mainIgn || '').setStyle(TextInputStyle.Short).setRequired(true)),
            jobSelectLabel('wiz_main_job', '本尊職業 (必選)', prevProxy.mainJob),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_main_level').setLabel('本尊等級 (必填)').setValue(prevProxy.mainLevel || '120').setStyle(TextInputStyle.Short).setRequired(true))
          );
          return await interaction.showModal(modal);
        }
      }

      // 9. 其他指令 (放圖、幸運頻道)
      // /地圖 只負責開一個選單面板，實際的參數由各自的表單收集
      if (commandName === '地圖') {
        if (!db) return interaction.reply({ content: '❌ 資料庫未連線', flags: MessageFlags.Ephemeral });
        const embed = new EmbedBuilder()
          .setColor(0x3498DB)
          .setTitle('🗺️【地圖｜接圖排隊】')
          .setDescription(
            '**🗺️ 放圖** — 你要離開了，把目前的圖交接給下一位\n'
            + '**🗓️ 熱門地圖排隊** — 開一張輪流接圖的排隊表，大家自己認領時段\n'
            + `${PANEL_DIV}\n*選一個，接著填資料。*`
          );
        return await interaction.reply({
          embeds: [embed],
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('map_menu_share').setLabel('🗺️ 放圖').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('map_menu_queue').setLabel('🗓️ 熱門地圖排隊').setStyle(ButtonStyle.Primary)
          )],
          flags: MessageFlags.Ephemeral
        });
      }

      if (commandName === '幸運頻道') {
        await interaction.deferReply();
        const max = interaction.options.getInteger('最大頻道') || 20;
        const luckyNum = Math.floor(Math.random() * max) + 1;
        const embed = new EmbedBuilder().setColor(0xFEE75C).setTitle('🎲 今日幸運頻道').setDescription(`冒險家 **${interaction.user.username}** 的幸運頻道：\n\n✨ **第 ${luckyNum} 頻道** (範圍 1 ~ ${max})`);
        return await interaction.editReply({ embeds: [embed] });
      }

    }

    // ----------------------------------------
    // [B] 按鈕處理
    // ----------------------------------------
    if (interaction.isButton()) {
      const customId = interaction.customId;

      if (customId.startsWith('lv199_')) return await lvHandleButton(interaction);
      if (customId.startsWith('mn_')) return await mnHandleButton(interaction);
      if (customId === 'rs_open' || customId === 'rs_add' || customId === 'rs_cancel') return await rsHandleButton(interaction);

      // 2. 報到精靈
      // 📢 自動廣播管理（僅超級管理員）
      if (customId.startsWith('bc_')) {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }

        // 要跳表單的幾顆：showModal 前不能 defer，所以只讀記憶體裡的清單
        if (customId === 'bc_add') {
          if (BC_LIST.filter(x => x.custom).length >= BC_MAX_CUSTOM) {
            return interaction.reply({ content: `❌ 自訂廣播最多 ${BC_MAX_CUSTOM} 個，請先刪掉不用的。`, flags: MessageFlags.Ephemeral });
          }
          const modal = new ModalBuilder().setCustomId('modal_bc_add').setTitle('新增自訂廣播');
          modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_name').setLabel('名稱（只有管理員看得到）')
              .setPlaceholder('例如：週五揪團提醒').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_text').setLabel('廣播內容（會原文發出去）')
              .setPlaceholder('可以 @身分組、換行；@everyone／@here 不會生效').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1800)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_days').setLabel('星期（每天／一三五／平日／假日）')
              .setValue('每天').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(30)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_times').setLabel('時間（台北時間，多個用逗號）')
              .setPlaceholder('例如 20:00　或　09:00,19:00').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_chan').setLabel('頻道 ID（留空＝公告頻道）')
              .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(30))
          );
          return await interaction.showModal(modal);
        }

        if (customId.startsWith('bc_sched_')) {
          const e = BC_LIST.find(x => x.key === customId.replace('bc_sched_', ''));
          if (!e) return interaction.reply({ content: '❌ 找不到這個廣播，請重新開啟面板。', flags: MessageFlags.Ephemeral });
          const modal = new ModalBuilder().setCustomId(`modal_bc_sched_${e.key}`).setTitle('改時間／頻道'.slice(0, 45));
          const chanInput = new TextInputBuilder().setCustomId('bc_chan').setLabel('頻道 ID（留空＝公告頻道）')
            .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(30);
          if (e.channelId) chanInput.setValue(e.channelId);
          modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_days').setLabel('星期（每天／一三五／平日／假日）')
              .setValue(e.days.length ? e.days.map(d => BC_DAY_NAMES[d]).join('') : '每天').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(30)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_times').setLabel('時間（台北時間，多個用逗號）')
              .setValue(e.times.join(',')).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)),
            new ActionRowBuilder().addComponents(chanInput)
          );
          return await interaction.showModal(modal);
        }

        if (customId.startsWith('bc_text_')) {
          const e = BC_LIST.find(x => x.key === customId.replace('bc_text_', ''));
          if (!e || !e.custom) return interaction.reply({ content: '❌ 只有自訂廣播可以改內容。', flags: MessageFlags.Ephemeral });
          const modal = new ModalBuilder().setCustomId(`modal_bc_text_${e.key}`).setTitle('改廣播內容');
          modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_name').setLabel('名稱')
              .setValue(e.name.slice(0, 40)).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('bc_text').setLabel('廣播內容')
              .setValue((e.text || '').slice(0, 1800)).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1800))
          );
          return await interaction.showModal(modal);
        }

        // 現在發一次：會真的發到頻道，所以回覆要講清楚發去哪、成不成功
        if (customId.startsWith('bc_test_')) {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const e = BC_LIST.find(x => x.key === customId.replace('bc_test_', ''));
          if (!e) return await interaction.editReply('❌ 找不到這個廣播，請重新開啟面板。');
          const r = await bcRunEntry(e);
          return await interaction.editReply(r.ok
            ? `✅ ${r.note || `已把「${e.name}」發到 <#${e.channelId || REPORT_CHANNEL_ID}>。`}`
            : `❌ 沒發成功：${r.reason}`);
        }

        // 以下都是改完要重畫面板：先 ack，再寫入、重建排程、重畫
        await interaction.deferUpdate();

        if (customId === 'bc_back' || customId === 'bc_refresh') {
          await initBroadcasts();
          return await interaction.editReply(bcPanelPayload());
        }

        if (customId.startsWith('bc_open_')) {
          return await interaction.editReply(bcDetailPayload(customId.replace('bc_open_', '')));
        }

        if (customId.startsWith('bc_toggle_')) {
          const key = customId.replace('bc_toggle_', '');
          const e = BC_LIST.find(x => x.key === key);
          if (!e) return await interaction.editReply(bcPanelPayload('❌ 找不到這個廣播，可能剛被刪掉了。'));
          // merge：內建廣播第一次被設定時文件還不存在，要建出來，但不能蓋掉別的欄位
          await db.collection(BC_COLLECTION).doc(key).set({ enabled: !e.enabled }, { merge: true });
          await initBroadcasts();
          return await interaction.editReply(bcDetailPayload(key, e.enabled ? '⏸️ 已關閉，之後不會再自動發送。' : '▶️ 已開啟。'));
        }

        if (customId.startsWith('bc_del_')) {
          const key = customId.replace('bc_del_', '');
          const e = BC_LIST.find(x => x.key === key);
          if (!e || !e.custom) return await interaction.editReply(bcPanelPayload('❌ 只有自訂廣播可以刪除；內建廣播請用「關閉」。'));
          return await interaction.editReply({
            content: '',
            embeds: [new EmbedBuilder().setColor(0xED4245).setTitle(`⚠️ 確定要刪除「${e.name}」嗎？`)
              .setDescription(`排程：${bcSchedLabel(e)}\n\n刪除後**無法復原**，要再有就得重新新增。只是暫時不想發的話，請改按「⏸️ 關閉」。`)],
            components: [new ActionRowBuilder().addComponents(
              new ButtonBuilder().setCustomId(`bc_delok_${key}`).setLabel('🗑️ 確定刪除').setStyle(ButtonStyle.Danger),
              new ButtonBuilder().setCustomId(`bc_open_${key}`).setLabel('取消').setStyle(ButtonStyle.Secondary)
            )]
          });
        }

        if (customId.startsWith('bc_delok_')) {
          const key = customId.replace('bc_delok_', '');
          const e = BC_LIST.find(x => x.key === key);
          if (!e || !e.custom) return await interaction.editReply(bcPanelPayload('❌ 找不到這個自訂廣播，可能已經刪掉了。'));
          await db.collection(BC_COLLECTION).doc(key).delete();
          await initBroadcasts();
          return await interaction.editReply(bcPanelPayload(`🗑️ 已刪除「${e.name}」。`));
        }
        return;
      }

      // 🏷️ 補填暱稱：只問綽號，等級與職業一律用名冊裡的。
      // 要 showModal 所以不能先 defer，讀取走快取版。預設值刻意不帶 Discord 帳號名，
      // 不然大家直接按送出，綽號又全變成帳號名。
      if (customId === 'btn_nick_fix') {
        const r = await fetchProfileFast(interaction.user.id);
        if (!r.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const p = r.data;
        if (!p.mainIgn || !p.mainJob || !p.mainLevel) {
          return interaction.reply({ content: '📜 你還沒有完整的名冊資料，請先用 `/名冊` 報到，報到完暱稱會自動設好。', flags: MessageFlags.Ephemeral });
        }
        const tail = `[${p.mainLevel}_${p.mainJob}]`;
        const input = new TextInputBuilder()
          .setCustomId('nick_value')
          .setLabel(`綽號（會變成 綽號${tail}）`.substring(0, 45))
          .setPlaceholder('填你想被大家叫的名字')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(Math.max(1, Math.min(30, 32 - tail.length)));
        if (p.nickname && p.nickname !== interaction.user.username) input.setValue(String(p.nickname).substring(0, 30));
        return await interaction.showModal(
          new ModalBuilder().setCustomId('modal_nick_fix').setTitle('補填伺服器暱稱').addComponents(new ActionRowBuilder().addComponents(input))
        );
      }

      if (customId === 'btn_trigger_wizard_main') {
        // 讀取失敗要中止：不然精靈拿空資料開場，按完成會把自己的分身全部覆蓋掉
        const prevRes = await fetchProfileFast(interaction.user.id);
        if (!prevRes.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const prev = prevRes.data;
        wizardSessionMap.set(interaction.user.id, {
          userId: interaction.user.id,
          targetUserId: interaction.user.id,
          step: 'MAIN',
          nickname: prev.nickname || interaction.user.username,
          main: {
            ign: prev.mainIgn || '',
            job: prev.mainJob || '',
            level: prev.mainLevel || '120'
          },
          subs: dedupeSubs(prev.subs, prev.mainIgn),
          isRetired: !!prev.isRetired,
          currentSub: null
        });

        const modal = new ModalBuilder().setCustomId('modal_wizard_step1_main').setTitle('名冊報到登記 - 本尊資料');
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_nickname').setLabel('本人綽號 / 稱呼 (必填)').setValue(prev.nickname || interaction.user.username).setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_main_ign').setLabel('本尊遊戲 ID (必填)').setValue(prev.mainIgn || '').setStyle(TextInputStyle.Short).setRequired(true)),
          jobSelectLabel('wiz_main_job', '本尊職業 (必選)', prev.mainJob),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_main_level').setLabel('本尊等級 (必填)').setValue(prev.mainLevel || '120').setStyle(TextInputStyle.Short).setRequired(true))
        );
        return await interaction.showModal(modal);
      }

      if (customId === 'wiz_btn_retire') {
        const session = wizardSessionMap.get(interaction.user.id);
        if (!session) return interaction.reply({ content: wizLostMsg(interaction.user.id), flags: MessageFlags.Ephemeral });
        session.isRetired = !session.isRetired;
        return await interaction.update(buildWizardConfigCard(interaction.user.id));
      }

      if (customId === 'wiz_btn_add_sub') {
        const session = wizardSessionMap.get(interaction.user.id);
        if (!session) return interaction.reply({ content: wizLostMsg(interaction.user.id), flags: MessageFlags.Ephemeral });

        if (session.step === 'SUB' && session.currentSub?.ign && !session.currentSub.job) {
          return interaction.reply({ content: `❌ 請先幫 **${session.currentSub.ign}** 選職業，再加下一隻分身。`, flags: MessageFlags.Ephemeral });
        }

        if (session.step === 'SUB' && session.currentSub && session.currentSub.ign) {
          session.subs.push(session.currentSub);
        }

        const modal = new ModalBuilder().setCustomId('modal_wizard_step_sub').setTitle(`加填分身 #${session.subs.length + 1}`);
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_sub_ign').setLabel('分身遊戲 ID (必填)').setStyle(TextInputStyle.Short).setRequired(true)),
          jobSelectLabel('wiz_sub_job', '分身職業 (必選)'),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('wiz_sub_level').setLabel('分身等級 (必填)').setValue('120').setStyle(TextInputStyle.Short).setRequired(true))
        );
        return await interaction.showModal(modal);
      }

      if (customId === 'wiz_btn_finish') {
        const session = wizardSessionMap.get(interaction.user.id);
        if (!session) return interaction.reply({ content: wizLostMsg(interaction.user.id), flags: MessageFlags.Ephemeral });
        if (Date.now() - (session.savingAt || 0) < WIZ_SAVING_TTL_MS) {
          return interaction.reply({ content: '⏳ 正在建檔中，稍等一下，不用重按。', flags: MessageFlags.Ephemeral });
        }
        const noJob = !session.main.job ? session.main : (session.step === 'SUB' && session.currentSub?.ign && !session.currentSub.job ? session.currentSub : null);
        if (noJob) {
          return interaction.reply({ content: `❌ 還沒選職業：請先在卡片的下拉選單幫 **${noJob.ign}** 選職業，再按建檔。`, flags: MessageFlags.Ephemeral });
        }
        session.savingAt = Date.now();
        // 用 deferUpdate：結果直接蓋掉原本那張卡片，建完按鈕就跟著消失
        await interaction.deferUpdate();

        // 不改 session.subs 本身：寫入失敗時卡片要重畫，改了分身會重複列出
        const pendingSubs = session.step === 'SUB' && session.currentSub?.ign
          ? [...(session.subs || []), session.currentSub]
          : (session.subs || []);

        const mainIgn = (session.main.ign || '').trim();
        const mainJob = session.main.job;
        const mainLevel = (session.main.level || '120').replace(/[^0-9]/g, '') || '120';
        const nickname = (session.nickname || interaction.user.username).trim();
        const targetUid = session.targetUserId || interaction.user.id;

        // 同 ID 覆蓋舊資料，避免每週報到一次就多存一筆重複角色
        const rawSubs = pendingSubs.filter(x => x && x.ign && x.ign.trim());
        const validSubs = dedupeSubs(rawSubs, mainIgn);
        const dedupedCount = rawSubs.length - validSubs.length;

        let lvResult = null;
        if (db) {
          invalidateProfile(targetUid);
          // 一定要 merge：不加的話整份文件被換掉，payload 沒列到的欄位全部蒸發
          // （raid 突襲進度、199 里程碑紀錄）。而週二廣播每週叫大家
          // 重新報到，等於每週幫全部成員把進度歸零。
          try {
            lvResult = await lvWriteWithTransition(targetUid, {
              userId: targetUid,
              nickname,
              mainIgn, mainJob, mainLevel,
              subs: validSubs,
              isRetired: !!session.isRetired,
              timestamp: admin.firestore.FieldValue.serverTimestamp()
            }, (before) => lv199Transition(before, { mainIgn, mainJob, mainLevel }, Date.now()));
          } catch (e) {
            // 報到表單還留著，直接再按一次就好；同一份資料重寫不會重複建檔
            console.error(`報到寫入失敗（${targetUid}）：`, e.message);
            session.savingAt = 0;
            return interaction.editReply({
              ...buildWizardConfigCard(interaction.user.id),
              content: '## ⚠️ 資料庫這次沒回應，名冊可能**還沒存檔**\n稍後再按一次 **「💾 立即建檔」**，重複送出不會重複建檔。'
            });
          }
          lv199AfterWrite(targetUid, lvResult);
        }

        // 先改名再加身分組：順序反過來的話，剛加上的職業身分組如果排在機器人上面，
        // 這個人當下就變成「改不動」，改名必定失敗。
        const nickResult = await applyNickname(
          interaction.guild, targetUid, rosterNickname({ nickname, mainLevel, mainJob })
        );

        await syncMemberRoles(interaction.guild, targetUid, {
          mainJob, mainLevel, subs: validSubs, isRetired: !!session.isRetired
        });

        wizardSessionMap.delete(interaction.user.id);
        wizardDoneMap.set(interaction.user.id, Date.now());

        const publicChannel = await client.channels.fetch(WELCOME_REGISTER_CHANNEL_ID).catch(() => null);
        if (publicChannel && publicChannel.isTextBased()) {
          const publicEmbed = new EmbedBuilder()
            .setColor(0x57F287)
            .setTitle('🎉 冒險家名冊已成功更新！')
            .setDescription(`冒險家：**${nickname}**\n本尊：**${mainIgn}** ( <@&${ROLES.JOBS[mainJob] || ROLES.VERIFIED}> , LV. ${mainLevel} )`);
          await publicChannel.send({ content: `<@${targetUid}>`, embeds: [publicEmbed] }).catch(() => {});
        }

        // 改名失敗就要講，不能再回「已同步更新」唬人
        const nickNote = nickResult.ok
          ? ''
          : `\n\n⚠️ **伺服器暱稱沒改成功**：${nickResult.reason}\n（名冊資料本身已經存好了，不影響）`;

        return await interaction.editReply({
          content: `🎉 恭喜完成名冊建檔！成員 <@${targetUid}> 的本尊與 ${validSubs.length} 隻分身已建檔，身分組${nickResult.ok ? '與伺服器暱稱' : ''}已同步更新！` + nickNote +
            (dedupedCount > 0 ? `\n🧹 偵測到 **${dedupedCount}** 筆重複角色 ID，已自動以最新資料覆蓋。` : ''),
          embeds: [],
          components: []
        });
      }

      // 3. 揪團報名入口
      if (customId.startsWith('party_join_')) {
        // 刻意不先 defer：「defer 後再 editReply」那條路送不出去（2026-12-05），直接 reply 走的是確定通的 callback。
        // 因此名冊要用 3 秒內一定返回的快速讀取。
        const pId = customId.replace('party_join_', '');
        const joinStartedAt = Date.now();
        const prevRes = await fetchProfileFast(interaction.user.id);
        console.log(`🔎 party_join 讀名冊完成 ${Date.now() - joinStartedAt}ms（ok=${prevRes.ok}）`);
        if (!prevRes.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const prev = prevRes.data;

        const allChars = [];
        if (prev.mainIgn) allChars.push({ ign: prev.mainIgn, job: prev.mainJob || '黑騎士', lv: prev.mainLevel || '120', isMain: true, idx: -1 });
        (prev.subs || []).forEach((s, idx) => {
          if (s?.ign) allChars.push({ ign: s.ign, job: s.job || '主教', lv: s.level || '120', isMain: false, idx });
        });

        const rows = [];
        let currentRow = new ActionRowBuilder();

        allChars.forEach((c) => {
          if (rows.length >= 4) return; // Discord 單訊息最多 5 排，保留 1 排給「自訂報名」
          if (currentRow.components.length >= 5) {
            rows.push(currentRow);
            currentRow = new ActionRowBuilder();
          }
          const btnId = c.isMain ? `party_reg_char_${pId}_main` : `party_reg_char_${pId}_sub_${c.idx}`;
          const label = c.isMain ? `👑 ${c.ign} (${c.job})` : `⚔️ ${c.ign} (${c.job})`;
          currentRow.addComponents(new ButtonBuilder().setCustomId(btnId).setLabel(label.substring(0, 80)).setStyle(c.isMain ? ButtonStyle.Success : ButtonStyle.Primary));
        });

        if (currentRow.components.length > 0 && rows.length < 4) {
          rows.push(currentRow);
        }

        const customRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`party_reg_custom_single_${pId}`).setLabel('✏️ 自訂其他角色報名').setStyle(ButtonStyle.Secondary)
        );
        rows.push(customRow);

        console.log(`🔎 party_join 準備送出選單 ${Date.now() - joinStartedAt}ms（${allChars.length} 隻角色、${rows.length} 排）`);
        await interaction.reply({ content: '👉 **請選擇要報名加入的遊戲角色：**', components: rows, flags: MessageFlags.Ephemeral });
        console.log(`🔎 party_join 已送達 ${Date.now() - joinStartedAt}ms`);
        return;
      }

      // 4. 隊員設定/更新隊伍 Buff (下拉複選)
      if (customId.startsWith('party_set_buff_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('party_set_buff_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const pData = doc.data();

        const myRegs = (pData.members || []).filter(m => m.userId === interaction.user.id);
        if (!myRegs.length) return interaction.editReply('⚠️ 您尚未報名加入此隊伍，請先點擊「✋ 報名加入」！');

        // 一個人可以報好幾隻，要先問是哪一隻，不然永遠只改得到第一隻
        if (myRegs.length > 1) {
          return await interaction.editReply({
            content: '👉 **【隊伍 Buff 設定】要設定哪一隻角色？**',
            components: [new ActionRowBuilder().addComponents(
              new StringSelectMenuBuilder().setCustomId(`party_buff_char_${pId}`).setPlaceholder('🔽 選擇角色')
                .addOptions(myRegs.slice(0, 25).map(m => new StringSelectMenuOptionBuilder()
                  .setLabel(`${m.ign} (${m.job} Lv.${m.level})`.substring(0, 100)).setValue(m.ign.substring(0, 100))))
            )]
          });
        }
        return await interaction.editReply(partyBuffPickPayload(interaction.user.id, pId, myRegs[0].ign));
      }

      if (customId.startsWith('party_reg_custom_single_')) {
        const pId = customId.replace('party_reg_custom_single_', '');
        const modal = new ModalBuilder().setCustomId(`modal_party_custom_single_${pId}`).setTitle('自訂角色報名');
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('c_ign').setLabel('1. 角色遊戲 ID (必填)').setStyle(TextInputStyle.Short).setRequired(true)),
          jobSelectLabel('c_job', '2. 職業 (必選)'),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('c_lv').setLabel('3. 等級 (純數字)').setValue('120').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('c_buffs').setLabel('4. 提供Buff與等級 (選填，如: 火滿、速20)').setPlaceholder('眼、速、火、祈禱、楓祝、煙霧彈、置換、極速').setStyle(TextInputStyle.Short).setRequired(false))
        );
        return await interaction.showModal(modal);
      }

      if (customId.startsWith('party_reg_char_')) {
        const parts = customId.split('_');
        const pId = parts[3];
        const type = parts[4];
        const prevRes = await fetchProfileFast(interaction.user.id);
        if (!prevRes.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const prev = prevRes.data;
        let ign = prev.mainIgn || interaction.user.displayName, job = prev.mainJob || '黑騎士', lv = prev.mainLevel || '120';
        if (type === 'sub') {
          const s = prev.subs?.[parseInt(parts[5])];
          if (s) { ign = s.ign; job = s.job; lv = s.level; }
        }

        const modal = new ModalBuilder().setCustomId(`modal_party_reg_char_${pId}`).setTitle(`報名確認 - 【${ign}】`);
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_char_info').setLabel('角色ID / 職業 / 等級').setValue(`${ign}/${job}/${lv}`).setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_buffs').setLabel('提供Buff與技能等級 (如: 火30, 楓祝20)').setPlaceholder('若無則留空；可包含：眼、速、火、祈禱、楓祝等').setStyle(TextInputStyle.Short).setRequired(false))
        );
        return await interaction.showModal(modal);
      }

      // 6-A. 隊長加人 步驟 1：先選人（一次一位，下一步才挑他要上哪幾隻）
      if (customId.startsWith('party_add_member_')) {
        const pId = customId.replace('party_add_member_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.reply({ content: '❌ 揪團不存在。', flags: MessageFlags.Ephemeral });
        if (!isPartyLeader(doc.data(), interaction)) {
          return interaction.reply({ content: '❌ 只有隊長或管理員可以直接加人！', flags: MessageFlags.Ephemeral });
        }
        const row = new ActionRowBuilder().addComponents(
          new UserSelectMenuBuilder().setCustomId(`party_pick_user_${pId}`)
            .setPlaceholder('👥 先選要加入的成員（一次一位）').setMinValues(1).setMaxValues(1)
        );
        return await interaction.reply({
          content: '👉 **【隊長加人 · 第 1 步】選一位成員，下一步再挑他要上哪幾隻角色：**',
          components: [row], flags: MessageFlags.Ephemeral
        });
      }

      // 6-B. 隊長踢人
      if (customId.startsWith('party_kick_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('party_kick_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const pData = doc.data();
        if (!isPartyLeader(pData, interaction)) return interaction.editReply('❌ 只有隊長或管理員可以踢人！');

        const members = pData.members || [];
        if (!members.length) return interaction.editReply('💡 這團目前還沒有人報名。');

        // value 用「userId::角色名」而不是陣列位置：選單開著的時候有人報名或退出，位置會變，會踢到錯的人
        const options = members.slice(0, 25).map((m) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(`${m.ign} (${m.job} Lv.${m.level})`.substring(0, 100))
            .setDescription((Object.keys(m.buffs || {}).length ? 'Buff：' + Object.keys(m.buffs).join('、') : '未提供 Buff').substring(0, 100))
            .setValue(`${m.userId}::${m.ign}`.substring(0, 100))
        );
        const row = new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder().setCustomId(`party_kick_sel_${pId}`)
            .setPlaceholder('⚠️ 選擇要移除的隊員（可多選）')
            .setMinValues(1).setMaxValues(options.length).addOptions(options)
        );
        return await interaction.editReply({ content: '👉 **【隊長踢人】選擇要從隊伍移除的角色：**', components: [row] });
      }

      // 6-C. 隊長設定需求 Buff（icon 點選增減）
      if (customId.startsWith('party_bt_done_')) {
        const pId = customId.replace('party_bt_done_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        const reqBuffs = doc.exists ? (doc.data().reqBuffs || []) : [];
        const picked = reqBuffs.map(b => `${buffIcon(b)}${b}`).join('　') || '（未設定，代表不限）';
        return await interaction.update({ content: '✅ 需求 Buff 已儲存：' + picked, components: [] });
      }

      if (customId.startsWith('party_bt_')) {
        const rest = customId.replace('party_bt_', '');
        const cut = rest.lastIndexOf('_');
        const pId = rest.slice(0, cut);
        const idx = parseInt(rest.slice(cut + 1));
        const buffName = STANDARD_PARTY_BUFFS[idx];
        // 先 deferUpdate：後面要讀寫資料庫又要重繪頻道面板，可能超過 3 秒，
        // 超過會變成「Unknown interaction」，資料寫了但畫面沒更新，使用者以為沒成功又重按一次。
        await interaction.deferUpdate();
        if (!buffName) return interaction.editReply({ content: '❌ 選項無效。', components: [] });
        const ref = db.collection('party_trainings').doc(pId);
        let live;
        try {
          // transaction：連點兩個 Buff 時第二次會讀到第一次的結果，不會互相蓋掉
          live = await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) throw new Error('GONE');
            const cur = snap.data();
            if (!isPartyLeader(cur, interaction)) throw new Error('NOT_LEADER');
            const set = new Set(cur.reqBuffs || []);
            if (set.has(buffName)) set.delete(buffName); else set.add(buffName);
            // 依標準清單順序存回，顯示才不會亂跳
            const reqBuffs = STANDARD_PARTY_BUFFS.filter(b => set.has(b));
            tx.update(ref, { reqBuffs });
            return { ...cur, reqBuffs };
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply({ content: '❌ 揪團不存在。', components: [] });
          if (e.message === 'NOT_LEADER') return interaction.followUp({ content: '❌ 只有隊長或管理員可以設定需求 Buff！', flags: MessageFlags.Ephemeral });
          console.error('設定需求 Buff 失敗:', e);
          return interaction.followUp({ content: '❌ 設定失敗，請再按一次。', flags: MessageFlags.Ephemeral });
        }
        await refreshPartyMessage(pId, live, (live.members || []).length >= live.maxCount, interaction);
        return await interaction.editReply(buildReqBuffPanel(pId, live.reqBuffs));
      }

      if (customId.startsWith('party_req_buff_')) {
        const pId = customId.replace('party_req_buff_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.reply({ content: '❌ 揪團不存在。', flags: MessageFlags.Ephemeral });
        const pData = doc.data();
        if (!isPartyLeader(pData, interaction)) {
          return interaction.reply({ content: '❌ 只有隊長或管理員可以設定需求 Buff！', flags: MessageFlags.Ephemeral });
        }
        const panel = buildReqBuffPanel(pId, pData.reqBuffs || []);
        return await interaction.reply({ ...panel, flags: MessageFlags.Ephemeral });
      }

      // 6. 揪團其他按鈕操作
      if (customId.startsWith('party_leave_select_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('party_leave_select_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const pData = doc.data();

        const myRegs = (pData.members || []).filter(m => m.userId === interaction.user.id);
        if (!myRegs.length) return interaction.editReply('💡 您目前尚未在此隊伍中報名任何角色！');

        const selectOptions = myRegs.slice(0, 25).map((m, idx) =>
          new StringSelectMenuOptionBuilder().setLabel(`退出：${m.ign} (${m.job} Lv.${m.level})`).setValue(`remove_${pId}_${m.ign}`)
        );
        const row = new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder().setCustomId('select_party_member_to_remove').setPlaceholder('🔽 請選擇要退出的指定角色').addOptions(selectOptions)
        );
        return await interaction.editReply({ content: '👉 **請選擇您要從隊伍中退出的角色：**', components: [row] });
      }

      if (customId.startsWith('party_edit_info_')) {
        const pId = customId.replace('party_edit_info_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.reply({ content: '❌ 揪團不存在。', flags: MessageFlags.Ephemeral });
        const d = doc.data();

        if (d.creatorId !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 只有隊長或管理員可修改揪團資料！', flags: MessageFlags.Ephemeral });
        }

        const modal = new ModalBuilder().setCustomId(`modal_party_edit_${pId}`).setTitle('修改揪團資訊 (嚴格格式)');
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('e_kind').setLabel('類型（突襲王／團練／付費吸趴…）').setValue(d.kind || '組隊').setStyle(TextInputStyle.Short).setRequired(false)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('e_target').setLabel('目標地點/名稱').setValue(d.target || '').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('e_when').setLabel('開打時間 (YYYY-MM-DD HH:mm)')
            .setValue(`${d.date || '2026-09-15'} ${d.startTime || '20:00'}`).setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('e_max').setLabel('需要人數').setValue(`${d.maxCount || 6}`).setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('e_note').setLabel('備註說明').setValue(d.bindReq || '').setStyle(TextInputStyle.Paragraph).setRequired(false))
        );
        return await interaction.showModal(modal);
      }

      if (customId.startsWith('party_close_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('party_close_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const d = doc.data();

        if (d.creatorId !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 只有隊長或管理員可關閉揪團！');
        }

        await db.collection('party_trainings').doc(pId).update({ isClosed: true });
        if (d.channelId && d.messageId) {
          const ch = await client.channels.fetch(d.channelId).catch(() => null);
          if (ch) {
            const m = await ch.messages.fetch(d.messageId).catch(() => null);
            if (m) await m.edit({ embeds: [createPartyEmbed({ ...d, isClosed: true })], components: createPartyComponents(pId, true, false) }).catch(() => {});
          }
        }
        return await interaction.editReply('🔒 揪團已關閉招募！');
      }

      if (customId.startsWith('party_delete_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('party_delete_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const d = doc.data();

        if (d.creatorId !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 只有隊長或管理員可刪除揪團！');
        }

        const notifiedUsers = new Set();
        (d.members || []).forEach(m => {
          if (m.userId !== interaction.user.id) notifiedUsers.add(m.userId);
        });

        const missed = [];
        for (const uid of notifiedUsers) {
          const u = await client.users.fetch(uid).catch(() => null);
          const sent = u && await u.send(`📢 **【揪團取消通知】** 您所報名由 <@${d.creatorId}> 發起的 **【${d.target}】** 揪團已被取消/刪除！`).catch(() => null);
          if (!sent) missed.push(`<@${uid}>`);
        }

        await db.collection('party_trainings').doc(pId).delete().catch(() => {});
        if (d.channelId && d.messageId) {
          const ch = await client.channels.fetch(d.channelId).catch(() => null);
          if (ch) {
            const m = await ch.messages.fetch(d.messageId).catch(() => null);
            if (m) await m.delete().catch(() => {});
          }
        }
        return await interaction.editReply(`🗑️ 揪團【**${d.target}**】已徹底刪除！`
          + (notifiedUsers.size > missed.length ? `\n📨 已私訊通知 ${notifiedUsers.size - missed.length} 位報名成員。` : '')
          + (missed.length ? `\n⚠️ 私訊沒送到：${missed.join('、')}（可能關閉了私訊），請自己說一聲。` : ''));
      }

      // 7. 賭局：點選項 → 跳表單填金額（唯一一條下注路徑）
      if (customId.startsWith('bet_opt_')) {
        const rest = customId.replace('bet_opt_', '');
        const cut = rest.lastIndexOf('_');
        const bId = rest.slice(0, cut);
        const optIdx = parseInt(rest.slice(cut + 1));

        const doc = await db.collection('active_bets').doc(bId).get();
        if (!doc.exists) return interaction.reply({ content: '❌ 賭局已失效。', flags: MessageFlags.Ephemeral });
        const d = doc.data();
        if (d.isSettled) return interaction.reply({ content: '🛑 該賭局已結算完畢！', flags: MessageFlags.Ephemeral });
        if (Date.now() >= d.deadline) return interaction.reply({ content: '🛑 該賭局已截止下注！', flags: MessageFlags.Ephemeral });
        if (isNaN(optIdx) || !d.options[optIdx]) return interaction.reply({ content: '❌ 選項無效。', flags: MessageFlags.Ephemeral });

        const already = d.options[optIdx].bets?.[interaction.user.id]?.amount || 0;
        const modal = new ModalBuilder()
          .setCustomId(`modal_bet_amount_${bId}_${optIdx}`)
          .setTitle(`下注 - ${d.options[optIdx].name}`.substring(0, 45));
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('bet_amount')
              .setLabel(already ? `加碼金額（已下 ${formatMeso(already)}）` : '下注金額（最低 100w）')
              .setPlaceholder('100w、500w、1e 都可以')
              .setValue('100w')
              .setStyle(TextInputStyle.Short).setRequired(true)
          )
        );
        return await interaction.showModal(modal);
      }

      if (customId.startsWith('bet_pity_')) {
        const bId = customId.replace('bet_pity_', '');
        const modal = new ModalBuilder().setCustomId(`modal_pity_donate_${bId}`).setTitle('🩹 暴死同情救濟慰問');
        modal.addComponents(new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('input_pity_amount').setLabel(getRandomPityQuote().substring(0, 44)).setPlaceholder('填寫救濟金額 (隨意自訂，例: 10w、100w)').setStyle(TextInputStyle.Short).setRequired(true)
        ));
        return await interaction.showModal(modal);
      }

      // 📋 下注明細：保命索。不做賠率、不做派彩，純粹把資料庫裡的數字印出來。
      // 結算流程再怎麼壞，這條路都還在，你永遠有辦法手動對帳。
      if (customId.startsWith('bet_ledger_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const bId = customId.replace('bet_ledger_', '');
        const doc = await db.collection('active_bets').doc(bId).get().catch(() => null);
        if (!doc?.exists) return interaction.editReply('❌ 這個賭局已經不存在了。');
        const d = doc.data();

        let player = 0;
        (d.options || []).forEach(o => player += (o.pool || 0));
        const lines = [`📋 **【下注明細】${mdSafe(d.title || '')}**`];
        if (d.seedMoney > 0) lines.push(`🎁 底池加碼：\`${formatMeso(d.seedMoney)}\`（<@${d.creatorId}> 出）`);
        lines.push('━━━━━━━━━━━━━━━━');

        (d.options || []).forEach((o, i) => {
          const bets = Object.entries(o.bets || {}).filter(([, b]) => b && b.amount > 0);
          lines.push(`🎯 **${mdSafe(o.name)}**　彩池 \`${formatMeso(o.pool || 0)}\`　${bets.length} 人`);
          if (!bets.length) lines.push('　　（無）');
          bets.sort((a, b) => b[1].amount - a[1].amount)
            .forEach(([uid, b]) => lines.push(`　　‧ ${mdSafe(b.ign)}（<@${uid}>）\`${formatMeso(b.amount)}\``));
        });

        const pity = Object.entries(d.pityDonations || {}).filter(([, b]) => b && b.amount > 0);
        if (pity.length) {
          lines.push('🩹 **同情抖內**');
          pity.forEach(([uid, b]) => lines.push(`　　‧ ${mdSafe(b.ign)}（<@${uid}>）\`${formatMeso(b.amount)}\``));
        }
        lines.push('━━━━━━━━━━━━━━━━');
        lines.push(`💰 總彩池：\`${formatMeso(player + (d.seedMoney || 0))}\`　‧　狀態：${d.isSettled ? '已結算' : '進行中'}`);

        // 單則訊息上限 2000 字，分段送，寧可多幾則也不要截掉帳
        const chunks = [];
        let buf = '';
        for (const l of lines) {
          if (buf.length + l.length + 1 > 1900) { chunks.push(buf); buf = ''; }
          buf += (buf ? '\n' : '') + l;
        }
        if (buf) chunks.push(buf);

        await interaction.editReply(chunks[0]);
        for (const c of chunks.slice(1)) {
          await interaction.followUp({ content: c, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return;
      }

      if (customId.startsWith('bet_settle_') || customId.startsWith('bet_del_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const isDelete = customId.startsWith('bet_del_');
        const bId = customId.replace(isDelete ? 'bet_del_' : 'bet_settle_', '');
        const doc = await db.collection('active_bets').doc(bId).get();
        if (!doc.exists) return interaction.editReply('❌ 賭局不存在。');
        const d = doc.data();

        if (isDelete) {
          if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) return interaction.editReply('❌ 僅管理員可廢除賭局！');
          await db.collection('active_bets').doc(bId).delete();
          // 面板留著當紀錄，但要標成已廢除、拿掉按鈕，不然看起來還能下注
          await refreshBetMessage(bId, { ...d, isVoided: true }, interaction);
          return await interaction.editReply('🗑️ 賭局已廢除！');
        }

        const isAdmin = isSuperAdmin(interaction.user.id, interaction.memberPermissions);
        if (d.creatorId !== interaction.user.id && !isAdmin) return interaction.editReply('❌ 只有發起人或管理員可結算！');
        if (Date.now() < d.deadline && !isAdmin) return interaction.editReply(`⏳ 尚未到達截止時間！截止是 <t:${Math.floor(d.deadline / 1000)}:R>，過了再來結算。`);

        const selectOptions = d.options.map((opt, i) => new StringSelectMenuOptionBuilder().setLabel(`🏆 勝方：${opt.name}`).setValue(`${i}`));
        return await interaction.editReply({
          content: '⚖️ **請選擇最終獲勝選項進行派彩：**',
          components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`settle_fin_${bId}`).setPlaceholder('選擇獲勝選項').addOptions(selectOptions))]
        });
      }

      // 8. 名片管理
      if (customId === 'card_btn_add_char') {
        userChoiceMap.set(`target_add_user_${interaction.user.id}`, interaction.user.id);
        const modal = new ModalBuilder().setCustomId('modal_card_add_char').setTitle('名片管理 - 新增分身角色');
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('add_char_ign').setLabel('角色遊戲 ID (必填)').setStyle(TextInputStyle.Short).setRequired(true)),
          jobSelectLabel('add_char_job', '職業 (必選)'),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('add_char_level').setLabel('等級 (必填)').setValue('120').setStyle(TextInputStyle.Short).setRequired(true))
        );
        return await interaction.showModal(modal);
      }

      if (customId === 'card_btn_update_level') {
        const r = await fetchProfileFast(interaction.user.id);
        if (!r.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const profile = r.data;
        if (!profile.mainIgn && !(profile.subs || []).length) {
          return interaction.reply({ content: '❌ 您尚未登記任何角色，請先完成報到！', flags: MessageFlags.Ephemeral });
        }
        return await interaction.showModal(buildBatchLevelModal(interaction.user.id, profile));
      }

      // 週二名冊廣播：直接開批次表單，不用再跑一次報到流程
      if (customId === 'btn_batch_level_self') {
        const r = await fetchProfileFast(interaction.user.id);
        if (!r.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const profile = r.data;
        if (!profile.mainIgn && !(profile.subs || []).length) {
          return interaction.reply({ content: '📜 您還沒有名冊資料，請先用 `/名冊` 完成報到！', flags: MessageFlags.Ephemeral });
        }
        return await interaction.showModal(buildBatchLevelModal(interaction.user.id, profile));
      }

      if (customId === 'share_roster') {
        await interaction.deferUpdate();
        const embed = await generateJobEmbed('ALL_JOBS_LIST');
        return await replyShareResult(interaction, await sharePanelSnapshot(interaction, [embed]));
      }

      // ── 📤 分享面板：貼出當下狀態的快照，不帶按鈕 ──
      if (customId === 'share_card' || customId === 'share_raid') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await fetchProfile(interaction.user.id);
        if (!r.ok) return await interaction.editReply(DB_SLOW_MSG);
        if (!r.exists) return await interaction.editReply('📜 您還沒有名冊資料，沒有東西可以分享。');
        const name = r.data.nickname || r.data.mainIgn;
        const payload = customId === 'share_card'
          ? buildMyCardPayload(r.data)
          : buildRaidPayload(r.data, name, { readonly: true });
        const okFlag = await sharePanelSnapshot(interaction, payload.embeds);
        return await interaction.editReply(okFlag
          ? '📤 已把你的面板公開貼到這個頻道了。'
          : '❌ 分享失敗，機器人可能沒有在這個頻道發言的權限。');
      }

      if (customId === 'share_raid_all' || customId === 'refresh_raid_all') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferUpdate();
        const payload = await buildRaidAdminOverview();
        if (customId === 'refresh_raid_all') {
          await interaction.editReply(payload);
          return await interaction.followUp({ content: `🔄 已重新讀取（${tpeClock()}）`, flags: MessageFlags.Ephemeral });
        }
        return await replyShareResult(interaction, await sharePanelSnapshot(interaction, payload.embeds));
      }

      if (customId.startsWith('share_party_') || customId.startsWith('share_bet_')
        || customId.startsWith('share_map_') || customId.startsWith('share_rot_')) {
        await interaction.deferUpdate();
        const kind = customId.split('_')[1];
        const id = customId.replace(`share_${kind}_`, '');
        const COLL = { party: 'party_trainings', bet: 'active_bets', map: 'map_shares', rot: 'map_rotations' };
        const doc = await db.collection(COLL[kind]).doc(id).get().catch(() => null);
        if (!doc?.exists) {
          return await interaction.followUp({ content: '❌ 這個面板的資料已經不存在了。', flags: MessageFlags.Ephemeral });
        }
        const d = doc.data();
        const embed = kind === 'party' ? createPartyEmbed(d)
          : kind === 'bet' ? createMultiBetEmbed(d)
          : kind === 'map' ? createMapEmbed(d)
          : buildRotationEmbed(d);
        const jumpUrl = (d.channelId && d.messageId && interaction.guildId)
          ? `https://discord.com/channels/${interaction.guildId}/${d.channelId}/${d.messageId}`
          : null;
        const okFlag = await sharePanelSnapshot(interaction, [embed], {
          jumpUrl, hint: jumpUrl ? '要操作請點原面板' : null
        });
        return await replyShareResult(interaction, okFlag);
      }

      // ── 🗺️ /地圖 選單：兩個子項目各自跳表單 ──
      if (customId === 'map_menu_share') {
        const modal = new ModalBuilder().setCustomId('modal_map_share_new').setTitle('放圖交接');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('ms_map').setLabel('地圖名稱')
              .setPlaceholder('例如：忘卻6、蛋龍').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('ms_chan').setLabel('頻道號碼')
              .setPlaceholder('例如：12').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('ms_leave').setLabel('預計多久離開')
              .setPlaceholder('例如：10分鐘後、21:30').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('ms_note').setLabel('備註說明（選填）')
              .setStyle(TextInputStyle.Paragraph).setRequired(false))
        );
        return await interaction.showModal(modal);
      }

      if (customId === 'map_menu_queue') {
        const modal = new ModalBuilder().setCustomId('modal_map_queue_new').setTitle('開一張排隊表');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('mq_map').setLabel('地圖名稱')
              .setPlaceholder('例如：忘卻6、蛋龍').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('mq_chan').setLabel('頻道（還沒決定就留空）')
              .setStyle(TextInputStyle.Short).setRequired(false)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('mq_start').setLabel('開始時間（留空＝現在）')
              .setPlaceholder('08:45　或　10/30 08:45').setStyle(TextInputStyle.Short).setRequired(false)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('mq_end').setLabel('結束時間，或直接填幾小時')
              .setPlaceholder('09:45　或　填 4 代表 4 小時　‧　留空＝48 小時').setStyle(TextInputStyle.Short).setRequired(false)),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('mq_buy').setLabel('買圖價格（填 0 ＝免費團；留空＝之後再填）')
              .setPlaceholder('例如 5000w　‧　免費就填 0').setStyle(TextInputStyle.Short).setRequired(false))
        );
        return await interaction.showModal(modal);
      }

      // ── 📺 改頻道：有排班的人都能改（頻道常常臨時換） ──
      if (customId.startsWith('rot_chan_')) {
        const rotId = customId.replace('rot_chan_', '');
        const rot = await fetchRotFast(rotId);
        if (!rot) return interaction.reply({ content: '❌ 讀不到這張排班表，請按 🔄 即時更新後再試。', flags: MessageFlags.Ephemeral });

        const modal = new ModalBuilder().setCustomId(`modal_rot_chan_${rotId}`).setTitle('變更頻道');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_new_chan').setLabel('新的頻道號碼')
              .setValue(String(rot.channelNum || '')).setStyle(TextInputStyle.Short).setRequired(true)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_chan_reason').setLabel('原因（選填，會一起公告）')
              .setPlaceholder('例如：原頻被卡位、太多人').setStyle(TextInputStyle.Short).setRequired(false)
          )
        );
        return await interaction.showModal(modal);
      }

      // ── ✏️ 修改內容：只有開表者與管理員 ──
      if (customId.startsWith('rot_edit_')) {
        const rotId = customId.replace('rot_edit_', '');
        const rot = await fetchRotFast(rotId);
        if (!rot) return interaction.reply({ content: '❌ 讀不到這張排班表，請按 🔄 即時更新後再試。', flags: MessageFlags.Ephemeral });
        if (rot.creatorId !== interaction.user.id && !rotIsMoneyRole(rot, interaction.user.id)
          && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 只有開表的人、墊付人、收款人或管理員可以修改內容。頻道的話你可以按 📺 改頻道。', flags: MessageFlags.Ephemeral });
        }

        const modal = new ModalBuilder().setCustomId(`modal_rot_edit_${rotId}`).setTitle('修改排班內容');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_e_map').setLabel('地圖名稱')
              .setValue(String(rot.mapName || '')).setStyle(TextInputStyle.Short).setRequired(true)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_e_note').setLabel('備註')
              .setValue(String(rot.note || '')).setStyle(TextInputStyle.Paragraph).setRequired(false)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_e_buy').setLabel('買圖價格（填 0 ＝免費團；留空＝還沒決定）')
              .setValue(rotPriceSet(rot) ? String(rot.buyPrice || 0) : '')
              .setPlaceholder('例如 5000w　‧　免費就填 0').setStyle(TextInputStyle.Short).setRequired(false)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_e_split').setLabel('分攤方式：均攤 / 時間 / 不分攤')
              .setValue(rotSplitLabel(rot.splitMode))
              .setPlaceholder('不分攤 = 費用全由墊付人負擔，大家不用付')
              .setStyle(TextInputStyle.Short).setRequired(false)
          )
        );
        return await interaction.showModal(modal);
      }

      // ── 🆘 一鍵當外援：登記「現在這一格」，跳表單問遊戲 ID ──
      if (customId.startsWith('rot_sos_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rotId = customId.replace('rot_sos_', '');
        const rot = await fetchRotFast(rotId);
        if (!rot) return await interaction.editReply('❌ 讀不到這張排班表，請按 🔄 即時更新後再試。');
        if (rot.isClosed) return await interaction.editReply('🚪 這張排班表已經結束了。');

        // 外援常常是連顧好幾格。只能登記「現在這一格」的話，剩下的格子
        // 只能跑去按「✋ 我要接這段」—— 那條路一律記成付費成員，結算就錯了。
        // 分頁挑時段：表再長（48 小時）也每一格都挑得到
        return await interaction.editReply(rotPickerPayload(rot, rotId, 's', interaction.user.id, null, null));
      }

      // ── ✋ 我要接這段／補登、❌ 取消時段：按下去才用分頁選單挑 ──
      if (customId.startsWith('rot_pb_') || customId.startsWith('rot_db_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mode = customId.startsWith('rot_pb_') ? 't' : 'd';
        const rotId = customId.replace(mode === 't' ? 'rot_pb_' : 'rot_db_', '');
        const doc = await db.collection('map_rotations').doc(rotId).get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply('❌ 這張排班表已經不存在了。');
        const rot = doc.data();
        if (mode === 't' && rot.isClosed) return await interaction.editReply('🚪 這張排班表已經結束了。');
        const canForce = rot.creatorId === interaction.user.id
          || isSuperAdmin(interaction.user.id, interaction.memberPermissions);
        return await interaction.editReply(
          rotPickerPayload(rot, rotId, mode, interaction.user.id, null, null, canForce)
        );
      }

      // ── 🤝 團練開關 ──
      if (customId.startsWith('rot_share_toggle_')) {
        await interaction.deferUpdate();
        const rotId = customId.replace('rot_share_toggle_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.followUp({ content: '❌ 這張排班表已經不存在了。', flags: MessageFlags.Ephemeral });
        const rot = doc.data();
        if (rot.creatorId !== interaction.user.id && !rotIsMoneyRole(rot, interaction.user.id)
          && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return await interaction.followUp({ content: '❌ 只有開表的人、墊付人、收款人或管理員可以切換團練。', flags: MessageFlags.Ephemeral });
        }
        const allowShare = !rot.allowShare;
        await ref.update({ allowShare });
        const merged = { ...rot, allowShare };
        cacheRot(rotId, merged);
        await interaction.editReply({ embeds: [buildRotationEmbed(merged)], components: buildRotationComponents(rotId, merged) });
        return await interaction.followUp({
          content: allowShare ? '🤝 團練已開啟：同一時段可以多人一起登記，該格費用由這些人均分。' : '🤝 團練已關閉：一格只能一個人。',
          flags: MessageFlags.Ephemeral
        });
      }

      // ── 代登記第四步（成員）：直接整批寫入 ──
      if (customId.startsWith('rot_pxgo_')) {
        await interaction.deferUpdate();
        const { rotId, targetUid } = rotSplitIdUid(customId, 'rot_pxgo_');
        const idxs = rotPendTake(rotId, interaction.user.id, targetUid);
        if (!idxs) return await interaction.editReply({ content: ROT_PEND_EXPIRED, components: [] });
        const msg = await rotProxyWrite(interaction, rotId, targetUid, idxs, { support: false });
        return await interaction.editReply({ content: msg.slice(0, 1900), components: [] });
      }

      // ── 代登記第四步（外援）：先問角色名。跳表單前不能 defer，所以這裡只能 peek ──
      if (customId.startsWith('rot_pxsos_')) {
        const { rotId, targetUid } = rotSplitIdUid(customId, 'rot_pxsos_');
        const idxs = rotPendPeek(rotId, interaction.user.id, targetUid);
        if (!idxs) return interaction.reply({ content: ROT_PEND_EXPIRED, flags: MessageFlags.Ephemeral });
        const modal = new ModalBuilder().setCustomId(`modal_rot_pxsos_${rotId}_${targetUid}`).setTitle('外援顧圖登記');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('sos_ign').setLabel(`外援用的角色名（共 ${idxs.length} 段）`.slice(0, 45))
              .setPlaceholder('打哪隻就填哪隻，這些時段不會收費')
              .setStyle(TextInputStyle.Short).setRequired(true)
          )
        );
        return await interaction.showModal(modal);
      }

      // ── 👥 幫別人登記：先選人，再選時段 ──
      if (customId.startsWith('rot_proxy_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rotId = customId.replace('rot_proxy_', '');
        const rot = await fetchRotFast(rotId);
        if (!rot) return await interaction.editReply('❌ 讀不到這張排班表，請按 🔄 即時更新後再試。');
        if (!rotCanProxy(rot, interaction)) {
          return await interaction.editReply('❌ 只有開表的人、墊付人、收款人或管理員才能幫別人登記。要登記自己，請按「✋ 我要接這段」；要當外援，請按「🆘 我來顧圖」。');
        }
        const rows = [new ActionRowBuilder().addComponents(
          new UserSelectMenuBuilder().setCustomId(`rot_proxy_user_${rotId}`)
            .setPlaceholder('👥 幫誰登記時段（可補登過去的）').setMinValues(1).setMaxValues(1)
        )];
        // 換墊付人／收款人只給開表者、現任墊付人、現任收款人與管理員
        const canPay = interaction.user.id === rot.creatorId
          || rotIsMoneyRole(rot, interaction.user.id)
          || isSuperAdmin(interaction.user.id, interaction.memberPermissions);
        if (canPay) {
          rows.push(new ActionRowBuilder().addComponents(
            new UserSelectMenuBuilder().setCustomId(`rot_payer_user_${rotId}`)
              .setPlaceholder('💰 換墊付人（出錢買圖、結算收錢的人）').setMinValues(1).setMaxValues(1)
          ));
          rows.push(new ActionRowBuilder().addComponents(
            new UserSelectMenuBuilder().setCustomId(`rot_collector_user_${rotId}`)
              .setPlaceholder('🧾 換收款人（負責催收對帳的人）').setMinValues(1).setMaxValues(1)
          ));
        }
        return await interaction.editReply({
          content: '👥 **代登記**：選人之後再選時段，會記錄是你代按的並顯示在面板上。'
            + (canPay
              ? `\n\n💰 **墊付人**目前是 <@${rotPayerId(rot)}> —— 他出錢買圖，結算時大家把錢**匯給他**。`
                + `\n🧾 **收款人**目前是 <@${rotCollectorId(rot)}> —— 負責催收、對帳，**不經手錢**。`
                + (rotHasSeparateCollector(rot) ? '' : '\n*（目前是同一個人兼著。選一個收款人就會分開。）*')
              : ''),
          components: rows
        });
      }

      // ── 🗓️ 熱門地圖排隊：有收費的結算 ──
      if (customId.startsWith('rot_closepay_')) {
        const rotId = customId.replace('rot_closepay_', '');
        const modal = new ModalBuilder().setCustomId(`modal_rot_settle_${rotId}`).setTitle('結束並結算');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_sell_price')
              .setLabel('賣出價格（沒賣掉就留空）')
              .setPlaceholder('例如 3000w、1.2e')
              .setStyle(TextInputStyle.Short).setRequired(false)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('rot_split_mode')
              .setLabel('分攤方式：均攤 / 時間 / 不分攤')
              .setPlaceholder('均攤＝每人一樣　‧　時間＝依時段比例　‧　不分攤＝墊付人全出')
              .setStyle(TextInputStyle.Short).setRequired(false)
          )
        );
        return await interaction.showModal(modal);
      }

      if (customId.startsWith('rot_mixok_')) {
        await interaction.deferUpdate();
        const [, sellStr, splitMode, rotId] = customId.match(/^rot_mixok_(\d+)_([a-z]+)_(.+)$/) || [];
        if (!rotId) return await interaction.editReply({ content: '❌ 這顆按鈕看不懂，請重新按結算。', components: [] });
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply({ content: '❌ 這張排班表已經不存在了。', components: [] });
        const rot = doc.data();
        if (!rotCanSettle(rot, interaction)) {
          return await interaction.editReply({ content: '❌ 只有開表的人、墊付人、收款人、管理員，或是收尾那一段的人可以結算。', components: [] });
        }
        if (rot.settled) return await interaction.editReply({ content: '💡 這張表已經結算過了，沒有重複結算。', components: [] });
        return await rotSettle(interaction, ref, rotId, rot, Number(sellStr), splitMode);
      }

      if (customId.startsWith('rot_profit_')) {
        await interaction.deferUpdate();
        const share = customId.startsWith('rot_profit_share_');
        const rotId = customId.replace(share ? 'rot_profit_share_' : 'rot_profit_keep_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.followUp({ content: '❌ 這張排班表已經不存在了。', flags: MessageFlags.Ephemeral });
        const rot = doc.data();
        // 權限跟「按結算」一致（rotCanSettle）。以前收尾者能填賣價、也先被寫進資料庫，
        // 但按這顆按鈕被拒絕，流程卡死。
        if (!rotCanSettle(rot, interaction)) {
          return await interaction.followUp({ content: '❌ 只有開表的人、墊付人、收款人、管理員，或是收尾那一段的人可以決定。', flags: MessageFlags.Ephemeral });
        }
        // 兩顆按鈕只能有一個生效：transaction 確認還沒結算才寫。
        // 以前可以先按「自己留」再按「分給大家」，公開貼出兩份互相矛盾的結算。
        let live;
        try {
          live = await rotClaimSettle(ref, { isClosed: true, settled: true, shareProfit: share });
        } catch (e) {
          if (e.message === 'SETTLED') return await interaction.followUp({ content: '💡 這張表已經結算過了，沒有重複結算。', flags: MessageFlags.Ephemeral });
          if (e.message === 'GONE') return await interaction.followUp({ content: '❌ 這張排班表已經不存在了。', flags: MessageFlags.Ephemeral });
          console.error('結算寫入失敗:', e);
          return await interaction.followUp({ content: '❌ 結算沒有成功，這次沒有更動任何內容，請再按一次。', flags: MessageFlags.Ephemeral });
        }
        return await rotPostSettlement(interaction, rotId, { ...live, isClosed: true, settled: true, shareProfit: share }, share);
      }

      if (customId.startsWith('rot_refresh_') || customId.startsWith('rot_close_')) {
        await interaction.deferUpdate();
        const closing = customId.startsWith('rot_close_');
        const rotId = customId.replace(closing ? 'rot_close_' : 'rot_refresh_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) {
          return await interaction.followUp({ content: '❌ 這張排班表已經不存在了。', flags: MessageFlags.Ephemeral });
        }
        let rot = doc.data();

        if (closing) {
          const canClose = rot.creatorId === interaction.user.id
            || isSuperAdmin(interaction.user.id, interaction.memberPermissions);
          if (!canClose) {
            return await interaction.followUp({ content: '❌ 只有開表的人或管理員可以結束排班。', flags: MessageFlags.Ephemeral });
          }
          await ref.update({ isClosed: true });
          rot = { ...rot, isClosed: true };
        }
        // 「🔄 即時更新」讀的是資料庫最新資料，一定要寫回快取，
        // 不然錯誤訊息叫人按它之後再試，結果快取還是舊的，按了等於沒按
        cacheRot(rotId, rot);

        await interaction.editReply({
          embeds: [buildRotationEmbed(rot)],
          components: buildRotationComponents(rotId, rot)
        });
        return await interaction.followUp({
          content: closing ? '🚪 排班已結束，表格保留在頻道上。' : `🔄 已重新讀取（${tpeClock()}）`,
          flags: MessageFlags.Ephemeral
        });
      }

      // ── 🔄 即時更新：一律強制重讀資料庫，不吃任何快取 ──
      // 🪪 我的名片（公開面板用）。跟 refresh_card 的差別是這裡開新的私密回覆，
      // 不會去動按鈕所在的那則公開訊息。
      if (customId === 'panel_my_card') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await fetchProfile(interaction.user.id);
        if (!r.ok) return await interaction.editReply(DB_SLOW_MSG);
        if (!r.exists || !r.data.mainIgn) {
          return await interaction.editReply('📜 你還沒有名冊資料，先按上面的「📝 報到 / 更新名冊」建檔吧。');
        }
        return await interaction.editReply(buildMyCardPayload(r.data));
      }

      if (customId === 'refresh_card') {
        await interaction.deferUpdate();
        const r = await fetchProfile(interaction.user.id);
        if (!r.ok) return await interaction.followUp({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        if (!r.exists) return await interaction.followUp({ content: '📜 您還沒有名冊資料，請先完成報到。', flags: MessageFlags.Ephemeral });
        await interaction.editReply(buildMyCardPayload(r.data));
        return await interaction.followUp({ content: `🔄 已重新讀取（${tpeClock()}）`, flags: MessageFlags.Ephemeral });
      }

      if (customId.startsWith('party_refresh_')) {
        await interaction.deferUpdate();
        const pId = customId.replace('party_refresh_', '');
        const doc = await db.collection('party_trainings').doc(pId).get().catch(() => null);
        if (!doc?.exists) return await interaction.followUp({ content: '❌ 這個團已經不存在了。', flags: MessageFlags.Ephemeral });
        const pData = doc.data();
        const isFull = (pData.members || []).length >= pData.maxCount;
        await interaction.editReply({ embeds: [createPartyEmbed(pData)], components: createPartyComponents(pId, pData.isClosed, isFull) });
        return await interaction.followUp({ content: `🔄 已重新讀取（${tpeClock()}）`, flags: MessageFlags.Ephemeral });
      }

      if (customId.startsWith('bet_refresh_')) {
        await interaction.deferUpdate();
        const bId = customId.replace('bet_refresh_', '');
        const doc = await db.collection('active_bets').doc(bId).get().catch(() => null);
        if (!doc?.exists) return await interaction.followUp({ content: '❌ 這個賭局已經不存在了。', flags: MessageFlags.Ephemeral });
        const d = doc.data();
        await interaction.editReply({ embeds: [createMultiBetEmbed(d)], components: createMultiBetComponents(bId, d.options, d.isSettled) });
        return await interaction.followUp({ content: `🔄 已重新讀取（${tpeClock()}）`, flags: MessageFlags.Ephemeral });
      }

      if (customId.startsWith('map_refresh_')) {
        await interaction.deferUpdate();
        const mapId = customId.replace('map_refresh_', '');
        const doc = await db.collection('map_shares').doc(mapId).get().catch(() => null);
        if (!doc?.exists) return await interaction.followUp({ content: '❌ 這則放圖已經不存在了。', flags: MessageFlags.Ephemeral });
        const mapData = doc.data();
        await interaction.editReply({ embeds: [createMapEmbed(mapData)], components: createMapComponents(mapId, mapData) });
        return await interaction.followUp({ content: `🔄 已重新讀取（${tpeClock()}）`, flags: MessageFlags.Ephemeral });
      }

      // 突襲王進度：誰按誰看自己的，廣播上的按鈕也走同一條路
      if (customId === 'card_btn_raid' || customId === 'btn_raid_self' || customId === 'refresh_raid') {
        if (customId === 'refresh_raid') await interaction.deferUpdate();
        else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await fetchProfile(interaction.user.id);   // 不吃快取，強制重讀
        if (!r.ok) return await interaction.editReply(DB_SLOW_MSG);
        const profile = r.data;
        if (!profile.mainIgn && !(profile.subs || []).length) {
          return await interaction.editReply('📜 您還沒有名冊資料，請先用 \`/名冊\` 完成報到！');
        }
        return await interaction.editReply(await raidPanel(interaction, profile));
      }

      if (customId === 'raid_btn_update') {
        const r = await fetchProfileFast(interaction.user.id);
        if (!r.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const profile = r.data;
        if (!getRaidState(profile).length) {
          return interaction.reply({ content: '❌ 名冊裡沒有角色，無法更新。', flags: MessageFlags.Ephemeral });
        }
        return await interaction.showModal(buildRaidModal(interaction.user.id, profile));
      }

      if (customId === 'raid_btn_reset') {
        await interaction.deferUpdate();
        const profile = await fetchUserDocSafe(interaction.user.id);
        const rows = getRaidState(profile);
        if (!rows.length) {
          return await interaction.followUp({ content: '❌ 名冊裡沒有角色。', flags: MessageFlags.Ephemeral });
        }
        rows.forEach(c => { c.used = 0; });
        await saveRaidState(interaction.user.id, rows);
        const merged = { ...profile, raid: { weekKey: raidWeekKey(), chars: raidCharsMap(rows) } };
        return await interaction.editReply(await raidPanel(interaction, merged));
      }

      if (customId === 'raid_btn_admin_all') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return await interaction.editReply(await buildRaidAdminOverview());
      }

      // 成員名冊（從名片面板點進來，公開發到頻道讓大家都看得到）
      if (customId === 'card_btn_roster') {
        // 預設私密。要給大家看就按面板上的 📤 分享面板。
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const embed = await generateJobEmbed('ALL_JOBS_LIST');
        const components = [buildJobQueryMenu()];
        components.push(new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('share_roster').setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
        ));
        return await interaction.editReply({ embeds: [embed], components });
      }

      // 成員自助切換退休狀態
      if (customId === 'card_btn_retire') {
        await interaction.deferUpdate();
        const prof = await fetchUserDocSafe(interaction.user.id);
        if (!prof.mainIgn) {
          return await interaction.followUp({ content: '❌ 您尚未建立名冊資料。', flags: MessageFlags.Ephemeral });
        }
        const nowRetired = !prof.isRetired;
        await db.collection('member_profiles').doc(interaction.user.id).set(
          { userId: interaction.user.id, isRetired: nowRetired }, { merge: true }
        );
        invalidateProfile(interaction.user.id);
        const merged = { ...prof, isRetired: nowRetired };
        await syncMemberRoles(interaction.guild, interaction.user.id, merged);
        await interaction.editReply(buildMyCardPayload(merged));
        return await interaction.followUp({
          content: nowRetired
            ? '🚪 已幫你加上 **退休** 身分組。原本的職業身分組與名冊紀錄都保留著，名冊上會標示「已退休」，之後就不會有人約你打王了。'
            : '🔄 歡迎回鍋！退休身分組已移除，其他身分組本來就沒動過。',
          flags: MessageFlags.Ephemeral
        });
      }

      // ✏️ 改角色名：只改名字，職業與等級原封不動。
      // 以前只能「刪掉再新增」，職業等級要重打一次，楓之谷改名卡又不便宜。
      if (customId === 'card_btn_rename_char' || customId === 'admin_panel_rename') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const isAdminPath = customId === 'admin_panel_rename';
        if (isAdminPath && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 僅超級管理員可使用！');
        }
        const targetUid = isAdminPath
          ? (userChoiceMap.get(`admin_panel_target_${interaction.user.id}`) || interaction.user.id)
          : interaction.user.id;

        const r = await fetchProfile(targetUid);
        if (!r.ok) return interaction.editReply(DB_SLOW_MSG);
        const row = buildRenamePickRow(targetUid, r.data);
        if (!row) return interaction.editReply('💡 名冊裡還沒有角色可以改名，請先完成報到。');
        return await interaction.editReply({
          content: isAdminPath
            ? `✏️ **代改角色名**：要改 <@${targetUid}> 的哪一隻？\n*只會改名字，職業與等級不動。*`
            : '✏️ **改角色名**：要改哪一隻？\n*只會改名字，職業與等級不動。*',
          components: [row]
        });
      }

      if (customId === 'card_btn_delete_char') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const profile = await fetchUserDocSafe(interaction.user.id);
        const chars = (profile.subs || []).map((s, i) => ({ ign: s.ign, job: s.job, lv: s.level, idx: i }));

        if (!chars.length) return interaction.editReply('💡 您目前沒有可刪除的分身角色！');

        userChoiceMap.set(`target_del_user_${interaction.user.id}`, interaction.user.id);
        const selectOptions = chars.slice(0, 25).map(c =>
          new StringSelectMenuOptionBuilder().setLabel(`🗑️ 刪除：${c.ign} (${c.job} Lv.${c.lv})`.substring(0, 100)).setValue(`del_char_${interaction.user.id}_${c.idx}_${c.ign}`)
        );
        const row = new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder().setCustomId('select_char_to_delete').setPlaceholder('⚠️ 請選擇欲刪除的分身角色').addOptions(selectOptions)
        );
        return await interaction.editReply({ content: '👉 **請選擇要從名冊中刪除的分身角色：**', components: [row] });
      }

      if (customId.startsWith('btn_confirm_delete_profile_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 僅超級管理員可使用！');
        }
        const targetUid = customId.replace('btn_confirm_delete_profile_', '');
        const profile = await fetchUserDocSafe(targetUid);
        const mainIgn = profile.mainIgn || '(未知)';
        const subCount = (profile.subs || []).length;

        await db.collection('member_profiles').doc(targetUid).delete();
        invalidateProfile(targetUid);
        const stillHere = await clearMemberRoles(interaction.guild, targetUid);

        return await interaction.editReply(
          `🗑️ 已刪除 <@${targetUid}> 的整筆名冊（本尊【**${mainIgn}**】＋ ${subCount} 隻分身）。\n`
          + (stillHere ? '本人還在群內，身分組已清空並標為未認證。' : '本人已不在群內，只清掉資料庫紀錄。')
        );
      }

      if (customId.startsWith('btn_confirm_delete_char_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const parts = customId.split('_');
        const targetUid = parts[4];
        const charIdx = parseInt(parts[5]);
        const ign = parts.slice(6).join('_');
        const profile = await fetchUserDocSafe(targetUid);

        let newSubs = (profile.subs || []);
        if (!isNaN(charIdx) && newSubs[charIdx] && newSubs[charIdx].ign.toLowerCase() === ign.toLowerCase()) {
          newSubs.splice(charIdx, 1);
        } else {
          newSubs = newSubs.filter(s => s.ign.toLowerCase() !== ign.toLowerCase());
        }

        await db.collection('member_profiles').doc(targetUid).update({ subs: newSubs });
        invalidateProfile(targetUid);

        await syncMemberRoles(interaction.guild, targetUid, { ...profile, subs: newSubs });
        return await interaction.editReply(`🗑️ 角色【**${ign}**】已成功自名冊與資料庫中徹底刪除，無效身分組已同步清理！`);
      }

      // 【修復】放圖：我要圖 (預約)
      if (customId.startsWith('map_take_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mapId = customId.replace('map_take_', '');
        const mapDoc = await db.collection('map_shares').doc(mapId).get();
        if (!mapDoc.exists) return interaction.editReply('❌ 放圖資訊已失效。');
        const mapData = mapDoc.data();

        if (mapData.isFinished) return interaction.editReply('✅ 此地圖已完成交接囉！');
        if (mapData.creatorId === interaction.user.id) return interaction.editReply('💡 這是您自己放的圖，不需要預約！');
        if (mapData.takerId && mapData.takerId !== interaction.user.id) {
          return interaction.editReply(`⚠️ 已被 <@${mapData.takerId}> 搶先預約了，晚一步！`);
        }

        await db.collection('map_shares').doc(mapId).update({ takerId: interaction.user.id });
        await refreshMapMessage(mapId, { ...mapData, takerId: interaction.user.id }, interaction);

        const owner = await client.users.fetch(mapData.creatorId).catch(() => null);
        let told = null;
        if (owner) {
          const prev = await fetchUserDocSafe(interaction.user.id);
          const who = prev.nickname || prev.mainIgn || interaction.user.displayName;
          told = await owner.send(`🔔 **【放圖預約通知】** 冒險家 <@${interaction.user.id}>（\`${who}\`）預約了您在 **${mapData.mapName} 第 ${mapData.channelNum} 頻道** 的圖，離開前請記得交接！`).catch(() => null);
        }
        return await interaction.editReply(`✋ 已成功預約【**${mapData.mapName}** 第 ${mapData.channelNum} 頻道】${told ? '，放圖者已收到私訊通知！' : `！\n⚠️ 私訊沒送到放圖者 <@${mapData.creatorId}>（可能關閉了私訊），請自己說一聲。`}`);
      }

      // 【修復】放圖：已交接完成
      if (customId.startsWith('map_done_')) {
        const mapId = customId.replace('map_done_', '');
        const mapDoc = await db.collection('map_shares').doc(mapId).get();
        if (!mapDoc.exists) return interaction.reply({ content: '❌ 放圖資訊已失效。', flags: MessageFlags.Ephemeral });
        const mapData = mapDoc.data();

        if (mapData.creatorId !== interaction.user.id && mapData.takerId !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 只有放圖者、預約者或管理員可標記交接完成！', flags: MessageFlags.Ephemeral });
        }

        const modal = new ModalBuilder().setCustomId(`modal_map_done_${mapId}`).setTitle('交接完成 - 補充說明');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('map_done_note').setLabel('交接備註 (選填)').setPlaceholder('例如：已順利交接、對方沒出現').setStyle(TextInputStyle.Short).setRequired(false)
          )
        );
        return await interaction.showModal(modal);
      }

      // 【修復】管理員代管控制台：四個操作按鈕
      if (customId === 'admin_panel_add' || customId === 'admin_panel_lvl' || customId === 'admin_panel_del' || customId === 'admin_panel_retire') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        const targetUid = userChoiceMap.get(`admin_panel_target_${interaction.user.id}`);
        if (!targetUid) return interaction.reply({ content: '❌ 操作已逾時，請重新執行 `/管理員功能 模式:代管控制台`。', flags: MessageFlags.Ephemeral });

        if (customId === 'admin_panel_add') {
          userChoiceMap.set(`target_add_user_${interaction.user.id}`, targetUid);
          return await interaction.showModal(buildAddCharModal(targetUid));
        }

        if (customId === 'admin_panel_lvl') {
          const r = await fetchProfileFast(targetUid);
          if (!r.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
          const prof = r.data;
          if (!prof.mainIgn && !(prof.subs || []).length) {
            return interaction.reply({ content: `❌ 成員 <@${targetUid}> 尚未登記任何角色！`, flags: MessageFlags.Ephemeral });
          }
          return await interaction.showModal(buildBatchLevelModal(targetUid, prof));
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (customId === 'admin_panel_retire') {
          const profile = await fetchUserDocSafe(targetUid);
          const nowRetired = !profile.isRetired;
          await db.collection('member_profiles').doc(targetUid).set({ userId: targetUid, isRetired: nowRetired }, { merge: true });
          invalidateProfile(targetUid);
          await syncMemberRoles(interaction.guild, targetUid, { ...profile, isRetired: nowRetired });
          return await interaction.editReply(nowRetired
            ? `🚪 已幫 <@${targetUid}> 加上【退休】身分組。原本的職業身分組與名冊紀錄都保留著，名冊上只會多標示「已退休」。`
            : `🔄 已解除 <@${targetUid}> 的退休標記，其他身分組本來就沒動過。`);
        }

        const row = await buildCharSelectRowForUser(targetUid, interaction.user.id);
        if (!row) return await interaction.editReply(`❌ 成員 <@${targetUid}> 沒有可刪除的分身角色！`);
        return await interaction.editReply({
          content: `👉 **【代刪角色】請選擇 <@${targetUid}> 要刪除的分身：**`,
          components: [row]
        });
      }

      if (customId.startsWith('map_cancel_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mapId = customId.replace('map_cancel_', '');
        const mapDoc = await db.collection('map_shares').doc(mapId).get();
        if (!mapDoc.exists) return interaction.editReply('❌ 放圖資訊已失效。');
        const mapData = mapDoc.data();

        if (mapData.takerId !== interaction.user.id && mapData.creatorId !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 您無權取消此預約！');
        }
        if (!mapData.takerId) return interaction.editReply('💡 目前沒有人預約，不用取消。');
        await db.collection('map_shares').doc(mapId).update({ takerId: null });
        await refreshMapMessage(mapId, { ...mapData, takerId: null }, interaction);
        return await interaction.editReply('✅ 已成功取消預約！');
      }
    }

    // ----------------------------------------
    // [C] 下拉選單處理
    // ----------------------------------------
    if (interaction.isStringSelectMenu() || interaction.isUserSelectMenu()) {
      const customId = interaction.customId;

      // 📢 自動廣播：選一個來管理
      if (customId === 'bc_pick') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferUpdate();
        return await interaction.editReply(bcDetailPayload(interaction.values[0]));
      }

      if (customId === 'rs_pick' || customId === 'rs_del') return await rsHandleSelect(interaction);

      // 快速登記：選到哪隻就幫那隻加次數，加完直接刷新同一個面板
      if (customId === 'raid_sel_plus7') {
        await interaction.deferUpdate();
        await flushDefer();   // 金額／次數會累加：先真的確認互動，部署重疊時另一個實例會在這裡停下
        const step = RAID_FREE_CAP;
        const profile = await fetchUserDocSafe(interaction.user.id);
        const rows = getRaidState(profile);
        const target = rows.find(c => c.ign === interaction.values[0]);
        if (!target) {
          return await interaction.followUp({ content: '❌ 這隻角色已經不在名冊裡了，請重新開啟面板。', flags: MessageFlags.Ephemeral });
        }
        const from = target.used;
        target.used = Math.min(target.used + step, target.cap);   // 加到上限就停住
        if (target.used === from) {
          return await interaction.followUp({ content: `💡 **${target.ign}** 本週已經打滿 ${target.cap} 次了。`, flags: MessageFlags.Ephemeral });
        }
        await saveRaidState(interaction.user.id, rows);
        const merged = { ...profile, raid: { weekKey: raidWeekKey(), chars: raidCharsMap(rows) } };
        await interaction.editReply(await raidPanel(interaction, merged));
        return await interaction.followUp({
          content: `⚔️ **${target.ign}** 記上了：\`${from} ➔ ${target.used} / ${target.cap} 次\``
            + (target.used >= target.cap ? '　✅ 這隻打滿了！' : `　還差 ${target.cap - target.used} 次`),
          flags: MessageFlags.Ephemeral
        });
      }

      // 換收款人（催收對帳，不經手錢）
      if (customId.startsWith('rot_collector_user_')) {
        await interaction.deferUpdate();
        const rotId = customId.replace('rot_collector_user_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply({ content: '❌ 這張排班表已經不存在了。', components: [] });
        const rot = doc.data();
        if (interaction.user.id !== rot.creatorId && !rotIsMoneyRole(rot, interaction.user.id)
          && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return await interaction.editReply({ content: '❌ 只有開表的人、墊付人、現任收款人或管理員可以換。', components: [] });
        }
        const collectorId = interaction.values[0];
        const before = rotCollectorId(rot);
        if (collectorId === before) return await interaction.editReply({ content: '💡 本來就是這個人，沒有變動。', components: [] });

        await ref.update({ collectorId });
        const merged = { ...rot, collectorId };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);
        try {
          const ch = interaction.channel;
          if (ch?.isTextBased()) {
            await ch.send(`🧾 **【收款人變更】${rot.mapName}**　<@${before}> ➔ <@${collectorId}>\n`
              + `<@${collectorId}> 負責催收與對帳；錢還是直接匯給墊付人 <@${rotPayerId(merged)}>。`);
          }
        } catch { /* 沒發言權限就算了 */ }
        return await interaction.editReply({
          content: `✅ 收款人已改成 <@${collectorId}>（催收對帳，不經手錢），並公告到頻道。`,
          components: []
        });
      }

      // 換墊付人（出錢買圖、結算時收錢的人）
      if (customId.startsWith('rot_payer_user_')) {
        await interaction.deferUpdate();
        const rotId = customId.replace('rot_payer_user_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply({ content: '❌ 這張排班表已經不存在了。', components: [] });
        const rot = doc.data();
        if (interaction.user.id !== rot.creatorId && !rotIsMoneyRole(rot, interaction.user.id)
          && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return await interaction.editReply({ content: '❌ 只有開表的人、現任墊付人、收款人或管理員可以換。', components: [] });
        }
        const payerId = interaction.values[0];
        const before = rotPayerId(rot);
        if (payerId === before) return await interaction.editReply({ content: '💡 本來就是這個人，沒有變動。', components: [] });

        await ref.update({ payerId });
        const merged = { ...rot, payerId };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);
        try {
          const ch = interaction.channel;
          if (ch?.isTextBased()) {
            await ch.send(`💰 **【墊付人變更】${rot.mapName}**　<@${before}> ➔ <@${payerId}>\n`
              + `<@${payerId}> 出錢買圖，結算時大家把錢**匯給他**。`);
          }
        } catch { /* 沒發言權限就算了 */ }
        return await interaction.editReply({ content: `✅ 墊付人已改成 <@${payerId}>（結算時大家匯給他），並公告到頻道。`, components: [] });
      }

      // 外援第二步：記下時段後跳表單問角色名。
      // showModal 前不能 defer，也來不及讀資料庫，所以這裡只做字串處理。
      if (customId.startsWith('rot_sosslot_')) {
        const rotId = customId.replace('rot_sosslot_', '');
        const idxs = [...new Set((interaction.values || []).map(v => parseInt(v, 10)).filter(Number.isFinite))]
          .sort((a, b) => a - b);
        if (!idxs.length) {
          return interaction.reply({ content: '❌ 沒有有效的時段。', flags: MessageFlags.Ephemeral });
        }
        rotPendSet(rotId, interaction.user.id, 'sos', idxs);
        const modal = new ModalBuilder().setCustomId(`modal_rot_sosmulti_${rotId}`).setTitle('外援顧圖登記');
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('sos_ign').setLabel(`顧圖用的角色名（共 ${idxs.length} 段）`.slice(0, 45))
              .setPlaceholder('打哪隻就填哪隻，這些時段不會跟你收錢')
              .setStyle(TextInputStyle.Short).setRequired(true)
          )
        );
        return await interaction.showModal(modal);
      }

      // 代登記第三步：記下選了哪些時段，再問這批算成員還是外援
      if (customId.startsWith('rot_proxyslot_')) {
        await interaction.deferUpdate();
        const { rotId, targetUid } = rotSplitIdUid(customId, 'rot_proxyslot_');
        const rot = await fetchRotFast(rotId);
        if (!rot) return await interaction.editReply({ content: '❌ 讀不到這張排班表。', components: [] });
        if (!rotCanProxy(rot, interaction)) {
          return await interaction.editReply({ content: '❌ 你沒有代登記的權限。', components: [] });
        }
        const idxs = rotParseIdxList(interaction.values, rot);
        if (!idxs.length) {
          return await interaction.editReply({ content: '❌ 沒有有效的時段。', components: [] });
        }
        rotPendSet(rotId, interaction.user.id, targetUid, idxs);
        const curIdx = rotCurrentIndex(rot);
        const backCount = idxs.filter(i => i < curIdx).length;
        return await interaction.editReply({
          content: `👥 要幫 <@${targetUid}> 登記 **${idxs.length} 段**：${rotSlotRangeLabel(rot, idxs)}`
            + (backCount ? `\n⏪ 其中 ${backCount} 段是補登已經打完的時間。` : '')
            + '\n\n**這批算誰的？**\n‧ 成員 → 照原本的規則分攤買圖錢\n‧ 外援 → 來幫忙顧圖，**完全不收費**（會再問角色名）',
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`rot_pxgo_${rotId}_${targetUid}`).setLabel('✅ 以成員登記（要分攤）').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(`rot_pxsos_${rotId}_${targetUid}`).setLabel('🆘 以外援登記（不分攤）').setStyle(ButtonStyle.Success)
          )]
        });
      }

      // 代登記第二步：選完人之後列出可登記的時段
      if (customId.startsWith('rot_proxy_user_')) {
        await interaction.deferUpdate();
        const rotId = customId.replace('rot_proxy_user_', '');
        const rot = await fetchRotFast(rotId);
        if (!rot) return await interaction.followUp({ content: '❌ 讀不到這張排班表。', flags: MessageFlags.Ephemeral });
        if (!rotCanProxy(rot, interaction)) {
          return await interaction.followUp({ content: '❌ 你沒有代登記的權限。', flags: MessageFlags.Ephemeral });
        }
        const targetUid = interaction.values[0];
        // 連已經過去的時段也列出來，才能補登「打完但忘了按」的班（分頁挑，見 rotPickerPayload）
        return await interaction.editReply(rotPickerPayload(rot, rotId, 'x', interaction.user.id, targetUid, null));
      }

      // 分頁選單切換時間範圍（自己接／取消／外援／代登記共用）
      if (customId.startsWith('rot_pg_')) {
        await interaction.deferUpdate();
        const rest = customId.replace('rot_pg_', '');
        const mode = rest.charAt(0);
        let rotId = rest.slice(2), targetUid = null;
        if (mode === 'x') {
          const cut = rotId.lastIndexOf('_');
          targetUid = rotId.slice(cut + 1);
          rotId = rotId.slice(0, cut);
        }
        if (!['t', 'd', 's', 'x'].includes(mode)) {
          return await interaction.editReply({ content: '❌ 這個選單已失效，請重新按一次。', components: [] });
        }
        const doc = await db.collection('map_rotations').doc(rotId).get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply({ content: '❌ 這張排班表已經不存在了。', components: [] });
        const rot = doc.data();
        if (mode === 'x' && !rotCanProxy(rot, interaction)) {
          return await interaction.editReply({ content: '❌ 你沒有代登記的權限。', components: [] });
        }
        const canForce = rot.creatorId === interaction.user.id
          || isSuperAdmin(interaction.user.id, interaction.memberPermissions);
        const page = parseInt(interaction.values[0], 10);
        return await interaction.editReply(
          rotPickerPayload(rot, rotId, mode, interaction.user.id, targetUid, Number.isFinite(page) ? page : null, canForce)
        );
      }

      // 分頁挑完時段：自己接（用自己的名冊角色，付費成員）
      if (customId.startsWith('rot_ps_t_')) {
        await interaction.deferUpdate();
        const rotId = customId.replace('rot_ps_t_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply({ content: '❌ 這張排班表已經不存在了。', components: [] });
        const rot = doc.data();
        if (rot.isClosed) return await interaction.editReply({ content: '🚪 這張排班表已經結束了。', components: [] });

        const idxs = rotParseIdxList(interaction.values, rot);
        if (!idxs.length) return await interaction.editReply({ content: '❌ 沒有有效的時段。', components: [] });

        const prof = (await fetchProfile(interaction.user.id)).data;
        const ign = prof.mainIgn || interaction.member?.displayName || interaction.user.username;
        const colors = rotAssignColor(rot, interaction.user.id);
        const curIdx = rotCurrentIndex(rot);
        const at = Date.now();

        let res;
        try {
          res = await rotClaimSlots(ref, idxs, () => ({ userId: interaction.user.id, ign, at }),
            { [`colors.${interaction.user.id}`]: colors[interaction.user.id] });
        } catch (e) {
          const msg = ROT_CLAIM_ERRORS[e.message];
          if (!msg) console.error('認領時段交易失敗:', e.message);
          return await interaction.editReply({ content: msg || '⏳ 這次沒寫進去（可能同時有人在搶），請再按一次。', components: [] });
        }

        const merged = { ...rot, slots: res.slots, colors };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);

        let note;
        if (res.written.length) {
          const ahead = res.written.filter(i => i >= curIdx).length;
          const back = res.written.length - ahead;
          note = `✅ 已登記 ${res.written.length} 段：${rotSlotRangeLabel(rot, res.written)}`
            + (ahead ? `\n⏰ 其中 ${ahead} 段還沒到，到點機器人會 tag 你。` : '')
            + (back ? `\n⏪ 其中 ${back} 段是補登已經打完的時間。` : '')
            + '\n要反悔的話按面板上的「❌ 取消時段」。';
        } else {
          note = '😅 一段都沒寫進去。';
        }
        if (res.skipped.length) note += '\n' + rotSkipReport(rot, res.skipped);
        return await interaction.editReply({ content: note.slice(0, 1900), components: [] });
      }

      // 分頁挑完時段：取消
      if (customId.startsWith('rot_ps_d_')) {
        await interaction.deferUpdate();
        const rotId = customId.replace('rot_ps_d_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return await interaction.editReply({ content: '❌ 這張排班表已經不存在了。', components: [] });
        const rot = doc.data();
        const idxs = rotParseIdxList(interaction.values, rot);
        if (!idxs.length) return await interaction.editReply({ content: '❌ 沒有有效的時段。', components: [] });
        const canForce = rot.creatorId === interaction.user.id
          || isSuperAdmin(interaction.user.id, interaction.memberPermissions);

        let res;
        try {
          res = await rotDropSlots(ref, idxs, interaction.user.id, canForce);
        } catch (e) {
          if (e.message !== 'GONE' && e.message !== 'CLOSED') console.error('退班交易失敗:', e.message);
          return await interaction.editReply({
            content: e.message === 'GONE' ? '❌ 這張排班表已經不存在了。'
              : e.message === 'CLOSED' ? '🚪 這張排班表已經結束或結算了，不能再退班。'
              : '⏳ 這次沒寫進去，請再試一次。',
            components: []
          });
        }

        const merged = { ...rot, slots: res.slots };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);

        let note;
        if (res.written.length) {
          const forced = res.detail.filter(d => !d.isOwner);
          note = `🗑️ 已退掉 ${res.written.length} 段：${rotSlotRangeLabel(rot, res.written)}`;
          const kept = res.detail.filter(d => d.remain.length);
          if (kept.length) {
            note += '\n🤝 這幾段還有別人在：' + kept
              .map(d => `${rotSlotLabel(rot, d.idx)} → ${d.remain.map(u => `<@${u.userId}>`).join('、')}`)
              .join('；');
          }
          if (forced.length) {
            note += '\n👮 代為取消：' + forced
              .map(d => `${rotSlotLabel(rot, d.idx)}（原本是 ${d.occupants.map(u => `<@${u.userId}>`).join('、')}）`)
              .join('；');
          }
        } else {
          note = '😅 一段都沒退掉。';
        }
        if (res.skipped.length) note += '\n' + rotSkipReport(rot, res.skipped);
        return await interaction.editReply({ content: note.slice(0, 1900), components: [] });
      }

      // 管理員從全體總覽挑一個人看明細（唯讀，不給操作鈕免得改到別人的）
      if (customId === 'admin_raid_pick_user') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const targetUid = interaction.values[0];
        const profile = await fetchUserDocSafe(targetUid);
        if (!profile.mainIgn && !(profile.subs || []).length) {
          return await interaction.editReply(`📜 <@${targetUid}> 還沒有名冊資料。`);
        }
        return await interaction.editReply({
          content: `👥 <@${targetUid}> 的本週突襲進度：`,
          ...buildRaidPayload(profile, profile.nickname || profile.mainIgn, { readonly: true })
        });
      }

      // 1. 從揪團清單調出面板
      if (customId === 'select_view_party_panel') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = interaction.values[0].replace('view_party_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 該揪團已結束或不存在。');
        const pData = doc.data();

        const isFull = (pData.members || []).length >= pData.maxCount;

        return await interaction.editReply({
          embeds: [createPartyEmbed(pData)],
          components: createPartyComponents(pId, pData.isClosed, isFull)
        });
      }

      // 2. 隊員選好要設定哪一隻角色
      if (customId.startsWith('party_buff_char_')) {
        return await interaction.update(partyBuffPickPayload(interaction.user.id, customId.replace('party_buff_char_', ''), interaction.values[0]));
      }

      // 2. 隊員複選隊伍 Buff
      if (customId.startsWith('party_member_buff_multiselect_')) {
        const pId = customId.replace('party_member_buff_multiselect_', '');
        const selectedBuffs = interaction.values;

        userChoiceMap.set(`temp_selected_buffs_${interaction.user.id}`, selectedBuffs);

        const modal = new ModalBuilder()
          .setCustomId(`modal_party_member_buff_levels_${pId}`)
          .setTitle('設定已選 Buff 技能等級');

        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('input_buff_levels')
              .setLabel(`已選技能：${selectedBuffs.join('、')}`)
              .setValue(selectedBuffs.map(b => `${b}滿`).join('、'))
              .setPlaceholder('範例：眼滿、火滿、速20、祈禱滿')
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
          )
        );
        return await interaction.showModal(modal);
      }

      // 4. 報到精靈職業與擁有者
      if (customId === 'wiz_select_job') {
        const session = wizardSessionMap.get(interaction.user.id);
        if (!session) return interaction.reply({ content: wizLostMsg(interaction.user.id), flags: MessageFlags.Ephemeral });
        const selectedJob = interaction.values[0];
        if (session.step === 'MAIN') session.main.job = selectedJob;
        else if (session.currentSub) session.currentSub.job = selectedJob;
        return await interaction.update(buildWizardConfigCard(interaction.user.id));
      }

      // 7-A. 隊長加人 步驟 2：列出該成員名下所有角色，讓隊長挑要上哪幾隻
      if (customId.startsWith('party_pick_user_')) {
        await interaction.deferUpdate();
        const pId = customId.replace('party_pick_user_', '');
        const uid = interaction.values[0];
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply({ content: '❌ 揪團不存在。', components: [] });
        const pData = doc.data();
        if (!isPartyLeader(pData, interaction)) {
          return interaction.editReply({ content: '❌ 只有隊長或管理員可以直接加人！', components: [] });
        }
        if (pData.isClosed) return interaction.editReply({ content: '🔒 此揪團已關閉招募！', components: [] });

        const prof = await fetchUserDocSafe(uid);
        const chars = listCharacters(prof);
        if (!chars.length) {
          return interaction.editReply({
            content: `❌ <@${uid}> 名冊裡還沒有任何角色，請先請他用 \`/名冊\` 完成報到，才能被加進隊伍。`,
            components: []
          });
        }

        const joined = new Set((pData.members || [])
          .filter(m => m.userId === uid)
          .map(m => (m.ign || '').toLowerCase()));

        const options = chars.slice(0, 25).map(c =>
          new StringSelectMenuOptionBuilder()
            .setLabel(`${c.isMain ? '👑 本尊' : '⚔️ 分身'}：${c.ign}`.substring(0, 100))
            .setDescription(`${c.job} Lv.${c.level}${joined.has(c.ign.toLowerCase()) ? '　(已在隊上)' : ''}`.substring(0, 100))
            .setValue(c.isMain ? 'main' : `sub_${c.idx}`)
        );

        const row = new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`party_pick_char_${pId}_${uid}`)
            .setPlaceholder('⚔️ 選擇他要上的角色（可複選）')
            .setMinValues(1).setMaxValues(options.length)
            .addOptions(options)
        );
        return await interaction.editReply({
          content: `👉 **【隊長加人 · 第 2 步】<@${uid}> 名下共 ${chars.length} 隻角色，請挑這次要上的：**`,
          components: [row]
        });
      }

      // 7-A2. 隊長加人 步驟 3：把選定的角色加進隊伍
      if (customId.startsWith('party_pick_char_')) {
        await interaction.deferUpdate();
        const rest = customId.replace('party_pick_char_', '');
        const cut = rest.lastIndexOf('_');
        const pId = rest.slice(0, cut);
        const uid = rest.slice(cut + 1);

        // 名冊先讀（慢），再進 transaction 改成員，transaction 內只做快的事
        const profRes = await fetchProfile(uid);
        if (!profRes.ok) return interaction.editReply({ content: DB_SLOW_MSG, components: [] });
        const chars = listCharacters(profRes.data);
        const added = [], dup = [];
        let full = false;

        let tr;
        try {
          tr = await mutatePartyMembers(pId, (members, live) => {
            if (!isPartyLeader(live, interaction)) throw new Error('NOT_LEADER');
            if (live.isClosed) throw new Error('CLOSED');
            added.length = 0; dup.length = 0; full = false;     // transaction 可能重跑，結果要重算
            for (const val of interaction.values) {
              const c = val === 'main'
                ? chars.find(x => x.isMain)
                : chars.find(x => !x.isMain && String(x.idx) === val.replace('sub_', ''));
              if (!c) continue;
              if (members.some(m => m.userId === uid && (m.ign || '').toLowerCase() === c.ign.toLowerCase())) {
                dup.push(c.ign); continue;
              }
              if (members.length >= live.maxCount) { full = true; break; }
              members.push({ userId: uid, ign: c.ign, job: c.job, level: c.level, buffs: {} });
              added.push(c);
            }
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply({ content: '❌ 揪團不存在。', components: [] });
          if (e.message === 'NOT_LEADER') return interaction.editReply({ content: '❌ 只有隊長或管理員可以直接加人！', components: [] });
          if (e.message === 'CLOSED') return interaction.editReply({ content: '🔒 此揪團已關閉招募！', components: [] });
          console.error('隊長加人失敗:', e);
          return interaction.editReply({ content: '❌ 加人失敗，這次沒有更動任何隊員，請再試一次。', components: [] });
        }
        const pData = tr.live;
        const members = pData.members;
        await refreshPartyMessage(pId, pData, members.length >= pData.maxCount, interaction);

        let told = null;
        if (added.length) {
          const u = await client.users.fetch(uid).catch(() => null);
          if (u) {
            const list = added.map(c => `\`${c.ign}\`（${c.job} Lv.${c.level}）`).join('、');
            told = await u.send(`📣 **【已被加入隊伍】** 隊長 <@${interaction.user.id}> 把你的 ${list} 加進了 **【${pData.target}】**（${pData.date} ${pData.startTime}），記得準時到！`).catch(() => null);
          }
        }

        let msg = added.length
          ? `✅ 已把 <@${uid}> 的 ${added.map(c => `\`${c.ign}\``).join('、')} 加進隊伍${told ? '（已私訊通知本人）' : '\n⚠️ 私訊沒送到（可能關閉了私訊），請自己說一聲'}`
          : '⚠️ 沒有任何角色被加入。';
        if (dup.length) msg += `\n• 已在隊上，略過：${dup.map(x => '`' + x + '`').join('、')}`;
        if (full) msg += `\n• 隊伍已達上限 ${pData.maxCount} 人，其餘未加入。`;
        msg += `\n\n要再加別人的話，回到面板再按一次「👥 隊長加人」。`;
        return await interaction.editReply({ content: msg, components: [] });
      }

      // 7-B. 隊長踢人：執行移除
      if (customId.startsWith('party_kick_sel_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('party_kick_sel_', '');
        const removed = [];
        let tr;
        try {
          tr = await mutatePartyMembers(pId, (members, live) => {
            if (!isPartyLeader(live, interaction)) throw new Error('NOT_LEADER');
            removed.length = 0;                                  // transaction 可能重跑
            for (const v of interaction.values) {
              const sep = v.indexOf('::');
              if (sep < 0) continue;
              const uid = v.slice(0, sep), ign = v.slice(sep + 2).toLowerCase();
              const i = members.findIndex(m => m.userId === uid && (m.ign || '').toLowerCase().substring(0, 100) === ign.substring(0, 100));
              if (i >= 0) removed.push(members.splice(i, 1)[0]);
            }
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 揪團不存在。');
          if (e.message === 'NOT_LEADER') return interaction.editReply('❌ 只有隊長或管理員可以踢人！');
          console.error('踢人失敗:', e);
          return interaction.editReply('❌ 移除失敗，這次沒有更動任何隊員，請再試一次。');
        }
        const pData = tr.live;
        await refreshPartyMessage(pId, pData, pData.members.length >= pData.maxCount, interaction);

        const told = [], missed = [];
        for (const r of removed) {
          if (!r.userId || r.userId === interaction.user.id) continue;
          const u = await client.users.fetch(r.userId).catch(() => null);
          const sent = u && await u.send(`📢 **【已被移出隊伍】** 您的角色【**${r.ign}**】已被隊長 <@${interaction.user.id}> 從 **【${pData.target}】** 移除。若有疑問請直接聯繫隊長。`).catch(() => null);
          (sent ? told : missed).push('`' + r.ign + '`');
        }
        return await interaction.editReply(removed.length
          ? `🚫 已移除 ${removed.length} 位：${removed.map(r => '`' + r.ign + '`').join('、')}`
            + (told.length ? `\n📨 已私訊通知：${told.join('、')}` : '')
            + (missed.length ? `\n⚠️ 私訊沒送到：${missed.join('、')}（可能關閉了私訊），請自己說一聲` : '')
          : '⚠️ 沒有任何隊員被移除。');
      }

      // 8. 揪團退出指定角色
      if (customId === 'select_party_member_to_remove') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const parts = interaction.values[0].split('_');
        const pId = parts[1];
        const charIgn = parts.slice(2).join('_');
        let tr;
        try {
          tr = await mutatePartyMembers(pId, (members) => {
            const keep = members.filter(m => !(m.userId === interaction.user.id && (m.ign || '').toLowerCase() === charIgn.toLowerCase()));
            members.length = 0; members.push(...keep);
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 揪團不存在。');
          console.error('退出揪團失敗:', e);
          return interaction.editReply('❌ 退出失敗，請再試一次。');
        }
        const pData = tr.live;
        await refreshPartyMessage(pId, pData, pData.members.length >= pData.maxCount, interaction);
        return await interaction.editReply(`✅ 成功將角色【**${charIgn}**】從隊伍中退出！`);
      }

      // 9. 賭局下注與結算
      if (customId.startsWith('settle_fin_')) {
        await interaction.deferReply();
        const bId = customId.replace('settle_fin_', '');
        const betRef = db.collection('active_bets').doc(bId);
        let claimed = false;     // 這次有沒有搶到「結算權」；搶到了才負責在失敗時放掉
        try {
          const winIdx = parseInt(interaction.values[0]);

          // 重複結算會再派彩一次。按鈕可能被按兩下、兩個人同時按，或上一次貼報告失敗後重按。
          // 以前是「先讀 isSettled → 貼報告 → 最後才寫 isSettled」，兩次點擊都能通過檢查，報告貼兩份。
          // 現在先在 transaction 裡搶一個「結算中」的租約（settlingAt）：搶到的人才能貼，
          // 另一個人會被擋下。租約同時讓下注與抖內暫停，不會有「錢下了但不在報告裡」的情況。
          let d;
          try {
            d = await db.runTransaction(async (tx) => {
              const snap = await tx.get(betRef);
              if (!snap.exists) throw new Error('GONE');
              const cur = snap.data();
              if (cur.isSettled) throw new Error('SETTLED');
              if (betIsSettling(cur)) throw new Error('SETTLING');
              if (!Number.isFinite(winIdx) || !cur.options?.[winIdx]) throw new Error('BADOPT');
              tx.update(betRef, { settlingAt: Date.now(), settlingBy: interaction.user.id });
              return cur;
            });
            claimed = true;
          } catch (e) {
            if (e.message === 'GONE') return interaction.editReply('❌ 賭局已失效。');
            if (e.message === 'SETTLED') return interaction.editReply('💡 這局已經結算過了，不會重複派彩。要看帳請按面板上的「📋 下注明細」。');
            if (e.message === 'SETTLING') return interaction.editReply('⏳ 這局正在結算中（可能有人剛按過），請稍等幾秒看結果，不會重複派彩。');
            if (e.message === 'BADOPT') return interaction.editReply('❌ 這個選項已經不存在了，請重新按「⚖️ 結算」。');
            throw e;
          }

          let playerPool = 0;
          const winPool = d.options[winIdx].pool || 0;
          d.options.forEach(o => playerPool += (o.pool || 0));
          const totalPool = playerPool + (d.seedMoney || 0);
          const loserPool = totalPool - winPool;

          const balances = {};
          if (d.seedMoney > 0) balances[d.creatorId] = { ign: d.creatorName || '發起人底池', net: -d.seedMoney };

          d.options.forEach(o => {
            Object.entries(o.bets || {}).forEach(([uid, b]) => {
              if (!balances[uid]) balances[uid] = { ign: b.ign, net: 0 };
              balances[uid].net -= b.amount;
            });
          });

          const winnerList = [], loserList = [], donorList = [];
          Object.entries(d.options[winIdx].bets || {}).forEach(([uid, b]) => {
            const share = winPool > 0 ? (b.amount / winPool) * loserPool : 0;
            const profit = Math.floor(share);
            if (!balances[uid]) balances[uid] = { ign: b.ign, net: 0 };
            balances[uid].net += (b.amount + profit);
            winnerList.push({ ign: b.ign, bet: b.amount, gain: profit });
          });

          d.options.forEach((o, idx) => {
            if (idx !== winIdx) {
              Object.entries(o.bets || {}).forEach(([, b]) => loserList.push({ ign: b.ign, bet: b.amount }));
            }
          });

          Object.entries(d.pityDonations || {}).forEach(([, b]) => donorList.push({ ign: b.ign, amount: b.amount }));

          // 沒有「類型」了，改看勝方文字：含「過」且不含「不過」就當作點過
          const winName = d.options[winIdx].name;
          const isBookPassed = winName.includes('過') && !winName.includes('不過');

          // 人一多，ansi 報告很容易撐破 embed 的 4096 字上限，撐破就整個結算丟錯。
          // 寧可截斷也不能讓它爆 —— 完整帳本在「📋 下注明細」。
          const cap = (arr, max) => ({ shown: arr.slice(0, max), rest: Math.max(0, arr.length - max) });
          const W = cap(winnerList, BET_REPORT_ROWS);
          const L = cap(loserList, BET_REPORT_ROWS);
          const DN = cap(donorList, BET_REPORT_ROWS);

          let ansiReport = '```ansi\n';
          ansiReport += '\u001b[1;32m🏆 贏家【哪有賭狗天天輸？How to lose？】\u001b[0m\n';
          if (W.shown.length) {
            W.shown.forEach(w => ansiReport += `\u001b[32m[${codeSafe(w.ign)} _ 下注 ${formatMeso(w.bet)} _ +${formatMeso(w.gain)} 楓幣]\u001b[0m\n`);
            if (W.rest) ansiReport += `\u001b[32m… 還有 ${W.rest} 位，請按「📋 下注明細」\u001b[0m\n`;
          } else {
            ansiReport += '\u001b[32m• 本局無人押中勝方\u001b[0m\n';
          }

          ansiReport += '\n\u001b[1;31m💀 輸家【賭狗賭狗，賭到最後一無所有】\u001b[0m\n';
          if (L.shown.length) {
            L.shown.forEach(l => ansiReport += `\u001b[31m[${codeSafe(l.ign)} _ 下注 ${formatMeso(l.bet)} _ -${formatMeso(l.bet)} 楓幣]\u001b[0m\n`);
            if (L.rest) ansiReport += `\u001b[31m… 還有 ${L.rest} 位，請按「📋 下注明細」\u001b[0m\n`;
          } else {
            ansiReport += '\u001b[31m• 本局無輸家\u001b[0m\n';
          }

          if (DN.shown.length) {
            ansiReport += '\n\u001b[1;36m🩹 慈善家【人間自有真情在】\u001b[0m\n';
            DN.shown.forEach(dn => {
              const quote = isBookPassed ? getRandomBookSuccessQuote() : getRandomPityQuote();
              const payText = isBookPassed ? '(恭喜過書，善款無須支付)' : `-${formatMeso(dn.amount)} 楓幣`;
              ansiReport += `\u001b[36m[${codeSafe(dn.ign)} _ ${quote} _ ${payText}]\u001b[0m\n`;
            });
            if (DN.rest) ansiReport += `\u001b[36m… 還有 ${DN.rest} 位\u001b[0m\n`;
          }
          ansiReport += '```';

          const transfers = calculateMinTransfers(balances);
          const tShown = transfers.slice(0, BET_REPORT_ROWS);
          let tGuide = '🧾 **【最少交易轉帳清單】**\n' + (tShown.length
            ? tShown.map((t, i) => `${i + 1}. ➡️ **${mdSafe(t.from)}** 交易給 **${mdSafe(t.to)}**：\`${formatMeso(t.amount)} 楓幣\``).join('\n')
            : '• 本局無須進行跨玩家轉帳');
          if (transfers.length > tShown.length) tGuide += `\n… 還有 ${transfers.length - tShown.length} 筆，請按「📋 下注明細」自行對帳`;

          let desc = `🏆 **最終獲勝**：**【${mdSafe(winName)}】**\n💰 **公開總彩池**：\`${formatMeso(totalPool)} 楓幣\`\n\n${ansiReport}\n${tGuide}`;
          if (desc.length > 4000) desc = desc.slice(0, 3950) + '\n…（內容過長已截斷，完整帳目請按「📋 下注明細」）';

          const embed = new EmbedBuilder()
            .setColor(0xF1C40F)
            .setTitle(`🎉【競猜結算】${d.title}`.substring(0, 256))
            .setDescription(desc);

          // 先把報告貼出去，成功了才標記已結算。
          // 反過來做的話，報告一出錯就變成「已結算但沒有結果」，面板按鈕也跟著消失，
          // 誰都沒辦法再結算一次 —— 那局就永遠卡在那裡。
          await interaction.editReply({ embeds: [embed] });
          await betRef.update({
            isSettled: true, winIdx, settledAt: Date.now(),
            settlingAt: admin.firestore.FieldValue.delete(), settlingBy: admin.firestore.FieldValue.delete()
          });
          claimed = false;     // 已經正式標記完成，不用再放租約

          if (d.channelId && d.messageId) {
            const ch = await client.channels.fetch(d.channelId).catch(() => null);
            if (ch) {
              const m = await ch.messages.fetch(d.messageId).catch(() => null);
              if (m) await m.edit({
                embeds: [createMultiBetEmbed({ ...d, isSettled: true })],
                components: createMultiBetComponents(bId, d.options, true)
              }).catch(() => {});
            }
          }
          return;
        } catch (e) {
          console.error('賭局結算失敗:', e);
          // 放掉結算租約，讓使用者可以直接再按一次「⚖️ 結算」，不用等租約過期
          if (claimed) {
            await betRef.update({
              settlingAt: admin.firestore.FieldValue.delete(), settlingBy: admin.firestore.FieldValue.delete()
            }).catch(() => {});
          }
          return await interaction.editReply(
            '❌ 結算的時候出錯了，**這局還沒有被標記為已結算**，可以直接再按一次「⚖️ 結算」。\n'
            + `錯誤訊息：\`${String(e?.message || e).substring(0, 300)}\`\n`
            + '如果一直失敗，請按面板上的「📋 下注明細」拿到完整帳本手動派彩。'
          ).catch(() => {});
        }
      }

      // 改名第二步：跳表單填新名字。showModal 前不能 defer，所以用快取讀。
      if (customId === 'select_char_to_rename') {
        const m = String(interaction.values[0] || '').match(/^ren_(\d+)_(-?\d+)$/);
        if (!m) return interaction.reply({ content: '❌ 這個選項已失效，請重新開啟面板。', flags: MessageFlags.Ephemeral });
        const targetUid = m[1];
        const idx = parseInt(m[2], 10);
        if (targetUid !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 你只能改自己的角色名。', flags: MessageFlags.Ephemeral });
        }

        const r = await fetchProfileFast(targetUid);
        if (!r.ok) return interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
        const hit = listCharacters(r.data).find(c => c.idx === idx);
        if (!hit) return interaction.reply({ content: '❌ 找不到這隻角色，請重新開啟面板。', flags: MessageFlags.Ephemeral });

        const modal = new ModalBuilder()
          .setCustomId(`modal_rename_char_${targetUid}_${idx}`)
          .setTitle(`改角色名稱（${hit.isMain ? '本尊' : '分身'}）`.substring(0, 45));
        modal.addComponents(new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('new_ign')
            .setLabel(`新的角色名稱（原本：${hit.ign}）`.substring(0, 45))
            .setValue(hit.ign)
            .setPlaceholder('只改名字，職業與等級不會變')
            .setStyle(TextInputStyle.Short).setRequired(true)
        ));
        return await interaction.showModal(modal);
      }

      // 10. 名片更新等級與刪除
      if (customId === 'select_char_to_delete') {
        const val = interaction.values[0];

        // 本尊沒了分身也留不住，所以刪本尊 = 刪掉整筆名冊，確認視窗要講清楚
        if (val.startsWith('del_main_')) {
          if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
            return interaction.reply({ content: '❌ 僅超級管理員可刪除本尊。', flags: MessageFlags.Ephemeral });
          }
          // Discord ID 是純數字，用正則切比 split('_') 穩 —— 角色名稱常含底線
          const m = val.match(/^del_main_(\d+)_(.*)$/s);
          if (!m) return interaction.reply({ content: '❌ 這個選項已失效，請重新搜尋。', flags: MessageFlags.Ephemeral });
          const uid = m[1];
          const mainIgn = m[2];
          const prof = await fetchUserDocSafe(uid);
          const subCount = (prof.subs || []).length;

          const embedMain = new EmbedBuilder()
            .setColor(0xED4245)
            .setTitle(`⚠️ 這是本尊：【${mainIgn}】`)
            .setDescription(
              `持有人：<@${uid}>\n${PANEL_DIV}\n` +
              `刪除本尊等於**刪掉這個人的整筆名冊**，連同 **${subCount}** 隻分身一起消失：\n` +
              ((prof.subs || []).slice(0, 10).map(s => `‧ ${s.ign}（${s.job} Lv.${s.level}）`).join('\n') || '‧（沒有分身）') +
              (subCount > 10 ? `\n‧ …還有 ${subCount - 10} 隻` : '') +
              '\n\n**這個動作無法復原。** 本人若還在群內，身分組會一併清掉並標成未認證。'
            );
          const rowMain = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`btn_confirm_delete_profile_${uid}`).setLabel('🗑️ 確定刪除整筆名冊').setStyle(ButtonStyle.Danger)
          );
          return await interaction.reply({ embeds: [embedMain], components: [rowMain], flags: MessageFlags.Ephemeral });
        }

        const parts = val.split('_');
        let targetUid = userChoiceMap.get(`target_del_user_${interaction.user.id}`) || interaction.user.id;
        let charIdx = 0;
        let ign = '';

        if (parts.length >= 5) {
          targetUid = parts[2];
          charIdx = parseInt(parts[3]);
          ign = parts.slice(4).join('_');
        } else {
          charIdx = parseInt(parts[2]);
          ign = parts.slice(3).join('_');
        }

        userChoiceMap.set(`target_del_user_${interaction.user.id}`, targetUid);

        const embedConfirm = new EmbedBuilder()
          .setColor(0xED4245)
          .setTitle(`⚠️ 刪除確認：【${ign}】`)
          .setDescription(`您確定要將分身角色【**${ign}**】從名冊與共用資料庫中徹底刪除嗎？\n刪除後對應的副職業身分組將一併清理！`);
        const rowConfirm = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`btn_confirm_delete_char_${targetUid}_${charIdx}_${ign}`.substring(0, 100)).setLabel('🗑️ 確定刪除').setStyle(ButtonStyle.Danger)
        );
        return await interaction.reply({ embeds: [embedConfirm], components: [rowConfirm], flags: MessageFlags.Ephemeral });
      }

      // 11.【修復】成員名冊：按職業分類查詢
      if (customId === 'select_profile_job_view') {
        await interaction.deferUpdate();
        const targetJob = interaction.values[0];
        const embed = await generateJobEmbed(targetJob);
        const components = [buildJobQueryMenu()];
        return await interaction.editReply({ embeds: [embed], components });
      }

      // 12.【修復】管理員代管控制台：選定成員後顯示操作面板
      if (customId === 'admin_select_user_for_panel') {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferUpdate();
        const targetUid = interaction.values[0];
        userChoiceMap.set(`admin_panel_target_${interaction.user.id}`, targetUid);

        const profile = await fetchUserDocSafe(targetUid);
        const subText = (profile.subs || []).map((s, i) => `${i + 1}. \`${s.ign}\` (${s.job} Lv.${s.level})`).join('\n') || '無分身角色';

        const embed = new EmbedBuilder()
          .setColor(0xF1C40F)
          .setTitle('👥【管理員代管控制台】')
          .setDescription(
            `🎯 **目標成員**：<@${targetUid}>\n` +
            `👑 **本尊**：${profile.mainIgn ? `\`${profile.mainIgn}\` (${profile.mainJob} Lv.${profile.mainLevel})` : '尚未建檔'}\n` +
            `🏷️ **綽號**：\`${profile.nickname || '未填'}\`\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `⚔️ **分身角色**：\n${subText}\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `💡 請點擊下方按鈕對該成員執行代管操作。`
          );

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('admin_panel_add').setLabel('➕ 代添角色').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId('admin_panel_lvl').setLabel('🆙 代更等級').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('admin_panel_rename').setLabel('✏️ 代改角色名').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('admin_panel_del').setLabel('🗑️ 代刪角色').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId('admin_panel_retire').setLabel('🚪 標記/取消退休').setStyle(ButtonStyle.Secondary)
        );

        return await interaction.editReply({ content: '', embeds: [embed], components: [row] });
      }

    }

    // ----------------------------------------
    // [D] Modal 提交
    // ----------------------------------------
    if (interaction.isModalSubmit()) {
      const customId = interaction.customId;

      if (customId.startsWith('lv199_expm_')) return await lvHandleExpModal(interaction);
      if (customId.startsWith('modal_rs_')) return await rsHandleModal(interaction);

      // 📢 自動廣播：新增、改排程、改內容。三張表單共用同一套驗證，任何一項看不懂就整張退回、什麼都不寫。
      if (customId === 'modal_bc_add' || customId.startsWith('modal_bc_sched_') || customId.startsWith('modal_bc_text_')) {
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.reply({ content: '❌ 僅超級管理員可使用！', flags: MessageFlags.Ephemeral });
        }
        await bcAck(interaction);
        const field = (id) => { try { return interaction.fields.getTextInputValue(id); } catch { return ''; } };
        const fail = (msg) => interaction.editReply(bcPanelPayload(`❌ ${msg}\n（這次的內容沒有存，請重新操作。）`));

        // 先把要寫的欄位驗證完，全部 OK 才寫
        const patch = {};
        let key = null;
        const isAdd = customId === 'modal_bc_add';
        if (!isAdd) key = customId.replace(customId.startsWith('modal_bc_sched_') ? 'modal_bc_sched_' : 'modal_bc_text_', '');
        const existing = key ? BC_LIST.find(x => x.key === key) : null;
        if (!isAdd && !existing) return await fail('找不到這個廣播，可能剛被刪掉了。');
        if (isAdd && BC_LIST.filter(x => x.custom).length >= BC_MAX_CUSTOM) return await fail(`自訂廣播最多 ${BC_MAX_CUSTOM} 個。`);

        if (isAdd || customId.startsWith('modal_bc_text_')) {
          const name = field('bc_name').trim();
          const text = field('bc_text').trim();
          if (!name) return await fail('名稱不能是空的。');
          if (!text) return await fail('廣播內容不能是空的。');
          patch.name = name.slice(0, 40);
          patch.text = text.slice(0, 1800);
        }
        if (isAdd || customId.startsWith('modal_bc_sched_')) {
          const days = bcParseDays(field('bc_days'));
          if (days === null) return await fail('星期看不懂。可以寫「每天」「一三五」「週二」「平日」「假日」。');
          const times = bcParseTimes(field('bc_times'));
          if (times === null) return await fail('時間看不懂。格式是 `20:00`，多個用逗號隔開，例如 `09:00,19:00`（最多 6 個）。');
          const chan = await bcResolveChannel(field('bc_chan'));
          if (!chan.ok) return await fail(chan.reason);
          patch.days = days; patch.times = times; patch.channelId = chan.id;
        }

        if (isAdd) {
          const ref = db.collection(BC_COLLECTION).doc();
          await ref.set({
            ...patch, custom: true, enabled: true,
            createdBy: interaction.user.id,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
          await initBroadcasts();
          return await interaction.editReply(bcDetailPayload(ref.id, '✅ 已新增並開始排程。'));
        }
        await db.collection(BC_COLLECTION).doc(key).set(patch, { merge: true });
        await initBroadcasts();
        return await interaction.editReply(bcDetailPayload(key, '✅ 已更新，新的排程立刻生效。'));
      }

      // 🏷️ 補填暱稱提交：只動綽號這一個欄位（merge），再套用 綽號[等級_職業]
      if (customId === 'modal_nick_fix') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await fetchProfile(interaction.user.id);
        if (!r.ok) return interaction.editReply(DB_SLOW_MSG);
        const p = r.data;
        if (!p.mainIgn || !p.mainJob || !p.mainLevel) {
          return interaction.editReply('📜 你還沒有完整的名冊資料，請先用 `/名冊` 報到。');
        }
        // 有人會連方括號一起打進來（阿明[187_黑騎士]），先拿掉免得變成兩層
        const nickname = String(interaction.fields.getTextInputValue('nick_value') || '')
          .replace(/\[[^\]]*\]/g, '').trim();
        if (!nickname) return interaction.editReply('❌ 綽號不能是空的，也不要只填方括號裡的內容。');

        const tail = `[${p.mainLevel}_${p.mainJob}]`;
        const maxLen = 32 - tail.length;
        if ([...nickname].length > maxLen) {
          return interaction.editReply(`❌ 綽號太長了。你的暱稱尾巴是 \`${tail}\`，綽號最多 **${maxLen}** 個字，你填了 ${[...nickname].length} 個。`);
        }

        // merge 一定要加，不然整份名冊被換掉，突襲進度會蒸發
        await db.collection('member_profiles').doc(interaction.user.id).set(
          { userId: interaction.user.id, nickname }, { merge: true }
        );
        invalidateProfile(interaction.user.id);

        const res = await applyNickname(interaction.guild, interaction.user.id, rosterNickname({ ...p, nickname }));
        return await interaction.editReply(res.ok
          ? `✅ 綽號已存好，伺服器暱稱現在是 \`${codeSafe(res.name)}\`。`
          : `✅ 綽號已存進名冊（\`${codeSafe(nickname)}\`）。\n⚠️ 但**伺服器暱稱沒改成功**：${res.reason}`);
      }

      // 4. 報到精靈提交
      if (customId === 'modal_wizard_step1_main') {
        const nickname = interaction.fields.getTextInputValue('wiz_nickname').trim();
        const ign = interaction.fields.getTextInputValue('wiz_main_ign').trim();
        const level = clampLevel(interaction.fields.getTextInputValue('wiz_main_level'), '1');

        const session = wizardSessionMap.get(interaction.user.id) || {
          userId: interaction.user.id, targetUserId: interaction.user.id, subs: []
        };

        session.step = 'MAIN';
        session.nickname = nickname;
        session.main = {
          ign, job: pickedJob(interaction, 'wiz_main_job') || session.main?.job || '', level
        };

        wizardSessionMap.set(interaction.user.id, session);
        return await interaction.reply({ ...buildWizardConfigCard(interaction.user.id), flags: MessageFlags.Ephemeral });
      }

      if (customId === 'modal_wizard_step_sub') {
        const session = wizardSessionMap.get(interaction.user.id);
        if (!session) return interaction.reply({ content: wizLostMsg(interaction.user.id), flags: MessageFlags.Ephemeral });

        const ign = interaction.fields.getTextInputValue('wiz_sub_ign').trim();
        const level = clampLevel(interaction.fields.getTextInputValue('wiz_sub_level'), '120');
        const targetUid = session.targetUserId || interaction.user.id;

        session.step = 'SUB';
        session.currentSub = { ign, job: pickedJob(interaction, 'wiz_sub_job'), level };

        return await interaction.reply({ ...buildWizardConfigCard(interaction.user.id), flags: MessageFlags.Ephemeral });
      }

      // 6. 隊員報名提交 (本尊/分身快速報名)
      if (customId.startsWith('modal_party_reg_char_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('modal_party_reg_char_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const pData = doc.data();
        if (pData.isClosed) return interaction.editReply('🔒 此揪團已關閉招募！');

        const raw = interaction.fields.getTextInputValue('p_char_info').split(/[/\\|\s,，_-]+/);
        const ign = raw[0] || interaction.user.displayName, job = raw[1] || '冒險家', lv = raw[2] || '120';
        const rawBuffs = interaction.fields.getTextInputValue('p_buffs')?.trim();

        const buffs = parseBuffInput(rawBuffs);

        // 用交易重讀人數再寫。拿舊快照檢查的話，兩個人同時送出會雙雙通過，
        // 6 人團變成 7 人，而且其中一筆報名會被另一筆整塊覆寫掉。
        let members;
        try {
          members = await db.runTransaction(async (tx) => {
            const ref = db.collection('party_trainings').doc(pId);
            const snap = await tx.get(ref);
            if (!snap.exists) throw new Error('GONE');
            const live = snap.data();
            if (live.isClosed) throw new Error('CLOSED');
            const next = (live.members || [])
              .filter(m => !(m.userId === interaction.user.id && (m.ign || '').toLowerCase() === ign.toLowerCase()));
            next.push({ userId: interaction.user.id, ign, job, level: lv, buffs });
            if (next.length > live.maxCount) throw new Error('FULL');
            tx.update(ref, { members: next });
            return next;
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 揪團不存在。');
          if (e.message === 'CLOSED') return interaction.editReply('🔒 此揪團已關閉招募！');
          if (e.message === 'FULL') return interaction.editReply('❌ 報名失敗：此隊伍剛剛滿了。');
          console.error('報名交易失敗:', e.message);
          return interaction.editReply('⏳ 這次沒寫進去（可能同時有人在報名），請再按一次。');
        }
        const isFull = members.length >= pData.maxCount;
        await refreshPartyMessage(pId, { ...pData, members }, isFull, interaction);
        return await interaction.editReply(`🎉 成功報名加入揪團！角色：\`${ign}\``);
      }

      // 7. 隊員設定已選 Buff 技能等級提交
      if (customId.startsWith('modal_party_member_buff_levels_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('modal_party_member_buff_levels_', '');
        const targetIgn = userChoiceMap.get(`buff_charIgn_${interaction.user.id}`);
        const selectedBuffs = userChoiceMap.get(`temp_selected_buffs_${interaction.user.id}`) || [];
        // 暫存不見（機器人剛重啟）時不能繼續：否則會把原本的 Buff 悄悄清成空的
        if (!selectedBuffs.length) {
          return interaction.editReply('⏳ 剛剛選的 Buff 暫存已失效（機器人可能剛重啟），您原本的設定沒有被改動。請重新按「設定我的 Buff」再選一次。');
        }
        const levelInput = interaction.fields.getTextInputValue('input_buff_levels').trim();

        const buffObj = {};
        const pairs = levelInput.split(/[,，、\s/|]+/);
        selectedBuffs.forEach(b => {
          const matchedPair = pairs.find(p => p.includes(b));
          if (matchedPair) {
            buffObj[b] = matchedPair.replace(b, '').replace(/[^0-9滿]/g, '') || '滿';
          } else {
            buffObj[b] = '滿';
          }
        });

        let tr;
        let updatedIgn = '';
        try {
          tr = await mutatePartyMembers(pId, (members) => {
            const memIdx = members.findIndex(m => m.userId === interaction.user.id && (!targetIgn || (m.ign || '').toLowerCase() === targetIgn.toLowerCase()));
            if (memIdx === -1) throw new Error('NOT_IN');
            members[memIdx].buffs = buffObj;
            updatedIgn = members[memIdx].ign;
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 揪團不存在。');
          if (e.message === 'NOT_IN') return interaction.editReply('❌ 找不到您的報名角色紀錄，請先重新報名加入！');
          console.error('設定 Buff 失敗:', e);
          return interaction.editReply('❌ 設定失敗，請再試一次。');
        }
        const pData = tr.live;
        await refreshPartyMessage(pId, pData, pData.members.length >= pData.maxCount, interaction);

        userChoiceMap.delete(`temp_selected_buffs_${interaction.user.id}`);
        userChoiceMap.delete(`buff_charIgn_${interaction.user.id}`);
        return await interaction.editReply(`✅ 已成功更新您的角色【**${updatedIgn}**】隊伍 Buff 設定！`);
      }

      // 8. 揪團自訂角色報名提交
      if (customId.startsWith('modal_party_custom_single_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pId = customId.replace('modal_party_custom_single_', '');
        const doc = await db.collection('party_trainings').doc(pId).get();
        if (!doc.exists) return interaction.editReply('❌ 揪團不存在。');
        const pData = doc.data();
        if (pData.isClosed) return interaction.editReply('🔒 此揪團已關閉招募！');

        const ign = interaction.fields.getTextInputValue('c_ign').trim();
        const job = pickedJob(interaction, 'c_job');
        if (!job) return interaction.editReply(NO_JOB_MSG);
        const lv = clampLevel(interaction.fields.getTextInputValue('c_lv'), '120');
        const rawBuffs = interaction.fields.getTextInputValue('c_buffs')?.trim();

        const buffs = parseBuffInput(rawBuffs);

        // 用交易重讀人數再寫。拿舊快照檢查的話，兩個人同時送出會雙雙通過，
        // 6 人團變成 7 人，而且其中一筆報名會被另一筆整塊覆寫掉。
        let members;
        try {
          members = await db.runTransaction(async (tx) => {
            const ref = db.collection('party_trainings').doc(pId);
            const snap = await tx.get(ref);
            if (!snap.exists) throw new Error('GONE');
            const live = snap.data();
            if (live.isClosed) throw new Error('CLOSED');
            const next = (live.members || [])
              .filter(m => !(m.userId === interaction.user.id && (m.ign || '').toLowerCase() === ign.toLowerCase()));
            next.push({ userId: interaction.user.id, ign, job, level: lv, buffs });
            if (next.length > live.maxCount) throw new Error('FULL');
            tx.update(ref, { members: next });
            return next;
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 揪團不存在。');
          if (e.message === 'CLOSED') return interaction.editReply('🔒 此揪團已關閉招募！');
          if (e.message === 'FULL') return interaction.editReply('❌ 報名失敗：此隊伍剛剛滿了。');
          console.error('報名交易失敗:', e.message);
          return interaction.editReply('⏳ 這次沒寫進去（可能同時有人在報名），請再按一次。');
        }
        const isFull = members.length >= pData.maxCount;
        await refreshPartyMessage(pId, { ...pData, members }, isFull, interaction);
        return await interaction.editReply(`🎉 成功報名加入揪團！角色：\`${ign}\``);
      }

      // 9. 揪團修改提交 (同樣進行嚴格日期時間驗證)
      if (customId.startsWith('modal_party_edit_')) {
        const pId = customId.replace('modal_party_edit_', '');
        // 日期與時間合併成一格填寫，用空白切開
        const whenRaw = interaction.fields.getTextInputValue('e_when').trim();
        const [newDate, newTime] = whenRaw.split(/[\s　]+/);

        const startTimestamp = parseStrictPartyTimestamp(newDate, newTime);
        if (!startTimestamp) {
          return await interaction.reply({
            content: `❌ **開打時間格式錯誤！**\n`
              + '請照這個格式填，中間用一個空白隔開：`2026-09-15 20:00`\n'
              + '• 日期 `YYYY-MM-DD`　• 時間 24 小時制 `HH:mm`',
            flags: MessageFlags.Ephemeral
          });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const pRef = db.collection('party_trainings').doc(pId);
        const newKind = (interaction.fields.getTextInputValue('e_kind') || '').trim() || '組隊';
        const newTarget = (interaction.fields.getTextInputValue('e_target') || '').trim();
        // 人數上限跟 /揪團 指令一樣限制在 2 ~ 30，不然可以填 99999
        const newMax = Math.min(30, Math.max(2, parseInt(interaction.fields.getTextInputValue('e_max')) || 6));
        const newNote = interaction.fields.getTextInputValue('e_note')?.trim() || '無';

        // 用 transaction 讀取「現在的」成員再只改這幾個欄位。
        // 以前是整份 update(pData)：隊長編輯期間有人報名，會被舊快照整個蓋掉。
        let merged;
        try {
          merged = await db.runTransaction(async (tx) => {
            const snap = await tx.get(pRef);
            if (!snap.exists) throw new Error('GONE');
            const live = snap.data();
            const n = (live.members || []).length;
            if (newMax < n) { const err = new Error('TOO_FEW'); err.count = n; throw err; }
            const patch = {
              kind: newKind,
              target: newTarget || live.target,      // 目標留空就沿用原本的
              date: newDate,
              startTime: newTime,
              startTimestamp,
              maxCount: newMax,
              bindReq: newNote,
              reminded30m: false                     // 修改時間後重置提醒標記
            };
            tx.update(pRef, patch);
            return { ...live, ...patch };
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 揪團不存在。');
          if (e.message === 'TOO_FEW') return interaction.editReply(`❌ 目前已經有 **${e.count}** 人報名，人數上限不能低於 ${e.count}。這次沒有更動任何內容。`);
          console.error('修改揪團失敗:', e);
          return interaction.editReply('❌ 修改失敗，這次沒有更動任何內容，請再試一次。');
        }

        const isFull = (merged.members || []).length >= merged.maxCount;
        await refreshPartyMessage(pId, merged, isFull, interaction);
        return await interaction.editReply('✅ 揪團資訊已成功更新！');
      }

      // 11. 賭局同情救濟
      if (customId.startsWith('modal_pity_donate_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await flushDefer();   // 金額／次數會累加：先真的確認互動，部署重疊時另一個實例會在這裡停下
        const bId = customId.replace('modal_pity_donate_', '');
        const amt = parseMoneyStrict(interaction.fields.getTextInputValue('input_pity_amount'));
        if (amt === null || amt <= 0) return interaction.editReply('❌ 金額無效！請填數字，例如 `100w`、`500萬`、`1e`。');
        const prev = await fetchUserDocSafe(interaction.user.id);
        const ign = prev.nickname || prev.mainIgn || interaction.user.displayName;

        // transaction：累計金額與總額都用「現在的」資料算，同時抖內不會少算；
        // 已結算或正在結算的賭局不收（以前結算後還能抖，公開播報「已登記」但永遠不會進報告）。
        let d, newTotal;
        try {
          d = await db.runTransaction(async (tx) => {
            const ref = db.collection('active_bets').doc(bId);
            const snap = await tx.get(ref);
            if (!snap.exists) throw new Error('GONE');
            const cur = snap.data();
            if (cur.isSettled) throw new Error('SETTLED');
            if (betIsSettling(cur)) throw new Error('SETTLING');
            const donations = cur.pityDonations || {};
            newTotal = (donations[interaction.user.id]?.amount || 0) + amt;
            if (newTotal > MONEY_MAX) throw new Error('TOO_BIG');
            donations[interaction.user.id] = { ign, amount: newTotal };
            // 只寫自己那一格（dot path），不整塊覆寫
            tx.update(ref, { [`pityDonations.${interaction.user.id}`]: { ign, amount: newTotal } });
            return { ...cur, pityDonations: donations };
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 賭局不存在。');
          if (e.message === 'SETTLED') return interaction.editReply('🛑 這局已經結算完畢，不能再抖內了。');
          if (e.message === 'SETTLING') return interaction.editReply('⏳ 這局正在結算，這次沒有登記，請稍後再看結果。');
          if (e.message === 'TOO_BIG') return interaction.editReply('❌ 累計金額太大了，請確認金額。');
          console.error('同情抖內失敗:', e.message);
          return interaction.editReply('⏳ 這次沒寫進去（可能同時有人在操作），請再按一次。');
        }

        // 公開播報（原本是私密，改為公開讓大家看到善舉）
        if (d.channelId) {
          const ch = await client.channels.fetch(d.channelId).catch(() => null);
          if (ch && ch.isTextBased()) {
            let pool = 0;
            Object.values(d.pityDonations).forEach(x => pool += (x.amount || 0));
            const announce = new EmbedBuilder()
              .setColor(0x1ABC9C)
              .setTitle('🩹【同情抖內】人間自有真情在')
              .setDescription(
                `慈善家 <@${interaction.user.id}>（\`${ign}\`）為 **【${d.title}】** 的苦主抖內了 \`${formatMeso(amt)} 楓幣\`！\n` +
                `💬 ${getRandomPityQuote()}\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `🧧 目前救濟金總額：\`${formatMeso(pool)} 楓幣\`（結算時會列在慈善家名單）`
              );
            await ch.send({ embeds: [announce] }).catch(() => {});
          }
        }
        return await interaction.editReply(`🩹 已登記同情救濟 \`${formatMeso(amt)} 楓幣\`（累計 ${formatMeso(newTotal)}），已公開播報至頻道！`);
      }

      // 12. 名片更新等級
      // 12. 一次更新所有角色等級
      // ── /地圖 的兩張建立表單 ──
      if (customId === 'modal_map_share_new') {
        await interaction.deferReply();
        const mapName = interaction.fields.getTextInputValue('ms_map').trim();
        const channelNum = parseInt(String(interaction.fields.getTextInputValue('ms_chan')).replace(/[^0-9]/g, ''));
        if (!Number.isFinite(channelNum) || channelNum < 1) {
          return await interaction.editReply('❌ 頻道要填數字，例如 `12`。');
        }
        const leaveTime = interaction.fields.getTextInputValue('ms_leave').trim();
        const note = (interaction.fields.getTextInputValue('ms_note') || '').trim() || '無特殊備註';

        const mapRef = db.collection('map_shares').doc();
        const mapData = {
          id: mapRef.id, creatorId: interaction.user.id, mapName, channelNum, leaveTime, note,
          takerId: null, isFinished: false, createdAt: admin.firestore.FieldValue.serverTimestamp()
        };
        const msg = await interaction.editReply({
          embeds: [createMapEmbed(mapData)],
          components: createMapComponents(mapRef.id, mapData)
        });
        mapData.channelId = interaction.channelId;
        mapData.messageId = msg.id;
        await mapRef.set(mapData);
        return;
      }

      if (customId === 'modal_map_queue_new') {
        await interaction.deferReply();
        const slotMinutes = ROT_SLOT_MIN;   // 一格固定 60 分鐘
        const now = Date.now();

        const mapName = interaction.fields.getTextInputValue('mq_map').trim();
        const chanRaw = String(interaction.fields.getTextInputValue('mq_chan') || '').replace(/[^0-9]/g, '');
        const startRaw = (interaction.fields.getTextInputValue('mq_start') || '').trim();
        const endRaw = (interaction.fields.getTextInputValue('mq_end') || '').trim();
        const buyRaw = (interaction.fields.getTextInputValue('mq_buy') || '').trim();
        // 有填但看不懂（「abc」「免費」）不能悄悄變成 0 ＝ 免費團，要退回讓他重填
        const buyParsed = buyRaw === '' ? 0 : parseMoneyStrict(buyRaw);
        if (buyParsed === null) {
          return await interaction.editReply('❌ 買圖價格看不懂。請填數字，例如 `500w`、`1000萬`、`1億`；填 `0` 是免費團；還沒決定就留空。');
        }
        const buyPrice = buyParsed;
        const priceSet = buyRaw !== '';

        let startMs;
        if (startRaw) {
          const parsed = rotParseWhen(startRaw, now);
          if (parsed === null) {
            return await interaction.editReply('❌ 看不懂開始時間。可以寫 `08:45`、`10/30 08:45` 或 `2026-10-30 08:45`。');
          }
          startMs = parsed;   // 照填的時間走，08:45 就是 08:45，不壓回整點
        } else {
          startMs = rotAlignStart(now, slotMinutes);
        }

        let spanHours;
        if (endRaw) {
          // 「結束時間或時數」一格兩用：純數字當小時數，有冒號就當時刻
          if (/^\d{1,3}(\.\d+)?$/.test(endRaw)) {
            spanHours = parseFloat(endRaw);
          } else {
            let endMs = rotParseWhen(endRaw, startMs);
            if (endMs === null) {
              return await interaction.editReply('❌ 看不懂結束時間。可以寫 `09:45`、`10/30 09:45`，或直接填數字代表幾小時。');
            }
            if (endMs <= startMs) endMs += 86400000;      // 跨夜
            spanHours = (endMs - startMs) / 3600000;
          }
          if (spanHours > ROT_MAX_SPAN_H) {
            return await interaction.editReply(`❌ 一張表最長只能 ${ROT_MAX_SPAN_H} 小時，你設定的是 ${spanHours.toFixed(1)} 小時。`);
          }
        } else {
          spanHours = ROT_SPAN_HOURS;
        }
        spanHours = Math.min(ROT_MAX_SPAN_H, Math.max(ROT_MIN_SPAN_H, spanHours));
        const slotCount = Math.max(1, Math.round((spanHours * 60) / slotMinutes));

        const ref = db.collection('map_rotations').doc();
        const rot = {
          id: ref.id,
          creatorId: interaction.user.id,
          creatorTag: interaction.member?.displayName || interaction.user.username,
          creatorAvatar: interaction.user.displayAvatarURL(),
          mapName,
          channelNum: parseInt(chanRaw) || 0,          // 0 = 還沒決定
          note: '無特殊備註',
          slotMinutes, startMs, slotCount, spanHours,
          buyPrice, priceSet,
          // 明確填 0 就是免費團，沒東西好分；留空代表還沒決定，之後用 ✏️ 修改內容補
          splitMode: (priceSet && buyPrice === 0) ? ROT_SPLIT_NONE : ROT_SPLIT_EVEN,
          allowShare: false, sellPrice: 0, settled: false,
          payerId: interaction.user.id,      // 出錢買圖、結算時收錢的人
          collectorId: interaction.user.id,   // 催收對帳的人，可在「👥 代登記／墊付收款」換掉
          gapAsked: [],
          slots: {}, colors: {}, isClosed: false, notifiedIdx: -1, preNotified: [],
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        };

        const msg = await interaction.editReply({
          embeds: [buildRotationEmbed(rot)],
          components: buildRotationComponents(ref.id, rot)
        });
        rot.channelId = interaction.channelId;
        rot.messageId = msg.id;
        await ref.set(rot);
        cacheRot(ref.id, rot);
        return await interaction.followUp({
          content: '✅ 排隊表開好了。**備註、分攤方式**用面板上的 ✏️ 修改內容 設定；同一時段要多人一起打，按 🤝 團練 打開。',
          flags: MessageFlags.Ephemeral
        });
      }

      if (customId.startsWith('modal_rot_pxsos_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const { rotId, targetUid } = rotSplitIdUid(customId, 'modal_rot_pxsos_');
        const idxs = rotPendTake(rotId, interaction.user.id, targetUid);
        if (!idxs) return interaction.editReply(ROT_PEND_EXPIRED);
        const ign = (interaction.fields.getTextInputValue('sos_ign') || '').trim();
        if (!ign) return interaction.editReply('❌ 請填角色名。');
        const msg = await rotProxyWrite(interaction, rotId, targetUid, idxs, { support: true, ign });
        return interaction.editReply(msg.slice(0, 1900));
      }

      if (customId.startsWith('modal_rot_sosmulti_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rotId = customId.replace('modal_rot_sosmulti_', '');
        const idxs = rotPendTake(rotId, interaction.user.id, 'sos');
        if (!idxs) return interaction.editReply('⌛ 這份選擇已經過期（超過 10 分鐘），請重新按「🆘 我來顧圖」選一次。');
        const ign = (interaction.fields.getTextInputValue('sos_ign') || '').trim();
        if (!ign) return interaction.editReply('❌ 請填角色名。');

        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return interaction.editReply('❌ 這張排班表已經不存在了。');
        const rot = doc.data();
        const colors = rotAssignColor(rot, interaction.user.id);
        const at = Date.now();

        let res;
        try {
          res = await rotClaimSlots(ref, idxs,
            () => ({ userId: interaction.user.id, ign, support: true, at }),
            { [`colors.${interaction.user.id}`]: colors[interaction.user.id] });
        } catch (e) {
          const msg = ROT_CLAIM_ERRORS[e.message];
          if (!msg) console.error('外援登記交易失敗:', e.message);
          return interaction.editReply(msg || '⏳ 這次沒寫進去，請再按一次。');
        }

        const merged = { ...rot, slots: res.slots, colors };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);
        if (res.written.length) {
          try {
            const ch = interaction.channel;
            if (ch?.isTextBased()) {
              await ch.send(`🆘 <@${interaction.user.id}>（\`${codeSafe(ign)}\`）來幫忙顧 **${rot.mapName}** ${rotChanLabel(rot)} 的 ${rotSlotRangeLabel(rot, res.written)}，**不分攤費用**，感謝！`);
            }
          } catch { /* 沒發言權限就算了 */ }
        }
        let out = res.written.length
          ? `✅ 已登記為**外援** ${res.written.length} 段：${rotSlotRangeLabel(rot, res.written)}\n這些時段不會跟你收錢，謝謝幫忙顧圖！`
          : '😅 一段都沒寫進去。';
        if (res.skipped.length) out += '\n' + rotSkipReport(rot, res.skipped);
        return interaction.editReply(out.slice(0, 1900));
      }

      if (customId.startsWith('modal_rot_chan_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rotId = customId.replace('modal_rot_chan_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return interaction.editReply('❌ 這張排班表已經不存在了。');
        const rot = doc.data();

        // 權限在這裡才驗：跳表單前沒辦法安全地讀資料庫
        const hasSlot = Object.keys(rot.slots || {})
          .some(k => rotHasUser(rot, Number(k), interaction.user.id));
        const canEdit = hasSlot || rot.creatorId === interaction.user.id
          || isSuperAdmin(interaction.user.id, interaction.memberPermissions);
        if (!canEdit) return interaction.editReply('❌ 只有有排到班的人、開表者或管理員可以改頻道。');

        const newChan = parseInt(String(interaction.fields.getTextInputValue('rot_new_chan')).replace(/[^0-9]/g, ''));
        if (!Number.isFinite(newChan) || newChan < 1) return interaction.editReply('❌ 頻道要填數字。');
        if (newChan === rot.channelNum) return interaction.editReply(`💡 本來就是第 ${newChan} 頻道，沒有變動。`);

        const reason = (interaction.fields.getTextInputValue('rot_chan_reason') || '').trim();
        const oldChan = rot.channelNum;
        await ref.update({ channelNum: newChan });
        const merged = { ...rot, channelNum: newChan };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);

        // 換頻道所有人都要知道，所以公開公告並 tag 有排班的人
        const who = [...new Set(Object.keys(rot.slots || {})
          .flatMap(k => rotSlotUsers(rot, Number(k)).map(u => u.userId)))]
          .filter(u => u !== interaction.user.id);
        try {
          const ch = interaction.channel;
          if (ch?.isTextBased()) {
            await ch.send({
              content: (who.length ? who.map(u => `<@${u}>`).join(' ') + '\n' : '')
                + (oldChan > 0
                    ? `📺 **【頻道變更】${rot.mapName}**　第 ${oldChan} 頻 ➔ **第 ${newChan} 頻**\n`
                    : `📺 **【頻道確定】${rot.mapName}**　➔ **第 ${newChan} 頻**\n`)
                + `由 <@${interaction.user.id}> 變更${reason ? `　‧　原因：${reason}` : ''}`
            });
          }
        } catch (e) { console.error('頻道變更公告失敗:', e.message); }

        return interaction.editReply(`✅ 已改成第 **${newChan}** 頻道，並公告給有排班的人。`);
      }

      if (customId.startsWith('modal_rot_edit_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rotId = customId.replace('modal_rot_edit_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return interaction.editReply('❌ 這張排班表已經不存在了。');
        const rot = doc.data();
        if (rot.creatorId !== interaction.user.id && !rotIsMoneyRole(rot, interaction.user.id)
          && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 只有開表的人、墊付人、收款人或管理員可以修改內容。');
        }
        if (rot.settled) return interaction.editReply('💡 這張表已經結算完畢，不能再改了。');

        const mapName = (interaction.fields.getTextInputValue('rot_e_map') || '').trim() || rot.mapName;
        const note = (interaction.fields.getTextInputValue('rot_e_note') || '').trim() || '無特殊備註';
        const buyRaw = (interaction.fields.getTextInputValue('rot_e_buy') || '').trim();
        const buyParsed = buyRaw === '' ? 0 : parseMoneyStrict(buyRaw);
        if (buyParsed === null) {
          return interaction.editReply('❌ 買圖價格看不懂，這次沒有更動任何內容。請填數字，例如 `500w`、`1000萬`、`1億`；填 `0` 是免費團；還沒決定就留空。');
        }
        const buyPrice = buyParsed;
        const priceSet = buyRaw !== '';
        const splitRaw = (interaction.fields.getTextInputValue('rot_e_split') || '').trim();
        const splitMode = rotParseSplitMode(splitRaw, rot.splitMode || ROT_SPLIT_EVEN);

        const priceWord = (set, p) => (!set ? '還沒決定' : p > 0 ? formatMeso(p) : '0（免費團）');
        const changes = [];
        if (mapName !== rot.mapName) changes.push(`地圖：${rot.mapName} ➔ ${mapName}`);
        if (note !== rot.note) changes.push('備註已更新');
        if (buyPrice !== (rot.buyPrice || 0) || priceSet !== rotPriceSet(rot)) {
          changes.push(`買圖：${priceWord(rotPriceSet(rot), rot.buyPrice || 0)} ➔ ${priceWord(priceSet, buyPrice)}`);
        }
        if (splitMode !== rot.splitMode) changes.push(`分攤方式：${rotSplitLabel(rot.splitMode)} ➔ ${rotSplitLabel(splitMode)}`);

        if (!changes.length) return interaction.editReply('💡 沒有任何變動。');

        await ref.update({ mapName, note, buyPrice, priceSet, splitMode });
        const merged = { ...rot, mapName, note, buyPrice, priceSet, splitMode };
        cacheRot(rotId, merged);
        await refreshRotationMessage(rotId, merged, interaction);
        return interaction.editReply(`✅ 已更新：\n${changes.map(c => `‧ ${c}`).join('\n')}`);
      }

      if (customId.startsWith('modal_rot_settle_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rotId = customId.replace('modal_rot_settle_', '');
        const ref = db.collection('map_rotations').doc(rotId);
        const doc = await ref.get().catch(() => null);
        if (!doc?.exists) return interaction.editReply('❌ 這張排班表已經不存在了。');
        const rot = doc.data();

        if (!rotCanSettle(rot, interaction)) {
          return interaction.editReply('❌ 只有開表的人、墊付人、收款人、管理員，或是收尾那一段的人可以結算。');
        }
        if (rot.settled) return interaction.editReply('💡 這張表已經結算過了。');

        // 表單欄位寫著「沒賣掉就留空」，所以留空 = 0。但有填卻看不懂不能當 0：
        // 一旦結算就標記 settled，之後不能改。
        const sellRaw = (interaction.fields.getTextInputValue('rot_sell_price') || '').trim();
        const sellPrice = sellRaw === '' ? 0 : parseMoneyStrict(sellRaw);
        if (sellPrice === null) {
          return interaction.editReply('❌ 賣價看不懂，這次**沒有**結算。請重新按結算，填數字，例如 `500w`、`1000萬`、`1億`；沒賣出去就留空或填 `0`。');
        }
        const modeRaw = (interaction.fields.getTextInputValue('rot_split_mode') || '').trim();
        const splitMode = rotParseSplitMode(modeRaw, rot.splitMode || ROT_SPLIT_EVEN);

        // 同一個人又付費又外援，多半是登記時按錯。結算後就鎖住不能改，所以要在結算前問。
        // 「不分攤」沒有人要付錢，不用問。賣價與分攤方式放在按鈕代號裡，機器人重啟也不會遺失。
        const mixed = splitMode === ROT_SPLIT_NONE ? [] : rotMixedUsers(rot);
        if (mixed.length) {
          return await interaction.editReply({
            content: ('⚠️ **還沒結算，請先確認**\n' + mixed.map(({ sup, paid }) =>
              `‧ <@${sup.userId}> 同時有付費時段（\`${codeSafe(paid.ign)}\` ${fmtSlots(paid.slots)} 格）與外援時段（\`${codeSafe(sup.ign)}\` ${sup.slots} 格）`).join('\n')).slice(0, 1600)
              + '\n\n**登記錯了**：用下面兩顆按鈕退掉錯的時段、重新登記，再回面板按一次結算（已經打完的時段，只有開表的人或管理員能退）。'
              + '\n**沒有錯**：按「繼續結算」，付費的時段照算，外援的時段不收錢。',
            // 排班時間過了之後，面板上就沒有取消與代登記，所以這裡一定要附上
            components: [new ActionRowBuilder().addComponents(
              new ButtonBuilder().setCustomId(`rot_db_${rotId}`).setLabel('❌ 取消時段').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`rot_proxy_${rotId}`).setLabel('👥 代登記').setStyle(ButtonStyle.Primary),
              new ButtonBuilder().setCustomId(`rot_mixok_${sellPrice}_${splitMode}_${rotId}`).setLabel('✅ 沒有錯，繼續結算').setStyle(ButtonStyle.Danger)
            )]
          });
        }
        return await rotSettle(interaction, ref, rotId, rot, sellPrice, splitMode);
      }

      if (customId === 'modal_del_search_ign') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 僅超級管理員可使用！');
        }
        const kw = interaction.fields.getTextInputValue('del_search_ign');
        const hits = await searchCharactersByIgn(kw);
        if (!hits.length) {
          return interaction.editReply(`🔍 名冊裡找不到含有「**${kw}**」的角色。`);
        }

        const shown = hits.slice(0, 25);
        const options = shown.map(h => new StringSelectMenuOptionBuilder()
          .setLabel(`${h.isMain ? '👑 本尊' : '⚔️ 分身'}：${h.ign} (${h.job} Lv.${h.lv})`.substring(0, 100))
          .setDescription(`持有人：${h.nickname || h.uid}${h.isMain ? `　連同 ${h.subCount} 隻分身` : ''}`.substring(0, 100))
          .setValue(h.isMain
            ? `del_main_${h.uid}_${h.ign}`.substring(0, 100)
            : `del_char_${h.uid}_${h.idx}_${h.ign}`.substring(0, 100)));

        const row = new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder().setCustomId('select_char_to_delete')
            .setPlaceholder('⚠️ 選擇要刪除的角色').addOptions(options)
        );
        return await interaction.editReply({
          content: `🔍 找到 **${hits.length}** 筆含有「**${kw}**」的角色`
            + (hits.length > shown.length ? `（只列前 ${shown.length} 筆，請打更完整的名稱）` : '')
            + '：',
          components: [row]
        });
      }

      if (customId.startsWith('modal_raid_batch_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const targetUid = customId.replace('modal_raid_batch_', '');
        if (targetUid !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 只能更新自己的突襲次數！');
        }

        const profile = await fetchUserDocSafe(targetUid);
        const current = getRaidState(profile);
        if (!current.length) return interaction.editReply('❌ 找不到名冊資料，請先完成報到。');

        const { rows, bad } = parseRaidBatch(interaction.fields.getTextInputValue('raid_rows'));
        if (!rows.length) {
          return interaction.editReply('❌ 沒有讀到任何一行有效資料。格式是每行一隻：\`角色=已用/上限\`');
        }

        const byKey = new Map(current.map(c => [c.ign.toLowerCase(), c]));
        const changed = [], unknown = [];
        for (const r of rows) {
          const hit = byKey.get(r.ign.toLowerCase());
          if (!hit) { unknown.push(r.ign); continue; }
          // 上限只有 7（免費）與 14（吃卷）兩種，填超過 7 就當作吃了突襲卷
          const cap = r.cap === null ? hit.cap : (r.cap > RAID_FREE_CAP ? RAID_SCROLL_CAP : RAID_FREE_CAP);
          const used = Math.min(Math.max(r.used, 0), cap);
          if (used === hit.used && cap === hit.cap) continue;
          changed.push(`• **${hit.ign}**：\`${hit.used}/${hit.cap}\` ➔ \`${used}/${cap}\``);
          hit.used = used; hit.cap = cap;
        }

        if (!changed.length) {
          let msg = '💡 本週突襲次數沒有變動。';
          if (unknown.length) msg += `\n⚠️ 名冊裡找不到這些角色：${unknown.map(x => '\`' + x + '\`').join('、')}`;
          if (bad.length) msg += `\n⚠️ 這幾行看不懂：${bad.slice(0, 5).map(x => '\`' + x + '\`').join('、')}`;
          return interaction.editReply(msg);
        }

        await saveRaidState(targetUid, current);
        const merged = { ...profile, raid: { weekKey: raidWeekKey(), chars: raidCharsMap(current) } };

        let note = `⚔️ 已更新 **${changed.length}** 隻角色的突襲進度：\n${changed.slice(0, 12).join('\n')}`;
        if (changed.length > 12) note += `\n…其餘 ${changed.length - 12} 隻`;
        if (unknown.length) note += `\n⚠️ 名冊裡找不到：${unknown.map(x => '\`' + x + '\`').join('、')}`;
        if (bad.length) note += `\n⚠️ 這幾行看不懂：${bad.slice(0, 5).map(x => '\`' + x + '\`').join('、')}`;

        return interaction.editReply({
          // 管理員代改別人的次數時，不能順便看到（也不能誤顯示自己的）行程
          ...(targetUid === interaction.user.id
            ? await raidPanel(interaction, merged)
            : buildRaidPayload(merged, profile.nickname || profile.mainIgn, { isAdmin: true })),
          content: note.slice(0, 1900)
        });
      }

      if (customId.startsWith('modal_batch_level_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const targetUid = customId.replace('modal_batch_level_', '');
        const isSelf = targetUid === interaction.user.id;
        if (!isSelf && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 只能更新自己的角色等級！');
        }

        const profile = await fetchUserDocSafe(targetUid);
        if (!profile.mainIgn && !(profile.subs || []).length) {
          return interaction.editReply('❌ 找不到名冊資料，請先完成報到。');
        }

        const { rows, bad } = parseBatchLevels(interaction.fields.getTextInputValue('batch_levels'));
        if (!rows.length) {
          return interaction.editReply('❌ 沒有讀到任何一行有效資料。格式是每行一隻：`角色名=等級`');
        }

        const subs = (profile.subs || []).map(x => ({ ...x }));
        const prevMainLevel = profile.mainLevel;
        let mainNewLevel = null;
        const changed = [], same = [], unknown = [];

        for (const r of rows) {
          const key = r.ign.toLowerCase();
          if (profile.mainIgn && profile.mainIgn.toLowerCase() === key) {
            if (String(profile.mainLevel) === r.level) { same.push(r.ign); continue; }
            changed.push({ ign: profile.mainIgn, from: profile.mainLevel, to: r.level, isMain: true });
            mainNewLevel = r.level;
            continue;
          }
          const hit = subs.findIndex(x => (x.ign || '').toLowerCase() === key);
          if (hit === -1) { unknown.push(r.ign); continue; }
          if (String(subs[hit].level) === r.level) { same.push(subs[hit].ign); continue; }
          changed.push({ ign: subs[hit].ign, from: subs[hit].level, to: r.level, isMain: false });
          subs[hit].level = r.level;
        }

        if (!changed.length) {
          let msg = '💡 沒有任何等級變動。';
          if (unknown.length) msg += `\n⚠️ 名冊裡找不到這些角色：${unknown.map(x => '`' + x + '`').join('、')}`;
          if (bad.length) msg += `\n⚠️ 這幾行看不懂：${bad.slice(0, 5).map(x => '`' + x + '`').join('、')}`;
          return interaction.editReply(msg);
        }

        // 照原本的建檔方式寫回：里程碑、身分組、暱稱全部照舊
        const payload = { userId: targetUid, subs: dedupeSubs(subs, profile.mainIgn) };
        if (mainNewLevel !== null) {
          payload.mainLevel = mainNewLevel;
          let lvResult;
          try {
            lvResult = await lvWriteWithTransition(targetUid, payload, (before) => lv199Transition(before, {
              mainIgn: before.mainIgn || profile.mainIgn, mainJob: before.mainJob || profile.mainJob, mainLevel: mainNewLevel
            }, Date.now()));
          } catch (e) {
            console.error(`等級更新寫入失敗（${targetUid}）：`, e.message);
            return interaction.editReply('⚠️ 資料庫這次沒回應，等級可能還沒存檔。稍後打開名片確認。');
          }
          Object.assign(payload, lvResult.patch);
          lv199AfterWrite(targetUid, lvResult);
        } else {
          await db.collection('member_profiles').doc(targetUid).set(payload, { merge: true });
          invalidateProfile(targetUid);
        }

        const merged = { ...profile, ...payload, subs };
        await syncMemberRoles(interaction.guild, targetUid, merged);

        let bulkNick = { ok: true };
        if (mainNewLevel !== null) {
          bulkNick = await applyNickname(interaction.guild, targetUid,
            rosterNickname({ ...profile, mainLevel: mainNewLevel }));
          const targetUser = await client.users.fetch(targetUid).catch(() => null);
          if (targetUser) {
            const milestone = await checkLevelMilestone(
              interaction.guild, targetUser, prevMainLevel, mainNewLevel, profile.mainIgn, profile.mainJob
            );
            if (milestone) await interaction.followUp({ embeds: [milestone], flags: MessageFlags.Ephemeral }).catch(() => {});
          }
        }

        const lines = changed.map(c =>
          `${c.isMain ? '👑' : '⚔️'} **${c.ign}**　Lv.${c.from} ➔ **Lv.${c.to}**`
        ).join('\n');
        const resultEmbed = new EmbedBuilder()
          .setColor(0x57F287)
          .setTitle(`🆙 已更新 ${changed.length} 隻角色的等級`)
          .setDescription(
            lines +
            (same.length ? `\n━━━━━━━━━━━━━━━━━━━━\n⏸️ 未變動 ${same.length} 隻` : '') +
            (unknown.length ? `\n⚠️ 名冊裡找不到：${unknown.map(x => '`' + x + '`').join('、')}` : '') +
            (bad.length ? `\n⚠️ 看不懂的行：${bad.slice(0, 5).map(x => '`' + x + '`').join('、')}` : '') +
            (bulkNick.ok ? '' : `\n\n⚠️ **伺服器暱稱沒改成功**：${bulkNick.reason}`)
          )
          .setFooter({ text: mainNewLevel !== null
            ? (bulkNick.ok ? '本尊等級有變動，暱稱與身分組已同步' : '本尊等級有變動，身分組已同步（暱稱見上方說明）')
            : '身分組已同步' });

        return await interaction.editReply({ embeds: [resultEmbed] });
      }

      // 發起賭局
      if (customId === 'modal_bet_create') {
        await interaction.deferReply();
        if (!db) return interaction.editReply('❌ 資料庫未連線');

        const again = await getActiveBetDoc();
        if (again) return interaction.editReply('⚠️ 就在剛剛已經有人開局了，請等這局結算後再發起！');

        const title = interaction.fields.getTextInputValue('bet_title').trim();
        const options = parseBetOptions(interaction.fields.getTextInputValue('bet_options'));
        const deadline = parseDeadline(interaction.fields.getTextInputValue('bet_deadline').trim());
        const seedRaw = (interaction.fields.getTextInputValue('bet_seed') || '').trim();
        const seedMoney = seedRaw === '' ? 0 : parseMoneyStrict(seedRaw);

        if (options.length < BET_MIN_OPTIONS) {
          return interaction.editReply(`❌ 至少要有 ${BET_MIN_OPTIONS} 個選項，每行填一個。目前只讀到 ${options.length} 個。`);
        }
        if (!deadline) {
          return interaction.editReply('❌ 截止時間格式無效，或已經是過去的時間！可以填 `15m`、`1h`、`21:30`，或 `2026-12-05 20:00`（都是台北時間）。');
        }
        if (seedMoney === null) {
          return interaction.editReply('❌ 底池金額看不懂。請填數字，例如 `500w`、`1000萬`、`1億`；不加底池就留空。');
        }

        const bRef = db.collection('active_bets').doc();
        const bData = {
          id: bRef.id,
          creatorId: interaction.user.id,
          creatorName: interaction.user.username,
          title, options, deadline, seedMoney,
          pityDonations: {}, isSettled: false, isPaused: false, promptCount: 0
        };
        const msg = await interaction.editReply({
          embeds: [createMultiBetEmbed(bData)],
          components: createMultiBetComponents(bRef.id, options)
        });
        bData.channelId = interaction.channelId;
        bData.messageId = msg.id;
        await bRef.set(bData);
        return;
      }

      // 下注金額
      if (customId.startsWith('modal_bet_amount_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await flushDefer();   // 金額／次數會累加：先真的確認互動，部署重疊時另一個實例會在這裡停下
        const rest = customId.replace('modal_bet_amount_', '');
        const cut = rest.lastIndexOf('_');
        const bId = rest.slice(0, cut);
        const optIdx = parseInt(rest.slice(cut + 1));
        const amt = parseMoneyStrict(interaction.fields.getTextInputValue('bet_amount'));

        const doc = await db.collection('active_bets').doc(bId).get();
        if (!doc.exists) return interaction.editReply('❌ 賭局已失效。');
        const d = doc.data();
        if (d.isSettled) return interaction.editReply('🛑 該賭局已結算完畢！');
        if (Date.now() >= d.deadline) return interaction.editReply('🛑 該賭局已截止下注！');
        if (isNaN(optIdx) || !d.options[optIdx]) return interaction.editReply('❌ 選項無效。');
        if (amt === null) return interaction.editReply('❌ 下注金額看不懂。請填數字，例如 `100w`、`500w`、`1e`。');
        if (amt < 1000000) return interaction.editReply('❌ 最低下注 100 萬楓幣（可填 100w、500w、1e）。');

        const prev = await fetchUserDocSafe(interaction.user.id);
        const ign = prev.nickname || prev.mainIgn || interaction.user.displayName;

        // 用交易重讀再寫，不然兩個人同時下注時後寫的會把整個 options 蓋掉，
        // 先下注那位的錢會無聲消失（他已經收到「已下注」）。
        let fresh;
        try {
          fresh = await db.runTransaction(async (tx) => {
            const snap = await tx.get(db.collection('active_bets').doc(bId));
            if (!snap.exists) throw new Error('GONE');
            const cur = snap.data();
            if (cur.isSettled) throw new Error('SETTLED');
            if (betIsSettling(cur)) throw new Error('SETTLING');   // 結算進行中：這筆不會進報告，不能收
            if (Date.now() >= cur.deadline) throw new Error('EXPIRED');
            const opts = cur.options;
            if (!opts[optIdx]) throw new Error('BADOPT');
            opts[optIdx].bets = opts[optIdx].bets || {};
            const had = opts[optIdx].bets[interaction.user.id]?.amount || 0;
            opts[optIdx].bets[interaction.user.id] = { ign, amount: had + amt };
            opts[optIdx].pool = (opts[optIdx].pool || 0) + amt;
            tx.update(snap.ref, { options: opts });
            return { ...cur, options: opts };
          });
        } catch (e) {
          if (e.message === 'GONE') return interaction.editReply('❌ 賭局已失效。');
          if (e.message === 'SETTLED') return interaction.editReply('🛑 該賭局已結算完畢！');
          if (e.message === 'SETTLING') return interaction.editReply('⏳ 這局正在結算，這筆下注沒有成立，請稍後看結果。');
          if (e.message === 'EXPIRED') return interaction.editReply('🛑 該賭局已截止下注！');
          if (e.message === 'BADOPT') return interaction.editReply('❌ 選項無效。');
          console.error('下注交易失敗:', e.message);
          return interaction.editReply('⏳ 這次沒寫進去（可能同時有人在下注），請再按一次。');
        }
        await refreshBetMessage(bId, fresh, interaction);

        // 累計金額一定要從交易寫完的 fresh 讀，不能用交易外面的變數——
        // 之前這裡用了一個只存在於交易回呼裡的 cur，錢寫進去了但回覆丟 ReferenceError，
        // 使用者只看到「處理超時」，然後被叫去重試，一重試就變成下注兩次。
        const mine = fresh.options?.[optIdx]?.bets?.[interaction.user.id]?.amount || amt;
        return await interaction.editReply(
          `✅ 已為 **${fresh.options[optIdx].name}** 下注 \`${formatMeso(amt)} 楓幣\`！（你在這個選項累計 ${formatMeso(mine)}）`
        );
      }

      // 改名第三步：寫回名冊。只動 ign，職業、等級、突襲進度全部不碰。
      if (customId.startsWith('modal_rename_char_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rest = customId.replace('modal_rename_char_', '');
        const cut = rest.lastIndexOf('_');
        const targetUid = rest.slice(0, cut);
        const idx = parseInt(rest.slice(cut + 1), 10);
        if (targetUid !== interaction.user.id && !isSuperAdmin(interaction.user.id, interaction.memberPermissions)) {
          return interaction.editReply('❌ 你只能改自己的角色名。');
        }

        const newIgn = (interaction.fields.getTextInputValue('new_ign') || '').trim().slice(0, 30);
        if (!newIgn) return interaction.editReply('❌ 角色名稱不能是空的。');

        const r = await fetchProfile(targetUid);
        if (!r.ok) return interaction.editReply(DB_SLOW_MSG);
        const profile = r.data;
        const hit = listCharacters(profile).find(c => c.idx === idx);
        if (!hit) return interaction.editReply('❌ 找不到這隻角色，可能已經被刪掉了。');
        if (hit.ign === newIgn) return interaction.editReply('💡 名字沒有變動。');

        // 重名會讓等級批次更新那條路比對不出來（它是用角色名當 key 的）
        const clash = listCharacters(profile)
          .some(c => c.idx !== idx && c.ign.toLowerCase() === newIgn.toLowerCase());
        if (clash) return interaction.editReply(`❌ 名冊裡已經有「${mdSafe(newIgn)}」了，不能重複。`);

        const payload = { userId: targetUid };
        if (idx === -1) {
          payload.mainIgn = newIgn;
        } else {
          const subs = (profile.subs || []).map(s => ({ ...s }));
          if (!subs[idx]) return interaction.editReply('❌ 找不到這隻分身，可能已經被刪掉了。');
          subs[idx].ign = newIgn;
          if (subs[idx].raw) subs[idx].raw = `${newIgn}/${subs[idx].job}/${subs[idx].level}`;
          payload.subs = subs;
        }

        // merge 一定要加：不加的話整份文件被換掉，突襲進度那些沒列到的欄位會蒸發。
        // 改本尊名稱時，199／200 的紀錄要跟著改名
        await lvWriteWithTransition(targetUid, payload, (before) => ({ patch: idx === -1 ? lv199Rename(before, hit.ign, newIgn) : {} }));

        return await interaction.editReply(
          `✅ 已改名：\`${codeSafe(hit.ign)}\` ➔ \`${codeSafe(newIgn)}\`（${hit.isMain ? '本尊' : '分身'}　${hit.job} Lv.${hit.level}，職業與等級沒有變動）`
          + (targetUid !== interaction.user.id ? `\n👮 這是幫 <@${targetUid}> 改的。` : '')
          + '\n*提醒：已經結算過的排班表、賭局報告存的是當時的名字，不會跟著改。*'
        );
      }

      // 13. 名片新增分身 (含管理員代添)
      if (customId === 'modal_card_add_char') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const ign = interaction.fields.getTextInputValue('add_char_ign').trim();
        const job = pickedJob(interaction, 'add_char_job');
        const level = clampLevel(interaction.fields.getTextInputValue('add_char_level'), '120');
        const targetUid = userChoiceMap.get(`target_add_user_${interaction.user.id}`) || interaction.user.id;
        if (!job) return interaction.editReply(NO_JOB_MSG);

        const profile = await fetchUserDocSafe(targetUid);
        const subs = profile.subs || [];
        if (subs.some(s => s.ign?.toLowerCase() === ign.toLowerCase()) || profile.mainIgn?.toLowerCase() === ign.toLowerCase()) {
          return await interaction.editReply(`⚠️ 角色【**${ign}**】已存在於該成員名冊中，無需重複新增！`);
        }
        subs.push({ ign, job, level, raw: `${ign}/${job}/${level}` });

        await db.collection('member_profiles').doc(targetUid).set({ userId: targetUid, subs }, { merge: true });
        invalidateProfile(targetUid);

        await syncMemberRoles(interaction.guild, targetUid, { ...profile, subs });
        userChoiceMap.delete(`target_add_user_${interaction.user.id}`);
        return await interaction.editReply(`🎉 成功為 <@${targetUid}> 新增分身角色【**${ign}**】(${job} Lv.${level})！對應副職身分組已自動加發！`);
      }

      // 14.【修復】放圖：交接完成備註
      if (customId.startsWith('modal_map_done_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mapId = customId.replace('modal_map_done_', '');
        const note = interaction.fields.getTextInputValue('map_done_note')?.trim() || '無';
        const mapDoc = await db.collection('map_shares').doc(mapId).get();
        if (!mapDoc.exists) return interaction.editReply('❌ 放圖資訊已失效。');
        const mapData = mapDoc.data();

        await db.collection('map_shares').doc(mapId).update({ isFinished: true, finishNote: note });
        await refreshMapMessage(mapId, { ...mapData, isFinished: true, finishNote: note }, interaction);
        return await interaction.editReply('🤝 已標記為交接完成，感謝您的分享！');
      }
    }
  } catch (err) {
    console.error('互動處理錯誤:', err);
    // 千萬不要在這裡叫人「重試」。能走到這裡代表程式在中途爆掉，
    // 而資料庫的寫入通常已經成功了（下注、登記都是先寫再回覆），
    // 叫人重試＝叫人下注兩次。只能請他先去確認。
    const MSG = '⚠️ 這一步出了狀況，但你的動作**可能已經完成了**。\n'
      + '請稍後重新打開面板或名片確認，**不要直接重試**，以免重複送出。';
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: MSG }).catch(() => {});
      } else if (interaction.isRepliable()) {
        await interaction.reply({ content: MSG, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    } catch {}
  } finally {
    // 做完卻沒回任何東西（例如只需要確認按鈕）：把還沒送的 defer 送出去
    await flushDefer().catch(e => console.error('延遲 defer 收尾失敗：', e.message));
  }
});

// ==========================================
// 8. 共用輔助函式 (函式宣告會被提升，可於上方監聽器中使用)
// ==========================================

// 解析使用者輸入的 Buff 字串 -> { 眼: '滿', 速: '20' }
// 揪團成員的「讀 → 改 → 寫」一律走這裡，在 transaction 內拿「現在的」成員來改。
// 以前各處自己 get() 再整份 update({ members })，開團報名瞬間會互相蓋掉。
// mutate(members, live) 直接修改 members 陣列，可 throw 錯誤中止（不會寫入），回傳值原樣帶出。
// 回傳 { live, out }：live 是改完後的整份揪團資料，可直接拿去重繪面板。
async function mutatePartyMembers(pId, mutate) {
  const ref = db.collection('party_trainings').doc(pId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('GONE');
    const live = snap.data();
    const members = (live.members || []).map(m => ({ ...m }));
    const out = mutate(members, live);
    tx.update(ref, { members });
    return { live: { ...live, members }, out };
  });
}

// 記住要設定哪一隻角色，並給出可複選的 Buff 選單
function partyBuffPickPayload(uid, pId, ign) {
  userChoiceMap.set(`buff_charIgn_${uid}`, ign);
  return {
    content: `👉 **【隊伍 Buff 設定】請勾選角色【${ign}】能提供的 Buff 技能：**`,
    components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`party_member_buff_multiselect_${pId}`)
        .setPlaceholder('🔽 點擊複選您可提供的隊伍 Buff （支援複選）')
        .setMinValues(1)
        .setMaxValues(STANDARD_PARTY_BUFFS.length)
        .addOptions(STANDARD_PARTY_BUFFS.map(b => new StringSelectMenuOptionBuilder().setLabel(`✨ ${b}`).setValue(b)))
    )]
  };
}

function parseBuffInput(rawBuffs) {
  const buffs = {};
  if (!rawBuffs) return buffs;
  rawBuffs.split(/[,，、\s/|]+/).forEach(it => {
    const item = it.trim();
    if (!item) return;
    const matchedBuff = STANDARD_PARTY_BUFFS.find(b => item.includes(b));
    if (matchedBuff) {
      buffs[matchedBuff] = item.replace(matchedBuff, '').replace(/[^0-9滿]/g, '') || '滿';
    } else {
      buffs[item.substring(0, 8)] = '滿';
    }
  });
  return buffs;
}

// 統一重繪揪團面板訊息
async function refreshPartyMessage(pId, pData, isFull, interaction = null) {
  if (!pData?.channelId || !pData?.messageId) return false;
  try {
    const ch = await client.channels.fetch(pData.channelId);
    if (!ch?.isTextBased()) throw new Error('頻道不存在或不是文字頻道');
    const m = await ch.messages.fetch(pData.messageId);
    await m.edit({
      embeds: [createPartyEmbed(pData)],
      components: createPartyComponents(pId, pData.isClosed, isFull)
    });
    return true;
  } catch (e) {
    console.error('重繪揪團面板失敗:', e.message);
    await warnRefreshFailed(interaction, '揪團');
    return false;
  }
}

// 統一重繪賭局面板訊息
async function refreshBetMessage(bId, betData, interaction = null) {
  if (!betData?.channelId || !betData?.messageId) return false;
  try {
    const ch = await client.channels.fetch(betData.channelId);
    if (!ch?.isTextBased()) throw new Error('頻道不存在或不是文字頻道');
    const m = await ch.messages.fetch(betData.messageId);
    await m.edit({
      embeds: [createMultiBetEmbed(betData)],
      components: betData.isVoided ? [] : createMultiBetComponents(bId, betData.options, betData.isSettled)
    });
    return true;
  } catch (e) {
    console.error('重繪賭局面板失敗:', e.message);
    await warnRefreshFailed(interaction, '賭局');
    return false;
  }
}

// 建立放圖面板 Embed
function createMapEmbed(mapData) {
  const embed = new EmbedBuilder()
    .setColor(mapData.isFinished ? 0x95A5A6 : (mapData.takerId ? 0xF1C40F : 0x57F287))
    .setTitle(`🗺️【熱門地圖交接/放圖】${mapData.mapName}`)
    .setDescription(
      `👑 放圖者: <@${mapData.creatorId}>\n` +
      `📍 頻道: \`第 ${mapData.channelNum} 頻道\`\n` +
      `⏳ 預計離開: \`${mapData.leaveTime}\`\n` +
      `備註: \`${mapData.note || '無特殊備註'}\`\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `狀態：${mapData.isFinished ? '✅ **已交接完成**' : (mapData.takerId ? `🟡 **已被 <@${mapData.takerId}> 預約**` : '🟢 **開放預約中**')}`
    );
  if (mapData.isFinished && mapData.finishNote && mapData.finishNote !== '無') {
    embed.setFooter({ text: `交接備註：${mapData.finishNote}`.substring(0, 2048) });
  }
  return embed;
}

function createMapComponents(mapId, mapData) {
  if (mapData?.isFinished) return [];
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`map_take_${mapId}`).setLabel('✋ 我要圖 (立即預約)').setStyle(ButtonStyle.Success).setDisabled(!!mapData?.takerId),
      new ButtonBuilder().setCustomId(`map_cancel_${mapId}`).setLabel('❌ 取消預約').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`map_done_${mapId}`).setLabel('🤝 已交接完成').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`map_refresh_${mapId}`).setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`share_map_${mapId}`).setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
    )
  ];
}

// 統一重繪放圖面板訊息
async function refreshMapMessage(mapId, mapData, interaction = null) {
  if (!mapData?.channelId || !mapData?.messageId) return false;
  try {
    const ch = await client.channels.fetch(mapData.channelId);
    if (!ch?.isTextBased()) throw new Error('頻道不存在或不是文字頻道');
    const m = await ch.messages.fetch(mapData.messageId);
    await m.edit({
      embeds: [createMapEmbed(mapData)],
      components: createMapComponents(mapId, mapData)
    });
    return true;
  } catch (e) {
    console.error('重繪放圖面板失敗:', e.message);
    await warnRefreshFailed(interaction, '放圖');
    return false;
  }
}

// ==========================================
// 等級批次更新：一張表單改完名下所有角色
// ==========================================

// 我的名片（含退休狀態與自助切換鈕）
function buildMyCardPayload(d) {
  const subList = (d.subs || []).map((x, i) => `${i + 1}. \`${x.ign}\` (${x.job} Lv.${x.level})`).join('\n') || '無';
  const isWarden = parseInt(d.mainLevel) >= 200;
  const retired = !!d.isRetired;

  const embed = new EmbedBuilder()
    .setColor(retired ? 0x95A5A6 : (isWarden ? 0xF1C40F : 0x3498DB))
    .setTitle(`🪪 冒險家名片 - ${d.nickname ? `[${d.nickname}] ` : ''}${d.mainIgn} ${isWarden ? '👑 [Lv.200 典獄長]' : ''}`)
    .addFields(
      { name: '👑 本尊角色', value: `${d.mainJob} (Lv.${d.mainLevel})`, inline: true },
      { name: '📌 目前狀態', value: retired ? '🚪 已退休' : '🟢 現役中', inline: true },
      { name: `⚔️ 分身角色 (${(d.subs || []).length} 隻)`, value: subList, inline: false }
    );
  if (retired) {
    embed.setFooter({ text: '退休只是個標記：職業身分組與名冊紀錄都保留著，想回鍋隨時點「🔄 我回來了」。' });
  }

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('btn_trigger_wizard_main').setLabel('📝 報到/更新').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('card_btn_update_level').setLabel('🆙 更新等級').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('card_btn_add_char').setLabel('➕ 新增分身').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('card_btn_rename_char').setLabel('✏️ 改角色名').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('card_btn_delete_char').setLabel('🗑️ 刪除分身').setStyle(ButtonStyle.Danger)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('card_btn_raid').setLabel('⚔️ 突襲進度').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('card_btn_roster').setLabel('📋 成員名冊').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('card_btn_retire')
      .setLabel(retired ? '🔄 我回來了 (解除退休)' : '🚪 我要退休')
      .setStyle(retired ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('refresh_card').setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('share_card').setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
  );
  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mn_menu').setLabel('🔔 標記通知設定').setStyle(ButtonStyle.Secondary)
  );
  return { embeds: [embed], components: [row1, row2, row3] };
}

// 同一個遊戲 ID 只保留一筆：後填的覆蓋先填的，並排除與本尊同名的分身。
// 報到精靈每次都是往 subs 後面 push，沒有這道防線就會越積越多重複。
function dedupeSubs(subs, mainIgn) {
  const byIgn = new Map();
  const mainKey = (mainIgn || '').trim().toLowerCase();
  (subs || []).forEach(sub => {
    const ign = (sub?.ign || '').trim();
    if (!ign) return;
    const key = ign.toLowerCase();
    if (mainKey && key === mainKey) return; // 分身跟本尊同名，視為同一隻
    byIgn.set(key, {                        // Map.set 同鍵覆蓋 = 後者勝出
      ign,
      job: sub.job || '主教',
      level: clampLevel(sub.level, '120')   // 最後一道防線：分身寫入一律夾 1~200
    });
  });
  return Array.from(byIgn.values());
}

// 把名冊攤平成 [{ign, job, level, isMain, idx}]
function listCharacters(profile) {
  const out = [];
  if (profile.mainIgn) {
    out.push({ ign: profile.mainIgn, job: profile.mainJob || '冒險家', level: profile.mainLevel || '1', isMain: true, idx: -1 });
  }
  (profile.subs || []).forEach((sub, i) => {
    if (sub?.ign) out.push({ ign: sub.ign, job: sub.job || '冒險家', level: sub.level || '1', isMain: false, idx: i });
  });
  return out;
}

// 改名的選角色清單。本尊用 idx -1，分身用它在 subs 裡的位置。
// 選項值只放 uid 與索引，不放角色名 —— 角色名可能含底線、也可能撐破 100 字上限。
function buildRenamePickRow(targetUid, profile) {
  const chars = listCharacters(profile).slice(0, 25);
  if (!chars.length) return null;
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('select_char_to_rename')
      .setPlaceholder('✏️ 選擇要改名的角色')
      .addOptions(chars.map(c => new StringSelectMenuOptionBuilder()
        .setLabel(`${c.isMain ? '👑' : '⚔️'} ${c.ign}`.substring(0, 100))
        .setDescription(`${c.isMain ? '本尊' : '分身'}　${c.job} Lv.${c.level}`.substring(0, 100))
        .setValue(`ren_${targetUid}_${c.idx}`)))
  );
}

// 建立「一次改完」的表單，舊等級直接預填好
function buildBatchLevelModal(targetUid, profile) {
  const chars = listCharacters(profile);
  // Discord 單一欄位上限 4000 字，正常名冊遠遠用不到，仍做保險截斷
  let body = chars.map(c => `${c.ign}=${c.level}`).join('\n');
  if (body.length > 3900) body = body.slice(0, 3900);

  const modal = new ModalBuilder()
    .setCustomId(`modal_batch_level_${targetUid}`)
    .setTitle('一次更新所有角色等級');
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('batch_levels')
        .setLabel('每行一隻，只改等級數字')
        .setValue(body)
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
    )
  );
  return modal;
}

// 解析「角色名=等級」，容忍 = ＝ : ： 與空白分隔
function parseBatchLevels(raw) {
  const rows = [], bad = [];
  (raw || '').split(/\r?\n/).forEach(line => {
    const t = line.trim();
    if (!t) return;
    let m = t.match(/^(.*)[=＝:：]\s*(\d{1,3})$/);      // 角色名可能含符號，抓最後一個分隔號
    if (!m) m = t.match(/^(.+?)\s+(\d{1,3})$/);         // 也接受用空白分隔
    if (!m) { bad.push(t); return; }
    const ign = m[1].trim();
    const lv = Math.min(200, Math.max(1, parseInt(m[2])));
    if (!ign) { bad.push(t); return; }
    rows.push({ ign, level: String(lv) });
  });
  return { rows, bad };
}

// ===================== 突襲王進度 =====================
const RAID_FREE_CAP = 7;      // 每週免費進入次數
const RAID_SCROLL_CAP = 14;   // 吃了突襲卷：7（免費）+ 7（突襲）
const RAID_RESET_HOUR = 8;    // 每週二 08:00（台北）維護後重置

// 一週的界線 =（台北時間）週二 RAID_RESET_HOUR:00
function raidWeekRange(nowMs = Date.now()) {
  const tpe = new Date(nowMs + TPE_OFFSET_MS);
  const todayReset = tpeWallClockToMs(
    tpe.getUTCFullYear(), tpe.getUTCMonth() + 1, tpe.getUTCDate(), RAID_RESET_HOUR, 0
  );
  let back = (tpe.getUTCDay() - 2 + 7) % 7;        // 週二=0、週三=1 …… 週一=6
  if (back === 0 && nowMs < todayReset) back = 7;  // 還是週二但沒到 08:00 → 仍算上一週
  const startMs = todayReset - back * 86400000;    // 台灣無日光節約，直接減整天
  return { startMs, endMs: startMs + 7 * 86400000 };
}

function raidWeekKey(nowMs = Date.now()) {
  const d = new Date(raidWeekRange(nowMs).startMs + TPE_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function raidMd(ms) {
  const d = new Date(ms + TPE_OFFSET_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

// 名冊 + 本週紀錄合成狀態。跨週的舊紀錄自動視為 0，所以不需要排程歸零，也永遠不會漏跑。
function getRaidState(profile, nowMs = Date.now()) {
  const stored = profile.raid || {};
  const chars = stored.weekKey === raidWeekKey(nowMs) ? (stored.chars || {}) : {};
  const seen = new Set();
  const out = [];
  listCharacters(profile).forEach(c => {
    // 舊資料可能有「分身與本尊同名」的殘留，同名只算一隻：
    // 不然次數會被重複計算，選單也會出現重複的 value 讓 Discord 退掉整個訊息。
    const key = (c.ign || '').trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const rec = chars[c.ign] || {};
    const cap = (parseInt(rec.cap) || 0) > RAID_FREE_CAP ? RAID_SCROLL_CAP : RAID_FREE_CAP;
    const used = Math.min(Math.max(parseInt(rec.used) || 0, 0), cap);
    out.push({ ign: c.ign, job: c.job, level: c.level, isMain: c.isMain, used, cap });
  });
  return out;
}

// 三種狀態：❗還沒打 / 🔸打一半 / ✅打滿。rank 用來把沒打的排到最前面。
// 吃卷（上限 14）不另外標示，直接看分母。
function raidRowInfo(c) {
  if (c.used >= c.cap) return { icon: '✅', rank: 2 };
  if (c.used === 0) return { icon: '❗', rank: 0 };
  return { icon: '🔸', rank: 1 };
}

function raidSummary(rows) {
  return {
    used: rows.reduce((a, c) => a + c.used, 0),
    cap: rows.reduce((a, c) => a + c.cap, 0),
    untouched: rows.filter(c => c.used === 0).length,
    done: rows.filter(c => c.used >= c.cap).length,
    total: rows.length
  };
}

function raidCharsMap(rows) {
  const out = {};
  rows.forEach(c => { out[c.ign] = { used: c.used, cap: c.cap }; });
  return out;
}

// 用 update 整塊覆蓋 raid 欄位，改過名字的舊角色不會殘留
async function saveRaidState(targetUid, rows, nowMs = Date.now()) {
  if (!db) return;
  const raid = { weekKey: raidWeekKey(nowMs), chars: raidCharsMap(rows), updatedAt: Date.now() };
  const ref = db.collection('member_profiles').doc(targetUid);
  try { await ref.update({ raid }); }
  catch { await ref.set({ userId: targetUid, raid }, { merge: true }); }
  invalidateProfile(targetUid);
}

function buildRaidPayload(profile, displayName, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const rows = getRaidState(profile, nowMs);
  const { startMs, endMs } = raidWeekRange(nowMs);

  if (!rows.length) {
    return {
      embeds: [new EmbedBuilder().setColor(0x95A5A6).setTitle('⚔️ 突襲王進度')
        .setDescription('名冊裡還沒有角色，先用 \`/名冊\` 完成報到吧！')],
      components: []
    };
  }

  // 還沒打的排最前面，角色多的人一眼就看到該補哪隻
  const sorted = rows.map(c => ({ c, i: raidRowInfo(c) })).sort((a, b) => a.i.rank - b.i.rank);
  const lines = sorted.map(({ c, i }) =>
    `${i.icon} **${c.ign}**　${c.job} Lv.${c.level}　\`${c.used} / ${c.cap}\``
  );

  const s = raidSummary(rows);
  let desc = lines.join('\n');
  if (desc.length > 3400) desc = desc.slice(0, 3400) + '\n…（角色太多，先列到這裡）';
  desc += `\n${PANEL_DIV}\n`
    + `\`\`\`ansi\n${ansiBar(s.used, s.cap)}\n\`\`\`\n`
    + `總計 **${s.used} / ${s.cap} 次**　‧　`
    + (s.untouched ? `還有 **${s.untouched}** 隻沒打` : '每隻都開工了 👍')
    + `\n⏳ <t:${Math.floor(endMs / 1000)}:R>重置（週二 ${String(RAID_RESET_HOUR).padStart(2, '0')}:00）`;

  const embed = new EmbedBuilder()
    .setColor(s.untouched ? 0xE67E22 : (s.done === s.total ? 0x57F287 : 0x5865F2))
    .setTitle(`⚔️ 突襲王進度${displayName ? ` - ${displayName}` : ''}`)
    .setDescription(desc)
    .setFooter({ text: `本週 ${raidMd(startMs)} ~ ${raidMd(endMs)}` });

  const components = [];
  if (!opts.readonly) {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('raid_btn_update').setLabel('📝 批次更新').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('raid_btn_reset').setLabel('🔄 重設本週').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('refresh_raid').setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('share_raid').setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
    );
    if (opts.isAdmin) {
      row.addComponents(
        new ButtonBuilder().setCustomId('raid_btn_admin_all').setLabel('👥 全體進度').setStyle(ButtonStyle.Danger)
      );
    }
    components.push(row);

    // 快速登記：只列還沒打滿的角色（選單上限 25 個選項）
    const pending = sorted.filter(({ c }) => c.used < c.cap).slice(0, 25);
    if (pending.length) {
      const options = pending.map(({ c }) => {
        const to = Math.min(c.used + RAID_FREE_CAP, c.cap);
        return new StringSelectMenuOptionBuilder()
          .setLabel(`${c.ign}（${c.used} ➔ ${to} / ${c.cap}）`.slice(0, 100))
          .setDescription(`${c.job} Lv.${c.level}`.slice(0, 100))
          .setValue(c.ign.slice(0, 100));
      });
      components.push(new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('raid_sel_plus7')
          .setPlaceholder(`➕ 打完 ${RAID_FREE_CAP} 場 → 選角色記上`)
          .addOptions(options)
      ));
    }
  }
  // 行程是私人的：只有 raidPanel 會傳 schedules 進來，分享與管理員檢視都不帶
  if (opts.schedules === undefined || opts.readonly) return { embeds: [embed], components };
  return { embeds: [embed, rsEmbed(opts.schedules)], components: rsComponents(components, rows, opts) };
}

// ===================== 突襲行程（私訊提醒） =====================
// raid_schedules：{ userId, boss, chars[], startMs, sent30, sent5 }。行程只給本人看。
const RS_COLLECTION = 'raid_schedules';
const RS_MAX = 20;                    // 每人未來的行程上限（取消選單最多 25 個選項）
const RS_MAX_AHEAD_MS = 60 * 86400000;
const RS_KEEP_MS = 86400000;          // 開打後留 24 小時再清

// 開面板：進度＋自己的行程。讀不到行程時傳 null，面板會明講，不會假裝沒有行程
async function raidPanel(interaction, profile, extra = {}) {
  const schedules = await rsList(interaction.user.id).catch(e => { console.error('讀取突襲行程失敗:', e.message); return null; });
  const payload = buildRaidPayload(profile, profile.nickname || profile.mainIgn, {
    isAdmin: isSuperAdmin(interaction.user.id, interaction.memberPermissions), schedules, ...extra
  });
  // 清掉面板上方的舊提示（例如「已記下」），不然取消行程後那句話還留著
  return { content: '', ...payload };
}

async function rsList(uid, nowMs = Date.now()) {
  const snap = await withTimeout(db.collection(RS_COLLECTION).where('userId', '==', uid).get(), PROFILE_SLOW_MS);
  return snap.docs.map(d => ({ ...d.data(), id: d.id }))
    .filter(s => s.startMs > nowMs).sort((a, b) => a.startMs - b.startMs);
}

function rsWhen(ms) { return `${rotDayLabel(ms)} ${tpeClock(ms).slice(0, 5)}`; }
function rsChars(chars) {
  const list = (chars || []).map(c => `\`${codeSafe(c)}\``);
  return list.slice(0, 5).join('、') + (list.length > 5 ? ` 等 ${list.length} 隻` : '');
}

function rsEmbed(schedules) {
  const embed = new EmbedBuilder().setColor(0x5865F2).setTitle('📅 接下來的行程')
    .setFooter({ text: '只有你看得到　‧　開打前 30 分鐘與 5 分鐘會私訊你' });
  if (!schedules) return embed.setDescription('⚠️ 行程暫時讀不到，請按「🔄 即時更新」再試一次。');
  if (!schedules.length) return embed.setDescription('還沒有行程。按「📅 新增行程」記下幾點打什麼王，時間快到我會私訊你。');
  const lines = [];
  let used = 0;
  for (const s of schedules) {
    const line = `\`${rsWhen(s.startMs)}\`　**${mdSafe(s.boss)}**　${rsChars(s.chars)}`;
    if (used + line.length > 1800) break;
    lines.push(line); used += line.length + 1;
  }
  if (lines.length < schedules.length) lines.push(`…還有 ${schedules.length - lines.length} 筆`);
  return embed.setDescription(lines.join('\n'));
}

// mode：'pick' 選角色、'cancel' 選要取消的行程；平常則在面板下面多一排行程按鈕
function rsComponents(components, rows, { schedules, mode }) {
  const back = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('refresh_raid').setLabel('↩️ 返回').setStyle(ButtonStyle.Secondary));
  if (mode === 'pick') {
    const options = rows.slice(0, 25).map((c, i) => new StringSelectMenuOptionBuilder()
      .setLabel(c.ign.slice(0, 100)).setDescription(`${c.job} Lv.${c.level}`.slice(0, 100)).setValue(String(i)));
    return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('rs_pick')
      .setPlaceholder('🔽 這次用哪隻角色打？可多選').setMinValues(1).setMaxValues(options.length).addOptions(options)), back];
  }
  if (mode === 'cancel' && schedules?.length) {
    const options = schedules.slice(0, 25).map(s => new StringSelectMenuOptionBuilder()
      .setLabel(`${rsWhen(s.startMs)}　${s.boss}`.slice(0, 100))
      .setDescription((s.chars || []).join('、').slice(0, 100) || '—').setValue(s.id));
    return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('rs_del')
      .setPlaceholder('🗑️ 選要取消的行程，可多選').setMinValues(1).setMaxValues(options.length).addOptions(options)), back];
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('rs_add').setLabel('📅 新增行程').setStyle(ButtonStyle.Success));
  if (schedules?.length) row.addComponents(
    new ButtonBuilder().setCustomId('rs_cancel').setLabel('🗑️ 取消行程').setStyle(ButtonStyle.Secondary));
  return [...components, row];
}

// where：p＝從自己的私密面板來（送出後更新同一張）；u＝從公開公告來（送出後另開私密訊息）
// 角色用名冊順序放在表單代號裡：舊版手機看不到表單內的下拉選單，所以角色要在表單之前選好
function rsModal(where, idxs) {
  return new ModalBuilder().setCustomId(`modal_rs_${where}_${idxs.join('.')}`).setTitle('記突襲行程').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('rs_boss').setLabel('打什麼突襲王')
      .setPlaceholder('例如：女神、樹王、困難炎魔').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(30)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('rs_when').setLabel('什麼時候（台北時間，24 小時制）')
      .setPlaceholder('例如 12/25 21:00　或　21:00').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20)));
}

// 回傳毫秒；看不懂回 null。只填時間而且已經過了＝明天；沒寫年份又差了半年以上＝明年
function rsParseWhen(raw, nowMs = Date.now()) {
  const str = String(raw || '').normalize('NFKC').trim();
  let ms = rotParseWhen(str, nowMs, false);
  if (ms === null) return null;
  if (ms <= nowMs) {
    if (/^\d{1,2}:\d{2}$/.test(str)) ms += 86400000;
    else if (!/^\d{4}/.test(str) && nowMs - ms > 180 * 86400000) ms = rotParseWhen(`${tpeToday(nowMs).year + 1}/${str}`, nowMs, false);
  }
  return ms;
}

async function rsHandleButton(interaction) {
  const fromPublic = interaction.customId === 'rs_open';
  if (interaction.customId === 'rs_cancel') {
    await interaction.deferUpdate();
    const r = await fetchProfile(interaction.user.id);
    if (!r.ok) return await interaction.followUp({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
    return await interaction.editReply(await raidPanel(interaction, r.data, { mode: 'cancel' }));
  }
  // 可能要直接跳表單，跳之前不能 defer，所以走快速讀取
  const r = await fetchProfileFast(interaction.user.id);
  if (!r.ok) return await interaction.reply({ content: DB_SLOW_MSG, flags: MessageFlags.Ephemeral });
  const rows = getRaidState(r.data);
  if (!rows.length) {
    return await interaction.reply({ content: '📜 您還沒有名冊資料，請先用 `/名冊` 完成報到！', flags: MessageFlags.Ephemeral });
  }
  if (rows.length === 1) return await interaction.showModal(rsModal(fromPublic ? 'u' : 'p', [0]));
  if (fromPublic) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  else await interaction.deferUpdate();
  return await interaction.editReply(await raidPanel(interaction, r.data, { mode: 'pick' }));
}

async function rsHandleSelect(interaction) {
  if (interaction.customId === 'rs_pick') {
    return await interaction.showModal(rsModal('p', [...interaction.values].sort((a, b) => a - b)));
  }
  await interaction.deferUpdate();
  let removed = 0;
  try {
    for (const id of interaction.values) {
      const ref = db.collection(RS_COLLECTION).doc(id);
      const doc = await ref.get();
      if (!doc.exists || doc.data().userId !== interaction.user.id) continue;   // 只能刪自己的
      await ref.delete();
      removed++;
    }
  } catch (e) {
    console.error('取消突襲行程失敗:', e.message);
    return await interaction.followUp({ content: `❌ 沒有全部取消成功（已取消 ${removed} 筆），請再試一次。`, flags: MessageFlags.Ephemeral });
  }
  const r = await fetchProfile(interaction.user.id);
  if (r.ok) await interaction.editReply(await raidPanel(interaction, r.data));
  return await interaction.followUp({ content: `🗑️ 已取消 ${removed} 筆行程，不會再提醒。`, flags: MessageFlags.Ephemeral });
}

async function rsHandleModal(interaction) {
  const [, where, idxStr] = interaction.customId.match(/^modal_rs_([pu])_([\d.]+)$/) || [];
  const onPanel = where === 'p';
  if (onPanel) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const fail = (msg) => onPanel
    ? interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral })
    : interaction.editReply({ content: msg });

  const uid = interaction.user.id;
  const boss = interaction.fields.getTextInputValue('rs_boss').replace(/\s+/g, ' ').trim();
  const rawWhen = interaction.fields.getTextInputValue('rs_when');
  const now = Date.now();
  const startMs = rsParseWhen(rawWhen, now);
  const again = '這次**沒有存**，請重新操作。';
  if (!boss) return await fail(`❌ 沒有填突襲王名稱。${again}`);
  if (startMs === null) return await fail(`❌ 看不懂時間「${mdSafe(rawWhen)}」。請寫成 \`12/25 21:00\` 或 \`21:00\`。${again}`);
  if (startMs <= now) return await fail(`❌ ${rsWhen(startMs)} 已經過了。${again}`);
  if (startMs - now > RS_MAX_AHEAD_MS) return await fail(`❌ 最遠只能記 60 天內的行程，你填的是 ${rsWhen(startMs)}。${again}`);

  const r = await fetchProfile(uid);
  if (!r.ok) return await fail(DB_SLOW_MSG);
  const rows = getRaidState(r.data);
  const picked = (idxStr || '').split('.').map(i => rows[+i]?.ign).filter(Boolean);
  if (!picked.length) return await fail(`❌ 找不到選的角色，名冊可能剛剛改過。${again}`);

  let chars;
  try {
    const mine = await rsList(uid, now);
    // 同一個人、同時間、同一隻王固定是同一筆：連按兩次不會變兩筆，分次登記則把角色併進去
    const id = `${uid}_${startMs}_${encodeURIComponent(boss.toLowerCase())}`;
    if (mine.length >= RS_MAX && !mine.some(s => s.id === id)) {
      return await fail(`❌ 每個人最多記 ${RS_MAX} 筆行程，請先取消不用的。${again}`);
    }
    const ref = db.collection(RS_COLLECTION).doc(id);
    chars = await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const old = doc.exists ? doc.data() : null;
      const all = [...new Set([...(old?.chars || []), ...picked])];
      tx.set(ref, {
        userId: uid, boss, chars: all, startMs, createdAt: old?.createdAt || now,
        sent30: old ? !!old.sent30 : startMs - now <= 30 * 60000,   // 已經不到 30 分鐘：只剩 5 分鐘那次
        sent5: !!old?.sent5
      });
      return all;
    });
  } catch (e) {
    console.error('突襲行程寫入失敗:', e.message);
    return await fail(`❌ 資料庫沒有回應，${again}`);
  }

  let told = false;
  try {
    await interaction.user.send(`✅ **已記下突襲行程**\n${rsWhen(startMs)}　**${mdSafe(boss)}**　${rsChars(chars)}\n開打前我會在這裡提醒你。`);
    told = true;
  } catch { /* 對方關私訊：行程照存，下面要講清楚 */ }
  const note = `✅ 已記下：${rsWhen(startMs)}　**${mdSafe(boss)}**　${rsChars(chars)}\n`
    + (told ? '📨 已私訊你確認，開打前會再提醒。'
      : '⚠️ **私訊沒送到你，到時候也會收不到提醒。** 請到伺服器的「隱私設定」打開「私人訊息」。');
  const panel = await raidPanel(interaction, r.data);
  if (!onPanel) return await interaction.editReply({ ...panel, content: note });
  await interaction.editReply(panel);
  return await interaction.followUp({ content: note, flags: MessageFlags.Ephemeral });
}

async function rsTick() {
  if (!db) return;
  try {
    const now = Date.now();
    // 兩端都要限制：只讀 30 分鐘內要開打的，過去的不能每分鐘重讀（會燒 Firestore 免費額度）
    const snap = await db.collection(RS_COLLECTION)
      .where('startMs', '>', now).where('startMs', '<=', now + 30 * 60000).get();
    await Promise.all(snap.docs.map(d => rsRemind(d.ref, now).catch(e => console.error('突襲行程提醒失敗:', e.message))));
  } catch (e) { console.error('突襲行程提醒異常:', e.message); }
}

async function rsRemind(ref, now) {
  // 先在 transaction 裡搶到「這次由我發」再發，部署時新舊兩個機器人重疊也只會發一次
  const hit = await db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists) return null;                       // 剛被取消
    const s = doc.data(), left = s.startMs - now;
    if (left <= 0 || left > 30 * 60000) return null;
    const flag = left <= 5 * 60000 ? 'sent5' : 'sent30';
    if (s[flag]) return null;
    tx.update(ref, { [flag]: true });
    return { s, flag, min: Math.ceil(left / 60000) };
  });
  if (!hit) return;
  const { s, flag, min } = hit;
  try {
    const u = await client.users.fetch(s.userId);
    await u.send(`⏰ **${min} 分鐘後打 ${mdSafe(s.boss)}**\n${rsWhen(s.startMs)}　${rsChars(s.chars)}`);
  } catch (e) {
    if (e.code === 50007) return;                       // 對方關私訊，重試也沒用
    console.error('突襲行程私訊失敗，下一分鐘再試:', e.message);
    await ref.update({ [flag]: false }).catch(() => {});
  }
}

async function rsCleanup() {
  try {
    const cutoff = Date.now() - RS_KEEP_MS;
    const snap = await db.collection(RS_COLLECTION).where('startMs', '<', cutoff).limit(300).get();
    for (const doc of snap.docs) if (doc.data().startMs < cutoff) await doc.ref.delete().catch(() => {});
  } catch (e) { console.error('清理突襲行程異常:', e.message); }
}

// ===================== 被標記／被回覆的私訊通知 =====================
// 預設開啟，個人可關。設定獨立存 notify_prefs：沒報到的人也能關，不可在名冊產生半套資料。
const MN_COLLECTION = 'notify_prefs';
const MN_COOLDOWN_MS = 5 * 60000;     // 同一人在同頻道標同一對象，5 分鐘只通知一次
const MN_PREF_TTL_MS = 10 * 60000;
const MN_BLOCKED_MS = 60 * 60000;     // 對方關了私訊：一小時內不再試
const MN_MAX_TARGETS = 20;
const MN_LAST = new Map();
const MN_PREFS = new Map();
const MN_BLOCKED = new Map();

async function mnIsOff(uid, fresh = false) {
  const hit = MN_PREFS.get(uid);
  if (!fresh && hit && Date.now() - hit.at < MN_PREF_TTL_MS) return hit.off;
  const doc = await withTimeout(db.collection(MN_COLLECTION).doc(uid).get(), PROFILE_SLOW_MS);
  const off = !!(doc.exists && doc.data().mentionOff);
  MN_PREFS.set(uid, { off, at: Date.now() });
  return off;
}

async function mnHandleMessage(message) {
  if (!db || !message.guild || message.author?.bot || message.webhookId) return;
  if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return;
  const replied = message.type === MessageType.Reply ? message.mentions.repliedUser : null;
  const targets = new Map(message.mentions.users);
  if (replied) targets.set(replied.id, replied);        // 回覆時關掉 ping，mentions 裡不會有他

  const now = Date.now();
  if (MN_LAST.size > 2000) for (const [k, t] of MN_LAST) if (now - t > MN_COOLDOWN_MS) MN_LAST.delete(k);
  let n = 0;
  for (const u of targets.values()) {
    if (u.bot || u.id === message.author.id) continue;
    if (++n > MN_MAX_TARGETS) break;
    const key = `${u.id}:${message.author.id}:${message.channelId}`;
    if (now - (MN_LAST.get(key) || 0) < MN_COOLDOWN_MS || now - (MN_BLOCKED.get(u.id) || 0) < MN_BLOCKED_MS) continue;
    MN_LAST.set(key, now);
    await mnNotify(message, u, replied?.id === u.id).catch(e => console.error(`標記通知失敗（${u.id}）：`, e.message));
  }
}

async function mnNotify(message, target, isReply) {
  if (await mnIsOff(target.id)) return;                 // 讀不到設定會丟錯 → 不發，不打擾可能已關閉的人
  const member = await message.guild.members.fetch(target.id).catch(() => null);
  if (!member || !message.channel?.permissionsFor?.(member)?.has(PermissionFlagsBits.ViewChannel)) return;
  const who = mdSafe(message.member?.displayName || message.author.username);
  const embed = new EmbedBuilder().setColor(0xFFA500).setTitle('🔔 叩叩叩叩！')
    .setDescription(`**${who}** 在 **#${mdSafe(message.channel.name)}** ${isReply ? '回覆了你 💬' : '標記了你 🚩'}\n\n`
      + `👉 **[點擊這裡快速跳轉過去查看](${message.url})**`)
    .setFooter({ text: 'Auto-Bot 訊息通知' }).setTimestamp(message.createdTimestamp);
  try {
    await member.send({ embeds: [embed], components: [mnRow('mn_', false)] });
  } catch (e) {
    if (e.code !== 50007) throw e;
    MN_BLOCKED.set(target.id, Date.now());
  }
}

function mnRow(prefix, off) {
  return new ActionRowBuilder().addComponents(off
    ? new ButtonBuilder().setCustomId(`${prefix}on`).setLabel('🔔 重新開啟標記通知').setStyle(ButtonStyle.Success)
    : new ButtonBuilder().setCustomId(`${prefix}off`).setLabel('🔕 關閉標記通知').setStyle(ButtonStyle.Secondary));
}

function mnSettingPayload(off) {
  return {
    content: `🔔 **標記通知：${off ? '已關閉' : '開啟中'}**\n有人標記你或回覆你的訊息時，機器人會私訊你，附上跳轉連結。`,
    components: [mnRow('mn_set_', off)]
  };
}

// mn_menu：名冊裡的設定頁；mn_set_on/off：在設定頁切換；mn_on/off：在私訊通知上切換
async function mnHandleButton(interaction) {
  const id = interaction.customId, uid = interaction.user.id;
  if (id === 'mn_menu') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let off;
    try { off = await mnIsOff(uid, true); }
    catch (e) { console.error('讀取標記通知設定失敗:', e.message); return await interaction.editReply(DB_SLOW_MSG); }
    return await interaction.editReply(mnSettingPayload(off));
  }
  await interaction.deferUpdate();
  const off = id.endsWith('off');
  try {
    await db.collection(MN_COLLECTION).doc(uid).set({ mentionOff: off, updatedAt: Date.now() }, { merge: true });
  } catch (e) {
    console.error('標記通知設定寫入失敗:', e.message);
    return await interaction.followUp({ content: '❌ 設定沒有存成功，請再按一次。', flags: MessageFlags.Ephemeral });
  }
  MN_PREFS.set(uid, { off, at: Date.now() });
  if (id.startsWith('mn_set_')) return await interaction.editReply(mnSettingPayload(off));
  return await interaction.editReply({
    content: off ? '🔕 已關閉標記通知。想再打開，按下面的按鈕，或到 `/名冊` →「標記通知設定」。' : '🔔 標記通知已開啟。',
    components: [mnRow('mn_', off)]
  });
}


// 批次表單：已用次數與上限都預填好，把 7 改成 14 就等於註記吃了突襲卷
function buildRaidModal(targetUid, profile, nowMs = Date.now()) {
  const rows = getRaidState(profile, nowMs);
  let body = rows.map(c => `${c.ign}=${c.used}/${c.cap}`).join('\n');
  if (body.length > 3900) body = body.slice(0, 3900);

  const modal = new ModalBuilder()
    .setCustomId(`modal_raid_batch_${targetUid}`)
    .setTitle('更新本週突襲進入次數');
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('raid_rows')
        .setLabel('每行一隻：角色=已用/上限')
        .setPlaceholder('例：沁霜=3/7　‧　吃了突襲卷就把 7 改成 14')
        .setValue(body)
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
    )
  );
  return modal;
}

// 容忍「角色=3/7」「角色=3」「角色 3/7」「角色 3」，分隔號 = ＝ : ： / ／ 都接受
function parseRaidBatch(raw) {
  const rows = [], bad = [];
  (raw || '').split(/\r?\n/).forEach(line => {
    const t = line.trim();
    if (!t) return;
    let m = t.match(/^(.*)[=＝:：]\s*(\d{1,3})\s*[\/／]\s*(\d{1,3})$/);
    if (!m) m = t.match(/^(.+?)\s+(\d{1,3})\s*[\/／]\s*(\d{1,3})$/);
    if (m) { rows.push({ ign: m[1].trim(), used: parseInt(m[2]), cap: parseInt(m[3]) }); return; }
    m = t.match(/^(.*)[=＝:：]\s*(\d{1,3})$/);
    if (!m) m = t.match(/^(.+?)\s+(\d{1,3})$/);
    if (m) { rows.push({ ign: m[1].trim(), used: parseInt(m[2]), cap: null }); return; }
    bad.push(t);
  });
  return { rows: rows.filter(r => r.ign), bad };
}

// 管理員：全體進度總覽（退休者不列入，他們本來就沒在玩）
async function buildRaidAdminOverview(nowMs = Date.now()) {
  if (!db) {
    return { embeds: [new EmbedBuilder().setColor(0xED4245).setTitle('👥【全體突襲王進度】').setDescription('❌ 資料庫未連線。')], components: [] };
  }
  const snap = await db.collection('member_profiles').get();
  const list = [];
  let retiredCount = 0;

  snap.forEach(doc => {
    const d = doc.data();
    if (!d.mainIgn && !(d.subs || []).length) return;
    if (d.isRetired) { retiredCount++; return; }
    const rows = getRaidState(d, nowMs);
    if (!rows.length) return;
    list.push({ uid: doc.id, ...raidSummary(rows) });
  });

  // 沒打的角色數多的排前面，同數再比完成率
  list.sort((a, b) => (b.untouched - a.untouched) || (a.used / a.cap - b.used / b.cap));

  const lines = list.map(m => {
    const icon = m.untouched ? '❗' : (m.done === m.total ? '✅' : '🔸');
    const tail = m.untouched ? `**${m.untouched}** 隻還沒打` : `${m.done}/${m.total} 隻打滿`;
    return `${icon} <@${m.uid}>　\`${m.used} / ${m.cap} 次\`　${tail}`;
  });

  let cut = 0;
  while (lines.join('\n').length > 3400 && lines.length) { lines.pop(); cut++; }
  let desc = lines.join('\n') || '目前沒有任何現役成員的名冊資料。';
  if (cut) desc += `\n…其餘 ${cut} 位未列出`;

  const t = list.reduce((a, m) => ({
    used: a.used + m.used, cap: a.cap + m.cap, untouched: a.untouched + m.untouched
  }), { used: 0, cap: 0, untouched: 0 });

  const { startMs, endMs } = raidWeekRange(nowMs);
  desc += '\n━━━━━━━━━━━━━━━━━━━━\n'
    + `現役成員 **${list.length}** 位　‧　全體 **${t.used} / ${t.cap} 次**　‧　還沒開工的角色 **${t.untouched}** 隻`
    + `\n⏳ 距離重置：<t:${Math.floor(endMs / 1000)}:R>`;

  const embed = new EmbedBuilder()
    .setColor(0xE74C3C)
    .setTitle('👥【全體突襲王進度】')
    .setDescription(desc)
    .setFooter({ text: `本週 ${raidMd(startMs)} ~ ${raidMd(endMs)}　‧　已退休 ${retiredCount} 位不列入` });

  const btnRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('refresh_raid_all').setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('share_raid_all').setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
  );
  const row = new ActionRowBuilder().addComponents(
    new UserSelectMenuBuilder().setCustomId('admin_raid_pick_user')
      .setPlaceholder('🔍 看某一位成員的每隻角色明細').setMinValues(1).setMaxValues(1)
  );
  return { embeds: [embed], components: [btnRow, row] };
}

// ===================== 熱門地圖排隊（輪流接圖排班表） =====================
const ROT_SPAN_HOURS = 48;          // 預設涵蓋 48 小時，開表時可自訂
const ROT_MIN_SPAN_H = 1, ROT_MAX_SPAN_H = 48;    // 1 ~ 48 小時
const ROT_SPLIT_EVEN = 'even', ROT_SPLIT_TIME = 'time', ROT_SPLIT_NONE = 'none';
const ROT_MAX_PER_SLOT = 5;         // 團練時同一格最多幾個人
const ROT_BACKFILL_MS = 12 * 3600000;   // 只填 HH:mm 時，往前 12 小時內都算今天
const ROT_SLOT_MIN = 30;            // 一格固定 30 分鐘（不開放自訂）
const ROT_DESC_BUDGET = 3200;       // 留給表格的字數，其餘讓給標題、狀態列與圖例
const ROT_COL_HOURS = 12;           // 行事曆一欄涵蓋幾小時
const ROT_MAX_COLS = 4;             // 最多幾欄（12 小時 × 4 = 48 小時）
const ROT_PRE_NOTIFY_MS = 30 * 60000;   // 輪到自己前 30 分鐘提醒一次
const ROT_COLORS = [31, 32, 33, 34, 35, 36];   // ANSI 前景色：紅 綠 黃 藍 洋紅 青
const ROT_WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
// 舊資料可能有別的時段長度，所以畫表的程式仍然一律讀 rot.slotMinutes，
// 不要寫死成 60，否則以前開的表會整個錯位。

// 把起點對齊到「台北午夜起算的整格」，這樣 20:00、21:00 這種漂亮的邊界才會出現
function rotAlignStart(nowMs, slotMinutes) {
  const t = tpeToday(nowMs);
  const midnight = tpeWallClockToMs(t.year, t.month, t.day, 0, 0);
  const slotMs = slotMinutes * 60000;
  return midnight + Math.floor((nowMs - midnight) / slotMs) * slotMs;
}

// 接受 "20:00"、"10/28 20:00"、"2026-10-28 20:00" 三種寫法，一律當台北時間。
// 只給時間而該時刻已過 → 視為明天的同一時刻（半夜開表說「08:00」指的是早上）。
function rotParseWhen(input, nowMs = Date.now(), assumeFuture = true) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const t = tpeToday(nowMs);

  let y = t.year, mo = t.month, d = t.day, hh = null, mi = 0;
  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[\s　]+(\d{1,2}):(\d{2})$/);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; hh = +m[4]; mi = +m[5]; }
  if (hh === null) {
    m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[\s　]+(\d{1,2}):(\d{2})$/);
    if (m) { mo = +m[1]; d = +m[2]; hh = +m[3]; mi = +m[4]; }
  }
  if (hh === null) {
    m = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (m) { hh = +m[1]; mi = +m[2]; }
  }
  if (hh === null || hh > 23 || mi > 59 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  // 日期要真的存在：2/30 不能被 Date.UTC 悄悄進位成 3/2
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;

  let ms = tpeWallClockToMs(y, mo, d, hh, mi);
  // 只填了時間而且已經過了：12 小時內當作「今天稍早」（10:00 開表要補登 09:30 的圖），
  // 更早才推到明天（半夜兩點說「08:00」指的是早上）。有填日期就完全照填的走。
  if (assumeFuture && /^\d{1,2}:\d{2}$/.test(raw) && ms <= nowMs) {
    if (nowMs - ms > ROT_BACKFILL_MS) ms += 86400000;
  }
  return ms;
}

// 跳表單前不能 defer（Discord 規定），但表單要預填現有內容就得先讀資料庫。
// 所以排班表也做一層快取：讀過就記著，寫入時更新，跳表單時直接拿。
const ROT_CACHE = new Map();
function cacheRot(id, data) { if (id && data) ROT_CACHE.set(id, { data, at: Date.now() }); }
async function fetchRotFast(id) {
  const hit = ROT_CACHE.get(id);
  if (hit && Date.now() - hit.at < 120000) return hit.data;
  if (!db) return null;
  try {
    const doc = await withTimeout(db.collection('map_rotations').doc(id).get(), 2200);
    if (!doc?.exists) return null;
    cacheRot(id, doc.data());
    return doc.data();
  } catch (e) {
    console.error('讀取排班表失敗:', e.message);
    return hit?.data || null;
  }
}

// 一律透過這個取時段長度：萬一舊資料缺了這個欄位，整張表會變成空白卻不報錯
function rotSlotLen(rot) { return (parseInt(rot?.slotMinutes) || ROT_SLOT_MIN); }
// 提前開表時頻道常常還沒決定，所以 0 要顯示成「頻道未定」而不是「第 0 頻道」
function rotChanLabel(rot) {
  return rot?.channelNum > 0 ? `頻道：${rot.channelNum} 頻道` : '頻道：未定';
}
function rotSlotMs(rot, idx) { return rot.startMs + idx * rotSlotLen(rot) * 60000; }
function rotCurrentIndex(rot, nowMs = Date.now()) {
  return Math.floor((nowMs - rot.startMs) / (rotSlotLen(rot) * 60000));
}
// 一格可以站多個人（團練）。舊資料存成 { userId, ign }，新資料存成 { users: [...] }，
// 全部讀取一律走這裡攤平成陣列，呼叫端不用管是哪種格式。
function rotSlotUsers(rot, idx) {
  const raw = (rot.slots || {})[String(idx)];
  if (!raw) return [];
  if (Array.isArray(raw.users)) return raw.users.filter(u => u?.userId);
  return raw.userId ? [{ userId: raw.userId, ign: raw.ign }] : [];
}
function rotSlotOf(rot, idx) { return rotSlotUsers(rot, idx)[0] || null; }
function rotHasUser(rot, idx, uid) { return rotSlotUsers(rot, idx).some(u => u.userId === uid); }
function rotSetSlot(slots, idx, users) {
  const next = { ...(slots || {}) };
  if (!users.length) delete next[String(idx)];
  else next[String(idx)] = { users };
  return next;
}
function rotTimeLabel(ms) {
  const d = new Date(ms + TPE_OFFSET_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}
function rotDayLabel(ms) {
  const d = new Date(ms + TPE_OFFSET_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} (${ROT_WEEKDAY[d.getUTCDay()]})`;
}
function rotSlotLabel(rot, idx) {
  const a = rotSlotMs(rot, idx), b = a + rotSlotLen(rot) * 60000;
  return `${rotTimeLabel(a)} ~ ${rotTimeLabel(b)}`;
}

// 這張表裡出現過的人依「第一次出現的順序」配色，有人取消也不會整排跳色
// 配色在「第一次認領」時就鎖定並存進文件。
// 若改成每次依現有順序重算，有人取消整排顏色就會跟著跳掉，看起來像換了一批人。
function rotAssignColor(rot, userId) {
  const colors = { ...(rot.colors || {}) };
  if (colors[userId]) return colors;
  const used = new Set(Object.values(colors).map(Number));
  colors[userId] = ROT_COLORS.find(c => !used.has(c)) || ROT_COLORS[Object.keys(colors).length % ROT_COLORS.length];
  return colors;
}
function rotColorMap(rot) {
  return new Map(Object.entries(rot.colors || {}).map(([k, v]) => [k, Number(v)]));
}

function rotEmptyIndexes(rot, nowMs = Date.now()) {
  const from = Math.max(0, rotCurrentIndex(rot, nowMs));
  const out = [];
  for (let i = from; i < rot.slotCount; i++) if (!rotSlotUsers(rot, i).length) out.push(i);
  return out;
}

// 可以登記的格子：空的都能排；開了團練的話，未滿的格子也能併進去
function rotPickableIndexes(rot, userId, nowMs = Date.now(), includePast = false) {
  // includePast：補登「已經打完但沒登記」的時段用的
  const from = includePast ? 0 : Math.max(0, rotCurrentIndex(rot, nowMs));
  const out = [];
  for (let i = from; i < rot.slotCount; i++) {
    const users = rotSlotUsers(rot, i);
    if (users.some(u => u.userId === userId)) continue;      // 自己已經在裡面
    if (!users.length) { out.push({ idx: i, n: 0 }); continue; }
    if (rot.allowShare && users.length < ROT_MAX_PER_SLOT) out.push({ idx: i, n: users.length });
  }
  return out;
}
// 等寬字體裡中文字佔兩格。不照這個算，整張行事曆的欄位會歪掉。
function dispWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    // 中日韓文字、全形符號與 emoji 在等寬字體都佔兩格
    const cp = ch.codePointAt(0);
    const wide = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦　-〿]/.test(ch)
      || (cp >= 0x2600 && cp <= 0x27BF)
      || (cp >= 0x1F000 && cp <= 0x1FAFF);
    w += wide ? 2 : 1;
  }
  return w;
}
function padCell(str, width) {
  return String(str) + ' '.repeat(Math.max(0, width - dispWidth(str)));
}
const ROT_NAME_W = 4;               // 行事曆格子裡名字的寬度（中文 2 字、英數 4 字）

// 格子裡的名字。色塊從 ██ 縮成 █ 之後多出來的寬度全給名字，
// 一格只多 1 個字寬，但「茄子」「Boa」直接看得懂，不必再對照圖例。
function rotCellName(ign) {
  const s = String(ign || '?');
  let out = '', w = 0;
  for (const ch of s) {
    const cw = dispWidth(ch);
    if (w + cw > ROT_NAME_W) break;
    out += ch; w += cw;
  }
  return padCell(out || '?', ROT_NAME_W);
}
function rotNameTruncated(ign) { return dispWidth(String(ign || '')) > ROT_NAME_W; }


// 把排班表畫成行事曆：直欄是日期、橫列是時段，格子用顏色區分是誰。
// 預設把每一列都畫出來；只有在內容會撐破 embed 的 4096 字上限時才退讓。
function rotRenderGrid(rot, nowMs = Date.now()) {
  const slotMs = rotSlotLen(rot) * 60000;
  const colors = rotColorMap(rot);
  const curIdx = rotCurrentIndex(rot, nowMs);

  // 一欄 12 小時。一天 24 小時擠成一欄的話，半小時一格就是 48 列，太長。
  // 每一欄自己帶時間，所以不會有「左邊時間欄只對第一欄成立」的誤讀問題。
  const perCol = Math.max(1, Math.round(ROT_COL_HOURS * 60 / rotSlotLen(rot)));
  const colCount = Math.min(ROT_MAX_COLS, Math.ceil(rot.slotCount / perCol));
  const hiddenSlots = Math.max(0, rot.slotCount - colCount * perCol);

  const CELL_W = 13;   // "20:00 ██阿   " 的寬度
  let head = '';
  for (let b = 0; b < colCount; b++) {
    // 資料列每格前面有一個字元放 ▶，表頭要跟著空一格才對得齊
    head += ' ' + padCell(rotDayLabel(rotSlotMs(rot, b * perCol)), CELL_W);
  }

  const rows = [];
  for (let r = 0; r < perCol; r++) {
    const cells = [];
    for (let b = 0; b < colCount; b++) {
      const idx = b * perCol + r;
      if (idx >= rot.slotCount) { cells.push({ kind: 'out' }); continue; }
      const users = rotSlotUsers(rot, idx);
      const time = rotTimeLabel(rotSlotMs(rot, idx));
      if (!users.length) { cells.push({ kind: 'free', idx, time, now: idx === curIdx }); continue; }
      const payers = users.filter(u => !u.support);
      cells.push({
        kind: 'busy', idx, time, s: payers[0] || users[0], n: users.length,
        allSupport: payers.length === 0,
        past: idx < curIdx, now: idx === curIdx
      });
    }
    rows.push({ r, cells });
  }

  // 同一列若連續幾格顏色相同，色碼只送一次 —— ANSI escape 也算進 4096 字裡。
  const renderRow = (row) => {
    let line = '';
    let cur = null;
    row.cells.forEach(c => {
      let col, text;
      if (c.kind === 'out') { col = 30; text = padCell('', CELL_W); }
      else if (c.kind === 'free') { col = 30; text = padCell(`${c.time} ░`, CELL_W); }
      else {
        col = c.past ? 30 : (colors.get(c.s.userId) || 37);
        // 色塊只用一格，剩下的寬度全給名字。色塊的形狀帶額外資訊：
        // ▒ 整格都是外援（不收錢）、▓ 同格不只一人（詳細名單列在表格下面）、█ 一般。
        const mark = c.allSupport ? '▒' : (c.n > 1 ? '▓' : '█');
        text = padCell(`${c.time} ${mark}${rotCellName(c.s.ign)}`, CELL_W);
      }
      // ▶ 標在時間前面，標記的是「現在」那一格
      if (c.now) { line += '\u001b[0m\u001b[1;37m▶\u001b[0m'; cur = null; }
      else if (c.kind !== 'out') line += ' ';
      else { line += ' '; }
      if (col !== cur) { line += `\u001b[${col}m`; cur = col; }
      line += text;
    });
    return line + '\u001b[0m\n';
  };

  const emptyRow = (row) => row.cells.every(c => c.kind !== 'busy' && !c.now);

  const render = (collapse, maxRows) => {
    let t = '```ansi\n' + `\u001b[1;30m${head}\u001b[0m\n`;
    let i = 0, lines = 0, skipped = 0;
    while (i < rows.length) {
      if (lines >= maxRows) { skipped += rows.length - i; break; }
      if (collapse && emptyRow(rows[i])) {
        let j = i;
        while (j < rows.length && emptyRow(rows[j])) j++;
        if (j - i >= 2) {
          t += `\u001b[30m${padCell('  ⋯', CELL_W)}（${j - i} 列全空）\u001b[0m\n`;
          i = j; lines++; continue;
        }
      }
      t += renderRow(rows[i]); i++; lines++;
    }
    t += '```';
    if (skipped) t += `\n*…還有 ${skipped} 列放不下，按「✋ 我要接這段」切換時間範圍一樣排得到*`;
    if (hiddenSlots) t += `\n*…後面還有 ${hiddenSlots} 格沒畫出來，按「✋ 我要接這段」切換時間範圍一樣排得到*`;
    return t;
  };

  // 圖例：顏色只有六種，光看色塊認不出人，一定要有對照表
  // 代登記紀錄：誰幫誰按的、什麼時候按的
  const proxyLog = [];
  for (let i = 0; i < rot.slotCount; i++) {
    rotSlotUsers(rot, i).forEach(u => {
      if (u.by) proxyLog.push(`‧ <t:${Math.floor((u.at || 0) / 1000)}:t> <@${u.by}> 幫 <@${u.userId}> 登記 ${rotSlotLabel(rot, i)}`);
    });
  }

  const seen = [];
  for (let i = 0; i < rot.slotCount; i++) {
    rotSlotUsers(rot, i).forEach(u => {
      if (!seen.some(x => x.userId === u.userId)) seen.push(u);
    });
  }
  // 圖例只列名字被截斷的人。名字現在看得到了，整份對照表反而是雜訊。
  const trunc = seen.filter(s => rotNameTruncated(s.ign));
  const legend = trunc.length
    ? '\n```ansi\n' + trunc.map(s =>
        `\u001b[${colors.get(s.userId) || 37}m█${rotCellName(s.ign)}\u001b[0m = ${s.ign}`).join('\n') + '\n```'
    : '';

  // 同格多人：格子只放得下第一個人，其他人一定要在別的地方列出來，
  // 不然「+2」那種看不出是誰在打的問題只是換個樣子復發。
  const sharedRows = [];
  for (let i = 0; i < rot.slotCount; i++) {
    const u = rotSlotUsers(rot, i);
    if (u.length > 1) {
      sharedRows.push(`‧ ${rotSlotLabel(rot, i)}　${u.map(x => mdSafe(x.ign) + (x.support ? ' 🆘' : '')).join(' ＋ ')}`);
    }
  }
  const sharedNote = sharedRows.length
    ? `\n🤝 **同格多人**\n${sharedRows.slice(0, 8).join('\n')}`
      + (sharedRows.length > 8 ? `\n‧ …還有 ${sharedRows.length - 8} 格` : '')
    : '';

  // 外援總覽：整張表誰來幫忙顧了幾格。結算時不跟他們收錢，提前看得到才不會算錯。
  const supMap = new Map();
  for (let i = 0; i < rot.slotCount; i++) {
    rotSlotUsers(rot, i).forEach(u => {
      if (!u.support) return;
      const hit = supMap.get(u.userId) || { ign: u.ign, n: 0 };
      hit.n++; hit.ign = u.ign; supMap.set(u.userId, hit);
    });
  }
  const supNote = supMap.size
    ? `\n🆘 **外援（不分攤）**：${[...supMap.values()].map(s => `${mdSafe(s.ign)}（${s.n} 格）`).join('、')}`
    : '';

  // 先試「全部畫出來」，裝不下才依序退讓。ROT_DESC_BUDGET 留給標題、狀態列與圖例。
  const budget = ROT_DESC_BUDGET - legend.length - sharedNote.length - supNote.length;
  let table = render(false, 999);
  if (table.length > budget) table = render(true, 999);
  if (table.length > budget) table = render(true, 60);
  if (table.length > budget) table = render(true, 30);

  const proxyNote = proxyLog.length
    ? `\n📝 **代登記紀錄**\n${proxyLog.slice(0, 5).join('\n')}`
      + (proxyLog.length > 5 ? `\n‧ …還有 ${proxyLog.length - 5} 筆` : '')
    : '';

  return { table, legend: sharedNote + supNote + legend + proxyNote };
}

// 把一筆金額依「均攤」或「按時間攤」分給參與者。
// 以前是每人無條件捨去，再把除不盡的零頭全部加在名單最後一位身上 ——
// 1,000 ÷ 6 人 → 前 5 人 166、最後一位 170，看起來像在針對最後一個人。
// 現在每個人都用同一套規則取整，大家的數字一致（按時間攤時，時段一樣的人也一樣）：
//  ‧ 要付錢（淨成本）：每人進位到整數，多收的零頭歸墊付人
//  ‧ 轉手賺錢要分紅：每人捨去到整數，剩下的零頭留在墊付人
// 浮點誤差用 1e-6 擋住，避免剛好整除的金額被誤進位 1。
function rotSplitAmount(total, rows, mode) {
  const n = rows.length;
  if (!n) return [];
  const totalSlots = rows.reduce((a, r) => a + r.slots, 0) || 1;
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);

  return rows.map(r => {
    const raw = mode === ROT_SPLIT_TIME ? abs * (r.slots / totalSlots) : abs / n;
    const whole = sign < 0 ? Math.floor(raw + 1e-6) : Math.ceil(raw - 1e-6);
    return { ...r, amount: whole * sign };
  });
}

// 誰算「有打的人」：只算已經開始的時段。提前收工時，還沒輪到的人不用付錢。
function rotParticipants(rot, nowMs = Date.now()) {
  const byUser = new Map();
  for (let i = 0; i < rot.slotCount; i++) {
    if (rotSlotMs(rot, i) > nowMs) break;            // 格子照時間遞增
    const all = rotSlotUsers(rot, i);
    if (!all.length) continue;
    // 外援只是來幫忙顧圖，不分攤費用 —— 這一格的錢由付費的人平分
    const users = all.filter(u => !u.support);
    if (!users.length) continue;                     // 整格都是外援 → 這格不計費
    const share = 1 / users.length;
    users.forEach(u => {
      const hit = byUser.get(u.userId) || { userId: u.userId, ign: u.ign, slots: 0, raw: 0, shared: 0 };
      hit.slots += share;                            // 算錢用的權重
      hit.raw += 1;                                  // 實際站了幾格（顯示用）
      if (users.length > 1) hit.shared += 1;         // 其中幾格是團練
      hit.ign = u.ign;
      byUser.set(u.userId, hit);
    });
  }
  return [...byUser.values()].sort((a, b) => b.slots - a.slots || a.ign.localeCompare(b.ign));
}

function rotSplitLabel(mode) {
  if (mode === ROT_SPLIT_TIME) return '按時間攤';
  if (mode === ROT_SPLIT_NONE) return '不分攤';
  return '均攤';
}

// 分攤方式是用文字欄位填的（表單欄位已經用滿，塞不下選單），所以要寬鬆一點。
function rotParseSplitMode(raw, fallback = ROT_SPLIT_EVEN) {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  if (/不分|不收|免費|不用付|我出|自己出|none/i.test(s)) return ROT_SPLIT_NONE;
  if (/時間|time|比例/i.test(s)) return ROT_SPLIT_TIME;
  return ROT_SPLIT_EVEN;
}

// 價格「填了 0」跟「還沒填」是兩回事：前者是免費團，後者要繼續提醒去填。
// 舊的排班表沒有 priceSet 欄位，有價格的就當作填過了（跟以前的行為一致）。
function rotPriceSet(rot) { return rot?.priceSet === true || (rot?.buyPrice || 0) > 0; }

// 一次把一個人寫進多個格子。整批共用一次交易：讀一次、算完再一起寫。
// 寫不進去的格子不丟錯，而是收進 skipped 回報 —— 補登一整晚的班時，
// 卡在某一格就整批退回的話，使用者只能一直重試，永遠不知道卡在哪。
async function rotClaimSlots(ref, idxs, makeOccupant, colorsPatch) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('GONE');
    const live = snap.data();
    if (live.isClosed) throw new Error('CLOSED');
    const written = [], skipped = [];
    let slots = live.slots || {};
    const patch = {};
    for (const idx of idxs) {
      if (!Number.isFinite(idx) || idx < 0 || idx >= live.slotCount) { skipped.push({ idx, reason: 'BAD' }); continue; }
      const nowUsers = rotSlotUsers({ slots }, idx);
      const occupant = makeOccupant(idx);
      if (nowUsers.some(u => u.userId === occupant.userId)) { skipped.push({ idx, reason: 'DUP' }); continue; }
      if (nowUsers.length && !live.allowShare) { skipped.push({ idx, reason: 'TAKEN' }); continue; }
      if (nowUsers.length >= ROT_MAX_PER_SLOT) { skipped.push({ idx, reason: 'FULL' }); continue; }
      const users = [...nowUsers, occupant];
      patch[`slots.${idx}`] = { users };          // 只動這幾格，不整塊覆寫
      slots = rotSetSlot(slots, idx, users);
      written.push(idx);
    }
    if (written.length) {
      if (colorsPatch) Object.assign(patch, colorsPatch);
      tx.update(snap.ref, patch);
    }
    return { slots, written, skipped };
  });
}

const ROT_SKIP_LABEL = {
  BAD: '時段不存在', DUP: '已經在裡面了', TAKEN: '已經被別人占走', FULL: '人滿了',
  EMPTY: '本來就是空的', NOTYOURS: '不是你的班（要本人、開表者或管理員才能退）',
  PAST: '這段已經打完了，不能自己退（要更正請找開表者或管理員）'
};

// 一次退掉多個格子。本人只退自己那一份（團練時別人還留著），
// 開表者／管理員代退則整格清空。同樣只動指定的格子，不整塊覆寫 slots。
async function rotDropSlots(ref, idxs, userId, canForce) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('GONE');
    const live = snap.data();
    // 結束或結算之後班表就是帳的依據，不能再動（不然已經公開貼出的結算會跟面板對不上）
    if (live.isClosed || live.settled) throw new Error('CLOSED');
    const nowMs = Date.now();
    const written = [], skipped = [], detail = [];
    let slots = live.slots || {};
    const patch = {};
    for (const idx of idxs) {
      if (!Number.isFinite(idx) || idx < 0 || idx >= live.slotCount) { skipped.push({ idx, reason: 'BAD' }); continue; }
      const occupants = rotSlotUsers({ slots }, idx);
      if (!occupants.length) { skipped.push({ idx, reason: 'EMPTY' }); continue; }
      // 已經打完的格子不能自己退：結算前把打完的班退掉就能逃掉分攤。
      // 開表者與管理員（canForce）保留更正的權利。
      const ended = rotSlotMs(live, idx) + rotSlotLen(live) * 60000 <= nowMs;
      if (ended && !canForce) { skipped.push({ idx, reason: 'PAST' }); continue; }
      const isOwner = occupants.some(u => u.userId === userId);
      if (!isOwner && !canForce) { skipped.push({ idx, reason: 'NOTYOURS' }); continue; }
      const remain = isOwner ? occupants.filter(u => u.userId !== userId) : [];
      patch[`slots.${idx}`] = remain.length
        ? { users: remain }
        : admin.firestore.FieldValue.delete();
      slots = rotSetSlot(slots, idx, remain);
      written.push(idx);
      detail.push({ idx, isOwner, occupants, remain });
    }
    if (written.length) tx.update(snap.ref, patch);
    return { slots, written, skipped, detail };
  });
}

// 選單回來的值可能有好幾個：濾掉壞的、去重、照時間排好
function rotParseIdxList(values, rot) {
  const seen = new Set(), out = [];
  for (const v of (values || [])) {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n) || n < 0 || n >= rot.slotCount || seen.has(n)) continue;
    seen.add(n); out.push(n);
  }
  return out.sort((a, b) => a - b);
}

// 把一串格子寫成人看得懂的範圍：連續的併成「09:00–11:00」，斷開的用、隔開。
// 補登 8 格時列出 8 個時間沒人想讀。
function rotSlotRangeLabel(rot, idxs) {
  const sorted = [...idxs].sort((a, b) => a - b);
  const parts = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    const a = sorted[i], b = sorted[j];
    parts.push(`${rotDayLabel(rotSlotMs(rot, a))} ${rotTimeLabel(rotSlotMs(rot, a))}–${rotTimeLabel(rotSlotMs(rot, b) + rotSlotLen(rot) * 60000)}`);
    i = j + 1;
  }
  return parts.join('、');
}

// 跳過的格子按原因歸類，一行一種原因
function rotSkipReport(rot, skipped) {
  const by = new Map();
  for (const s of skipped) {
    if (!by.has(s.reason)) by.set(s.reason, []);
    by.get(s.reason).push(s.idx);
  }
  return [...by.entries()]
    .map(([r, idxs]) => `⚠️ ${ROT_SKIP_LABEL[r] || r}，已跳過：${rotSlotRangeLabel(rot, idxs)}`)
    .join('\n');
}

// ── 分頁挑時段 ──
// Discord 下拉選單最多 25 個選項，但一張表最長 48 小時 = 96 格。
// 以前是「過去的留 12 個、剩下的給未來」硬塞進 25 格，結果前面沒人選的時候，
// 後面的時間整段被擠掉，根本挑不到。現在改成分頁：一頁 = 行事曆的一欄（12 小時 = 24 格），
// 先選要看哪一頁，再勾那一頁裡的時段。
function rotPageSize(rot) {
  return Math.max(1, Math.min(25, Math.round(ROT_COL_HOURS * 60 / rotSlotLen(rot))));
}
function rotPageLabel(rot, page) {
  const size = rotPageSize(rot);
  const a = page * size;
  const b = Math.min(rot.slotCount, a + size);
  const startMs = rotSlotMs(rot, a), endMs = rotSlotMs(rot, b);
  const d1 = rotDayLabel(startMs), d2 = rotDayLabel(endMs - 1);
  return `${d1} ${rotTimeLabel(startMs)} ~ ${d1 === d2 ? '' : d2 + ' '}${rotTimeLabel(endMs)}`;
}

// mode：t＝自己接、d＝取消、s＝外援、x＝幫別人代登記
function rotPickerItems(rot, mode, userId, targetUid, canForce, nowMs) {
  if (mode === 'd') {
    const out = [];
    for (let i = 0; i < rot.slotCount; i++) {
      if (!rotSlotUsers(rot, i).length) continue;
      // 已經打完的格子，一般人不能退（見 rotDropSlots），就不要列出來讓人選
      if (!canForce && rotSlotMs(rot, i) + rotSlotLen(rot) * 60000 <= nowMs) continue;
      // 一般人只列自己在的格子（含別人代登記給他的）；開表者與管理員可以退任何人的
      if (canForce || rotHasUser(rot, i, userId)) out.push({ idx: i, n: 0 });
    }
    return out;
  }
  return rotPickableIndexes(rot, mode === 'x' ? targetUid : userId, nowMs, true);
}

function rotPickerPayload(rot, rotId, mode, userId, targetUid, page, canForce = false) {
  const nowMs = Date.now();
  const curIdx = rotCurrentIndex(rot, nowMs);
  const size = rotPageSize(rot);
  const items = rotPickerItems(rot, mode, userId, targetUid, canForce, nowMs);

  const emptyMsg = {
    t: '💡 目前沒有可以接的時段（都滿了或你都排過了）。',
    d: '💡 你目前沒有排到可以取消的時段。',
    s: '💡 目前沒有可以登記的時段（都滿了或你都排過了）。',
    x: `💡 <@${targetUid}> 沒有可以登記的時段（都滿了或都排過了）。`
  };
  if (!items.length) return { content: emptyMsg[mode], components: [] };

  const byPage = new Map();
  items.forEach(it => {
    const p = Math.floor(it.idx / size);
    if (!byPage.has(p)) byPage.set(p, []);
    byPage.get(p).push(it);
  });
  const pages = [...byPage.keys()].sort((a, b) => a - b);

  // 沒指定頁就挑「現在這一頁」；現在這頁沒有東西就往後找最近的，再不行就最後一頁
  let cur = page;
  if (cur === null || cur === undefined || !byPage.has(cur)) {
    const nowPage = Math.floor(Math.max(0, curIdx) / size);
    cur = pages.find(p => p >= nowPage);
    if (cur === undefined) cur = pages[pages.length - 1];
  }

  const rows = [];
  if (pages.length > 1) {
    const pgId = `rot_pg_${mode}_${rotId}` + (mode === 'x' ? `_${targetUid}` : '');
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(pgId)
        .setPlaceholder('📅 切換時間範圍')
        .addOptions(pages.slice(0, 25).map(p => new StringSelectMenuOptionBuilder()
          .setLabel(rotPageLabel(rot, p).slice(0, 100))
          .setDescription(`${byPage.get(p).length} 格可選`)
          .setValue(String(p))
          .setDefault(p === cur)))
    ));
  }

  const list = byPage.get(cur);
  const slotId = mode === 't' ? `rot_ps_t_${rotId}`
    : mode === 'd' ? `rot_ps_d_${rotId}`
    : mode === 's' ? `rot_sosslot_${rotId}`
    : `rot_proxyslot_${rotId}_${targetUid}`;
  rows.push(new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(slotId)
      .setPlaceholder(`選時段，可多選（這一頁 ${list.length} 格可選）`)
      .setMinValues(1).setMaxValues(list.length)
      .addOptions(list.map(it => {
        const past = it.idx < curIdx;
        const names = rotSlotUsers(rot, it.idx).map(u => u.ign).join('、');
        const desc = rotDayLabel(rotSlotMs(rot, it.idx))
          + (past ? '　（補登）' : '')
          + (mode === 'd' ? `　${names}` : (it.n ? `　已有：${names}` : ''));
        const opt = new StringSelectMenuOptionBuilder()
          .setLabel(`${past ? '⏪ ' : ''}${rotSlotLabel(rot, it.idx)}${it.n ? `　🤝 併團(${it.n}人)` : ''}`.slice(0, 100))
          .setDescription(desc.slice(0, 100))
          .setValue(String(it.idx));
        if (mode === 's' && it.idx === curIdx) opt.setDefault(true);   // 外援預設先勾「現在這一格」
        return opt;
      }))
  ));

  const head = {
    t: '✋ **選你要接的時段**，可以一次勾多個。\n*⏪ 開頭的是已經過去的時段，勾了就是補登。*',
    d: '❌ **選要取消的時段**，可以一次勾多個。\n*只列你自己在的格子（含別人代你登記的）。*',
    s: '🆘 **外援顧圖**：勾選你顧的時段，**可以一次勾多段**，下一步再填角色名。\n'
      + '*這些時段**不會跟你收錢**。⏪ 開頭的是已經過去的時段（補登）。*',
    x: `👥 要幫 <@${targetUid}> 登記哪些時段？**可以一次勾多個**。\n*⏪ 開頭的是已經過去的時段，勾了就是補登。*`
  }[mode];
  const note = pages.length > 1
    ? `\n📅 這張表分成 **${pages.length}** 個時間範圍（每頁 ${size} 格），用上面的選單切換。現在顯示：**${rotPageLabel(rot, cur)}**`
    : '';
  return { content: (head + note).slice(0, 1900), components: rows };
}

// 代登記選到一半的時段。按鈕和表單的 customId 只有 100 字，塞不下一串格號，
// 所以先暫存在記憶體裡（10 分鐘就過期，重啟就沒了，反正是現場操作）。
const ROT_PEND = new Map();
const ROT_PEND_TTL = 10 * 60000;
function rotPendKey(rotId, actorId, targetUid) { return `${rotId}:${actorId}:${targetUid}`; }
function rotPendSet(rotId, actorId, targetUid, idxs) {
  const cut = Date.now() - ROT_PEND_TTL;
  for (const [k, v] of ROT_PEND) if (v.at < cut) ROT_PEND.delete(k);   // 順手清掉過期的
  ROT_PEND.set(rotPendKey(rotId, actorId, targetUid), { idxs, at: Date.now() });
}
function rotPendPeek(rotId, actorId, targetUid) {
  const key = rotPendKey(rotId, actorId, targetUid);
  const v = ROT_PEND.get(key);
  if (!v) return null;
  if (Date.now() - v.at > ROT_PEND_TTL) { ROT_PEND.delete(key); return null; }
  return v.idxs;
}
function rotPendTake(rotId, actorId, targetUid) {
  const v = rotPendPeek(rotId, actorId, targetUid);
  if (v) ROT_PEND.delete(rotPendKey(rotId, actorId, targetUid));
  return v;
}
function rotSplitIdUid(customId, prefix) {
  const rest = customId.replace(prefix, '');
  const cut = rest.lastIndexOf('_');
  return { rotId: rest.slice(0, cut), targetUid: rest.slice(cut + 1) };
}
const ROT_PEND_EXPIRED = '⌛ 這份選擇已經過期（超過 10 分鐘），請重新按「👥 代登記／墊付收款」選一次。';

// 代登記真正寫入的地方（成員與外援兩條路共用）。回傳一句要回給操作者的話。
async function rotProxyWrite(interaction, rotId, targetUid, idxs, { support = false, ign: forcedIgn } = {}) {
  const ref = db.collection('map_rotations').doc(rotId);
  const doc = await ref.get().catch(() => null);
  if (!doc?.exists) return '❌ 這張排班表已經不存在了。';
  const rot = doc.data();
  if (!rotCanProxy(rot, interaction)) return '❌ 你沒有代登記的權限。';

  let ign = forcedIgn;
  if (!ign) {
    const prof = (await fetchProfile(targetUid)).data;
    const member = await interaction.guild?.members.fetch(targetUid).catch(() => null);
    ign = prof.mainIgn || member?.displayName || '（未登記）';
  }
  const colors = rotAssignColor(rot, targetUid);
  const at = Date.now();

  let res;
  try {
    res = await rotClaimSlots(ref, idxs, () => {
      const o = { userId: targetUid, ign, by: interaction.user.id, at };   // 代按紀錄
      if (support) o.support = true;                                      // 外援不分攤費用
      return o;
    }, { [`colors.${targetUid}`]: colors[targetUid] });
  } catch (e) {
    const msg = ROT_CLAIM_ERRORS[e.message];
    if (!msg) console.error('代登記交易失敗:', e.message);
    return msg || '⏳ 這次沒寫進去，請再試一次。';
  }

  const merged = { ...rot, slots: res.slots, colors };
  cacheRot(rotId, merged);
  await refreshRotationMessage(rotId, merged, interaction);

  let told = false;
  if (res.written.length) {
    // 一則總結私訊就好。補登 8 格發 8 則私訊等於在轟炸當事人。
    try {
      const u = await client.users.fetch(targetUid);
      await u.send(`👥 <@${interaction.user.id}> 幫你在 **${rot.mapName}** 的排隊表登記了 ${res.written.length} 段：\n${rotSlotRangeLabel(rot, res.written)}\n用的角色是 \`${ign}\`${support ? '（外援，不跟你收費）' : ''}。\n不對的話到面板上用「❌ 取消時段」退掉就好。`);
      told = true;
    } catch { /* 對方關私訊：登記照算，但下面要講清楚沒送到 */ }
    if (support) {
      try {
        const ch = interaction.channel;
        if (ch?.isTextBased()) {
          await ch.send(`🆘 <@${targetUid}>（\`${ign}\`）幫忙顧 **${rot.mapName}** ${rotChanLabel(rot)} 的 ${rotSlotRangeLabel(rot, res.written)}，**不分攤費用**，感謝！`);
        }
      } catch { /* 沒發言權限就算了 */ }
    }
  }

  let out = res.written.length
    ? `✅ 已幫 <@${targetUid}>（\`${ign}\`${support ? '，外援不分攤' : ''}）登記 ${res.written.length} 段：${rotSlotRangeLabel(rot, res.written)}\n${told ? '已私訊通知本人。' : '⚠️ 私訊沒送到本人（可能關閉了私訊），請自己說一聲。'}`
    : '😅 一段都沒寫進去。';
  if (res.skipped.length) out += '\n' + rotSkipReport(rot, res.skipped);
  return out;
}

const ROT_CLAIM_ERRORS = {
  GONE: '❌ 這張排班表已經不存在了。',
  CLOSED: '🚪 這張排班表已經結束了。',
  DUP: '💡 這個人已經在這個時段了。',
  TAKEN: '😅 慢了一步，這段剛剛被別人接走了。請按 🔄 即時更新。',
  FULL: '😅 這段人滿了。'
};

// 收錢的人預設是開表者，但可以換（有人代開表、或換人墊錢）
function rotPayerId(rot) { return rot?.payerId || rot?.creatorId; }

// 收款（對帳催收）的人。沒單獨設定時就是墊付人自己兼。
// 錢一律直接匯給墊付人，收款人只負責催收、對帳，不經手錢。
function rotCollectorId(rot) { return rot?.collectorId || rotPayerId(rot); }
function rotHasSeparateCollector(rot) { return rotCollectorId(rot) !== rotPayerId(rot); }

// 出錢的跟收帳的都算「管錢的人」，權限一樣
function rotIsMoneyRole(rot, uid) { return uid === rotPayerId(rot) || uid === rotCollectorId(rot); }

// 「當下最後一個打的人」—— 已開始的時段裡，最後一個有人的格子的佔用者
function rotLastPlayers(rot, nowMs = Date.now()) {
  const upTo = Math.min(rot.slotCount, rotCurrentIndex(rot, nowMs) + 1);
  for (let i = upTo - 1; i >= 0; i--) {
    // 外援不算：外援來顧圖不分攤費用，不該因為補登最後一格就取得決定賣價與分攤方式的權力
    const u = rotSlotUsers(rot, i).filter(x => !x.support);
    if (u.length) return u.map(x => x.userId);
  }
  return [];
}

// 誰可以結算：開表者、墊付人、收款人、管理員，再加上收尾那個人
function rotCanSettle(rot, interaction, nowMs = Date.now()) {
  const uid = interaction.user.id;
  return uid === rot.creatorId
    || rotIsMoneyRole(rot, uid)
    || isSuperAdmin(uid, interaction.memberPermissions)
    || rotLastPlayers(rot, nowMs).includes(uid);
}

// 誰可以幫別人代按：開表者、墊付人、收款人、管理員。
// 以前連「表上有排班的人（含外援）」都可以，結果任何人都能把別人登記成要分攤的成員，
// 被登記的人只收到一則私訊就被收費；也能把人登記成外援讓他免費。
function rotCanProxy(rot, interaction) {
  const uid = interaction.user.id;
  if (uid === rot.creatorId || rotIsMoneyRole(rot, uid)) return true;
  return isSuperAdmin(uid, interaction.memberPermissions);
}

// 外援：有來顧圖但不分攤費用的人
function rotSupporters(rot, nowMs = Date.now()) {
  const byUser = new Map();
  for (let i = 0; i < rot.slotCount; i++) {
    if (rotSlotMs(rot, i) > nowMs) break;
    rotSlotUsers(rot, i).forEach(u => {
      if (!u.support) return;
      const hit = byUser.get(u.userId) || { userId: u.userId, ign: u.ign, slots: 0 };
      hit.slots++; hit.ign = u.ign;
      byUser.set(u.userId, hit);
    });
  }
  return [...byUser.values()].sort((a, b) => b.slots - a.slots);
}

// 團練格除出來可能是小數，顯示時去掉多餘的零
const fmtSlots = (x) => (Math.round(x * 100) / 100).toString();

// 外援是逐格記的，同一個帳號可能一半算外援、一半算付費者，多半是該按 🆘 卻按了 ✋
function rotMixedUsers(rot, nowMs = Date.now()) {
  const paid = rotParticipants(rot, nowMs);
  return rotSupporters(rot, nowMs)
    .map(sup => ({ sup, paid: paid.find(p => p.userId === sup.userId) }))
    .filter(x => x.paid);
}

// 產生接圖結算報告。shareProfit 只有在「賣價 > 買價」時才有意義。
function buildRotationSettlement(rot, nowMs = Date.now(), shareProfit = true) {
  const parts = rotParticipants(rot, nowMs);
  const net = (rot.buyPrice || 0) - (rot.sellPrice || 0);
  const profit = net < 0;
  const header = `💰【接圖結算】${rot.mapName}　‧　${rotChanLabel(rot)}`;
  const endAll = rotSlotMs(rot, rot.slotCount);
  const early = nowMs < endAll;
  const earlyNote = early
    ? `⏱️ **提前結算**（原訂 <t:${Math.floor(endAll / 1000)}:f> 結束，還沒輪到的人不計費）\n`
    : '';

  if (!parts.length) {
    return {
      embed: new EmbedBuilder().setColor(0x95A5A6).setTitle(header)
        .setDescription(`${earlyNote}這張表沒有任何人排到已開始的時段，沒有費用要分攤。`),
      mentions: []
    };
  }

  const priceLine = rot.sellPrice > 0
    ? `買圖 ${formatMeso(rot.buyPrice)} − 賣出 ${formatMeso(rot.sellPrice)} = `
      + (profit ? `**轉手賺 ${formatMeso(-net)}**` : `**淨成本 ${formatMeso(net)}**`)
    : `買圖 **${formatMeso(rot.buyPrice)}**（沒有賣出）`;

  const noSplit = rot.splitMode === ROT_SPLIT_NONE;

  if (profit && !shareProfit && !noSplit) {
    return {
      embed: new EmbedBuilder().setColor(0x57F287).setTitle(header)
        .setDescription(
          `${priceLine}\n${earlyNote}${PANEL_DIV}\n`
          + `這趟是賺的，<@${rotPayerId(rot)}> 決定不分攤 —— **大家都不用付錢**。\n`
          + (rotHasSeparateCollector(rot) ? `🧾 對帳：<@${rotCollectorId(rot)}>\n` : '')
          + `參與者：${parts.map(p => `<@${p.userId}>`).join('、')}`
        ),
      mentions: []
    };
  }

  // 不分攤：還是把參與者列出來當出席紀錄，但金額一律 0
  const rowsWithAmt = noSplit
    ? parts.map(p => ({ ...p, amount: 0 }))
    : rotSplitAmount(net, parts, rot.splitMode);
  const totalSlots = parts.reduce((a, p) => a + p.slots, 0) || 1;
  // 下限 6 是「參與者」三個字的寬度，不留這個下限表頭會跟時段欄黏在一起
  const nameW = Math.min(14, Math.max(6, ...rowsWithAmt.map(r => dispWidth(r.ign))));
  const byTime = rot.splitMode === ROT_SPLIT_TIME;

  let body = '\u001b[1;36m ' + padCell('參與者', nameW + 2) + padCell('時段', 13)
    + (noSplit ? '應付' : profit ? '應領' : '應付') + '\u001b[0m\n';
  rowsWithAmt.forEach(r => {
    const pct = (r.slots / totalSlots * 100).toFixed(1);
    body += ` ${padCell(r.ign, nameW + 2)}${padCell(`${fmtSlots(r.slots)} 格 ${pct}%`, 13)}`
      + `\u001b[${profit ? 32 : 33}m${formatMeso(Math.abs(r.amount))}\u001b[0m`
      + (r.userId === rotPayerId(rot) ? ' \u001b[30m(墊付人)\u001b[0m' : '')
      + (rotHasSeparateCollector(rot) && r.userId === rotCollectorId(rot) ? ' \u001b[30m(收款人)\u001b[0m' : '') + '\n';
  });

  // ── 明細：把每一步算式攤開，才不會有人覺得數字是憑空生出來的 ──
  const abs = Math.abs(net);
  const steps = [];
  steps.push(rot.sellPrice > 0
    ? `${profit ? '轉手利潤' : '淨成本'} ＝ 買 ${formatMeso(rot.buyPrice)} − 賣 ${formatMeso(rot.sellPrice)} ＝ **${formatMeso(abs)}**`
    : `淨成本 ＝ 買圖 **${formatMeso(rot.buyPrice)}**（沒有賣出）`);
  const sharedCount = parts.reduce((a, p) => a + (p.shared || 0), 0);
  steps.push(noSplit
    ? `分攤方式 ＝ **不分攤**，整筆由墊付人 <@${rotPayerId(rot)}> 負擔，**沒有人要付錢**`
    : byTime
      ? `計費時段合計 ＝ **${fmtSlots(totalSlots)} 格**`
        + (sharedCount ? `（團練格一格算 1÷人數，全場有 ${sharedCount} 人次是團練）` : '')
      : `分攤人數 ＝ **${parts.length} 人**`);

  const detail = rowsWithAmt.map(r => {
    const sharedTag = r.shared ? `（站 ${r.raw} 格，其中 ${r.shared} 格團練）` : '';
    if (noSplit) return `‧ ${r.ign}：${fmtSlots(r.slots)} 格 —— **不收費**${sharedTag}`;
    const mine = byTime
      ? `${fmtSlots(r.slots)} 格 ÷ ${fmtSlots(totalSlots)} 格 × ${formatMeso(abs)}`
      : `${formatMeso(abs)} ÷ ${parts.length} 人`;
    return `‧ ${r.ign}：${mine} ＝ **${formatMeso(Math.abs(r.amount))}**${sharedTag}`;
  });

  const sharesTotal = rowsWithAmt.reduce((a, r) => a + Math.abs(r.amount), 0);
  if (!noSplit) {
    if (sharesTotal > abs) detail.push(`‧ 每人進位到整數，多收的零頭 ${formatMeso(sharesTotal - abs)} 歸墊付人`);
    else if (sharesTotal < abs) detail.push(`‧ 每人捨去零頭，剩下的 ${formatMeso(abs - sharesTotal)} 留給墊付人`);
  }

  const payerId = rotPayerId(rot);
  const collectorId = rotCollectorId(rot);
  // 墊付人已經先把錢付出去了，所以他自己那份不用再匯一次。
  // 別人要匯的總和是「每個人的數字加起來」，取整之後不一定等於買圖價，所以不能再用 abs 去減。
  const ownerRow = rowsWithAmt.find(r => r.userId === payerId);
  const collect = sharesTotal - (ownerRow ? Math.abs(ownerRow.amount) : 0);
  const table = '```ansi\n' + body + '```';
  // 錢一律直接匯給墊付人（他出的錢他收回），收款人只負責催收、對帳
  const action = noSplit
    ? (profit
      ? `🙅 本次**不分攤**：這趟轉手賺了 **${formatMeso(abs)}**，全歸 <@${payerId}>。大家不用付錢，也不分錢。`
      : `🙅 本次**不分攤**：費用 **${formatMeso(abs)}** 由 <@${payerId}> 全額負擔，**大家都不用付錢**。`)
    : (profit
    ? `<@${payerId}> 請把上面的金額**發給**每一位（自己那份留著），共需發出 **${formatMeso(collect)}**。`
    : `請把上面的金額**匯給** <@${payerId}>。他自己那份不用匯，實際可收回 **${formatMeso(collect)}**。`)
    + ((rotHasSeparateCollector(rot) && !noSplit)
      ? `\n🧾 對帳、催收由 <@${collectorId}> 負責（錢不用經過他，直接給 <@${payerId}> 就好）。`
      : '');

  const sup = rotSupporters(rot, nowMs);
  // 一定要連角色名一起印。只放 <@id> 的話 Discord 會顯示帳號暱稱，
  // 而上面付費表格顯示的是角色名 —— 同一個人用兩個名字出現，沒人看得出是同一個。
  const supLine = sup.length
    ? `\n🆘 **外援（不分攤）**：${sup.map(x => `<@${x.userId}>　\`${codeSafe(x.ign)}\`（${x.slots} 格）`).join('、')} —— 謝謝幫忙顧圖！`
    : '';

  let desc = `${priceLine}\n分攤方式：**${rotSplitLabel(rot.splitMode)}**　‧　`
    + `${byTime ? `共 ${fmtSlots(totalSlots)} 格` : ''}${byTime ? ' ‧ ' : ''}${parts.length} 人\n`
    + `${earlyNote}${PANEL_DIV}\n${table}\n`
    + `📐 **怎麼算出來的**\n${steps.map(x => `‧ ${x}`).join('\n')}\n${detail.join('\n')}${supLine}\n\n${action}`;
  if (desc.length > 4000) desc = desc.slice(0, 3990) + '\n…（明細太長已截斷）';

  const embed = new EmbedBuilder()
    .setColor(profit ? 0x57F287 : 0xF1C40F)
    .setTitle(header)
    .setDescription(desc)
    .setFooter({ text: `結算於 ${rotDayLabel(nowMs)} ${tpeClock(nowMs)}　‧　只計入已開始的時段` });

  return { embed, mentions: parts.filter(p => p.userId !== rot.creatorId).map(p => p.userId) };
}

function buildRotationEmbed(rot, nowMs = Date.now()) {
  const curIdx = rotCurrentIndex(rot, nowMs);
  const colors = rotColorMap(rot);
  const { table, legend } = rotRenderGrid(rot, nowMs);

  const curUsers = curIdx >= 0 && curIdx < rot.slotCount ? rotSlotUsers(rot, curIdx) : [];
  const cur = curUsers[0] || null;
  let nextIdx = -1;
  for (let i = Math.max(0, curIdx) + 1; i < rot.slotCount; i++) { if (rotSlotUsers(rot, i).length) { nextIdx = i; break; } }
  const nxtUsers = nextIdx >= 0 ? rotSlotUsers(rot, nextIdx) : [];
  const nxt = nxtUsers[0] || null;

  const emptyCount = rotEmptyIndexes(rot, nowMs).length;
  // 已排算整張表（含補登過去的時段），還空只算現在以後還能接的
  let taken = 0;
  for (let i = 0; i < rot.slotCount; i++) if (rotSlotUsers(rot, i).length) taken++;
  // 跟 buildRotationComponents 收掉登記按鈕的條件一致，按鈕不在了就不要再叫人按
  const over = rot.isClosed || curIdx >= rot.slotCount;

  let status;
  if (rot.isClosed) status = '🔴 **已結束排班**';
  else if (curIdx >= rot.slotCount) status = '🔴 **排班時間已過**';
  else if (cur) status = `🟢 現在：${curUsers.map(u => `<@${u.userId}>（\`${u.ign}\`）`).join('、')}`
    + (curUsers.length > 1 ? '　🤝 團練中' : '');
  else status = '⚪ 現在這格**沒人接**，歡迎直接上';
  if (!rot.isClosed && nxt) {
    status += `\n⏭️ 下一棒：${nxtUsers.map(u => `<@${u.userId}>`).join('、')}　<t:${Math.floor(rotSlotMs(rot, nextIdx) / 1000)}:t> 交接`;
  }

  const endAll = rotSlotMs(rot, rot.slotCount);
  const range = `🕒 <t:${Math.floor(rot.startMs / 1000)}:f> ~ <t:${Math.floor(endAll / 1000)}:t>`
    + `　（共 ${Math.round((endAll - rot.startMs) / 3600000 * 10) / 10} 小時）\n`;

  const shareLine = rot.allowShare ? '🤝 **團練模式**：同一時段可以多人一起登記，該格費用由這些人均分\n' : '';
  const supportHint = (rot.buyPrice > 0 && !over)
    ? '🆘 找外援幫忙顧圖的話，請他直接按下面的「🆘 我來顧圖」，不收錢\n'
      + '　　**外援條件**：大家都沒有辦法打的時候才找外援\n'
    : '';
  const pending = [];
  if (!(rot.channelNum > 0)) pending.push('頻道');
  if (!rotPriceSet(rot)) pending.push('買圖價格');
  const todo = (pending.length && !rot.isClosed)
    ? `⚠️ 尚未填：**${pending.join('、')}**（頻道用 📺 改頻道，價格用 ✏️ 修改內容）\n`
    : '';

  // 墊付與收款永遠分兩個欄位寫，就算是同一個人也一樣 —— 合併顯示會讓人忘記這是兩個角色
  // 價格填了就寫出來，就算是 0 也一樣 —— 整行消失會讓人以為系統沒吃到
  const money = rotPriceSet(rot)
    ? `💰 買圖 **${formatMeso(rot.buyPrice || 0)}**`
      + (rot.buyPrice > 0
        ? `（${rotSplitLabel(rot.splitMode)}）\n　　墊付：<@${rotPayerId(rot)}>；收款：<@${rotCollectorId(rot)}>\n`
        : '（**免費團**，不跟大家收錢）\n')
    : '';

  const embed = new EmbedBuilder()
    .setColor(rot.isClosed ? 0x95A5A6 : (cur ? 0x57F287 : 0xF1C40F))
    .setTitle(`🗓️【輪流接圖】${rot.mapName}　‧　${rotChanLabel(rot)}`)
    .setDescription(
      `📌 ${rot.note || '無特殊備註'}\n${range}${money}${shareLine}${supportHint}${todo}` +
      `${PANEL_DIV}\n${status}\n\n${table}${legend}`
    )
    .setFooter({ text: `一格 ${rotSlotLen(rot)} 分鐘　‧　已排 ${taken} 格${over ? '' : `　‧　還空 ${emptyCount} 格`}　‧　▓ 同格多人　‧　▒ 整格外援` });

  if (rot.creatorTag) {
    embed.setAuthor({ name: `發起人：${rot.creatorTag}`, iconURL: rot.creatorAvatar || undefined });
  }
  return embed;
}

function buildRotationComponents(rotId, rot, nowMs = Date.now()) {
  if (rot.isClosed || rotCurrentIndex(rot, nowMs) >= rot.slotCount) {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`share_rot_${rotId}`).setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
    );
    // 排班時間過了但還沒結帳 → 結算按鈕一定要留著，否則收費團永遠結不了帳
    if (rot.buyPrice > 0 && !rot.settled) {
      row.addComponents(
        new ButtonBuilder().setCustomId(`rot_closepay_${rotId}`).setLabel('💰 結算').setStyle(ButtonStyle.Danger)
      );
    }
    return [row];
  }

  // 兩排按鈕：上排是大家常用的，下排是管理動作。
  // 外援改成一鍵按鈕（會跳表單問遊戲 ID），所以選單少一排，剛好容得下。
  // 「接時段」「取消時段」都是按鈕，按下去才用分頁選單挑（見 rotPickerPayload），
  // 面板上就不用再放下拉選單，也就沒有 25 個選項的上限問題。
  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`rot_pb_${rotId}`).setLabel('✋ 我要接這段／補登').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`rot_db_${rotId}`).setLabel('❌ 取消時段').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`rot_sos_${rotId}`).setLabel('🆘 我來顧圖（外援）').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`rot_refresh_${rotId}`).setLabel('🔄 即時更新').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`share_rot_${rotId}`).setLabel('📤 分享面板').setStyle(ButtonStyle.Secondary)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`rot_chan_${rotId}`).setLabel('📺 改頻道').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`rot_edit_${rotId}`).setLabel('✏️ 修改內容').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`rot_share_toggle_${rotId}`)
        .setLabel(rot.allowShare ? '🤝 團練：開' : '🤝 團練：關')
        .setStyle(rot.allowShare ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`rot_proxy_${rotId}`).setLabel('👥 代登記／墊付收款').setStyle(ButtonStyle.Primary),
      // 有收費的團按下去要先跳表單問賣價，而跳表單前不能 defer，
      // 所以用兩種 customId 讓處理器在「還沒讀資料庫」前就知道要走哪條路。
      rot.buyPrice > 0
        ? new ButtonBuilder().setCustomId(`rot_closepay_${rotId}`).setLabel('💰 結算（可提前）').setStyle(ButtonStyle.Danger)
        : new ButtonBuilder().setCustomId(`rot_close_${rotId}`).setLabel('🚪 結束排班').setStyle(ButtonStyle.Danger)
    )
  ];

  return rows;
}

// 結算寫入：在 transaction 裡確認「還沒結算」才寫入 patch，回傳寫入前的最新資料。
// 已結算 → throw SETTLED；表不存在 → throw GONE。
// 目的：兩個人同時按結算（或雙擊）時，只有第一個會成功，不會公開貼兩份。
async function rotClaimSettle(ref, patch) {
  const live = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('GONE');
    const cur = snap.data();
    if (cur.settled) throw new Error('SETTLED');
    tx.update(ref, patch);
    return cur;
  });
  // 寫進資料庫後也要更新快取，不然 2 分鐘內跳表單、判斷權限時還讀到「沒結算」的舊資料
  cacheRot(ref.id, { ...live, ...patch });
  return live;
}

// 結算收尾：寫入並公開貼出。表單送出與「沒有錯，繼續結算」兩條路共用。
async function rotSettle(interaction, ref, rotId, rot, sellPrice, splitMode) {
  const net = (rot.buyPrice || 0) - sellPrice;

  // 寫入一律走 rotClaimSettle：在 transaction 裡確認「還沒結算」才寫，
  // 兩個人同時送出時只有一個會成功，另一個會被擋下，不會公開貼兩份結算。
  const claim = async (patch) => {
    try { return await rotClaimSettle(ref, patch); }
    catch (e) {
      if (e.message === 'SETTLED') { await interaction.editReply({ content: '💡 這張表已經結算過了（可能剛剛有人先按了），沒有重複結算。', components: [] }); return null; }
      if (e.message === 'GONE') { await interaction.editReply('❌ 這張排班表已經不存在了。'); return null; }
      console.error('結算寫入失敗:', e);
      await interaction.editReply('❌ 結算沒有成功，這次沒有更動任何內容，請再按一次結算。');
      return null;
    }
  };

  // 賣得比買得貴 → 問開表者要不要把賺的分給大家。
  // 但「不分攤」本來就是賺賠都算墊付人的，再問一次只是多一步。
  if (net < 0 && splitMode === ROT_SPLIT_NONE) {
    const live = await claim({ sellPrice, splitMode, isClosed: true, settled: true, shareProfit: false });
    if (!live) return;
    return await rotPostSettlement(interaction, rotId, { ...live, sellPrice, splitMode, isClosed: true, settled: true }, false);
  }
  const merged = { ...rot, sellPrice, splitMode };
  if (net < 0) {
    if (!(await claim({ sellPrice, splitMode }))) return;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`rot_profit_share_${rotId}`).setLabel('💸 分給大家').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`rot_profit_keep_${rotId}`).setLabel('🙅 我自己留').setStyle(ButtonStyle.Secondary)
    );
    return await interaction.editReply({
      content: `💹 這趟**轉手賺了 ${formatMeso(-net)}**（買 ${formatMeso(merged.buyPrice)}、賣 ${formatMeso(sellPrice)}）。\n`
        + '要把賺的分給有打的人嗎？選完才會公開結算。',
      components: [row]
    });
  }

  const liveFinal = await claim({ sellPrice, splitMode, isClosed: true, settled: true, shareProfit: true });
  if (!liveFinal) return;
  return await rotPostSettlement(interaction, rotId, { ...liveFinal, sellPrice, splitMode, isClosed: true, settled: true }, true);
}

// 公開貼出結算報告，並把排班面板一起更新成已結束
async function rotPostSettlement(interaction, rotId, rot, shareProfit) {
  const { embed, mentions } = buildRotationSettlement(rot, Date.now(), shareProfit);
  await refreshRotationMessage(rotId, rot, interaction);

  try {
    const ch = interaction.channel;
    if (!ch?.isTextBased()) throw new Error('這裡不能發訊息');
    await ch.send({
      content: mentions.length ? mentions.map(u => `<@${u}>`).join(' ') : undefined,
      embeds: [embed]
    });
  } catch (e) {
    console.error('張貼接圖結算失敗:', e.message);
    const msg = '⚠️ 結算算好了但貼不出去（機器人可能沒有發言權限）。下面是結算內容：';
    if (interaction.deferred || interaction.replied) {
      return await interaction.followUp({ content: msg, embeds: [embed], flags: MessageFlags.Ephemeral });
    }
    return await interaction.reply({ content: msg, embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  const done = '✅ 已結算並公開貼到頻道。';
  if (interaction.deferred || interaction.replied) {
    return await interaction.editReply({ content: done, components: [], embeds: [] }).catch(async () => {
      await interaction.followUp({ content: done, flags: MessageFlags.Ephemeral });
    });
  }
  return await interaction.reply({ content: done, flags: MessageFlags.Ephemeral });
}

async function refreshRotationMessage(rotId, rot, interaction = null) {
  if (!rot?.channelId || !rot?.messageId) return false;
  try {
    const ch = await client.channels.fetch(rot.channelId);
    if (!ch?.isTextBased()) throw new Error('頻道不存在或不是文字頻道');
    const m = await ch.messages.fetch(rot.messageId);
    await m.edit({ embeds: [buildRotationEmbed(rot)], components: buildRotationComponents(rotId, rot) });
    return true;
  } catch (e) {
    console.error('重繪排班表失敗:', e.message);
    await warnRefreshFailed(interaction, '熱門地圖排隊');
    return false;
  }
}

// 判斷是不是這團的隊長（或管理員）
function isPartyLeader(pData, interaction) {
  return pData.creatorId === interaction.user.id ||
         isSuperAdmin(interaction.user.id, interaction.memberPermissions);
}

// 隊長設定「這團需要哪些 Buff」的 icon 點選面板
function buildReqBuffPanel(pId, reqBuffs) {
  const on = new Set(reqBuffs || []);
  const rows = [];
  for (let i = 0; i < STANDARD_PARTY_BUFFS.length; i += 4) {
    const row = new ActionRowBuilder();
    STANDARD_PARTY_BUFFS.slice(i, i + 4).forEach((b, k) => {
      const idx = i + k;
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`party_bt_${pId}_${idx}`)
          .setLabel(`${buffIcon(b)} ${b}`)
          .setStyle(on.has(b) ? ButtonStyle.Success : ButtonStyle.Secondary)
      );
    });
    rows.push(row);
  }
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`party_bt_done_${pId}`).setLabel('✅ 設定完成').setStyle(ButtonStyle.Primary)
  ));
  const picked = (reqBuffs || []).map(b => `${buffIcon(b)}${b}`).join('　') || '（尚未設定，代表不限）';
  return {
    content: '🎯 **【設定這團需要哪些 Buff】**\n點一下加入需求、再點一下取消。\n\n目前需求：' + picked,
    components: rows
  };
}

// 建立「新增分身」表單 (本人與管理員代添共用)
function buildAddCharModal(targetUid) {
  const modal = new ModalBuilder()
    .setCustomId('modal_card_add_char')
    .setTitle('名片管理 - 新增分身角色');
  modal.addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('add_char_ign').setLabel('角色遊戲 ID (必填)').setStyle(TextInputStyle.Short).setRequired(true)),
    jobSelectLabel('add_char_job', '職業 (必選)'),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('add_char_level').setLabel('等級 (必填)').setValue('120').setStyle(TextInputStyle.Short).setRequired(true))
  );
  return modal;
}

// 用角色名稱反查名冊。直接掃 Firestore，所以**已經退群的人也找得到** ——
// 原本只能從群內成員挑，退群的人留下的角色就永遠清不掉。
async function searchCharactersByIgn(keyword) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw || !db) return [];
  const snap = await db.collection('member_profiles').get();
  const hits = [];

  snap.forEach(doc => {
    const d = doc.data();
    if (d.mainIgn && d.mainIgn.toLowerCase().includes(kw)) {
      hits.push({
        uid: doc.id, ign: d.mainIgn, job: d.mainJob || '冒險家', lv: d.mainLevel || '1',
        isMain: true, idx: -1, nickname: d.nickname, subCount: (d.subs || []).length
      });
    }
    (d.subs || []).forEach((s, i) => {
      if (s?.ign && s.ign.toLowerCase().includes(kw)) {
        hits.push({
          uid: doc.id, ign: s.ign, job: s.job || '冒險家', lv: s.level || '1',
          isMain: false, idx: i, nickname: d.nickname
        });
      }
    });
  });

  // 完全相符的排前面，免得打「霜」要在一堆模糊結果裡找「沁霜」
  return hits.sort((a, b) => {
    const ea = a.ign.toLowerCase() === kw ? 0 : 1;
    const eb = b.ign.toLowerCase() === kw ? 0 : 1;
    return ea - eb || a.ign.localeCompare(b.ign);
  });
}

// 整筆名冊被刪掉時，把身分組收回來。回傳這個人是否還在群內。
async function clearMemberRoles(guild, userId) {
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  const strip = [...Object.values(ROLES.JOBS), ROLES.VERIFIED, ROLES.WARDEN_200, ROLES.RETIRED]
    .filter(Boolean)
    .filter(id => member.roles.cache.has(id));
  if (strip.length) await member.roles.remove(strip).catch(() => {});
  if (ROLES.UNVERIFIED) await member.roles.add(ROLES.UNVERIFIED).catch(() => {});
  return true;
}

// 為指定成員建立「要刪除哪隻分身」的下拉選單（等級更新已改為批次表單）
async function buildCharSelectRowForUser(targetUid, operatorId) {
  const profile = await fetchUserDocSafe(targetUid);
  const chars = (profile.subs || [])
    .map((sub, i) => ({ ign: sub?.ign, job: sub?.job, lv: sub?.level, idx: i }))
    .filter(c => c.ign);

  if (!chars.length) return null;
  userChoiceMap.set(`target_del_user_${operatorId}`, targetUid);

  const options = chars.slice(0, 25).map(c =>
    new StringSelectMenuOptionBuilder()
      .setLabel(`⚔️ 分身：${c.ign} (${c.job} Lv.${c.lv})`.substring(0, 100))
      .setValue(`del_char_${targetUid}_${c.idx}_${c.ign}`.substring(0, 100))
  );

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('select_char_to_delete')
      .setPlaceholder('⚠️ 請選擇欲刪除的分身角色')
      .addOptions(options)
  );
}

// ===================== 199 巔峰試煉／200 登頂儀式 =====================
// 資料：member_profiles.lv199（綁本尊角色的起算日、已發週數、經驗值、加油數）、lv200（慶祝過／待發）；
//       lv199_cards/<訊息id>_<userId> 記每張卡片，按鈕與重畫都靠它。
// 發卡一律走頻道路徑（不走互動回覆），回覆卡住也不影響。
const LV_CARDS = 'lv199_cards';
const LV_CLAIM_MS = 120000;       // 發卡佔位：避免排程、立即發送、部署重疊的兩個實例重複發
const LV_PER_MESSAGE = 5;         // Discord 一則訊息最多 5 排按鈕

// ── LV199 純邏輯 ──
const lvKey = (s) => String(s || '').trim().toLowerCase();
const lv199Day = (startMs, nowMs) => Math.floor((nowMs + TPE_OFFSET_MS) / 86400000) - Math.floor((startMs + TPE_OFFSET_MS) / 86400000) + 1;
const lv199Week = (day) => Math.max(0, Math.floor((day - 1) / 7));
const lv199Tier = (week) => (week >= 8 ? 'gold' : week >= 4 ? 'silver' : 'bronze');

function lv199ParseExp(raw) {
  const m = String(raw ?? '').match(/^\s*(\d{1,2}(?:\.\d{1,2})?)\s*[%％]?\s*$/);
  return m ? Number(m[1]) : null;
}

// 字型畫不出的符號（表情、特殊圖案）直接略過，不能畫成方塊
function lv199CleanText(s) {
  return String(s ?? '')
    .replace(/[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\x20-\x7E·‐-‧　-〿ー＀-･]/gu, '')
    .trim();
}

// 回傳綁定目前本尊的 199 狀態；沒有或換了角色就新建（舊欄位 reach199At 當起算日）
function lv199State(profile, nowMs) {
  const cur = profile.lv199;
  if (cur && lvKey(cur.ign) === lvKey(profile.mainIgn)) return cur;
  const legacy = profile.reach199At?.toMillis?.();
  return {
    ign: profile.mainIgn || '', start: legacy || nowMs, sentWeek: -1, claimAt: null,
    exp: null, expWeek: null, prevExp: null, prevWeek: null, cheers: 0
  };
}

function lv199ApplyExp(state, exp, week) {
  const next = { ...state, exp, expWeek: week };
  if (state.expWeek != null && state.expWeek < week) { next.prevExp = state.exp; next.prevWeek = state.expWeek; }
  return next;
}

// 本尊等級寫入前呼叫。patch 併進同一次 merge 寫入；arrived＝剛變成 199；summit＝要慶祝 200
function lv199Transition(prev, next, nowMs) {
  const k = lvKey(next.mainIgn);
  const level = parseInt(next.mainLevel) || 0;
  const sameMain = !!prev.mainIgn && lvKey(prev.mainIgn) === k;
  const recorded = parseInt(sameMain ? prev.mainLevel : (prev.subs || []).find(s => lvKey(s?.ign) === k)?.level) || 0;
  const done = [...(prev.lv200?.done || [])];
  let pending = prev.lv200?.pending || null;
  let changed200 = false, summit = false, arrived = false;
  const patch = {};

  // 名冊上本來就 200（且不是正在等發卡）的角色視為慶祝過，之後改低再改回也不發
  const markDone = (ign) => {
    if (ign && lvKey(pending?.ign) !== ign && !done.includes(ign)) { done.push(ign); changed200 = true; }
  };
  if (parseInt(prev.mainLevel) >= 200) markDone(lvKey(prev.mainIgn));
  if (recorded >= 200) markDone(k);

  // 還沒發出去就改回 200 以下：當作填錯，取消
  if (pending && lvKey(pending.ign) === k && level < 200) { pending = null; changed200 = true; }

  const base = { mainIgn: next.mainIgn, lv199: prev.lv199, reach199At: sameMain && recorded === 199 ? prev.reach199At : null };

  if (level >= 200 && recorded > 0 && recorded < 200 && !done.includes(k) && lvKey(pending?.ign) !== k) {
    const tracked = (prev.lv199 && lvKey(prev.lv199.ign) === k) || base.reach199At ? lv199State(base, nowMs) : null;
    const days = tracked ? lv199Day(tracked.start, nowMs) : null;
    pending = {
      ign: next.mainIgn, job: next.mainJob || '冒險家', at: nowMs, claimAt: null,
      days, weeks: days == null ? null : lv199Week(days), cheers: tracked?.cheers || 0
    };
    changed200 = true; summit = true;
  }

  if (level === 199) {
    if (!(prev.lv199 && lvKey(prev.lv199.ign) === k)) {
      patch.lv199 = lv199State(base, nowMs);
      patch.reach199At = null;
      arrived = !(sameMain && recorded === 199);
    }
  } else if (level < 199 && (prev.lv199 || prev.reach199At)) {
    patch.lv199 = null;
    patch.reach199At = null;
  }

  if (changed200) patch.lv200 = { done, pending, hasPending: !!pending };
  return { patch, arrived, summit };
}

// 改本尊角色名時沿用起算日與慶祝紀錄
function lv199Rename(profile, oldIgn, newIgn) {
  const patch = {};
  if (profile.lv199 && lvKey(profile.lv199.ign) === lvKey(oldIgn)) patch.lv199 = { ...profile.lv199, ign: newIgn };
  const rec = profile.lv200;
  if (rec) {
    const done = [...(rec.done || [])];
    if (done.includes(lvKey(oldIgn))) done.push(lvKey(newIgn));
    const pending = rec.pending && lvKey(rec.pending.ign) === lvKey(oldIgn) ? { ...rec.pending, ign: newIgn } : (rec.pending || null);
    patch.lv200 = { done, pending, hasPending: !!pending };
  }
  return patch;
}
// ── LV199 純邏輯結束 ──

// 讀名冊、判定、寫入放在同一個交易：兩個送出同時到（或部署重疊）時，後到的會看到前一個寫完的結果
async function lvWriteWithTransition(userId, payload, decide) {
  const ref = db.collection('member_profiles').doc(userId);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const decided = decide(snap.exists ? snap.data() : {});
    tx.set(ref, { ...payload, ...decided.patch }, { merge: true });
    return decided;
  });
  invalidateProfile(userId);
  return result;
}

// 這次開機已經送出去的卡：記錄寫不進資料庫時，之後只補記錄、不重發
const lvDelivered = new Set();
const lvInFlight = new Set();

// 卡已經送出，記錄一定要盡量寫進去
async function lvPersist(write) {
  for (let attempt = 1; ; attempt++) {
    try { return await write(); }
    catch (e) {
      if (attempt >= 3) throw e;
      await sleep(500 * attempt);
    }
  }
}

// ── 繪圖 ──
// 套件或字型載不進來時機器人照常運作，卡片改成文字版
let lvCanvas = null;
try {
  const lib = require('@napi-rs/canvas');
  const fontFile = path.join(__dirname, 'assets', 'NotoSansTC.ttf');
  if (!fs.existsSync(fontFile) || !lib.GlobalFonts.registerFromPath(fontFile, 'LvFont')) throw new Error('字型載入失敗');
  lvCanvas = lib;
} catch (e) {
  console.error('LV199 畫圖功能停用，卡片改發文字版：', e.message);
}

const LV_TIERS = {
  bronze: { name: '銅', hi: '#ffdcb8', mid: '#cd8650', lo: '#6e3f1f', color: 0xCD8650 },
  silver: { name: '銀', hi: '#ffffff', mid: '#b9c6d8', lo: '#5d6b82', color: 0xB9C6D8 },
  gold: { name: '金', hi: '#fff4bf', mid: '#e9b63c', lo: '#835a0c', color: 0xE9B63C }
};

function lvText(ctx, str, x, y, { size, weight = 500, color = '#fff', align = 'left', max, spacing = 0, glow } = {}) {
  ctx.save();
  ctx.letterSpacing = `${spacing}px`;
  let s = size;
  ctx.font = `${weight} ${s}px LvFont`;
  while (max && ctx.measureText(str).width > max && s > 14) ctx.font = `${weight} ${--s}px LvFont`;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  if (glow) { ctx.shadowColor = glow; ctx.shadowBlur = 24; }
  ctx.fillStyle = color;
  ctx.fillText(str, x, y, max);
  ctx.restore();
}
function lvMetal(ctx, x0, y0, x1, y1, t) {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  g.addColorStop(0, t.hi); g.addColorStop(0.35, t.mid); g.addColorStop(0.55, t.lo);
  g.addColorStop(0.78, t.mid); g.addColorStop(1, t.hi);
  return g;
}
function lvCircle(ctx, x, y, r) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); }
function lvRoundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }
function lvRays(ctx, x, y, r, n, color) {
  ctx.save(); ctx.translate(x, y); ctx.fillStyle = color;
  for (let i = 0; i < n; i++) {
    ctx.rotate((Math.PI * 2) / n);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(r, -r * 0.045); ctx.lineTo(r, r * 0.045); ctx.closePath(); ctx.fill();
  }
  ctx.restore();
}
function lvStar(ctx, x, y, r, fill) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5, rr = i % 2 ? r * 0.45 : r;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
}
function lvRibbon(ctx, x, y, w, len, c1, c2) {
  for (const dir of [-1, 1]) {
    ctx.save(); ctx.translate(x + dir * w * 0.55, y); ctx.rotate(-dir * 0.32);
    ctx.beginPath(); ctx.moveTo(-w / 2, 0); ctx.lineTo(w / 2, 0); ctx.lineTo(w / 2, len);
    ctx.lineTo(0, len - w * 0.45); ctx.lineTo(-w / 2, len); ctx.closePath();
    ctx.fillStyle = c1; ctx.fill();
    ctx.fillStyle = c2; ctx.fillRect(-w * 0.12, 0, w * 0.24, len - w * 0.55);
    ctx.restore();
  }
}
function lvScallop(ctx, x, y, r, teeth, t) {
  ctx.beginPath();
  for (let i = 0; i <= teeth * 2; i++) {
    const a = (i * Math.PI) / teeth, rr = i % 2 ? r * 0.94 : r;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath(); ctx.fillStyle = lvMetal(ctx, x - r, y - r, x + r, y + r, t); ctx.fill();
}
async function lvFace(ctx, buf, name, x, y, r) {
  const img = buf ? await lvCanvas.loadImage(buf).catch(() => null) : null;
  ctx.save(); lvCircle(ctx, x, y, r); ctx.clip();
  if (img) ctx.drawImage(img, x - r, y - r, r * 2, r * 2);
  else {
    ctx.fillStyle = '#26314d'; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    lvText(ctx, Array.from(lv199CleanText(name) || '?')[0], x, y + r * 0.34, { size: r, weight: 800, align: 'center' });
  }
  ctx.restore();
}

// 週里程碑：橫式藍底
async function lvDrawWeekly({ ign, job, week, day, exp, delta }, avatarBuf) {
  const W = 1000, H = 460, canvas = lvCanvas.createCanvas(W, H), ctx = canvas.getContext('2d');
  const t = LV_TIERS[lv199Tier(week)];
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#0b1230'); bg.addColorStop(0.55, '#152a63'); bg.addColorStop(1, '#0c1a3d');
  const mx = 205, my = 205;
  lvRoundRect(ctx, 0, 0, W, H, 28); ctx.fillStyle = bg; ctx.fill();
  ctx.save(); ctx.clip(); lvRays(ctx, mx, my, 520, 24, 'rgba(140,180,255,0.07)'); ctx.restore();
  lvRoundRect(ctx, 12, 12, W - 24, H - 24, 20); ctx.strokeStyle = 'rgba(150,185,255,0.35)'; ctx.lineWidth = 2; ctx.stroke();

  lvRibbon(ctx, mx, my + 70, 66, 165, '#2f55c4', '#dfe8ff');
  ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 22; ctx.shadowOffsetY = 8;
  lvScallop(ctx, mx, my, 148, 36, t); ctx.restore();
  lvCircle(ctx, mx, my, 128); ctx.fillStyle = '#101a3a'; ctx.fill();
  lvCircle(ctx, mx, my, 121); ctx.fillStyle = lvMetal(ctx, mx + 120, my - 120, mx - 120, my + 120, t); ctx.fill();
  await lvFace(ctx, avatarBuf, ign, mx, my, 108);
  lvRoundRect(ctx, mx - 78, my + 118, 156, 46, 23); ctx.fillStyle = lvMetal(ctx, mx - 78, my + 118, mx + 78, my + 164, t); ctx.fill();
  lvRoundRect(ctx, mx - 71, my + 124, 142, 34, 17); ctx.fillStyle = '#101a3a'; ctx.fill();
  lvText(ctx, `${t.name}勳章`, mx, my + 149, { size: 22, weight: 700, color: t.hi, align: 'center', spacing: 3 });

  const X = 420;
  lvText(ctx, '巔 峰 試 煉', X, 82, { size: 22, color: '#9db8ff', spacing: 4 });
  lvText(ctx, week === 0 ? '抵達 LV.199' : `第 ${week} 週里程碑`, X, 146, { size: 54, weight: 900, color: t.hi, max: 530 });
  lvText(ctx, lv199CleanText(ign) || '冒險者', X, 214, { size: 40, weight: 800, max: 530 });
  lvText(ctx, `${lv199CleanText(job)}　·　LV.199　·　第 ${day} 天`, X, 256, { size: 22, color: '#b8c7ee', max: 530 });

  if (exp != null) {
    lvText(ctx, '最後一哩', X, 320, { size: 20, color: '#9db8ff' });
    lvText(ctx, `${exp.toFixed(2)}%`, X + 530, 322, { size: 34, weight: 800, align: 'right' });
    lvRoundRect(ctx, X, 338, 530, 22, 11); ctx.fillStyle = 'rgba(255,255,255,0.12)'; ctx.fill();
    const w = Math.max(22, (530 * exp) / 100);
    const bar = ctx.createLinearGradient(X, 0, X + w, 0);
    bar.addColorStop(0, '#3f7bff'); bar.addColorStop(1, '#8ff0ff');
    lvRoundRect(ctx, X, 338, w, 22, 11); ctx.fillStyle = bar; ctx.fill();
    lvText(ctx, '每一格經驗，都算數。', X, 394, { size: 22, color: '#dbe5ff' });
    if (delta != null) {
      lvText(ctx, `本週 ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}%`, X + 530, 394, { size: 22, weight: 700, color: delta >= 0 ? '#8ff0c0' : '#ffb4a8', align: 'right' });
    }
  } else {
    lvRoundRect(ctx, X, 308, 530, 90, 16); ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fill();
    lvText(ctx, week === 0 ? '最後一哩路，大家一起走。' : '每一週的堅持，都值得一枚勳章。', X + 265, 363, { size: 26, weight: 600, color: '#dbe5ff', align: 'center', max: 490 });
  }
  return canvas.encode('png');
}

function lvCrown(ctx, x, y, s, t) {
  ctx.save(); ctx.translate(x, y); ctx.scale(s, s);
  ctx.shadowColor = 'rgba(255,200,60,0.8)'; ctx.shadowBlur = 30;
  ctx.beginPath();
  ctx.moveTo(-90, 40); ctx.lineTo(-108, -48); ctx.lineTo(-52, -8); ctx.lineTo(0, -78);
  ctx.lineTo(52, -8); ctx.lineTo(108, -48); ctx.lineTo(90, 40); ctx.closePath();
  ctx.fillStyle = lvMetal(ctx, -100, -70, 100, 60, t); ctx.fill();
  ctx.shadowBlur = 0;
  lvRoundRect(ctx, -94, 44, 188, 24, 8); ctx.fill();
  for (const [px, py] of [[-108, -54], [0, -86], [108, -54]]) { lvCircle(ctx, px, py, 12); ctx.fill(); }
  for (const [px, col] of [[-50, '#4fb8ff'], [0, '#ff4f6d'], [50, '#4fb8ff']]) { lvCircle(ctx, px, 56, 7.5); ctx.fillStyle = col; ctx.fill(); }
  lvCircle(ctx, 0, -6, 13); ctx.fillStyle = '#ff4f6d'; ctx.fill();
  ctx.restore();
}
function lvLaurel(ctx, x, y, r, t) {
  const leaf = (px, py, angle, len, fill) => {
    ctx.save(); ctx.translate(px, py); ctx.rotate(angle);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(len * 0.5, -len * 0.38, len, 0);
    ctx.quadraticCurveTo(len * 0.5, len * 0.38, 0, 0); ctx.fillStyle = fill; ctx.fill(); ctx.restore();
  };
  for (const dir of [-1, 1]) {
    for (let i = 0; i < 9; i++) {
      const th = Math.PI / 2 + dir * (0.66 + i * 0.218);
      const px = x + Math.cos(th) * r, py = y + Math.sin(th) * r;
      const along = th + dir * Math.PI / 2;
      const fill = lvMetal(ctx, px - 30, py - 30, px + 30, py + 30, t);
      leaf(px, py, along - 0.55, 50 - i * 2, fill);
      leaf(px, py, along + 0.55, 50 - i * 2, fill);
    }
  }
}

// 200 登頂：直式金色大卡
async function lvDrawSummit({ ign, job, days, weeks, cheers, at }, avatarBuf) {
  const W = 1000, H = 1370, canvas = lvCanvas.createCanvas(W, H), ctx = canvas.getContext('2d');
  const t = LV_TIERS.gold, cx = W / 2, my = 520;
  const bg = ctx.createRadialGradient(cx, my, 60, cx, my, 950);
  bg.addColorStop(0, '#5a3d0a'); bg.addColorStop(0.4, '#241705'); bg.addColorStop(1, '#070503');
  lvRoundRect(ctx, 0, 0, W, H, 36); ctx.fillStyle = bg; ctx.fill();
  ctx.save(); ctx.clip();
  lvRays(ctx, cx, my, 1100, 36, 'rgba(255,205,90,0.085)');
  let seed = 987654321; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 20; i++) rnd();
  for (let i = 0; i < 90; i++) {
    const x = 50 + rnd() * (W - 100), y = 50 + rnd() * (H - 100);
    if (Math.hypot(x - cx, y - my) < 310 || (y > 860 && Math.abs(x - cx) < 390)) continue;
    if (i % 3 === 0) lvStar(ctx, x, y, 5 + rnd() * 9, 'rgba(255,228,140,0.85)');
    else { lvCircle(ctx, x, y, 1.5 + rnd() * 3); ctx.fillStyle = 'rgba(255,222,130,0.6)'; ctx.fill(); }
  }
  ctx.restore();
  for (const [inset, lw] of [[18, 10], [40, 3]]) {
    lvRoundRect(ctx, inset, inset, W - inset * 2, H - inset * 2, 30 - inset / 4);
    ctx.strokeStyle = lvMetal(ctx, 0, 0, W, H, t); ctx.lineWidth = lw; ctx.stroke();
  }
  for (const [x, y] of [[40, 40], [W - 40, 40], [40, H - 40], [W - 40, H - 40]]) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 4); ctx.fillStyle = lvMetal(ctx, -18, -18, 18, 18, t);
    ctx.fillRect(-18, -18, 36, 36); ctx.restore();
  }

  lvText(ctx, '登 頂 傳 說', cx, 122, { size: 30, color: '#ffdf8a', align: 'center', spacing: 10 });
  lvLaurel(ctx, cx, my, 272, t);
  lvRibbon(ctx, cx, my + 175, 86, 130, '#8d1224', '#f6cf6a');
  ctx.save(); ctx.shadowColor = 'rgba(255,190,50,0.75)'; ctx.shadowBlur = 60;
  lvScallop(ctx, cx, my, 228, 48, t); ctx.restore();
  lvCircle(ctx, cx, my, 202); ctx.fillStyle = '#1b1104'; ctx.fill();
  lvCircle(ctx, cx, my, 193); ctx.fillStyle = lvMetal(ctx, cx + 190, my - 190, cx - 190, my + 190, t); ctx.fill();
  lvCircle(ctx, cx, my, 176); ctx.fillStyle = '#1b1104'; ctx.fill();
  await lvFace(ctx, avatarBuf, ign, cx, my, 168);
  lvCrown(ctx, cx, 236, 1.05, t);
  lvStar(ctx, cx - 190, 220, 17, t.hi); lvStar(ctx, cx + 190, 220, 17, t.hi);

  const big = ctx.createLinearGradient(0, 830, 0, 950);
  big.addColorStop(0, '#fffbe6'); big.addColorStop(0.5, '#ffd564'); big.addColorStop(1, '#b97f12');
  lvText(ctx, 'LV.200', cx, 940, { size: 132, weight: 900, color: big, align: 'center', glow: 'rgba(255,190,50,0.9)' });
  lvText(ctx, '典獄長至尊勳章', cx, 1016, { size: 48, weight: 800, color: '#ffe9a8', align: 'center', spacing: 8 });
  ctx.fillStyle = lvMetal(ctx, 250, 0, 750, 0, t); ctx.fillRect(250, 1045, 500, 3); lvStar(ctx, cx, 1046, 15, t.hi);
  lvText(ctx, lv199CleanText(ign) || '冒險者', cx, 1124, { size: 54, weight: 900, align: 'center', max: 780 });
  lvText(ctx, lv199CleanText(job), cx, 1168, { size: 26, color: '#e6cf9a', align: 'center', max: 780 });

  const stats = [];
  if (days != null) stats.push(['最後一哩', `${days} 天`], ['里程碑', `${weeks} 週`]);
  stats.push(['收到加油', `${cheers} 次`]);
  const bw = 230, gap = 24, total = stats.length * bw + (stats.length - 1) * gap;
  stats.forEach(([k, v], i) => {
    const x = cx - total / 2 + i * (bw + gap);
    lvRoundRect(ctx, x, 1192, bw, 94, 18); ctx.fillStyle = 'rgba(255,215,110,0.09)'; ctx.fill();
    ctx.strokeStyle = 'rgba(255,215,110,0.45)'; ctx.lineWidth = 2; ctx.stroke();
    lvText(ctx, k, x + bw / 2, 1226, { size: 20, color: '#e6cf9a', align: 'center' });
    lvText(ctx, v, x + bw / 2, 1268, { size: 34, weight: 800, color: '#fff3c9', align: 'center', max: bw - 20 });
  });
  lvText(ctx, `${lvDateText(at)}　登頂`, cx, 1317, { size: 19, color: '#b89c63', align: 'center', spacing: 3 });
  return canvas.encode('png');
}

function lvDateText(ms) {
  const d = new Date(ms + TPE_OFFSET_MS);
  return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function lvAvatar(userId) {
  try {
    const user = await client.users.fetch(userId);
    const res = await fetch(user.displayAvatarURL({ extension: 'png', size: 256 }), { signal: AbortSignal.timeout(5000) });
    return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  } catch (e) {
    console.warn(`LV199 頭貼抓取失敗（${userId}）：`, e.message);
    return null;
  }
}

// ── 組訊息 ──
function lvTextEmbed(card) {
  if (card.kind === 'summit') {
    return new EmbedBuilder().setColor(0xF1C40F).setTitle('👑 登頂傳說・典獄長至尊勳章')
      .setDescription(`<@${card.uid}>　**${mdSafe(card.ign)}**　${card.job}\n達成 **Lv.200**！`
        + (card.days != null ? `\n最後一哩 ${card.days} 天・${card.weeks} 週` : '') + `\n收到加油 ${card.cheers} 次`);
  }
  return new EmbedBuilder().setColor(LV_TIERS[lv199Tier(card.week)].color)
    .setTitle(card.week === 0 ? '🏔️ 巔峰試煉・抵達 LV.199' : `🏅 巔峰試煉・第 ${card.week} 週里程碑`)
    .setDescription(`<@${card.uid}>　**${mdSafe(card.ign)}**　${card.job}\n第 ${card.day} 天`
      + (card.exp != null ? `\n最後一哩 ${card.exp.toFixed(2)}%` : '')
      + (card.delta != null ? `（本週 ${card.delta >= 0 ? '+' : ''}${card.delta.toFixed(2)}%）` : ''));
}

async function lvVisuals(cards) {
  const embeds = [], files = [];
  for (const card of cards) {      // 一張一張畫，免費主機記憶體有限
    let png = null;
    if (lvCanvas) {
      try {
        const avatar = await lvAvatar(card.uid);
        png = card.kind === 'summit' ? await lvDrawSummit(card, avatar) : await lvDrawWeekly(card, avatar);
      } catch (e) { console.error(`LV199 畫圖失敗（${card.uid}），改發文字卡：`, e.message); }
    } else console.error(`LV199 畫圖功能停用（${card.uid}），改發文字卡`);
    if (!png) { embeds.push(lvTextEmbed(card)); continue; }
    const name = `lv_${card.uid}_${Date.now()}_${files.length}.png`;
    files.push(new AttachmentBuilder(png, { name }));
    embeds.push(new EmbedBuilder().setColor(card.kind === 'summit' ? 0xF1C40F : LV_TIERS[lv199Tier(card.week)].color).setImage(`attachment://${name}`));
  }
  return { embeds, files };
}

function lvRows(cards) {
  return cards.map(card => {
    const tag = cards.length > 1 ? `｜${card.ign}` : '';
    const count = (card.by || []).length;
    const row = new ActionRowBuilder();
    if (card.kind === 'weekly') {
      row.addComponents(new ButtonBuilder().setCustomId(`lv199_exp_${card.uid}`).setLabel(`填寫經驗值${tag}`.slice(0, 80)).setStyle(ButtonStyle.Primary));
    }
    row.addComponents(new ButtonBuilder().setCustomId(`lv199_cheer_${card.uid}`)
      .setLabel(`${card.kind === 'summit' ? '獻上祝賀' : '一起加油'} ${count}${tag}`.slice(0, 80))
      .setStyle(ButtonStyle.Success));
    return row;
  });
}

// 送出卡片並記下每一張。回傳 { ok, reason }
async function lvSendCards(channelId, cards) {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) throw new Error('找不到頻道');
    const uids = cards.map(c => c.uid);
    const mentions = uids.map(u => `<@${u}>`).join(' ');
    const summit = cards[0].kind === 'summit';
    const content = summit ? `🎊 @everyone 傳奇現世！${mentions} 登上 Lv.200！`
      : cards.length > 1 ? `🏔️ 巔峰試煉里程碑！${mentions}`
        : cards[0].week === 0 ? `🏔️ ${mentions} 抵達 LV.199，巔峰試煉開始！`
          : `🏅 ${mentions} 巔峰試煉第 ${cards[0].week} 週里程碑！`;
    const message = await channel.send({
      content, ...(await lvVisuals(cards)), components: lvRows(cards),
      allowedMentions: { parse: summit ? ['everyone'] : [], users: uids }
    });
    for (const [order, card] of cards.entries()) {
      await db.collection(LV_CARDS).doc(`${message.id}_${card.uid}`)
        .set({ ...card, messageId: message.id, channelId, order, by: [] })
        .catch(e => console.error(`LV199 卡片紀錄寫入失敗（${card.uid}），按鈕會失效：`, e.message));
    }
    return { ok: true };
  } catch (e) {
    console.error('LV199 發卡失敗：', e.message);
    return { ok: false, reason: e.message };
  }
}

async function lvMessageCards(messageId) {
  const snap = await db.collection(LV_CARDS).where('messageId', '==', messageId).get();
  return snap.docs.map(d => d.data()).sort((a, b) => a.order - b.order);
}

// 按鈕數字或經驗值有變動後改原訊息（走頻道路徑）。同一則訊息的多張卡要整組重建，才不會弄丟別人的
const lvRefreshQueue = new Map();
// 同一則訊息一次只改一個：不然較慢的重畫會拿舊資料蓋掉較新的結果
function lvRefreshMessage(messageId, redraw) {
  const run = (lvRefreshQueue.get(messageId) || Promise.resolve()).catch(() => {}).then(() => lvApplyRefresh(messageId, redraw));
  lvRefreshQueue.set(messageId, run);
  run.catch(() => {}).then(() => { if (lvRefreshQueue.get(messageId) === run) lvRefreshQueue.delete(messageId); });
  return run;
}

async function lvApplyRefresh(messageId, redraw) {
  const cards = await lvMessageCards(messageId);
  if (!cards.length) return;
  const channel = await client.channels.fetch(cards[0].channelId);
  const payload = { components: lvRows(cards) };
  if (redraw) Object.assign(payload, await lvVisuals(cards), { attachments: [] });
  await channel.messages.edit(messageId, payload);
}

// ── 週里程碑 ──
// 佔位成功才回傳要發的卡。created＝這次才建立起算日（上線初期一起併成一則）
async function lvClaimWeekly(userId) {
  const ref = db.collection('member_profiles').doc(userId);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data();
    if (String(data.mainLevel) !== '199' || data.isRetired) return null;
    const now = Date.now();
    const state = lv199State(data, now);
    const created = state !== data.lv199;
    const day = lv199Day(state.start, now), week = lv199Week(day);
    const due = state.sentWeek < week && !(state.claimAt && now - state.claimAt < LV_CLAIM_MS);
    if (!due && !created) return null;
    tx.set(ref, { lv199: { ...state, claimAt: due ? now : state.claimAt }, reach199At: null }, { merge: true });
    if (!due) return null;
    return {
      created,
      card: {
        kind: 'weekly', uid: userId, ign: data.mainIgn || '', job: data.mainJob || '冒險家',
        week, day, start: state.start, exp: state.exp ?? null, delta: null
      }
    };
  });
  invalidateProfile(userId);
  return result;
}

async function lvFinishWeekly(card, ok) {
  const ref = db.collection('member_profiles').doc(card.uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const state = snap.exists ? snap.data().lv199 : null;
    if (!state || state.start !== card.start) return;
    tx.set(ref, { lv199: { claimAt: null, ...(ok ? { sentWeek: card.week } : {}) } }, { merge: true });
  });
  invalidateProfile(card.uid);
}

async function lvDeliverWeekly(channelId, cards) {
  const keyOf = (c) => `w|${c.uid}|${c.start}|${c.week}`;
  const fresh = cards.filter(c => !lvDelivered.has(keyOf(c)));
  const sent = fresh.length ? await lvSendCards(channelId, fresh) : { ok: true };
  if (sent.ok) fresh.forEach(c => lvDelivered.add(keyOf(c)));
  for (const card of cards) {
    await lvPersist(() => lvFinishWeekly(card, lvDelivered.has(keyOf(card))))
      .catch(e => console.error(`LV199 發送狀態寫入失敗（${card.uid}）：`, e.message));
  }
  return { ...sent, count: fresh.length };
}

async function lvIsHere(channel, userId) {
  try { await channel.guild.members.fetch(userId); return true; }
  catch (e) {
    if (e.code !== 10007) console.error(`LV199 查成員失敗（${userId}），這次略過：`, e.message);
    return false;
  }
}

async function lvBcEntry() {
  return BC_LIST.find(x => x.key === 'bc_199') || (await bcLoadAll()).list.find(x => x.key === 'bc_199');
}

// bc_199 的每日檢查：到期的人各補最新一週一張
async function bcRun199(channelId) {
  if (!db) return { ok: false, reason: '資料庫未連線' };
  const target = channelId || REPORT_CHANNEL_ID;
  // 只用 mainLevel 篩選：多帶 isRetired==false 會漏掉沒寫過這欄位的舊文件
  const snap = await db.collection('member_profiles').where('mainLevel', '==', '199').get();
  if (snap.empty) return { ok: true, note: '目前沒有 199 等的人，所以沒有發任何訊息' };
  const channel = await client.channels.fetch(target).catch(() => null);
  if (!channel?.isTextBased()) return { ok: false, reason: '找不到這個頻道，或機器人看不到它' };

  let sentCount = 0, failure = null;
  const deliver = async (cards) => {
    const r = await lvDeliverWeekly(target, cards);
    if (r.ok) sentCount += r.count; else failure = r.reason;
  };
  const newcomers = [];
  for (const docSnap of snap.docs) {
    try {
      if (docSnap.data().isRetired || !(await lvIsHere(channel, docSnap.id))) continue;
      const due = await lvClaimWeekly(docSnap.id);
      if (!due) continue;
      if (due.created) newcomers.push(due.card); else await deliver([due.card]);
    } catch (e) {
      console.error(`LV199 檢查失敗（${docSnap.id}）：`, e.message);
      failure = e.message;
    }
  }
  for (let i = 0; i < newcomers.length; i += LV_PER_MESSAGE) await deliver(newcomers.slice(i, i + LV_PER_MESSAGE));

  if (failure) return { ok: false, reason: `有卡片沒發成功（已發 ${sentCount} 張，下次檢查會補）：${failure}` };
  return { ok: true, note: sentCount ? `已發出 ${sentCount} 張里程碑卡` : '目前沒有到期的里程碑，所以沒有發任何訊息' };
}

// ── 200 登頂（不受 bc_199 開關影響）──
async function lvSendSummit(userId) {
  const ref = db.collection('member_profiles').doc(userId);
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const pending = snap.exists ? snap.data().lv200?.pending : null;
    const now = Date.now();
    if (!pending || (pending.claimAt && now - pending.claimAt < LV_CLAIM_MS)) return null;
    tx.set(ref, { lv200: { pending: { claimAt: now } } }, { merge: true });
    return pending;
  });
  if (!claim) return;
  const key = `s|${userId}|${lvKey(claim.ign)}`;
  if (lvInFlight.has(key)) return;     // 正在送：傳送途中改回又改上去，不能再送第二張
  lvInFlight.add(key);
  try {
    if (!lvDelivered.has(key)) {
      const sent = await lvSendCards(REPORT_CHANNEL_ID, [{
        kind: 'summit', uid: userId, ign: claim.ign, job: claim.job, at: claim.at,
        days: claim.days ?? null, weeks: claim.weeks ?? null, cheers: claim.cheers || 0, week: 0
      }]);
      if (sent.ok) lvDelivered.add(key);
    }
    const ok = lvDelivered.has(key);
    await lvPersist(() => db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const rec = snap.data().lv200 || {};
      const same = !!rec.pending && lvKey(rec.pending.ign) === lvKey(claim.ign);
      if (!ok) {
        if (same && rec.pending.at === claim.at) tx.set(ref, { lv200: { pending: { claimAt: null } } }, { merge: true });
        return;
      }
      // 送出去了就一定記成慶祝過，即使傳送途中等級又被改過
      const done = [...new Set([...(rec.done || []), lvKey(claim.ign)])];
      tx.set(ref, { lv200: { done, ...(same ? { pending: null } : {}), hasPending: !same && !!rec.pending } }, { merge: true });
    }));
  } finally {
    lvInFlight.delete(key);
    invalidateProfile(userId);
  }
}

async function lvRetrySummits() {
  if (!db) return;
  try {
    const snap = await db.collection('member_profiles').where('lv200.hasPending', '==', true).get();
    for (const docSnap of snap.docs) {
      await lvSendSummit(docSnap.id).catch(e => console.error(`LV200 補發失敗（${docSnap.id}）：`, e.message));
    }
  } catch (e) { console.error('LV200 補發檢查失敗：', e.message); }
}

// 寫完等級後呼叫。刻意不讓呼叫端等：發卡和互動回覆互不相依
function lv199AfterWrite(userId, result) {
  if (!result) return;
  (async () => {
    if (result.summit) await lvSendSummit(userId);
    if (!result.arrived) return;
    const entry = await lvBcEntry();
    if (!entry?.enabled) return;
    const target = entry.channelId || REPORT_CHANNEL_ID;
    const channel = await client.channels.fetch(target);
    if (!(await lvIsHere(channel, userId))) return;
    const due = await lvClaimWeekly(userId);
    if (due) await lvDeliverWeekly(target, [due.card]);
  })().catch(e => console.error(`LV199 立即發卡失敗（${userId}），下次檢查會補：`, e.message));
}

// ── 按鈕與表單 ──
// 資料已經寫好了：回覆送不出去（回覆路徑被封鎖）也要繼續更新公開卡片
const lvReplyFailed = (e) => console.error('LV199 回覆送不出去（資料已記下）：', e.message);

async function lvHandleButton(interaction) {
  const { customId } = interaction;
  const say = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

  if (customId.startsWith('lv199_exp_')) {
    const uid = customId.replace('lv199_exp_', '');
    if (interaction.user.id !== uid) return say('💡 經驗值只有卡片本人可以填寫。');
    // 直接跳表單，不先讀資料庫
    const modal = new ModalBuilder().setCustomId(`lv199_expm_${uid}_${interaction.message.id}`).setTitle('巔峰試煉・經驗值（選填）');
    modal.addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('lv199_exp').setLabel('目前經驗值 %（0～99.99）').setPlaceholder('例如 62.35')
        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(8)));
    return interaction.showModal(modal);
  }

  const uid = customId.replace('lv199_cheer_', '');
  if (interaction.user.id === uid) return say('💡 自己的卡片，留給大家來加油。');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const messageId = interaction.message.id;
  const cardRef = db.collection(LV_CARDS).doc(`${messageId}_${uid}`);
  const profileRef = db.collection('member_profiles').doc(uid);
  const outcome = await db.runTransaction(async (tx) => {
    const cardSnap = await tx.get(cardRef);
    const profileSnap = await tx.get(profileRef);
    if (!cardSnap.exists) return 'gone';
    const card = cardSnap.data();
    if ((card.by || []).includes(interaction.user.id)) return 'dup';
    tx.set(cardRef, { by: [...(card.by || []), interaction.user.id] }, { merge: true });
    const state = profileSnap.exists ? profileSnap.data().lv199 : null;
    if (card.kind === 'weekly' && state && state.start === card.start) {
      tx.set(profileRef, { lv199: { cheers: (state.cheers || 0) + 1 } }, { merge: true });
    }
    return card.kind;
  });
  if (outcome === 'gone') return interaction.editReply('❌ 找不到這張卡片的紀錄。');
  if (outcome === 'dup') return interaction.editReply('💡 這張卡已經送過了，謝謝！');
  invalidateProfile(uid);
  await interaction.editReply(outcome === 'summit' ? '🎉 祝賀送出！' : '📣 加油送出！').catch(lvReplyFailed);
  await lvRefreshMessage(messageId, false).catch(e => console.error('LV199 更新按鈕數字失敗：', e.message));
}

async function lvHandleExpModal(interaction) {
  const [uid, messageId] = interaction.customId.replace('lv199_expm_', '').split('_');
  const say = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
  if (interaction.user.id !== uid) return say('💡 經驗值只有卡片本人可以填寫。');
  const exp = lv199ParseExp(interaction.fields.getTextInputValue('lv199_exp'));
  if (exp === null) return say('❌ 格式看不懂。請填 0～99.99，最多兩位小數，例如 `62.35`。這次沒有記錄。');

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const cardRef = db.collection(LV_CARDS).doc(`${messageId}_${uid}`);
  const profileRef = db.collection('member_profiles').doc(uid);
  const saved = await db.runTransaction(async (tx) => {
    const cardSnap = await tx.get(cardRef);
    const profileSnap = await tx.get(profileRef);
    if (!cardSnap.exists || !profileSnap.exists) return false;
    const card = cardSnap.data(), data = profileSnap.data(), state = data.lv199;
    if (String(data.mainLevel) !== '199' || !state || state.start !== card.start || card.week < state.sentWeek) return false;
    const next = lv199ApplyExp(state, exp, card.week);
    const delta = next.prevWeek === card.week - 1 && next.prevExp != null ? Math.round((exp - next.prevExp) * 100) / 100 : null;
    tx.set(profileRef, { lv199: next }, { merge: true });
    tx.set(cardRef, { exp, delta, ign: state.ign }, { merge: true });
    return true;
  });
  if (!saved) return interaction.editReply('💡 這張是之前的紀錄，請到最新的里程碑卡填寫。');
  invalidateProfile(uid);
  await interaction.editReply(`✅ 已記下 **${exp.toFixed(2)}%**，卡片更新中。`).catch(lvReplyFailed);
  await lvRefreshMessage(messageId, true).catch(e => console.error('LV199 重畫卡片失敗（經驗值已記下）：', e.message));
}

// ===================== 自動廣播管理 =====================
// 公開廣播（199 倒數、週一突襲、週二名冊、每晚突襲提醒）以前是寫死在程式裡的 cron，
// 現在改成「內建清單 + Firestore 設定」：
//  ‧ 內建廣播：預設時間寫在 BC_BUILTIN，管理員可以開／關、改星期與時間、改發送頻道
//  ‧ 自訂廣播：管理員自己新增（標題文字、星期、時間、頻道），可以改、可以刪
// 設定存在 broadcast_settings 集合；沒有設定文件的內建廣播一律照預設跑，所以資料庫是空的也不會停播。
// 營運用的提醒（揪團 30 分鐘、賭局催促、地圖排隊換班）不在這裡，那些不能關。
const BC_TZ = 'Asia/Taipei';
const BC_COLLECTION = 'broadcast_settings';
const BC_MAX_CUSTOM = 15;
const BC_DAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

async function bcSend(channelId, payload) {
  const ch = await client.channels.fetch(channelId || REPORT_CHANNEL_ID).catch(() => null);
  if (!ch?.isTextBased()) return { ok: false, reason: '找不到這個頻道，或機器人看不到它' };
  try {
    await ch.send(payload);
    return { ok: true };
  } catch (e) {
    console.error('廣播發送失敗:', e.message);
    return { ok: false, reason: e.message };
  }
}

async function bcRunRaidMon(channelId) {
  const embed = new EmbedBuilder()
    .setColor(0xE74C3C)
    .setTitle('🔔 突襲倒數：明天 08:00 歸零')
    .setDescription('明天早上 8 點維護後次數歸零！查看每隻角色還差幾次（ 只有你看得到🤫 ）');
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('btn_raid_self').setLabel('⚔️ 看我的突襲進度').setStyle(ButtonStyle.Primary)
  );
  return await bcSend(channelId, { embeds: [embed], components: [row] });
}

async function bcRunRoster(channelId) {
  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle('🔔【每週名冊維護】請大家更新角色資訊唷！')
    .setDescription('點擊下方按鈕將**自動帶入您所有角色的目前等級**，只要改數字就完成更新！\n新增／刪除角色請用 `/名冊`。');
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('btn_batch_level_self').setLabel('🆙 一次更新所有角色等級').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('btn_trigger_wizard_main').setLabel('📝 重新報到 / 加分身').setStyle(ButtonStyle.Secondary)
  );
  return await bcSend(channelId, { embeds: [embed], components: [row] });
}

async function bcRunRaidNight(channelId) {
  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle('🌙 記錄今天的突襲')
    .setDescription('按下面的按鈕看每隻角色還差幾次，也可以記下次幾點打什麼王，時間快到我會私訊你，只有你看得到 🤫');
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('btn_raid_self').setLabel('⚔️ 看我的突襲進度').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('rs_open').setLabel('📅 記突襲行程').setStyle(ButtonStyle.Success)
  );
  return await bcSend(channelId, { embeds: [embed], components: [row] });
}

// days：[] 代表每天；否則是 0(日)~6(六)。times：['HH:mm', ...]，一律台北時間。
const BC_BUILTIN = [
  { key: 'bc_199', name: '199 週里程碑', desc: '每天檢查 199 等的人，抵達當天與每滿 7 天發一張里程碑卡。固定每天檢查，星期設定無效。關閉後抵達卡也不發；200 登頂卡不受影響。', days: [], times: ['08:00'], run: bcRun199 },
  { key: 'bc_raid_mon', name: '週一突襲結算倒數', desc: '提醒週二 08:00 突襲次數歸零，附「看我的突襲進度」按鈕。', days: [1], times: ['09:00'], run: bcRunRaidMon },
  { key: 'bc_roster_tue', name: '週二名冊更新提醒', desc: '提醒大家更新角色等級，附「一次更新所有角色等級」與「重新報到」按鈕。', days: [2], times: ['09:00', '19:00'], run: bcRunRoster },
  { key: 'bc_raid_night', name: '每晚突襲睡前提醒', desc: '提醒大家把今天打的突襲記上去，附「看我的突襲進度」與「記突襲行程」按鈕。', days: [], times: ['23:00'], run: bcRunRaidNight }
];

let BC_LIST = [];                 // 最近一次載入並排程的完整清單
let BC_STATE = { ok: true, reason: '' };
const BC_TASKS = new Map();       // key -> [cron task]
let BC_CHAIN = Promise.resolve(); // 排程重建一次只跑一個，避免兩個人同時按造成重複排程
let BC_RETRY = null;

async function bcLoadAll() {
  const byKey = new Map();
  let ok = true, reason = '';
  if (!db) {
    ok = false; reason = '資料庫未連線';
  } else {
    try {
      const snap = await withTimeout(db.collection(BC_COLLECTION).get(), 8000, '讀取逾時');
      snap.forEach(d => byKey.set(d.id, d.data()));
    } catch (e) {
      ok = false; reason = e.message;
      console.error('讀取廣播設定失敗:', e.message);
    }
  }
  // 沒有設定文件、缺欄位，一律照預設（enabled 缺了就當開著，跟舊行為一致）
  const list = BC_BUILTIN.map(def => {
    const o = byKey.get(def.key) || {};
    return {
      key: def.key, name: def.name, desc: def.desc, custom: false, run: def.run,
      enabled: o.enabled !== false,
      days: def.key !== 'bc_199' && Array.isArray(o.days) ? o.days : def.days,   // 里程碑一定要每天檢查
      times: Array.isArray(o.times) && o.times.length ? o.times : def.times,
      channelId: o.channelId || null
    };
  });
  byKey.forEach((o, key) => {
    if (!o?.custom) return;
    list.push({
      key, name: o.name || '（未命名）', text: o.text || '', custom: true,
      enabled: o.enabled !== false,
      days: Array.isArray(o.days) ? o.days : [],
      times: Array.isArray(o.times) ? o.times : [],
      channelId: o.channelId || null
    });
  });
  return { ok, reason, list };
}

async function bcRunEntry(e) {
  try {
    const channelId = e.channelId || REPORT_CHANNEL_ID;
    if (e.custom) {
      return await bcSend(channelId, {
        content: String(e.text || '').slice(0, 2000),
        allowedMentions: { parse: ['users', 'roles'] }      // 不允許 @everyone／@here，避免手滑全員通知
      });
    }
    return await e.run(channelId);
  } catch (err) {
    console.error(`廣播「${e.name}」執行異常:`, err.message);
    return { ok: false, reason: err.message };
  }
}

async function bcFire(key) {
  const e = BC_LIST.find(x => x.key === key);
  if (!e || !e.enabled) return;
  const r = await bcRunEntry(e);
  if (!r.ok) console.error(`廣播「${e.name}」發送失敗：${r.reason}`);
}

async function bcApply() {
  const { ok, reason, list } = await bcLoadAll();
  BC_LIST = list;
  BC_STATE = { ok, reason };

  for (const tasks of BC_TASKS.values()) {
    tasks.forEach(t => {
      try { t.stop(); } catch (e) { console.error('停止舊排程失敗:', e.message); }
    });
  }
  BC_TASKS.clear();

  let points = 0;
  for (const e of list) {
    if (!e.enabled) continue;
    const tasks = [];
    for (const t of e.times) {
      const m = String(t).match(/^(\d{2}):(\d{2})$/);
      if (!m) continue;
      const expr = `${Number(m[2])} ${Number(m[1])} * * ${e.days.length ? e.days.join(',') : '*'}`;
      if (!cron.validate(expr)) { console.error('廣播排程格式無效:', e.key, expr); continue; }
      tasks.push(cron.schedule(expr, () => { bcFire(e.key); }, { timezone: BC_TZ }));
      points++;
    }
    BC_TASKS.set(e.key, tasks);
  }
  console.log(`📢 廣播排程完成：${list.filter(x => x.enabled).length}/${list.length} 個啟用，共 ${points} 個發送時間點`);

  // 讀設定失敗時先照預設跑，一分鐘後再試一次，不要讓被關掉的廣播永遠復活
  if (!ok && !BC_RETRY) {
    BC_RETRY = setTimeout(() => { BC_RETRY = null; initBroadcasts(); }, 60000);
  }
}

function initBroadcasts() {
  BC_CHAIN = BC_CHAIN.then(bcApply).catch(e => console.error('廣播排程失敗:', e.message));
  return BC_CHAIN;
}

// ── 輸入解析 ──
// 星期：每天／一三五／週二、週四／平日／假日／1,3,5。回傳 [] ＝每天，null ＝看不懂
function bcParseDays(raw) {
  const s = String(raw || '').trim();
  if (!s || /^(每天|每日|天天|daily|all|\*)$/i.test(s)) return [];
  if (/平日|工作日/.test(s)) return [1, 2, 3, 4, 5];
  if (/假日|週末|周末/.test(s)) return [0, 6];
  const set = new Set();
  for (const ch of s.replace(/星期|禮拜|週|周|每/g, '')) {
    if (/[\s,，、/]/.test(ch)) continue;
    const i = '日天一二三四五六'.indexOf(ch);
    if (i >= 0) { set.add(i <= 1 ? 0 : i - 1); continue; }
    if (/[0-7]/.test(ch)) { set.add(ch === '7' ? 0 : Number(ch)); continue; }
    return null;
  }
  if (!set.size) return null;
  return set.size === 7 ? [] : [...set].sort((a, b) => a - b);
}

// 時間：09:00 或 09:00,19:00（最多 6 個）。回傳 null ＝看不懂
function bcParseTimes(raw) {
  const parts = String(raw || '').split(/[,，、\s]+/).filter(Boolean);
  if (!parts.length || parts.length > 6) return null;
  const out = new Set();
  for (const p of parts) {
    const m = p.match(/^(\d{1,2})[:：](\d{2})$/);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    out.add(`${String(Number(m[1])).padStart(2, '0')}:${m[2]}`);
  }
  return [...out].sort();
}

async function bcResolveChannel(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, id: null };
  const id = (s.match(/\d{15,25}/) || [])[0];
  if (!id) return { ok: false, reason: '頻道請填頻道 ID（在頻道上按右鍵 → 複製頻道 ID），或留空用公告頻道。' };
  const ch = await client.channels.fetch(id).catch(() => null);
  if (!ch?.isTextBased()) return { ok: false, reason: '找不到這個頻道，或機器人看不到它／它不是文字頻道。' };
  return { ok: true, id };
}

const bcDaysLabel = (days) => (!days.length ? '每天' : '每週' + days.map(d => BC_DAY_NAMES[d]).join('、'));
const bcSchedLabel = (e) => `${bcDaysLabel(e.days)} ${e.times.length ? e.times.join('、') : '（沒有時間）'}`;

async function bcAck(interaction) {
  if (typeof interaction.isFromMessage === 'function' && interaction.isFromMessage()) return interaction.deferUpdate();
  return interaction.deferReply({ flags: MessageFlags.Ephemeral });
}

// ── 面板 ──
function bcPanelPayload(notice) {
  const lines = BC_LIST.map(e =>
    `${e.enabled ? '🟢' : '⚫'} **${mdSafe(e.name)}**${e.custom ? ' ✍️' : ''}\n`
    + `　🕒 ${bcSchedLabel(e)}　‧　📺 <#${e.channelId || REPORT_CHANNEL_ID}>`
  );
  const customCount = BC_LIST.filter(e => e.custom).length;
  let desc = (notice ? `${notice}\n${PANEL_DIV}\n` : '') + lines.join('\n');
  if (!BC_STATE.ok) {
    desc = `⚠️ **讀取廣播設定失敗（${BC_STATE.reason}）**，目前顯示並執行的是預設值，一分鐘後會自動重試。\n${PANEL_DIV}\n` + desc;
  }
  desc = desc.slice(0, 3900);

  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle('📢【自動廣播管理】')
    .setDescription(desc)
    .setFooter({ text: `🟢 開啟　⚫ 關閉　✍️ 自訂　‧　時間都是台北時間　‧　自訂 ${customCount}/${BC_MAX_CUSTOM}` });

  const options = BC_LIST.slice(0, 25).map(e => new StringSelectMenuOptionBuilder()
    .setLabel(`${e.enabled ? '🟢' : '⚫'} ${e.name}`.slice(0, 100))
    .setDescription(bcSchedLabel(e).slice(0, 100))
    .setValue(e.key));
  return {
    content: '',
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('bc_pick').setPlaceholder('選一個廣播來管理（開關、改時間、測試）').addOptions(options)
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('bc_add').setLabel('➕ 新增自訂廣播').setStyle(ButtonStyle.Success).setDisabled(customCount >= BC_MAX_CUSTOM),
        new ButtonBuilder().setCustomId('bc_refresh').setLabel('🔄 重新整理').setStyle(ButtonStyle.Secondary)
      )
    ]
  };
}

function bcDetailPayload(key, notice) {
  const e = BC_LIST.find(x => x.key === key);
  if (!e) return bcPanelPayload('❌ 找不到這個廣播，可能剛被刪掉了。');
  const embed = new EmbedBuilder()
    .setColor(e.enabled ? 0x57F287 : 0x95A5A6)
    .setTitle(`📢 ${e.name}${e.custom ? '（自訂）' : '（內建）'}`)
    // 描述一定要有字：Embed 的 description 不能是空字串，空的會直接丟 ValidationError。
    // 以前自訂廣播沒有 notice 時剛好是空字串 —— 從清單點進去、或在刪除確認按「取消」都會炸，
    // 結果自訂廣播永遠點不進詳細頁，也就刪不掉。
    .setDescription((notice ? `${notice}\n${PANEL_DIV}\n` : '') + (e.custom ? '✍️ 自訂廣播，內容與排程都可以修改。' : e.desc))
    .addFields(
      { name: '狀態', value: e.enabled ? '🟢 開啟中' : '⚫ 已關閉（不會發送）', inline: true },
      { name: '排程', value: bcSchedLabel(e), inline: true },
      { name: '發送頻道', value: `<#${e.channelId || REPORT_CHANNEL_ID}>${e.channelId ? '' : '（公告頻道）'}`, inline: true }
    );
  if (e.custom) embed.addFields({ name: '內容', value: (e.text || '（空白）').slice(0, 1000) });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`bc_toggle_${key}`).setLabel(e.enabled ? '⏸️ 關閉' : '▶️ 開啟').setStyle(e.enabled ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`bc_sched_${key}`).setLabel('🕒 改時間／頻道').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`bc_test_${key}`).setLabel('🧪 現在發一次').setStyle(ButtonStyle.Secondary)
  );
  if (e.custom) {
    row.addComponents(
      new ButtonBuilder().setCustomId(`bc_text_${key}`).setLabel('✏️ 改內容').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`bc_del_${key}`).setLabel('🗑️ 刪除').setStyle(ButtonStyle.Danger)
    );
  }
  return {
    content: '',
    embeds: [embed],
    components: [row, new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('bc_back').setLabel('⬅️ 返回清單').setStyle(ButtonStyle.Secondary)
    )]
  };
}

// ==========================================
// 9. 啟動登入 (務必保留在檔案最末)
// ==========================================
if (!process.env.DISCORD_TOKEN) {
  console.error('❌ 致命錯誤：找不到環境變數 DISCORD_TOKEN，機器人無法登入！請至 Render → Environment 設定。');
} else {
  client.login(process.env.DISCORD_TOKEN).catch(err => {
    console.error('❌ Discord 登入失敗:', err.message);
  });
}

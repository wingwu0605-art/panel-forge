/**
 * board.mjs — 规则分镜：一页原文 → 每一格画什么
 *
 * 以前的规则只是「按字数均分、按顺序塞」：章节标题也当剧情、多出来的全倒进最后一格、
 * 冲击大格和反应小格一视同仁。现在分三步：
 *   1. storyUnits()    去掉章节 / 场景标题，按句切成「镜头单元」，每个单元判一个镜头类型
 *                      （环境交代 / 动作 / 突发 / 反应 / 对白 / 细节 / 内心 / 叙述）
 *   2. assignUnits()   按阅读顺序把单元分成 n 组（一格一组），动态规划找总分最高的切法：
 *                      镜头类型和格子景别合不合、要紧的戏有没有落进大格、每格字数匀不匀
 *   3. desiredPanels() 这一页大概要几格（挑版式用：按镜头数，不按字数）
 *
 * 原文只切分、不改写、不编造；顺序永远和原文一致。
 * 只依赖 taxonomy：规则引擎（matcher.buildPlan / 挑版式）和全自动共用。
 */
import { ROLES } from './taxonomy.mjs';

/* ------------------------------------------------------------------ *
 * 镜头类型
 * ------------------------------------------------------------------ */
export const KINDS = {
  scene: { zh: '环境交代', en: 'establishing the setting', imp: 0.62 },
  action: { zh: '动作', en: 'action moment', imp: 0.72 },
  impact: { zh: '突发', en: 'sudden turning point', imp: 1.0 },
  reaction: { zh: '反应', en: 'reaction beat', imp: 0.5 },
  dialogue: { zh: '对白', en: 'dialogue exchange', imp: 0.55 },
  detail: { zh: '细节', en: 'detail insert', imp: 0.45 },
  inner: { zh: '内心', en: 'quiet inner moment', imp: 0.5 },
  narr: { zh: '叙述', en: 'narrative beat', imp: 0.38 },
};

// 格子景别的大类（taxonomy 里 ROLES[x].cls）
const CLS = ['scene', 'wide', 'mid', 'close', 'detail', 'impact', 'reaction', 'quiet'];
const CI = Object.fromEntries(CLS.map((c, i) => [c, i]));

// 镜头类型 × 格子景别：合不合（0–1）
const FIT = {
  //          scene wide  mid   close detail impact react quiet
  scene: [1.0, 0.85, 0.35, 0.1, 0.15, 0.45, 0.05, 0.6],
  action: [0.3, 0.85, 0.6, 0.3, 0.25, 1.0, 0.2, 0.1],
  impact: [0.55, 0.6, 0.3, 0.45, 0.3, 1.0, 0.3, 0.35],
  reaction: [0.05, 0.15, 0.55, 0.95, 0.35, 0.25, 1.0, 0.35],
  dialogue: [0.1, 0.4, 1.0, 0.8, 0.15, 0.3, 0.55, 0.15],
  detail: [0.05, 0.1, 0.35, 0.75, 1.0, 0.25, 0.45, 0.35],
  inner: [0.4, 0.3, 0.4, 0.7, 0.45, 0.1, 0.55, 1.0],
  narr: [0.45, 0.7, 1.0, 0.6, 0.45, 0.4, 0.45, 0.5],
};

// 线索词：命中越多越像这一类（权重是经验值，长句天然命中多，最后按句长压一压）
const CUES = [
  ['dialogue', /[“"「『][^”"」』\n]{1,240}[”"」』]/g, 3.2],
  ['impact', /忽然|突然|猛地|猛然|骤然|陡然|霎时|刹那|一刹|瞬间|一瞬|就在这时|就在此时|这一下|轰|砰|嘭|炸开|爆开|撞上|撞开|劈下|斩下|斩断|砍中|刺穿|贯穿|偷袭|一刀|一剑|一拳|击中|命中|崩塌|塌了|碎了|起了|亮起|熄灭|倒下|！/g, 1.5],
  ['reaction', /愣|怔|惊|呆住|吓|颤|发抖|笑了|苦笑|哭|皱眉|瞪|屏住|倒吸|脸色|眼眶|回过神|心头|一凛|一震|僵住|回头/g, 1.3],
  ['action', /走|跑|冲|奔|跳|跃|扑|推|拉|拽|抓|握|攥|擦|抹|蹲|跪|站起|起身|转身|抬手|伸手|反手|出手|挥|拔|挡|闪|躲|扶|踢|爬|抠|拿|放|递|接过|塞|迈|踏|停住|停下|俯身|弯腰|翻|呵|数|写|撕|裹|摸|贴着|顺着|收|僵持|对峙/g, 1.0],
  ['detail', /表壳|表盘|表针|秒针|齿轮|游丝|玻璃|裂纹|纹路|指腹|指尖|手指|小指|掌心|袖口|瞳|眼底|嘴角|泪|汗珠|血|戒指|钥匙|硬币|铜板|炭笔|信纸|纸|铃|链|刀刃|剑刃/g, 0.9],
  ['scene', /城|街|巷|天光|天色|天空|山墙|屋顶|屋檐|房屋|横梁|瓦|墙|烟囱|煤烟|雾|烟|雨|雪|风|云|月|星|夜|黄昏|傍晚|暮色|清晨|晚祷|钟声|灯火|窗|塔|楼|桥|河|海|山|林|树|草|田|村|镇|广场|院子|走廊|大厅|工坊|作坊|酒馆|店|远处|四下|整条|一片|湿气|寒气|空气|气味|鹅卵石|街口|行人|人群|路/g, 0.6],
  ['inner', /想|觉得|记得|不知道|仿佛|好像|似乎|回想|念头|决定|明白|只觉|心里|那时候|后来|许多年后|没有声音|寂静|安静|沉默|无数次/g, 1.0],
];

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const len = (s) => [...s].length;

/* ------------------------------------------------------------------ *
 * 1. 原文 → 镜头单元
 * ------------------------------------------------------------------ */
const TITLE_RE = /^(?:第\s*[一二三四五六七八九十百千零〇0-9]+\s*[章节幕回卷部话集篇]|序章|序幕|楔子|引子|尾声|终章|番外|后记|场景\s*[一二三四五六七八九十0-9]+|chapter\s*\d+|scene\s*\d+|act\s*[ivx\d]+|prologue|epilogue)/i;

/** 章节 / 场景标题、分隔线：不是剧情，不该占一格 */
export function isTitleLine(line) {
  const t = String(line || '').trim();
  if (!t) return false;
  if (!/[\p{L}\p{N}]/u.test(t)) return true;                      // ***、——、* * *
  if (TITLE_RE.test(t) && len(t) <= 40) return true;
  return len(t) <= 18 && !/[。！？!?…，,；;：:“”"「」『』]/.test(t);   // 短、无标点的单独一行
}

const OPEN_Q = '“「『（(';
const CLOSE_Q = '”」』）)';
const ENDS = '。！？!?…';

/** 按句切（引号里的不切；句末标点后面紧跟的引号、括号跟着上一句走） */
function sentences(par) {
  const out = [];
  let buf = '';
  let depth = 0;
  const chars = [...par];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    if (OPEN_Q.includes(ch)) depth++;
    else if (CLOSE_Q.includes(ch)) depth = Math.max(0, depth - 1);
    // 英文直引号 " 没有左右之分：按奇偶算
    else if (ch === '"') depth = depth > 0 ? depth - 1 : depth + 1;
    // 引号没配对（漏了后引号）：别让一整段都算在引号里切不开
    if (depth > 0 && len(buf) > 160) depth = 0;
    if (ENDS.includes(ch) && depth === 0) {
      while (i + 1 < chars.length && (ENDS.includes(chars[i + 1]) || CLOSE_Q.includes(chars[i + 1]))) buf += chars[++i];
      out.push(buf);
      buf = '';
    } else if (CLOSE_Q.includes(ch) && depth === 0 && ENDS.includes(chars[i - 1] || '')) {
      out.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 太长的一句（> 56 字）在引号外的逗号处切开，每段不短于 12 字 */
function splitLong(s) {
  if (len(s) <= 56) return [s];
  const parts = [];
  let buf = '';
  let depth = 0;
  for (const ch of s) {
    buf += ch;
    if (OPEN_Q.includes(ch)) depth++;
    else if (CLOSE_Q.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && '，,；;：:'.includes(ch) && len(buf) >= 18) { parts.push(buf); buf = ''; }
  }
  if (buf) {
    if (parts.length && len(buf) < 12) parts[parts.length - 1] += buf;
    else parts.push(buf);
  }
  return parts.map((x) => x.trim()).filter(Boolean);
}

function classify(text, idx) {
  const score = Object.fromEntries(Object.keys(KINDS).map((k) => [k, 0]));
  for (const [kind, re, w] of CUES) {
    const hits = text.match(re);
    if (hits) score[kind] += hits.length * w;
  }
  // 长句天然命中多：按句长压一压（压得比开方轻，长的描写句照样认得出），短句的一个词也算数
  const L = Math.max(8, len(text));
  for (const k of Object.keys(score)) score[k] /= (L / 16) ** 0.4;
  // 一页 / 一段的头一句多半在交代环境
  if (idx === 0) score.scene += 0.35;
  let kind = 'narr', best = 0.9;
  for (const [k, v] of Object.entries(score)) if (v > best) { best = v; kind = k; }
  return kind;
}

/**
 * 原文 → { units: [{ text, kind, imp }], titles: [标题行] }
 * units 保持原文顺序；titles 是被拿掉的章节 / 场景标题（可以拿来给页起名）
 */
export function storyUnits(text) {
  const titles = [];
  const units = [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (isTitleLine(line)) { if (/[\p{L}\p{N}]/u.test(line)) titles.push(line); continue; }
    for (const s of sentences(line)) for (const piece of splitLong(s)) units.push(piece);
  }
  return {
    titles,
    units: units.map((t, i) => {
      const kind = classify(t, i);
      let imp = KINDS[kind].imp;
      if (len(t) <= 12 && kind !== 'dialogue') imp += 0.15;   // 短句是重拍
      if (/[！!]/.test(t)) imp += 0.1;
      return { text: t, kind, imp: Math.min(1.2, imp), len: len(t) };
    }),
  };
}

/** 这一页大概要几格：镜头单元越多格越多；动作 / 突发多的页切得碎，环境 / 内心多的页格子少而大 */
export function desiredPanels(units) {
  const n = units.length;
  if (!n) return 4;
  const share = (ks) => units.filter((u) => ks.includes(u.kind)).length / n;
  let k = Math.round(n * 0.62);
  if (share(['impact', 'action']) > 0.4) k += 1;
  if (share(['scene', 'inner']) > 0.5) k -= 1;
  return clamp(k, 3, Math.min(9, Math.max(3, n)));
}

/* ------------------------------------------------------------------ *
 * 2. 镜头单元 → 格子（按阅读顺序切成连续的组）
 * ------------------------------------------------------------------ */
const MAX_GROUP = 8;

/** 在引号外的「；，、：」处把一句切成差不多对半的两段（两段都不短于 4 字）；切不了返回 null */
function halve(text) {
  const chars = [...text];
  const cuts = [];
  let depth = 0;
  chars.forEach((ch, i) => {
    if (OPEN_Q.includes(ch)) depth++;
    else if (CLOSE_Q.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && '；;，,、：:'.includes(ch) && i + 1 >= 4 && chars.length - i - 1 >= 4) cuts.push(i + 1);
  });
  if (!cuts.length) return null;
  const mid = chars.length / 2;
  const at = cuts.reduce((b, c) => (Math.abs(c - mid) < Math.abs(b - mid) ? c : b));
  return [chars.slice(0, at).join('').trim(), chars.slice(at).join('').trim()];
}

/**
 * 单元比格子少（一两句话配六格的版式）：挑最长的单元在逗号处对半切，直到够分或者切不动。
 * 切出来的半句自己认不出是什么戏，就跟着原句走。
 */
function refineUnits(units, k) {
  let list = units;
  for (let guard = 0; list.length < k && guard < 16; guard++) {
    let bi = -1;
    list.forEach((u, i) => { if (u.len >= 8 && (bi < 0 || u.len > list[bi].len) && halve(u.text)) bi = i; });
    if (bi < 0) break;
    const parent = list[bi];
    const pieces = halve(parent.text).map((t) => {
      // 半句自己认不出是什么戏：对白 / 内心 / 细节跟着原句走；环境交代多半只是原句开头那半，不跟
      const own = classify(t, 1);
      const kind = own === 'narr' && ['dialogue', 'inner', 'detail'].includes(parent.kind) ? parent.kind : own;
      return { text: t, kind, imp: Math.min(1.2, KINDS[kind].imp + (/[！!]/.test(t) ? 0.1 : 0)), len: len(t) };
    });
    list = [...list.slice(0, bi), ...pieces, ...list.slice(bi + 1)];
  }
  return list;
}

/**
 * @param units  storyUnits().units
 * @param slots  模板的格子（要有 id / order / role / area）
 * @returns { slots: [{ id, text, kind, kindZh, kindEn, units }]（按格子原顺序）, fit: 0–1, empty: 空格数 }
 */
export function assignUnits(units, slots) {
  const S = [...slots].sort((a, b) => a.order - b.order);
  const K = S.length;
  if (units.length < K) units = refineUnits(units, K);
  const N = units.length;
  const empty = () => ({ slots: slots.map((s) => ({ id: s.id, text: '', kind: null, kindZh: '', kindEn: '', units: 0 })), fit: 0, empty: K });
  if (!K) return { slots: [], fit: 0, empty: 0 };
  if (!N) return empty();

  const totalArea = S.reduce((a, s) => a + (s.area || 1), 0);
  const A = S.map((s) => (s.area || 1) / totalArea);              // 面积占比
  const C = S.map((s) => CI[ROLES[s.role]?.cls] ?? CI.mid);         // 景别大类
  const L = units.reduce((a, u) => a + u.len, 0);

  const groupScore = (i, j, k) => {     // units[i..j) → 第 k 格
    if (i === j) {
      // 空格：反应 / 静默 / 特写格不说话也说得通，大格空着最难看
      const soft = [CI.reaction, CI.quiet, CI.detail, CI.close].includes(C[k]);
      return (soft ? -0.35 : -1.1) - 0.3 * A[k] * K;
    }
    const c = C[k];
    let gl = 0, fitSum = 0, head = null, headV = -1;
    for (let u = i; u < j; u++) {
      const x = units[u];
      const f = FIT[x.kind][c];
      gl += x.len;
      fitSum += x.len * f;
      const v = x.imp * (0.55 + 0.45 * f);
      if (v > headV) { headV = v; head = x; }
    }
    const fitAvg = fitSum / gl;
    const headFit = FIT[head.kind][c];
    const ideal = L * (0.65 / K + 0.35 * A[k]);
    const bal = Math.min(1.2, Math.abs(gl - ideal) / ideal);
    const impBonus = (A[k] * K - 1) * (head.imp - 0.55);          // 大格配要紧的戏 +，大格配闲笔 −
    const crowd = Math.max(0, j - i - 3) * 0.12;
    return 0.9 * fitAvg + 0.7 * headFit + 0.8 * impBonus - 0.55 * bal - crowd;
  };

  // dp[k][i][e]：前 k 格用掉前 i 个单元、其中 e 格空着的最高分。
  // 空格最多 E 个：单元够的时候也留 1 个名额——让一格无字的反应 / 特写空出来，
  // 换「突发」那句落进冲击大格（否则单元数正好等于格数时，只能一句一格硬对位）
  const E = Math.max(0, K - N) + 1;
  const NEG = -1e9;
  const dp = Array.from({ length: K + 1 }, () => Array.from({ length: N + 1 }, () => new Float64Array(E + 1).fill(NEG)));
  const from = Array.from({ length: K + 1 }, () => Array.from({ length: N + 1 }, () => new Int32Array(E + 1).fill(-1)));
  dp[0][0][0] = 0;
  for (let k = 0; k < K; k++) {
    for (let i = 0; i <= N; i++) {
      for (let e = 0; e <= E; e++) {
        const cur = dp[k][i][e];
        if (cur === NEG) continue;
        const jMax = Math.min(N, i + MAX_GROUP);
        for (let j = i; j <= jMax; j++) {
          const e2 = e + (j === i ? 1 : 0);
          if (e2 > E) continue;
          // 剩下的格子还分得到：剩余单元 ≥ 剩余格数 − 还能空的格数
          if (N - j < (K - k - 1) - (E - e2)) continue;
          const v = cur + groupScore(i, j, k);
          if (v > dp[k + 1][j][e2]) { dp[k + 1][j][e2] = v; from[k + 1][j][e2] = i; }
        }
      }
    }
  }
  // 终点：用完全部单元里分最高的那个空格数；单元太多（每格 8 个都装不下）就退到能到的最远处，剩下的并进最后一格
  let endI = N, endE = -1;
  for (let e = 0; e <= E; e++) if (dp[K][N][e] > NEG && (endE < 0 || dp[K][N][e] > dp[K][N][endE])) endE = e;
  if (endE < 0) {
    outer: for (let i = N - 1; i >= 0; i--) {
      for (let e = 0; e <= E; e++) if (dp[K][i][e] > NEG) { endI = i; endE = e; break outer; }
    }
  }

  const bounds = new Array(K);
  for (let k = K, j = endI, e = endE; k > 0; k--) {
    const i = from[k][j][e];
    bounds[k - 1] = [i, j];
    if (i === j) e--;
    j = i;
  }
  if (endI < N) bounds[K - 1][1] = N;

  const byId = new Map();
  let emptyCount = 0;
  bounds.forEach(([i, j], k) => {
    const g = units.slice(i, j);
    if (!g.length) { emptyCount++; byId.set(S[k].id, { id: S[k].id, text: '', kind: null, kindZh: '', kindEn: '', units: 0 }); return; }
    const head = g.reduce((h, x) => (x.imp * (0.55 + 0.45 * FIT[x.kind][C[k]]) > h.imp * (0.55 + 0.45 * FIT[h.kind][C[k]]) ? x : h));
    byId.set(S[k].id, {
      id: S[k].id,
      text: g.map((x) => x.text).join(''),
      kind: head.kind,
      kindZh: KINDS[head.kind].zh,
      kindEn: KINDS[head.kind].en,
      units: g.length,
    });
  });
  const raw = dp[K][endI][endE] / K;           // 每格平均分，大约落在 −1 … 2.4
  return {
    slots: slots.map((s) => byId.get(s.id)),
    fit: Math.round(clamp((raw + 0.6) / 2.6, 0, 1) * 1000) / 1000,
    empty: emptyCount,
  };
}

/** 一步到位：原文 + 格子 → 每格的文字 */
export function storyboard(text, slots) {
  const { units, titles } = storyUnits(text);
  return { ...assignUnits(units, slots), titles, unitCount: units.length, want: desiredPanels(units) };
}

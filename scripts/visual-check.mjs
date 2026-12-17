#!/usr/bin/env node
/**
 * 目视检查（零依赖）：起一个 headless Chrome，按场景开页面 / 点按钮 / 截图 / 断言。
 *
 *   node scripts/visual-check.mjs            # 跑全部场景
 *   node scripts/visual-check.mjs bubble     # 只跑名字里含 "bubble" 的场景
 *   node scripts/visual-check.mjs --keep     # 保留 out/shots 里的旧图（默认也保留，只是不清理）
 *
 * 前提：本机装了 Chrome 或 Edge（取不到就用 CHROME_PATH 指定），
 *       并且 `node server.mjs` 已经在跑（默认 http://127.0.0.1:7311）。
 * 产物：out/shots/<场景>.png + 终端里的 PASS/FAIL 清单。
 *
 * 为什么要有它：折叠 / 面板消失这类问题靠读代码判断不了，必须真的渲染一次看几何。
 * 它只读页面状态、不写业务数据（不点删除、不点保存），所以随便重复跑。
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, statSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import http from 'node:http';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'out', 'shots');
const BASE = process.env.PF_BASE || 'http://127.0.0.1:7311';

const argv = process.argv.slice(2);
const filters = argv.filter((a) => !a.startsWith('-'));
const SHOW = filters.length ? filters : null;

/** --shard=2/3 → 只跑第 2 份（共 3 份）。用于把 9 分钟的整套拆成多进程并行。 */
const SHARD = (() => {
  const m = argv.find((a) => a.startsWith('--shard='));
  if (!m) return null;
  const [idxStr, totalStr] = m.slice('--shard='.length).split('/');
  const index = Number(idxStr);
  const total = Number(totalStr);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1 || index > total) {
    console.error('--shard 用法：--shard=1/3（第 1 份，共 3 份）');
    process.exit(2);
  }
  return { index, total };
})();
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  for (const p of CHROME_CANDIDATES) if (p && existsSync(p)) return p;
  throw new Error('找不到 Chrome/Edge，请用 CHROME_PATH 指定可执行文件');
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

/* ------------------------------------------------------------------ CDP 最小客户端 */
/* ------------------------------------------------------------------ 翻译覆盖率收集（PF_LANG=…） */
const I18N_LANG = process.env.PF_LANG || '';
const I18N_MISSING = new Map();
/**
 * 两路收集：
 *   1. 翻译引擎自己记的「翻不了的原文」（window.__pfI18nMiss，i18n.mjs 里的钩子）—— 一闪而过的 toast 也逃不掉
 *   2. 每 300ms 扫一遍 DOM：还带中文的文本节点和 title / placeholder / aria-label
 *      （英文 / 印尼语才扫；日文本身就有汉字和假名，靠第 1 路）
 */
const I18N_COLLECTOR = `(() => {
  window.__pfI18nMiss = new Set();
  window.__pfI18nLang = ${JSON.stringify(I18N_LANG)};   // 用例里临时切到别的语言时，那段不算
  if (${JSON.stringify(I18N_LANG)} === 'ja') return;
  const CJK = /[\\u3040-\\u30ff\\u3400-\\u9fff]/;   // 只认假名和汉字：单独的全角符号（「＋」）不算没翻
  const skip = (el) => !el || !!el.closest('textarea, pre, code, script, style, [contenteditable="true"], [translate="no"], .notranslate');
  const scan = () => {
    if (!document.body || document.documentElement.dataset.lang !== window.__pfI18nLang) return;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const n = w.currentNode;
      const t = (n.nodeValue || '').trim();
      if (t && CJK.test(t) && !skip(n.parentElement)) window.__pfI18nMiss.add(t);
    }
    for (const el of document.querySelectorAll('[title],[placeholder],[aria-label]')) {
      if (skip(el)) continue;
      for (const a of ['title', 'placeholder', 'aria-label']) {
        const v = (el.getAttribute(a) || '').trim();
        if (v && CJK.test(v)) window.__pfI18nMiss.add(v);
      }
    }
  };
  setInterval(scan, 300);
})();`;
async function harvestMissing(page) {
  const got = await page.evaluate('window.__pfI18nMiss ? [...window.__pfI18nMiss] : []').catch(() => []);
  for (const t of got || []) I18N_MISSING.set(t, (I18N_MISSING.get(t) || 0) + 1);
}

class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message} (${msg.error.code})`));
        else res(msg.result);
        return;
      }
      if (msg.method) {
        this.events.push(msg);
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    });
  }

  static async attach(port) {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
      } catch { /* Chrome 还没起来 */ }
      if (!target) await sleep(150);
    }
    if (!target) throw new Error('Chrome 起来了但拿不到页面 target');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('连不上 CDP WebSocket')), { once: true });
    });
    const page = new Page(ws);
    // Klecks 有未保存笔画时会挂 beforeunload（真实用户该看到“确定离开吗”）；
    // 测试里换页就直接确认离开，别让这个原生框把 Page.navigate 卡死
    page.listeners.set('Page.javascriptDialogOpening', [(p) => {
      if (p.type === 'beforeunload') page.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    }]);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    return page;
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error(`${method} 超时`)); }
      }, 20000);
    });
  }

  async viewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width <= 1024,
    });
  }

  /** 在页面里求值，返回结构化结果（函数源码会被包一层 async） */
  async evaluate(fnOrExpr, ...args) {
    const expression = typeof fnOrExpr === 'function'
      ? `(${fnOrExpr.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`
      : fnOrExpr;
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error('页面里报错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }

  async goto(path) {
    let url = path.startsWith('http') ? path : BASE + path;
    // 翻译覆盖率模式（PF_LANG=en|ja|id）：每次跳转前先把上一页收集到的漏翻收好，再带上 lang 参数打开
    if (I18N_LANG) {
      await harvestMissing(this);
      if (!/[?&]lang=/.test(url)) url += (url.includes('?') ? '&' : '?') + 'lang=' + I18N_LANG;
    }
    await this.send('Page.navigate', { url });
    await this.waitFor("document.readyState === 'complete'", { timeout: 15000, label: '页面加载' });
  }

  /** 等应用启动完成：模板数与版式都就位 */
  async ready() {
    // 用语言无关的 body[data-ready]（界面文案会随语言变，不能再靠中文串判就绪）
    await this.waitFor(
      "(document.body.dataset.ready === '1' || !!document.querySelector('#statTpl')?.textContent?.includes('套模板')) && !!document.querySelector('#canvas svg, #stage svg')",
      { timeout: 20000, label: '应用启动' },
    );
    await sleep(450); // 让入场动画落定，截图才稳定
  }

  async waitFor(expr, { timeout = 8000, label = expr } = {}) {
    const t0 = Date.now();
    for (;;) {
      if (await this.evaluate(expr)) return true;
      if (Date.now() - t0 > timeout) throw new Error(`等超时：${label}`);
      await sleep(80);
    }
  }

  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = join(OUT_DIR, `${name}.png`);
    await writeFile(file, Buffer.from(data, 'base64'));
    return file;
  }

  /**
   * 页面里的脚本错误：console.error 之外，**未捕获的异常**也要算。
   * 以前只听 Log.entryAdded，于是 `goCanvasOnCompact is not defined` 这种
   * 点击回调里抛出的 ReferenceError 一直没被这套检查看见。
   */
  errors() {
    return this.events
      .filter((e) => (e.method === 'Log.entryAdded' && e.params.entry.level === 'error')
        || e.method === 'Runtime.exceptionThrown')
      .map((e) => (e.method === 'Runtime.exceptionThrown'
        ? 'uncaught: ' + String(e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text || '').split('\n')[0]
        : e.params.entry.text));
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

/* ------------------------------------------------------------------ 断言小工具 */
function reporter(scenario) {
  const rows = [];
  const check = (label, ok, detail = '') => {
    rows.push({ label, ok: !!ok, detail });
    return !!ok;
  };
  return { scenario, rows, check };
}

/* 在页面里读一个元素的关键几何 / 可见性 */
const PROBE = `(sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return {
    display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
    width: Math.round(r.width), height: Math.round(r.height),
    top: Math.round(r.top), bottom: Math.round(r.bottom),
    classes: [...el.classList].join(' '),
    childCount: el.children.length,
    text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
  };
}`;

/* ------------------------------------------------------------------ 场景 */
const PLOT = '雨夜里，主角在便利店门口捡到一把会说话的旧伞，伞突然开口劝他别回家。';

const scenarios = [
  {
    name: 'board-desktop',
    title: '① 这一格的分镜（桌面 1440）',
    async run(page, shot, { check }) {
      await page.viewport(1440, 900);
      await page.goto(`/?tpl=ref-4band-2col&plot=${encodeURIComponent(PLOT)}`);
      await page.ready();
      // 规则匹配是异步的；等它把提示词写出来
      await page.waitFor("(document.querySelector('#promptState')?.textContent||'').trim() !== ''", { label: '规则匹配完成' });
      await sleep(300);

      const first = await page.evaluate((probeSrc) => {
        const probe = eval(probeSrc);
        return {
          board: probe('#slotBoard'),
          prompts: probe('#slotBoardPrompts'),
          rows: document.querySelectorAll('#slotBoard > b').length,
          pres: document.querySelectorAll('#slotBoardPrompts .bp-pre').length,
          copyEn: !!document.querySelector('#btnBoardCopyEn'),
          copyZh: !!document.querySelector('#btnBoardCopyZh'),
          sum: (document.querySelector('#secBoardSum')?.textContent || '').trim(),
          boardText: (document.querySelector('#slotBoard')?.textContent || '').replace(/\s+/g, ' ').trim(),
          idx: (document.querySelector('#slotIndex')?.textContent || '').trim(),
        };
      }, PROBE);

      check('#slotBoard 有内容', first.rows >= 4, `${first.rows} 行 / 小结「${first.sum}」`);
      check('#slotBoard 显示景别与画面', /景别/.test(first.boardText) && /画面/.test(first.boardText));
      check('中英提示词各一段', first.pres >= 2, `${first.pres} 段`);
      check('两个复制按钮都在', first.copyEn && first.copyZh);
      await shot('board-desktop');

      // 复制按钮真的能给出反馈
      await page.evaluate("document.querySelector('#btnBoardCopyEn')?.click()");
      await sleep(250);
      const toast1 = await page.evaluate("(document.querySelector('#toast')?.classList.contains('on') ? document.querySelector('#toast').textContent : '')");
      check('复制英文提示词有反馈', /已复制/.test(toast1 || ''), toast1 || '(没有 toast)');

      // 换一格：内容必须跟着换
      await page.evaluate("document.querySelector('#btnEditNext')?.click()");
      await sleep(400);
      const second = await page.evaluate(() => {
        return {
          idx: (document.querySelector('#slotIndex')?.textContent || '').trim(),
          boardText: (document.querySelector('#slotBoard')?.textContent || '').replace(/\s+/g, ' ').trim(),
          pres: document.querySelectorAll('#slotBoardPrompts .bp-pre').length,
        };
      });
      check('换格子后分镜信息跟着换', second.idx !== first.idx && second.boardText !== first.boardText,
        `${first.idx} → ${second.idx}`);
      check('换格子后提示词段仍在', second.pres >= 2, `${second.pres} 段`);
      await shot('board-desktop-slot2');
    },
  },

  {
    name: 'bubble-collapse',
    title: '② 气泡面板收起（桌面 1440）',
    async run(page, shot, { check }) {
      await page.viewport(1440, 900);
      await page.goto('/?tpl=ref-4band-2col');
      await page.ready();
      // 先确保是展开的（上一轮可能被记住成收起）
      const open = await page.evaluate("!document.querySelector('#bubbleDock')?.classList.contains('collapsed')");
      if (!open) await page.evaluate("document.querySelector('#bubbleDock .bub-head')?.click()");
      await sleep(700);

      const railW = await page.evaluate("Math.round(document.querySelector('#railRight').getBoundingClientRect().width)");
      const before = await page.evaluate((src) => { const probe = eval(src); return { dock: probe('#bubbleDock'), head: probe('#bubbleDock .bub-head'), grid: probe('#bubGrid') }; }, PROBE);
      check('收起前气泡面板可见', before.dock.display !== 'none' && before.dock.height > 40,
        `height=${before.dock.height}`);
      await shot('bubble-before');

      // 点标题行收起
      await page.evaluate("document.querySelector('#bubbleDock .bub-head')?.click()");
      await sleep(800);
      const after = await page.evaluate((src) => {
        const probe = eval(src);
        const dock = document.querySelector('#bubbleDock');
        return {
          dock: probe('#bubbleDock'),
          head: probe('#bubbleDock .bub-head'),
          body: probe('#bubbleDock > .card-body'),
          collapsed: dock?.classList.contains('collapsed'),
          caretExpanded: document.querySelector('#bubbleDock .caret')?.getAttribute('aria-expanded'),
        };
      }, PROBE);

      check('收起后气泡面板整体还在（不是 display:none）', after.dock && after.dock.display !== 'none', `display=${after.dock?.display}`);
      check('收起后高度没有塌成 0', after.dock.height >= 40, `height=${after.dock.height}`);
      check('收起后标题行仍然可见', after.head && after.head.display !== 'none' && after.head.height > 16,
        `head height=${after.head?.height}`);
      check('收起后内容区确实收上去了', !after.body || after.body.height === 0, `body height=${after.body?.height}`);
      check('收起状态记在 .collapsed 上', after.collapsed === true);
      check('宽度仍然撑满右栏', after.dock.width >= railW - 2, `dock=${after.dock.width} rail=${railW}`);
      await shot('bubble-collapsed');

      // 再点一次要能展开回来
      await page.evaluate("document.querySelector('#bubbleDock .bub-head')?.click()");
      await sleep(800);
      const back = await page.evaluate((src) => { const probe = eval(src); return { dock: probe('#bubbleDock'), grid: probe('#bubGrid'), collapsed: document.querySelector('#bubbleDock')?.classList.contains('collapsed') }; }, PROBE);
      check('再点一次能展开回来', back.collapsed === false && back.grid.height > 40,
        `grid height=${back.grid?.height}`);
      await shot('bubble-reopened');
    },
  },

  {
    name: 'bubble-mobile',
    title: '③ 手机编辑页的气泡模块（900 宽）',
    async run(page, shot, { check }) {
      await page.viewport(900, 1000);
      await page.goto(`/?tpl=ref-4band-2col&view=edit&plot=${encodeURIComponent(PLOT)}`);
      await page.ready();
      await sleep(500);

      const view = await page.evaluate("({ view: document.body.dataset.view, mod: document.querySelector('#railRight')?.dataset.mod, sheet: document.body.classList.contains('sheet-on') })");
      check('进到了编辑页', view.view === 'edit' && view.sheet, `data-view=${view.view}`);

      const textMod = await page.evaluate((src) => { const probe = eval(src); return probe('#bubbleDock'); }, PROBE);
      check('文字模块下气泡面板不占位（设计如此）', textMod.display === 'none', `display=${textMod?.display}`);
      await shot('mobile-text');

      // 切到「气泡」模块
      await page.evaluate("document.querySelector('#editSeg button[data-m=\\\"bubble\\\"]')?.click()");
      await sleep(700);
      const bubbleMod = await page.evaluate((src) => {
        const probe = eval(src);
        return { dock: probe('#bubbleDock'), head: probe('#bubbleDock .bub-head'), grid: probe('#bubGrid'),
                 mod: document.querySelector('#railRight')?.dataset.mod };
      }, PROBE);
      check('切到气泡模块后 data-mod=bubble', bubbleMod.mod === 'bubble', `data-mod=${bubbleMod.mod}`);
      check('气泡面板出现了', bubbleMod.dock.display !== 'none' && bubbleMod.dock.height > 40, `height=${bubbleMod.dock?.height}`);
      check('气泡格子排出来了', bubbleMod.grid.height > 40, `grid height=${bubbleMod.grid?.height}`);
      await shot('mobile-bubble');

      // 编辑页里点标题行不应该把内容收起（CSS 兜住了）
      await page.evaluate("document.querySelector('#bubbleDock .bub-head')?.click()");
      await sleep(800);
      const afterClick = await page.evaluate((src) => { const probe = eval(src); return { grid: probe('#bubGrid'), collapsed: document.querySelector('#bubbleDock')?.classList.contains('collapsed') }; }, PROBE);
      check('编辑页里点标题不会把气泡内容收没', afterClick.grid.height > 40, `grid height=${afterClick.grid?.height}`);
      await shot('mobile-bubble-after-head-click');

      // 第 4 个模块：「分镜」——景别/节拍/画面/台词/构图 + 中英提示词都在这一栏
      const segs = await page.evaluate("[...document.querySelectorAll('#editSeg button')].map((b) => b.dataset.m)");
      check('编辑页有四个模块（说什么/图片/分镜/气泡）', ['text', 'image', 'board', 'bubble'].every((m) => segs.includes(m)), segs.join(' / '));
      await page.evaluate("document.querySelector('#editSeg button[data-m=\\\"board\\\"]')?.click()");
      await sleep(600);
      const boardMod = await page.evaluate((src) => {
        const probe = eval(src);
        const sec = (k) => probe(`#slotPanel .slot-sec[data-sec="${k}"]`);
        return {
          mod: document.querySelector('#railRight')?.dataset.mod,
          board: sec('board'), text: sec('text'), image: sec('image'),
          rows: document.querySelectorAll('#slotBoard > b').length,
          prompts: document.querySelectorAll('#slotBoardPrompts .bp-pre').length,
          dock: probe('#bubbleDock'),
        };
      }, PROBE);
      check('切到分镜模块后 data-mod=board', boardMod.mod === 'board', `data-mod=${boardMod.mod}`);
      check('分镜这一段显示了', boardMod.board.display !== 'none' && boardMod.board.height > 60, `height=${boardMod.board?.height}px`);
      check('分镜这一栏带中英提示词', boardMod.rows >= 4 && boardMod.prompts >= 2, `${boardMod.rows} 行 / ${boardMod.prompts} 段提示词`);
      check('分镜模块下其余两段不占位', boardMod.text.display === 'none' && boardMod.image.display === 'none');
      check('分镜模块下气泡面板不占位', boardMod.dock.display === 'none');
      await shot('mobile-board');

      // 图片模块：分镜这一段必须让位
      await page.evaluate("document.querySelector('#editSeg button[data-m=\\\"image\\\"]')?.click()");
      await sleep(600);
      const imageMod = await page.evaluate((src) => {
        const probe = eval(src);
        return { board: probe('#slotPanel .slot-sec[data-sec="board"]'), image: probe('#slotPanel .slot-sec[data-sec="image"]') };
      }, PROBE);
      check('图片模块下分镜让位、图片出现', imageMod.board.display === 'none' && imageMod.image.height > 60,
        `board=${imageMod.board.display} / image=${imageMod.image?.height}px`);
      await shot('mobile-image');
    },
  },

  {
    name: 'section-fold',
    title: '④ 小框分段折叠（桌面 1440）',
    async run(page, shot, { check }) {
      await page.viewport(1440, 900);
      await page.goto(`/?tpl=ref-4band-2col&plot=${encodeURIComponent(PLOT)}`);
      await page.ready();
      await sleep(400);

      const secs = await page.evaluate(() => [...document.querySelectorAll('#slotPanel .slot-sec')].map((s) => s.dataset.sec));
      check('三段都在（说什么 / 分镜 / 图片）', ['text', 'board', 'image'].every((k) => secs.includes(k)), secs.join(', '));

      // 默认状态：分镜收起（查资料用，最占地方），说什么 / 图片展开
      const initState = await page.evaluate((src) => {
        const probe = eval(src);
        const one = (k) => {
          const sec = document.querySelector(`#slotPanel .slot-sec[data-sec="${k}"]`);
          return {
            collapsed: sec?.classList.contains('collapsed'),
            body: probe(`#slotPanel .slot-sec[data-sec="${k}"] .sec-body`),
            sum: (sec?.querySelector('.sec-sum')?.textContent || '').trim(),
          };
        };
        return { text: one('text'), board: one('board'), image: one('image') };
      }, PROBE);
      check('「这一格的分镜」默认收起', initState.board.collapsed === true && initState.board.body.height === 0,
        `height=${initState.board.body.height}`);
      check('收起时标题行给出小结', initState.board.sum !== '', `「${initState.board.sum}」`);
      check('说什么 / 图片默认展开', initState.text.collapsed === false && initState.image.collapsed === false);
      await shot('secs-default');

      // 点开「这一格的分镜」
      await page.evaluate("document.querySelector('#slotPanel .slot-sec[data-sec=\\\"board\\\"] .sec-head')?.click()");
      await sleep(900);
      const opened = await page.evaluate((src) => {
        const probe = eval(src);
        return { body: probe('#slotPanel .slot-sec[data-sec="board"] .sec-body'),
                 collapsed: document.querySelector('#slotPanel .slot-sec[data-sec="board"]')?.classList.contains('collapsed'),
                 expanded: document.querySelector('#slotPanel .slot-sec[data-sec="board"] .sec-head')?.getAttribute('aria-expanded'),
                 prompts: document.querySelectorAll('#slotBoardPrompts .bp-pre').length };
      }, PROBE);
      check('点开能展开（含中英提示词）', opened.collapsed === false && opened.body.height > 60 && opened.prompts >= 2,
        `height=${opened.body.height} / ${opened.prompts} 段提示词`);
      check('展开状态与 aria 一致', opened.expanded === 'true');
      await shot('secs-board-open');

      // 再收起来
      await page.evaluate("document.querySelector('#slotPanel .slot-sec[data-sec=\\\"board\\\"] .sec-head')?.click()");
      await sleep(900);
      const folded = await page.evaluate((src) => {
        const probe = eval(src);
        return { body: probe('#slotPanel .slot-sec[data-sec="board"] .sec-body'),
                 collapsed: document.querySelector('#slotPanel .slot-sec[data-sec="board"]')?.classList.contains('collapsed'),
                 expanded: document.querySelector('#slotPanel .slot-sec[data-sec="board"] .sec-head')?.getAttribute('aria-expanded') };
      }, PROBE);
      check('再点能收起，body 高度归零', folded.collapsed === true && folded.body.height === 0, `height=${folded.body.height}`);
      check('收起状态与 aria 一致（收起）', folded.expanded === 'false');
      await shot('secs-board-collapsed');
    },
  },

  {
    name: 'chars-io',
    title: '⑤ 角色卡导出 / 导入（桌面 1440）',
    async run(page, shot, { check }) {
      await page.viewport(1440, 900);
      await page.goto('/?tpl=ref-4band-2col');
      await page.ready();

      // 拦下下载：把 a[download] 的地址记下来，后面直接读回来
      await page.evaluate(`(() => {
        window.__dl = [];
        const orig = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) { window.__dl.push({ name: this.download, href: this.href }); return; }
          return orig.call(this);
        };
      })()`);

      // 名字先填好，再用 canvas 造一张真图，走真实的「选参考图」入口
      await page.evaluate("document.querySelector('#charName').value = '沈砚'");
      await page.evaluate("document.querySelector('#charNote').value = '黑短发、左眉疤'");
      await page.evaluate(`(async () => {
        const c = document.createElement('canvas');
        c.width = 300; c.height = 400;
        const g = c.getContext('2d');
        g.fillStyle = '#2d6cdf'; g.fillRect(0, 0, 300, 400);
        g.fillStyle = '#fff'; g.beginPath(); g.arc(150, 140, 70, 0, 7); g.fill();
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'ref.png', { type: 'image/png' }));
        const input = document.querySelector('#charFiles');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await page.waitFor("document.querySelectorAll('.char-item').length >= 1", { label: '角色卡出现' });
      await sleep(400);
      const seeded = await page.evaluate(`({
        items: document.querySelectorAll('.char-item').length,
        name: (document.querySelector('.char-item b')?.textContent || '').trim(),
        thumbs: document.querySelectorAll('.char-item img').length,
        enabled: /停用/.test(document.querySelector('.char-item .char-acts button')?.textContent || ''),
      })`);
      check('角色卡存下来了（带参考图 + 默认启用）', seeded.items === 1 && seeded.thumbs >= 1 && seeded.enabled,
        `${seeded.items} 张 / ${seeded.thumbs} 图 / 名字「${seeded.name}」`);
      await shot('chars-before-export');

      // 导出：把下载的 JSON 读回来检查结构
      await page.evaluate("document.querySelector('#btnCharExport')?.click()");
      await sleep(400);
      const exported = await page.evaluate(`(async () => {
        const dl = window.__dl[window.__dl.length - 1];
        if (!dl) return { err: '没有触发下载' };
        const text = await (await fetch(dl.href)).text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return { name: dl.name, json, bytes: text.length };
      })()`);
      check('导出的是 JSON 文件', /\.json$/.test(exported.name || ''), exported.name || '(没下载)');
      check('导出包结构正确', exported.json?.kind === 'character-cards' && exported.json?.chars?.length === 1,
        `kind=${exported.json?.kind} / ${exported.json?.chars?.length} 张`);
      const img0 = exported.json?.chars?.[0]?.images?.[0] || '';
      check('参考图以 base64 内嵌', /^data:image\/\w+;base64,/.test(img0), `长度 ${img0.length} 字节`);
      check('带上了名字与外观备注', exported.json?.chars?.[0]?.name === '沈砚' && !!exported.json?.chars?.[0]?.note);

      // 原样导入：应该认出来「已经有了」，不重复堆一份
      const roundTrip = await page.evaluate(`(async () => {
        const dl = window.__dl[window.__dl.length - 1];
        const text = await (await fetch(dl.href)).text();
        const dt = new DataTransfer();
        dt.items.add(new File([text], '角色卡.json', { type: 'application/json' }));
        const input = document.querySelector('#charImportFile');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 800));
        return { items: document.querySelectorAll('.char-item').length,
                 toast: (document.querySelector('#toast')?.textContent || '').trim() };
      })()`);
      check('重复导入不会堆出一份新的', roundTrip.items === 1, `${roundTrip.items} 张 · ${roundTrip.toast}`);

      // 改个名字再导入：应该新增一张
      const fresh = await page.evaluate(`(async () => {
        const dl = window.__dl[window.__dl.length - 1];
        const text = await (await fetch(dl.href)).text();
        const json = JSON.parse(text);
        json.chars[0].name = '沈砚（女）';
        const dt = new DataTransfer();
        dt.items.add(new File([JSON.stringify(json)], '角色卡2.json', { type: 'application/json' }));
        const input = document.querySelector('#charImportFile');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 800));
        return { items: document.querySelectorAll('.char-item').length,
                 names: [...document.querySelectorAll('.char-item b')].map((b) => b.textContent.trim()),
                 toast: (document.querySelector('#toast')?.textContent || '').trim() };
      })()`);
      check('导入新角色会加进来', fresh.items === 2, `${fresh.items} 张 · ${fresh.names.join(' / ')}`);
      check('导入有明确反馈', /导入 1 张/.test(fresh.toast || ''), fresh.toast);
      await shot('chars-after-import');

      // 坏文件不能把页面搞崩、也不能动数据
      const bad = await page.evaluate(`(async () => {
        const dt = new DataTransfer();
        dt.items.add(new File(['{ 这不是 json'], 'bad.json', { type: 'application/json' }));
        const input = document.querySelector('#charImportFile');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 600));
        return { items: document.querySelectorAll('.char-item').length,
                 toast: (document.querySelector('#toast')?.textContent || '').trim() };
      })()`);
      check('坏文件只提示、不改数据', bad.items === 2 && /JSON/.test(bad.toast || ''), bad.toast);
    },
  },

  {
    name: 'hotpath',
    title: '⑥ 图片拖动热路径 / 草稿往返 / 导出（手机宽度 430）',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      // fresh=1：不恢复任何草稿，保证"3 张图"就是这轮自己灌的（与场景执行顺序无关）
      await page.goto('/?perf=1&fresh=1&tpl=ref-4band-2col');
      await page.ready();

      // 灌 3 张 2400×3000 的真图（走真实 drop 入口）
      await page.evaluate(`(async () => {
        const mk = (hue) => new Promise((res) => {
          const c = document.createElement('canvas');
          c.width = 2400; c.height = 3000;
          const g = c.getContext('2d');
          g.fillStyle = 'hsl(' + hue + ',75%,45%)'; g.fillRect(0, 0, 2400, 3000);
          g.fillStyle = '#fff'; g.beginPath(); g.arc(1200, 900, 500, 0, 7); g.fill();
          c.toBlob(res, 'image/jpeg', 0.92);
        });
        const files = [];
        for (const hue of [0, 120, 240]) files.push(new File([await mk(hue)], 'p' + hue + '.jpg', { type: 'image/jpeg' }));
        const canvas = document.querySelector('#canvas');
        const r = canvas.getBoundingClientRect();
        const dt = new DataTransfer();
        files.forEach((f) => dt.items.add(f));
        canvas.dispatchEvent(new DragEvent('drop', {
          dataTransfer: dt, bubbles: true, cancelable: true,
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        }));
      })()`);
      await page.waitFor("document.querySelectorAll('#canvas svg image[data-slot]').length >= 3", { label: '图片落格' });
      await sleep(600);

      const dom = await page.evaluate(`({
        imgs: document.querySelectorAll('#canvas svg image[data-slot]').length,
        allBlob: [...document.querySelectorAll('#canvas svg image[data-slot]')].every((e) => (e.getAttribute('href') || '').startsWith('blob:')),
        markupKB: Math.round(document.querySelector('#canvas svg').outerHTML.length / 1024),
      })`);
      check('图片以 blob URL 进 DOM', dom.imgs === 3 && dom.allBlob, `${dom.imgs} 图`);
      check('页面上不再搬 base64', dom.markupKB < 200, `整页标记 ${dom.markupKB}KB`);
      await shot('hot-images');

      const drag = await page.evaluate(`(async () => {
        window.__pfPerf.reset();
        const pick = () => [...document.querySelectorAll('#canvas svg image[data-slot]')].map((e) => e.getAttribute('x') + ',' + e.getAttribute('width'));
        const before = pick();
        const canvas = document.querySelector('#canvas');
        const el = canvas.querySelector('svg image[data-slot]');
        const r = el.getBoundingClientRect();
        const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
        const ev = (t, x, y) => new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true });
        canvas.dispatchEvent(ev('pointerdown', x0, y0));
        for (let i = 0; i < 30; i++) {
          await new Promise((res) => requestAnimationFrame(() => { canvas.dispatchEvent(ev('pointermove', x0 + i * 2, y0 + i)); res(); }));
        }
        const during = pick();
        const perf = window.__pfPerf.snapshot();
        canvas.dispatchEvent(ev('pointerup', x0, y0));
        await new Promise((res) => setTimeout(res, 400));
        return { moved: JSON.stringify(before) !== JSON.stringify(during), renders: perf.renders, patches: perf.patches, patchMs: perf.patch.p95 };
      })()`);
      check('拖动真的改了图片位置', drag.moved);
      check('拖动期间几乎不整页重绘', drag.renders <= 3,
        `render ${drag.renders} 次 · patch ${drag.patches} 次 · 单次 patch ${drag.patchMs.toFixed(2)}ms`);
      await shot('hot-images-dragged');

      // 刷新前显式落盘：queueSave 有 1200ms 防抖，不等它就会"草稿里没有这张图"（真问题，已在 app 侧加 flushSave）
      await page.evaluate("window.__pfFlush ? window.__pfFlush() : null");
      await page.waitFor("window.__pfSaveBusy === false", { label: '草稿落盘完成', timeout: 8000 }).catch(() => {});
      // 刷新：图片存在 IndexedDB 里（Blob），取回来要能重建 href
      await page.goto('/?perf=1&tpl=ref-4band-2col');
      await page.ready();
      await page.waitFor("document.querySelectorAll('#canvas svg image[data-slot]').length >= 3", { label: '草稿里的图片回来', timeout: 25000 });
      const back = await page.evaluate(`({
        imgs: document.querySelectorAll('#canvas svg image[data-slot]').length,
        allBlob: [...document.querySelectorAll('#canvas svg image[data-slot]')].every((e) => (e.getAttribute('href') || '').startsWith('blob:')),
      })`);
      check('刷新后图片还在（Blob 草稿往返）', back.imgs >= 3 && back.allBlob, `${back.imgs} 图`);

      // 导出 PNG：blob 图必须被转成 data URL 才能进 SVG，否则导出是白页
      await page.evaluate(`(() => {
        window.__dl = [];
        const orig = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) { window.__dl.push({ name: this.download, href: this.href }); return; }
          return orig.call(this);
        };
        document.querySelector('#tabs button[data-tab=export]').click();
      })()`);
      await sleep(300);
      await page.evaluate("document.querySelector('#btnPng')?.click()");
      await page.waitFor('window.__dl.length > 0', { label: 'PNG 导出完成', timeout: 25000 });
      const png = await page.evaluate(`(async () => {
        const dl = window.__dl[window.__dl.length - 1];
        const blob = await (await fetch(dl.href)).blob();
        const bmp = await createImageBitmap(blob);
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        const g = c.getContext('2d');
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
        let colored = 0, total = 0;
        for (let i = 0; i < d.length; i += 4 * 17) {
          total++;
          if (!(d[i] > 238 && d[i + 1] > 238 && d[i + 2] > 238)) colored++;
        }
        return { name: dl.name, bytes: blob.size, w: bmp.width, h: bmp.height, coloredPct: +((colored / total) * 100).toFixed(1) };
      })()`);
      check('导出的 PNG 里有图（不是白页）', png.coloredPct > 2,
        `${png.name} · ${Math.round(png.bytes / 1024)}KB · ${png.w}×${png.h} · 非白像素 ${png.coloredPct}%`);
    },
  },

  {
    name: 'bubble-drag',
    title: '⑦ 气泡拖动热路径（手机宽度 430）',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      await page.goto(`/?perf=1&tpl=ref-4band-2col&plot=${encodeURIComponent(PLOT)}`);
      await page.ready();
      await sleep(400);

      await page.evaluate("document.querySelector('#bubGrid .bub-item')?.click()");
      await page.waitFor("!!document.querySelector('#canvas svg g[data-bubble]')", { label: '气泡出现' });
      await sleep(300);

      const drag = await page.evaluate(`(async () => {
        window.__pfPerf.reset();
        const canvas = document.querySelector('#canvas');
        const live = () => canvas.querySelector('svg g[data-bubble]');
        const g = live();
        const r = g.getBoundingClientRect();
        const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
        const ev = (t, x, y) => new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true });
        const before = g.dataset.x + ',' + g.dataset.y;
        canvas.dispatchEvent(ev('pointerdown', x0, y0));
        for (let i = 0; i < 24; i++) {
          await new Promise((res) => requestAnimationFrame(() => { canvas.dispatchEvent(ev('pointermove', x0 + i * 2, y0 + i)); res(); }));
        }
        // 注意：pointerdown 会整页重绘，之前抓的节点已经不在文档里了，必须重新查
        const mid = { transform: live()?.getAttribute('transform'), perf: window.__pfPerf.snapshot() };
        canvas.dispatchEvent(ev('pointerup', x0, y0));
        await new Promise((res) => setTimeout(res, 500));
        const g2 = live();
        return {
          movedDuringDrag: !!mid.transform && /translate/.test(mid.transform),
          renders: mid.perf.renders, patches: mid.perf.patches, patchMs: mid.perf.patch.p95,
          bakedX: g2?.dataset.x, bakedY: g2?.dataset.y, beforeXY: before,
          bakedNoTransform: !g2?.getAttribute('transform'),
        };
      })()`);
      check('拖动中气泡靠 translate 移动', drag.movedDuringDrag);
      check('拖动期间几乎不整页重绘', drag.renders <= 3,
        `render ${drag.renders} 次 · patch ${drag.patches} 次 · 单次 patch ${drag.patchMs.toFixed(2)}ms`);
      check('松手后位置烘进标记（transform 清掉）', drag.bakedNoTransform && drag.bakedX + ',' + drag.bakedY !== drag.beforeXY,
        `${drag.beforeXY} → ${drag.bakedX},${drag.bakedY}`);
      await shot('bubble-dragged');
    },
  },

  {
    name: 'paint-klecks',
    title: '⑧ 格子绘制：外部引擎 + 按形状裁切（手机宽度 430）',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      // p6 是 ref-4band-2col 里的斜切格（上宽下窄），bbox 右下角落在多边形外。
      // fresh=1：别恢复上一个用例的草稿，否则模板会被换掉、p6 可能不存在
      await page.goto('/?perf=1&fresh=1&tpl=ref-4band-2col&slot=p6');
      await page.ready();

      const hasHook = await page.evaluate('!!window.__pfPaint');
      check('绘制钩子在（?perf=1）', hasHook);
      if (!hasHook) return;

      // 先给画面中心那一格塞一张纯色照片：既覆盖「描线」场景，也给像素断言一个基准
      const seeded = await page.evaluate(`(async () => {
        const before = [...document.querySelectorAll('#canvas svg image[data-slot]')].map((e) => e.dataset.slot);
        const c = document.createElement('canvas');
        c.width = 1200; c.height = 1600;
        const g = c.getContext('2d');
        g.fillStyle = '#2f6bff'; g.fillRect(0, 0, 1200, 1600);
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
        const canvas = document.querySelector('#canvas');
        // 落在 p1 的中心：p6 下面要单独画一笔，底图基准必须是另一格
        // （以前落在画布中心 = p6，是靠「一次拖放被处理两遍、第二遍塞进了别的格子」这个 bug 才凑巧通过）
        const r = window.__pfSlotRect('p1');
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'base.jpg', { type: 'image/jpeg' }));
        canvas.dispatchEvent(new DragEvent('drop', {
          dataTransfer: dt, bubbles: true, cancelable: true,
          clientX: r.left + r.width * 0.5, clientY: r.top + r.height * 0.5,
        }));
        await new Promise((res) => setTimeout(res, 1400));
        const after = [...document.querySelectorAll('#canvas svg image[data-slot]')].map((e) => e.dataset.slot);
        // 只认「这次新落进去的那一格」，别拿别的用例留下的图当基准
        return { all: after, fresh: after.filter((s) => !before.includes(s))[0] || null };
      })()`);
      check('底图落进了一格（且是这次新填的）', !!seeded.fresh, seeded.all.join(',') || '没有');

      await page.evaluate('window.__pfPaint.close()');
      await page.evaluate("window.__pfPaint.open('p6')");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '绘制页打开', timeout: 30000 });
      await sleep(1500);

      const info = await page.evaluate('window.__pfPaint.info()');
      check('外部引擎（Klecks）挂上了', info.engine === 'klecks' && info.frame && info.sheetOpen, `engine=${info.engine}`);
      check('画布比例跟格子包围盒一致', info.hostSize && Math.abs(info.hostSize.w / info.hostSize.h - 0.453) < 0.03,
        `画布 ${info.hostSize?.w}×${info.hostSize?.h}`);
      await shot('paint-open');

      const inner = await page.evaluate(`(() => {
        const f = document.querySelector('.paint-frame');
        const w = f && f.contentWindow;
        return { klecks: !!w?.Klecks, inst: !!w?.__pfKlecks, canvas: !!f?.contentDocument?.querySelector('canvas') };
      })()`);
      check('iframe 里有 Klecks 实例和画布', inner.klecks && inner.inst && inner.canvas);

      /* 真画一笔：用 CDP 派发「可信」鼠标事件 ——
         合成 PointerEvent 进不了它的笔刷管线（试过，它有自己的指针事件栈）。
         坐标要从 iframe 里的画布 rect 换算到父页面视口。 */
      const rect = await page.evaluate(`(() => {
        const f = document.querySelector('.paint-frame');
        const fr = f.getBoundingClientRect();
        const doc = f.contentDocument;
        const want = 0.453;
        const best = [...doc.querySelectorAll('canvas')]
          .filter((c) => c.width > 30 && c.height > 30)
          .sort((a, b) => Math.abs((a.width / a.height) - want) - Math.abs((b.width / b.height) - want))[0];
        if (!best) return null;
        const r = best.getBoundingClientRect();
        return { x: fr.left + r.left, y: fr.top + r.top, w: r.width, h: r.height, cw: best.width, ch: best.height };
      })()`);
      check('找到引擎的绘画画布', !!rect, rect ? `${rect.cw}×${rect.ch}（显示 ${Math.round(rect.w)}×${Math.round(rect.h)}）` : '没找到');

      if (rect) {
        const y = rect.y + rect.h * 0.5;
        const x0 = rect.x + rect.w * 0.28;
        const x1 = rect.x + rect.w * 0.62;
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y, button: 'left', clickCount: 1, buttons: 1 });
        for (let i = 1; i <= 16; i++) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: x0 + ((x1 - x0) * i) / 16, y, button: 'left', buttons: 1,
          });
          await sleep(16);
        }
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y, button: 'left', clickCount: 1, buttons: 0 });
        await sleep(700);
        const painted = await page.evaluate(`(async () => {
          const w = document.querySelector('.paint-frame').contentWindow;
          const blob = await w.__pfKlecksPng();
          const bmp = await createImageBitmap(blob);
          const c = document.createElement('canvas');
          c.width = bmp.width; c.height = bmp.height;
          const g = c.getContext('2d');
          g.drawImage(bmp, 0, 0);
          const d = g.getImageData(0, Math.round(bmp.height * 0.5), bmp.width, 1).data;
          let dark = 0;
          for (let i = 0; i < d.length; i += 4) {
            const [r, g2, b, a] = [d[i], d[i + 1], d[i + 2], d[i + 3]];
            if (a > 8 && r < 90 && g2 < 90 && b < 90) dark++;
          }
          return { dark, w: bmp.width };
        })()`);
        check('CDP 真输入能在引擎里画出笔迹', painted.dark > 3, `中线深色像素 ${painted.dark} 个（画布宽 ${painted.w}）`);
        await shot('paint-drawn');
      }

      // 完成 → 回填，再从最终产物验证：底图在、格子外被裁掉
      await page.evaluate('window.__pfPaint.finish()');
      await page.waitFor("document.querySelector('#paintSheet')?.hidden !== false", { label: '绘制页关闭', timeout: 20000 });
      await sleep(700);
      const px = await page.evaluate(`(async () => {
        const el = document.querySelector('#canvas svg image[data-slot="p6"]');
        if (!el) return { err: '这一格没有图' };
        const href = el.getAttribute('href') || '';
        const blob = await (await fetch(href)).blob();
        const bmp = await createImageBitmap(blob);
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        const g = c.getContext('2d');
        g.drawImage(bmp, 0, 0);
        const at = (fx, fy) => {
          const d = g.getImageData(Math.round(bmp.width * fx), Math.round(bmp.height * fy), 1, 1).data;
          return { a: d[3], rgb: [d[0], d[1], d[2]] };
        };
        // 中线整行数一下不透明像素：证明笔迹真的进了最终产物
        const row = g.getImageData(0, Math.round(bmp.height * 0.5), bmp.width, 1).data;
        let opaqueRow = 0;
        for (let i = 3; i < row.length; i += 4) if (row[i] > 8) opaqueRow++;
        return {
          blob: href.startsWith('blob:'), w: bmp.width, h: bmp.height,
          ratio: +(bmp.width / bmp.height).toFixed(3),
          opaqueRow, mid: at(0.45, 0.5), corner: at(0.975, 0.975),
        };
      })()`);
      check('结果以 blob 贴回这一格', px.blob && px.w > 100, px.err || `${px.w}×${px.h}`);
      check('画布比例=格子包围盒', Math.abs(px.ratio - 0.453) < 0.03, `ratio=${px.ratio}`);
      check('笔迹进了最终产物（中线有不透明像素）', px.opaqueRow > 3, `中线 ${px.opaqueRow} 个像素`);
      check('斜切格外的角被裁掉（右下角透明）', px.corner.a === 0, `alpha=${px.corner.a}`);
      await shot('paint-result');

      // ---- 第二段：底图必须能经引擎走一趟再回来（描线场景）----
      if (seeded.fresh) {
        await page.evaluate(`window.__pfPaint.open(${JSON.stringify(seeded.fresh)})`);
        await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '底图格绘制页打开', timeout: 30000 });
        await sleep(1600);
        await page.evaluate('window.__pfPaint.finish()');
        await page.waitFor("document.querySelector('#paintSheet')?.hidden !== false", { label: '关闭', timeout: 20000 });
        await sleep(700);
        const base = await page.evaluate(`(async () => {
          const el = document.querySelector('#canvas svg image[data-slot=' + ${JSON.stringify(seeded.fresh)} + ']');
          if (!el) return { err: '没有图' };
          const blob = await (await fetch(el.getAttribute('href'))).blob();
          const bmp = await createImageBitmap(blob);
          const c = document.createElement('canvas');
          c.width = bmp.width; c.height = bmp.height;
          const g = c.getContext('2d');
          g.drawImage(bmp, 0, 0);
          const d = g.getImageData(Math.round(bmp.width * 0.5), Math.round(bmp.height * 0.5), 1, 1).data;
          return { rgb: [d[0], d[1], d[2]], a: d[3] };
        })()`);
        check('底图经引擎走一趟还能回来（中心仍是蓝色）',
          base.a > 200 && base.rgb[2] > 150 && base.rgb[0] < 120, `rgb=${base.rgb}`);
        await shot('paint-base-roundtrip');
      }
    },
  },

  {
    name: 'painter-mode',
    title: '⑨ 画师版入口（?mode=artist）：AI 收起、绘制可用',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      await page.goto('/?perf=1&fresh=1&mode=artist&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      await sleep(400);

      const st = await page.evaluate(`(() => {
        const vis = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return 'missing';
          return getComputedStyle(el).display === 'none' || el.getBoundingClientRect().height === 0 ? 'hidden' : 'visible';
        };
        return {
          mode: document.body.dataset.mode || '',
          title: document.title,
          aiCard: vis('.card.ai'),
          aiGen: vis('.ai-gen'),
          aiPrompts: vis('#btnAiPrompts'),
          paintBtn: vis('#btnPaint'),
          browse: vis('.card.browse'),
          canvas: vis('#canvas svg'),
        };
      })()`);
      check('body 进入 artist 模式 + 标题换了', st.mode === 'artist' && /画师版/.test(st.title), st.title);
      check('AI 界面全部收起', st.aiCard === 'hidden' && st.aiGen === 'hidden' && st.aiPrompts === 'hidden',
        `AI 导演=${st.aiCard} / 每格 AI=${st.aiGen} / AI 优化=${st.aiPrompts}`);
      check('画布与绘制入口照常可用', st.canvas === 'visible' && st.paintBtn === 'visible',
        `画布=${st.canvas} / 绘制=${st.paintBtn}`);
      await shot('painter-mode');

      // 真实入口：把「图片」段收起来，再用标题行那个常驻的「绘制」—— 这才是用户会走的路
      await page.evaluate(`(() => {
        const sec = document.querySelector('#slotPanel .slot-sec[data-sec="image"]');
        if (sec && !sec.classList.contains('collapsed')) sec.querySelector('.sec-head').click();
      })()`);
      await sleep(900);
      const entry = await page.evaluate(`(() => {
        const btn = document.querySelector('#btnPaintTop');
        const sec = document.querySelector('#slotPanel .slot-sec[data-sec="image"]');
        return { collapsed: !!sec?.classList.contains('collapsed'), hasBtn: !!btn?.offsetParent, txt: (btn?.textContent || '').trim() };
      })()`);
      check('图片段收起时，标题行仍有「绘制」入口', entry.collapsed && entry.hasBtn, `按钮文字「${entry.txt}」`);
      await page.evaluate("document.querySelector('#btnPaintTop').click()");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '画师版里打开绘制', timeout: 30000 });
      const info = await page.evaluate('window.__pfPaint.info()');
      check('画师版里能直接画（引擎挂上）', info.engine === 'klecks' && info.sheetOpen, `engine=${info.engine}`);
      await page.evaluate('window.__pfPaint.close()');
    },
  },

  {
    name: 'pure-mode',
    title: '⑨b 纯粹版（pure.html / ?mode=pure）：没有 AI 作画；AI 分镜照常（假模型实跑），一个开关关掉就一点 AI 都不剩',
    async run(page, shot, { check }) {
      await page.viewport(1280, 900);
      // 本地假模型（带 CORS）：纯粹版线上是静态页，AI 分镜走浏览器直连 —— 用它把这条路实打实跑一遍
      const seen = [];
      const mock = http.createServer(async (req, res) => {
        const cors = {
          'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': req.headers['access-control-request-headers'] || 'content-type, authorization',
        };
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
        let raw = '';
        for await (const c of req) raw += c;
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
        const sys = String(body.messages?.[0]?.content || '');
        let brief = {};
        try { brief = JSON.parse(body.messages?.[1]?.content || '{}'); } catch { /* ignore */ }
        seen.push({ url: req.url, origin: req.headers.origin || '', sys, brief });
        let out;
        if (Array.isArray(brief['格'])) {   // AI 切原文
          out = { globalNotes: 'mock 一致性', panels: brief['格'].map((g) => ({
            slotId: g.slotId, beat: '切' + g.order, content: `第 ${g.order} 格：mock 切分画面`, dialogue: g.order === 1 ? 'mock 切分台词' : '',
          })) };
        } else if (Array.isArray(brief['候选模板'])) {   // AI 排戏
          const pick = brief['候选模板'][0];
          out = { pick: pick.id, confidence: 0.9, reason: 'mock：节奏贴剧情', alternatives: [], panels: (pick.slots || []).map((sl) => ({
            slotId: sl.id, beat: sl.order === 1 ? '开场定调' : '推进', content: `第 ${sl.order} 格：mock 排戏画面`, dialogue: sl.order === 1 ? 'mock 台词' : '', say: '『先立住气氛』',
          })) };
        } else out = { lines: [] };
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { total_tokens: 300 } }));
      });
      await new Promise((r) => mock.listen(0, '127.0.0.1', r));
      const port = mock.address().port;
      const vis = `const vis = (sel) => [...document.querySelectorAll(sel)].some((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');`;
      const DRAW = ['#styleFollow', '.card.chars', '[data-sec="ai"]', '#slotBoardPrompts', '#btnAiPrompts', '#fabStack', '#lnkDocs', '#lnkTools',
        '.ai-gen', '#candStrip', '#autoSeg [data-auto="full"]', '#autoHero'];
      const STORY = ['.auto-switch', '#btnMatchAi', '.card.ai', '.line-ai-row'];
      // 界面上能看到的字里不能有作画的词（AI 本身可以有：AI 分镜是保留的）
      const scanWords = (banned, allow = '^$') => `(() => {
        const BAN = ${banned}, OK = new RegExp(${JSON.stringify(allow)});
        const bad = [];
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (w.nextNode()) {
          const n = w.currentNode, el = n.parentElement;
          if (!el || el.closest('script, style, #perfHud, #plot, textarea') || !el.getClientRects().length) continue;
          const t = n.nodeValue.trim();
          if (t && BAN.test(t) && !OK.test(t)) bad.push(t.slice(0, 40));
        }
        for (const el of document.querySelectorAll('[title],[aria-label]')) {
          if (!el.getClientRects().length) continue;
          for (const a of ['title', 'aria-label']) { const v = el.getAttribute(a) || ''; if (BAN.test(v) && !OK.test(v)) bad.push(a + ':' + v.slice(0, 40)); }
        }
        return [...new Set(bad)];
      })()`;
      try {
        // 先清掉之前留下的纯粹版面板布局（别被上一轮关掉的 AI 开关影响）
        await page.goto('/?fresh=1&mode=pure&tpl=ref-4band-2col');
        await page.ready();
        await page.evaluate(`(() => { const k = 'pf.layout.v2'; try { const all = JSON.parse(localStorage.getItem(k) || '{}'); delete all.pure2; localStorage.setItem(k, JSON.stringify(all)); localStorage.removeItem('pf.auto'); } catch {} })()`);
        // ?keys=1：AI 分镜默认开着，Key 面板该打开（只剩对话模型那一半）
        await page.goto('/?perf=1&fresh=1&mode=pure&tpl=ref-4band-2col&slot=p1&keys=1');
        await page.ready();
        await sleep(500);
        await page.evaluate(`(() => {
          window.__pfReq = [];
          const f = window.fetch;
          window.fetch = (u, o) => { window.__pfReq.push(String(u && u.url || u)); return f(u, o); };
          const open = XMLHttpRequest.prototype.open;
          XMLHttpRequest.prototype.open = function (m, u) { window.__pfReq.push(String(u)); return open.apply(this, arguments); };
        })()`);
        const st = await page.evaluate(`(() => { ${vis}
          const DRAW = ${JSON.stringify(DRAW)}, STORY = ${JSON.stringify(STORY)};
          const ks = { open: !!document.querySelector('#keySheet')?.open, chat: vis('#ksKey') && vis('#ksModel') && vis('#ksTest'),
            img: ['#ksImgProvider', '#ksImgModel', '#ksTestImg', '.ks-more', '#ksImgReady'].filter(vis) };
          document.querySelector('#btnKeySheetClose')?.click();
          return { mode: document.body.dataset.mode, ai: document.body.dataset.ai, title: document.title, ks,
            draw: DRAW.filter(vis), story: STORY.filter((x) => !vis(x)), canvas: vis('#canvas svg'), match: vis('#btnMatch'), paint: vis('#btnPaintTop') };
        })()`);
        check('进入纯粹版（标题、模式），AI 分镜默认开着', st.mode === 'pure' && st.ai === 'on' && /纯粹版/.test(st.title), `${st.title} · ai=${st.ai}`);
        check('?keys=1 打开 Key 面板，只有对话模型（生图那几项一个都没有）', st.ks.open && st.ks.chat && st.ks.img.length === 0,
          st.ks.img.length ? '还看得到：' + st.ks.img.join(' ') : `open=${st.ks.open} chat=${st.ks.chat}`);
        check('作画的入口一个都看不到（生图 / 提示词 / 候选 / 参考图 / 风格跟随 / 真正全自动 / 批量出图）', st.draw.length === 0,
          st.draw.length ? '还看得到：' + st.draw.join(' ') : '全部收掉');
        check('AI 分镜的入口都在（让 AI 排戏 / AI 导演 / 自动切换 / AI 写台词）', st.story.length === 0, st.story.length ? '缺：' + st.story.join(' ') : '都在');
        check('画布 / 按规则匹配 / 绘制都在', st.canvas && st.match && st.paint, JSON.stringify({ canvas: st.canvas, match: st.match, paint: st.paint }));

        // AI 排戏：浏览器直连假模型
        await page.evaluate(`(() => {
          const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
          set('llmBase', 'http://127.0.0.1:${port}/v1'); set('llmKey', 'sk-mock'); set('llmModel', 'mock-1');
          const t = document.querySelector('#plot');
          t.value = '雨夜的屋顶上，他缓缓拔出刀；敌人从背后偷袭，他反手一刀斩断对方的刀锋，两人在积水里僵持。';
          t.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#btnMatchAi').click();
        })()`);
        await page.waitFor("!!document.querySelector('#aiResult .pick')", { label: '纯粹版 AI 排戏', timeout: 15000 });
        await sleep(500);
        const dec = await page.evaluate(`(() => {
          const cards = [...document.querySelectorAll('#scriptList .sc-card')];
          return { pick: document.querySelector('#aiResult .pick')?.textContent || '', n: cards.length,
            ai: cards.filter((c) => /mock 排戏画面/.test(c.textContent)).length,
            pr: document.querySelectorAll('#scriptList .pr').length,
            copyPrompt: [...document.querySelectorAll('#scriptList button')].some((b) => /提示词/.test(b.textContent)) };
        })()`);
        check('AI 排戏跑通：模型挑了版式、逐格排戏写进分镜表', dec.n > 0 && dec.ai === dec.n, `${dec.pick} · ${dec.ai}/${dec.n} 格`);
        check('分镜表里没有提示词（也没有「复制提示词」）', dec.pr === 0 && !dec.copyPrompt, `pr=${dec.pr}`);

        // AI 切原文：不让模型写生图提示词
        const before = seen.length;
        await page.evaluate("document.querySelector('#tabs [data-tab=\"script\"]')?.click()");
        await sleep(300);
        await page.evaluate("document.querySelector('#btnAiSplit').click()");
        await page.waitFor("/已切好/.test(document.querySelector('#scriptHint').textContent)", { label: '纯粹版 AI 切原文', timeout: 15000 });
        await sleep(400);
        const sp = seen.slice(before).find((x) => Array.isArray(x.brief['格'])) || null;
        const spUi = await page.evaluate(`(() => {
          const cards = [...document.querySelectorAll('#scriptList .sc-card')];
          return { n: cards.length, got: cards.filter((c) => /mock 切分画面/.test(c.textContent)).length,
            dup: cards.filter((c) => { const h = c.querySelector('.hint'); return h && /mock 切分画面/.test(h.textContent); }).length };
        })()`);
        check('AI 切原文跑通，每格拿到模型切的内容', spUi.n > 0 && spUi.got === spUi.n, `${spUi.got}/${spUi.n}`);
        check('切原文不让模型写生图提示词（系统提示里没有、格清单里也没有形状开头词）',
          !!sp && !/文生图|"prompt"/.test(sp.sys) && sp.brief['格'].every((g) => !('shapePrefix' in g) && !('建议出图' in g)),
          sp ? `格 ${sp.brief['格'].length} 个` : '没收到切分请求');
        check('卡片里画面内容不会再当「构图」重复一遍', spUi.dup === 0, `${spUi.dup} 张重复`);
        check('AI 请求是浏览器直连模型（线上静态页就是这条路）', seen.length >= 2 && seen.every((x) => /^http:\/\/127\.0\.0\.1:/.test(x.origin)), `${seen.length} 次`);

        // 分镜自动：只有「关 / 分镜自动」，跑一整篇（不写生图提示词）
        await page.evaluate("document.querySelector('#autoSeg [data-auto=\"story\"]').click()");
        await sleep(300);
        const auto = await page.evaluate(`(() => { ${vis}
          document.querySelector('#autoText').value = '第一幕：雨夜屋顶，他缓缓拔出刀。第二幕：敌人从背后偷袭。第三幕：他反手斩断刀锋，两人在积水里僵持。';
          return { h2: document.querySelector('#autoCard h2')?.textContent || '', card: vis('#autoCard'), hero: vis('#autoHero'),
            desc: document.querySelector('#autoModeDesc')?.textContent || '' };
        })()`);
        check('分镜自动卡：叫「分镜自动」，没有男女主形象（那是给生图保持长相的）', auto.card && auto.h2 === '分镜自动' && !auto.hero, `${auto.h2} · ${auto.desc}`);
        await page.evaluate("document.querySelector('#btnAutoStart').click()");
        await page.waitFor("!!document.querySelector('#dangerSheet')?.open", { label: '分镜自动的确认框', timeout: 5000 });
        const dlg = await page.evaluate(`({ title: document.querySelector('#dangerTitle').textContent, body: document.querySelector('#dangerBody').textContent })`);
        check('确认框说的是「整篇交给 AI 分镜」，不提提示词', /整篇交给 AI 分镜/.test(dlg.title) && !/提示词|生图|候选/.test(dlg.body), dlg.title);
        await page.evaluate(`(() => { const a = document.querySelector('#dangerAck'); a.checked = true; a.dispatchEvent(new Event('change')); document.querySelector('#dangerGo').click(); })()`);
        await page.waitFor("[...document.querySelectorAll('#autoLog .al-row')].some((r) => /分镜自动结束|已停止|中断/.test(r.textContent))", { label: '分镜自动跑完', timeout: 30000 });
        const log = await page.evaluate("[...document.querySelectorAll('#autoLog .al-row')].map((r) => r.textContent)");
        check('分镜自动跑完：AI 切分完成，没有「AI 优化提示词」那一步', log.some((x) => /AI 切分完成/.test(x)) && !log.some((x) => /提示词|④/.test(x)) && log.some((x) => /分镜自动结束/.test(x)),
          log.slice(-3).join(' / '));
        await page.evaluate("document.querySelector('#autoSeg [data-auto=\"off\"]').click()");
        await sleep(300);

        // 帮助、分镜表都打开，扫一遍看得到的字
        await page.evaluate(`(() => { const help = document.querySelector('details.help'); if (help) help.open = true; })()`);
        await sleep(300);
        const words = await page.evaluate(scanWords('/提示词|生图|出图|候选|角色参考图|风格跟随|全自动|形状开头词|AI 生成|生成.{0,4}图/'));
        check('界面上看不到作画的字（提示词 / 生图 / 出图 / 候选 / 角色参考图 / 风格跟随 / 全自动）', words.length === 0, words.slice(0, 6).join(' / ') || '一处都没有');
        await shot('pure-mode');

        // 代码层的锁：生图和写提示词直接拒绝；AI 分镜的口子是通的
        const locked = await page.evaluate(`(async () => {
          const api = window.__pfApi(); const out = {};
          for (const k of ['imageGenerate', 'prompts', 'aiDecide', 'aiSplit', 'aiLines']) {
            try { const r = await api[k]({}); out[k] = 'ok:' + (r && (r.code || r.ok)); } catch (e) { out[k] = String(e.message || e); }
          }
          return out;
        })()`);
        check('生图 / 写提示词的接口封死（调了直接拒绝）', /纯粹版不含 AI 作画/.test(locked.imageGenerate) && /纯粹版不含 AI 作画/.test(locked.prompts), JSON.stringify(locked));
        check('AI 分镜的接口没被封（排戏 / 切原文 / 写台词照常响应）', ['aiDecide', 'aiSplit', 'aiLines'].every((k) => !/纯粹版不含 AI 作画/.test(locked[k])),
          ['aiDecide', 'aiSplit', 'aiLines'].map((k) => `${k}=${locked[k]}`).join(' '));

        // 右键菜单没有「AI 生成这一格」；面板管理：AI 分镜开关在、没有作画的面板
        const menus = await page.evaluate(`(() => { ${vis}
          document.querySelector('#tabs [data-tab="slot"]')?.click();
          const b = document.querySelector('#canvas svg').getBoundingClientRect();
          const x = b.left + b.width * 0.3, y = b.top + b.height * 0.2;   // 第 1 格里面
          const spec = window.__pfContextMenu({ target: document.elementFromPoint(x, y), clientX: x, clientY: y, preventDefault() {} });
          document.querySelector('#btnPanels').click();
          const rows = [...document.querySelectorAll('#panelList .panel-name')].map((el) => el.textContent.trim());
          const chk = document.querySelector('#chkAi');
          return { items: (spec?.items || []).map((it) => it.label || it.text || '').filter(Boolean), rows,
            chkShown: vis('#chkAi'), chkOn: !!chk?.checked, label: chk?.closest('label')?.innerText.trim() || '' };
        })()`);
        check('右键菜单没有「AI 生成这一格」', !menus.items.some((x) => /生成|生图/.test(x)), menus.items.join(' / '));
        check('面板管理：「AI 分镜」开关在且开着，没有作画的面板', menus.chkShown && menus.chkOn && /AI 分镜/.test(menus.label) && !/生图/.test(menus.label)
          && menus.rows.includes('AI 导演') && !menus.rows.some((x) => /角色参考图|风格跟随|全自动/.test(x)), `${menus.label} · ${menus.rows.join(' / ')}`);

        // 关掉 AI 分镜：一点 AI 都不剩，刷新后还记得
        await page.evaluate(`(() => { const c = document.querySelector('#chkAi'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);
        await sleep(300);
        const off = await page.evaluate(`(() => { ${vis}
          const rows = [...document.querySelectorAll('#panelList .panel-name')].map((el) => el.textContent.trim());
          document.querySelector('#btnPanelClose')?.click();
          return { ai: document.body.dataset.ai, rows, shown: ${JSON.stringify([...STORY, '#autoCard', '.ai-chip'])}.filter(vis) };
        })()`);
        check('关掉 AI 分镜：入口和面板都收起', off.ai === 'off' && off.shown.length === 0 && !off.rows.some((x) => /AI|分镜自动/.test(x)),
          off.shown.length ? '还看得到：' + off.shown.join(' ') : off.rows.join(' / '));
        // 刷新：还是关着；干净的一页上（没有刚才 AI 排过的戏）界面上一个「AI」都没有
        await page.goto('/?perf=1&fresh=1&mode=pure&tpl=ref-4band-2col&slot=p1');
        await page.ready();
        await page.evaluate(`(() => { const help = document.querySelector('details.help'); if (help) help.open = true; })()`);
        await sleep(300);
        const off2 = await page.evaluate(`(() => { ${vis} return { ai: document.body.dataset.ai, seg: vis('.auto-switch'), card: vis('.card.ai') }; })()`);
        const offWords = await page.evaluate(scanWords('/\\bAI\\b/', '不用 AI 作画'));
        check('刷新后还是关着（记住了），界面上一个「AI」都没有', off2.ai === 'off' && !off2.seg && !off2.card && offWords.length === 0,
          offWords.length ? offWords.slice(0, 4).join(' / ') : JSON.stringify(off2));
        // 恢复默认（打开），别影响后面的用例
        await page.evaluate(`(() => { const c = document.querySelector('#chkAi'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); })()`);

        // 绘制照常
        await page.evaluate(`(() => {
          window.__pfReq = window.__pfReq || [];
          const f = window.fetch;
          window.fetch = (u, o) => { window.__pfReq.push(String(u && u.url || u)); return f(u, o); };
        })()`);
        await page.evaluate("document.querySelector('#btnPaintTop').click()");
        await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '纯粹版打开绘制', timeout: 30000 });
        const info = await page.evaluate('window.__pfPaint.info()');
        check('纯粹版里能画（Klecks 挂上）', info.engine === 'klecks' && info.sheetOpen, `engine=${info.engine}`);
        await page.evaluate('window.__pfPaint.close()');

        const imgReq = seen.filter((x) => /image|generation/i.test(x.url)).map((x) => x.url);
        const req = await page.evaluate('window.__pfReq || []');
        const pageImg = req.filter((u) => /\/api\/ai\/(image|prompts)|images\/generations|seedream|stability/i.test(u));
        check('整个过程没有发出任何生图 / 写提示词的请求', imgReq.length === 0 && pageImg.length === 0,
          [...imgReq, ...pageImg].slice(0, 4).join(' / ') || `模型收到 ${seen.length} 次，都是分镜`);
      } finally {
        await new Promise((r) => mock.close(r));
      }
    },
  },

  {
    name: 'paint-save-export',
    title: '⑩ 绘制：草稿保存 + 单独导出 + 图可再编辑',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      await page.goto('/?perf=1&fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();

      // 拦下载：把 a[download] 的 blob 地址记下来，后面读回真实字节
      await page.evaluate(`(() => {
        window.__dl = [];
        const orig = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) { window.__dl.push({ name: this.download, href: this.href }); return; }
          return orig.call(this);
        };
      })()`);

      // 塞一张图进中心那格 → 走「图片段 → 导出这一格的图」
      const seeded = await page.evaluate(`(async () => {
        const before = [...document.querySelectorAll('#canvas svg image[data-slot]')].map((e) => e.dataset.slot);
        const c = document.createElement('canvas');
        c.width = 900; c.height = 1200;
        const g = c.getContext('2d');
        g.fillStyle = '#2f6bff'; g.fillRect(0, 0, 900, 1200);
        g.fillStyle = '#fff'; g.beginPath(); g.arc(450, 500, 220, 0, 7); g.fill();
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
        const canvas = document.querySelector('#canvas');
        const r = canvas.getBoundingClientRect();
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'base.jpg', { type: 'image/jpeg' }));
        canvas.dispatchEvent(new DragEvent('drop', {
          dataTransfer: dt, bubbles: true, cancelable: true,
          clientX: r.left + r.width * 0.5, clientY: r.top + r.height * 0.5,
        }));
        await new Promise((res) => setTimeout(res, 1400));
        const after = [...document.querySelectorAll('#canvas svg image[data-slot]')].map((e) => e.dataset.slot);
        return { fresh: after.filter((s) => !before.includes(s))[0] || null };
      })()`);
      check('图落进一格', !!seeded.fresh, seeded.fresh || '没有');

      // ① 图片段「导出这一格的图」
      await page.evaluate("document.querySelector('#btnExportSlot')?.click()");
      await sleep(700);
      const dl1 = await page.evaluate(`(async () => {
        const d = window.__dl[window.__dl.length - 1];
        if (!d) return { err: '没有触发下载' };
        const b = await (await fetch(d.href)).blob();
        return { name: d.name, bytes: b.size, type: b.type };
      })()`);
      check('「导出这一格的图」给出了文件', !dl1.err && dl1.bytes > 1000,
        dl1.err ? dl1.err : `${dl1.name} · ${Math.round(dl1.bytes / 1024)}KB · ${dl1.type}`);

      // ② 进画布 → 绘制页「导出」
      await page.evaluate("document.querySelector('#btnPaintTop').click()");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '绘制页打开', timeout: 30000 });
      await sleep(1500);
      const before = await page.evaluate('window.__dl.length');
      await page.evaluate("document.querySelector('#paintExport').click()");
      await page.waitFor(`window.__dl.length > ${before}`, { label: '绘制页导出', timeout: 20000 });
      const dl2 = await page.evaluate(`(async () => {
        const d = window.__dl[window.__dl.length - 1];
        const b = await (await fetch(d.href)).blob();
        const bmp = await createImageBitmap(b);
        return { name: d.name, bytes: b.size, w: bmp.width, h: bmp.height };
      })()`);
      check('绘制页「导出」按格子形状给了 PNG', /-绘制\.png$/.test(dl2.name) && dl2.bytes > 1000,
        `${dl2.name} · ${dl2.w}×${dl2.h}`);
      await shot('paint-export');

      // ③ 完成 → 草稿保存（刷新后还在，且能再次进画布编辑）
      await page.evaluate('window.__pfPaint.finish()');
      await page.waitFor("document.querySelector('#paintSheet')?.hidden !== false", { label: '关闭', timeout: 20000 });
      // 等草稿真正落盘（用应用暴露的 __pfSaveBusy，别用固定 sleep：慢机器上会抖）
      await page.waitFor("window.__pfSaveBusy !== true", { label: '等草稿落盘', timeout: 30000 });
      await sleep(300);
      await page.goto('/?perf=1&tpl=ref-4band-2col');   // 注意：不带 fresh=1，要恢复草稿
      await page.ready();
      await page.waitFor("document.querySelectorAll('#canvas svg image[data-slot]').length >= 1", { label: '草稿里的图回来', timeout: 30000 });
      const persisted = await page.evaluate(`(async () => {
        const el = document.querySelector('#canvas svg image[data-slot="${seeded.fresh}"]');
        if (!el) return { err: '这一格没回来' };
        const b = await (await fetch(el.getAttribute('href'))).blob();
        const bmp = await createImageBitmap(b);
        return { bytes: b.size, w: bmp.width, h: bmp.height };
      })()`);
      check('画完的草稿刷新后还在（IndexedDB 保存）', !persisted.err && persisted.bytes > 1000,
        persisted.err || `${persisted.w}×${persisted.h} · ${Math.round(persisted.bytes / 1024)}KB`);

      // ④ 保存下来的图能再次进画布编辑（AI 图 / 照片 / 画完的图都走同一条路）
      await page.evaluate("window.__pfPaint.open(document.querySelector('#canvas svg image[data-slot]').dataset.slot)");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '再次编辑', timeout: 30000 });
      await sleep(1200);
      const reedit = await page.evaluate(`(async () => {
        const f = document.querySelector('.paint-frame');
        const w = f.contentWindow;
        const layers = w.__pfKlecks?.embed?.klApp?.klCanvas?.getLayers?.()?.length
          ?? w.__pfKlecks?.embed?.klApp?.klCanvas?.layers?.length ?? null;
        return { layers, engine: window.__pfPaint.info().engine };
      })()`);
      check('保存的图能作为底稿再次进画布', reedit.engine === 'klecks' && (reedit.layers === null || reedit.layers >= 1),
        `图层数 ${reedit.layers}`);
      await page.evaluate('window.__pfPaint.close()');
    },
  },

  {
    name: 'panel-manager',
    title: '⑪ 面板管理：显示/隐藏/排序 + AI 总开关（两个版本各自记忆）',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      const state = `(() => {
        const panels = [...document.querySelectorAll('.rail.left [data-panel]')]
          .map((el) => ({ id: el.dataset.panel, hidden: !!el.hidden }));
        return {
          panels,
          ai: document.body.dataset.ai || '',
          aiCard: (() => { const el = document.querySelector('[data-panel="ai"]'); return el ? !el.hidden : null; })(),
          perSlotAi: (() => { const el = document.querySelector('.ai-gen'); return el ? getComputedStyle(el).display !== 'none' : null; })(),
          sheetOpen: !!document.querySelector('#panelSheet')?.open,
        };
      })()`;
      const openSheet = `(() => { document.querySelector('#btnPanels').click(); })()`;

      // ---- AI 版：默认全显示、AI 打开；能隐藏并记住 ----
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      await page.evaluate("localStorage.removeItem('pf.layout.v2')");
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      const d1 = await page.evaluate(state);
      check('AI 版默认：五块面板全显示 + AI 打开',
        d1.panels.every((p) => !p.hidden) && d1.ai === 'on' && d1.perSlotAi === true,
        `ai=${d1.ai} / 每格AI=${d1.perSlotAi}`);

      await page.evaluate(openSheet);
      await sleep(250);
      const sheet = await page.evaluate(state);
      // 面板数量跟着左栏实际卡片走（后来加了「全自动」「风格跟随」，写死 5 会误报）
      const panelRowCount = await page.evaluate("document.querySelectorAll('#panelList .panel-row').length");
      const panelCardCount = await page.evaluate("document.querySelectorAll('.rail.left [data-panel]').length");
      check('「面板管理」能打开，且把左栏每块都列出来',
        sheet.sheetOpen && panelRowCount === panelCardCount && panelRowCount >= 5,
        `${panelRowCount} 行 / ${panelCardCount} 块`);
      await shot('panels-sheet');

      await page.evaluate(`(() => {
        const row = [...document.querySelectorAll('#panelList .panel-row')].find((r) => r.dataset.id === 'chars');
        row.querySelector('[data-act="toggle"]').click();
      })()`);
      await sleep(250);
      const hidden = await page.evaluate(state);
      check('隐藏「角色参考图」后它就不见了', hidden.panels.find((p) => p.id === 'chars').hidden === true);

      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      const afterReload = await page.evaluate(state);
      check('刷新后仍然记得（隐藏状态持久化）', afterReload.panels.find((p) => p.id === 'chars').hidden === true);

      await page.evaluate(openSheet);
      await sleep(200);
      await page.evaluate("document.querySelector('#btnPanelReset').click()");
      await sleep(250);
      const reset = await page.evaluate(state);
      check('「恢复默认」把它们还原', reset.panels.every((p) => !p.hidden));

      // ---- 画师版：AI 默认收起；用户想用可以自己加回来 ----
      await page.goto('/?fresh=1&mode=artist&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      const d2 = await page.evaluate(state);
      check('画师版默认：AI 面板收起、每格 AI 也收起', d2.aiCard === false && d2.ai === 'off' && d2.perSlotAi === false,
        `AI面板=${d2.aiCard} / ai=${d2.ai} / 每格AI=${d2.perSlotAi}`);

      await page.evaluate(openSheet);
      await sleep(200);
      await page.evaluate("document.querySelector('#chkAi').click()");
      await sleep(250);
      const aiOn = await page.evaluate(state);
      check('用户打开「启用 AI 功能」后，每格 AI 立刻回来', aiOn.ai === 'on' && aiOn.perSlotAi === true, `ai=${aiOn.ai}`);

      await page.evaluate(`(() => {
        const row = [...document.querySelectorAll('#panelList .panel-row')].find((r) => r.dataset.id === 'ai');
        row.querySelector('[data-act="toggle"]').click();
      })()`);
      await sleep(250);
      const aiPanel = await page.evaluate(state);
      check('也能把 AI 面板自己加回左栏', aiPanel.aiCard === true);

      // 画师版的布局和 AI 版是两套，互不影响
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      const backMain = await page.evaluate(state);
      check('两套布局互不干扰（回到 AI 版仍是 AI 开）', backMain.ai === 'on');
      await shot('panels-artist');
    },
  },

  {
    name: 'library-facets',
    title: '⑫ 模板库标签筛选 + 剧情卡两个选择（规则 / AI）',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      await page.goto('/?fresh=1&tpl=ref-4band-2col');
      await page.ready();

      // 剧情卡：规则 + AI 两个选择要并排出现（AI 开着时）
      const both = await page.evaluate(`({
        rule: !!document.querySelector('#btnMatch')?.offsetParent,
        ai: !!document.querySelector('#btnMatchAi')?.offsetParent,
        aiSwitch: document.body.dataset.ai,
      })`);
      check('剧情卡里两个选择都在（规则 + 让 AI 排戏）', both.rule && both.ai && both.aiSwitch === 'on',
        `ai=${both.aiSwitch}`);

      // 展开模板库
      await page.evaluate(`(() => {
        const card = document.querySelector('.card.browse');
        if (card?.classList.contains('collapsed')) card.querySelector('.card-head')?.click();
      })()`);
      await sleep(700);
      const bar = await page.evaluate(`({
        rows: [...document.querySelectorAll('#facetBar .frow .flabel')].map((x) => x.textContent),
        chips: document.querySelectorAll('#facetBar .fchip').length,
        cardTags: document.querySelectorAll('.tpl .ttag').length,
      })`);
      check('五行筛选（格数/题材/画幅/标签/来源）都在', bar.rows.length === 5 && bar.rows.includes('来源') && bar.chips > 20,
        `${bar.rows.join('/')} · ${bar.chips} 个 chip`);
      check('每张模板卡带可点标签', bar.cardTags > 50, `${bar.cardTags} 个标签`);
      await shot('facets-bar');

      // 几千套：先排一批，「再显示」/ 滚到底接着排
      const lib = await page.evaluate(`({
        stat: document.querySelector('#statTpl')?.textContent || '',
        total: parseInt(document.querySelector('#listCount')?.textContent || '0', 10),
        cards: document.querySelectorAll('#tplGrid .tpl').length,
        more: document.querySelector('#tplGrid .tpl-more')?.textContent || '',
      })`);
      check('模板库几千套（日 / 中 / 韩 / 通各 1000+），先只排 48 张卡', lib.total >= 4000 && lib.cards === 48 && /再显示 48 套/.test(lib.more),
        `${lib.stat} · ${lib.cards} 张 · ${lib.more}`);
      await page.evaluate("document.querySelector('#tplGrid .tpl-more').click()");
      await sleep(400);
      const more2 = await page.evaluate("document.querySelectorAll('#tplGrid .tpl').length");
      check('点「再显示」接着排下一批', more2 === 96, `${more2} 张`);

      // 点「4格」：数量和 chip 上写的一致，排出来的全是四格
      const chip4 = await page.evaluate(`(() => {
        const c = [...document.querySelectorAll('#facetBar .fchip')].find((x) => x.dataset.facet === 'panels' && x.dataset.val === '4');
        const n = parseInt(c.querySelector('i')?.textContent || c.textContent.replace(/^4格/, ''), 10);
        c.click();
        return n;
      })()`);
      await sleep(500);
      const four = await page.evaluate(`({
        count: (document.querySelector('#listCount')?.textContent || '').trim(),
        allFour: [...document.querySelectorAll('#tplGrid .tpl .mt span:first-child')].every((s) => s.textContent === '4格'),
        n: document.querySelectorAll('#tplGrid .tpl').length,
        clear: !!document.querySelector('#facetClear'),
      })`);
      check('点「4格」只剩四格模板（数量对得上 chip）', four.allFour && parseInt(four.count, 10) === chip4 && four.n === Math.min(48, chip4),
        `${four.count} / chip ${chip4} / 排出 ${four.n} 张`);
      check('有「清除筛选」', four.clear);

      // 点卡片上的标签（题材）也能筛选
      await page.evaluate(`(() => {
        const tag = [...document.querySelectorAll('.tpl:not([hidden]) .ttag')].find((x) => x.dataset.facet === 'intent');
        tag.click();
      })()`);
      await sleep(500);
      const byTag = await page.evaluate(`({
        count: (document.querySelector('#listCount')?.textContent || '').trim(),
        on: !!document.querySelector('#facetBar .fchip.on'),
      })`);
      check('点卡片标签能筛选（且过滤条高亮）', byTag.on && byTag.count !== four.count, `${four.count} → ${byTag.count}`);

      // 来源：只看精选（手做的 138 套）
      await page.evaluate("document.querySelector('#facetClear')?.click()");
      await sleep(300);
      await page.evaluate(`[...document.querySelectorAll('#facetBar .fchip')].find((x) => x.dataset.facet === 'pick' && x.dataset.val === 'curated')?.click()`);
      await sleep(400);
      const pick = await page.evaluate(`({
        count: parseInt(document.querySelector('#listCount')?.textContent || '0', 10),
        allPick: [...document.querySelectorAll('#tplGrid .tpl')].every((c) => c.querySelector('.pick')),
      })`);
      check('「来源：精选」只剩手做的 138 套，卡片都带「精选」', pick.count === 138 && pick.allPick, `${pick.count} 套`);

      // 打开一套生成的模板：画布正常、名字带编号
      await page.evaluate("document.querySelector('#facetClear')?.click()");
      await sleep(300);
      await page.evaluate(`[...document.querySelectorAll('#facetBar .fchip')].find((x) => x.dataset.facet === 'pick' && x.dataset.val === 'generated')?.click()`);
      await sleep(400);
      await page.evaluate("document.querySelector('#tplGrid .tpl')?.click()");
      await sleep(700);
      const gen = await page.evaluate(`({
        name: document.querySelector('#tplName')?.textContent || '',
        slots: document.querySelectorAll('#canvas [data-slot]').length || document.querySelectorAll('#canvas svg path, #canvas svg polygon').length,
      })`);
      check('打开一套扩展模板：画布出来、名字带编号', /#\d+/.test(gen.name) && gen.slots > 0, `${gen.name} · ${gen.slots}`);

      // 清除 + 用搜索框搜「战斗」（中文戏路名要能命中）
      await page.evaluate("document.querySelector('#facetClear')?.click()");
      await sleep(400);
      await page.evaluate(`(() => {
        const s = document.querySelector('#search');
        s.value = '战斗';
        s.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await sleep(600);
      const searched = await page.evaluate("(document.querySelector('#listCount')?.textContent || '').trim()");
      check('搜索框能搜中文戏路（战斗）', /^[1-9]\d* 套/.test(searched) && parseInt(searched, 10) < lib.total, `${searched} / ${lib.total}`);
      await shot('facets-search');
    },
  },

  {
    name: 'ui-skin',
    title: '⑬ 风格：液态玻璃（经典默认不受影响 · 旧偏好自动迁移 · 预览链接不改偏好）',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      const clearLook = "['pf.style','pf.ui.v1','pf.skin','pf.accent','pf.theme'].forEach((k) => localStorage.removeItem(k))";
      await page.goto('/?fresh=1&tpl=ref-4band-2col');
      await page.evaluate(clearLook);
      await page.goto('/?fresh=1&tpl=ref-4band-2col');
      await page.ready();
      const look = `({
        style: document.documentElement.dataset.style || '',
        label: document.querySelector('#styleName')?.textContent || '',
        rxl: getComputedStyle(document.documentElement).getPropertyValue('--r-xl').trim(),
        blur: getComputedStyle(document.documentElement).getPropertyValue('--blur').trim(),
        btnR: getComputedStyle(document.querySelector('.btn')).borderRadius,
        segR: getComputedStyle(document.querySelector('.seg')).borderRadius,
        bodyGrad: getComputedStyle(document.body).backgroundImage.slice(0, 24),
        saved: localStorage.getItem('pf.style'),
      })`;
      const classic = await page.evaluate(look);
      check('默认是经典（没有 data-style）', classic.style === '' && classic.rxl === '20px',
        `--r-xl=${classic.rxl} / 按钮圆角=${classic.btnR}`);

      // 外观面板里点「液态玻璃」
      await page.evaluate("document.querySelector('#uiStyleSeg [data-style=\"glass\"]').click()");
      await sleep(700);
      const glass = await page.evaluate(look);
      check('切到液态玻璃：data-style + 令牌换了', glass.style === 'glass' && glass.rxl === '28px' && /blur\(32px\)/.test(glass.blur),
        `--r-xl ${classic.rxl} → ${glass.rxl}`);
      check('外观面板显示当前风格名', glass.label === '液态玻璃', glass.label);
      check('控件胶囊化', glass.btnR === '999px' && glass.segR === '999px', `按钮 ${glass.btnR} / 分段 ${glass.segR}`);
      check('背景有环境色渐变（玻璃才透得出来）', glass.bodyGrad.includes('radial-gradient'), glass.bodyGrad);
      check('记住了', glass.saved === 'glass', glass.saved || '(无)');
      await page.evaluate("document.querySelector('#modeSeg [data-mode=\"light\"]').click()");
      await sleep(900);
      await shot('style-glass-light');

      // 刷新后仍是液态玻璃（启动脚本在样式表加载前就写好 data-style，不闪经典）
      await page.goto('/?fresh=1&tpl=ref-4band-2col');
      await page.ready();
      const persisted = await page.evaluate("document.documentElement.dataset.style || ''");
      check('刷新后风格记忆生效', persisted === 'glass', persisted || '(无)');

      await page.evaluate("document.querySelector('#uiStyleSeg [data-style=\"classic\"]').click()");
      await sleep(600);
      const back = await page.evaluate(look);
      check('切回经典能干净恢复', back.style === '' && back.rxl === '20px' && back.saved === null, `--r-xl=${back.rxl}`);

      // 分享预览链接：?style=glass 直接预览，但不改你记住的风格
      await page.goto('/?fresh=1&tpl=ref-4band-2col&style=glass');
      await page.ready();
      const viaUrl = await page.evaluate(look);
      check('?style=glass 链接可直接预览', viaUrl.style === 'glass', viaUrl.style || '(无)');
      check('预览链接不会改掉记住的风格', viaUrl.saved === null, viaUrl.saved || '(未写入)');
      await page.goto('/?fresh=1&tpl=ref-4band-2col&ui=ios26');
      await page.ready();
      const legacyUrl = await page.evaluate("document.documentElement.dataset.style || ''");
      check('旧的 ?ui=ios26 链接仍然能预览', legacyUrl === 'glass', legacyUrl || '(无)');

      // 旧版偏好迁移：pf.ui.v1=ios26 → 液态玻璃；pf.skin=cute → 灵动可爱（皮肤优先）
      await page.evaluate("localStorage.setItem('pf.ui.v1','ios26')");
      await page.goto('/?fresh=1&tpl=ref-4band-2col');
      await page.ready();
      const mig1 = await page.evaluate("({ style: document.documentElement.dataset.style || '', saved: localStorage.getItem('pf.style'), old: localStorage.getItem('pf.ui.v1') })");
      check('旧「液态玻璃」偏好迁移过来', mig1.style === 'glass' && mig1.saved === 'glass' && mig1.old === null, JSON.stringify(mig1));
      await page.evaluate("localStorage.removeItem('pf.style'); localStorage.setItem('pf.skin','cute'); localStorage.setItem('pf.ui.v1','ios26')");
      await page.goto('/?fresh=1&tpl=ref-4band-2col');
      await page.ready();
      const mig2 = await page.evaluate("({ style: document.documentElement.dataset.style || '', saved: localStorage.getItem('pf.style'), skin: localStorage.getItem('pf.skin') })");
      check('旧「皮肤」偏好迁移过来（两个都有时皮肤优先）', mig2.style === 'cute' && mig2.saved === 'cute' && mig2.skin === null, JSON.stringify(mig2));
      await page.evaluate(clearLook);
    },
  },

  {
    name: 'i18n',
    title: '⑭ 语言切换：English / 日本語 / Bahasa Indonesia（印尼语收在「其他语言」里，术语表也翻）',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.evaluate("localStorage.removeItem('pf.lang.v1')");
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();

      const sample = `(() => {
        const t = (sel) => (document.querySelector(sel)?.textContent || '').replace(/\\s+/g, ' ').trim();
        return {
          lang: document.documentElement.lang,
          btn: t('#btnLang'),
          title: document.title,
          match: t('#btnMatch'),
          tab: t('#tabs button'),
          name: t('#langName'),
          count: t('#listCount'),
          chips: [...document.querySelectorAll('#facetBar .fchip')].slice(0, 3).map((x) => x.textContent.replace(/\\d+/g, '').trim()),
          cardMeta: t('.tpl .mt'),
        };
      })()`;

      const zh = await page.evaluate(sample);
      check('默认中文 + 语言按钮显示「中文」', zh.lang === 'zh-CN' && zh.btn === '中文', `${zh.lang} / ${zh.btn}`);

      // English
      await page.evaluate(`document.querySelector('#langSeg button[data-lang="en"]').click()`);
      await sleep(1100);
      const en = await page.evaluate(sample);
      check('English：按钮 / 标题 / 主行动都翻了',
        en.btn === 'English' && /Match by rules/.test(en.match) && /storyboard/i.test(en.title),
        `${en.btn} · ${en.match}`);
      check('English：术语表也翻了（格数 / 戏路）',
        /panel/i.test(en.cardMeta) && en.chips.some((c) => /panel|Dialogue/i.test(c)),
        `卡片「${en.cardMeta}」· chip「${en.chips.join('/')}」`);
      await shot('i18n-en');

      // 日本語（和中文、English 并列直接可选）
      await page.evaluate(`document.querySelector('#langSeg button[data-lang="ja"]').click()`);
      await sleep(1100);
      const ja = await page.evaluate(sample);
      check('日本語：按钮 / 标题 / 主行动都翻了',
        ja.btn === '日本語' && ja.lang === 'ja' && /ルールでマッチ/.test(ja.match) && /コマ割り/.test(ja.title),
        `${ja.btn} · ${ja.match} · ${ja.title}`);
      check('日本語：术语表也翻了（コマ / ジャンル）',
        /コマ/.test(ja.cardMeta) && ja.chips.some((c) => /コマ|会話/.test(c)),
        `卡片「${ja.cardMeta}」· chip「${ja.chips.join('/')}」`);
      await shot('i18n-ja');

      // 印尼语：不在第一排，收在「其他语言」里
      const where = await page.evaluate(`({
        inSeg: !!document.querySelector('#langSeg [data-lang="id"]'),
        inMore: !!document.querySelector('#langMore [data-lang="id"]'),
        moreLabel: (document.querySelector('#langMore summary')?.textContent || '').trim(),
      })`);
      check('印尼语收在「其他语言」里（第一排只有 中文 / English / 日本語）', !where.inSeg && where.inMore && /その他の言語/.test(where.moreLabel), JSON.stringify(where));
      await page.evaluate(`(() => { const d = document.querySelector('#langMore'); d.open = true; d.querySelector('[data-lang="id"]').click(); })()`);
      await sleep(1100);
      const id = await page.evaluate(sample);
      check('Bahasa Indonesia：按钮 / 主行动翻了',
        id.btn === 'Bahasa Indonesia' && /Cocokkan/.test(id.match), `${id.btn} · ${id.match}`);
      check('Bahasa Indonesia：术语表也翻了',
        /panel/i.test(id.cardMeta) && id.chips.some((c) => /panel|Dialog/i.test(c)),
        `卡片「${id.cardMeta}」· chip「${id.chips.join('/')}」`);
      await shot('i18n-id');

      // 记忆 + 链接参数 + 切回中文干净恢复
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      const persisted = await page.evaluate("localStorage.getItem('pf.lang.v1')");
      check('语言记住了', persisted === 'id', String(persisted));

      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1&lang=en');
      await page.ready();
      // 英文界面下：格子标签底框必须包住文字；切视图不应先闪中文
      const enLabels = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const fits = [...document.querySelectorAll('#canvas svg .slot-label')].slice(0, 8).map((g) => {
          const tx = g.querySelector('.slot-label-tx');
          const bg = g.querySelector('.slot-label-bg');
          const tw = tx && tx.getComputedTextLength ? tx.getComputedTextLength() : 0;
          const bw = bg ? Number(bg.getAttribute('width')) : 0;
          const pad = bg ? Number(bg.dataset.pad || 0) : 0;
          return { text: (tx && tx.textContent || '').slice(0, 16), ok: bw >= tw + pad * 2 - 1.5 };
        });
        const zhCount = () => [...document.querySelectorAll('#canvas svg .slot-label-tx')]
          .filter((t) => /[\\u4e00-\\u9fa5]/.test(t.textContent || '')).length;
        const b = document.querySelector('#tabbar button[data-view="output"]');
        if (b) b.click();
        await wait(60);
        return { fits, flashZh: zhCount() };
      })()`);
      const viaUrl = await page.evaluate("document.documentElement.lang");
      check('?lang=en 链接可直接分享', viaUrl === 'en', viaUrl);
      check('英文标签的底框包住文字（不再被边框穿过）',
        enLabels.fits.length > 0 && enLabels.fits.every((l) => l.ok) === true,
        enLabels.fits.map((l) => l.text + (l.ok ? '✓' : '✗')).join(' / '));
      check('切视图时不再先闪中文（同步翻译）', enLabels.flashZh === 0, String(enLabels.flashZh));

      await page.evaluate(`document.querySelector('#langSeg button[data-lang="zh"]').click()`);
      await sleep(1000);
      const back = await page.evaluate(sample);
      check('切回中文能干净恢复', back.lang === 'zh-CN' && /按规则匹配/.test(back.match) && back.btn === '中文',
        `${back.lang} · ${back.match}`);
    },
  },

  {
    name: 'i18n-coverage',
    title: '⑭b 英文 / 日文 / 印尼语界面里没有漏翻的中文（含确认框、Key 管理、快捷键、全自动、导出、画师版绘制页、纯粹版）',
    async run(page, shot, { check }) {
      await page.viewport(1440, 900);
      for (const lang of ['en', 'ja', 'id']) {
        await page.goto(`/?fresh=1&tpl=jp-shonen-3tier&slot=p1&lang=${lang}&keys=1`);
        await page.ready();
        await sleep(500);
        // 打开收集（翻译引擎把翻不了的原文记进 __pfI18nMiss），再切一次语言让整页重新过一遍
        const relang = `(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          document.querySelector('#langSeg [data-lang="zh"]').click();
          await wait(250);
          const more = document.querySelector('#langMore');
          if (more) more.open = true;
          document.querySelector('#appearancePop [data-lang="${lang}"]').click();
          await wait(700);
        })()`;
        await page.evaluate(`window.__pfI18nMiss = new Set(); window.__pfAutoConfirm = false;`);
        await page.evaluate(relang);
        // 把常用的弹窗 / 面板都打开一遍
        await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const click = (sel) => document.querySelector(sel)?.click();
          document.querySelector('#keySheet')?.close?.();
          await wait(200);
          click('#btnShortcuts'); await wait(350);
          document.querySelector('dialog[open]')?.close?.(); await wait(200);
          click('#btnLang'); await wait(350); document.body.click(); await wait(200);
          for (const t of ['script', 'export', 'slot']) { click('#tabs [data-tab="' + t + '"]'); await wait(300); }
          click('#btnResetDraft'); await wait(450);
          click('#askSheet [data-close="cancel"]'); await wait(300);
          click('#autoSeg [data-auto="full"]'); await wait(400);
          click('#btnAutoEstimate'); await wait(300);
          const box = document.querySelector('#autoText');
          if (box) { box.value = '第一章。'.repeat(400); box.dispatchEvent(new Event('input', { bubbles: true })); }
          click('#btnAutoEstimate'); await wait(400);
          click('#autoSeg [data-auto="off"]'); await wait(300);
        })()`);
        await page.evaluate(relang);
        const res = await page.evaluate(`(() => {
          const lang = ${JSON.stringify(lang)};
          const WORD = /[\\u3040-\\u30ff\\u3400-\\u9fff]/;
          const out = new Set(window.__pfI18nMiss || []);
          if (lang !== 'ja') {
            const skip = (el) => !el || !!el.closest('textarea, pre, code, script, style, [translate="no"], .notranslate');
            const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            while (w.nextNode()) {
              const t = (w.currentNode.nodeValue || '').trim();
              if (t && WORD.test(t) && !skip(w.currentNode.parentElement)) out.add(t);
            }
            for (const el of document.querySelectorAll('[title],[placeholder],[aria-label]')) {
              if (skip(el)) continue;
              for (const a of ['title', 'placeholder', 'aria-label']) {
                const v = (el.getAttribute(a) || '').trim();
                if (v && WORD.test(v)) out.add(v);
              }
            }
          }
          // 测试自己塞进去的原文（第一章……）不算界面文字
          return [...out].filter((t) => !/第一章/.test(t));
        })()`);
        await shot('i18n-coverage-' + lang);
        check(`${lang}：界面上没有漏翻的中文`, res.length === 0, res.length ? res.slice(0, 8).join(' / ') : '0 条');
      }

      // 画师版（painter.html 同一份代码 + PF_PAINTER）：绘制页、Klecks 也要跟着语言走
      await page.goto('/?fresh=1&mode=artist&tpl=ref-4band-2col&slot=p1&lang=en');
      await page.ready();
      await sleep(400);
      await page.evaluate(`window.__pfI18nMiss = new Set(); window.__pfI18nLang = 'en';`);
      await page.evaluate(`(async () => { const w = (ms) => new Promise((r) => setTimeout(r, ms));
        document.querySelector('#langSeg [data-lang="zh"]').click(); await w(250);
        document.querySelector('#langSeg [data-lang="en"]').click(); await w(700);
        document.querySelector('#btnPaintTop, #btnPaint').click(); })()`);
      await page.waitFor("!!document.querySelector('iframe')?.contentWindow?.__pfKlecks", { label: '画师版英文界面打开绘制', timeout: 30000 });
      await sleep(600);
      const painter = await page.evaluate(`(() => {
        const WORD = /[\\u3040-\\u30ff\\u3400-\\u9fff]/;
        const out = new Set(window.__pfI18nMiss);
        const skip = (el) => !el || !!el.closest('textarea, pre, code, script, style, [translate="no"]');
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (w.nextNode()) { const t = w.currentNode.nodeValue.trim(); if (t && WORD.test(t) && !skip(w.currentNode.parentElement)) out.add(t); }
        const doc = document.querySelector('iframe').contentDocument;
        return { miss: [...out], title: document.title, klecks: doc.documentElement.lang, sample: (doc.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 60) };
      })()`);
      check('画师版英文：标题、绘制页都翻了，Klecks 也是英文', painter.miss.length === 0 && /for artists/.test(painter.title) && painter.klecks === 'en',
        painter.miss.length ? painter.miss.slice(0, 6).join(' / ') : `${painter.title} · Klecks「${painter.sample}」`);
      await shot('i18n-coverage-painter-en');

      // 纯粹版（日文）：纯粹版自己的说明、分镜表、帮助也要翻
      await page.goto('/?fresh=1&mode=pure&tpl=ref-4band-2col&slot=p1&lang=ja');
      await page.ready();
      await sleep(400);
      await page.evaluate(`window.__pfI18nMiss = new Set(); window.__pfI18nLang = 'ja';`);
      await page.evaluate(`(async () => { const w = (ms) => new Promise((r) => setTimeout(r, ms));
        document.querySelector('#langSeg [data-lang="zh"]').click(); await w(250);
        document.querySelector('#langSeg [data-lang="ja"]').click(); await w(700);
        const help = document.querySelector('details.help'); if (help) help.open = true;
        document.querySelector('#tabs [data-tab="script"]')?.click(); await w(400);
        document.querySelector('#tabs [data-tab="slot"]')?.click(); await w(300); })()`);
      const pure = await page.evaluate(`({ miss: [...window.__pfI18nMiss], title: document.title,
        help: [...document.querySelectorAll('details.help li')].filter((li) => li.getClientRects().length).map((li) => li.textContent.trim()).slice(-2) })`);
      check('纯粹版日文：标题、帮助、分镜表都翻了', pure.miss.length === 0 && /ピュア版/.test(pure.title) && pure.help.some((t) => /ピュア版/.test(t)),
        pure.miss.length ? pure.miss.slice(0, 6).join(' / ') : `${pure.title} · ${pure.help.join(' / ').slice(0, 80)}`);
      await page.evaluate("localStorage.removeItem('pf.lang.v1')");
    },
  },

  {
    name: 'page-size',
    title: '⑮ 页面画幅 / 导出尺寸（几何重排，不是只改导出）',
    async run(page, shot, { check }) {
      await page.viewport(1200, 900);
      await page.goto('/?fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      // 打开导出面板
      await page.evaluate(`(() => {
        const t = [...document.querySelectorAll('#tabs button')].find((b) => /导出|Export/.test(b.textContent));
        t?.click();
      })()`);
      await sleep(400);

      const state = `(() => {
        const g = window.__pfSize();
        const vb = (document.querySelector('#canvas svg')?.getAttribute('viewBox') || '').split(/\\s+/).map(Number);
        const kv = (document.querySelector('#pageSizeKv')?.textContent || '').replace(/\\s+/g, ' ').trim();
        // 每个格子的 bbox 都要落在页面里（重排不能把格子推出去）
        const inside = g.slots.every((s) => s.x >= -1 && s.y >= -1
          && s.x + s.w <= g.w + 1 && s.y + s.h <= g.h + 1);
        return { w: g.w, h: g.h, mode: g.mode, custom: g.custom, vb: [vb[2], vb[3]],
          kv, slots: g.slots.length, inside };
      })()`;

      const a4 = await page.evaluate(state);
      check('模板原样：A4 1000×1414', Math.abs(a4.w - 1000) < 2 && Math.abs(a4.h - 1414) < 2, `${a4.w}×${a4.h}`);

      // 换成 9:16
      await page.evaluate(`(() => {
        const s = document.querySelector('#pageRatio');
        s.value = 'strip';
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(900);
      const strip = await page.evaluate(state);
      check('改成 9:16：页面真的变高', strip.h > a4.h && Math.abs(strip.w - 1000) < 2, `${strip.w}×${strip.h}`);
      check('格子全部落在页面内（重排不越界）', strip.inside && strip.slots === a4.slots, `${strip.slots} 格`);
      check('导出尺寸跟着画幅走', /1600 × 2845|1600 × 2844/.test(strip.kv), strip.kv.slice(0, 80));

      // 自定义方形 + 等比留白
      await page.evaluate(`(() => {
        const s = document.querySelector('#pageRatio');
        s.value = 'custom';
        s.dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('#pageW').value = '1200';
        document.querySelector('#pageH').value = '1200';
        document.querySelector('#chkFitPage').checked = true;
        document.querySelector('#btnApplySize').click();
      })()`);
      await sleep(900);
      const square = await page.evaluate(state);
      check('自定义 1200×1200 + 等比留白：格子仍在页面内', square.w === 1200 && square.h === 1200 && square.inside,
        `${square.w}×${square.h}`);
      check('留白模式写进了状态', /等比留白/.test(square.kv), square.kv.slice(0, 90));
      await shot('page-size-square');

      // 反复改不叠误差：回到 A4 预设应与原模板一致
      await page.evaluate(`(() => {
        const s = document.querySelector('#pageRatio');
        s.value = 'a4';
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(900);
      const backA4 = await page.evaluate(state);
      check('再次切 A4：尺寸回到 1:1.41（推导不叠误差）',
        Math.abs(backA4.w / backA4.h - 1 / Math.SQRT2) < 0.01, `${backA4.w}×${backA4.h}`);

      // 恢复模板画幅
      await page.evaluate("document.querySelector('#btnResetSize').click()");
      await sleep(800);
      const reset = await page.evaluate(state);
      check('「恢复模板画幅」回到 1000×1414',
        Math.abs(reset.w - 1000) < 2 && Math.abs(reset.h - 1414) < 2, `${reset.w}×${reset.h}`);

      // 画幅会被记住（改一次 → 落盘 → 刷新还在）
      await page.evaluate(`(() => {
        const s = document.querySelector('#pageRatio');
        s.value = 'strip';
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(500);
      await page.waitFor("window.__pfSaveBusy !== true", { label: '等落盘', timeout: 30000 });
      await page.goto('/?tpl=ref-4band-2col');   // 不带 fresh=1，走草稿恢复
      await page.ready();
      const restored = await page.evaluate(state);
      check('改过的画幅刷新后还在', restored.h > 1700 && Math.abs(restored.w - 1000) < 2, `${restored.w}×${restored.h}`);
    },
  },

  {
    name: 'script-tab',
    title: '⑯ 「分镜表」标签可达 + AI 切原文入口（AI 关掉时收起）',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const probe = `(() => {
        const tab = [...document.querySelectorAll('#tabs button')].find((b) => b.dataset.tab === 'script');
        const body = document.querySelector('#tabScript');
        const vis = (sel) => { const el = document.querySelector(sel); return !!(el && el.offsetParent); };
        return {
          hasTab: !!tab, tabText: (tab?.textContent || '').trim(),
          bodyHidden: body ? body.classList.contains('hidden') : true,
          inlineNone: body ? body.style.display === 'none' : true,
          split: vis('#btnAiSplit'), prompts: vis('#btnAiPrompts'),
          rows: document.querySelectorAll('#scriptList > *').length,
        };
      })()`;

      check('桌面上有「分镜表」标签（以前根本点不到）', (await page.evaluate(probe)).hasTab);
      await page.evaluate(`(() => {
        [...document.querySelectorAll('#tabs button')].find((b) => b.dataset.tab === 'script').click();
      })()`);
      await sleep(600);
      const opened = await page.evaluate(probe);
      check('点开后面板真的显示（不再被 style="display:none" 卡死）',
        opened.bodyHidden === false && opened.inlineNone === false);
      check('「AI 切原文」和「AI 优化提示词」都在', opened.split && opened.prompts,
        `切原文=${opened.split} 优化=${opened.prompts}`);
      check('分镜表有内容（逐格行）', opened.rows > 0, `${opened.rows} 行`);
      await shot('script-tab-open');

      // 画师版：AI 关掉，这两个按钮应当收起，但分镜表本身还能看
      await page.goto('/?fresh=1&mode=artist&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();
      await page.evaluate(`(() => {
        [...document.querySelectorAll('#tabs button')].find((b) => b.dataset.tab === 'script').click();
      })()`);
      await sleep(600);
      const artist = await page.evaluate(probe);
      check('画师版：AI 切原文随 AI 开关收起', artist.split === false && artist.prompts === false,
        `切原文=${artist.split} 优化=${artist.prompts}`);
      check('画师版：分镜表仍可查看', artist.bodyHidden === false && artist.rows > 0, `${artist.rows} 行`);
    },
  },

  {
    name: 'paint-mobile',
    title: '⑰ 手机上的绘制页：画布占满屏宽 + 工具列可达',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      await page.goto('/?perf=1&fresh=1&tpl=ref-4band-2col&slot=p1');
      await page.ready();
      await page.evaluate("document.querySelector('#btnPaintTop').click()");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '绘制页打开', timeout: 30000 });
      await sleep(3200);

      const info = await page.evaluate(`(() => {
        const f = document.querySelector('.paint-frame');
        const d = f.contentDocument, w = f.contentWindow;
        const app = w.__pfKlecks?.embed?.klApp;
        const c = d.querySelector('canvas');
        const r = app?.mobileUi?.controlsEl?.getBoundingClientRect();
        return {
          viewport: d.documentElement.clientWidth,
          canvasW: c?.clientWidth || 0,
          canvasH: c?.clientHeight || 0,
          mobileVisible: !!app?.mobileUi?.isVisible,
          drawerOpen: !!app?.mobileUi?.toolspaceIsOpen,
          columnW: r ? Math.round(r.width) : 0,
          fit: Number(app?.easel?.targetTransform?.scale || 0),
        };
      })()`);
      check('画布占满手机屏宽（不再只剩 159px）', info.canvasW >= info.viewport - 4,
        `${info.canvasW}/${info.viewport} px`);
      check('缩放比例够用（> 0.2，之前只有 0.10）', info.fit > 0.2, info.fit.toFixed(3));
      check('Klecks 手机界面可见 + 工具栏抽屉默认收起',
        info.mobileVisible && info.drawerOpen === false, `工具列 ${info.columnW}px`);
      await shot('paint-mobile');

      // 手机工具列里要有可点的工具（笔刷入口在列里，完整工具栏由 Klecks 自己的折叠钮拉出）
      const tools = await page.evaluate(`(() => {
        const d = document.querySelector('.paint-frame').contentDocument;
        const col = document.querySelector('.paint-frame').contentWindow.__pfKlecks.embed.klApp.mobileUi.controlsEl;
        const btns = col ? [...col.querySelectorAll('button,[role=button],svg')].length : 0;
        const hit = col ? col.getBoundingClientRect() : null;
        return { btns, w: hit ? Math.round(hit.width) : 0, h: hit ? Math.round(hit.height) : 0 };
      })()`);
      check('手机工具列里有可点的工具（不是空白列）', tools.btns >= 4 && tools.w > 20,
        `${tools.btns} 个控件 · ${tools.w}×${tools.h}px`);
      await page.evaluate('window.__pfPaint.close()');
    },
  },

  {
    name: 'paint-paper',
    title: '⑲ 白底 / 透明由用户选（导出像素是真的白 / 真的透明）',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      const px = `(async () => {
        const w = document.querySelector('.paint-frame').contentWindow;
        const bmp = await w.createImageBitmap(await w.__pfKlecksPng());
        const cv = w.document.createElement('canvas');
        cv.width = bmp.width; cv.height = bmp.height;
        const cx = cv.getContext('2d');
        cx.drawImage(bmp, 0, 0);
        const p = cx.getImageData(2, 2, 1, 1).data;
        return [p[0], p[1], p[2], p[3]].join(',');
      })()`;
      const label = `(document.querySelector('#paintPaper')?.textContent || '').trim()`;

      await page.goto('/?perf=1&fresh=1&tpl=jp-triangle-impact&slot=p2');
      await page.evaluate("localStorage.removeItem('pf.paint.paper')");
      await page.goto('/?perf=1&fresh=1&tpl=jp-triangle-impact&slot=p2');
      await page.ready();
      await page.evaluate("document.querySelector('#btnPaintTop').click()");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '绘制页打开', timeout: 30000 });
      await sleep(3200);

      const white = await page.evaluate(px);
      check('默认白底：导出的像素是不透明白', white === '255,255,255,255', white);
      check('按钮显示「白底」', (await page.evaluate(label)) === '白底');
      await shot('paint-paper-white');

      await page.evaluate("document.querySelector('#paintPaper').click()");
      await sleep(1200);
      const alpha = await page.evaluate(px);
      check('切「透明」后导出带透明通道', alpha === '0,0,0,0', alpha);
      check('按钮显示「透明」', (await page.evaluate(label)) === '透明');

      await page.evaluate("document.querySelector('#paintPaper').click()");
      await sleep(1200);
      check('能切回白底', (await page.evaluate(px)) === '255,255,255,255');

      // 选透明 → 关掉重开：偏好要被记住
      await page.evaluate("document.querySelector('#paintPaper').click()");
      await sleep(800);
      await page.evaluate("document.querySelector('#paintCancel').click()");
      await sleep(600);
      await page.evaluate("document.querySelector('#btnPaintTop').click()");
      await page.waitFor("window.__pfPaint.info().engine !== 'none'", { label: '再打开', timeout: 30000 });
      await sleep(3200);
      const reopen = await page.evaluate(px);
      const reopenLabel = await page.evaluate(label);
      check('重开后仍按上次的选择（透明）', reopen === '0,0,0,0' && reopenLabel === '透明',
        `${reopen} · 按钮=${reopenLabel}`);
      await page.evaluate('window.__pfPaint.close()');
    },
  },

  {
    name: 'shell-profile',
    title: '⑳ 原生壳性能档 + 分享出口（Android WebView 预算）',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      await page.goto('/?perf=1&fresh=1&shell=android&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const st = await page.evaluate(`(() => {
        const cs = (sel, p) => { const el = document.querySelector(sel); return el ? getComputedStyle(el)[p] : ''; };
        return {
          shell: document.body.dataset.shell || '',
          blur: cs('.topbar', 'backdropFilter') || cs('.topbar', 'webkitBackdropFilter') || 'none',
          anim: cs('.card', 'animationDuration'),
          willChange: cs('#canvas', 'willChange'),
          shareBtn: !!document.querySelector('#paintShare'),
          hook: typeof window.__pfPullSharedImage,
        };
      })()`);
      check('壳标识生效（body[data-shell=android]）', st.shell === 'android', st.shell || '(无)');
      check('壳里关掉实时模糊（WebView 上最贵的一层）', st.blur === 'none', st.blur || 'none');
      check('壳里动画压到 180ms', /^0\.18s$/.test(st.anim), st.anim);
      check('画布热区提层（will-change: transform）', /transform/.test(st.willChange), st.willChange || 'auto');
      check('绘制页顶栏有「分享」（交给别的 App）', st.shareBtn === true);
      check('接收分享的钩子已装上', st.hook === 'function', st.hook);

      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();
      const web = await page.evaluate(`(() => ({
        shell: document.body.dataset.shell || '',
        blur: (getComputedStyle(document.querySelector('.topbar')).backdropFilter || 'none'),
      }))()`);
      check('浏览器模式不受影响（仍用毛玻璃）',
        web.shell === '' && /blur\(22px\)/.test(web.blur), web.blur);
      await shot('shell-profile');
    },
  },

  {
    name: 'skins',
    title: '㉑ 风格：灵动可爱 / 高级简约 + 强调色在每种风格下都生效 + 版本号',
    async run(page, shot, { check }) {
      await page.viewport(1280, 900);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();
      await page.evaluate("['pf.style','pf.skin','pf.ui.v1','pf.accent'].forEach((k) => localStorage.removeItem(k))");
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const probe = `(() => {
        const root = document.documentElement;
        const g = (n) => getComputedStyle(root).getPropertyValue(n).trim();
        const card = document.querySelector('.card');
        const btn = document.querySelector('#btnTheme');
        const primary = document.querySelector('.btn.primary');
        return {
          style: root.dataset.style || 'classic',
          accent: root.dataset.accent || 'default',
          tint: primary ? getComputedStyle(primary).backgroundColor : '',
          rxl: g('--r-xl'),
          cardRadius: card ? getComputedStyle(card).borderRadius : '',
          btnRadius: (() => { const b = document.querySelector('.btn'); return b ? getComputedStyle(b).borderRadius : ''; })(),
          version: window.__pfVersion ? window.__pfVersion() : '',
          versionText: (document.querySelector('#appVersion') || {}).textContent || '',
          accentName: (document.querySelector('#accentName') || {}).textContent || '',
          btnTheme: !!btn,
        };
      })()`;
      const pick = (style) => page.evaluate(`document.querySelector('#uiStyleSeg [data-style="${style}"]').click()`);
      const accent = (a) => page.evaluate(`document.querySelector('#swatches [data-a="${a}"]').click()`);

      const base = await page.evaluate(probe);
      check('版本号来自 VERSION 文件', /^\d+\.\d+\.\d+$/.test(base.version), base.version);
      check('外观面板底部显示版本', /v\d+\.\d+\.\d+/.test(base.versionText), base.versionText);
      check('强调色默认「跟随风格」', base.accent === 'default' && base.accentName === '跟随风格', base.accentName);

      // 灵动可爱
      await pick('cute');
      await sleep(700);
      const cute = await page.evaluate(probe);
      check('切到灵动可爱（data-style=cute）', cute.style === 'cute', cute.style);
      check('灵动可爱用自己的主色（莓红，不是经典蓝）', cute.tint !== base.tint, `${base.tint} → ${cute.tint}`);
      check('灵动可爱圆角更胖（26px）', cute.rxl === '26px' && cute.cardRadius === '26px', `${cute.rxl}/${cute.cardRadius}`);
      check('灵动可爱按钮是药丸形', /999|1e\+0|1000/.test(cute.btnRadius) || parseFloat(cute.btnRadius) > 100, cute.btnRadius);
      await shot('style-cute');

      // 以前的 bug：皮肤把主色写死了，在可爱 / 简约下点强调色没反应
      await accent('teal');
      await sleep(600);
      const cuteTeal = await page.evaluate(probe);
      check('灵动可爱下点强调色真的生效', cuteTeal.accent === 'teal' && cuteTeal.tint !== cute.tint, `${cute.tint} → ${cuteTeal.tint}`);
      await accent('default');
      await sleep(600);
      const cuteBack = await page.evaluate(probe);
      check('「跟随风格」回到这套风格自己的主色', cuteBack.accent === 'default' && cuteBack.tint === cute.tint, cuteBack.tint);

      // 高级简约
      await pick('minimal');
      await sleep(700);
      const min = await page.evaluate(probe);
      check('切到高级简约（data-style=minimal）', min.style === 'minimal', min.style);
      check('高级简约用的是低饱和靛蓝', min.tint !== cute.tint && min.tint !== base.tint, min.tint);
      check('高级简约圆角收敛（16px）', min.rxl === '16px' && min.cardRadius === '16px', `${min.rxl}/${min.cardRadius}`);
      await accent('orange');
      await sleep(600);
      const minOrange = await page.evaluate(probe);
      check('高级简约下强调色也生效', minOrange.tint !== min.tint, `${min.tint} → ${minOrange.tint}`);
      await shot('style-minimal-orange');

      // 偏好记忆
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();
      const remembered = await page.evaluate(probe);
      check('刷新后记住风格 + 强调色', remembered.style === 'minimal' && remembered.accent === 'orange', `${remembered.style} · ${remembered.accent}`);

      // 回到经典
      await accent('default');
      await pick('classic');
      await sleep(600);
      const back = await page.evaluate(probe);
      check('能切回经典', back.style === 'classic' && back.tint === base.tint, `${back.style} · ${back.tint}`);
    },
  },

  {
    name: 'pin-cell',
    title: '㉒ 生图锁定格子：生成期间切格子不串格',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      // 桩掉 imageGenerate：慢 900ms 返回一张 1x1 PNG，模拟真实生图耗时
      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.confirm = () => true; window.__pfAutoConfirm = true;
        const api = window.__pfApi();
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        let askedFor = null;
        api.imageGenerate = async (body) => {
          askedFor = body.slotId;
          await wait(900);
          return { ok: true, b64: png, provider: 'fake', size: '1024x1024', model: 'fake', refsUsed: 0, refsIgnored: 0 };
        };
        window.__pfSel('p1');
        await wait(150);
        document.querySelector('#btnAiImage').click();
        await wait(120);
        const running = Object.keys(window.__pfJobs());
        const btn = document.querySelector('#btnAiImage');
        const labelWhileRunning = btn.textContent.trim();
        const disabledWhileRunning = btn.disabled;
        // 生成期间切到第二格
        window.__pfSel('p2');
        await wait(120);
        const labelAfterSwitch = document.querySelector('#btnAiImage').textContent.trim();
        const enabledAfterSwitch = !document.querySelector('#btnAiImage').disabled;
        await wait(1400);
        return {
          askedFor, running, labelWhileRunning, disabledWhileRunning,
          labelAfterSwitch, enabledAfterSwitch,
          images: Object.keys(window.__pfImages()),
          jobsLeft: Object.keys(window.__pfJobs()).length,
          toast: (document.querySelector('#toast') || {}).textContent || '',
        };
      })()`);

      check('点下去就把格子钉住（请求里是 p1）', out.askedFor === 'p1', String(out.askedFor));
      check('生成中有该格的作业标记', out.running.includes('p1'), out.running.join(','));
      check('生成中按钮被禁用且写明「这一格正在生图」',
        out.disabledWhileRunning === true && /正在生图/.test(out.labelWhileRunning), out.labelWhileRunning);
      check('生成期间切到别的格子，按钮恢复可用（互不影响）',
        out.enabledAfterSwitch === true && /生这一格/.test(out.labelAfterSwitch), out.labelAfterSwitch);
      check('结果仍然落在最初那一格，没有串到新选中的格子',
        out.images.includes('p1') && !out.images.includes('p2'), out.images.join(','));
      check('完成提示点名是哪一格', /第\s*\d+\s*格/.test(out.toast) || /已生成/.test(out.toast), out.toast);
      check('作业标记已清理', out.jobsLeft === 0, String(out.jobsLeft));
      await shot('pin-cell');
    },
  },

  {
    name: 'auto-full',
    title: '㉖ 右下角 vs 全自动的语义区别 + 角色确认关卡',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.confirm = () => true; window.__pfAutoConfirm = true;
        const api = window.__pfApi();
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        const calls = { optimize: 0, images: 0 };
        api.aiSplit = async () => { throw new Error('桩：走规则切分'); };
        api.prompts = async () => { calls.optimize++; return { ok: true, applied: 6, total: 6 }; };
        api.imageGenerate = async () => { calls.images++; return { ok: true, b64: png, provider: 'fake' }; };
        const res = {};
        res.fabLabels = [...document.querySelectorAll('#fabStack .fab')].map((b) => b.textContent.replace(/\s+/g, ' ').trim());

        // 右下角「一键生成该页」的确认文案：必须强调「用现有提示词、不做 AI 优化」
        window.__pfAutoSet('story');
        await wait(200);
        document.querySelector('#fabGenPage').click();
        await wait(300);
        res.fabBody = document.querySelector('#dangerBody').textContent.replace(/\s+/g, ' ');
        document.querySelector('#dangerSheet [data-close]').click();
        await wait(150);

        // 全自动：警示 → 角色确认 → 开始
        window.__pfAutoSet('full');
        await wait(250);
        document.querySelector('#autoText').value = '雨夜，他在屋顶拔刀。敌人从背后偷袭。';
        document.querySelector('#autoHero').value = '黑短发、左眉疤';
        document.querySelector('#btnAutoEstimate').click();
        await wait(120);
        document.querySelector('#btnAutoStart').click();
        await wait(300);
        res.autoWarn = document.querySelector('#dangerBody').textContent.replace(/\s+/g, ' ');
        document.querySelector('#dangerAck').checked = true;
        document.querySelector('#dangerAck').dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('#dangerGo').click();
        await wait(400);
        const cc = document.querySelector('#charConfirm');
        res.cc = {
          shown: !!cc,
          sum: cc?.querySelector('.cc-sum')?.textContent || '',
          sheet: cc?.querySelector('.cc-sheet')?.textContent || '',
          btns: [...(cc?.querySelectorAll('.row2 button') || [])].map((b) => b.textContent.trim()),
        };
        cc?.querySelector('#ccGoFix')?.click();
        await wait(300);
        res.afterFix = { ccGone: !document.querySelector('#charConfirm'), images: calls.images };

        // 再跑一次并确认角色
        document.querySelector('#btnAutoStart').click();
        await wait(300);
        document.querySelector('#dangerAck').checked = true;
        document.querySelector('#dangerAck').dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('#dangerGo').click();
        await wait(400);
        document.querySelector('#charConfirm #ccGo')?.click();
        await wait(5200);
        res.run = {
          optimize: calls.optimize,
          images: calls.images,
          log: [...document.querySelectorAll('#autoLog .al-row')].map((r) => r.textContent),
        };
        return res;
      })()`);

      check('右下角按钮叫「一键生成该页 / 一键生成全部分镜」',
        /一键生成\s*该页/.test(out.fabLabels[0]) && /一键生成\s*全部分镜/.test(out.fabLabels[1]),
        out.fabLabels.join(' / '));
      check('该页确认里写明「用每格现在的提示词，不做 AI 优化」',
        /现有|现在的提示词|原样/.test(out.fabBody) && /不会/.test(out.fabBody) && /AI 优化/.test(out.fabBody),
        out.fabBody.slice(0, 80));
      check('全自动警示里写明会先用 AI 优化提示词',
        /AI 优化/.test(out.autoWarn), out.autoWarn.slice(0, 80));
      check('警示之后弹「角色确认」（含页数/分镜数/设定/两个按钮）',
        out.cc.shown && /页/.test(out.cc.sum) && /角色设定/.test(out.cc.sheet) && out.cc.btns.length === 2,
        `${out.cc.sum} · ${out.cc.btns.join(' / ')}`);
      check('点「先去补角色」不会生成任何图',
        out.afterFix.ccGone && out.afterFix.images === 0, String(out.afterFix.images));
      check('确认角色后：先优化提示词，再出图',
        out.run.optimize >= 1 && out.run.images >= 1, `优化 ${out.run.optimize} 次 / 出图 ${out.run.images} 张`);
      check('日志里能看到「提示词已用 AI 优化过」排在出图之前',
        (() => {
          const iOpt = out.run.log.findIndex((x) => /AI 优化过/.test(x));
          const iImg = out.run.log.findIndex((x) => /逐格生成图片/.test(x));
          return iOpt >= 0 && iImg > iOpt;
        })(), out.run.log.slice(0, 10).join(' | '));
      await shot('auto-full');
    },
  },

  {
    name: 'slot-zoom',
    title: '㉘ 该格缩放条在这一格旁边、不压别的格子 + 拖放毛玻璃提示写清格式',
    async run(page, shot, { check }) {
      await page.viewport(1280, 900);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        const mk = (name, type = 'image/png') => {
          const bin = atob(png); const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          return new File([arr], name, { type });
        };
        const res = {};
        const box = document.querySelector('#slotZoom');
        res.hiddenBeforeImage = box.classList.contains('hidden');

        // 拖一张图进来
        const svg0 = document.querySelector('#canvas svg');
        const r0 = svg0.getBoundingClientRect();
        const dt = new DataTransfer(); dt.items.add(mk('pic.png'));
        document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt,
          clientX: r0.left + r0.width * 0.45, clientY: r0.top + r0.height * 0.25 }));
        await wait(650);

        const svg = document.querySelector('#canvas svg');
        const r = svg.getBoundingClientRect();
        const br = box.getBoundingClientRect();
        // 用「格子真实屏幕矩形」当参照（图片是 cover 的，会溢出格子，拿 <image> 的 rect 会算错）
        const slotRect = window.__pfSlotRect ? window.__pfSlotRect() : null;
        // 和别的格子有没有重叠（只允许碰到「这一格」自己）
        const hit = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
        const ids = (window.__pfSize?.().slots || []).map((x) => x.id);
        const same = (q) => q && slotRect && Math.abs(q.left - slotRect.left) < 0.5 && Math.abs(q.top - slotRect.top) < 0.5;
        const covered = ids.filter((id) => { const q = window.__pfSlotRect(id); return q && !same(q) && hit(br, q); });
        res.show = {
          visible: !box.classList.contains('hidden'),
          pct: document.querySelector('#slotZoomVal')?.textContent || '',
          place: box.dataset.place || '',
          covered,
          outsidePage: br.left >= r.right || br.right <= r.left,
          vCenterDiff: slotRect ? Math.round(Math.abs((br.top + br.height / 2) - (slotRect.top + slotRect.height / 2))) : null,
          hasSlotRect: !!slotRect,
        };

        // + 号放大
        box.querySelector('[data-step="1"]').click();
        await wait(200);
        res.plus = document.querySelector('#slotZoomVal')?.textContent || '';
        // 滑杆到 200%
        const range = document.querySelector('#slotZoomRange');
        range.value = '200';
        range.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        res.slider = document.querySelector('#slotZoomVal')?.textContent || '';
        // 点百分比复位
        document.querySelector('#slotZoomVal').click();
        await wait(200);
        res.reset = document.querySelector('#slotZoomVal')?.textContent || '';

        // 拖放毛玻璃提示：图片
        const dt2 = new DataTransfer(); dt2.items.add(mk('x.png'));
        document.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt2,
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
        await wait(220);
        const hint = document.querySelector('#dropHint');
        res.imgHint = {
          shown: hint && !hint.classList.contains('hidden'),
          title: document.querySelector('#dhTitle')?.textContent || '',
          formats: document.querySelector('#dhFormats')?.textContent || '',
          blur: (getComputedStyle(hint).backdropFilter || getComputedStyle(hint).webkitBackdropFilter || 'none'),
        };

        // 文档提示
        window.__pfAutoSet('story');
        await wait(220);
        const ta = document.querySelector('#autoText');
        const dt3 = new DataTransfer();
        dt3.items.add(new File(['原文'], 'a.md', { type: 'text/markdown' }));
        ta.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt3 }));
        await wait(200);
        res.docHint = {
          title: document.querySelector('#dhTitle')?.textContent || '',
          formats: document.querySelector('#dhFormats')?.textContent || '',
        };
        document.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
        window.__pfAutoSet('off');
        return res;
      })()`);

      check('没有图时缩放条不出现', out.hiddenBeforeImage === true);
      check('缩放条不压住任何别的格子',
        out.show.visible && out.show.hasSlotRect && out.show.covered.length === 0,
        out.show.covered.length ? `压住了 ${out.show.covered.join(',')}` : `位置=${out.show.place}`);
      check('桌面上缩放条放在页面外侧的空白里', out.show.outsidePage && /^gutter/.test(out.show.place), out.show.place);
      check('缩放条与这一格垂直居中', Math.abs(out.show.vCenterDiff) <= 2, `Δ=${out.show.vCenterDiff}px`);
      check('缩放条显示百分比', /^\d+%$/.test(out.show.pct), out.show.pct);
      check('点「+」放大并同步百分比', out.plus !== out.show.pct, `${out.show.pct} → ${out.plus}`);
      check('拖滑杆到 200% 生效', out.slider === '200%', out.slider);
      check('点百分比可复位到 100%', out.reset === '100%', out.reset);
      check('拖图片时出现毛玻璃提示并写明格式',
        out.imgHint.shown && /图片/.test(out.imgHint.title) && /PNG/.test(out.imgHint.formats), out.imgHint.formats);
      check('提示面板真的是毛玻璃（backdrop-filter 生效）',
        /blur/.test(out.imgHint.blur), out.imgHint.blur);
      check('拖文档时提示换成原文格式（TXT/MD…）',
        /原文/.test(out.docHint.title) && /TXT/.test(out.docHint.formats), `${out.docHint.title} · ${out.docHint.formats}`);
      await shot('slot-zoom');
    },
  },

  {
    name: 'fab-overlap',
    title: '㉝ 右下角「一键生成」不再压住气泡素材库 / 页条 / 提示条',
    async run(page, shot, { check }) {
      await page.viewport(1440, 900);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const R = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), display: cs.display };
        };
        const hit = (a, b) => {
          if (!a || !b || !a.w || !b.w) return 0;
          const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
          const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
          return w > 0 && h > 0 ? Math.round(w * h) : 0;
        };
        const res = {};
        document.querySelector('#autoSeg button[data-auto="story"]').click();
        await wait(450);

        const fab = R('#fabStack');
        const grid = R('#bubGrid');
        const pageBar = R('.page-bar');
        const foot = R('.stage-foot');
        const stage = R('.stage');
        const rail = R('#railRight');
        res.fab = fab;
        res.grid = grid;
        res.overlap = { grid: hit(fab, grid), pageBar: hit(fab, pageBar), foot: hit(fab, foot), rail: hit(fab, rail) };
        res.insideStage = !!(fab && stage && fab.t >= stage.t && fab.b <= stage.b + 1);

        // 编辑视图（手机上就是气泡抽屉所在的视图）→ 按钮必须不显示
        document.querySelector('#tabbar button[data-view="edit"]').click();
        await wait(500);
        res.edit = { view: document.body.dataset.view, display: getComputedStyle(document.querySelector('#fabStack')).display };

        // 切回画布 → 应该回来，且仍在画布区内
        document.querySelector('#tabbar button[data-view="canvas"]').click();
        await wait(500);
        res.back = { view: document.body.dataset.view, fab: R('#fabStack') };
        res.backInside = !!(res.back.fab && res.back.fab.w > 0 && res.back.fab.b <= stage.b + 1);
        return res;
      })()`);

      check('桌面：一键生成按钮不再压住气泡素材库（原来盖住 2 个缩略图）',
        out.overlap.grid === 0 && out.overlap.rail === 0 && out.grid && out.grid.w > 0,
        `重叠面积 ${out.overlap.grid}px² · 气泡栏 ${out.grid ? out.grid.w + 'px 宽' : '无'}`);
      check('桌面：按钮不再压住页条与底部提示条', out.overlap.pageBar === 0 && out.overlap.foot === 0,
        `页条 ${out.overlap.pageBar}px² · 提示条 ${out.overlap.foot}px²`);
      check('桌面：按钮仍贴在画布区里（没被挤到屏幕外或别的栏里）', out.insideStage === true,
        out.fab ? `${out.fab.l},${out.fab.t} → ${out.fab.r},${out.fab.b}` : '无');
      check('编辑视图（气泡抽屉）里不显示这两个悬浮按钮', out.edit.display === 'none', out.edit.display);
      check('切回画布视图后按钮回来、且仍在画布区内', out.back.view === 'canvas' && out.back.fab && out.back.fab.display !== 'none' && out.backInside === true,
        `display=${out.back.fab ? out.back.fab.display : '-'} inside=${out.backInside}`);
      await shot('fab-overlap');
    },
  },

  {
    name: 'mobile-scroll',
    title: '㉜ 手机：剧情视图能上下滚 + 缩放条不跑到左上角 + 加减按钮方向对',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1&view=story');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(400);
        const left = document.querySelector('.rail.left');
        const bar = document.querySelector('#slotZoom');
        const res = {};

        // 左栏是不是一个能滚的容器
        res.box = {
          overflowY: getComputedStyle(left).overflowY,
          scrollHeight: left.scrollHeight,
          clientHeight: left.clientHeight,
          canScroll: left.scrollHeight > left.clientHeight + 8,
        };
        const before = left.scrollTop;
        left.scrollTop = 260;
        await wait(140);
        res.scrolled = left.scrollTop - before;
        left.scrollTop = before;

        // 缩放条在剧情视图必须隐藏（以前 view !== 'edit' 导致它显示在 (0,0)）
        res.storyHidden = bar.classList.contains('hidden');
        res.storyDisplay = getComputedStyle(bar).display;

        // 按钮顺序：+ 在上、− 在下
        // 缩放条这时是隐藏的，几何全是 0 —— 用 DOM 顺序判断上下（flex 列布局里顺序即上下）
        res.btns = [...bar.querySelectorAll('.sz-btn')].map((b) => b.dataset.step);
        res.valAfterBtns = !!bar.querySelector('.sz-val');

        // 切到画布视图（有图才显示；这里没图，只验证"不显示"不会因视图切换而炸）
        document.querySelector('#tabbar button[data-view="canvas"]')?.click();
        await wait(400);
        res.canvasView = document.body.dataset.view;
        res.canvasHidden = bar.classList.contains('hidden');
        return res;
      })()`);

      check('手机剧情视图能上下滚动（以前 body 锁死、左栏被内容撑高）',
        out.box.overflowY === 'auto' && out.box.canScroll && out.scrolled > 100,
        `${out.box.clientHeight}/${out.box.scrollHeight} · 滚动 ${out.scrolled}px`);
      check('缩放条在剧情视图不显示（不再跑到左上角）',
        out.storyHidden === true && out.storyDisplay === 'none', out.storyDisplay);
      check('缩放条「+」在滑块上方、「−」在下方（跟滑块上=放大一致）',
        out.btns.length === 2 && out.btns[0] === '1' && out.btns[1] === '-1' && out.valAfterBtns,
        out.btns.join(' / '));
      await shot('mobile-scroll');
    },
  },

  {
    name: 'auto-seg',
    title: '㉛ 全自动开关：深浅两套主题下都看得见（浅色曾白底白字）',
    async run(page, shot, { check }) {
      await page.viewport(1200, 800);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const seg = document.querySelector('#autoSeg');
        const lum = (rgb) => {
          const m = (rgb || '').match(/\\d+(\\.\\d+)?/g);
          if (!m) return 0;
          const f = m.slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
          return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2];
        };
        const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return Number(((Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)).toFixed(2)); };
        const res = {};
        for (const theme of ['light', 'dark']) {
          // 明暗现在看 data-scheme（data-theme 只记录「手动选了什么」）
          document.documentElement.dataset.theme = theme;
          document.documentElement.dataset.scheme = theme;
          for (const mode of ['full', 'story', 'off']) {
            seg.querySelector('[data-auto="' + mode + '"]').click();
            // 等颜色 / 滑块过渡真正放完再量（固定等 240ms 在并行跑、机器忙时会量到过渡中间的颜色）
            await wait(60);
            await Promise.race([Promise.allSettled(seg.getAnimations({ subtree: true }).map((a) => a.finished)), wait(1500)]);
            const onBtn = seg.querySelector('button.on');
            const ind = seg.querySelector('.seg-ind');
            const color = getComputedStyle(onBtn).color;
            const indBg = getComputedStyle(ind).backgroundColor;
            res[theme + '/' + mode] = { text: onBtn.textContent, color, indBg, ratio: ratio(color, indBg), segMode: seg.dataset.mode };
          }
        }
        return res;
      })()`);

      const pairs = Object.entries(out);
      const worst = pairs.reduce((m, [, v]) => Math.min(m, v.ratio), 99);
      check('全自动开关三种模式在浅色下都够对比（曾经白底白字）',
        out['light/full'].ratio >= 4.5 && out['light/story'].ratio >= 4.5 && out['light/off'].ratio >= 4.5,
        pairs.filter(([k]) => k.startsWith('light')).map(([k, v]) => k + '=' + v.ratio).join(' · '));
      check('全自动开关在深色下也够对比',
        out['dark/full'].ratio >= 4.5 && out['dark/story'].ratio >= 4.5 && out['dark/off'].ratio >= 4.5,
        pairs.filter(([k]) => k.startsWith('dark')).map(([k, v]) => k + '=' + v.ratio).join(' · '));
      check('「全自动」激活时滑块用主色、文字用反色（不是透明底 + 白字）',
        out['light/full'].indBg !== 'rgba(0, 0, 0, 0)' && out['light/full'].segMode === 'full',
        `滑条 ${out['light/full'].indBg}`);
      check('全部六个组合里最差的一档仍有 4.5:1', worst >= 4.5, String(worst));
      await shot('auto-seg');
    },
  },

  {
    name: 'rails',
    title: '㉚ 左右侧栏收回成图标条：单点看一个功能，点右上角才展开全部',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const res = {};
        const left = document.querySelector('.rail.left');
        const right = document.querySelector('#railRight');
        const pops = () => [...document.querySelectorAll('.rail-pop')].filter((p) => !p.classList.contains('hidden'));

        res.toggles = { left: !!document.querySelector('.rail.left .rail-toggle'), right: !!document.querySelector('#railRight .rail-toggle') };

        res.stageBefore = Math.round(document.querySelector('.stage-wrap').getBoundingClientRect().width);

        // 收起两条
        document.querySelector('.rail.left .rail-toggle').click();
        await wait(250);
        document.querySelector('#railRight .rail-toggle').click();
        await wait(250);
        await wait(520);   // 列宽过渡 0.52s，等它走完再量
        res.mini = {
          leftW: Math.round(left.getBoundingClientRect().width),
          rightW: Math.round(right.getBoundingClientRect().width),
          leftIcons: [...document.querySelectorAll('.rail.left .rail-ico')].map((b) => b.dataset.key),
          rightIcons: [...document.querySelectorAll('#railRight .rail-ico')].map((b) => b.dataset.key),
          cardVisible: getComputedStyle(document.querySelector('.rail.left > .card')).display !== 'none',
        };

        res.stageAfterMini = Math.round(document.querySelector('.stage-wrap').getBoundingClientRect().width);

        // 悬停气泡
        const ico = document.querySelectorAll('.rail.left .rail-ico')[2];
        res.tip = { label: ico.dataset.label, tip: ico.querySelector('.rail-tip')?.textContent || '' };

        // 单点一个图标 → 只这一个功能
        document.querySelectorAll('.rail.left .rail-ico')[0].click();
        await wait(350);
        const open = pops();
        res.single = {
          n: open.length,
          title: open[0]?.querySelector('.rail-pop-head b')?.textContent || '',
          cards: open[0]?.querySelectorAll('.rail-pop-body > .card').length || 0,
          belowTopbar: open[0] ? open[0].getBoundingClientRect().top >= (document.querySelector('.topbar')?.getBoundingClientRect().height || 0) : null,
        };

        // 点另一侧图标 → 同时只留一个
        document.querySelectorAll('#railRight .rail-ico')[0].click();
        await wait(350);
        res.switch = { n: pops().length, title: pops()[0]?.querySelector('.rail-pop-head b')?.textContent || '' };

        // 点右上角 → 展开全部，气泡关闭
        document.querySelector('#railRight .rail-toggle').click();
        await wait(320);
        res.expand = {
          rightMini: right.classList.contains('mini'),
          rightW: Math.round(right.getBoundingClientRect().width),
          pops: pops().length,
          stripShown: getComputedStyle(document.querySelector('#railRight .rail-strip')).display !== 'none',
        };
        document.querySelector('.rail.left .rail-toggle').click();
        await wait(320);
        res.leftExpanded = !left.classList.contains('mini');

        // 贴边 / 不重叠 / 舞台随列宽平滑延伸
        res.layout = {
          rightFlush: Math.abs(right.getBoundingClientRect().right - window.innerWidth) < 1.5,
          stageW: res.stageAfterMini || 0,
          cols: getComputedStyle(document.querySelector('.layout')).gridTemplateColumns,
        };
        const btnRect = document.querySelector('#railRight .rail-toggle').getBoundingClientRect();
        const tabsRect = document.querySelector('#tabs').getBoundingClientRect();
        res.overlap = !(btnRect.right < tabsRect.left || btnRect.left > tabsRect.right
          || btnRect.bottom < tabsRect.top || btnRect.top > tabsRect.bottom);

        // 收起时舞台宽度的中间帧数量（>3 说明是动画而不是瞬移）
        const stageW = () => Math.round(document.querySelector('.stage-wrap').getBoundingClientRect().width);

        // 弹簧滑动：逐帧采样舞台宽度 —— 中间要有很多帧、先快后慢（非线性）；
        // 动画期间卡片宽度不变（不逐帧重排文字）；不走整页交叉淡变（以前点一下整个界面闪一下）
        {
          const card = document.querySelector('.rail.left > .card');
          const cw0 = Math.round(card.getBoundingClientRect().width);
          const samples = [];
          let on = true;
          let vt = false;
          const t0 = performance.now();
          const tick = () => {
            if (!on) return;
            if (document.documentElement.dataset.vt) vt = true;
            samples.push({ t: performance.now() - t0, w: stageW(), cw: Math.round(card.getBoundingClientRect().width) });
            requestAnimationFrame(tick);
          };
          document.querySelector('.rail.left .rail-toggle').click();
          requestAnimationFrame(tick);
          await wait(900);
          on = false;
          const w0 = samples[0]?.w || 0;
          const w1 = samples[samples.length - 1]?.w || 0;
          const mid = samples.filter((x) => x.w !== w0 && x.w !== w1);
          // 时间从「真正开始动」那一帧算（机器忙时动画会晚几帧才起步）
          const tMove = (samples.find((p) => p.w !== w0) || samples[0] || { t: 0 }).t;
          const at = (ms) => { const x = samples.find((p) => p.t >= tMove + ms); return x ? (x.w - w0) / ((w1 - w0) || 1) : 0; };
          res.slide = {
            frames: new Set(mid.map((x) => x.w)).size,
            p25: Number(at(140).toFixed(2)),
            dist: w1 - w0,
            cardSame: samples.filter((x) => x.cw > 0).every((x) => Math.abs(x.cw - cw0) <= 1),
            vt,
            miniAfter: left.classList.contains('mini') && !left.classList.contains('rail-closing'),
          };
          document.querySelector('.rail.left .rail-toggle').click();   // 展开回来
          await wait(800);
        }
        const fromW = stageW();
        const transitionProps = getComputedStyle(document.querySelector('.layout')).transitionProperty;
        document.querySelector('#railRight .rail-toggle').click();
        await wait(760);
        res.grow = {
          from: fromW,
          to: stageW(),
          transitionProps,
          noLayoutTransition: !transitionProps.includes('grid-template-columns'),
        };

        // 气泡动画类
        document.querySelectorAll('#railRight .rail-ico')[0]?.click();
        await wait(150);
        const popOpen = [...document.querySelectorAll('.rail-pop')].find((p) => !p.classList.contains('hidden'));
        // 动画走 Web Animations：按 id 认（打开 = railPopIn，切换 = railPopSwap）
        const animId = (el) => (el?.getAnimations() || []).map((a) => a.id).find((id) => /^railPop/.test(id)) || '';
        const popAnim = animId(popOpen);
        document.querySelectorAll('#railRight .rail-ico')[1]?.click();
        await wait(150);
        const popSwap = [...document.querySelectorAll('.rail-pop')].find((p) => !p.classList.contains('hidden'));
        res.popAnim = { open: popAnim, swap: animId(popSwap) };

        // 收起状态下按钮是否还看得见（之前被 mini 的隐藏规则连标题条一起藏了）
        const ensureMini = async (rail) => {
          const btn = rail.querySelector('.rail-toggle');
          for (let i = 0; i < 2 && !rail.classList.contains('mini'); i++) { btn.click(); await wait(320); }
          for (let i = 0; i < 2 && rail.classList.contains('mini') === false; i++) { btn.click(); await wait(320); }
        };
        await ensureMini(right);
        await ensureMini(left);
        const visEl = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0;
        };
        res.collapsedToggle = {
          mini: right.classList.contains('mini'),
          leftBtn: visEl(document.querySelector('.rail.left .rail-toggle')),
          rightBtn: visEl(document.querySelector('#railRight .rail-toggle')),
          head: getComputedStyle(document.querySelector('#railRight .rail-head')).display,
        };
        return res;
      })()`);

      check('左右侧栏都有「展开 / 收起」按钮',
        out.toggles.left && out.toggles.right, JSON.stringify(out.toggles));
      check('收起后两条侧栏都缩成 56px 图标条',
        out.mini.leftW <= 60 && out.mini.rightW <= 60, `${out.mini.leftW} / ${out.mini.rightW}`);
      check('左栏保留 7 个功能 logo',
        out.mini.leftIcons.join(',') === 'auto,plot,ai,style,chars,browse,help', out.mini.leftIcons.join(','));
      check('右栏保留 7 个功能 logo（含分镜表/导出/气泡）',
        out.mini.rightIcons.join(',') === 'text,board,image,ai,script,export,bubbles', out.mini.rightIcons.join(','));
      check('收起后卡片本体隐藏', out.mini.cardVisible === false);
      check('每个图标带悬停小气泡（写功能名）',
        out.tip.label.length > 0 && out.tip.tip === out.tip.label, `${out.tip.tip}`);
      check('单击一个 logo 只弹出这一个功能',
        out.single.n === 1 && out.single.cards === 1, `${out.single.title} · ${out.single.cards} 卡`);
      check('单功能气泡出现在顶栏下方（不压住顶栏）', out.single.belowTopbar === true);
      check('点另一侧 logo 时前一个气泡自动关掉（同时只留一个）',
        out.switch.n === 1 && /这一格|分镜|图片|AI/.test(out.switch.title), `${out.switch.n} 个 · ${out.switch.title}`);
      check('点右上角按钮才展开全部，并关掉气泡',
        out.expand.rightMini === false && out.expand.rightW > 200 && out.expand.pops === 0, `宽 ${out.expand.rightW}`);
      check('展开后图标条隐藏，回到完整卡片', out.expand.stripShown === false && out.leftExpanded === true);
      check('展开/收起后右栏始终贴住视口右边（不再留缝）', out.layout.rightFlush === true, `右边缘=${out.layout.rightFlush}`);
      check('收起按钮不再压在「格子/分镜表/导出」标签上', out.overlap === false);
      check('舞台区域跟着列宽自然延伸（收起后明显更宽）',
        out.layout.stageW > out.stageBefore + 150,
        `${out.stageBefore} → ${out.layout.stageW}px`);
      check('侧栏切换靠一次布局完成，不靠动画布局属性（否则每帧重排文字会卡顿）',
        out.grow.noLayoutTransition === true && out.grow.to > out.grow.from + 100,
        `${out.grow.from} → ${out.grow.to} · 布局过渡=${out.grow.transitionProps || '(无)'}`);
      check('侧栏收起是连续的弹簧动画（多帧、先快后慢，不是瞬移也不整页闪）',
        out.slide.frames >= 5 && out.slide.p25 > 0.35 && !out.slide.vt && out.slide.dist > 150,
        `${out.slide.frames} 个中间帧 · 25% 时间走完 ${Math.round(out.slide.p25 * 100)}% 路程 · 舞台 +${out.slide.dist}px · 交叉淡变=${out.slide.vt}`);
      check('滑动期间卡片宽度不变（不逐帧重排文字），放完才换成图标条',
        out.slide.cardSame && out.slide.miniAfter, `卡片宽度不变=${out.slide.cardSame} · 收尾=${out.slide.miniAfter}`);
      check('收起成图标条后，「展开」按钮仍然看得见（能再展开）',
        out.collapsedToggle.mini && out.collapsedToggle.leftBtn && out.collapsedToggle.rightBtn,
        JSON.stringify(out.collapsedToggle));
      check('气泡有弹出动画、切换功能时另有一段动画',
        out.popAnim.open === 'railPopIn' && out.popAnim.swap === 'railPopSwap', `${out.popAnim.open} / ${out.popAnim.swap}`);

      // 静态产物自检：app.js 里 import 的每个相对模块，site/ 下必须真的存在
      // （site/ 不入库：没构建过就先构建一次，否则这一条永远是假红）
      {
        // 没构建过、或者 web/ 里有比 site/ 新的文件，就重新构建（否则拆出新模块后这一条是假红）
        const siteIndex = join(ROOT, 'site', 'index.html');
        const stale = !existsSync(siteIndex) || readdirSync(join(ROOT, 'web'))
          .some((f) => statSync(join(ROOT, 'web', f)).mtimeMs > statSync(siteIndex).mtimeMs);
        if (stale) execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-static.mjs')], { cwd: ROOT, stdio: 'ignore' });
        const appSrc = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
        const mods = [...appSrc.matchAll(/from '\.\/([^']+\.mjs)'/g)].map((m) => m[1]);
        const missing = [];
        for (const m of mods) {
          try { readFileSync(join(ROOT, 'site', m)); } catch { missing.push(m); }
        }
        check('静态产物完整性：app.js 引用的模块都在 site/ 里',
          missing.length === 0, missing.length ? '缺 ' + missing.join(',') : mods.length + ' 个模块齐全');
      }
      // 窄屏：收起功能必须整体失效，否则「按视图隐藏区块」会让页面只剩一列图标
      {
        await page.viewport(900, 1200);
        await page.goto('/?tpl=ref-4band-2col&slot=p1&reload=1');
        await page.ready();
        const narrow = await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          try { localStorage.setItem('pf.rail.left', 'mini'); localStorage.setItem('pf.rail.right', 'mini'); } catch {}
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0; };
          return {
            toggleVisible: vis(document.querySelector('.rail.left .rail-toggle')),
            stripVisible: vis(document.querySelector('.rail.left .rail-strip')),
            cards: [...document.querySelectorAll('.rail.left > .card')].filter((c) => getComputedStyle(c).display !== 'none').length,
            canvas: !!document.querySelector('#canvas svg'),
            tabbar: vis(document.querySelector('#tabbar')),
            miniClass: document.querySelector('.rail.left').classList.contains('mini'),
          };
        })()`);
        check('窄屏（手机模式）不显示收起按钮，卡片与画布都在（修掉"只剩一列图标"）',
          narrow.toggleVisible === false && narrow.stripVisible === false
            && narrow.cards >= 4 && narrow.canvas === true && narrow.miniClass === false,
          `按钮=${narrow.toggleVisible} 卡=${narrow.cards} 画布=${narrow.canvas} mini=${narrow.miniClass}`);
        await page.viewport(1400, 980);
      }

      await shot('rails');
    },
  },

  {
    name: 'style-follow',
    title: '㉙ 风格跟随（人设图 / 样图 / 都参考）+ AI 生成可收起 + 模板库默认收起',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        const b = atob(png); const a = new Uint8Array(b.length);
        for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
        const mk = (n) => new File([a], n, { type: 'image/png' });
        const res = {};

        // ① 卡片顺序：风格跟随必须在角色参考图之前
        res.order = [...document.querySelectorAll('.rail.left > .card')].map((c) => c.dataset.panel || '');

        // ② 默认：跟人设图，样图区收起
        res.default = {
          mode: window.__pfStyle().mode,
          sampleBoxHidden: document.querySelector('#sampleBox').classList.contains('hidden'),
        };

        // ③ 切到「跟样图」→ 样图区出现
        document.querySelector('#styleSeg [data-follow="sample"]').click();
        await wait(220);
        res.sampleMode = {
          mode: window.__pfStyle().mode,
          visible: !document.querySelector('#sampleBox').classList.contains('hidden'),
          hint: document.querySelector('#styleHint')?.textContent || '',
        };

        // ④ 拖两张样图进来
        const dt = new DataTransfer();
        dt.items.add(mk('s1.png')); dt.items.add(mk('s2.png'));
        document.querySelector('#styleFollow').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        await wait(900);
        res.dropped = {
          n: document.querySelectorAll('#sampleGrid .sample-item').length,
          state: window.__pfStyle(),
        };

        // ⑤ 粘贴再加一张
        const dt2 = new DataTransfer(); dt2.items.add(mk('s3.png'));
        document.querySelector('#sampleGrid').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        document.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt2 }));
        await wait(700);
        res.pasted = document.querySelectorAll('#sampleGrid .sample-item').length;

        // ⑥ 删一张
        document.querySelector('#sampleGrid .sample-del')?.click();
        await wait(300);
        res.afterDel = document.querySelectorAll('#sampleGrid .sample-item').length;

        // ⑦「都参考」时两份都算
        document.querySelector('#styleSeg [data-follow="both"]').click();
        await wait(200);
        res.both = window.__pfStyle();

        // ⑧ AI 生成为第四段，可收起
        const secs = [...document.querySelectorAll('#slotPanel .slot-sec')].map((x) => x.dataset.sec);
        const ai = document.querySelector('#slotPanel .slot-sec[data-sec="ai"]');
        res.aiSec = {
          secs,
          hasHead: !!ai.querySelector('.sec-head'),
          sum: ai.querySelector('.sec-sum')?.textContent || '',
          open: !ai.classList.contains('collapsed'),
        };
        ai.querySelector('.sec-head').click();
        await wait(400);
        res.aiCollapsed = ai.classList.contains('collapsed');

        // ⑨ 模板库默认收起
        res.browseCollapsed = document.querySelector('[data-collapse="browse"]')?.classList.contains('collapsed');
        return res;
      })()`);

      check('风格跟随卡片紧贴角色参考图上方（在 AI 导演之后）',
        out.order.indexOf('style') >= 0 && out.order.indexOf('style') < out.order.indexOf('chars')
          && out.order.indexOf('style') > out.order.indexOf('ai'),
        out.order.join(' → '));
      check('默认「跟人设图」，样图区收起',
        out.default.mode === 'char' && out.default.sampleBoxHidden === true, out.default.mode);
      check('切到「跟样图」后出现样图区',
        out.sampleMode.mode === 'sample' && out.sampleMode.visible === true, out.sampleMode.hint);
      check('样图可以直接拖进来（可多张）', out.dropped.n === 2, String(out.dropped.n));
      check('样图可以 Ctrl+V 粘贴', out.pasted === 3, String(out.pasted));
      check('样图可以单独删掉', out.afterDel === 2, String(out.afterDel));
      check('「都参考」同时跟人设图与样图',
        out.both.followChars === true && out.both.followSamples === true);
      check('AI 生成是与前三段同级的第四段（可收起）',
        out.aiSec.secs.join(',') === 'text,board,image,ai' && out.aiSec.hasHead, out.aiSec.secs.join(','));
      check('AI 段头部有摘要且能收起',
        out.aiSec.open === true && out.aiCollapsed === true && out.aiSec.sum.length > 0, out.aiSec.sum);
      check('模板库默认收起', out.browseCollapsed === true);
      await shot('style-follow');
    },
  },

  {
    name: 'double-tap',
    title: '㉗ 手机双击某一格：震动 + 直接进这一格的编辑页（长按让位给系统菜单）',
    async run(page, shot, { check }) {
      await page.viewport(430, 900);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        let vib = 0;
        navigator.vibrate = () => { vib++; return true; };
        const svg = () => document.querySelector('#canvas svg');
        const at = (fx, fy) => {
          const r = svg().getBoundingClientRect();
          return { clientX: r.left + r.width * fx, clientY: r.top + r.height * fy };
        };
        const tap = async (fx, fy) => {
          svg().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 3, pointerType: 'touch', isPrimary: true, ...at(fx, fy) }));
          await wait(40);
          svg().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 3, pointerType: 'touch', isPrimary: true, ...at(fx, fy) }));
        };
        const res = { startView: document.body.dataset.view || '' };

        // ① 单击：只选中
        await tap(0.5, 0.28);
        await wait(420);
        res.single = { vib, view: document.body.dataset.view, toast: document.querySelector('#toast')?.textContent || '' };

        // ② 双击：震动 + 进编辑（手机浏览器在双击后还会补发一个 dblclick —— 它不能再打开图库）
        let picks = 0;
        const fp = document.querySelector('#filePick');
        const origClick = fp.click;
        fp.click = () => { picks++; };
        await tap(0.5, 0.28);
        await wait(120);
        await tap(0.5, 0.28);
        svg().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, ...at(0.5, 0.28) }));
        await wait(450);
        fp.click = origClick;
        res.double = { vib, view: document.body.dataset.view, toast: document.querySelector('#toast')?.textContent || '', picks };

        // ②b 抽屉应从下方滑上来（单调向上），不是"先到位再回弹"
        document.body.dataset.view = 'canvas';
        await wait(250);
        const tops = [];
        const grabber = () => {
          const d = document.querySelector('#railRight');
          // 只统计"已经在编辑视图"之后的样本：canvas 视图下右栏本来就贴顶
          if (d && document.body.dataset.view === 'edit') tops.push(Math.round(d.getBoundingClientRect().top));
        };
        const timer = setInterval(grabber, 16);
        grabber();
        await tap(0.5, 0.28);
        await wait(120);
        await tap(0.5, 0.28);
        await wait(900);
        clearInterval(timer);
        let rebounds = 0;
        for (let i = 2; i < tops.length; i++) if (tops[i] > tops[i - 1] + 6) rebounds++;
        res.slide = { first: tops[0], last: tops[tops.length - 1], rebounds, view: document.body.dataset.view };

        // ③ 间隔太久不算双击
        document.body.dataset.view = 'canvas';
        const v0 = vib;
        await tap(0.3, 0.7);
        await wait(520);
        await tap(0.3, 0.7);
        await wait(320);
        res.slow = { dVib: vib - v0, view: document.body.dataset.view };

        // ④ 触屏长按的 contextmenu 被吞掉
        const r = svg().getBoundingClientRect();
        const ctxTouch = new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'touch',
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
        svg().dispatchEvent(ctxTouch);
        await wait(220);
        res.touchCtx = {
          prevented: ctxTouch.defaultPrevented,
          menuShown: !document.querySelector('#ctxMenu')?.classList.contains('hidden'),
        };

        // ⑤ 鼠标右键照旧
        const ctxMouse = new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
        svg().dispatchEvent(ctxMouse);
        await wait(220);
        res.mouseCtx = {
          menuShown: !document.querySelector('#ctxMenu')?.classList.contains('hidden'),
          title: document.querySelector('#ctxMenu .ctx-title')?.textContent || '',
        };
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        return res;
      })()`);

      check('单击只选中，不震动、不进编辑',
        out.single.vib === 0 && out.single.view === out.startView, `vib=${out.single.vib} view=${out.single.view}`);
      check('双击某一格会震动', out.double.vib === 1, String(out.double.vib));
      check('双击后直接进入编辑视图', out.double.view === 'edit', out.double.view || '(空)');
      check('双击有提示', /双击进入/.test(out.double.toast), out.double.toast);
      check('触屏双击不会顺手打开图库', out.double.picks === 0, `打开了 ${out.double.picks} 次`);
      check('编辑抽屉是从下方滑上来的（不闪）',
        out.slide.rebounds === 0 && out.slide.last < out.slide.first - 60,
        `top ${out.slide.first} → ${out.slide.last} · 回弹 ${out.slide.rebounds} 次`);
      check('两下间隔太久不算双击', out.slow.dVib === 0, String(out.slow.dVib));
      check('触屏长按的 contextmenu 被吞掉、不弹我们的菜单',
        out.touchCtx.prevented === true && out.touchCtx.menuShown === false,
        `prevented=${out.touchCtx.prevented} shown=${out.touchCtx.menuShown}`);
      check('鼠标右键仍然弹菜单', out.mouseCtx.menuShown === true, out.mouseCtx.title);
      await shot('double-tap');
    },
  },


  {
    name: 'inbox',
    title: '㉕ 拖放/粘贴图片 + 气泡拖入 + 大图预览 + 右键菜单',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        const mkFile = (name) => {
          const bin = atob(png); const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          return new File([arr], name, { type: 'image/png' });
        };
        const images = () => window.__pfImages();
        const svg = document.querySelector('#canvas svg');
        const r = svg.getBoundingClientRect();
        const at = (fx, fy) => ({ clientX: r.left + r.width * fx, clientY: r.top + r.height * fy });
        const res = {};

        // ① 拖图片进画布
        const dt = new DataTransfer(); dt.items.add(mkFile('drop.png'));
        document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, ...at(0.5, 0.25) }));
        await wait(500);
        res.dropped = Object.values(images()).map((x) => x.name);

        // ② Ctrl+V 粘贴图片
        const dt2 = new DataTransfer(); dt2.items.add(mkFile('paste.png'));
        document.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt2 }));
        await wait(500);
        res.pasted = Object.values(images()).map((x) => x.name);

        // ③ 气泡可拖 + 拖进画面
        const bubBtn = document.querySelector('#bubGrid .bub-item[data-id]');
        res.bubDraggable = bubBtn ? bubBtn.draggable : false;
        const dt3 = new DataTransfer();
        dt3.setData('text/pf-bubble', bubBtn ? bubBtn.dataset.id : 'talk-oval');
        // 注意：每次 renderStage 都会换掉 #canvas svg，必须重新查询，否则派发到已脱离文档的旧节点
        const svg2 = document.querySelector('#canvas svg');
        svg2.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt3, ...at(0.45, 0.45) }));
        await wait(400);
        res.bubbles = document.querySelectorAll('#canvas g[data-bubble]').length;

        // ④ 右键某一格（有图）→ 我们的菜单 + 放大生效
        document.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...at(0.5, 0.25) }));
        await wait(200);
        const menu = document.querySelector('#ctxMenu');
        res.ctx = {
          shown: menu && !menu.classList.contains('hidden'),
          title: menu?.querySelector('.ctx-title')?.textContent || '',
          count: menu?.querySelectorAll('.ctx-item').length || 0,
          isOurs: !!menu?.querySelector('.ctx-item'),
        };
        const beforeZoom = Object.values(images())[0]?.zoom;
        menu?.querySelector('.ctx-item')?.click();   // 第一项 = 放大
        await wait(200);
        res.zoom = { before: beforeZoom, after: Object.values(images())[0]?.zoom };

        // ⑤ 右键输入框 → 文本菜单（复制/粘贴/全选）
        const line = document.querySelector('#slotLine');
        line.focus();
        line.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
        await wait(200);
        res.textCtx = {
          title: menu?.querySelector('.ctx-title')?.textContent || '',
          items: [...(menu?.querySelectorAll('.ctx-item') || [])].map((b) => b.textContent.trim()),
        };
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        await wait(100);

        // ⑥ 拖文本文件进「全文」框（全自动面板）
        window.__pfAutoSet('story');
        await wait(250);
        const ta = document.querySelector('#autoText');
        const mkText = (name, type, body) => new File([body], name, { type });
        const dropFile = (el, file) => {
          const d = new DataTransfer();
          d.items.add(file);
          el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: d }));
        };
        dropFile(ta, mkText('chapter1.md', 'text/markdown', '雨夜的屋顶上他缓缓拔出刀。敌人从背后偷袭，他反手斩断刀锋。'.repeat(12)));
        await wait(600);
        res.textDrop = { len: ta.value.length, stat: document.querySelector('#autoStat')?.textContent || '' };
        dropFile(ta, mkText('script.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'x'));
        await wait(300);
        res.docReject = document.querySelector('#toast')?.textContent || '';
        window.__pfAutoSet('off');
        await wait(150);

        // ⑥ 大图预览
        window.__pfLightbox(0);
        await wait(250);
        const lb = document.querySelector('#lightbox');
        res.lightbox = {
          shown: !!lb,
          count: lb?.querySelector('#lbCount')?.textContent || '',
          acts: [...(lb?.querySelectorAll('.lb-acts button') || [])].length,
        };
        lb?.querySelector('[data-close]')?.click();
        await wait(120);
        res.lightboxClosed = !document.querySelector('#lightbox');
        return res;
      })()`);

      check('拖图片进画布 → 自动填入指针下那一格',
        out.dropped.includes('drop.png'), out.dropped.join(','));
      check('Ctrl+V 粘贴图片 → 同样入库', out.pasted.includes('paste.png'), out.pasted.join(','));
      check('气泡库的项可拖拽', out.bubDraggable === true);
      check('把气泡拖到画面上 → 生成气泡', out.bubbles >= 1, String(out.bubbles));
      check('右键某一格弹出我们自己的菜单（不是浏览器菜单）',
        out.ctx.shown && out.ctx.isOurs && out.ctx.title.includes('格'), `${out.ctx.title} · ${out.ctx.count} 项`);
      check('菜单里有常用的对齐/缩放项（≥12 项）', out.ctx.count >= 12, String(out.ctx.count));
      check('点「放大」真的改变了缩放',
        Number(out.zoom.after) > Number(out.zoom.before || 1), `${out.zoom.before} → ${out.zoom.after}`);
      check('右键输入框是文本菜单（复制/粘贴/全选）',
        out.textCtx.title === '文本' && out.textCtx.items.some((x) => x.includes('全选')), out.textCtx.items.join(' / '));
      check('候选/单图可以点开大图预览',
        out.lightbox.shown && /1\s*\/|第 1/.test(out.lightbox.count), out.lightbox.count);
      check('大图能关掉', out.lightboxClosed === true);
      check('原文档可以直接拖进「全文」框（不用点上传按钮）',
        out.textDrop.len > 100, String(out.textDrop.len) + ' 字');
      check('拖进来后自动估算页数', /页/.test(out.textDrop.stat), out.textDrop.stat);
      check('docx 这类读不了的格式会明确说清楚',
        /读不了|另存/.test(out.docReject), out.docReject);
      await shot('inbox');
    },
  },

  {
    name: 'auto-multipage',
    title: '㉝ 分镜自动多页：每页按自己那段挑版式 / 翻回来还是那一页的分镜 / 章节标题当页名',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?fresh=1&mode=pure');
      await page.ready();
      // 自造的一章（Windows 换行 + 章节标题 + 长段落），不用任何真人原稿
      const para = [
        '黄昏的钟声敲到第五下，港城的雾已经漫过了码头的石阶。炼金工坊的烟囱还在冒烟，鹅卵石路上积着一层湿亮的煤灰，圣堂那边飘来蜂蜡和乳香的味道。',
        '少年把药包揣进怀里，沿着墙根往家走。他数过柜台上的每一枚便士，数得很慢，怕人家以为他不老实。',
        '酒馆的门轴吱呀一响，麦酒和湿羊毛的热气扑出来。掌柜坐在高凳上抬了抬下巴，算是打过招呼。',
        '“我在水沟边捡的，”他把怀表放在柜台上，“丢的人该急了。”掌柜没接话，从柜台底下抽出一块干净的粗布。',
        '他推门出去的时候，雾忽然浓了起来，墙上出现一道道规整的刻痕，像是有人拿界尺量着划出来的。',
      ];
      const TEXT = '第一章　雾港与铜钟\r\n' + [0, 1, 2].map((k) => para.map((x) => x.replace('第五下', `第${'五六七'[k]}下`)).join('\r\n')).join('\r\n');
      // 每一页挑一段「只有这一页有」的 10 个字，用来认分镜表是不是这一页自己的
      const A = await import(pathToFileURL(join(ROOT, 'lib/auto.mjs')).href);
      const norm = (t) => t.replace(/第一章\s*雾港与铜钟/, '').replace(/[“”，。、\s]/g, '');
      const pagesText = A.splitTextIntoPages(TEXT, A.estimateLayout(TEXT).pages).filter(Boolean).map(norm);
      const expect = pagesText.map((t, i) => {
        for (let k = 0; k + 10 <= t.length; k++) {
          const w = t.slice(k, k + 10);
          if (pagesText.every((o, j) => j === i || !o.includes(w))) return w;
        }
        return t.slice(0, 10);
      });

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const api = window.__pfApi();
        // 模型「断网」：每一页都落到规则分镜（要验的就是规则怎么分）
        api.aiSplit = async () => { throw new Error('mock 断网'); };
        window.__pfAutoSet('story');
        await wait(200);
        document.querySelector('#autoText').value = ${JSON.stringify(TEXT)};
        document.querySelector('#btnAutoStart').click();
        for (let i = 0; i < 50 && !document.querySelector('#dangerSheet')?.open; i++) await wait(100);
        const ack = document.querySelector('#dangerAck');
        if (ack) { ack.checked = true; ack.dispatchEvent(new Event('change', { bubbles: true })); }
        document.querySelector('#dangerGo').click();
        for (let i = 0; i < 400; i++) {
          if ([...document.querySelectorAll('#autoLog .al-row')].some((r) => /自动结束|已停止|中断/.test(r.textContent))) break;
          await wait(100);
        }
        const log = [...document.querySelectorAll('#autoLog .al-row')].map((r) => r.textContent);
        const tabs = () => [...document.querySelectorAll('#pageTabs .pb-tab')];
        const pages = tabs().map((b) => ({ name: b.textContent.replace(/\\s+/g, ' ').trim(), tpl: (b.title.split(' · ')[1] || '').trim() }));
        const readings = [];
        for (const p of pages) readings.push((await api.template(p.tpl))?.reading);
        document.querySelector('#tabs [data-tab="script"]')?.click();
        const script = [];
        for (const i of [0, 1, pages.length - 1]) {
          tabs()[i]?.click();
          await wait(900);
          script.push([...document.querySelectorAll('#scriptList .sc-card')].map((c) => c.textContent).join(' ').replace(/[“”，。、\\s]/g, ''));
        }
        window.__pfAutoSet('off');
        return { log, pages, readings, script };
      })()`);

      const picks = out.log.filter((x) => /选到「/.test(x));
      check('分镜自动跑完，每一页都单独挑了版式', out.pages.length >= 3 && picks.length === out.pages.length,
        `${out.pages.length} 页 · ${picks.length} 次挑版式 · ${out.log.slice(-1)[0] || ''}`);
      check('连着的页不是同一套模板（整章都不重样）', new Set(out.pages.map((p) => p.tpl)).size === out.pages.length,
        out.pages.map((p) => p.tpl).join(' '));
      check('全章阅读方向一致（不会一页右起一页左起）', new Set(out.readings).size === 1, out.readings.join(' '));
      check('挑版式的理由写进日志（几个镜头 → 几格）', picks.every((x) => /个镜头 → 想要约 \d+ 格/.test(x)), picks[0] || '');
      check('章节标题不进格子，拿来当第 1 页的名字', /第一章 雾港与铜钟/.test(out.pages[0]?.name || '') && !out.script[0].includes('雾港与铜钟'), out.pages[0]?.name);
      const lastI = out.pages.length - 1;
      check('翻回第 1 页：分镜表是第 1 页自己的原文（以前按剧情框重算，几页全一样）', out.script[0].includes(expect[0]), expect[0]);
      check('第 2 页、最后一页也各是各的', out.script[1].includes(expect[1]) && !out.script[1].includes(expect[0]) && out.script[2].includes(expect[lastI])
        && !out.script[2].includes(expect[1]), `${expect[1]} · ${expect[lastI]}`);
      await shot('auto-multipage');
    },
  },

  {
    name: 'auto-mode',
    title: '㉔ 全自动模式：开关 / 全文面板 / 危险确认 / 批量队列',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.confirm = () => true; window.__pfAutoConfirm = true;
        const api = window.__pfApi();
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        let imgCalls = 0;
        api.imageGenerate = async () => { imgCalls++; await wait(60); return { ok: true, b64: png, provider: 'fake', size: '1024x1024', model: 'fake', refsUsed: 0, refsIgnored: 0 }; };

        const res = {};
        res.seg = [...document.querySelectorAll('#autoSeg button')].map((b) => b.dataset.auto);
        res.defaultMode = window.__pfAuto().mode;
        res.fabHiddenWhenOff = document.querySelector('#fabStack').classList.contains('hidden');

        window.__pfAutoSet('story');
        await wait(150);
        res.story = {
          panelVisible: !document.querySelector('#autoCard').classList.contains('hidden')
            && Math.round(document.querySelector('#autoPanel').getBoundingClientRect().height) > 100,
          plotHidden: document.querySelector('#plot').closest('.card').classList.contains('hidden'),
          topOverflow: (() => { const t = document.querySelector('.topbar'); return t.scrollWidth > t.clientWidth + 2; })(),
          fabVisible: !document.querySelector('#fabStack').classList.contains('hidden'),
          label: document.querySelector('#autoModeName').textContent,
        };

        // 估算
        document.querySelector('#autoText').value = '雨夜屋顶拔刀。敌人偷袭，反手斩断刀锋。两人在积水里僵持。'.repeat(20);
        document.querySelector('#btnAutoEstimate').click();
        await wait(150);
        res.estimate = document.querySelector('#autoStat').textContent;

        // 危险弹窗：未勾选禁用
        document.querySelector('#fabGenPage').click();
        await wait(200);
        res.danger = {
          shown: !!document.querySelector('#dangerSheet').open,
          goDisabled: document.querySelector('#dangerGo').disabled,
          hasAck: !!document.querySelector('#dangerAck'),
        };
        const ack = document.querySelector('#dangerAck');
        ack.checked = true;
        ack.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(80);
        res.dangerGoEnabled = !document.querySelector('#dangerGo').disabled;

        // 真跑：点继续 → 队列顺序生成
        document.querySelector('#dangerGo').click();
        await wait(2600);
        res.imagesAfter = Object.keys(window.__pfImages()).length;
        res.imgCalls = imgCalls;
        res.logLines = document.querySelectorAll('#autoLog .al-row').length;
        res.logHasDone = [...document.querySelectorAll('#autoLog .al-row')].some((r) => /完成/.test(r.textContent));

        window.__pfAutoSet('off');
        await wait(120);
        res.offRestored = document.querySelector('#fabStack').classList.contains('hidden');
        return res;
      })()`);

      check('顶栏开关三态（关闭 / 分镜 / 全自动）', out.seg.join(',') === 'off,story,full', out.seg.join(','));
      check('默认关闭，悬浮按钮不出现', out.defaultMode === 'off' && out.fabHiddenWhenOff === true);
      check('分镜模式：全自动面板出现、原剧情框收起',
        out.story.panelVisible && out.story.plotHidden, JSON.stringify(out.story));
      check('顶栏的开关不再溢出', out.story.topOverflow === false, String(out.story.topOverflow));
      check('悬浮按钮在分镜模式下出现', out.story.fabVisible === true);
      check('估算页数给出页数与格数', /页/.test(out.estimate) && /格/.test(out.estimate), out.estimate);
      check('危险弹窗出现，且未勾选时「继续」禁用', out.danger.shown && out.danger.goDisabled && out.danger.hasAck);
      check('勾选「我已知晓」后「继续」才可用', out.dangerGoEnabled === true);
      check('点继续后按队列逐格生成图片', out.imagesAfter >= 1 && out.imgCalls >= 1, `图 ${out.imagesAfter} 张 / 请求 ${out.imgCalls} 次`);
      check('前台日志记录了每一步', out.logLines >= 2 && out.logHasDone === true, `${out.logLines} 行`);
      check('切回关闭后悬浮按钮收起', out.offRestored === true);
      await shot('auto-mode');
    },
  },

  {
    name: 'ai-lines',
    title: '㉓ AI 写台词（单格 / 整页 / 自动挂气泡）',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();

      const out = await page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const api = window.__pfApi();
        const calls = [];
        api.aiLines = async (body) => {
          calls.push({ ids: body.ids, avoid: body.avoid || null });
          const lines = {};
          for (const id of body.ids) lines[id] = { text: '别追了，屋顶到头了。', kind: '台词', why: '收束情绪' };
          return { ok: true, lines, dropped: 0, missing: [] };
        };
        window.__pfSel('p1');
        await wait(120);
        const btns = ['#btnAiLine', '#btnAiLineReroll', '#btnAiLinesPage'].map((x) => {
          const b = document.querySelector(x); return b ? b.textContent.trim() : null;
        });
        const bubbleCount = () => document.querySelectorAll('#canvas svg g[data-bubble]').length;
        document.querySelector('#btnAiLine').click();
        await wait(400);
        const one = {
          textarea: (document.querySelector('#slotLine') || {}).value || '',
          why: (document.querySelector('#suggestText') || {}).textContent || '',
          fromAi: ((document.querySelector('#suggestFrom') || {}).textContent || '').includes('AI'),
          bubbles: bubbleCount(),
        };
        // 换一句：应把刚才那句作为 avoid 发出去
        document.querySelector('#btnAiLineReroll').click();
        await wait(400);
        const rerollAvoid = calls.length > 1 ? calls[1].avoid : null;
        const rerollBubbles = bubbleCount();
        // 整页：只写空着的格子
        document.querySelector('#btnAiLinesPage').click();
        await wait(500);
        const pageCall = calls[calls.length - 1];
        return {
          btns, one, rerollAvoid, rerollBubbles,
          pageIdsCount: pageCall ? pageCall.ids.length : 0,
          bubbles: bubbleCount(),
        };
      })()`);

      check('三个按钮都在（写这一格 / 换一句 / 写整页）',
        out.btns[0] === 'AI 写这一格' && out.btns[1] === '换一句' && out.btns[2] === 'AI 写整页', out.btns.join(' / '));
      check('单格：句子写进了输入框', out.one.textarea.includes('屋顶到头了'), out.one.textarea);
      check('单格：显示「为什么这样写」，来源标成 AI 思路',
        out.one.why.includes('收束') && out.one.fromAi === true, out.one.why);
      check('换一句：把上一句作为 avoid 发出去（不许重复）',
        !!out.rerollAvoid && Object.values(out.rerollAvoid).some((v) => String(v).includes('屋顶到头了')));
      check('整页：只写还没有句子的格子', out.pageIdsCount > 0 && out.pageIdsCount <= 6, String(out.pageIdsCount));
      // 以前这一步往气泡数组上挂字符串属性，画面上一个气泡都没有
      check('台词自动挂上气泡（单格 1 个）', out.one.bubbles === 1, `${out.one.bubbles} 个`);
      check('「换一句」只换气泡里的字，不会越堆越多', out.rerollBubbles === 1, `${out.rerollBubbles} 个`);
      check('整页写完每格都有气泡', out.bubbles === 6, `${out.bubbles} 个`);
      await shot('ai-lines');
    },
  },

  {
    name: 'prompt-source',
    title: '⑱ 提示词三源共存（规则 / AI / 自己写）+ 开头词保留 + 手机分镜表不重叠',
    async run(page, shot, { check }) {
      await page.viewport(1400, 980);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();
      await page.evaluate(`(() => {
        document.querySelector('#plot').value = '雨夜的屋顶上，他缓缓拔出刀；敌人从背后偷袭，他反手一刀斩断对方的刀锋，两人在积水里僵持。';
        document.querySelector('#btnMatch').click();
      })()`);
      await sleep(4500);

      const st = `(() => {
        const ta = document.querySelector('#slotPrompt');
        const sent = (document.querySelector('#slotPromptSent')?.textContent || '');
        return {
          state: document.querySelector('#promptState')?.textContent || '',
          value: (ta?.value || '').slice(0, 80),
          readOnly: !!ta?.readOnly,
          prefixOn: !!document.querySelector('#chkPrefix')?.checked,
          sentStart: sent.slice(0, 40),
          sent,
        };
      })()`;

      const rule = await page.evaluate(st);
      check('默认就是「规则切分」，且提示词里带着原文',
        rule.state === '规则切分' && /雨夜的屋顶上|缓缓拔出刀|背后偷袭/.test(rule.sent),
        rule.sent.slice(0, 70));
      check('规则模式下文本框只读（避免误改自动结果）', rule.readOnly === true);

      // 切「自己写」
      await page.evaluate(`document.querySelector('#promptSrc [data-src="mine"]').click()`);
      await sleep(500);
      await page.evaluate(`(() => {
        const ta = document.querySelector('#slotPrompt');
        ta.value = 'he stands on the wet rooftop, rain, blade drawn';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await sleep(700);
      const mine = await page.evaluate(st);
      check('切到「自己写」后可以编辑', mine.readOnly === false && mine.state === '自己写');
      check('自己写的内容 + 形状开头词一起进最终提示词（开头词没被丢掉）',
        mine.sent.includes('he stands on the wet rooftop') && mine.sent.indexOf('he stands') > 30,
        mine.sentStart);

      // 关掉开头词
      await page.evaluate(`(() => {
        const c = document.querySelector('#chkPrefix');
        c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(600);
      const noPrefix = await page.evaluate(st);
      check('关掉「带开头词」后提示词从自己的话开始',
        noPrefix.sent.startsWith('he stands on the wet rooftop'), noPrefix.sentStart);

      // 切回规则：规则版仍然在（三份共存，不是覆盖）
      await page.evaluate(`document.querySelector('#promptSrc [data-src="rule"]').click()`);
      await sleep(600);
      const back = await page.evaluate(st);
      check('切回「规则切分」规则版还在（三源共存）',
        /雨夜的屋顶上|缓缓拔出刀|背后偷袭/.test(back.sent), back.sent.slice(0, 60));
      await shot('prompt-source');

      // 手机上的分镜表：卡片不重叠、底栏不压住最后一张卡
      await page.viewport(430, 900);
      await page.goto('/?perf=1&fresh=1&tpl=jp-shonen-3tier&slot=p1');
      await page.ready();
      await page.evaluate(`(() => {
        document.body.dataset.view = 'sheet';
        [...document.querySelectorAll('#tabs button')].find((b) => b.dataset.tab === 'script').click();
      })()`);
      await sleep(900);
      const mob = await page.evaluate(`(() => {
        const cards = [...document.querySelectorAll('#scriptList .sc-card')];
        const r = cards.map((c) => c.getBoundingClientRect());
        let overlap = 0;
        for (let i = 0; i < r.length - 1; i++) if (r[i].bottom > r[i + 1].top + 1) overlap++;
        const pr = cards[0]?.querySelector('.pr');
        const cs = pr ? getComputedStyle(pr) : null;
        const last = cards.at(-1)?.getBoundingClientRect();
        const bar = document.querySelector('#tabbar')?.getBoundingClientRect();
        return {
          n: cards.length, overlap,
          clamp: cs ? (cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp')) : '',
          overflow: cs ? cs.overflow : '',
          lastBottom: last ? Math.round(last.bottom) : 0,
          barTop: bar ? Math.round(bar.top) : 0,
          listPad: getComputedStyle(document.querySelector('#scriptList')).paddingBottom,
        };
      })()`);
      check('手机分镜表：卡片之间没有重叠', mob.overlap === 0, `${mob.n} 张卡`);
      // 注：Chrome 128+ 用 -webkit-line-clamp 时计算值报 flow-root，所以判 clamp + overflow，不判 display
      check('提示词框按行截断（不再在字中间切断）',
        /^[1-9]\d*$/.test(String(mob.clamp)) && mob.overflow === 'hidden',
        `clamp=${mob.clamp} overflow=${mob.overflow}`);
      check('列表给底栏留了空间（最后一张卡不被压住）',
        parseFloat(mob.listPad) > 40, `padding-bottom=${mob.listPad}`);
      await shot('script-mobile-sheet');
    },
  },
];

/* ------------------------------------------------------------------ 起浏览器 */
/** 起一个 headless Chrome 并连上它的当前页；用完记得 close() */
export async function launch({ width = 1440, height = 900 } = {}) {
  // 每个进程一份独立的临时配置目录（分片并行时同一毫秒启动的几个 Chrome 以前会撞到同一个目录、互相串状态）
  const profile = mkdtempSync(join(tmpdir(), 'pf-visual-'));
  const port = await freePort();
  const exe = findChrome();
  const chrome = spawn(exe, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--hide-scrollbars', '--force-color-profile=srgb', '--disable-gpu',
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: 'ignore' });
  const page = await Page.attach(port);
  const close = () => {
    page.close();
    try { chrome.kill(); } catch { /* ignore */ }
  };
  return { page, chrome, port, close };
}

/* ------------------------------------------------------------------ 主流程 */
async function main() {
  let picked = SHOW
    ? scenarios.filter((s) => SHOW.some((f) => s.name.includes(f) || s.title.includes(f)))
    : scenarios;

  if (SHARD) {
    // 按"预计耗时"做负载均衡：重的（含多个 goto/等待的）先分，避免某一片特别慢
    const weightOf = (sc) => {
      const src = String(sc.run);
      return 1 + (src.match(/page\.goto|\.viewport\(|page\.ready\(|wait\(|sleep\(/g) || []).length * 0.35;
    };
    const buckets = Array.from({ length: SHARD.total }, () => ({ items: [], weight: 0 }));
    [...picked]
      .map((sc) => ({ sc, w: weightOf(sc) }))
      .sort((a, b) => b.w - a.w)
      .forEach(({ sc, w }) => {
        const lightest = buckets.reduce((m, b) => (b.weight < m.weight ? b : m), buckets[0]);
        lightest.items.push(sc);
        lightest.weight += w;
      });
    picked = buckets[SHARD.index - 1].items;
    console.log(`[分片 ${SHARD.index}/${SHARD.total}] ${picked.length} 个场景`);
  }

  if (!picked.length) {
    console.error('没有匹配的场景。可选：' + scenarios.map((s) => s.name).join(', '));
    process.exit(2);
  }

  let session = null;
  let fatal = null;
  const report = [];

  try {
    await mkdir(OUT_DIR, { recursive: true });
    session = await launch();
    const page = session.page;

    if (I18N_LANG) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: I18N_COLLECTOR });
    for (const sc of picked) {
      const r = reporter(sc);
      try {
        await sc.run(page, (name) => page.shot(name), r);
      } catch (e) {
        r.check('场景跑完没报错', false, e.message);
      }
      report.push(r);
      if (I18N_LANG) await harvestMissing(page);
      // 场景之间清掉 localStorage，免得上一个场景记的折叠状态影响下一个
      await page.evaluate('localStorage.clear()').catch(() => {});
    }
    const errs = page.errors().filter((t) => !/favicon|Failed to load resource/i.test(t));
    if (errs.length) {
      const r = reporter({ title: '页面有没有报错' });
      r.check('控制台没有红色错误', false, errs.slice(0, 3).join(' | '));
      report.push(r);
    }
  } catch (e) {
    fatal = e;
  } finally {
    if (I18N_LANG && session) {
      await harvestMissing(session.page);
      const file = join(OUT_DIR, `i18n-missing-${I18N_LANG}${SHARD ? '-' + SHARD.index : ''}.json`);
      await writeFile(file, JSON.stringify([...I18N_MISSING.keys()].sort(), null, 1));
      console.log(`\n[翻译覆盖率] ${I18N_LANG}：还有 ${I18N_MISSING.size} 条中文没翻 → ${file}`);
    }
    session?.close();
  }

  let failed = 0;
  for (const r of report) {
    console.log(`\n── ${r.scenario.title} ${'─'.repeat(Math.max(0, 46 - r.scenario.title.length))}`);
    for (const row of r.rows) {
      if (!row.ok) failed++;
      console.log(`  ${row.ok ? 'PASS' : 'FAIL'}  ${row.label}${row.detail ? `  —  ${row.detail}` : ''}`);
    }
  }
  const total = report.reduce((n, r) => n + r.rows.length, 0);
  console.log(`\n${failed ? '❌' : '✅'}  ${total - failed}/${total} 项通过 · 截图在 out/shots/`);
  if (fatal) {
    console.error('\n崩了：' + fatal.message);
    process.exit(1);
  }
  process.exit(failed ? 1 : 0);
}

export { Page, PROBE, OUT_DIR, BASE };

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();

/**
 * svg.mjs — 模板渲染器（服务端与浏览器共用同一份实现，保证导出/预览完全一致）
 *
 * 输出「镂空模板」：只有格子轮廓，格子内可选嵌入图片。
 * 图片按 clipPath 裁切，因此任何矩形图片塞进任意斜切格都会自然贴合。
 */
import { polyPathD, polyClipCSS, DEFAULT_GUTTER } from './geometry.mjs';
import { ROLES } from './taxonomy.mjs';
import { bubbleSVG } from './bubbles.mjs';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n = (v) => Math.round(v * 100) / 100;
let UID = 0; // 每个 SVG 实例独立的 id 前缀，避免同页面多个 SVG 的 clipPath 互相串台

const FRAME_STYLE = {
  ink:      { w: 5.5, color: '#111111' },   // 日式墨线
  bold:     { w: 8,   color: '#0a0a0a' },   // 国漫重框
  hairline: { w: 2.2, color: '#2b2b2b' },   // 细线
  none:     { w: 0,   color: 'transparent' }, // 韩漫无框
};

/**
 * 计算图片在某一格内的摆放（cover / contain + 缩放 + 平移）
 * @returns {{x,y,w,h,rotate,cx,cy}}
 */
export function imageLayout(slot, img = {}) {
  const zoom = img.zoom ?? 1;
  const mode = img.mode || 'cover';
  const iw = img.iw || 0, ih = img.ih || 0;
  const cx = slot.x + slot.w / 2 + (img.panX ?? 0);
  const cy = slot.y + slot.h / 2 + (img.panY ?? 0);
  if (!iw || !ih) {
    return { x: slot.x, y: slot.y, w: slot.w, h: slot.h, cx, cy, rotate: img.rotate ?? 0, unknown: true };
  }
  let s = mode === 'contain' ? Math.min(slot.w / iw, slot.h / ih) : Math.max(slot.w / iw, slot.h / ih);
  s *= zoom;
  const dw = iw * s, dh = ih * s;
  return { x: cx - dw / 2, y: cy - dh / 2, w: dw, h: dh, cx, cy, rotate: img.rotate ?? 0 };
}

/**
 * 一格图片要写进 <image> 的属性（渲染和「热路径补丁」共用这一份，
 * 保证拖动中改的属性跟整页重绘算出来的完全一致，松手后不会跳一下）
 */
export function imageAttrs(slot, img) {
  const L = imageLayout(slot, img);
  return {
    x: n(L.x), y: n(L.y), width: n(L.w), height: n(L.h),
    preserveAspectRatio: L.unknown ? 'xMidYMid slice' : 'none',
    rotate: L.rotate ? `rotate(${n(L.rotate)} ${n(L.cx)} ${n(L.cy)})` : '',
  };
}

function slotHighlight(s, isSel, strokeW, ui, bg) {
  const d = polyPathD(s.poly);
  return `<path d="${d}" fill="${isSel ? ui : '#000'}" fill-opacity="${isSel ? 0.05 : 0.03}" ` +
    `stroke="${ui}" stroke-opacity="${isSel ? 1 : 0.55}" stroke-width="${n(Math.max(3, strokeW * 1.25))}" stroke-linejoin="miter"/>` +
    (isSel ? s.poly.map(([x, y]) =>
      `<circle cx="${n(x)}" cy="${n(y)}" r="${n(strokeW * 1.05)}" fill="${bg}" stroke="${ui}" stroke-width="${n(strokeW * 0.55)}"/>`).join('') : '');
}

/**
 * 选中 / 悬停高亮的标记（编辑器热路径：换选中 / 悬停时只重画这一层，参数同 renderTemplateSVG）。
 * 悬停的正好是选中格时只画选中。返回 { hover, sel } 两段标记。
 */
export function highlightMarkup(tpl, o = {}) {
  const fs = FRAME_STYLE[o.frame || tpl.frame || 'ink'] || FRAME_STYLE.ink;
  const strokeW = fs.w * (o.strokeScale ?? 1);
  const ui = o.uiAccent || o.accent || '#d0342c';
  const bg = o.bg || '#ffffff';
  const byId = (id) => (id ? tpl.slots.find((x) => x.id === id) || null : null);
  const sel = byId(o.selectedId);
  const hov = o.hoverId && o.hoverId !== o.selectedId ? byId(o.hoverId) : null;
  return {
    hover: hov ? slotHighlight(hov, false, strokeW, ui, bg) : '',
    sel: sel ? slotHighlight(sel, true, strokeW, ui, bg) : '',
  };
}

/**
 * 渲染整页 SVG
 * @param {object} tpl  finalizeTemplate 后的模板
 * @param {object} o    {width, frame, strokeScale, bg, images, showNumbers, showRoles, showGuides, ink, accent, uiAccent}
 */
/** 凸多边形在水平线 y 处的左右边界；线不经过多边形时返回 null */
function spanAt(poly, y) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    if ((y1 - y) * (y2 - y) > 0) continue;
    if (y1 === y2) { lo = Math.min(lo, x1, x2); hi = Math.max(hi, x1, x2); continue; }
    const x = x1 + ((y - y1) * (x2 - x1)) / (y2 - y1);
    lo = Math.min(lo, x); hi = Math.max(hi, x);
  }
  return lo <= hi ? [lo, hi] : null;
}

/** y0…y1 这条横带里格子内部的左右边界（上、中、下三条线取最窄处） */
function bandSpan(poly, y0, y1) {
  if (!Array.isArray(poly) || poly.length < 3) return null;
  const spans = [spanAt(poly, y0), spanAt(poly, (y0 + y1) / 2), spanAt(poly, y1)].filter(Boolean);
  if (!spans.length) return null;
  return [Math.max(...spans.map((x) => x[0])), Math.min(...spans.map((x) => x[1]))];
}

export function renderTemplateSVG(tpl, o = {}) {
  const page = tpl.page;
  const width = o.width || 1000;
  const height = Math.round((width * page.h) / page.w);
  const frameKey = o.frame || tpl.frame || 'ink';
  const fs = FRAME_STYLE[frameKey] || FRAME_STYLE.ink;
  const strokeW = fs.w * (o.strokeScale ?? 1);
  const ink = o.ink || fs.color;
  // 无框模板的 ink 是 transparent：文字、气泡描边不能跟着透明
  const solidInk = !ink || ink === 'transparent' || ink === 'none' ? '#111111' : ink;
  const accent = o.accent || '#d0342c';
  // 编辑器界面色（选中框 / 格号 / 参考线）；气泡等「会导出的内容」仍用 accent
  const ui = o.uiAccent || accent;
  const bg = o.bg || '#ffffff';
  const showNumbers = !!o.showNumbers;
  const showRoles = !!o.showRoles;
  const images = o.images || {};
  const selectedId = o.selectedId || null;
  const hoverId = o.hoverId || null;
  const fontStack = "-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Hiragino Sans GB','Segoe UI','Microsoft YaHei UI','Microsoft YaHei','Noto Sans CJK SC',sans-serif";
  const uid = o.idPrefix || `pf${++UID}`;

  const defs = [];
  const body = [];

  const slots = [...tpl.slots].sort((a, b) => (a.over === b.over ? a.order - b.order : a.over ? 1 : -1));

  for (const s of slots) {
    const d = polyPathD(s.poly);
    const cid = `${uid}-${s.id}`;
    defs.push(`<clipPath id="clip-${esc(cid)}"><path d="${d}"/></clipPath>`);

    const img = images[s.id];
    if (img && img.href) {
      // data-slot 是给浏览器的热路径用的：拖动/缩放时只改这一个节点的几何属性，
      // 不用把整页（含 base64）重新拼一遍字符串
      const a = imageAttrs(s, img);
      const href = String(img.href);
      body.push(
        `<g clip-path="url(#clip-${esc(cid)})">` +
        `<rect x="${n(s.x)}" y="${n(s.y)}" width="${n(s.w)}" height="${n(s.h)}" fill="${esc(o.mat || '#111')}"/>` +
        `<image data-slot="${esc(s.id)}" x="${a.x}" y="${a.y}" width="${a.width}" height="${a.height}" preserveAspectRatio="${a.preserveAspectRatio}" ` +
        `href="${esc(href)}"${a.rotate ? ` transform="${a.rotate}"` : ''}/></g>`
      );
    } else if (o.showEmptyTint !== false) {
      // 镂空状态：淡淡的地子，方便看出格子形状
      body.push(`<path d="${d}" fill="#f6f6f4" fill-opacity="0"/>`);
    }

    if (strokeW > 0 && !s.borderless) {
      if (s.over) {
        // 叠盖插入格：先描一圈白边把它从底格里「抬」出来
        body.push(`<path d="${d}" fill="none" stroke="${bg}" stroke-width="${n(strokeW * 2.6)}" stroke-linejoin="miter"/>`);
      }
      body.push(`<path d="${d}" fill="none" stroke="${ink}" stroke-width="${n(strokeW)}" stroke-linejoin="miter" stroke-linecap="square"/>`);
    } else if (o.slotOutline !== false) {
      // 无框 / 裸格（韩式 webtoon、少女漫留白格）：虚线参考轮廓，让「镂空格」可见
      body.push(`<path d="${d}" fill="none" stroke="#8a8a86" stroke-opacity="0.6" stroke-width="2" stroke-dasharray="12 10" stroke-linejoin="miter"/>`);
    }

    if (!o.highlightLayer && (selectedId === s.id || hoverId === s.id)) body.push(slotHighlight(s, selectedId === s.id, strokeW, ui, bg));

    if (showNumbers) {
      // 紧凑格号：小圆徽标，贴在格子左上角内侧。
      // 斜切格的外接矩形左上角在邻格里面：按这一横带里格子真正的左边界放（以前「5」号常常画进了 4 号格）
      const r = Math.max(11, Math.min(19, Math.min(s.w, s.h) * 0.095));
      const cy = s.y + r + Math.max(5, s.h * 0.02);
      const band = bandSpan(s.poly, cy - r, cy + r);
      const cx = (band ? band[0] : s.x) + r + Math.max(5, s.w * 0.02);
      body.push(
        `<g><circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="#ffffff" fill-opacity="0.9" stroke="${esc(ui)}" stroke-width="${n(Math.max(1.6, r * 0.16))}"/>` +
        `<text x="${n(cx)}" y="${n(cy + r * 0.36)}" text-anchor="middle" font-family="${fontStack}" font-size="${n(r * 1.12)}" font-weight="600" fill="${esc(ui)}">${s.order}</text></g>`
      );
    }
    // 放得下才标角色名，避免小格糊成一团；字号整页统一（以前按外接矩形宽度算，斜切格的字忽大忽小）
    const role = ROLES[s.role];
    const text = role ? role.zh : s.role;
    // 标签底宽要按"字宽"算，不能只按字数：中文全角 1em、英文约 0.56em。
    // 以前按 0.98em × 字数 算，切成英文后底框会明显偏窄/偏宽，文字被边框穿过。
    const textW = [...String(text)].reduce((w, ch) => {
      if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) return w + 1;
      if (ch === ' ') return w + 0.3;
      return w + 0.56;
    }, 0);
    let fsz = Math.max(13, Math.min(20, tpl.page.w * 0.018));
    const by0 = s.y + s.h - fsz * 1.9;
    // 斜切格：按标签那一横带里格子真正的左右边界放，放不下就缩字，再放不下就不标
    const lband = bandSpan(s.poly, by0, by0 + fsz * 1.55);
    const inset = Math.max(6, s.w * 0.02);
    const room = lband ? lband[1] - lband[0] - inset * 2 : s.w - inset * 2;
    if (textW * fsz + fsz * 0.9 > room) fsz = Math.max(11, room / (textW + 0.9));
    if (showRoles && s.h > 165 && textW * fsz + fsz * 0.9 <= room) {
      // 无框模板的 ink 是 transparent，标签文字不能跟着透明
      const labelInk = !ink || ink === 'transparent' || ink === 'none' ? '#1d1d1f' : ink;
      const pad = fsz * 0.45;
      const tw = textW * fsz + pad * 2;
      const by = s.y + s.h - fsz * 1.9;
      const bx = (lband ? lband[0] : s.x) + inset;
      body.push(
        `<g class="slot-label" opacity="0.94"><rect class="slot-label-bg" data-pad="${n(pad)}" x="${n(bx)}" y="${n(by)}" width="${n(tw)}" height="${n(fsz * 1.55)}" rx="${n(fsz * 0.4)}" fill="#ffffff" fill-opacity="0.9" stroke="${esc(labelInk)}" stroke-opacity="0.3" stroke-width="${n(fsz * 0.06)}"/>` +
        `<text class="slot-label-tx" x="${n(bx + pad)}" y="${n(by + fsz * 1.12)}" font-family="${fontStack}" font-size="${n(fsz)}" fill="${esc(labelInk)}" fill-opacity="0.85">${esc(text)}</text></g>`
      );
    }
  }

  // 编辑器用：选中 / 悬停高亮放在独立的一层（所有格子之上、气泡之下），
  // 浏览器换选中 / 悬停时只重画这一层（以前鼠标每划过一格就把整页 SVG 连图片一起重拼一遍）
  let hl = '';
  if (o.highlightLayer) {
    const h = highlightMarkup(tpl, o);
    hl = `<g data-hl-layer="1" pointer-events="none"><g data-hl="hover">${h.hover}</g><g data-hl="sel">${h.sel}</g></g>`;
  }

  const guides = o.showGuides
    ? `<g stroke="${esc(ui)}" stroke-opacity="0.35" stroke-dasharray="6 6" stroke-width="1.5" fill="none">` +
      `<rect x="${tpl.margin}" y="${tpl.margin}" width="${n(page.w - tpl.margin * 2)}" height="${n(page.h - tpl.margin * 2)}"/></g>`
    : '';

  // 气泡 / 文字框（画在最上层，导出时一起走）
  // data-bubble / data-x / data-y：浏览器拖动气泡时只给这个 <g> 加 translate，
  // 不用整页重绘（data-x/y 记的是「烤进标记里的原始位置」）
  const bubbles = [];
  for (const b of (o.overlays || [])) {
    const inner = [];
    if (o.selectedBubbleId === b.id) {
      inner.push(`<rect x="${n(b.x - 6)}" y="${n(b.y - 6)}" width="${n(b.w + 12)}" height="${n(b.h + 12)}" ` +
        `fill="none" stroke="${esc(ui)}" stroke-width="2.5" stroke-dasharray="10 7" opacity="0.85"/>`);
    }
    inner.push(bubbleSVG(b, { ink: solidInk, accent, fontStack, bg }));
    // translate="no"：气泡里是作者写的台词（作品内容），界面换语言时不能跟着被翻
    bubbles.push(`<g data-bubble="${esc(b.id)}" data-x="${n(b.x)}" data-y="${n(b.y)}" translate="no">${inner.join('')}</g>`);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${page.w} ${page.h}" ` +
    `shape-rendering="geometricPrecision" style="background:${bg}">` +
    `<rect x="0" y="0" width="${page.w}" height="${page.h}" fill="${bg}"/>` +
    (defs.length ? `<defs>${defs.join('')}</defs>` : '') +
    guides + body.join('') + hl + bubbles.join('') + `</svg>`;
}

/** 仅供 API 输出的辅助信息：每格的 clip-path / 尺寸建议 */
export function slotMeta(tpl, s) {
  const role = ROLES[s.role] || { zh: s.role, shot: s.role, hint: '', prompt: '' };
  return {
    id: s.id,
    order: s.order,
    role: s.role,
    roleZh: role.zh,
    shot: role.shot,
    hint: role.hint,
    aspect: s.aspect,
    aspectLabel: ratioLabel(s.w, s.h),
    size: { w: s.w, h: s.h },
    areaPct: s.area,
    box: { x: s.x, y: s.y, w: s.w, h: s.h },
    poly: s.poly,
    clipPath: polyClipCSS(s.poly, tpl.page),
    px: {
      // 按 A4 300dpi / 目标导出宽度给出的建议像素
      atWidth: (W) => ({ w: Math.round((s.w / tpl.page.w) * W), h: Math.round((s.h / tpl.page.w) * W) }),
    },
  };
}

/** 将格子的宽高比换算成最接近的常用画幅 */
export function ratioLabel(w, h) {
  const r = w / h;
  const table = [
    [1 / 2, '1:2'], [9 / 16, '9:16'], [2 / 3, '2:3'], [3 / 4, '3:4'], [4 / 5, '4:5'],
    [1, '1:1'], [5 / 4, '5:4'], [4 / 3, '4:3'], [3 / 2, '3:2'], [16 / 9, '16:9'],
    [2, '2:1'], [5 / 2, '5:2'], [3, '3:1'], [4, '4:1'],
  ];
  let best = table[0], bd = Infinity;
  for (const [v, lab] of table) {
    const d = Math.abs(Math.log(r / v));
    if (d < bd) { bd = d; best = [v, lab]; }
  }
  return `${best[1]} (${r.toFixed(2)})`;
}

export { DEFAULT_GUTTER };

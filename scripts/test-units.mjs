/**
 * 纯函数单测（不启服务器、不连模型）：node scripts/test-units.mjs
 * 现在主要盯生图尺寸映射 —— 尺寸选错是最常见的一类「接口 400」。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { estimateLayout, splitTextIntoPages, buildAutoSteps, imageQueueForPage, imageQueueAll, estimateCostHint, MAX_AUTO_PAGES } from '../lib/auto.mjs';
import { fitImageSize, resolveEndpoint, resolveImageEndpoint, baseRoot, isVersionedBase, chatErrorHint, normalizeCfg, imageHttpError, planImageRequest, imageRoute, normalizeLineItems } from '../lib/llm-core.mjs';
import { BUBBLES, BUBBLE_IDS, bubbleSVG, pickBubbleForText } from '../lib/bubbles.mjs';
import { splitClauses, assignSegments, buildPlan, matchTemplates, filterTemplatesByGenre, isGenreTag, GENRE_TAGS } from '../lib/matcher.mjs';
import { TEMPLATES } from '../lib/library.mjs';
import { analyzePlot } from '../lib/matcher.mjs';

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const ok = got === want;
  if (ok) pass++; else fail++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}  → ${got}${ok ? '' : `（期望 ${want}）`}`);
};
const ok = (label, cond, extra = '') => {
  if (cond) pass++; else fail++;
  console.log(`  ${cond ? '✅' : '❌'} ${label}${extra ? '  ' + extra : ''}`);
};

console.log('\nOpenAI 各家认的尺寸枚举');

// gpt-image-1：只认 1024x1024 / 1536x1024 / 1024x1536，喂 1792x1024 会 400
const GI = 'gpt-image-1';
for (const [want, size] of [
  ['1536x1024', '1792x1024'], ['1536x1024', '1280x1024'], ['1536x1024', '1536x1024'],
  ['1024x1536', '1024x1792'], ['1024x1536', '864x1152'], ['1024x1024', '1024x1024'],
  ['1024x1024', '1280x1200'],
]) eq(`gpt-image-1 ${size}`, fitImageSize('openai', size, GI), want);
ok('gpt-image-1 从不给 1792x1024', !['1792x1024', '1024x1792'].includes(fitImageSize('openai', '1792x1024', GI)));
ok('快照名也认（gpt-image-1-2025-04-15）', fitImageSize('openai', '1792x1024', 'gpt-image-1-2025-04-15') === '1536x1024');

// dall-e-3：只认三档，且不接受 1536x1024
const D3 = 'dall-e-3';
eq('dall-e-3 全景横', fitImageSize('openai', '1792x1024', D3), '1792x1024');
eq('dall-e-3 竖长', fitImageSize('openai', '1024x1792', D3), '1024x1792');
eq('dall-e-3 方', fitImageSize('openai', '1024x1024', D3), '1024x1024');
ok('dall-e-3 从不给 1536x1024', fitImageSize('openai', '1536x1024', D3) !== '1536x1024');

// dall-e-2：只有方的
eq('dall-e-2 竖图也回方格', fitImageSize('openai', '1024x1792', 'dall-e-2'), '1024x1024');

// 认不出模型：沿用旧的三档猜测，别把第三方兼容服务商搞崩
eq('未知模型 横', fitImageSize('openai', '1792x1024', 'some-model'), '1792x1024');
eq('未知模型 竖', fitImageSize('openai', '1024x1792', ''), '1024x1792');
eq('未知模型 不传模型', fitImageSize('openai', '1280x1024'), '1024x1024');

console.log('\n硅基流动 / Stability');
ok('硅基流动给合法枚举', ['1024x1024', '768x1024', '1024x768', '1280x720', '720x1280', '1152x864', '864x1152']
  .includes(fitImageSize('siliconflow', '1792x1024')));
eq('硅基流动 横长', fitImageSize('siliconflow', '1792x1024'), '1280x720');
eq('硅基流动 竖长', fitImageSize('siliconflow', '1024x1792'), '720x1280');
eq('Stability 用比例', fitImageSize('stability', '1792x1024'), '16:9');
eq('Stability 竖屏', fitImageSize('stability', '1024x1792'), '9:16');

console.log('\n乱七八糟的输入不许崩');
ok('空尺寸回默认', typeof fitImageSize('openai', '', GI) === 'string');
ok('坏尺寸回默认', fitImageSize('openai', 'abc', GI) === '1024x1024');
ok('× 与 * 也认', fitImageSize('openai', '1792×1024', GI) === '1536x1024');


console.log('\n气泡库：种类够多，且能按内容挑');
ok('气泡种类 ≥ 30', BUBBLE_IDS.length >= 30, BUBBLE_IDS.length + ' 种');
ok('每种都有中文名与提示', BUBBLE_IDS.every((id) => BUBBLES[id].zh && BUBBLES[id].hintZh));
ok('每种都能渲染出非空 SVG', BUBBLE_IDS.every((id) => {
  const svg = bubbleSVG({ type: id, x: 10, y: 10, w: 200, h: 120, text: '测试' }, {});
  return svg.length > 40 && svg.includes('<path') || svg.includes('<rect') || svg.includes('<ellipse');
}));
eq('拟声词 → 拟声牌', pickBubbleForText('砰！').type, 'note-sign');
eq('感叹号/喊叫 → 喊叫泡', pickBubbleForText('你竟敢拦我！').type, 'burst-spike');
eq('低语 → 波纹泡', pickBubbleForText('小声说：别出声……').type, 'whisper-wavy');
eq('心里想 → 思考泡', pickBubbleForText('心想：也许还有机会').type, 'thought-dashed');
eq('回忆 → 回忆框', pickBubbleForText('三年前的那个夏天').type, 'note-flashback');
eq('电话 → 屏幕泡', pickBubbleForText('电话那头：喂？').type, 'note-phone');
eq('旁白 → 旁白框', pickBubbleForText('旁白：第二天清晨').type, 'narration-box');
eq('短句 → 胶囊泡', pickBubbleForText('好').type, 'talk-capsule');
eq('长句 → 椭圆泡', pickBubbleForText('那就这样子吧，我们明天在门口见，别迟到了').type, 'talk-ellipse');
ok('空内容也有推荐（按景别）', !!pickBubbleForText('', { role: 'reaction' }).type);
ok('挑出来的类型都是真的存在', ['砰！', '你！', '小声……', '心想', '三年前', '电话', '旁白', '好', '长句子'.repeat(3)]
  .every((t) => BUBBLE_IDS.includes(pickBubbleForText(t).type)));


console.log('\n原文切分：规则模式也要把文章内容落到每格');
const plot = '雨夜的屋顶上，他缓缓拔出刀；敌人从背后偷袭，他反手一刀斩断对方的刀锋，两人在积水里僵持。';
const parts = splitClauses(plot);
ok('按句号/分号切开', parts.length === 2, parts.length + ' 句');
const seg = assignSegments(parts, 6);
ok('句子不够时按逗号切细，尽量填满', seg.filter(Boolean).length >= 5, seg.filter(Boolean).length + '/6 格有内容');
ok('切分保持原顺序、不丢句子', seg.join('').includes('雨夜的屋顶上')
  && seg.join('').includes('两人在积水里僵持'), seg.join(' / '));
ok('不编造内容：拼回去等于原文（去掉标点）', (() => {
  const strip = (x) => x.replace(/[，。；、,\s]/g, '');
  return strip(seg.join('')) === strip(plot);
})(), seg.join(''));

const longer = '第一幕：雨夜屋顶，他拔刀。第二幕：敌人偷袭。第三幕：反手斩断刀锋。第四幕：积水僵持。第五幕：收刀。第六幕：转身离开。第七幕：天亮。';
const seg7 = assignSegments(splitClauses(longer), 3);
ok('句子比格子多时按字数合并，且一格不漏', seg7.length === 3 && seg7.every(Boolean), seg7.map((x) => x.length).join('/'));

const tpl = TEMPLATES.find((t) => t.id === 'jp-shonen-3tier') || TEMPLATES[0];
const a = analyzePlot(plot, {});
const plan = buildPlan(tpl, a, { pageWidth: 1600, plot });
const withContent = plan.panels.filter((x) => x.content);
ok('buildPlan 把原文写进每格 content', withContent.length >= 2,
  plan.panels.map((x) => (x.content ? '有' : '空')).join(''));
ok('提示词里出现原文（中文版）', plan.panels[0].promptZh.includes('雨夜的屋顶上'), plan.panels[0].promptZh.slice(0, 60));
ok('提示词里出现原文（英文版 subject）', plan.panels[0].promptEn.includes('subject:'), plan.panels[0].promptEn.slice(-90));
ok('可复制的提示词里不再有 {{占位符}}', !/\{\{/.test(JSON.stringify(plan.panels)), '');
ok('没分到内容的格子用节拍提示兜底（不留空）',
  plan.panels.filter((x) => !x.content).every((x) => x.promptZh.includes('画面：')), '');

/* ------------------------------------------------------------------ *
 * 端点拼接：这类 bug 很隐蔽 —— 界面上看不出问题，只回报 404。
 * 真实踩过的坑：火山方舟是 /api/v3，只认 /v1 会拼成 /api/v3/v1/...；
 * 用户把完整端点粘进 Base URL 时，聊天和生图会各自拼错。
 * ------------------------------------------------------------------ */
const cfgOf = (baseUrl, extra = {}) => ({ baseUrl, protocol: 'openai', imageProvider: 'openai', ...extra });

ok('版本段识别：/api/v3 算已带版本',
  isVersionedBase('https://ark.cn-beijing.volces.com/api/v3') === true);
ok('版本段识别：裸域名不算',
  isVersionedBase('https://api.openai.com') === false);
ok('baseRoot 把完整生图端点截回版本段',
  baseRoot('https://ark.cn-beijing.volces.com/api/v3/images/generations')
    === 'https://ark.cn-beijing.volces.com/api/v3',
  baseRoot('https://ark.cn-beijing.volces.com/api/v3/images/generations'));
ok('baseRoot 保留 /v1（不误删）',
  baseRoot('https://api.siliconflow.cn/v1') === 'https://api.siliconflow.cn/v1');

ok('火山方舟 chat 端点 = /api/v3/chat/completions',
  resolveEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3'))
    === 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
  resolveEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3')));
ok('火山方舟 image 端点 = /api/v3/images/generations',
  resolveImageEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3'))
    === 'https://ark.cn-beijing.volces.com/api/v3/images/generations',
  resolveImageEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3')));
ok('粘了完整生图端点时，chat 端点仍然正确',
  resolveEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3/images/generations'))
    === 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
ok('裸域名补 /v1（OpenAI 官方）',
  resolveEndpoint(cfgOf('https://api.openai.com')) === 'https://api.openai.com/v1/chat/completions');
ok('已带 /v1 不重复补',
  resolveEndpoint(cfgOf('https://api.deepseek.com/v1')) === 'https://api.deepseek.com/v1/chat/completions');
ok('Anthropic 走 /v1/messages',
  resolveEndpoint(cfgOf('https://api.anthropic.com', { protocol: 'anthropic' })) === 'https://api.anthropic.com/v1/messages');
ok('Stability 走 v2beta/stable-image/generate/core',
  resolveImageEndpoint(cfgOf('https://api.stability.ai', { imageProvider: 'stability' }))
    === 'https://api.stability.ai/v2beta/stable-image/generate/core');

// 火山方舟（Seedream）：一个端点同时管文生图/图生图；尺寸表不能用 OpenAI 那套
ok('火山方舟生图端点 = /api/v3/images/generations',
  resolveImageEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3', { imageProvider: 'volcengine' }))
    === 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
ok('火山方舟：光看域名也能认出来（即使用户把服务商选成 OpenAI）',
  resolveImageEndpoint(cfgOf('https://ark.cn-beijing.volces.com/api/v3'))
    === 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
ok('火山方舟尺寸不接受 OpenAI 的 1792x1024',
  fitImageSize('volcengine', '1600x900', 'doubao-seedream-5-0-pro-260628') !== '1792x1024',
  fitImageSize('volcengine', '1600x900', 'doubao-seedream-5-0-pro-260628'));
ok('火山方舟 1:1 走 1024x1024',
  fitImageSize('volcengine', '1024x1024', 'doubao-seedream-5-0-pro-260628') === '1024x1024');
ok('火山方舟竖图走 832x1248 或 720x1280',
  ['832x1248', '720x1280'].includes(fitImageSize('volcengine', '800x1200', 'doubao-seedream-5-0-pro-260628')),
  fitImageSize('volcengine', '800x1200', 'doubao-seedream-5-0-pro-260628'));

/* 报错文案：404 的三种原因必须分开说，否则用户只会一直改 Key */
const arkEp = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
ok('方舟 404 + 模型不存在 → 提示去「开通管理」开通',
  /开通管理/.test(chatErrorHint(404, 'The model or endpoint doubao-seed-1-6 does not exist', arkEp, 'doubao-seed-1-6')));
ok('方舟 404 提示里带上真实请求地址和模型名',
  chatErrorHint(404, 'model does not exist', arkEp, 'doubao-seed-1-6').includes('model=doubao-seed-1-6'));
ok('非方舟 404 不误导去开通管理',
  !/开通管理/.test(chatErrorHint(404, 'model not found', 'https://api.openai.com/v1/chat/completions', 'gpt-4o-mini')));
ok('404 但内容不是模型问题时，指向 baseUrl 版本段',
  /baseUrl/.test(chatErrorHint(404, 'Not Found', 'https://x.com/v1/chat/completions', 'm')));
ok('401/403 指向 Key 与开通状态',
  /Key/.test(chatErrorHint(401, 'Unauthorized', arkEp, 'm')));
ok('429 提到额度/频率', /额度|频率/.test(chatErrorHint(429, 'rate limit', arkEp, 'm')));

/* 生图可以完全独立：文本用 A 家、生图用 B 家（两把 Key 两套地址） */
ok('生图 Base URL 优先于对话 Base URL',
  resolveImageEndpoint({ baseUrl: 'https://api.deepseek.com/v1', imgBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3', imageProvider: 'volcengine' })
    === 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
ok('没填生图 Base URL 就回落用对话那条',
  resolveImageEndpoint({ baseUrl: 'https://api.openai.com/v1', imageProvider: 'openai' })
    === 'https://api.openai.com/v1/images/generations');
ok('两把 Key 都能被 normalizeCfg 保留',
  (() => {
    const c = normalizeCfg({ baseUrl: 'https://a/v1', apiKey: 'k1', imgKey: 'k2', imgBaseUrl: 'https://b/api/v3' });
    return c.apiKey === 'k1' && c.imgKey === 'k2' && c.imgBaseUrl === 'https://b/api/v3';
  })(),
  'imgKey 与 imgBaseUrl');

/* 生图报错必须「信息齐全」：用户报过「报错信息不全」——方舟 404 时响应体可能是空的 */
const arkImg = 'https://ark.cn-beijing.volces.com/api/v3/images/generations';
const errEmpty = imageHttpError({ status: 404, bodyText: '', json: null, endpoint: arkImg, model: 'doubao-seedream-5-0-pro-260628', key: 'k', provider: 'volcengine' });
ok('空响应体也会写明原因，而不是留一个空冒号',
  errEmpty.message.includes('响应体为空'), errEmpty.message.split('\n')[0]);
ok('生图报错带上真实端点', errEmpty.message.includes('images/generations'));
ok('生图报错带上模型名', errEmpty.message.includes('doubao-seedream-5-0-pro-260628'));
ok('空响应体 + 方舟 → 提示去开通管理',
  /开通管理/.test(errEmpty.hint || ''), String(errEmpty.hint).slice(0, 40));

const body404 = { error: { message: 'The model or endpoint doubao-seedream-4-0 does not exist', request_id: 'req-9' } };
const errBody = imageHttpError({ status: 404, bodyText: JSON.stringify(body404), json: body404, endpoint: arkImg, model: 'doubao-seedream-4-0', key: 'k', provider: 'volcengine' });
ok('有响应体时把服务端原话带出来',
  errBody.message.includes('does not exist'));
ok('响应体里的 request_id 会被保留', errBody.requestId === 'req-9', String(errBody.requestId));

const b400 = { error: { message: 'invalid size: 1792x1024' } };
const err400 = imageHttpError({ status: 400, bodyText: JSON.stringify(b400), json: b400, endpoint: arkImg, model: 'm', key: 'k' });
ok('尺寸类 400 → 指向尺寸而不是 Key', /尺寸/.test(err400.hint || ''), String(err400.hint).slice(0, 30));

const errKey = imageHttpError({ status: 401, bodyText: 'Your api key: sk-secret-abcdef is invalid', json: null, endpoint: arkImg, model: 'm', key: 'sk-secret-abcdef' });
ok('401 报错里不泄露完整 Key', !errKey.message.includes('sk-secret-abcdef'), errKey.message.split('\n')[0]);

/* 回归：生图 Base URL 丢失时会打到对话那条 —— 用户报的
   「POST https://api.deepseek.com/images/generations · model=doubao-seedream-…」就是这个 */
const lost = planImageRequest({ baseUrl: 'https://api.deepseek.com/v1', imageProvider: 'volcengine' }, 'doubao-seedream-5-0-flash-260915');
ok('方舟模型 + 缺失生图 Base URL → 自动改回方舟地址',
  lost.endpoint === 'https://ark.cn-beijing.volces.com/api/v3/images/generations' && lost.corrected === true,
  `${lost.endpoint} corrected=${lost.corrected}`);
ok('配好的生图 Base URL 不会被改写',
  (() => {
    const p2 = planImageRequest({
      baseUrl: 'https://api.deepseek.com/v1',
      imgBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      imageProvider: 'volcengine',
    }, 'doubao-seedream-5-0-flash-260915');
    return p2.endpoint === 'https://ark.cn-beijing.volces.com/api/v3/images/generations' && p2.corrected === false;
  })());
ok('非方舟模型不受影响（OpenAI 仍走 /v1/images/generations）',
  planImageRequest({ baseUrl: 'https://api.openai.com/v1', imageProvider: 'openai' }, 'gpt-image-1').endpoint
    === 'https://api.openai.com/v1/images/generations');
ok('硅基流动仍走自己的地址',
  planImageRequest({ baseUrl: 'https://api.siliconflow.cn/v1', imageProvider: 'siliconflow' }, 'Kwai-Kolors/Kolors').endpoint
    === 'https://api.siliconflow.cn/v1/images/generations');

/* 参考图 / 无参考图：四条分支各自该打到哪、该带什么，全部用纯函数钉住 */
const arkCfg = { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', imageProvider: 'volcengine' };
ok('方舟无参考图 → 纯 generations', imageRoute(arkCfg, 'doubao-seedream-5-0-flash-260915', 0).mode === 'generations');
ok('方舟有参考图 → 同端点 + body.image（不去 /images/edits）',
  (() => { const r = imageRoute(arkCfg, 'doubao-seedream-5-0-flash-260915', 2); return r.mode === 'ark-image' && r.endpoint.includes('/api/v3/images/generations'); })());
ok('服务商误选 OpenAI 但模型是方舟 → 也走 ark-image（这次修的就是这条）',
  imageRoute({ baseUrl: 'https://api.deepseek.com/v1', imageProvider: 'openai' }, 'doubao-seedream-5-0-flash-260915', 2).mode === 'ark-image');
ok('OpenAI gpt-image 有参考图 → /images/edits',
  (() => { const r = imageRoute({ baseUrl: 'https://api.openai.com/v1', imageProvider: 'openai' }, 'gpt-image-1', 1); return r.mode === 'openai-edits' && r.endpoint.endsWith('/images/edits'); })());
ok('OpenAI dall-e-3 有参考图 → 忽略参考图而不是硬发 edits',
  (() => { const r = imageRoute({ baseUrl: 'https://api.openai.com/v1', imageProvider: 'openai' }, 'dall-e-3', 1); return r.mode === 'generations' && r.refsIgnored === 1 && r.refsUsed === 0; })());
ok('Stability 无参考图 → 走 aspect_ratio 模式', imageRoute({ baseUrl: 'https://api.stability.ai', imageProvider: 'stability' }, 'sd3', 0).mode === 'generations');
ok('Stability 有参考图 → init_image 模式',
  imageRoute({ baseUrl: 'https://api.stability.ai', imageProvider: 'stability' }, 'sd3', 1).mode === 'stability-init');
ok('硅基流动有参考图 → siliconflow-image',
  imageRoute({ baseUrl: 'https://api.siliconflow.cn/v1', imageProvider: 'siliconflow' }, 'Kwai-Kolors/Kolors', 1).mode === 'siliconflow-image');
ok('参考图数量超过 4 张时也不会崩（由分支内部 slice）',
  imageRoute(arkCfg, 'doubao-seedream-5-0-flash-260915', 9).refsUsed === 9);


/* 题材限制：用户「就喜欢日漫少年漫」→ 规则路和 AI 路都只在这一类里挑 */
ok('题材词表只含题材，不含版面标签', GENRE_TAGS.includes('少年') && !GENRE_TAGS.includes('大格'));
ok('isGenreTag 认题材、不认版面标签', isGenreTag('恐怖') === true && isGenreTag('斜切') === false);
ok('filterTemplatesByGenre 过滤生效', (() => {
  const all = [{ id: 'a', tags: ['少年'] }, { id: 'b', tags: ['少女'] }];
  return filterTemplatesByGenre(all, '少年').map((t) => t.id).join() === 'a';
})());
ok('filterTemplatesByGenre 命中为空时退回原池（不让人面对空白）', (() => {
  const all = [{ id: 'a', tags: ['少年'] }];
  return filterTemplatesByGenre(all, '恐怖').length === 1;
})());
ok('matchTemplates 按题材过滤（日式 + 恐怖 → 全是恐怖）', (() => {
  const r = matchTemplates('雨夜屋顶拔刀，敌人偷袭', { culture: 'jp', genre: '恐怖', limit: 5 });
  return r.results.length > 0 && r.results.every((t) => t.tags.includes('恐怖'));
})());
ok('matchTemplates 题材=不限时不受影响',
  matchTemplates('雨夜屋顶拔刀', { culture: 'jp', genre: 'all', limit: 5 }).results.length > 0);


/* AI 写台词：模型输出必须被归一化（防越界 slotId / 超长 / 假引号） */
const LINES = normalizeLineItems({
  lines: [
    { slotId: 'p1', text: '「别追了。」', kind: '台词', why: '收束' },
    { slotId: 'p9', text: '不存在的格子', kind: '台词' },
    { slotId: 'p2', text: '', kind: '台词' },
    { slotId: 'p3', text: '他说：走吧', kind: '瞎写' },
    { slotId: 'p4', text: '啊'.repeat(80), kind: '内心' },
  ],
}, ['p1', 'p2', 'p3', 'p4']);
ok('自动去掉模型加的引号', LINES.lines.p1.text === '别追了。', LINES.lines.p1.text);
ok('越界的 slotId 被丢掉并计数', LINES.dropped === 1 && !LINES.lines.p9);
ok('空句子的 kind 归为「空」', LINES.lines.p2.kind === '空' && LINES.lines.p2.text === '');
ok('非法 kind 回落成「台词」', LINES.lines.p3.kind === '台词');
ok('「他说：」前缀被剥掉', LINES.lines.p3.text === '走吧', LINES.lines.p3.text);
ok('超长句子被截断', LINES.lines.p4.text.length <= 40, String(LINES.lines.p4.text.length));


/* 全自动：页数估算 / 分页 / 步骤计划 / 队列（算错就是真金白银） */
ok('短文本至少 1 页', estimateLayout('一句话。').pages === 1);
ok('按字数估页数（260 字/页）', estimateLayout('字'.repeat(800)).pages === 4, String(estimateLayout('字'.repeat(800)).pages));
ok('超过上限会截断并标注', (() => { const e = estimateLayout('字'.repeat(260 * 30)); return e.pages === MAX_AUTO_PAGES && e.clamped === true; })());
ok('分页不切在句子中间（每页都以句末标点或为空）', (() => {
  const out = splitTextIntoPages('第一句。第二句！第三句？第四句。第五句。', 3);
  return out.length === 3 && out.slice(0, -1).every((t) => !t || /[。！？]$/.test(t));
})());
ok('story 模式不包含出图步骤', !buildAutoSteps({ mode: 'story', pages: 1 }).some((x) => x.cost === 'image'));
ok('纯粹版的分镜自动：不排「写生图提示词」这一步', (() => {
  const st = buildAutoSteps({ mode: 'story', pages: 3, prompts: false });
  return !st.some((x) => /^prompt-/.test(x.key)) && st.filter((x) => x.cost === 'llm').length === 3;
})());
ok('full 模式包含出图步骤且排在最后', (() => {
  const st = buildAutoSteps({ mode: 'full', pages: 2 });
  return st[st.length - 1].cost === 'image' && st.some((x) => x.key === 'line-1');
})());
ok('队列跳过已经有图的格子', imageQueueForPage([{ id: 'p1' }, { id: 'p2' }], { p1: {} }).join() === 'p2');
ok('全部页队列带页码', (() => {
  const q = imageQueueAll([[{ id: 'a' }], [{ id: 'b' }]], [{}, {}]);
  return q.length === 2 && q[0].page === 0 && q[1].slotId === 'b';
})());
ok('花费提示给出区间与张数', (() => {
  const c = estimateCostHint({ images: 10 });
  return c.images === 10 && c.text.includes('10 张图') && /¥/.test(c.text);
})());


/* 语法级防呆：$ 与 $ 是两个不同函数，误写会让整站启动失败（真踩过） */
const SRC_FILES = ['web/app.js', 'web/util.mjs', 'web/state.mjs', 'web/rails.mjs', 'web/api-static.js'];
const FOR_EACH_DOLLAR = /[^$]\$\([^)]*\)\.forEach/;
const FOR_OF_DOLLAR = /for \(const \w+ of \$\(/;
const dollarBugs = [];
for (const f of SRC_FILES) {
  const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").split(/\r?\n/);
  src.forEach((line, i) => {
    if (FOR_EACH_DOLLAR.test(line)) dollarBugs.push(f + ":" + (i + 1) + " 单 $ 后接 forEach");
    if (FOR_OF_DOLLAR.test(line)) dollarBugs.push(f + ":" + (i + 1) + " for-of 用单 $");
  });
}
ok("没有把两个 $ 误写成一个 $（否则整站启动失败）", dollarBugs.length === 0, dollarBugs.slice(0, 3).join(" | "));

/* 请求超时与逃生门：挂住的请求会让按钮永远停在「生成中」，看起来就是卡死 */
const appSrc2 = ['web/app.js', 'web/util.mjs', 'web/state.mjs']
  .map((f) => { try { return readFileSync(new URL('../' + f, import.meta.url), 'utf8'); } catch { return ''; } })
  .join('\n');
const DD_CHAIN = appSrc2.match(/[$][$]\([^)]*\)\s*\.\s*(querySelector|querySelectorAll|closest)/g) || [];
ok('没有把单个元素查询误写成 $(...)（数组没有 querySelector，会让渲染函数整段抛错）', DD_CHAIN.length === 0, DD_CHAIN.slice(0, 2).map((m) => m[0]).join(' | '));
/* 模块依赖自检：拆模块时"函数搬走了、依赖没搬"会只在运行到那条路径时炸 */
let depCheck = { code: 0, out: '' };
try {
  depCheck.out = execFileSync(process.execPath, ['scripts/check-module-deps.mjs'], { encoding: 'utf8' });
} catch (e) {
  depCheck.code = e.status || 1;
  depCheck.out = String(e.stdout || '');
}
ok('各模块的依赖都能解析（没有未定义/未导入）', depCheck.code === 0, depCheck.out.trim().split('\n').slice(-2).join(' | '));
ok('存在 withTimeout 工具', /function withTimeout\(/.test(appSrc2));
ok('生图请求套了超时', /withTimeout\(api\.imageGenerate\(/.test(appSrc2));
ok('有 IMG_TIMEOUT_MS 常量', /IMG_TIMEOUT_MS\s*=/.test(appSrc2));
ok('有卡住时的逃生门 __pfUnstick', /__pfUnstick/.test(appSrc2));
console.log('\n翻译引擎（英 / 日 / 印尼）');
{
  const { ensureLang, translate } = await import('../web/i18n.mjs');
  await Promise.all(['en', 'ja', 'id'].map(ensureLang));
  const tr = (s, l = 'en') => translate(s, l);
  eq('整句词典', tr('按规则匹配'), 'Match by rules');
  eq('带数字的句式', tr('已按阅读顺序填入 3 格'), 'Filled 3 panels in reading order');
  eq('英文单数（1 panel，不是 1 panels）', tr('已按阅读顺序填入 1 格'), 'Filled 1 panel in reading order');
  eq('具体句式优先（不被「{0}生图」抢走）', tr('第 3 格已生成，但 2 张参考图被忽略：当前模型不支持图生图'),
    'Panel 3 generated, but 2 reference images were ignored: this model doesn’t support image-to-image');
  eq('名字里的「·」不被切开', tr('· 选到「만화·动作页」（6 格）'), '· Picked “만화 · Action page” (6 panels)');
  eq('信息行逐段翻', tr('1:2 (0.40) · 建议出图 576x1152 · 占页 6%'), '1:2 (0.40) · Suggested size 576x1152 · 6% of the page');
  eq('分号句 + 顿号列表', tr('戏路匹配「战斗动作」；画面气质命中：动作、斜切、大格 · 6格 A4'),
    'Genre match: “Combat”; Visual traits matched: Action, Diagonal, Large panel · 6 panels A4');
  eq('句首「：」换成半角', tr('：每格的人可能长得不一样，建议先在左边「角色参考图」加一张').slice(0, 30), ': characters may look differen');
  eq('句尾占位可以是空的', tr('导入 2 张角色卡'), 'Imported 2 character cards');
  eq('日文：同形词也算认得（顿号列表照翻）', tr('少年、斜切、动势、大格', 'ja'), '少年、斜めゴマ、動き、大ゴマ');
  eq('印尼语', tr('按规则匹配', 'id'), 'Cocokkan dengan aturan');
  eq('中文原样返回', translate('按规则匹配', 'zh'), '按规则匹配');
  eq('没收录的原样返回（不乱翻）', tr('这是一句没有收录的话'), '这是一句没有收录的话');
  const core = await import('../lib/llm-core.mjs');
  eq('AI 输出语言跟界面走：配置里带 lang', core.normalizeCfg({ lang: 'ja' }).lang, 'ja');
  eq('不认识的语言回落中文', core.normalizeCfg({ lang: 'xx' }).lang, 'zh');
  ok('英文界面：系统提示词末尾要求用 English 写', /English/.test(core.langNote('en')) && /kind/.test(core.langNote('en')));
  eq('中文界面：不加语言要求', core.langNote('zh'), '');
}

/* ---------------- 扩展模板库（生成的几千套） ---------------- */
console.log('\n扩展模板库：数量 / 几何 / 不重复 / 可复现 / 名字能翻译');
{
  const L = await import('../lib/library.mjs');
  const { fingerprint, DedupeIndex } = await import('./libgen/quality.mjs');
  const { inspectSlots } = await import('../lib/geometry.mjs');
  for (const c of ['jp', 'kr', 'cn', 'core']) {
    ok(`「${{ jp: '日漫', kr: '韩漫条漫', cn: '国风', core: '通用' }[c]}」这一类 ≥ 1000 套`, L.COUNTS.byCulture[c].total >= 1000);
  }
  const gen = L.TEMPLATES.filter((t) => t.generated);
  ok('精选 138 套都还在，扩展的有几千套', L.COUNTS.curated === 138 && gen.length >= 4000);
  // 几何：每套展开后格数对得上、阅读顺序 1..n 连续、没有重叠 / 出界 / 过小
  let badCount = 0, badOrder = 0, badGeo = 0;
  for (const t of gen) {
    const sl = t.slots;
    if (sl.length !== t.panels) badCount++;
    if (sl.some((s, i) => s.order !== i + 1)) badOrder++;
    const scroll = t.page.kind === 'scroll';
    // 和 validate.mjs 同一把尺子：条漫留白多，覆盖率门槛低一些
    if (inspectSlots(sl, t.page, { minSide: scroll ? 70 : 44, minCoverage: scroll ? 0.55 : 0.72 }).length) badGeo++;
  }
  ok('每套展开后的格数 = 声明的格数', badCount === 0, `${badCount} 套不对`);
  ok('每套的阅读顺序是 1..n 连续的', badOrder === 0, `${badOrder} 套不对`);
  ok('每套都过版面体检（不重叠 / 不出界 / 不过小）', badGeo === 0, `${badGeo} 套不过`);
  // 不重复：扩展的每一套都不和任何一套（精选 + 先生成的）「几乎一样」。
  // 精选之间本来就有同骨架不同戏路的（jp-talk-4 / jp-climax-eyes），那是手工有意为之，不算
  const idx = new DedupeIndex();
  for (const t of L.TEMPLATES) if (!t.generated) idx.add(fingerprint(t.slots, t.page, t.ratio));
  let dups = 0;
  for (const t of gen) {
    const fp = fingerprint(t.slots, t.page, t.ratio);
    if (idx.has(fp)) dups++;
    idx.add(fp);
  }
  ok('扩展的模板没有一套和别的「几乎一样」（逐格顶点平均位移 < 2.8%）', dups === 0, `${dups} 套近似`);
  // 每套都有景别 / 戏路 / 标签，戏路都是已知的
  const { INTENTS, ROLES } = await import('../lib/taxonomy.mjs');
  ok('每套的景别都是已知的 22 种之一', gen.every((t) => t.slots.every((s) => ROLES[s.role])));
  ok('每套至少一条戏路，都是已知戏路', gen.every((t) => t.intents.length >= 1 && t.intents.every((i) => INTENTS[i])));
  const perIntent = Object.fromEntries(Object.keys(INTENTS).map((k) => [k, L.TEMPLATES.filter((t) => t.intents.includes(k)).length]));
  ok('26 种戏路每种都有上百套可选', Object.values(perIntent).every((v) => v >= 100), JSON.stringify(perIntent));
  // 可复现：同一个种子重跑，日漫前 40 套和包里的一模一样（编号才稳定）
  const G = await import('./gen-library.mjs');
  const fresh = await G.generate('jp', await G.curatedIndex(), 40);
  const pack = (await import('../lib/packs/jp.mjs')).default;
  ok('生成器可复现：同一种子重跑，前 40 套与包里完全一致', fresh.out.every((x, i) => JSON.stringify(x.entry) === JSON.stringify(pack[i])));
  // 名字和说明在三种语言里都翻得出来（不留中文）
  const { ensureLang, translate } = await import('../web/i18n.mjs');
  for (const lang of ['en', 'id']) {
    await ensureLang(lang);
    const left = gen.filter((t) => /[\u4e00-\u9fff]/.test(translate(t.name, lang) + translate(t.desc, lang)));
    ok(`扩展模板的名字和说明在 ${lang} 里没有漏翻`, left.length === 0, left.slice(0, 2).map((t) => t.name).join(' / '));
  }
  // 规则匹配：几千套里也很快，前几名不会是一排同家族同格数的
  const M = await import('../lib/matcher.mjs');
  const t0 = performance.now();
  const r = M.matchTemplates('雨夜的屋顶上，他缓缓拔出刀；敌人从背后偷袭，他反手一刀斩断对方的刀锋', { limit: 12 });
  const ms = performance.now() - t0;
  const fam = {};
  for (const x of r.results) if (!x.curated) { const t = L.getTemplate(x.id); const k = `${t.culture}|${t.family}|${t.panels}`; fam[k] = (fam[k] || 0) + 1; }
  ok('规则匹配在几千套里 < 300ms', ms < 300, `${ms.toFixed(0)}ms`);
  ok('匹配结果有多样性（同类同格数的扩展模板最多 2 套）', Object.values(fam).every((v) => v <= 2), JSON.stringify(fam));
}

console.log('\n长篇原文（一整章小说）：格数不误读 / 分页均匀不丢字 / 西幻不当成江湖');
{
  const M = await import('../lib/matcher.mjs');
  const P = M.explicitPanelCount;
  // 写了「要几格」的各种说法都要认出来；小说正文里当量词用的「格」都不算
  const asks = [
    ['雨夜屋顶决斗，分成6格。', 6], ['分6格', 6], ['画成 8 格的条漫', 8], ['分成６格', 6], ['分成十二格', 12],
    ['六格漫画：猫和老鼠', 6], ['九宫格的日常', 9], ['4 panels, rooftop duel', 4], ['4コマ漫画で', 4], ['6칸 웹툰', 6],
    ['一共五格，节奏慢一点', 5], ['做成一格大图', 1], ['早上起床发现袜子穿反了，出门踩到水坑。四格。', 4],
    ['第一格他拔刀，第二格敌人偷袭，第三格反手一刀，第四格僵持。', 4],
  ];
  const wrong = asks.filter(([t, n]) => P(t) !== n).map(([t, n]) => `${t}→${P(t)}≠${n}`);
  ok('写了格数的说法都认得（阿拉伯数字 / 汉字 / 第N格逐格写 / 九宫格 / 外文）', wrong.length === 0, wrong.join('；'));
  const prose = ['窗棂把橘光切成一格一格的。', '秒针往回退了一格。', '电量只剩一格，他还在等电话。', '一格又一格地数过去', '第3格放大一点', '1080p 的宽屏，城市夜景'];
  const misread = prose.filter((t) => P(t) !== null);
  ok('小说里的「一格一格」「退了一格」「只剩一格」不当成要几格', misread.length === 0, misread.join('；'));
  ok('逐格写「第四格」不会被当成要四格漫画', !M.analyzePlot('第一格他拔刀，第二格敌人偷袭，第三格反手一刀，第四格僵持。').directives.some((d) => d.key === 'square'));

  // 一章西幻小说（Windows 换行、标题、长段落、量词「格」都有）
  const para = [
    '第一章　雾港与铜钟',
    '黄昏的钟声敲到第五下，港城的雾已经漫过了码头的石阶。炼金工坊的烟囱还在冒烟，鹅卵石路上积着一层湿亮的煤灰，圣堂那边飘来蜂蜡和乳香的味道。',
    '少年把药包揣进怀里，沿着墙根往家走。他数过柜台上的每一枚便士，数得很慢，怕人家以为他不老实。',
    '雨水顺着屋檐一格一格地往下滴，他抬头看了一眼，钟楼上的指针往回退了一格，又慢慢走了回去。',
    '酒馆的门轴吱呀一响，麦酒和湿羊毛的热气扑出来。掌柜坐在高凳上抬了抬下巴，算是打过招呼。',
    '“我在水沟边捡的，”他把怀表放在柜台上，“丢的人该急了。”掌柜没接话，从柜台底下抽出一块干净的粗布。',
    '他推门出去的时候，雾忽然浓了起来，墙上出现一道道规整的刻痕，像是有人拿界尺量着划出来的。',
  ];
  const chapter = Array.from({ length: 6 }, (_, k) => para.map((x) => x.replace('第五下', `第${'五六七八九十'[k]}下`)).join('\r\n')).join('\r\n');
  const a = M.analyzePlot(chapter);
  ok('整章原文：不会因为「一格一格」「退了一格」被当成要 1 格', !a.explicitPanel && a.panelTarget >= 10, `chars=${a.chars} target=${a.panelTarget} explicit=${a.explicitPanel}`);
  ok('西幻（炼金工坊 / 圣堂 / 酒馆 / 便士）认成异世界，不是古代江湖', a.sceneHint === 'fantasy' && a.cultureHint !== 'cn', `${a.sceneHint} · ${a.cultureHint}`);
  const flat = (x) => x.replace(/\s+/g, '');
  const est = estimateLayout(chapter);
  const pages = splitTextIntoPages(chapter, est.pages);
  const lens = pages.map((x) => flat(x).length);
  ok('整章分页：每页都有字，页与页字数差不多（以前越往后越长，后半几页是空的）',
    pages.length === est.pages && lens.every((n) => n > 0) && Math.max(...lens) / Math.min(...lens) < 1.6, `${est.pages} 页：${lens.join('/')}`);
  ok('整章分页：一个字不丢、顺序不乱', flat(pages.join('')) === flat(chapter));
  const story = M.planStory(chapter, { maxPages: 5 });
  ok('planStory 多页：最后一段不会被丢掉', flat(story.pages.map((x) => x.segment).join('')) === flat(chapter), `${story.pages.length} 页`);
  let coreOk = true, coreMsg = '';
  try { const r = M.matchTemplates(chapter, { culture: 'core', limit: 3 }); coreOk = r.results.length > 0 && r.results.every((x) => x.culture === 'core'); coreMsg = r.results.map((x) => x.id).join(' '); }
  catch (e) { coreOk = false; coreMsg = e.message; }
  ok('culture=core 匹配不崩（以前读通用画风包的 .zh 直接报错）', coreOk, coreMsg);
}

console.log('\n规则分镜：标题不进格 / 按景别和大小落格 / 每页按自己那段挑版式 / 格号不出格');
{
  const B = await import('../lib/board.mjs');
  const M = await import('../lib/matcher.mjs');
  const L = await import('../lib/library.mjs');
  const flat = (x) => x.replace(/[\s“”"「」，。、；！？：]/g, '');

  const su = B.storyUnits('第三章　夜雨\r\n场景二　旧仓库\r\n雨下了一整夜。“你来了，”她说，“我等你很久了。”他没有回答。');
  ok('章节 / 场景标题不当剧情：拿出来单放', su.titles.length === 2 && !su.units.some((u) => /第三章|场景二/.test(u.text)), su.titles.join(' / '));
  ok('引号里的句号不切：一句对白是一个镜头', su.units.some((u) => u.kind === 'dialogue' && u.text.includes('我等你很久了')), su.units.map((u) => u.kind + ':' + u.text).join(' | '));

  // 冲击大格要拿到「突发」那一句，不是谁排在第几就塞谁
  const tpl = L.getTemplate('jp-shonen-3tier');
  const big = [...tpl.slots].sort((a, b) => b.area - a.area)[0];
  const text = '清晨的街道很安静，石板路上还留着夜里的雨水。他推开店门，把招牌挂了出去。忽然，一声巨响！他愣在原地，手里的抹布掉在地上。远处升起一股黑烟。';
  const plan = M.buildPlan(tpl, M.analyzePlot(text), { plot: text });
  const bigPanel = plan.panels.find((p) => p.id === big.id);
  ok('最大的那格拿到「忽然，一声巨响！」（突发进大格）', /巨响/.test(bigPanel.content), `${big.role} ${big.area}% ← ${bigPanel.content}`);
  ok('规则分镜不丢字、不改顺序、不编造', flat(plan.panels.slice().sort((a, b) => a.order - b.order).map((p) => p.content).join('')) === flat(text));
  ok('每格的节拍按原文叫（环境交代 / 动作 / 突发…），不拿戏路套话', plan.panels.filter((p) => p.content).every((p) => Object.values(B.KINDS).some((k) => k.zh === p.beat)),
    plan.panels.map((p) => p.beat).join(' / '));
  const lens = plan.panels.map((p) => [...p.content].length).filter(Boolean);
  ok('不会把多出来的字全倒进最后一格', Math.max(...lens) <= 3 * (lens.reduce((a, b) => a + b, 0) / lens.length), lens.join('/'));

  // 一章分成好几页：每页按自己那段挑版式，整章不重样、阅读方向和画幅一致
  const para = ['黄昏的钟声敲到第五下，港城的雾已经漫过了码头的石阶。炼金工坊的烟囱还在冒烟，鹅卵石路上积着一层湿亮的煤灰。',
    '少年把药包揣进怀里，沿着墙根往家走。他数过柜台上的每一枚便士，数得很慢。',
    '酒馆的门轴吱呀一响，麦酒和湿羊毛的热气扑出来。掌柜抬了抬下巴，算是打过招呼。',
    '“我在水沟边捡的，”他把怀表放在柜台上，“丢的人该急了。”掌柜没接话。',
    '他推门出去的时候，雾忽然浓了起来！墙上出现一道道规整的刻痕。他愣住了。'];
  const chapter = Array.from({ length: 5 }, (_, k) => para.map((x) => x.replace('第五下', `第${'五六七八九'[k]}下`)).join('\n')).join('\n');
  const pagesText = splitTextIntoPages(chapter, estimateLayout(chapter).pages).filter(Boolean);
  const ctx = M.chapterContext(chapter, {});
  const picks = pagesText.map((t) => { const p = M.pickPageTemplate(t, ctx); M.notePagePick(ctx, p); return p; });
  ok('每页都单独挑版式，整章不重样', new Set(picks.map((p) => p.id)).size === picks.length, picks.map((p) => p.id).join(' '));
  ok('整章阅读方向 / 画幅一致', new Set(picks.map((p) => p.reading)).size === 1 && new Set(picks.map((p) => p.ratio)).size === 1,
    `${[...new Set(picks.map((p) => p.reading))]} · ${[...new Set(picks.map((p) => p.ratio))]}`);
  ok('连着两页不是同一种骨架', picks.every((p, i) => !i || L.getTemplate(p.id).name.split('·')[1] !== L.getTemplate(picks[i - 1].id).name.split('·')[1] || !L.getTemplate(p.id).generated),
    picks.map((p) => L.getTemplate(p.id).name.split('·')[1]).join(' / '));
  const story = M.planStory(chapter, { maxPages: 4 });
  ok('planStory 每页的格子都有原文（以前没把这一段传进去，全是空的）', story.pages.every((pg) => pg.plan.panels.filter((x) => x.content).length >= Math.min(3, pg.plan.panels.length)),
    story.pages.map((pg) => pg.plan.panels.filter((x) => x.content).length + '/' + pg.plan.panels.length).join(' '));

  // 格子 id 不能撞（插入格曾经全叫 p1）；格号 / 景别标签画在自己格子里（斜切格以前会画进邻格）
  const dupIds = L.TEMPLATES.filter((t) => new Set(t.slots.map((x) => x.id)).size !== t.slots.length);
  ok('全库没有两个格子同 id', dupIds.length === 0, dupIds.slice(0, 3).map((t) => t.id).join(' '));
  const { renderTemplateSVG } = await import('../lib/svg.mjs');
  const inside = (pt, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const slanted = L.TEMPLATES.filter((t) => t.page.kind === 'page' && t.slots.some((x) => x.poly.length === 4 && x.poly[0][0] !== x.poly[3][0])).slice(0, 400);
  let outB = 0, outL = 0;
  for (const t of slanted) {
    const svg = renderTemplateSVG(t, { width: t.page.w, showNumbers: true, showRoles: true });
    const S = [...t.slots].sort((a, b) => (a.over === b.over ? a.order - b.order : a.over ? 1 : -1));
    [...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)"/g)].forEach((m, i) => { if (!inside([+m[1], +m[2]], S[i].poly)) outB++; });
    for (const m of svg.matchAll(/class="slot-label-bg" data-pad="[\d.]+" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)) {
      const [x, y, w, h] = [+m[1], +m[2], +m[3], +m[4]];
      if (!S.some((sl) => [[x, y], [x + w, y], [x, y + h], [x + w, y + h]].every((c) => inside(c, sl.poly)))) outL++;
    }
  }
  ok(`斜切格的格号和景别标签都画在自己格子里（抽 ${slanted.length} 套斜切模板）`, outB === 0 && outL === 0, `格号出格 ${outB} · 标签压线 ${outL}`);
}

console.log(`\n${fail ? '❌' : '✅'}  ${pass} 通过 / ${fail} 失败`);



process.exit(fail ? 1 : 0);

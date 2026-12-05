import { revisionRules } from './prompt-writing.mjs';

export async function organizeSeriesPrompts(askVision, model, common, pages, { revision = '', references = [] } = {}) {
  const countRule = pages.length >= 2
    ? '逐张草稿已有 ' + pages.length + ' 张。保持数量和原顺序。pages 第 N 项必须对应原第 N 项，保留该项主体、用途与限定，不调换或合并页面。'
    : '根据草稿中要求的张数和顺序规划 2–8 张，未指定张数时给出 3 张。';
  const answer = await askVision(model, {
    system: [
      '你是 Photoshop 套系生图的中文提示词编辑。用户可能把整套要求写在任一草稿里，请梳理这两份输入。',
      '只输出 JSON 对象 {"common":"共用提示词","pages":["第一个画面的独有要求","第二个画面的独有要求"]}。',
      '程序会分别把 common 与单个 pages 条目拼接成独立请求。common 只写对每一张图都无条件成立的主体一致性、风格、配色、背景等要求。没有这样的要求就填空字符串。',
      '只适用于某页、某种用途或某个视角的内容和禁令，都写回对应的 pages 条目。common 中禁止写“仅第 N 页…”“除某页外…”或按页面分配内容的总说明。',
      '例如原第 3 条写“收纳页展示包内结构”，就把包内结构写在 pages 第 3 条。不要在 common 里提及收纳页，也不要自行要求其他页隐藏包内结构。若原文明确限定其他页的内容，分别写进受限定的条目。',
      '逐条保留原稿要求的画面文字。pages 每项只写该图的独有内容、构图、视角与限定，不重复共用条件，不添加序号和小标题，每项写成一行可直接生图的指令。',
      revisionRules,
      countRule
    ].join('\n'),
    prompt: '共用提示词草稿\n' + common + '\n\n逐张提示词草稿\n' +
      pages.map((page, index) => (index + 1) + '. ' + page).join('\n') + (revision ? '\n\n本轮续改要求\n' + revision : ''),
    ...(references.length && { references }),
    json: true
  });
  let result;
  try {
    result = JSON.parse(answer.trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, ''));
  } catch {
    throw new Error('文本模型未返回可识别的套系提示词。');
  }
  if (typeof result?.common !== 'string' || result.common.trim().length > 6000 ||
      !Array.isArray(result.pages) || result.pages.length < 2 || result.pages.length > 8 ||
      result.pages.some(page => typeof page !== 'string' || !page.trim() || page.trim().length > 6000)) {
    throw new Error('套系结果需要一个共用提示词和 2–8 条逐张提示词，每条最多 6000 字。');
  }
  if (pages.length >= 2 && result.pages.length !== pages.length) {
    throw new Error('草稿有 ' + pages.length + ' 张，文本模型返回了 ' + result.pages.length + ' 张。请核对后重试。');
  }
  // The panel stores one image per line, even when the model line-wraps its prose.
  return { common: result.common.trim(), pages: result.pages.map(page => page.trim().replace(/\s*[\r\n]+\s*/g, ' ')) };
}

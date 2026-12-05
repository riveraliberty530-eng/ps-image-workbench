import { createHash, randomUUID } from 'node:crypto';
import { readPromptXlsx } from './prompt-xlsx.mjs';
import { WorkbenchError } from './service-utils.mjs';

export const promptCsvLimit = 8 * 1024 * 1024;
const rowLimit = 5000;

export const bagPromptTemplates = [
  {
    id: 'bag-hardware', group: '箱包 · 商品细节', title: '五金精修',
    text: '以提供的近摄商品图为基准，保留五金件颜色、外轮廓、刻字、连接方式和周边皮料针脚。清理可确认的灰尘和杂反光，用一条连续的柔光勾勒金属边缘，留下结构转折和合理的暗部。保留真实划痕与工艺边界，画面仅显示参考图能确认的五金和饰件。'
  },
  {
    id: 'bag-commute', group: '箱包 · 场景', title: '通勤上身',
    text: '用商品参考中的真实轮廓、肩带、包口、材质和颜色制作通勤上身图。人物穿素色日常通勤装，镜头从肩至大腿取景，肩带自然承重，包身无遮挡。以柔和的窗边日光表现纹理与接触阴影，背景保持干净，留出可后期排字的空位。'
  },
  {
    id: 'bag-capacity', group: '箱包 · 商品细节', title: '容量展示',
    text: '按参考图的可见内里、隔层与开合方式表现包口打开的状态，使用能看清结构的俯视角。只加入经确认能放入的随身物件，并保持各物件的真实相对比例；尺寸和容量用用户提供的资料，缺项留空。光线照到包底，保留内衬与缝线的质感。'
  },
  {
    id: 'bag-series', group: '箱包 · 详情页', title: '详情页组图草稿',
    text: '为同一款箱包整理四张详情页草稿。共用要求是维持真实款式与配色、字体层级和背景色。逐页内容依次为正面封面、五金近摄、真实上身视角、打开展示内里与收纳。每页只安排对应内容。规格、容量和画面文字以商品资料为准，未提供的信息留待补充。'
  }
];

export function promptTemplate(value) {
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  const group = typeof value?.group === 'string' ? value.group.trim() : '';
  const text = typeof value?.text === 'string' ? value.text : '';
  if (title.length > 80 || group.length > 48 || /[\x00-\x1f\x7f]/.test(title + group) || (group && !title)) {
    throw new WorkbenchError(400, '模板名称最多 80 字，分组最多 48 字。填写分组时请同时填写名称。');
  }
  if (!text.trim() || text.length > 6000) {
    throw new WorkbenchError(400, '提示词正文请填写 1–6000 个字符。');
  }
  return { ...(title && { title }), ...(group && { group }), text };
}

const canonical = value => value.normalize('NFKC').toLowerCase();
export const promptKey = item => item.title
  ? JSON.stringify([canonical(item.group || ''), canonical(item.title)])
  : JSON.stringify([item.text]);

const header = ['名称', '分组', '提示词', '工作台格式'];
const englishHeader = ['title', 'group', 'text'];
const version = 'pswb-1';

function quoteCell(value) {
  const safe = /^(?:'|[\x00-\x1f]|\s*[=+@＝＋－＠-])/.test(value) ? "'" + value : value;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function promptCsv(prompts) {
  if (prompts.length > rowLimit) throw new WorkbenchError(400, '模板较多，请按分组导出，每次最多 ' + rowLimit + ' 条。');
  const csv = '\ufeff' + [header.join(','), ...prompts.map(item =>
    [item.title || '', item.group || '', item.text, version].map(quoteCell).join(',')
  )].join('\r\n') + '\r\n';
  validateCsvSize(csv);
  return csv;
}

function validateCsvSize(csv) {
  if (typeof csv !== 'string' || !csv.trim() || Buffer.byteLength(csv, 'utf8') > promptCsvLimit) {
    throw new WorkbenchError(400, '请选择 8 MiB 以内的非空 UTF-8 CSV。模板较多时可按分组导出。');
  }
}

function csvRows(csv) {
  const rows = [];
  let row = [], cell = '', quoted = false, closed = false;
  function addRow(cells) {
    if (rows.length > rowLimit) throw new WorkbenchError(400, '一次最多导入 ' + rowLimit + ' 条模板。');
    rows.push(cells);
  }
  for (let i = csv.charCodeAt(0) === 0xfeff ? 1 : 0; i < csv.length; i++) {
    const char = csv[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (csv[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (char === ',' || char === '\n' || char === '\r') {
      if (row.length >= header.length || (char === ',' && row.length === header.length - 1)) {
        throw new WorkbenchError(400, 'CSV 第 ' + (rows.length + 1) + ' 条记录的列数不正确。');
      }
      row.push(cell);
      cell = '';
      closed = false;
      if (char !== ',') {
        if (row.length !== 1 || row[0].trim()) addRow(row);
        row = [];
        if (char === '\r' && csv[i + 1] === '\n') i++;
      }
    } else if (char === '"' && !cell && !closed) {
      quoted = true;
    } else if (char === '"' || closed) {
      throw new WorkbenchError(400, 'CSV 第 ' + (rows.length + 1) + ' 条记录的引号格式不正确。');
    } else {
      cell += char;
    }
  }
  if (quoted) throw new WorkbenchError(400, 'CSV 末条记录缺少闭合引号。');
  if (row.length || cell || closed) addRow([...row, cell]);
  return rows;
}

function readTemplateRow(fields, row, kind) {
  const [title, group, text] = fields;
  try {
    return { row, item: promptTemplate({ title, group, text }) };
  } catch (error) {
    throw new WorkbenchError(400, kind + ' 第 ' + row + ' 行。' + error.message);
  }
}

function parsePromptCsv(csv) {
  validateCsvSize(csv);
  const [columns, ...body] = csvRows(csv);
  const names = columns?.map(name => name.trim().toLowerCase()) || [];
  const native = names.length === 4 && header.every((name, index) => names[index] === name);
  if (!native && !(names.length === 3 &&
      [header, englishHeader].some(fields => names.every((name, index) => name === fields[index])))) {
    throw new WorkbenchError(400, 'CSV 首行请依次填写「名称,分组,提示词」，或使用工作台导出的 CSV。');
  }
  return body.map((row, index) => {
    if (row.length !== names.length || (native && row[3] !== version)) {
      throw new WorkbenchError(400, 'CSV 第 ' + (index + 2) + ' 条记录的列数或格式不正确。');
    }
    const fields = row.slice(0, 3).map(value => native ? value.replace(/^'/, '') : value);
    return readTemplateRow(fields, index + 2, 'CSV');
  });
}

function parsePromptXlsx(xlsx) {
  if (typeof xlsx !== 'string' || !xlsx.length || xlsx.length > Math.ceil(promptCsvLimit / 3) * 4 ||
      xlsx.length % 4 || !/^[a-z\d+/]+={0,2}$/i.test(xlsx)) {
    throw new WorkbenchError(400, '请选择 8 MiB 以内的 XLSX 工作簿。');
  }
  const zip = Buffer.from(xlsx, 'base64');
  if (zip.length > promptCsvLimit) throw new WorkbenchError(400, '请选择 8 MiB 以内的 XLSX 工作簿。');
  const aliases = englishHeader.map((name, index) => [name, header[index]]);
  return readPromptXlsx(zip, aliases, rowLimit).map(({ row, fields }) => readTemplateRow(fields, row, 'XLSX'));
}

export function planPromptImport(prompts, { csv, xlsx }) {
  if ((csv === undefined) === (xlsx === undefined)) throw new WorkbenchError(400, '请一次选择一个 CSV 或 XLSX 文件。');
  const kind = xlsx === undefined ? 'CSV' : 'XLSX';
  const incoming = kind === 'CSV' ? parsePromptCsv(csv) : parsePromptXlsx(xlsx);
  const existing = new Map(prompts.map(item => [promptKey(item), item]));
  const seen = new Map();
  const counts = { add: 0, same: 0, conflict: 0, duplicate: 0, fileConflict: 0 };
  const rows = incoming.map(({ row, item }) => {
    const key = promptKey(item), current = existing.get(key);
    const status = seen.has(key) ? (seen.get(key).text === item.text ? 'duplicate' : 'fileConflict') :
      current ? (current.text === item.text ? 'same' : 'conflict') : 'add';
    if (!seen.has(key)) seen.set(key, item);
    counts[status]++;
    return { row, status, item, current };
  });
  const token = createHash('sha256').update(kind).update('\0').update(csv ?? xlsx)
    .update('\0').update(JSON.stringify(prompts)).digest('hex');
  return { counts, rows, token, kind };
}

export function commitPromptImport(prompts, plan, conflicts) {
  const replace = new Map(), added = [];
  for (const row of plan.rows) {
    if (row.status === 'add') added.push({ id: randomUUID(), ...row.item });
    if (row.status === 'conflict' && conflicts === 'replace') {
      replace.set(row.current.id, { id: row.current.id, ...row.item });
    }
  }
  return {
    prompts: [...added, ...prompts.map(item => replace.get(item.id) || item)],
    imported: { added: added.length, replaced: replace.size }
  };
}

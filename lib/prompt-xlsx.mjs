import { posix } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { WorkbenchError } from './service-utils.mjs';

const maxXml = 16 * 1024 * 1024;
const maxEntries = 4096;
const zipEnd = 0x06054b50, zipCentral = 0x02014b50, zipLocal = 0x04034b50;
const invalid = () => new WorkbenchError(400, '无法读取这个 XLSX 工作簿。请在表格软件中重新另存为 XLSX。');

function workbookZip(zip) {
  // Read only named workbook parts and bound each inflated part independently.
  let end = zip.length - 22;
  const earliest = Math.max(0, end - 65535);
  while (end >= earliest && (zip.readUInt32LE(end) !== zipEnd || zip.readUInt16LE(end + 20) !== zip.length - end - 22)) end--;
  if (end < earliest || zip.readUInt32LE(end + 4) !== 0) throw invalid();
  const count = zip.readUInt16LE(end + 10);
  let cursor = zip.readUInt32LE(end + 16);
  if (count > maxEntries || count !== zip.readUInt16LE(end + 8) || cursor + zip.readUInt32LE(end + 12) !== end) throw invalid();
  const directory = cursor, entries = new Map();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== zipCentral || zip.readUInt16LE(cursor + 34) !== 0) throw invalid();
    const start = cursor + 46;
    const nameEnd = start + zip.readUInt16LE(cursor + 28);
    const next = nameEnd + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    if (next > end) throw invalid();
    const name = zip.toString('utf8', start, nameEnd);
    if (entries.has(name)) throw invalid();
    entries.set(name, {
      flags: zip.readUInt16LE(cursor + 8), method: zip.readUInt16LE(cursor + 10), crc: zip.readUInt32LE(cursor + 16),
      compressed: zip.readUInt32LE(cursor + 20), length: zip.readUInt32LE(cursor + 24), at: zip.readUInt32LE(cursor + 42)
    });
    cursor = next;
  }
  if (cursor !== end) throw invalid();

  return name => {
    const entry = entries.get(name);
    if (!entry) throw invalid();
    const { flags, method, crc, compressed, length, at } = entry;
    if ((flags & 1) || ![0, 8].includes(method) || length > maxXml ||
        at + 30 > directory || zip.readUInt32LE(at) !== zipLocal || zip.readUInt16LE(at + 8) !== method) throw invalid();
    const nameEnd = at + 30 + zip.readUInt16LE(at + 26);
    const start = nameEnd + zip.readUInt16LE(at + 28);
    if (start + compressed > directory || zip.toString('utf8', at + 30, nameEnd) !== name) throw invalid();
    const packed = zip.subarray(start, start + compressed);
    const part = method === 8 ? inflateRawSync(packed, { maxOutputLength: maxXml }) : packed;
    if (part.length !== length || crc32(part) !== crc) throw invalid();
    return part;
  };
}

const xmlEntities = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
function unescapeXml(value) {
  return value.replace(/&([^;]+);|&/g, (entity, name) => {
    if (xmlEntities.has(name)) return xmlEntities.get(name);
    const hex = /^#x[\da-f]{1,6}$/i.test(name), decimal = /^#\d{1,7}$/.test(name);
    if (!hex && !decimal) throw invalid();
    const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) throw invalid();
    return String.fromCodePoint(point);
  });
}

function xmlPart(bytes) {
  const order = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  const encoding = order === 0xfffe ? 'utf-16le' : order === 0xfeff ? 'utf-16be' : 'utf-8';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
  const tokens = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_:][\w.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gy;
  const attrs = /\s+([A-Za-z_:][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const root = { children: [], text: '' };
  const stack = [root];
  let count = 0;
  while (tokens.lastIndex < xml.length) {
    const token = tokens.exec(xml);
    if (!token || ++count > 500000 || stack.length > 48) throw invalid();
    const [, cdata, closing, qualified, attributes, selfClosing, text] = token;
    const parent = stack.at(-1);
    if (qualified) {
      if (closing) {
        if (stack.length === 1 || parent.qualified !== qualified || attributes || selfClosing) throw invalid();
        stack.pop();
      } else {
        const node = {
          qualified, tag: qualified.split(':').at(-1), children: [], text: '',
          attrs: Object.fromEntries(Array.from(attributes.matchAll(attrs), match => [match[1], unescapeXml(match[2] ?? match[3])]))
        };
        parent.children.push(node);
        if (!selfClosing) stack.push(node);
      }
    } else if (cdata !== undefined) {
      parent.text += cdata;
    } else if (text !== undefined) {
      parent.text += unescapeXml(text);
    }
  }
  if (stack.length !== 1 || root.children.length !== 1 || root.text.trim()) throw invalid();
  return root.children[0];
}

const children = (node, tag) => node?.children.filter(child => child.tag === tag) || [];
const child = (node, tag) => node?.children.find(element => element.tag === tag);
function relationTarget(part, relation) {
  const target = relation.attrs.Target;
  if (!target || relation.attrs.TargetMode === 'External' || /^[a-z][\w+.-]*:/i.test(target) || /[\#?\\]/.test(target)) throw invalid();
  const name = decodeURI(target);
  const result = name.startsWith('/') ? posix.normalize(name).slice(1) : posix.join(posix.dirname(part), name);
  if (!result || result.startsWith('../')) throw invalid();
  return result;
}

function workbookParts(read) {
  const readXml = name => xmlPart(read(name));
  const workbookRel = children(readXml('_rels/.rels'), 'Relationship').find(item => /\/officeDocument$/.test(item.attrs.Type));
  if (!workbookRel) throw invalid();
  const workbook = relationTarget('', workbookRel);
  const relationshipPart = posix.join(posix.dirname(workbook), '_rels', posix.basename(workbook) + '.rels');
  const relations = children(readXml(relationshipPart), 'Relationship');
  const worksheets = new Map(relations.filter(item => /\/worksheet$/.test(item.attrs.Type)).map(item => [item.attrs.Id, item]));
  const sheets = children(child(readXml(workbook), 'sheets'), 'sheet');
  const firstSheet = sheets.map(sheet => Object.entries(sheet.attrs).find(([key]) => key.endsWith(':id'))?.[1])
    .map(id => worksheets.get(id)).find(Boolean);
  if (!firstSheet) throw new WorkbenchError(400, 'XLSX 中没有可导入的工作表。');
  const shared = relations.find(item => /\/sharedStrings$/.test(item.attrs.Type));
  return {
    sheet: readXml(relationTarget(workbook, firstSheet)),
    sharedStrings: shared ? children(readXml(relationTarget(workbook, shared)), 'si').map(richText) : []
  };
}

function richText(container) {
  return (container?.children || []).map(node => node.tag === 't' ? node.text :
    node.tag === 'r' ? child(node, 't')?.text || '' : '').join('')
    .replace(/_x([\da-f]{4})_/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function cellValue(cell, strings, label) {
  if (!cell) return '';
  if (child(cell, 'f')) throw new WorkbenchError(400, 'XLSX 单元格 ' + label + ' 包含公式。请粘贴为纯值后重新导入。');
  const type = cell.attrs.t;
  const value = child(cell, 'v')?.text ?? '';
  if (type === 'e') throw new WorkbenchError(400, 'XLSX 单元格 ' + label + ' 包含错误值 ' + value.slice(0, 20) + '。请修正后重试。');
  if (type === 'inlineStr') return richText(child(cell, 'is'));
  if (type === 's') {
    const index = /^\d+$/.test(value.trim()) ? Number(value) : -1;
    if (index < 0 || index >= strings.length) throw new WorkbenchError(400, 'XLSX 单元格 ' + label + ' 的共享文本无法读取。');
    return strings[index];
  }
  if (type === 'b') return value === '1' ? 'TRUE' : value === '0' ? 'FALSE' : value;
  return value;
}

export function readPromptXlsx(zip, headers, rowLimit) {
  let parts;
  try { parts = workbookParts(workbookZip(zip)); }
  catch (error) { throw error instanceof WorkbenchError ? error : invalid(); }
  const { sheet, sharedStrings } = parts;
  const data = child(sheet, 'sheetData');
  const rows = children(data, 'row');
  let columns, previous = 0;
  const templates = [];
  for (const row of rows) {
    const index = Number(row.attrs.r || previous + 1);
    if (!Number.isSafeInteger(index) || index <= previous || index > 1048576) throw invalid();
    previous = index;
    const cells = new Map();
    for (const cell of children(row, 'c')) {
      const location = /^([A-Z]{1,3})(\d{1,7})$/.exec(cell.attrs.r || '');
      if (!location || Number(location[2]) !== index || cells.has(location[1])) throw invalid();
      cells.set(location[1], cell);
    }
    if (!columns) {
      if (!cells.size || [...cells.values()].every(cell => !child(cell, 'v') && !child(cell, 'is') && !child(cell, 'f'))) continue;
      const positions = new Map();
      for (const [column, cell] of cells) {
        const heading = cellValue(cell, sharedStrings, column + index).trim().toLowerCase();
        const at = headers.findIndex(aliases => aliases.includes(heading));
        if (at < 0) continue;
        if (positions.has(at)) throw new WorkbenchError(400, 'XLSX 表头的 ' + column + index + ' 与同名字段重复。');
        positions.set(at, column);
      }
      if (positions.size !== headers.length) {
        throw new WorkbenchError(400, '请在 XLSX 首张工作表的表头中填写「名称」「分组」「提示词」三列。');
      }
      columns = headers.map((_, at) => positions.get(at));
      continue;
    }
    const fields = columns.map(column => cellValue(cells.get(column), sharedStrings, column + index));
    if (fields.every(value => !value.trim())) continue;
    if (templates.length >= rowLimit) throw new WorkbenchError(400, '一次最多导入 ' + rowLimit + ' 条模板。');
    templates.push({ row: index, fields });
  }
  if (!columns) throw new WorkbenchError(400, 'XLSX 首张工作表没有表头。');
  return templates;
}

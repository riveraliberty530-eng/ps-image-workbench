import { crc32, deflateRawSync } from 'node:zlib';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationType = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationshipXml = content =>
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + content + '</Relationships>';
const relationship = (id, type, target) =>
  '<Relationship Id="' + id + '" Type="' + relationType + '/' + type + '" Target="' + target + '"/>';

function zipParts(parts) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const filename = Buffer.from(name);
    const xml = Buffer.from(text);
    const data = deflateRawSync(xml);
    const local = Buffer.alloc(30), record = Buffer.alloc(46), crc = crc32(xml);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(xml.length, 22);
    local.writeUInt16LE(filename.length, 26);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(8, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(data.length, 20);
    record.writeUInt32LE(xml.length, 24);
    record.writeUInt16LE(filename.length, 28);
    record.writeUInt32LE(offset, 42);
    locals.push(local, filename, data);
    central.push(record, filename);
    offset += local.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(parts).length;
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function makePromptWorkbook(textCell = '<c r="G4" t="s"><v>1</v></c>') {
  const sheet = rows => '<worksheet xmlns="' + spreadsheet + '"><sheetData>' + rows + '</sheetData></worksheet>';
  const types = {
    '/xl/workbook.xml': 'spreadsheetml.sheet.main+xml',
    '/xl/worksheets/sheet1.xml': 'spreadsheetml.worksheet+xml',
    '/xl/worksheets/sheet2.xml': 'spreadsheetml.worksheet+xml',
    '/xl/sharedStrings.xml': 'spreadsheetml.sharedStrings+xml'
  };
  const overrides = Object.entries(types).map(([part, type]) =>
    '<Override PartName="' + part + '" ContentType="application/vnd.openxmlformats-officedocument.' + type + '"/>').join('');
  return zipParts({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' + overrides + '</Types>',
    '_rels/.rels': relationshipXml(relationship('rId1', 'officeDocument', 'xl/workbook.xml')),
    'xl/workbook.xml': '<workbook xmlns="' + spreadsheet + '" xmlns:r="' + relationType + '"><sheets>' +
      '<sheet name="模板" sheetId="2" r:id="rId2"/><sheet name="忽略" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relationshipXml(
      relationship('rId1', 'worksheet', 'worksheets/sheet1.xml') +
      relationship('rId2', 'worksheet', '/xl/worksheets/sheet2.xml') +
      relationship('rId3', 'sharedStrings', 'sharedStrings.xml')
    ),
    'xl/worksheets/sheet1.xml': sheet('<row r="1"><c r="A1" t="e"><v>#VALUE!</v></c></row>'),
    'xl/worksheets/sheet2.xml': sheet('<row r="1"/><row r="2">' +
      '<c r="C2" t="inlineStr"><is><t>分组</t></is></c>' +
      '<c r="E2" t="s"><v>0</v></c>' +
      '<c r="G2" t="inlineStr"><is><t>提示词</t></is></c></row><row r="4">' +
      '<c r="C4" t="inlineStr"><is><t>箱包 &amp; 细节</t></is></c>' +
      '<c r="E4" t="inlineStr"><is><r><t>五金</t></r><r><t>近摄</t></r></is></c>' +
      textCell + '<c r="H4"><f>1+1</f><v>2</v></c></row>'),
    'xl/sharedStrings.xml': '<sst xmlns="' + spreadsheet + '" count="2" uniqueCount="2"><si><t>名称</t></si>' +
      '<si><r><t>银色,"五金"</t></r><r><t>&#13;\n侧光</t></r></si></sst>'
  });
}

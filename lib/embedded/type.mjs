import { defineTool, enumeration, layerId, num } from './schema.mjs';

const tuple = (length, items, description) => ({type:'array', minItems:length, maxItems:length, items, description});
const typeFields = {
  text:{type:'string', description:'原样写入的文案；换行会保留。'},
  name:{type:'string', minLength:1},
  font:{type:'string', minLength:1, description:'已安装字体的 PostScript 名称，精确到字重，例如 MicrosoftYaHei-Bold。'},
  size_pt:num(0.1,1296),
  color_rgb:tuple(3,num(0,255),'红、绿、蓝三个分量'),
  position_px:tuple(2,{type:'number'},'画布像素坐标 [x,y]。点文字为基线起点，段落文字为文本框原点。'),
  box_px:tuple(2,num(0.1,100000),'可选的段落文本框 [宽,高]，单位为像素。'),
  tracking:num(-1000,10000),
  leading_pt:num(0.1,5000),
  justification:enumeration('LEFT','CENTER','RIGHT','LEFTJUSTIFIED','CENTERJUSTIFIED','RIGHTJUSTIFIED','FULLYJUSTIFIED'),
  faux_bold:{type:'boolean'},
  faux_italic:{type:'boolean'}
};

export const typeTools = [
  defineTool('photoshop_create_text_advanced',
    '创建可编辑的点文字或段落文字图层，精确设置字体、字号、位置、字距、行距和对齐。',
    typeFields,['text','font','size_pt','position_px']),
  defineTool('photoshop_edit_text_advanced',
    '按 layer_id 编辑现有文字图层的内容或指定的排版属性。字号和行距用点，位置和文本框用像素。',
    {layer_id:layerId,...typeFields},['layer_id'])
];

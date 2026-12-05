import { defineTool, enumeration } from './schema.mjs';

const pixels = {type:'number'};
const name = {type:'string', minLength:1};
const flag = {type:'boolean'};
const list = (items, minItems, maxItems) => ({type:'array', minItems, maxItems, items});
const point = list(pixels, 2, 2);
const object = (properties, required) => ({type:'object', properties, required, additionalProperties:false});
const selectionOptions = {
  mode:enumeration('REPLACE', 'EXTEND', 'DIMINISH', 'INTERSECT'),
  feather_px:{type:'number', minimum:0, maximum:1000},
  anti_alias:flag
};
const knot = object({anchor:point, left:point, right:point, smooth:flag}, ['anchor']);
const subpath = object({closed:flag, points:list(knot, 2, 2000)}, ['points']);
const guide = object({direction:enumeration('HORIZONTAL', 'VERTICAL'), position_px:pixels}, ['direction', 'position_px']);

export const geometryTools = [
  defineTool('photoshop_create_vector_shape',
    '创建可编辑纯色矢量矩形、圆角矩形或椭圆图层。bounds_px 为 [左,上,右,下]，color_rgb 为 [红,绿,蓝]。',
    {name, shape:enumeration('rectangle', 'roundedRectangle', 'ellipse'), bounds_px:list(pixels, 4, 4),
      color_rgb:list({type:'number', minimum:0, maximum:255}, 3, 3), radius_px:{type:'number', minimum:0, maximum:100000}},
    ['name', 'shape', 'bounds_px', 'color_rgb']),
  defineTool('photoshop_create_bezier_path',
    '创建可编辑的命名贝塞尔路径。每个锚点及其可选左右手柄均使用画布像素坐标。可含多个开放或闭合子路径。',
    {name, subpaths:list(subpath, 1, 100)}, ['name', 'subpaths']),
  defineTool('photoshop_path_to_selection',
    '将已有命名路径转为选区，支持羽化、抗锯齿及与原选区相加、相交或相减。',
    {name, ...selectionOptions}, ['name']),
  defineTool('photoshop_select_polygon',
    '以至少三个像素坐标点建立多边形选区，支持羽化、抗锯齿与选区合并模式。',
    {points:list(point, 3, 2000), ...selectionOptions}, ['points']),
  defineTool('photoshop_set_document_guides',
    '按给定的像素位置追加水平或垂直参考线，保留文档中原有的参考线。',
    {guides:list(guide, 0, 500)}, ['guides'])
];

import { agentTools, validateAgentStep } from './ps-agent-tools.mjs';
import { WorkbenchError } from './service-utils.mjs';

const maxLayers = 20;
const schemaOf = name => agentTools.find(tool => tool.name === name).inputSchema;
const textSchema = schemaOf('create_text');
const rectSchema = schemaOf('create_rectangle');
const shapeSchema = schemaOf('create_shape');
const gradientSchema = schemaOf('create_gradient_fill');
const { shape: _ignoredShape, ...ellipseProps } = shapeSchema.properties;
const ellipseRequired = shapeSchema.required.filter(k => k !== 'shape');

const variants = [
  {
    type:'object',
    properties:{kind:{type:'string', enum:['text']}, ...textSchema.properties},
    required:['kind', ...textSchema.required],
    additionalProperties:false
  },
  {
    type:'object',
    properties:{
      kind:{type:'string', enum:['rectangle']},
      ...rectSchema.properties,
      radius:shapeSchema.properties.radius,
      strokeColor:shapeSchema.properties.strokeColor,
      strokeWidth:shapeSchema.properties.strokeWidth,
      fillOpacity:shapeSchema.properties.fillOpacity
    },
    required:['kind', ...rectSchema.required],
    additionalProperties:false
  },
  {
    type:'object',
    properties:{kind:{type:'string', enum:['ellipse']}, ...ellipseProps},
    required:['kind', ...ellipseRequired],
    additionalProperties:false
  },
  {
    type:'object',
    properties:{kind:{type:'string', enum:['gradient']}, ...gradientSchema.properties},
    required:['kind', ...gradientSchema.required],
    additionalProperties:false
  }
];
const supportedKinds = new Set(['text', 'rectangle', 'ellipse', 'gradient']);

export const layoutTool = {
  name:'compose_layout',
  description:'在当前文档中从底到顶新建 1 至 20 个可编辑图层，一次撤销整组排版。支持 text（文字/段落/竖排）、rectangle（矩形或带 radius 圆角矩形）、ellipse（椭圆）、gradient（渐变衬底）。各层可独立编辑。',
  inputSchema:{
    type:'object',
    properties:{layers:{type:'array', minItems:1, maxItems:maxLayers, items:{oneOf:variants}}},
    required:['layers'], additionalProperties:false
  }
};

export function layoutSteps(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args,'layers') ||
      Object.keys(args).length !== 1 || !Array.isArray(args.layers) ||
      args.layers.length < 1 || args.layers.length > maxLayers) {
    throw new WorkbenchError(400,'排版需要在 layers 中按从底到顶的顺序提供 1 至 20 个图层。');
  }
  return Array.from(args.layers, (layer, index) => {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer) || !Object.hasOwn(layer,'kind') ||
        typeof layer.kind !== 'string' || !supportedKinds.has(layer.kind)) {
      throw new WorkbenchError(400,'排版第 ' + (index + 1) + ' 层的 kind 需要为 text、rectangle、ellipse 或 gradient。');
    }
    const {kind, ...fields} = layer;
    try {
      if (kind === 'text') return validateAgentStep({name:'create_text', arguments:fields});
      if (kind === 'ellipse') return validateAgentStep({name:'create_shape', arguments:{shape:'ellipse', ...fields}});
      if (kind === 'gradient') return validateAgentStep({name:'create_gradient_fill', arguments:fields});
      const usesShape = (fields.radius !== undefined && fields.radius > 0) ||
        fields.strokeColor !== undefined || fields.strokeWidth !== undefined || fields.fillOpacity !== undefined;
      if (!usesShape) {
        const {radius: _r, ...plain} = fields;
        return validateAgentStep({name:'create_rectangle', arguments:plain});
      }
      return validateAgentStep({name:'create_shape', arguments:{shape:fields.radius > 0 ? 'roundedRectangle' : 'rectangle', ...fields}});
    } catch (error) {
      throw new WorkbenchError(400,'排版第 ' + (index + 1) + ' 层有误。' + error.message);
    }
  });
}

import { WorkbenchError } from './service-utils.mjs';

const number = (minimum, maximum, description) => ({type:'number', minimum, maximum, description});
const integer = (minimum, maximum, description) => ({type:'integer', minimum, maximum, description});
const string = (maxLength, description) => ({type:'string', minLength:1, maxLength, description});
const choices = (values, description) => ({type:'string', enum:values, ...(description && {description})});
const bool = description => ({type:'boolean', ...(description && {description})});
const name = string(96, '文档或图层名称');
const layerId = integer(0, 2147483647, 'inspect_document 返回的图层 ID，省略时使用当前图层');
const clipToLayer = {type:'boolean', description:'仅调整指定的基底内容层。已剪贴的图层不能作为新基底，省略时按 Photoshop 默认方式创建。'};
const color = {type:'string', pattern:'^#[0-9a-fA-F]{6}$', description:'RGB 十六进制颜色，例如 #FFCC00'};
const coordinate = number(-300000, 300000, '画布像素坐标，原点在左上');
const extent = integer(1, 30000, '像素尺寸');
const textStyle = {
  text:string(2000, '可编辑文字的完整内容'), size:number(0.1, 1296, '字号，单位 pt'),
  font:string(128, '已安装字体的 PostScript 名称或字体家族'), color,
  align:choices(['left','center','right']),
  boxWidth:integer(1, 30000, '段落文本框宽度（px），与 boxHeight 成对传入启用自动换行'),
  boxHeight:integer(1, 30000, '段落文本框高度（px），与 boxWidth 成对传入启用自动换行'),
  tracking:integer(-1000, 10000, '字距（千分之 em）'),
  leading:number(0.1, 5000, '固定行距（pt）'),
  direction:choices(['horizontal','vertical'], '文字方向：横排或竖排'),
  bold:bool('仿粗体'),
  italic:bool('仿斜体')
};
const blendModes = [
  'normal','dissolve','darken','multiply','colorBurn','linearBurn',
  'lighten','screen','colorDodge','linearDodge',
  'overlay','softLight','hardLight','vividLight','linearLight','pinLight',
  'difference','exclusion','hue','saturation','color','luminosity'
];
const layerProperties = {
  name, opacity:number(0, 100, '不透明度百分比'), fillOpacity:number(0, 100, '填充不透明度百分比'),
  visible:bool(), blendMode:choices(blendModes),
  clipped:bool('是否剪贴蒙版到下方基底图层'), locked:bool('全部锁定状态（设为 false 可解锁背景层）')
};
const anchorChoices = [
  'topLeft','topCenter','topRight',
  'middleLeft','middleCenter','middleRight',
  'bottomLeft','bottomCenter','bottomRight'
];
function tool(name, description, properties, required = []) {
  return {name, description, inputSchema:{type:'object', properties, required, additionalProperties:false}};
}

export const agentTools = [
  tool('inspect_document','读取当前画布、选区、活动图层和图层树。按名称查找可同时看到所在组。翻页时保留筛选词并传 nextLayerOffset。',{
    includePreview:{type:'boolean',description:'是否读取当前画布的 JPEG 预览'},
    nameContains:string(160,'按图层或组名包含的文字查找，忽略英文字母大小写'),
    offset:integer(0,2147483647,'当前筛选结果的起始行，从 0 计数。下一页使用上次返回的 nextLayerOffset'),
    limit:integer(1,160,'本页最多读取几行图层，组也占一行')
  }),
  tool('list_fonts','只读查询本机 Photoshop 已安装字体，返回准确 PostScript 名，避免排字时选错字体。',{
    query:string(80,'可选筛选关键词，匹配字体名、家族或 PostScript 名'),
    limit:integer(1,100,'最多返回条数，默认 40')
  }),
  tool('create_document','新建独立 RGB 文档并激活，适合从零设计。尺寸为像素。',{
    name, width:extent, height:extent, resolution:number(1, 1200, '分辨率 ppi，默认 72'),
    background:choices(['white','transparent'])
  },['name','width','height']),
  tool('create_text','新建可编辑文字层。默认点文字（x、y 为基线）；成对传 boxWidth/boxHeight 时为段落文本框。',{
    name, ...textStyle, x:coordinate, y:coordinate
  },['text','x','y','size','color']),
  tool('edit_text','修改现有文字图层。可调整文字、字号、字体、颜色、对齐、行距字距、段落框或竖排，不栅格化。',{
    layerId, ...textStyle
  }),
  tool('create_rectangle','创建可编辑的纯色矩形形状图层，x、y 是左上角。',{
    name, x:coordinate, y:coordinate, width:extent, height:extent, color
  },['name','x','y','width','height','color']),
  tool('create_shape','创建可编辑矢量形状图层，支持圆角矩形、胶囊形、椭圆及矩形，可选矢量描边与填充不透明度。',{
    name, shape:choices(['rectangle','roundedRectangle','ellipse','pill']),
    x:coordinate, y:coordinate, width:extent, height:extent, color,
    radius:number(0,100000,'圆角半径 px（roundedRectangle 时使用，默认 12）'),
    strokeColor:color, strokeWidth:number(0.5,500,'可选矢量描边宽度 px'),
    fillOpacity:number(0,100,'填充不透明度百分比')
  },['name','shape','x','y','width','height','color']),
  tool('create_gradient_fill','创建可编辑线性或径向渐变填充图层（如海报暗角渐变衬底、透明过渡遮罩）。',{
    name, style:choices(['linear','radial']), angle:number(-360,360,'角度，90 为自下而上，-90 为自上而下'),
    startColor:color, endColor:color,
    startOpacity:number(0,100,'起点不透明度%，默认 100'), endOpacity:number(0,100,'终点不透明度%，默认 0'),
    x:coordinate, y:coordinate, width:extent, height:extent, clipToLayer
  },['name','startColor','endColor']),
  tool('apply_layer_style','为文字、形状或主体图层添加或清除可编辑图层样式（投影、描边、外发光）。',{
    layerId, clear:bool('设为 true 时清除该图层全部效果'),
    dropShadow:{type:'object', additionalProperties:false, properties:{
      color, opacity:number(0,100), angle:number(-360,360), distance:number(0,30000), size:number(0,250), spread:number(0,100)
    }},
    stroke:{type:'object', additionalProperties:false, required:['color','width'], properties:{
      color, width:number(1,250), position:choices(['outside','inside','center']), opacity:number(0,100)
    }},
    outerGlow:{type:'object', additionalProperties:false, required:['color','size'], properties:{
      color, opacity:number(0,100), size:number(0,250), spread:number(0,100)
    }}
  }),
  tool('set_layer','修改图层名称、不透明度、填充不透明度、可见性、22 种混合模式、剪贴或锁定状态。',{layerId, ...layerProperties}),
  tool('transform_layer','围绕图层中心缩放（支持等比 scale 或独立 scaleX/scaleY）、旋转、镜像翻转与像素平移。',{
    layerId, scale:number(0.1, 1600, '等比缩放百分比'), scaleX:number(0.1, 1600, '水平缩放百分比'), scaleY:number(0.1, 1600, '垂直缩放百分比'),
    angle:number(-360,360,'顺时针角度'), flipHorizontal:bool('水平翻转'), flipVertical:bool('垂直翻转'),
    dx:coordinate, dy:coordinate
  }),
  tool('align_layer','将整个图层或组按像素对齐到画布、当前选区或指定参照图层外框。至少指定一轴，保留选区。',{
    layerId, reference:choices(['canvas','selection','layer']),
    referenceLayerId:integer(0,2147483647,'当 reference=layer 时的参照图层 ID'),
    horizontal:choices(['left','center','right']), vertical:choices(['top','center','bottom'])
  },['reference']),
  tool('distribute_layers','沿水平或垂直方向将同一父级的图层或组按内容边缘等间距排布。省略 gapPx 时固定两端均分，指定 gapPx 时固定首层。保留像素选区。',{
    layerIds:{type:'array', minItems:3, maxItems:40, uniqueItems:true, items:integer(0,2147483647,'inspect_document 返回的目标图层 ID')},
    axis:choices(['horizontal','vertical']), gapPx:integer(0,30000,'可选固定边缘间距 px，0 为紧贴')
  },['layerIds','axis']),
  tool('reorder_layer','调整图层或组的上下堆叠层级，或将其移入指定图层组内。',{
    layerId, placement:choices(['front','back','forward','backward','before','after','inside']),
    targetLayerId:integer(0,2147483647,'before/after/inside 时的参照图层或组 ID')
  },['placement']),
  tool('duplicate_layer','将指定图层或图层组复制到原位置之上，激活副本。',{layerId, name}),
  tool('group_layers','将相同父级下的图层编组，保持所选图层相对堆叠顺序，置于其中最高图层的位置。',{
    name, layerIds:{type:'array', minItems:1, maxItems:40, uniqueItems:true, items:layerId}
  },['name','layerIds']),
  tool('delete_layer','删除指定图层/组，或仅解散图层组（ungroupOnly=true 时保留所有子层）。',{
    layerId, ungroupOnly:bool('设为 true 时仅解散组并保留内部图层')
  }),
  tool('adjust_brightness_contrast','在目标图层之上新建可编辑亮度/对比度调整图层。选区存在时作为调整蒙版。',{
    layerId, name, clipToLayer, brightness:integer(-150,150,'亮度变化'), contrast:integer(-50,100,'对比度变化')
  },['brightness','contrast']),
  tool('adjust_hue_saturation','在目标图层之上新建可编辑色相/饱和度调整图层。选区存在时作为调整蒙版。',{
    layerId, name, clipToLayer, hue:integer(-180,180,'色相偏移'), saturation:integer(-100,100,'饱和度变化'),
    lightness:integer(-100,100,'明度变化')
  },['hue','saturation','lightness']),
  tool('adjust_color_balance','新建可编辑色彩平衡调整层，调整阴影/中间调/高光的冷暖与色彩倾向。',{
    layerId, name, clipToLayer, tone:choices(['midtones','shadows','highlights']),
    cyanRed:integer(-100,100,'青-红'), magentaGreen:integer(-100,100,'洋红-绿'), yellowBlue:integer(-100,100,'黄-蓝'),
    preserveLuminosity:bool('保留明度，默认 true')
  }),
  tool('adjust_levels','新建可编辑色阶调整层，控制黑场、灰场中间调伽马与白场。',{
    layerId, name, clipToLayer, blackPoint:integer(0,253,'输入黑场 0..253'),
    gamma:number(0.1,9.99,'中间调伽马，默认 1.0'), whitePoint:integer(2,255,'输入白场 2..255'),
    outputBlack:integer(0,255,'输出黑场'), outputWhite:integer(0,255,'输出白场')
  }),
  tool('adjust_vibrance','新建可编辑自然饱和度调整层，保护肤色不过饱和。',{
    layerId, name, clipToLayer, vibrance:integer(-100,100,'自然饱和度'), saturation:integer(-100,100,'饱和度')
  }),
  tool('smart_filter','在像素层或智能对象副本上添加可编辑的智能滤镜。高斯模糊只需半径，USM 锐化可指定数量与阈值。',{
    layerId, name, filter:choices(['gaussianBlur','unsharpMask']), radius:number(0.1,250,'半径（像素）'),
    amount:integer(1,500,'USM 锐化数量百分比，默认 100'), threshold:integer(0,255,'USM 阈值，默认 0')
  },['filter','radius']),
  tool('select_region','建立新的矩形或椭圆选区，供局部重绘、蒙版与调整使用。x、y 为画布内左上角，shape=clear 可取消选区。',{
    shape:choices(['rectangle','ellipse','clear']), x:integer(0,300000,'左上角 x 像素'), y:integer(0,300000,'左上角 y 像素'),
    width:extent, height:extent, feather:number(0,250,'可选羽化半径，单位像素')
  },['shape']),
  tool('modify_selection','对选区进行载入图层透明边界、反选、扩展、收缩、羽化、平滑或扩边操作。',{
    operation:choices(['fromLayerAlpha','invert','expand','contract','feather','smooth','border']),
    layerId, pixels:number(0.2,500,'扩展/收缩/羽化/平滑/描边像素值')
  },['operation']),
  tool('mask_selection','根据当前选区添加可编辑图层蒙版，选区以内可见。图层必须尚无蒙版。',{layerId}),
  tool('cutout_subject','复制目标像素层或智能对象，调用 Photoshop 主体识别并生成可编辑蒙版。',{layerId}),
  tool('resize_canvas','调整画布大小（扩边）、缩放图像尺寸、裁切透明边缘或按当前选区裁切。',{
    operation:choices(['canvasSize','imageSize','trimTransparent','cropSelection']),
    width:extent, height:extent, anchor:choices(anchorChoices)
  },['operation']),
  tool('export_document','将当前画布导出为高清 PNG 或 JPEG 到图片保存目录，不修改原文档历史记录。',{
    format:choices(['png','jpeg']), maxEdgePx:integer(64,16000,'可选最长边缩放上限'),
    quality:integer(1,12,'JPEG 质量 1-12，默认 10'), filename:string(80,'可选导出文件名')
  })
];

function invalid(message) {
  throw new WorkbenchError(400, 'Photoshop 工具参数有误。' + message);
}
function validateField(value, schema, field) {
  if (schema.enum && !schema.enum.includes(value)) invalid(field + ' 选项无效。');
  if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length > (schema.maxLength ?? Infinity) ||
        (schema.minLength && !value.trim()) || (schema.pattern && !new RegExp(schema.pattern).test(value)) ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) invalid(field + ' 文本无效。');
  } else if (schema.type === 'integer' || schema.type === 'number') {
    if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) ||
        value < schema.minimum || value > schema.maximum) invalid(field + ' 数值超出范围。');
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') invalid(field + ' 应为布尔值。');
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems ||
        (schema.uniqueItems && new Set(value).size !== value.length)) invalid(field + ' 列表无效。');
    value.forEach(item => validateField(item, schema.items, field));
  } else if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field + ' 应为对象。');
    for (const req of schema.required || []) {
      if (!Object.hasOwn(value, req)) invalid(field + ' 缺少 ' + req + '。');
    }
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties || {}, k)) invalid(field + ' 不支持参数 ' + k + '。');
      validateField(v, schema.properties[k], field + '.' + k);
    }
  }
}
export function validateAgentStep(step) {
  const definition = agentTools.find(tool => tool.name === step?.name);
  if (!definition) invalid('未知工具。');
  const args = step.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) invalid('arguments 应为对象。');
  const {properties, required} = definition.inputSchema;
  for (const key of required) {
    if (!Object.hasOwn(args,key)) invalid('缺少 ' + key + '。');
  }
  for (const [key,value] of Object.entries(args)) {
    if (!Object.hasOwn(properties,key)) invalid('不支持参数 ' + key + '。');
    validateField(value,properties[key],key);
  }
  if (['set_layer','transform_layer','edit_text','apply_layer_style','adjust_color_balance','adjust_levels','adjust_vibrance'].includes(step.name) &&
      !Object.keys(args).some(key => key !== 'layerId' && key !== 'clipToLayer' &&
        (key !== 'name' || step.name === 'set_layer'))) {
    invalid('需要提供至少一项修改。');
  }
  if (['create_text','edit_text'].includes(step.name) &&
      (Object.hasOwn(args, 'boxWidth') !== Object.hasOwn(args, 'boxHeight'))) {
    invalid('段落文本框需要同时指定 boxWidth 和 boxHeight。');
  }
  if (step.name === 'create_gradient_fill') {
    const rectKeys = ['x','y','width','height'];
    const present = rectKeys.filter(k => Object.hasOwn(args, k)).length;
    if (present > 0 && present < 4) invalid('指定渐变局部范围需要同时传入 x、y、width、height。');
  }
  if (step.name === 'apply_layer_style') {
    const hasEffect = Boolean(args.dropShadow || args.stroke || args.outerGlow);
    if (!args.clear && !hasEffect) invalid('请指定 clear:true 或至少一项图层样式。');
    if (args.clear && hasEffect) invalid('清除样式时不能同时添加新样式。');
  }
  if (step.name === 'align_layer') {
    if (!args.horizontal && !args.vertical) invalid('请指定水平或垂直对齐方式。');
    if (args.reference === 'layer' && !Object.hasOwn(args, 'referenceLayerId')) invalid('按图层对齐需要指定 referenceLayerId。');
    if (args.reference !== 'layer' && Object.hasOwn(args, 'referenceLayerId')) invalid('仅 reference=layer 时可传 referenceLayerId。');
  }
  if (step.name === 'reorder_layer') {
    const needsTarget = ['before','after','inside'].includes(args.placement);
    if (needsTarget && !Object.hasOwn(args, 'targetLayerId')) invalid('该排布方式需要指定 targetLayerId。');
    if (!needsTarget && Object.hasOwn(args, 'targetLayerId')) invalid('front/back/forward/backward 不需要 targetLayerId。');
    if (needsTarget && args.layerId !== undefined && args.targetLayerId === args.layerId) invalid('不能将图层相对于自身移动。');
  }
  if (step.name === 'adjust_levels' && (args.blackPoint ?? 0) >= (args.whitePoint ?? 255)) {
    invalid('黑场必须小于白场。');
  }
  if (step.name === 'smart_filter' && args.filter === 'gaussianBlur' &&
      (args.amount !== undefined || args.threshold !== undefined)) invalid('高斯模糊仅接受半径参数。');
  if (step.name === 'select_region') {
    if (args.shape === 'clear' && Object.keys(args).length > 1) invalid('取消选区只需传入 shape。');
    if (args.shape !== 'clear' && ['x','y','width','height'].some(key => !Object.hasOwn(args,key))) {
      invalid('建立选区需要 x、y、width、height。');
    }
  }
  if (step.name === 'modify_selection') {
    const needsPixels = ['expand','contract','feather','smooth','border'].includes(args.operation);
    if (needsPixels && !Object.hasOwn(args, 'pixels')) invalid('该选区操作需要提供 pixels。');
    if (!needsPixels && Object.hasOwn(args, 'pixels')) invalid(args.operation + ' 不需要 pixels 参数。');
    if (args.operation === 'smooth' && (!Number.isInteger(args.pixels) || args.pixels < 1 || args.pixels > 100)) {
      invalid('smooth 半径应为 1 至 100 的整数。');
    }
  }
  if (step.name === 'resize_canvas') {
    const needsSize = ['canvasSize','imageSize'].includes(args.operation);
    if (needsSize && (!Object.hasOwn(args, 'width') || !Object.hasOwn(args, 'height'))) {
      invalid('调整画布或图像大小需要提供 width 和 height。');
    }
    if (!needsSize && (Object.hasOwn(args, 'width') || Object.hasOwn(args, 'height'))) {
      invalid(args.operation + ' 不需要 width 和 height。');
    }
    if (needsSize && args.width * args.height > 100000000) invalid('画布最多 1 亿像素。');
    if (args.operation !== 'canvasSize' && Object.hasOwn(args, 'anchor')) invalid('仅 canvasSize 支持 anchor。');
  }
  if (step.name === 'create_document' && args.width * args.height > 100000000) invalid('画布最多 1 亿像素。');
  return {name:step.name, arguments:{...args}};
}

export function validateAgentInspection(args) {
  return validateAgentStep({name:'inspect_document', arguments:args}).arguments;
}

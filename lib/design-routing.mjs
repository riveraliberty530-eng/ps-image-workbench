const routeTools = {generate:'generate_image', canvas:'edit_canvas_image', selection:'retouch_selection'};
export const imageTools = new Set(Object.values(routeTools));
export const readOnlyTools = new Set(['inspect_document','list_fonts']);
const routes = new Set([...Object.keys(routeTools), 'native', 'advice']);
const editableType = new Set(['create_text','edit_text','photoshop_create_text_advanced','photoshop_edit_text_advanced']);
export const selectionTools = new Set(['select_region','modify_selection','photoshop_select_polygon','photoshop_path_to_selection']);
const finishOperations = [
  {request:/锐化|sharpen/iu, label:'锐化', confirms:(name,args) =>
    ['smart_filter','photoshop_apply_smart_filter'].includes(name) && args.filter === 'unsharpMask'},
  {request:/编组|分组|\bgroup\b/iu, label:'编组', confirms:name => name === 'group_layers'},
  {request:/调色|\bcolou?r grade\b/iu, label:'调色', confirms:name =>
    ['adjust_hue_saturation','adjust_color_balance','adjust_levels','adjust_vibrance',
      'photoshop_create_curves_adjustment','adjust_brightness_contrast'].includes(name)},
  {request:/渐变|压暗衬底|gradient/iu, label:'渐变填充', confirms:(name,args) =>
    name === 'create_gradient_fill' || (name === 'compose_layout' && (args.layers || []).some(l => l.kind === 'gradient'))},
  {request:/裁切|扩边|resize|crop/iu, label:'画布尺寸', confirms:name => name === 'resize_canvas'},
  {request:/排字|加字|添加文字|加上标题|add (?:text|type)/iu, label:'添加文字', confirms:name => editableType.has(name) || name === 'compose_layout'}
];

// These operations have distinct inverses in Photoshop. A clipping mask, a
// selection mask and a change to an existing mask are different deliverables.
const effectWords = {投影:/投影|阴影|\b(?:drop )?shadow\b/iu, 描边:/描边|\bstroke\b/iu,
  外发光:/发光|\b(?:outer )?glow\b/iu};
const removeEffect = /清除|清空|移除|删除|去掉|解除|取消|关闭|\b(?:clear|remove|release|disable|delete)\b/iu;
const clipWord = /剪贴|剪切(?:蒙[版板]|遮罩)|\bclipping mask\b/iu;
const maskWord = /蒙版|遮罩|\bmask\b/iu;
const styleWord = /图层(?:样式|效果)|(?:添加|清除|清空|移除)(?:全部|所有)?样式|\blayer (?:effects?|styles?)\b/iu;
const exportWord = /导出|\bexport\b/iu;
const negativeFinish = /(?:不必|不需|不用|不要|不加|别|免于|无需|禁止|保留原|保持原|不变|不动|do not|don't|without|unchanged)/iu;

function requestedFinishes(parts) {
  const result = [];
  for (const part of parts) {
    if (negativeFinish.test(part) || /^(?:保留|保持|preserve\b|keep\b)/iu.test(part.trim())) continue;
    const id = /(?:图层\s*(?:ID|编号)?|\blayer\s*(?:id)?|\bID)\s*[:：#]?\s*(\d+)\b/iu.exec(part);
    const named = /(?:图层|\blayer|给|对|为)\s*[「“"]([^」”"]+)[」”"]|[「“"]([^」”"]+)[」”"]\s*(?:图层|层)/iu.exec(part);
    const target = id ? {layerId:Number(id[1])} : named ? {layerName:named[1] || named[2]} : {};
    const add = label => result.push({label,...target});
    const remove = removeEffect.test(part);
    for (const op of finishOperations) if (op.request.test(part)) add(op.label);
    if (exportWord.test(part)) {
      const formats = ['PNG','JPEG'].filter(format => (format === 'PNG' ? /png/iu : /jpe?g/iu).test(part));
      if (formats.length) formats.forEach(format => add('导出 ' + format));
      else add('导出文件');
    }
    if (clipWord.test(part)) add(remove ? '解除剪贴' : '剪贴蒙版');
    else if (maskWord.test(part)) {
      if (/密度|羽化|链接|属性|density|feather|link/iu.test(part)) add('调整蒙版属性');
      else if (/禁用|关闭|disable/iu.test(part)) add('禁用蒙版');
      else if (/启用|开启|enable/iu.test(part)) add('启用蒙版');
      else if (remove) add('移除图层蒙版');
      else if (/选区|selection/iu.test(part)) add('选区蒙版');
      else add('建立图层蒙版');
    }
    const effects = Object.entries(effectWords).filter(([,word]) => word.test(part)).map(([label]) => label);
    if (remove && effects.length) effects.forEach(label => add('移除' + label));
    else if (remove && styleWord.test(part)) add('清除图层样式');
    else if (effects.length) effects.forEach(add);
    else if (styleWord.test(part)) add('添加图层样式');
  }
  return result;
}

export const designInstructions = [
  '首轮同时决定交付物、工序和下一步，在常规 JSON 顶层附 design: {"route":"generate|canvas|selection|native|advice","direction":"一两句本次设计方案","editableText":false}。根据当前委托的语义判断；点名修改某图层时一句即可。',
  '新作、参考附件另作新图用 generate；需要保留当前画布人物、商品、构图而大范围改图用 canvas；只重绘局部用 selection；原生排版、矢量、渐变、样式、抠图、调整层及图层操作用 native。仅咨询、点评、只写提示词、要方案或需用户确认时用 advice 或 stop。',
  '图层相对画布、选区或指定参照图层对齐时优先用 align_layer，明确参照与轴。三层或以上做等间距排版时用 distribute_layers。排字前不确定本机有哪些字体可先调 list_fonts 查询准确 PostScript 名。改已有标题时直接改原层并保留其他属性。只给指定图层调色或加渐变时传 clipToLayer:true。需要投影/描边/外发光用 apply_layer_style，调整叠放顺序用 reorder_layer。遇到同名图层按组路径辨认。',
  '整张电商详情图、海报、封面等扁平成品默认一张内完成主视觉与适量准确文案；服务类用该服务的效果或作品证明价值，例如修图服务可以用同一素材真实感的前后对照。物件是案例时不要把它当成在售商品。不要默认把图做成无字底图，再追加原生图层。',
  '仅当用户要求文字可编辑、分层 PSD 或分开交付时，设 editableText:true，令生图制作有目的的视觉部分，再由 PS 添加文字。可附 textLayers:["逐字文案"]；明确要求附加原生操作时可设 nativeFinish:true；明确要求多张时可设 imageCount:2 或 3。',
  '可编辑文案的原文供后续文字工具使用。在本版的图像工具 prompt 中，将文案含义转化为可见的主体、季节、色彩、位置与净空，只描述要生成的画面。',
  'direction 说明所设计的实际对象、媒介、信息层级或局部保真范围，兼顾用户的内容与尺寸。区分委托、素材、图上要出现的文字。没有图像能力时不能用形状和文字假冒商品、照片或完整图像。工具回执只证明执行；图像观感需看对应成品。',
  'referenceProvided 表示用户本轮附图。generate_image 以该附件生成并在新文档打开，无需当前文档；canvas 和 selection 以当前画布/选区编辑，附件作补充参考。attachedPreviewSource 标明这轮看到的是附件还是画布，未提供像素时不能描述画面。'
].join('\n');

// Only identify literal artwork copy when the user binds it to a text role.
// Other quotations can be names of layers, fonts, excluded words, or art direction.
const quoted = String.raw`(“[^”]+”|「[^」]+」|『[^』]+』|"[^"]+"|‘[^’]+’|'[^']+')`;
const copyRole = String.raw`(?:主标题|副标题|标题|标语|按钮(?:文案|文字)?|文案|字样|headline|title|subtitle|tagline|button(?: text)?|caption)`;
const unquote = token => token.slice(1,-1);
const roleCopy = new RegExp(copyRole + String.raw`\s*(?:(?:必须|请|严格|逐字|准确|exactly)\s*)*(?:(?:写成|写作|写上|写|改成|改为|改作|换成|用|为|是|叫作|reads?|says?|is|to)\s*)?[:：=]?\s*` + quoted, 'giu');
const additionalCopy = new RegExp(String.raw`^\s*(?:和|与|及|、|and)\s*` + quoted,'iu');
const replaceCopy = new RegExp(copyRole + String.raw`\s*(?:文字|文案)?\s*(?:从|由|from)?\s*` + quoted +
  String.raw`\s*(?:改为|改成|替换为|换成|换为|to)\s*` + quoted, 'iu');
const reviseNamedCopy = new RegExp('(' + copyRole + ')' + String.raw`\s*(?:文字|文案)?\s*(?:改为|改成|替换为|换成|换为)\s*[:：]?\s*` + quoted,'iu');

export function copyRequirements(request) {
  const sourceAndTarget = replaceCopy.exec(request);
  const replacement = sourceAndTarget || reviseNamedCopy.exec(request);
  const change = replacement && {before:sourceAndTarget ? unquote(replacement[1]) : null,
    role:sourceAndTarget ? null : replacement[1], after:unquote(replacement[2])};
  if (change) {
    change.active = /(?:活动|选中的?)(?:的)?(?:图层|文字层|文本层|标题)|\b(?:active|selected) (?:text )?layer\b/iu.test(request);
    const preserveType = /(?:字号|字体大小|排版|版式|样式|其[余他它]).{0,12}(?:不变|不动|不改|别动|保留|原样|不要动|保持)|(?:保留|保持|不[许要]?改(?:变)?|别动|不要动).{0,8}(?:字号|字体大小|排版|版式|样式)|\b(?:keep|preserve|retain|leave)\b[^,.;!?]{0,25}\b(?:font size|type size|typography|layout|unchanged)\b/iu;
    change.preserveSize = preserveType.test(request.replace(replacement[0],''));
    const clauses = request.slice(replacement.index + replacement[0].length).trim().split(/[，,。.!！；;\n]+/u);
    change.only = !/(?:并|然后|之后|再)|(?:另做|另作|新建|新做|新设计|生成|制作|创建)|\b(?:and|create|generate)\b/iu.test(request.slice(0,replacement.index)) &&
      clauses.every(clause => !clause.trim() ||
        /^(?:(?:其他|其它|其余|别的|剩余|位置|样式|字号|字体大小|颜色|版式|排版|构图).*(?:不变|不动|不改|别动|保留|原样|不要动|保持)|(?:保留|保持|不要动|不改变|不改)(?:原有|原来|原本|现有|其他|其余|当前|版式|构图|样式|位置|字号|字体大小)|只改(?:文字|标题|文案)|leave .+ unchanged|keep .+ (?:unchanged|as is))/iu.test(clause.trim()));
  }
  const copy = new Set();
  for (const match of request.matchAll(roleCopy)) {
    // “不要标题‘…’” or “原副标题‘…’” is not a requirement to print those words.
    if (/(?:不要|无需|删掉|删除|去掉|移除|旧|原有|原来的|原|omit|remove|delete)\s*$/iu.test(request.slice(0,match.index))) continue;
    copy.add(change && match.index === replacement.index ? change.after : unquote(match[1]));
    let tail = request.slice(match.index + match[0].length);
    for (let extra; (extra = additionalCopy.exec(tail)); tail = tail.slice(extra[0].length)) copy.add(unquote(extra[1]));
  }
  if (change) copy.add(change.after);
  return {copy:[...copy], change:change || null};
}

// A title-role match must not bind a subtitle/eyebrow merely because both
// names contain "标题". A supplied old string is stronger than a layer name.
export function matchesRevisionLayer(layer, change) {
  if (layer.kind !== 'text' || !Number.isInteger(layer.id)) return false;
  if (change.before !== null) return layer.text === change.before;
  const name = String(layer.name || '').trim().toLowerCase();
  const role = change.role.toLowerCase();
  return name === role || role === '标题' && name === '主标题';
}

function variationCopy(request, count) {
  if (count <= 1) return null;
  const markers = [...request.matchAll(/第\s*([一二三123])\s*(?:张|版|幅|个版本)/gu)];
  if (markers.length !== count || !markers.every((match,i) => ('一二三'[i] === match[1] || String(i + 1) === match[1]))) return null;
  const shared = copyRequirements(request.slice(0,markers[0].index)).copy;
  return markers.map((marker,i) => [...new Set([...shared,...copyRequirements(request.slice(marker.index,markers[i + 1]?.index)).copy])]);
}

// These checks cover explicit instructions. Medium, audience and the production
// route are otherwise decided semantically in the model's first ordinary turn.
export function userIntent(request, history = []) {
  const clauses = request.trim().split(/[，,。.!！?？；;\n]+/u).map(part => part.trim()).filter(Boolean);
  const fontQuery = /查(?:询|找|看|一下|下|字体)|列出|列举|哪些|有没有|装了|安装了|可用字体|是否(?:安装|可用)|\b(?:list|find|which|available|installed)\b/iu;
  const fontLookupOnly = /字体|\bfonts?\b/iu.test(clauses[0] || '') && fontQuery.test(clauses[0]) &&
    clauses.slice(1).every(part => /^(?:只(?:要|需)|最多|至多|前\s*\d|按.{0,10}排序|用.{0,8}(?:表格|列表)|不(?:要|用)?修改|不要改动|\d+\s*[个种条])/u.test(part)) &&
    !/(?:然后|随后|接着|之后|排[字版]|写[上入]|加上|添加|新建|替换|改[为成]|设[为置]|制作|生成|应用|使用.{0,12}(?:标题|文字)|\b(?:then|create|edit|apply|replace|design|set|write|add|use)\b)/iu.test(request);
  const inspection = /检查|查看|读取|审阅|核对|\b(?:inspect|review|check)\b/iu.test(request);
  const noEdits = clauses.some(part =>
    /^(?:本轮|本次|这次|全程)?只读(?:模式)?$/u.test(part) ||
    /^(?:请)?(?:不(?:要|用)?|别|禁止)(?:做|进行)?(?:任何)?(?:修改|改动|编辑)(?:任何(?:内容|图层)?|(?:当前)?(?:文档|画布|PSD))?$/iu.test(part));
  const onlyInspection = clauses.length === 1 && /^(?:(?:请|帮我|本轮|本次|这次)\s*)*(?:仅|只)(?:需|要|做)?(?:检查|查看|读取|审阅|核对)/u.test(clauses[0]) &&
    !/(?:然后|接着|随后|之后|并且|再|并)(?:把|将|对|为|给|修改|调整|移动|添加|新建|删除|对齐|改|调)/u.test(clauses[0]);
  const readOnly = onlyInspection || inspection && noEdits ||
    /(?:仅|只)(?:做)?(?:检查|查看|读取|审阅)(?:[，,。.!！\s]*(?:不|别|不要)(?:修改|改动|编辑)|[。.!！]?\s*$)|\b(?:inspect(?:ion)? only|read[- ]only inspection)\b/iu.test(request) ||
    inspection && /\bwithout (?:making )?(?:any )?(?:changes|edits)\b/iu.test(request);
  const adviceOnly = readOnly || /(?:只(?:要|需|给|想要|想听|输出|整理)|仅(?:需|给|提供|做))[^。！？\n]{0,12}(?:方案|建议|思路|分析|点评|提示词)|(?:暂不|先不|不要|别)(?:实际)?(?:动手|执行|修改画布)|^(?:请)?(?:教我|如何|怎样|怎么才能)|(?:advice|feedback|suggestions?|prompt) only|do not execute|^how (?:do|can|should) I /iu.test(request);
  const native = /(?:可编辑|分层|矢量|排版|纯文字|纯色|几何|文字层|图层|空白|editable|layered|vector|typographic)/iu.test(request);
  const needsArtwork = /(?:设计|制作|画|做)[^。！？；\n]{0,30}(?:海报|封面|贺卡|名片|详情图|主图|插画|标志|图标|排版)|(?:design|make|create|draw)\b[^.!?\n]{0,45}\b(?:poster|illustration|logo|cover|layout)\b/iu.test(request) &&
    !/(?:空白|空画布|不添加任何|\b(?:blank|empty)\b)/iu.test(request);
  const image = /(?:生成|制作|设计|做|画|出)(?:一[张幅个组版套]|[两二三\d]+张)[^。！？\n]{0,55}(?:电商图|主图|详情图|摄影|照片|渲染图|海报|封面|插画|壁纸)|(?:generate|create|render|make|draw) (?:me )?(?:a|an|the|one) [^.!?\n]{0,55}(?:image|photo|poster|cover|illustration)/iu.test(request);
  const continuing = /(?:照|按|沿用|继续).{0,12}(?:刚才|前面|上面|之前|方案)|as (?:above|discussed)|same as before/iu.test(request);
  const context = continuing ? [...history.filter(row => row.role === 'user').slice(-3).map(row => row.content), request].join('\n') : request;
  const editableText = /可编辑|后期.{0,8}(?:改字|修改文案)|(?:文字|文案|标题).{0,8}(?:能改|可改|单独.{0,3}层)|分层|文字(?:图)?层|PSD|editable|layered|separate.{0,10}(?:type|text|layers?)/iu.test(context);
  const declinesType = /(?:不要|不需要|不必|不用|无需|禁止|没有)\s*(?:再|额外)?(?:添加|新建|创建|保留|使用)?(?:任何|独立的?)?(?:可编辑(?:的)?(?:文字|文本|文案|标题)|(?:文字|文本)(?:图)?层)|(?:without|no|do not (?:add|create)) (?:any )?(?:editable (?:text|type)|text layers?)/iu.test(request);
  const requiresType = !declinesType && /(?:文字|文案|标题|字样)[^。！？\n]{0,12}(?:可编辑|能改|可改|能单独改|独立.{0,2}层)|(?:可编辑|保留可修改的?)[^。！？\n]{0,8}(?:文字|文案|标题)|(?:添加|使用|用|保留|创建)(?:独立的?)?(?:文字|文本)(?:图)?层|(?:文字|文本)(?:图)?层\s*(?:添加|加上?|排入|排上|写入|写上)|editable (?:text|type|headline)|(?:text|headline).{0,12}(?:remain |be )editable|(?:add|use|create|as) (?:a |an |separate |native )*text layer/iu.test(context);
  const quantities = request.matchAll(/(?:生成|制作|做成|做|画|输出|出|给我|要)\s*(?:各|共|总共|另外)?\s*([一两二三四五六七八九十]|\d{1,3})\s*(?:张|幅|版|套|个版本)|(?:generate|create|make|draw|render|produce)\s+(?:me\s+)?(two|three|four|five|\d{1,3})\s+(?:(?:different|alternate|alternative|distinct|separate)\s+)?(?:images|photos|posters|covers|illustrations|variations|variants|options|versions)\b/giu);
  const quantity = [...quantities].filter(match => !/(?:不|不要|无需|不用|别|do not|don't)\s*$/iu.test(request.slice(0,match.index))).at(-1);
  const count = quantity?.[1] || quantity?.[2];
  const quantityWords = {一:1,两:2,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,two:2,three:3,four:4,five:5};
  const oneComposition = /(?:拼|排|放|合并|合成|组合)(?:成|在|进|到)(?:同)?一张/u.test(request);
  const maxImages = count && !oneComposition ? (quantityWords[count.toLowerCase()] || Number(count) || 1) : 1;
  const selectionOnly = /(?:只|仅)(?:需|要|对)?(?:重绘|修|改|调整|处理|提亮|替换).{0,8}选区|(?:只|仅)(?:把|将|对|在)(?:当前|现有|已有)?选区(?:内|里|的)?.{0,6}(?:变亮|提亮|修|改|调整|重绘|处理|调色|替换)|选区(?:以?外|之外).{0,7}(?:别动|不变|不要动|保持)|only (?:retouch|edit|adjust|change) the (?:current |existing )?selection/iu.test(request);
  const existingSelection = selectionOnly && /(?:当前|现有|已有|我(?:刚)?(?:选好|圈好|框好)的?)选区|\b(?:current|existing) selection\b/iu.test(request);
  const newSelection = /(?:先|重新|请)(?:建立|新建|创建|画|圈|框|选择|框选|圈选).{0,16}(?:选区|范围|区域)|(?:先|重新)(?:框选|圈选)|(?:create|draw) (?:a |the )?(?:new )?selection/iu.test(request);
  const stages = context.split(/然后|最后|之后|随后|再|\bthen\b|\bafterwards\b/iu);
  const later = stages.slice(1).flatMap(stage => stage.split(/[，,。！？；;.!?\n]+|但是|但|并且|而且|并(?=给|为|对|在)|\bbut\b/iu))
    .filter(part => part.trim() && !negativeFinish.test(part));
  const direct = !later.length && !image && (exportWord.test(request) ||
    /加|建立|创建|清除|移除|解除|\b(?:add|apply|create|remove|clear|release)\b/iu.test(request) &&
    (maskWord.test(request) || Object.values(effectWords).some(word => word.test(request)) || styleWord.test(request)));
  const finish = requestedFinishes(direct ? clauses : later);
  const finishOnly = direct && /只(?:给|为|对|添|加|解|移|删|清|改)|仅(?:给|为|对|添|加|解|移|删|清|改)|保留|其他不要动|其余不变|\bonly\b|\bpreserve\b/iu.test(request);
  const nativeFinish = finish.length > 0 || later.some(part => /(?:添加|新建|建立|创建|调整|移动|复制|隐藏).{0,8}图层/u.test(part));
  return {adviceOnly:adviceOnly || fontLookupOnly, fontLookupOnly, editableText:editableText && !declinesType, requiresType, nativeFinish, finish, finishOnly, maxImages, selectionOnly, existingSelection,newSelection,needsArtwork,
    ...copyRequirements(request), variationCopy:variationCopy(request,maxImages), requiresImage:image && !native && !adviceOnly,
    question:adviceOnly || /[？?]\s*$|(?:怎么样|如何|怎样|能否|为什么|有哪些|给.{0,6}(?:建议|方案)|帮我分析|点评一下)/u.test(request)};
}

export function designFor(action, intent) {
  if (intent.fontLookupOnly) return {route:'advice',direction:''};
  const supplied = action.design;
  if (supplied !== undefined) {
    if (!routes.has(supplied?.route) || typeof supplied.direction !== 'string' || !supplied.direction.trim()) return null;
    const editableText = intent.requiresType || supplied.editableText === true && intent.editableText;
    const proposedText = Array.isArray(supplied.textLayers)
      ? supplied.textLayers.filter(v => typeof v === 'string' && v.trim()).slice(0, 16).map(v => v.slice(0,2000)) : [];
    const textLayers = editableText ? intent.copy.length ? intent.copy : proposedText : [];
    const direction = supplied.editableText && !editableText && supplied.route === 'generate'
      ? '按委托制作完整成图，在同一张画面内完成主视觉与所需文案。' : supplied.direction.trim().slice(0,1800);
    return {route:supplied.route, direction,
      editableText, nativeFinish:intent.nativeFinish || supplied.nativeFinish === true && editableText,
      imageCount:intent.maxImages, finish:intent.finish, finishOnly:intent.finishOnly, textLayers};
  }
  const image = Object.entries(routeTools).find(([, name]) => name === action.name);
  if (image) return {route:image[0], direction:'', imageCount:intent.maxImages, editableText:intent.requiresType,
    nativeFinish:intent.nativeFinish,finish:intent.finish,textLayers:intent.requiresType ? intent.copy : []};
  if (intent.adviceOnly || action.type === 'done' && intent.question) return {route:'advice', direction:''};
  if (action.type === 'tool' && action.name !== 'inspect_document' && !intent.requiresImage &&
      !['create_document','create_rectangle','photoshop_create_vector_shape'].includes(action.name)) return {route:'native', direction:'',editableText:intent.requiresType, finish:intent.finish, finishOnly:intent.finishOnly,
        textLayers:intent.requiresType ? intent.copy : []};
  return null;
}

export const imageToolFor = plan => routeTools[plan?.route];

export function variantPlan(plan, intent, index) {
  const copy = intent.variationCopy?.[index];
  return copy && imageToolFor(plan) ? {...plan,textLayers:plan.editableText ? copy : []} : plan;
}

// Resolve an unambiguous output size using the same pixel units as the image
// API. Leave conflicting, reference-specific or unspecified dimensions to the plan.
export function requestedImageSize(request) {
  const sizes = [...request.matchAll(/(?<![\d.])([1-9]\d{1,3})\s*[x×*]\s*([1-9]\d{1,3})(?!\d)/giu)];
  const outputDimension = match => {
    const clause = request.slice(0,match.index).split(/[，,。；;\n]/u).at(-1);
    const source = /(?:原图|参考图|附件|源图|\bsource\b|\breference\b)/giu;
    const lastSource = [...clause.matchAll(source)].at(-1);
    return !lastSource || /输出(?:为)?|成品(?:尺寸)?|目标尺寸|改成|改为|导出为|(?:做|创作|制作|设计|生成)一[张幅版]|resize to|output(?: at)?/iu.test(clause.slice(lastSource.index + lastSource[0].length));
  };
  const targets = sizes.filter(match => outputDimension(match) &&
    !/^\s*(?:毫米|厘米|英寸|米|mm\b|cm\b|inches?\b)/iu.test(request.slice(match.index + match[0].length)));
  if (targets.length === 1) {
    const target = targets[0];
    const [,w,h] = target;
    return Number(w) <= 8192 && Number(h) <= 8192 ? w + 'x' + h : null;
  }
  const ratios = [...request.matchAll(/(?<![\d.])([1-9]\d?)\s*(?:[:：]|比)\s*([1-9]\d?)(?![\d.])/gu)].filter(outputDimension);
  const tiers = [...request.matchAll(/(?<![A-Za-z\d.])([1248])\s*k(?![a-z\d])/giu)].filter(outputDimension);
  if (targets.length || ratios.length !== 1 || tiers.length !== 1) return null;
  const w = Number(ratios[0][1]), h = Number(ratios[0][2]);
  const scale = Number(tiers[0][1]) * 1024 / Math.max(w,h);
  return Math.round(w * scale) + 'x' + Math.round(h * scale);
}

export function permitsTool(plan, name, imageCount) {
  if (!plan || readOnlyTools.has(name)) return true;
  if (plan.route === 'advice') return false;
  if (plan.route === 'native') return !imageTools.has(name);
  if (name === imageToolFor(plan)) return imageCount < plan.imageCount;
  if (imageTools.has(name) || name === 'create_document') return false;
  if (plan.route === 'selection' && imageCount < plan.imageCount && selectionTools.has(name)) return true;
  return imageCount > 0 && Boolean(plan.editableText || plan.nativeFinish);
}

// Only these native adjustments derive their mask from Photoshop's current selection.
// A whole-layer smart filter, move or replacement selection changes a different region.
export function preservesSelection(name) {
  return ['inspect_document','list_fonts','export_document','retouch_selection',
    'adjust_brightness_contrast','adjust_hue_saturation','adjust_color_balance','adjust_levels','adjust_vibrance',
    'photoshop_create_curves_adjustment'].includes(name);
}

export function designReceipts() {
  return {type:new Map(), finishes:[], finishEdits:[], nativeWrites:0};
}

const normalizedText = text => text.replace(/\r\n?/g,'\n');

// A literal copy-only revision can use a native type layer when the document
// exposes it. Keep the name, effects, position and typography of that layer.
export function copyRevisionIssue(change, matchingLayers, activeLayerId, plan, next, receipts, clippedLayerIds = null) {
  if (change?.preserveSize && ['edit_text','photoshop_edit_text_advanced'].includes(next.name)) {
    const args = next.arguments;
    const id = args.layerId ?? args.layer_id ?? activeLayerId;
    if ((matchingLayers.has(id) || !matchingLayers.size && change.only) && (args.size !== undefined || args.size_pt !== undefined)) {
      return '用户要求保留原字号和排版属性；请保留字号并说明文字是否超出画布。';
    }
  }
  if (!change?.only || !plan || ['inspect_document','list_fonts'].includes(next.name)) return '';
  if (plan.route === 'advice') return '用户已指定替换文案，请实际修改当前稿件或说明缺少的条件。';
  if (plan.route === 'generate') return '这是对当前稿件的文字改稿，请在原画布中处理。';
  if (!matchingLayers.size && plan.route !== 'native') return '';
  if (plan.route !== 'native') return '已找到原文所在的可编辑文字层，请直接编辑原层并保留版式。';
  const inferredTarget = change.before === null && !matchingLayers.size;
  if (next.type === 'done') {
    if ([...receipts.type].some(([id,text]) => (inferredTarget || matchingLayers.has(id)) && text === normalizedText(change.after))) return '';
    return '还没有在原文字层上写入指定新文案的回执。';
  }
  if (!['edit_text','photoshop_edit_text_advanced'].includes(next.name)) return '本次只换文案，请查找原文字层并使用 edit_text。';
  const args = next.arguments;
  const id = args.layerId ?? args.layer_id ?? activeLayerId;
  if (!inferredTarget && !matchingLayers.has(id)) return '目标图层与指定的原文字层不符，请检查图层 ID。';
  if (matchingLayers.size > 1 && !(change.active && id === activeLayerId)) return '已发现多个匹配的文字层，请确认具体要改哪一层。';
  const allowResize = !change.preserveSize && Boolean(clippedLayerIds?.has?.(id));
  const allowedKeys = allowResize ? ['layerId','layer_id','text','size','size_pt'] : ['layerId','layer_id','text'];
  if ((args.text !== undefined && args.text !== change.after) || Object.keys(args).some(key => !allowedKeys.includes(key)) ||
      (!allowResize && args.text !== change.after)) {
    return '只需将原文字层的 text 逐字改为「' + change.after.slice(0,160) + '」，保留排版属性。';
  }
  return '';
}

function finishLabels(name, args) {
  const labels = finishOperations.filter(op => op.confirms(name,args)).map(op => op.label);
  if (name === 'export_document') labels.push('导出文件',args.format === 'jpeg' ? '导出 JPEG' : '导出 PNG');
  if (name === 'mask_selection') labels.push('选区蒙版','建立图层蒙版');
  if (name === 'cutout_subject') labels.push('建立图层蒙版');
  if (name === 'set_layer' && typeof args.clipped === 'boolean') labels.push(args.clipped ? '剪贴蒙版' : '解除剪贴');
  if (name === 'photoshop_set_mask_properties') {
    if (typeof args.enabled === 'boolean') labels.push(args.enabled ? '启用蒙版' : '禁用蒙版');
    if (['linked','density_percent','feather_px'].some(key => Object.hasOwn(args,key))) labels.push('调整蒙版属性');
  }
  if (name === 'apply_layer_style') {
    if (args.clear) labels.push('清除图层样式');
    else {
      if (args.dropShadow) labels.push('投影');
      if (args.stroke) labels.push('描边');
      if (args.outerGlow) labels.push('外发光');
      if (args.dropShadow || args.stroke || args.outerGlow) labels.push('添加图层样式');
    }
  }
  if (name === 'create_shape' && (args.strokeColor || args.strokeWidth)) labels.push('描边');
  return labels;
}

function matchingFinish(expected, actual) {
  return expected.label === actual.label &&
    (expected.layerId === undefined || expected.layerId === actual.layerId) &&
    (expected.layerName === undefined || expected.layerName === actual.layerName);
}

const styleFinishes = new Set(['投影','描边','外发光','添加图层样式','清除图层样式','移除投影','移除描边','移除外发光']);
const maskFinishes = new Set(['建立图层蒙版','选区蒙版','剪贴蒙版','解除剪贴','禁用蒙版','启用蒙版','调整蒙版属性','移除图层蒙版']);
const exportFinishes = new Set(['导出文件','导出 PNG','导出 JPEG']);

// Check an explicit finish before a contradictory edit can reach Photoshop.
export function finishConflict(plan, next, document) {
  if (next.type !== 'tool' || !plan?.finish?.length) return '';
  const {name,arguments:args} = next;
  const id = args.layerId ?? args.layer_id ?? document?.activeLayerId;
  const target = document?.layers?.find(layer => layer.id === id) || (document?.activeLayer?.id === id ? document.activeLayer : null);
  return finishEditIssue(plan,name,args,id,target?.name);
}

function finishEditIssue(plan,name,args,layerId,layerName) {
  if (!plan?.finish?.length || readOnlyTools.has(name)) return '';
  const clipEdit = name === 'set_layer' && args.clipped !== undefined;
  const group = name === 'export_document' ? exportFinishes : name === 'apply_layer_style' ? styleFinishes :
    clipEdit || ['mask_selection','photoshop_set_mask_properties','cutout_subject'].includes(name) ? maskFinishes : null;
  const exclusiveLayerEdit = plan.finishOnly && plan.finish.every(item => styleFinishes.has(item.label) || maskFinishes.has(item.label));
  if (!group) return exclusiveLayerEdit ? '请只执行用户指定的图层操作，保留其他属性。' : '';
  const required = plan.finish.filter(item => group.has(item.label));
  if (!required.length) return exclusiveLayerEdit ? '该操作超出用户指定的图层修改范围。' : '';
  const accepts = label => required.some(item => matchingFinish(item,{label,layerId,layerName}));
  const labels = finishLabels(name,args);
  if (!labels.some(accepts)) return '该操作的效果、方向、格式或目标图层与委托不符。需要：' +
    required.map(item => item.label + (item.layerId !== undefined ? '（图层 ID ' + item.layerId + '）' :
      item.layerName ? '（' + item.layerName + '）' : '')).join('、') + '。';
  if (name === 'apply_layer_style' && !args.clear && !accepts('添加图层样式') &&
      labels.some(label => Object.hasOwn(effectWords,label) && !accepts(label))) {
    return '请仅传入本次要修改的图层效果，保留其余已有样式。';
  }
  if (clipEdit && plan.finishOnly && Object.keys(args).some(key => !['layerId','clipped'].includes(key))) {
    return '本次只需修改指定图层的剪贴状态，请保留可见性等其他属性。';
  }
  return '';
}

export function recordNativeReceipt(receipts, name, args, output, priorState) {
  if (!selectionTools.has(name) && name !== 'create_document' && name !== 'export_document') receipts.nativeWrites++;
  const actions = output?.steps || [];
  function record(args, action) {
    const id = action?.layerId ?? args.layerId ?? args.layer_id ?? output?.layerId ?? output?.activeLayerId;
    const previous = priorState?.activeLayer?.id === id ? priorState.activeLayer : priorState?.layers?.find(layer => layer.id === id);
    const actual = action?.text?.contents ?? args.text ?? previous?.text;
    if (typeof actual === 'string') receipts.type.set(id ?? Symbol(), normalizedText(actual));
  }
  if (editableType.has(name)) record(args,actions[0]);
  if (name === 'compose_layout') {
    for (const [index,layer] of (args.layers || []).entries()) {
      if (layer.kind === 'text') record(layer,actions[index] || {layerId:Symbol()});
    }
  }
  function recordFinishes(tool, fields, action) {
    const sourceId = fields.layerId ?? fields.layer_id;
    const resultId = action?.layerId ?? output?.layerId ?? output?.activeLayerId;
    const sameLayer = ['apply_layer_style','set_layer','mask_selection','photoshop_set_mask_properties'].includes(tool);
    const id = sameLayer ? resultId ?? sourceId : sourceId ?? resultId;
    const prior = priorState?.layers?.find(layer => layer.id === id) ||
      (priorState?.activeLayer?.id === id ? priorState.activeLayer : null);
    const label = (action && action.layerId === id && action.layerName) || prior?.name || fields.name;
    if (tool === 'export_document' && output?.format) fields = {...fields,format:output.format};
    receipts.finishEdits.push({name:tool,args:fields,layerId:id,layerName:label});
    let invalidated;
    if (tool === 'apply_layer_style') invalidated = fields.clear ? styleFinishes : new Set(['清除图层样式']);
    if (tool === 'set_layer' && typeof fields.clipped === 'boolean') invalidated = new Set([fields.clipped ? '解除剪贴' : '剪贴蒙版']);
    if (tool === 'photoshop_set_mask_properties' && typeof fields.enabled === 'boolean') invalidated = new Set([fields.enabled ? '禁用蒙版' : '启用蒙版']);
    if (invalidated && id !== undefined) receipts.finishes = receipts.finishes.filter(row => row.layerId !== id || !invalidated.has(row.label));
    for (const finish of finishLabels(tool,fields)) {
      if (finish === '添加文字' && !receipts.type.size) continue;
      receipts.finishes.push({label:finish,layerId:id,layerName:label});
    }
  }
  if (name === 'compose_layout') {
    for (const [index,layer] of args.layers.entries()) {
      const step = actions[index];
      if (step) recordFinishes(step.name,layer,step);
    }
  } else recordFinishes(name,args,actions[0]);
}

export function variantIssue(plan, receipts) {
  for (const edit of receipts.finishEdits) {
    const issue = finishEditIssue(plan,edit.name,edit.args,edit.layerId,edit.layerName);
    if (issue) return issue;
  }
  const written = [...receipts.type.values()];
  if (plan.editableText) {
    const missing = (plan.textLayers || []).filter(text => !written.includes(normalizedText(text)));
    if (missing.length) return '当前这版还缺少逐字匹配的可编辑文字：' + missing.map(text => '「' + text.slice(0,100) + '」').join('、') + '。';
    if (!written.length) return '当前这版还没有可编辑文字的执行回执。';
  }
  const pending = (plan.finish || []).filter(expected => !receipts.finishes.some(actual => matchingFinish(expected,actual)))
    .map(({label,layerId,layerName}) => label + (layerId !== undefined ? '（图层 ID ' + layerId + '）' : layerName ? '（' + layerName + '）' : ''));
  if (pending.length) return '当前这版还缺少后期操作的回执：' + pending.join('、') + '。';
  if (plan.nativeFinish && !plan.finish?.length && !receipts.nativeWrites) return '当前这版仍需执行指定的 Photoshop 后期操作。';
  return '';
}

export function deliveryIssue(plan, writes, images, receipts) {
  if (plan.route === 'advice') return '';
  if (imageToolFor(plan) && images < plan.imageCount) return '需要交付 ' + plan.imageCount + ' 张图，目前收到 ' + images + ' 张的成功回执。';
  return variantIssue(plan,receipts) || (writes ? '' : '还没有修改画布的成功回执，不能报告已完成制作。');
}

export function imageBrief(plan) {
  let stage = '';
  if (plan.route === 'generate') {
    stage = plan.editableText
      ? '用户要求分层排字。当前交付视觉底图，给约定的可编辑文字保留合适空间。'
      : '本次交付完整成图。按用户指定的媒介完成主视觉和应出现的文案；如委托要求无字或只做素材，保持无字。若草稿擅自把成品拆成无字底图和后期 PS 排字，按完整交付要求纠正。';
  } else if (plan.route === 'canvas') stage = '以当前画布为源图完成编辑。保持用户要求保留的真实特征和原文。';
  else if (plan.route === 'selection') stage = '只处理当前选区。保持边界衔接、纹理、光线和选区以外内容。';
  if (plan.editableText && imageToolFor(plan)) stage += ' 本次只交付图像素材，留出版式所需的净空和对比度。原生文字将在后续工序完成。';
  return [plan.direction,stage].filter(Boolean).join('\n');
}

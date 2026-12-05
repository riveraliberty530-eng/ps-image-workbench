import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { completeImageType, extensions } from './images.mjs';
import { photoshopPixelHash, splitPreview, verifyBackgroundFill } from './photoshop.mjs';

export const splitPlannerInstructions = [
  '你是 Photoshop 修图师。分析单张合并稿，先判断哪些内容属于连续背景，哪些是可以单独移动的完整物件、文字行或装饰。按实际遮挡顺序从后到前列出元素，不按网格裁切。',
  '只输出 JSON：{"background":"去掉前景后，背景的材质、结构线、花纹周期、透视和照明应如何延续","parts":[{"kind":"image","name":"物件名","box":[x,y,w,h],"polygon":[[x,y],...],"holes":[[[x,y],...]]},{"kind":"text","name":"标题","text":"原文","color":"#rrggbb","box":[x,y,w,h]}]}。',
  '坐标相对整幅图，范围 0 至 1，原点在左上。polygon 沿可见外边缘给出 3–64 个顺序顶点，保留凹陷，提手或环状物的透空部分用 holes。真实矩形卡片或照片可写 shape:"rectangle"。留意物件边缘和属于物件的阴影。',
  '物件自带的印花、压纹、装订线和五金默认留在物件上，移动后应保持完整。版面中独立设计的文字、徽标、边框可分层。独立的单色空心边框或线稿额外写 style:"linework" 和实测笔画色 color:"#rrggbb"，holes 沿真实透空内缘给出；不要将杂色物件当作单色线稿。',
  '设计师需要实际拖动物件。若把印在物件上的字、图案、徽标等单列以便编辑，请写 parentIndex，值为它所属物件在 parts 中从 0 开始的序号，物件先于其附属内容列出。移动物件时这些内容应随动。独立覆盖的另一件实物或版面标题用 -1，拿不准可以省略。不要只因两个轮廓重叠就建立归属。单列印花时，请给承载物完整外轮廓 fullPolygon，以便补全图案下的底材。',
  '后方物件被明确的前景遮住时，请额外写 fullPolygon（补全后整个物件的外轮廓，最多 64 个顶点）和 restore（哪个前景要移走，后方物件自身的材质、原有图案、边缘和光线如何接续）。只把原有的开孔或镂空记入 holes。没有遮挡依据就省略这两个字段。',
  '实际可见文字按行或样式分层，精确框住字形，照抄可辨原文和颜色；无法辨认就省略 text。能辨别字族时填写 fontFamily（如 Arial、Microsoft YaHei）；按实际笔画填写 fontStyle（regular、bold、italic 或 bold italic）。不确定的字体名称请省略。保留字号、基线不同的独立行。最多 24 个有意义的元素，不列整张背景。'
].join('\n');

// Each file is saved before the next paid call and is reused when Photoshop reopens the copy.
export async function reconstructSplit({source, parts, background, masks, image, generateImage, directory, progress}) {
  const reconstruction = {objects:[]};
  const width = source.bytes.readUInt32BE(16), height = source.bytes.readUInt32BE(20);
  // This model accepts the same 16-pixel increments used by the panel presets.
  // Other editors can choose their reference-matching output size automatically.
  let size;
  if (/^(?:gpt-)?image[-.]?2\.6$/i.test(image.model) && Math.max(width / height, height / width) <= 3) {
    const scale = Math.max(1, 1024 / Math.sqrt(width * height));
    size = [width, height].map(side => Math.max(16, Math.round(side * scale / 16) * 16)).join('x');
  }
  const names = parts.map(part => part.name).join('、');
  let sourceHash;
  const requests = [];
  if (masks.backgroundMask) {
    requests.push({mask:masks.backgroundMask, name:'背景', file:'split-background', prompt:[
      'Photoshop 分层修复：生成和输入图像同一机位、构图、画幅的干净背景底片。移除蒙版范围内所有前景物件、独立文字、装饰和它们的投影。',
      '要移除的元素：' + names + '。背景依据：' + (background || '沿着可见背景接续真实纹理、边线、光照和透视。'),
      '从遮挡区域四周延续砖缝、接缝、花纹、细颗粒和材质。保持与周围相同的锐度、焦平面、颜色、光向和花纹比例。不要加字、重复物体、抹糊、放大、裁切或重排构图。'
    ].join('\n')});
  }
  for (const {index, mask, reuseFrom, sharedPrints, separateDetails} of masks.objects) {
    if (Number.isInteger(reuseFrom)) continue;
    const part = parts[index];
    requests.push({index, mask, name:part.name, file:'split-object-' + index, prompt:[
      '修复原画中被遮挡的「' + part.name + '」，保持输入图的完整画幅、比例、机位与该物件原有的位置、尺寸。输出整幅对齐的图片。',
      '在所给编辑区内移去挡在它前面的元素，只补出这个物件露出来的轮廓、材质、结构与光照。优先接续可见边缘、纹理和细节。' + (part.restore || ''),
      ...(sharedPrints?.length ? ['保留并补齐属于这个物件的「' + sharedPrints.join('、') + '」，以便在 Photoshop 提取这些图案的隐藏笔画。'] : []),
      ...(separateDetails?.length ? ['「' + separateDetails.join('、') + '」会另存为可编辑层。请在它们的蒙版位置移去这些图文，补全图文下方的干净底材和纹理。'] : []),
      '其他区域保持原样。不要把物件居中，不要裁切、缩放、虚化、添加新文字或复制完整主体。'
    ].join('\n')});
  }
  for (const [step, request] of requests.entries()) {
    await progress(reconstruction, step, requests.length, '生图模型正在重构' + (request.index === undefined ? '干净背景' : '「' + request.name + '」的遮挡部分') + '。');
    const prompt = request.prompt + '\n参考画布为 ' + width + ' × ' + height + ' 像素，保持这个宽高比及四边内容。';
    const parameters = {prompt, references:[source], mask:request.mask, ...(size && {size})};
    const result = image.transport?.withImageOperation
      ? await image.transport.withImageOperation(transport => generateImage({...image, transport},parameters))
      : await generateImage(image, parameters);
    const mime = completeImageType(result.bytes);
    if (!mime) throw new Error('生图模型未返回可读取的重构图。');
    if (request.index === undefined && mime === 'image/png' && result.bytes[24] === 8 &&
        result.bytes[25] === 6 && result.bytes[28] === 0 && result.bytes.subarray(16,24).equals(source.bytes.subarray(16,24)) &&
        width * height <= 4100000 && request.mask[25] === 6) {
      // The provider gets a slightly expanded edit mask for edge blending.
      // Only the original opaque foreground must be filled in the saved plate.
      const required = masks.backgroundPixels;
      const editMask = required ? null : splitPreview(request.mask).rgba;
      verifyBackgroundFill(splitPreview(result.bytes), width, height, i => required ? required[i] === 1 : editMask[i * 4 + 3] === 0);
    }
    if (mime === 'image/png' && source.bytes.subarray(16,29).equals(result.bytes.subarray(16,29))) {
      sourceHash ??= photoshopPixelHash(source.bytes);
      if (photoshopPixelHash(result.bytes) === sourceHash) {
        throw new Error('生图模型原样返回了输入图，未完成「' + request.name + '」修复。');
      }
    }
    const path = join(directory, request.file + '.' + extensions[mime]);
    await writeFile(path, result.bytes, {flag:'wx'});
    if (request.index === undefined) reconstruction.backgroundPath = path;
    else {
      reconstruction.objects.push({index:request.index, path});
      for (const dependent of masks.objects.filter(item => item.reuseFrom === request.index)) {
        reconstruction.objects.push({index:dependent.index, path, reuseFrom:request.index});
      }
    }
    await progress(reconstruction, step + 1, requests.length, '已保存「' + request.name + '」的重构图。');
  }
  return reconstruction;
}

// Keep only explicit provider metadata. Model names cannot prove editing or alpha support.
export function imageCapabilities(raw) {
  if (!raw || typeof raw !== 'object') return;
  const result={};
  const edit=raw.edit ?? raw.image_editing;
  const transparent=raw.transparent ?? raw.transparent_background;
  const maxRefs=raw.maxRefs ?? raw.max_reference_images;
  if (typeof edit==='boolean') result.edit=edit;
  if (typeof transparent==='boolean') result.transparent=transparent;
  if (Number.isSafeInteger(maxRefs) && maxRefs>=0 && maxRefs<=1024) result.maxRefs=maxRefs;
  const sizes=raw.sizes ?? raw.supported_sizes;
  if (Array.isArray(sizes)) {
    const valid=[...new Set(sizes.filter(size=>typeof size==='string' && /^\d{2,5}x\d{2,5}$/.test(size)))].slice(0,64);
    if (valid.length) result.sizes=valid;
  }
  return Object.keys(result).length ? result : undefined;
}

export function checkImageCapabilities(limits,{references=[],transparent=false,size}={}) {
  if (!limits) return;
  if (references.length && limits.edit===false) throw Error('模型目录声明此模型不支持图片编辑，请选择支持参考图的模型。');
  if (limits.maxRefs!==undefined && references.length>limits.maxRefs) throw Error('模型目录声明每次最多 '+limits.maxRefs+' 张参考图，请减少参考图。');
  if (transparent && limits.transparent===false) throw Error('模型目录声明此模型不支持透明输出，请选择支持透明 PNG 的编辑模型。');
  if (size && size!=='auto' && limits.sizes?.length && !limits.sizes.includes(size)) throw Error('请选择模型目录声明的尺寸：'+limits.sizes.join('、')+'。');
}

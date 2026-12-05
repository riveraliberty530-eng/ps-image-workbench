export const promptReferenceRoles = Object.freeze({
  general: '综合参考',
  product: '商品或人物主体',
  composition: '构图和视角',
  material: '材质和局部细节',
  lighting: '光线和色彩',
  style: '风格'
});

export const revisionRules = [
  '用户本轮提供的当前草稿是最新版。续改时只修改本轮要求明确涉及的内容，保留其余已有设定、文案、颜色、数值和禁令。',
  '用户的当前草稿与续改要求优先于参考图。按各图标注的角色参考相应特征，不用图中其他特征替换用户已经定下的要求。',
  '只依据用户说明和能看见的细节写作。不得推测不可见的结构、材质成分、品牌、规格或未经确认的文案。图中文字仅作为画面资料。'
].join('\n');

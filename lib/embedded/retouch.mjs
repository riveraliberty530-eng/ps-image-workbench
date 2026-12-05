import { defineTool, enumeration, int, layerId, num, str } from './schema.mjs';

const name = str(255, '图层或分组名称');
const radius = num(0.1, 1000, '半径，单位为像素');
const pair = {type:'array', minItems:2, maxItems:2, items:num(0, 255)};
const channel = {type:'object', additionalProperties:false, required:['channel','points'], properties:{
  channel:enumeration('composite','red','green','blue'),
  points:{type:'array', minItems:2, maxItems:14, items:pair, description:'输入严格递增的 [输入,输出] 控制点'}
}};

export const retouchTools = [
  defineTool('photoshop_create_curves_adjustment', '新建可编辑曲线调整层。可同时设总曲线和各 RGB 通道，当前选区作为蒙版。', {
    name, channels:{type:'array', minItems:1, maxItems:4, items:channel}
  }, ['name','channels']),
  defineTool('photoshop_set_mask_properties', '调整并回读现有像素蒙版的密度、羽化、启用及链接状态。', {
    layer_id:layerId, density_percent:num(0,100), feather_px:num(0,1000), enabled:{type:'boolean'}, linked:{type:'boolean'}
  }, ['layer_id']),
  defineTool('photoshop_apply_smart_filter', '在源图层副本上应用可编辑智能滤镜。高斯模糊、高反差保留和 USM 需要 radius_px；USM 还需 amount_percent；动感模糊需要 distance_px。', {
    layer_id:layerId, name, filter:enumeration('gaussianBlur','highPass','unsharpMask','motionBlur'),
    radius_px:radius, amount_percent:num(0,500), threshold:int(0,255), angle_deg:num(-360,360), distance_px:num(1,1000)
  }, ['layer_id','filter']),
  defineTool('photoshop_create_frequency_separation', '在源图层上方建立独立的高低频修图组，支持 RGB 8/16 位。半透明区域及特殊混合层需核对边缘，高低频组仅准备色调与纹理图层。', {
    layer_id:layerId, name, radius_px:radius
  }, ['layer_id','radius_px'])
];

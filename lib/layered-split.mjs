import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { completeImageType, extensions, rasterSize } from './images.mjs';
import { generatedAlphaBox, photoshopPixelHash } from './photoshop.mjs';

import { analysisPrompt, directedAnalysisPrompt } from './layered-split-prompts.mjs';

const string = value => typeof value === 'string' ? value.trim() : '';
const hex = value => /^#[0-9a-f]{6}$/i.test(value);

function readBox(box,invalid) {
  if (!Array.isArray(box) || box.length!==4 || !box.every(n=>Number.isFinite(n) && n>=0 && n<=1000)) throw invalid();
  const [top,left,bottom,right]=box;
  if (right<=left || bottom<=top) throw invalid();
  return [left/1000,top/1000,(right-left)/1000,(bottom-top)/1000];
}

export async function analyzeLayers(askVision, vision, reference, {selection, background = !selection} = {}) {
  const prompt = selection ? JSON.stringify({指定物件:selection,需要干净背景:background}) : '识别原图，确定每层的内容、位置和顺序。';
  const answer = await askVision(vision, {system:selection ? directedAnalysisPrompt : analysisPrompt, prompt, reference, json:true});
  let data;
  try { data = JSON.parse(string(answer).replace(/^```(?:json)?\s*|\s*```$/gi,'')); }
  catch { throw new Error('分层分析返回了不完整的 JSON，请检查视觉模型的结构化输出和回复长度。'); }
  if (data?.coordinate_system!=='normalized_1000' || (background && !string(data?.background)) ||
      !Array.isArray(data.layers) || (!selection && !data.layers.length) || data.layers.length > 160)
    throw new Error('分层分析没有返回完整的背景说明与图层清单。');
  let images = 0, texts = 0;
  const requested = new Set(selection);
  const [referenceWidth, referenceHeight] = (rasterSize(reference.bytes) || '1000x1000').split('x').map(Number);
  const toleranceX = Math.min(0.004, Math.max(0.001, 2 / referenceWidth));
  const toleranceY = Math.min(0.004, Math.max(0.001, 2 / referenceHeight));
  const parts = data.layers.map((row,index) => {
    const invalid = () => new Error('分层分析中第 '+(index+1)+' 层的内容或坐标无效。');
    const box=readBox(row?.box,invalid);
    const name = string(selection ? row.requested_name : row.name).normalize('NFC');
    if (selection && (row.kind !== 'image' || !requested.delete(name))) {
      throw new Error('定向分层返回了未指定或重复的物件。请检查物件名称后重试。');
    }
    if (row.kind==='image' && name && string(row.description)) {
      images++;
      if (row.components!=null && (!Array.isArray(row.components) || row.components.length>32)) throw invalid();
      const components=(row.components||[]).map(c=>{
        if (!string(c?.name)) throw invalid();
        const memberName = string(c.name).slice(0,96), memberBox = readBox(c.box,invalid);
        const [x,y,w,h] = box, [mx,my,mw,mh] = memberBox;
        const left=Math.max(x,mx), top=Math.max(y,my), right=Math.min(x+w,mx+mw), bottom=Math.min(y+h,my+mh);
        if (right<=left || bottom<=top || mx < x - toleranceX || my < y - toleranceY ||
            mx + mw > x + w + toleranceX || my + mh > y + h + toleranceY) {
          throw new Error('组合「'+name.slice(0,96)+'」的成员「'+memberName+'」超出组合外框。请调整拆分范围后重试。');
        }
        return {name:memberName,box:[left,top,right-left,bottom-top],notes:string(c.notes).slice(0,400)};
      });
      return {kind:'image', name:name.slice(0,96), description:string(row.description).slice(0,1800),
        notes:string(row.notes).slice(0,900), components, box};
    }
    if (row.kind!=='text' || !string(row.text) || row.text.length>2000) throw invalid();
    texts++;
    const text=string(row.text);
    return {kind:'text',name:text.slice(0,96),text,box,color:hex(row.color)?row.color:'#111111',
      fontFamily:string(row.fontFamily).slice(0,100),fontStyle:['bold','italic','bold italic'].includes(row.fontStyle)?row.fontStyle:'regular',
      fontSize:Number.isFinite(row.fontSize) && row.fontSize>0 ? Math.min(1000,row.fontSize)/1000 : box[3],
      angle:Number.isFinite(row.angle)?Math.max(-180,Math.min(180,row.angle)):0,
      ...(hex(row.gradient?.from) && hex(row.gradient?.to) && {gradient:{from:row.gradient.from,to:row.gradient.to,
        angle:Number.isFinite(row.gradient.angle)?Math.max(-180,Math.min(180,row.gradient.angle)):90,
        stops:Array.isArray(row.gradient.stops)?row.gradient.stops.filter(s=>s && hex(s.color) && Number.isFinite(s.at) && s.at>0 && s.at<1)
          .slice(0,14).map(({at,color})=>({at,color})).sort((a,b)=>a.at-b.at):[]}})};
  });
  if (requested.size) throw new Error('没有在参考图中定位到指定物件：'+[...requested].slice(0,8).join('、')+'。请核对名称或图层范围。');
  if (images>32 || texts>128) throw new Error('视觉分析超出单次 32 个物件或 128 行文字的范围，请缩小拆分范围。');
  return {background:background ? string(data.background).slice(0,2000) : '',parts,...(selection && {directed:true})};
}

export function layerItems(requests, reconstruction = {}, previous = []) {
  const objects = new Set(reconstruction.objects?.map(item => item.index));
  return requests.map(({index,name}) => {
    const result = previous.find(item => item.index === index);
    if (index < 0 ? reconstruction.backgroundPath : objects.has(index)) return {index,name,status:'ready'};
    return result?.status === 'failed' ? result : {index,name,status:'pending'};
  });
}

export async function generateLayers({requests,source,image,generateImage,directory,progress,indices,reconstruction,previous}) {
  const saved = {...reconstruction, objects:[...(reconstruction?.objects ?? [])]};
  const items = layerItems(requests,saved,previous);
  const report = message => progress(saved,items.filter(item => item.status === 'ready').length,requests.length,message,items);
  for (const [step,task] of requests.entries()) {
    if (indices && !indices.includes(task.index)) continue;
    const update = (status,error) => { items[step] = {index:task.index,name:task.name,status,...(error && {error})}; };
    if (task.index < 0) { delete saved.backgroundPath; delete saved.backgroundContentBox; }
    else saved.objects = saved.objects.filter(item => item.index !== task.index);
    update('running');
    await report('正在处理「'+task.name+'」');
    try {
      const stem=join(directory,'layered-'+(task.index<0?'background':task.index));
      let bytes,file;
      // Files are published only after validation. A retry can reuse them even if the task record was interrupted.
      for (const ext of (task.index<0 ? Object.values(extensions) : ['png'])) {
        try { file=stem+'.'+ext; bytes=await readFile(file); break; }
        catch (error) { if (error.code!=='ENOENT') throw error; }
      }
      const cached=Boolean(bytes);
      if (!cached) {
        const args={prompt:task.prompt,references:[source],transparent:task.index>=0,...(task.size && {size:task.size})};
        const result=image.transport?.withImageOperation
          ? await image.transport.withImageOperation(transport=>generateImage({...image,transport},args))
          : await generateImage(image,args);
        bytes=result.bytes;
      }
      const mime=completeImageType(bytes);
      if (!mime) throw new Error('「'+task.name+'」没有返回完整图片。');
      if (task.size && rasterSize(bytes,mime) !== task.size) {
        throw new Error('「'+task.name+'」返回的画幅不符合 '+task.size+'，请核对模型支持的尺寸，或改用自动画幅重新提交。');
      }
      let alphaBox;
      if (task.index<0) {
        if (mime==='image/png' && bytes.subarray(16,29).equals(source.bytes.subarray(16,29)) &&
            photoshopPixelHash(bytes)===photoshopPixelHash(source.bytes)) throw new Error('背景任务原样返回了输入图。');
      } else {
        if (mime!=='image/png') throw new Error('「'+task.name+'」未返回透明 PNG，请检查图像编辑模型。');
        alphaBox=generatedAlphaBox(bytes);
      }
      if (!cached) {
        file=stem+'.'+extensions[mime];
        await writeFile(stem+'.tmp',bytes);
        await rename(stem+'.tmp',file);
      }
      if (task.index<0) {
        saved.backgroundPath=file;
        if (task.contentBox) saved.backgroundContentBox=task.contentBox;
      } else {
        saved.objects.push({index:task.index,path:file,alphaBox});
      }
    } catch (error) {
      update('failed',error?.message || '生成失败。');
      await report('「'+task.name+'」生成失败');
      throw error;
    }
    update('ready');
    await report('已保存「'+task.name+'」');
  }
  return saved;
}

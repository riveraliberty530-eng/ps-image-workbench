import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { extensions, completeImageType } from './images.mjs';
import { decodeReferenceUpload } from './reference-upload.mjs';
import { publicSettings } from './settings.mjs';
import { photoshopPixelHash, selectionEditMask, splitPolygon } from './photoshop.mjs';
import { supportedPhotoshop } from './photoshop-versions.mjs';
import { readJson, WorkbenchError, writeJson } from './service-utils.mjs';
import { organizeSeriesPrompts } from './series-prompts.mjs';
import { organizeImagePrompt, reviseImagePrompt } from './design-brief.mjs';
import { promptReferenceRoles } from './prompt-writing.mjs';
import {checkImageCapabilities} from './image-capabilities.mjs';
import { reconstructSplit, splitPlannerInstructions } from './split-reconstruction.mjs';
import { analyzeLayers, generateLayers, layerItems } from './layered-split.mjs';
import { layerRequests } from './layered-split-prompts.mjs';

const basic = new Set(['generate', 'reference', 'retouch']);
const advanced = new Set(['cutout', 'split', 'series', 'batch', 'prompt']);
const uploadsLimit = 24 * 1024 * 1024;
const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ownerHash = (owner) => createHash('sha256').update(owner).digest('hex');
const normalized = (value) => typeof value === 'string' ? value.trim() : '';
const runningStatus = new Set(['queued', 'running', 'applying']);
const outputFilename = /^result-\d+\.(png|jpg|webp)$/;
const inputFilename = /^input-\d+\.(png|jpg|webp)$/;
const groupedAction = action => action === 'series' || action === 'batch';
const pageName = (action, index) => (action === 'series' ? '套图 ' : '批处理 ') + (index + 1);
const pageRefIndexes = value => Array.isArray(value) ? value : value === null ? [] : [value];

function selectedImageLimits(settings) {
  const id = settings.selection?.image?.providerId || settings.image?.providerId;
  const provider = settings.providers?.find(item => item.id === id && item.baseUrl === settings.image?.baseUrl);
  return provider?.models?.find(item => item.id === settings.image.model)?.limits;
}

function checkGroupPageLimits(settings, counts, size, offset = 0) {
  const limits = selectedImageLimits(settings);
  for (const [index,count] of counts.entries()) {
    try { checkImageCapabilities(limits,{references:Array(count),size}); }
    catch (error) { throw new WorkbenchError(400,'第 ' + (offset + index + 1) + ' 项：' + error.message); }
  }
}

function readableRecord(job, id) {
  if (job?.id !== id || typeof job.action !== 'string' || typeof job.status !== 'string') return false;
  if (!Array.isArray(job.outputs) || !job.outputs.every(item => typeof item?.file === 'string' && outputFilename.test(item.file))) return false;
  const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string');
  if (job.recipe?.prompt != null && typeof job.recipe.prompt !== 'string') return false;
  if (job.recipe?.prompts != null && !strings(job.recipe.prompts)) return false;
  if (job.seriesPrompt && !strings(job.seriesPrompt.pages)) return false;
  if (job.pages && (!groupedAction(job.action) || !Array.isArray(job.pages) || job.pages.length > 8 ||
      !Array.isArray(job.pageInputs) || job.pageInputs.length > 8 ||
      !job.pageInputs.every(input => inputFilename.test(input?.file || '') && typeof input.name === 'string' &&
        extensions[input.mime] && /^[a-f0-9]{64}$/.test(input.hash)) ||
      !job.pages.every(page => typeof page?.prompt === 'string' && Array.isArray(page.inputs) &&
        page.inputs.every(index => Number.isInteger(index) && index >= 0 && index < job.pageInputs.length) &&
        (page.output === undefined || job.outputs.some(output => output.file === page.output)) &&
        ['pending','running','ready','failed','interrupted'].includes(page.status)))) return false;
  if (job.seriesLayout && (job.action !== 'series' || !job.pages || !['document','new'].includes(job.seriesLayout) ||
      (job.seriesLayout === 'document' && !job.seriesTarget?.documentId))) return false;
  if (job.progress && typeof job.progress !== 'object') return false;
  if (job.layerRequests) {
    if (!Array.isArray(job.parts) || !job.parts.every(part=>['image','text'].includes(part?.kind)) || !Array.isArray(job.layerRequests) ||
        !job.layerRequests.every(item=>Number.isInteger(item?.index) && item.index>=-1 && item.index<job.parts.length &&
          typeof item.name==='string' && typeof item.prompt==='string') ||
        (job.layerItems && !Array.isArray(job.layerItems))) return false;
  }
  if (job.status === 'running' && ['semantic','layered'].includes(job.splitMode) && job.reconstruction) {
    return Array.isArray(job.reconstruction.objects) && job.reconstruction.objects.every(item => typeof item?.path === 'string');
  }
  return true;
}

async function readStoredJob(folder, id) {
  const metadata = join(folder, 'job.json');
  let job;
  try { job = await readJson(metadata, undefined); }
  catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'EISDIR') throw error;
    job = null;
  }
  if (readableRecord(job, id)) {
    if (typeof job.createdAt !== 'string') job.createdAt = (await stat(metadata)).mtime.toISOString();
    // A process can exit after writing an image but before committing its receipt.
    // Previous versions may already have marked that interrupted job failed or partial.
    if (!job.pages && ['running', 'queued', 'partial', 'failed'].includes(job.status) &&
        (basic.has(job.action) || ['batch', 'series'].includes(job.action))) {
      const missing = await recoverOutputFiles(folder, job.outputs);
      if (missing.outputs.length) {
        return {...job, status:'partial', canApply:false, outputs:[...job.outputs, ...missing.outputs],
          message:'从任务目录找到了未登记的完整图片，可以预览或另存。请先核对结果再决定是否重新生成。'};
      }
    }
    return job;
  }
  // Preserve the receipt and output files. Reserving the ID prevents an automatic retry billing twice.
  const {found, outputs} = await recoverOutputFiles(folder, []);
  if (job === undefined && !found) return null;
  const createdAt = (await stat(job === undefined ? folder : metadata)).mtime.toISOString();
  return {id, action:'damaged_history', status:'failed', canApply:false, outputs, createdAt,
    message: outputs.length ? '这条任务记录已损坏。可以另存现有结果，原始文件已保留。' :
      '这条任务记录已损坏。原始文件已保留，其余任务可继续使用。'};
}

async function recoverOutputFiles(folder, registered) {
  const known = new Set(registered.map(item => item.file));
  const files = await readdir(folder, {withFileTypes:true});
  const names = files.filter(entry => entry.isFile() && outputFilename.test(entry.name) && !known.has(entry.name))
    .map(entry => entry.name).sort((a,b) => a.localeCompare(b, 'en', {numeric:true}));
  const outputs = [];
  for (const name of names) {
    const file = join(folder, name);
    try {
      const info = await stat(file);
      if (!info.isFile() || !info.size || info.size > uploadsLimit) continue;
      const mime = completeImageType(await readFile(file));
      if (mime && name.endsWith('.' + extensions[mime])) outputs.push({file:name, name, mime});
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
    }
  }
  return {found:names.length, outputs};
}

function legacySplitHasSource(job) {
  const s = job.snapshot;
  return job.action === 'split' && !job.splitMode && job.status !== 'applied' &&
    ['document', 'layer'].includes(s?.scope) && typeof s.inputPath === 'string' && isAbsolute(s.inputPath) &&
    Number.isInteger(s.documentId) && Number.isInteger(s.historyId) && Array.isArray(s.bounds) &&
    /^[a-f0-9]{64}$/.test(s.pixelHash || '') && Array.isArray(job.parts) && job.parts.length > 0;
}

function requireAccess(action, settings, { panelWorkflows = false, standalonePrompt = false } = {}) {
  if (!basic.has(action) && !advanced.has(action)) throw new WorkbenchError(400, '未识别的功能。');
  if (action === 'split') return; // A native layered copy never contacts a model.
  if (panelWorkflows && action === 'cutout') return;
  const { access, vision } = publicSettings(settings);
  if ((panelWorkflows || standalonePrompt) && action === 'prompt') {
    if (!vision.hasKey || !vision.baseUrl || !vision.model) throw new WorkbenchError(403, '请先保存文本模型的地址、模型名和 Key。');
    return;
  }
  if (!access.basic) throw new WorkbenchError(403, '请先保存生图模型的地址、模型名和 Key。');
  if (panelWorkflows && ['series', 'batch'].includes(action)) return;
  if (advanced.has(action) && !access.advanced) {
    throw new WorkbenchError(403, '请同时接入生图和视觉理解服务以使用进阶功能。');
  }
}

export function describeTask(body, settings, options) {
  const action = body.action;
  requireAccess(action, settings, options);
  const prompt = normalized(body.prompt);
  const seriesRewrite = action === 'prompt' && body.promptMode === 'series';
  const promptRevision = action === 'prompt' ? normalized(body.promptRevision) : '';
  if (action === 'prompt' && body.promptRevision !== undefined &&
      (typeof body.promptRevision !== 'string' || body.promptRevision.length > 2000)) {
    throw new WorkbenchError(400, '本轮续改要求最多 2000 字。');
  }
  if (prompt.length > 6000) throw new WorkbenchError(400, '提示词最多 6000 字。');
  if (['generate', 'reference', 'retouch', 'batch', 'prompt'].includes(action) && !prompt && !seriesRewrite) {
    throw new WorkbenchError(400, '请先填写提示词。');
  }
  const count = Array.isArray(body.files) ? body.files.length : 0;
  const maxFiles = ({ reference: 8, retouch: 7, batch: 8,
    series: body.pageReferences === undefined ? 1 : 8, prompt: 8 })[action] ?? 0;
  if (count > maxFiles) throw new WorkbenchError(400, '参考图或文件的数量超过此功能上限。');
  let totalBytes = 0;
  const files = (count ? body.files : []).map((file, index) => {
    const role = action === 'prompt' ? file?.role : undefined;
    if (role !== undefined && (typeof role !== 'string' || !Object.hasOwn(promptReferenceRoles, role))) {
      throw new WorkbenchError(400, '请选择有效的写词参考图角色。');
    }
    const roleField = role ? { role } : {};
    if (file?.jobId !== undefined || file?.index !== undefined) {
      if (file.data !== undefined || typeof file.jobId !== 'string' || !taskId.test(file.jobId) ||
          !Number.isSafeInteger(file.index) || file.index < 0) {
        throw new WorkbenchError(400, '历史候选图无效，请在结果中重新选择。');
      }
      return {jobId:file.jobId, index:file.index, ...roleField};
    }
    const ref = decodeReferenceUpload(file, index);
    totalBytes += ref.bytes.length;
    if (totalBytes > uploadsLimit) {
      throw new WorkbenchError(400, '单张参考图最多 8 MiB，全部参考图合计最多 24 MiB。');
    }
    return { ...ref, ...roleField };
  });
  let source = ['document', 'layer', 'files'].includes(body.source) ? body.source : null;
  if (!['reference', 'split', 'series', 'batch', 'prompt'].includes(action)) source = null;
  if (files.length && !source) source = 'files';
  if (action === 'reference' && !source) source = 'layer';
  if (action === 'reference' && source !== 'files' && files.length > 7) {
    throw new WorkbenchError(400, '当前 Photoshop 源图加上传的参考图合计最多 8 张。');
  }
  if (action === 'split' && !source) source = 'document';
  if (source === 'files' && !files.length) throw new WorkbenchError(400, '请上传参考或源图。');
  if (action === 'batch' && !files.length) throw new WorkbenchError(400, '请添加至少一张批处理图片。');
  if (action === 'split' && !['document', 'layer'].includes(source)) {
    throw new WorkbenchError(400, '请先在 Photoshop 打开要拆分的源图。');
  }

  const prompts = (action === 'series' || seriesRewrite) && Array.isArray(body.prompts) ? body.prompts.map(normalized).filter(Boolean) : [];
  if (seriesRewrite && (!prompt && !prompts.length || prompts.length > 8 || prompts.some(item => item.length > 6000))) {
    throw new WorkbenchError(400, '请填写共用或逐张提示词。逐张草稿最多 8 条，每条最多 6000 字。');
  }
  if (action === 'series' && (prompts.length < 2 || prompts.length > 8 || prompts.some((item) => item.length > 6000))) {
    throw new WorkbenchError(400, '套图需要 2–8 条提示词，每条最多 6000 字。');
  }
  let pageReferences;
  if (action === 'series' && body.pageReferences !== undefined) {
    const validIndex = index => Number.isInteger(index) && index >= 0 && index < files.length;
    const validPage = value => value === null || validIndex(value) ||
      Array.isArray(value) && value.length <= 8 && new Set(value).size === value.length && value.every(validIndex);
    if (!Array.isArray(body.pageReferences) || body.pageReferences.length !== prompts.length ||
        body.prompts.length !== prompts.length || !body.pageReferences.every(validPage) || (source && source !== 'files')) {
      throw new WorkbenchError(400, '请为每页选择有效的参考图，或选择不使用参考图。');
    }
    pageReferences = body.pageReferences;
  }
  const seriesLayout = action === 'series' ? body.options?.seriesLayout : undefined;
  if (seriesLayout !== undefined && !['document','new'].includes(seriesLayout)) {
    throw new WorkbenchError(400, '请为套系选择当前文档或新建长图。');
  }
  const requestedSplitMode = action === 'split' ? body.options?.splitMode ?? 'auto' : null;
  const selectionInput = action === 'split' ? body.options?.layeredSelection : undefined;
  const backgroundInput = action === 'split' ? body.options?.layeredBackground : undefined;
  let layeredSelection;
  if (selectionInput !== undefined) {
    if (!Array.isArray(selectionInput) || !selectionInput.length || selectionInput.length > 32) {
      throw new WorkbenchError(400,'请逐行填写 1–32 个要提取的物件。');
    }
    layeredSelection = selectionInput.map(item => normalized(item).normalize('NFC'));
    if (layeredSelection.some(name => !name || name.length > 96 || /[\u0000-\u001f]/.test(name)) ||
        new Set(layeredSelection.map(name => name.toLowerCase())).size !== layeredSelection.length) {
      throw new WorkbenchError(400,'物件名称须各不相同，每个最多 96 字。');
    }
  }
  const rebuildFromPixels = Boolean(layeredSelection) || ['rebuild','layeredRebuild'].includes(requestedSplitMode);
  const splitMode = requestedSplitMode === 'layeredRebuild' ? 'layered' : requestedSplitMode === 'rebuild' ? 'semantic' : requestedSplitMode;
  if ((layeredSelection && splitMode !== 'layered') || (backgroundInput !== undefined &&
      (!layeredSelection || typeof backgroundInput !== 'boolean'))) {
    throw new WorkbenchError(400,'指定物件和补背景选项仅适用于定向分层。');
  }
  const maxParts = action === 'split' ? (splitMode === 'semantic' ? 24 : body.options?.maxParts ?? 8) : 2;
  if (action === 'split' && (!Number.isInteger(maxParts) || maxParts < 1 || maxParts > 24 ||
      !['auto', 'regions', 'semantic','layered'].includes(splitMode))) throw new WorkbenchError(400, '无法识别拆分模式或区域数量。');
  if (splitMode === 'regions' && !(settings.vision?.secret && settings.vision.model && settings.vision.baseUrl)) {
    throw new WorkbenchError(403, '按画面拆分需要可识图的文本模型，请先保存文本模型和 Key。');
  }
  const quantity = body.options?.count ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 3 || (quantity > 1 && !basic.has(action))) {
    throw new WorkbenchError(400, '普通生图、参考图和选区重绘每次可生成 1–3 张候选图。');
  }
  const size = body.options?.size ?? 'auto';
  if (size !== 'auto' && (typeof size !== 'string' || !/^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size) ||
      size.split('x').some(value => Number(value) > 8192))) {
    throw new WorkbenchError(400, '图片尺寸应为宽x高，每边最多 8192 像素。');
  }
  const requestId = body.requestId;
  if (groupedAction(action)) {
    const referenceCounts = action === 'batch' ? files.map(() => 1) : prompts.map((_,index) => pageReferences ?
      pageRefIndexes(pageReferences[index]).length : source === 'files' ? files.length : source ? 1 : 0);
    checkGroupPageLimits(settings,referenceCounts,size);
  }
  if (requestId !== undefined && (typeof requestId !== 'string' || !taskId.test(requestId))) {
    throw new WorkbenchError(400, '提交编号格式无效，请刷新面板后重试。');
  }
  if (body.hostMajor !== undefined && !supportedPhotoshop(body.hostMajor)) {
    throw new WorkbenchError(400, '请选择 Photoshop 20.x–28.x 的桌面版本。');
  }
  let expectedTarget;
  if (body.expectedTarget !== undefined) {
    const target = body.expectedTarget;
    if (!Number.isSafeInteger(target?.documentId) || target.documentId <= 0 ||
        !Number.isSafeInteger(target.layerId) || target.layerId < 0 ||
        (target.historyId !== undefined && (!Number.isSafeInteger(target.historyId) || target.historyId < 0)) ||
        (target.pid !== undefined && (!Number.isSafeInteger(target.pid) || target.pid <= 0)) ||
        (target.processStart !== undefined && (!target.pid || typeof target.processStart !== 'string' ||
          !/^\d{14}\.\d{6}[+-]\d{3}$/.test(target.processStart)))) {
      throw new WorkbenchError(400, 'Photoshop 目标无效，请重新检查连接。');
    }
    expectedTarget = { documentId: target.documentId, layerId: target.layerId, pid: target.pid,
      ...(target.historyId !== undefined && {historyId:target.historyId}),
      ...(target.processStart !== undefined && {processStart: target.processStart}) };
  }
  // Omit default options so a pending request from an older panel keeps its original hash.
  if (seriesLayout === 'document' && (!expectedTarget?.processStart || expectedTarget.historyId === undefined)) {
    throw new WorkbenchError(409, '请重新读取要排版的 Photoshop 文档或画板。');
  }
  return { action, prompt, prompts, source, files, maxParts, requestId, expectedTarget,
    ...(pageReferences && { pageReferences }), ...(seriesLayout && { seriesLayout }),
    ...(['regions', 'semantic','layered'].includes(splitMode) && { splitMode }),
    ...(layeredSelection && {layeredSelection,layeredBackground:backgroundInput ?? false}),
    ...(rebuildFromPixels && { rebuildFromPixels }),
    ...(seriesRewrite && { promptMode: 'series' }),
    ...(promptRevision && { promptRevision }),
    ...(quantity > 1 && { count: quantity }), ...(size !== 'auto' && { size }),
    ...(body.hostMajor && { hostMajor: body.hostMajor }) };
}

function safeMessage(error, fallback) {
  const message = typeof error?.message === 'string' ? error.message.replace(/[\r\n\t]+/g, ' ').trim() : '';
  return (message || fallback).slice(0, 300);
}

function generatedLayerItems(job) {
  return job.layerItems ?? layerItems(job.layerRequests ?? [],job.reconstruction);
}

function viewedLayers(job) {
  const items = generatedLayerItems(job);
  const placed = new Set(job.splitResult?.slots?.filter(slot => slot.layerId !== null).map(slot => slot.index));
  const legacyApplied = job.splitResult && !job.splitResult.slots;
  const canRetry = !runningStatus.has(job.status) && !job.layerPlacementUncertain && (!job.splitResult || job.splitResult.slots);
  return [...items, ...job.parts.flatMap((part,index) => part.kind === 'text' ? [{index,name:part.name,status:'ready'}] : [])]
    .sort((a,b) => a.index-b.index).map(item => ({...item,
      kind:item.index < 0 ? 'background' : job.parts[item.index].kind,
      status:placed.has(item.index) || legacyApplied && item.status === 'ready' ? 'applied' : item.status,
      ...(items.includes(item) && item.status === 'ready' && {url:'/api/jobs/'+job.id+'/layer/'+item.index}),
      canRetry:Boolean(canRetry && ['pending','failed'].includes(item.status))}));
}

function hasUnplacedLayer(job) {
  return viewedLayers(job).some(layer => layer.status === 'ready');
}

function layeredAppliedStatus(job) {
  return generatedLayerItems(job).every(layer => layer.status === 'ready') ? 'applied' : 'partial';
}

function layeredRecoveryNote(job) {
  if (job.layerRequests && job.splitResult && !job.splitResult.slots && layeredAppliedStatus(job) !== 'applied') {
    return '旧分层副本没有记录原组位置。此前生成的素材仍在缓存中。';
  }
}

function parseSplitPlan(text, maxParts, semantic = false) {
  let data;
  try { data = JSON.parse(normalized(text).replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, '')); }
  catch { throw new Error('视觉模型未返回可读取的区域计划。请使用支持图像理解和 JSON 输出的模型。'); }
  if (!Array.isArray(data?.parts)) throw new Error('区域计划缺少图层列表。');
  const regions = [];
  const retainedIndex = new Map();
  for (const [sourceIndex, row] of data.parts.entries()) {
    if (!['text', 'image'].includes(row?.kind)) continue;
    const polygon = splitPolygon(row.polygon);
    let box = row.box;
    if (polygon) {
      const xs = polygon.map(point => point[0]), ys = polygon.map(point => point[1]);
      const left = Math.min(...xs), top = Math.min(...ys);
      box = [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
    }
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) continue;
    const [left, top, width, height] = box;
    if (left < 0 || top < 0 || left >= 1 || top >= 1 || width <= 0 || height <= 0 ||
        left + width > 1.001 || top + height > 1.001) continue;
    const name = normalized(row.name || row.text).slice(0, 75) || '区域 ' + (regions.length + 1);
    const holes = semantic && Array.isArray(row.holes) ? row.holes.slice(0, 16).map(splitPolygon).filter(Boolean) : [];
    const content = semantic && row.kind === 'text' ? normalized(row.text).slice(0, 1000).replace(/\r?\n/g, '\r') : '';
    const fontFamily = content && normalized(row.fontFamily).slice(0,100);
    const fontStyle = content && normalized(row.fontStyle).toLowerCase();
    const fullPolygon = semantic && row.kind === 'image' && splitPolygon(row.fullPolygon);
    // Indexes in the model's plan may shift when invalid regions are omitted.
    // Never attach a marking to the next retained item by accident.
    const parent = retainedIndex.get(row.parentIndex);
    const parentIndex = semantic && Number.isInteger(row.parentIndex) ?
      (regions[parent]?.kind === 'image' ? parent : -1) : undefined;
    retainedIndex.set(sourceIndex, regions.length);
    regions.push({ name, kind: row.kind, box: [left, top, Math.min(width, 1 - left), Math.min(height, 1 - top)],
      ...(polygon && { polygon }), ...(holes.length && {holes}), ...(content && {text: content}),
      ...(parentIndex !== undefined && {parentIndex}),
      ...(fontFamily && !/[\x00-\x1f\x7f]/.test(fontFamily) && {fontFamily}),
      ...(['regular','bold','italic','bold italic'].includes(fontStyle) && {fontStyle}),
      ...(fullPolygon && {fullPolygon, restore:normalized(row.restore).slice(0, 1000)}),
      ...(semantic && row.kind === 'image' && row.style === 'linework' && /^#[a-f0-9]{6}$/i.test(row.color) && {style:'linework'}),
      ...(semantic && (row.kind === 'text' || row.style === 'linework') && /^#[a-f0-9]{6}$/i.test(row.color) && {color:row.color}),
      ...(semantic && row.kind === 'image' && row.shape === 'rectangle' && {rectangle:true}) });
    if (regions.length >= maxParts) break;
  }
  if (!regions.length) throw new Error('没有识别到可拆出的可见文字或图形区域。');
  return {parts:regions, background:normalized(data.background).slice(0, 1500)};
}

export function createJobs(dataDirectory, dependencies, settingsStore) {
  const userJobs = new Map();
  const accepting = new Map();
  const uploads = new Map();
  const applying = new Set();
  const sourcePreviews = new WeakMap();
  let queue = Promise.resolve();
  const { photoshop, generateImage, askVision } = dependencies;

  const userDir = (owner) => join(dataDirectory, 'jobs', ownerHash(owner));
  const jobDir = (owner, id) => join(userDir(owner), id);
  const jobKey = (owner, id) => ownerHash(owner) + ':' + id;
  const store = (owner, job) => writeJson(join(jobDir(owner, job.id), 'job.json'), job);
  const outputApplied = (job, index) => basic.has(job.action) ?
    job.status === 'applied' && index === (job.appliedOutputIndex ?? 0) :
    job.status === 'applied' || index < (job.appliedCount ?? 0);
  const view = (job) => ({
    id: job.id, action: job.action, status: job.status, message: job.message, createdAt: job.createdAt,
    outputs: (job.outputs ?? []).map((item, index) => ({
      url: '/api/jobs/' + job.id + '/output/' + index, name: item.name,
      applied: outputApplied(job, index),
      ...(job.status === 'partial' && !job.canApply && (job.applyingIndex === index || job.seriesApplyUncertain) && { applyUncertain: true })
    })),
    canApply: Boolean(job.canApply),
    ...(job.layerRequests && {layers:viewedLayers(job), canRetryLayers:viewedLayers(job).some(layer => layer.canRetry),
      hasLayeredCopy:Boolean(job.splitResult)}),
    ...(job.recipe && {hasRecipe:true, promptPreview:(job.recipe.prompt || job.recipe.prompts?.[0] || '').slice(0, 80).replace(/\s+/g, ' ').trim()}),
    ...(job.outputs.length && sourcePreviews.has(job) ? {hasSourcePreview:true} : {}),
    ...(supportedPhotoshop(job.targetMajor ?? job.snapshot?.major) && {targetMajor: job.targetMajor ?? job.snapshot.major}),
    ...(job.splitMode ? { splitMode: job.splitMode } : legacySplitHasSource(job) ? {splitMode:'regions'} : {}),
    ...(job.text !== undefined && { text: job.text }),
    ...(job.seriesPrompt && { seriesPrompt: job.seriesPrompt }),
    ...(job.seriesLayout && {seriesLayout:job.seriesLayout, seriesTargetName:job.seriesTarget?.artboardName || job.seriesTarget?.name}),
    ...(job.seriesPlacement && {seriesPlacement:job.seriesPlacement}),
    ...(job.pages && {pages:job.pages.map((page, index) => {
      const outputIndex = job.outputs.findIndex(output => output.file === page.output);
      return {index, name:pageName(job.action, index), references:page.inputs.map(i => job.pageInputs[i].name),
        status:page.status, ...(outputIndex >= 0 && {outputIndex, applied:outputApplied(job,outputIndex)}),
        ...(page.error && {error:page.error}),
        canRetry:!runningStatus.has(job.status) && ['pending','failed','interrupted'].includes(page.status)};
    })}),
    ...(job.progress && { progress: job.progress }),
    ...((job.error || job.applyError || layeredRecoveryNote(job)) &&
      {error:[job.error,job.applyError,layeredRecoveryNote(job)].filter(Boolean).join(' ')})
  });

  // The selection crop already belongs to the task. Reuse it even for old
  // jobs, without copying a PSD or making disk requests on every UI poll.
  async function indexSource(owner, job) {
    if (job.action !== 'retouch' || job.snapshot?.scope !== 'selection' ||
        typeof job.snapshot.inputPath !== 'string') return;
    const name = basename(job.snapshot.inputPath);
    if (!/^source(?:-[a-f0-9-]+)?\.png$/i.test(name)) return;
    const file = join(jobDir(owner, job.id), 'photoshop', name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.size > 0) sourcePreviews.set(job, file);
  }

  async function recover(owner, job) {
    const group = job.action === 'series' || job.action === 'batch';
    if (job.layerRequests && job.status === 'applying') {
      job.status='partial'; job.canApply=false; job.layerPlacementUncertain=true;
      job.applyError='Photoshop 分层回执未确认。请在 Photoshop 检查已打开的副本。';
      await store(owner,job);
      return;
    }
    if (job.layerRequests && ['queued','running'].includes(job.status)) {
      job.layerItems=layerItems(job.layerRequests,job.reconstruction,job.layerItems).map(item => {
        const interrupted = job.layerItems?.find(previous => previous.index === item.index)?.status === 'running';
        return interrupted && item.status !== 'ready' ? {...item,status:'failed',error:'上次请求未确认，请先核对供应商记录。'} : item;
      });
      const ready=job.layerItems.filter(item => item.status === 'ready').length;
      job.progress={current:ready,total:job.layerRequests.length};
      job.canApply=hasUnplacedLayer(job);
      job.status=job.canApply ? (ready===job.layerRequests.length ? 'ready':'partial') : job.splitResult ? 'partial':'failed';
      job.message='已恢复分层任务记录和本机素材。';
      await store(owner,job);
      return;
    }
    if (job.pages && (job.status === 'queued' || job.status === 'running')) {
      const {outputs} = await recoverOutputFiles(jobDir(owner, job.id), job.outputs);
      for (const output of outputs) {
        const index = Number(output.file.match(/\d+/)[0]) - 1;
        const page = job.pages[index];
        if (!page || page.output) continue;
        const extension = extensions[output.mime];
        job.outputs.push({...output, name:pageName(job.action, index) + '.' + extension});
        page.output = output.file;
        page.status = 'ready';
        delete page.error;
      }
      for (const page of job.pages) {
        if (page.status !== 'running') continue;
        page.status = 'interrupted';
        page.error = '上次请求未收到结果，请先核对供应商记录。';
      }
      settleGroup(job);
      await store(owner, job);
      return;
    }
    if (job.seriesLayout && job.status === 'applying') {
      if (!job.seriesPlacement && job.seriesApplyStarted) job.seriesApplyUncertain = true;
      settleGroup(job);
      if (job.seriesApplyUncertain) job.applyError = 'Photoshop 排版回执未确认，请检查原文档或已打开的长图。';
      await store(owner, job);
      return;
    }
    if (job.status === 'running' && ['semantic','layered'].includes(job.splitMode) && job.reconstruction) {
      const saved = [job.reconstruction.backgroundPath, ...job.reconstruction.objects.map(item => item.path)].filter(Boolean);
      const files = await Promise.all(saved.map(file => stat(file).catch(() => null)));
      if (files.length && files.every(file => file?.isFile() && file.size > 0)) {
        const complete = job.progress?.total > 0 && job.progress.current === job.progress.total;
        job.canApply = true;
        job.status = complete ? 'ready' : 'partial';
        job.message = complete ? '已恢复全部重构图，可以打开分层副本。' : '重构曾中断，已保存的部分可以直接打开。';
        if (!complete) job.error = '请在副本中核对遮挡区域。';
        await store(owner, job);
        return;
      }
    }
    // appliedCount is persisted only after Photoshop acknowledges an output.
    if (job.status === 'applying' && job.outputs.length > 0 &&
        (Number.isInteger(job.appliedOutputIndex) || job.appliedCount === job.outputs.length)) {
      if (job.pages) settleGroup(job);
      else {
        job.status = 'applied';
        job.canApply = false;
        job.message = '已应用到 Photoshop。';
      }
      delete job.applyError;
    } else if (group && job.status === 'applying' && job.applyingIndex === null && job.outputs.length) {
      // A null checkpoint is written only before the first paste or after an acknowledgement.
      // Older applying checkpoints lack this field and remain uncertain.
      job.status = 'partial';
      job.canApply = true;
      job.message = '应用中断，已确认 ' + (job.appliedCount || 0) + ' / ' + job.outputs.length + ' 张。可以继续应用其余图片。';
    } else {
      const hasTarget = job.action !== 'retouch' || job.snapshot?.scope === 'selection';
      const saved = job.status === 'running' && (basic.has(job.action) || group) && hasTarget && job.outputs.length;
      const files = saved ? await Promise.all(job.outputs.map(item => /^result-\d+\.(png|jpg|webp)$/.test(item.file) ?
        stat(join(jobDir(owner, job.id), item.file)).catch(() => null) : null)) : [];
      if (files.length && files.every(file => file?.isFile() && file.size > 0)) {
        const total = group ? job.progress?.total : job.requestedCount ?? 1;
        job.status = job.outputs.length === total ? 'ready' : 'partial';
        job.canApply = true;
        if (job.progress) job.progress.current = Math.max(job.progress.current, job.outputs.length);
        const count = total ? job.outputs.length + ' / ' + total : String(job.outputs.length);
        job.message = job.status === 'ready' ? '已恢复生成结果，可以在 Photoshop 中应用。' :
          '生成中断，已保留 ' + count + ' 张。' + (group ? '可将已完成的图片应用到 Photoshop。' : '可选择已有候选图回贴。');
      } else {
        job.status = job.outputs.length ? 'partial' : 'failed';
        job.canApply = false;
        job.message = '上次操作中断，任务状态需核对。';
        job.error = '已保留写入本机的结果。请检查 Photoshop 或供应商记录后再决定如何继续。';
      }
    }
    await store(owner, job);
  }

  async function load(owner) {
    if (!userJobs.has(owner)) {
      const promise = (async () => {
        const directory = userDir(owner);
        await mkdir(directory, { recursive: true });
        const files = await readdir(directory, { withFileTypes: true });
        const jobs = new Map();
        for (const entry of files) {
          if (!entry.isDirectory() || !taskId.test(entry.name)) continue;
          try {
            const job = await readStoredJob(jobDir(owner, entry.name), entry.name);
            if (!job) continue;
            if (runningStatus.has(job.status)) await recover(owner, job);
            await indexSource(owner, job);
            jobs.set(entry.name, job);
          } catch (error) {
            if (!['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
            jobs.set(entry.name, {id:entry.name, action:'damaged_history', status:'failed',
              outputs:[], canApply:false, createdAt:'',
              message:'这条任务的缓存暂时无法读取。请核对文件权限或位置，重启工作台后再试。'});
          }
        }
        return jobs;
      })();
      userJobs.set(owner, promise);
      promise.catch(() => userJobs.delete(owner));
    }
    return userJobs.get(owner);
  }

  async function find(owner, id) {
    if (!taskId.test(id)) throw new WorkbenchError(404, '任务不存在。');
    const job = (await load(owner)).get(id);
    if (!job) throw new WorkbenchError(404, '任务不存在。');
    return job;
  }

  async function getOutputFile(owner, id, index) {
    const job = await find(owner, id);
    const item = job.outputs[index];
    if (!item || !outputFilename.test(item.file)) throw new WorkbenchError(404, '结果文件不存在。');
    return { ...item, path: join(jobDir(owner, id), item.file) };
  }

  async function readReferences(owner, files) {
    let size = files.reduce((sum, file) => sum + (file.bytes?.length ?? 0), 0);
    const resolved = [];
    for (const file of files) {
      if (!file.jobId) {
        resolved.push(file);
        continue;
      }
      const output = await getOutputFile(owner, file.jobId, file.index);
      const info = await stat(output.path).catch(() => null);
      if (!info?.isFile()) throw new WorkbenchError(404, '这张历史候选图已移走，请重新选择参考图。');
      size += info.size;
      if (size > uploadsLimit) throw new WorkbenchError(400, '全部参考图合计最多 24 MiB。');
      const bytes = await readFile(output.path);
      const mime = completeImageType(bytes);
      if (!mime) throw new WorkbenchError(400, '这张历史候选图无法读取。');
      resolved.push({name:output.name, mime, bytes, ...(file.role && { role: file.role })});
    }
    return resolved;
  }

  async function output(owner, job, result, displayName) {
    const mime = completeImageType(result.bytes);
    if (!mime || extensions[mime] === undefined) throw new Error('返回图像格式无效。');
    const extension = extensions[mime];
    const name = 'result-' + (job.outputs.length + 1) + '.' + extension;
    const path = join(jobDir(owner, job.id), name);
    await writeFile(path, result.bytes, { flag: 'wx' });
    job.outputs.push({ file: name, name: displayName + '.' + extension, mime });
    await store(owner, job);
    return path;
  }

  async function capture(owner, job, scope, expectedTarget, splitMode) {
    const directory = join(jobDir(owner, job.id), 'photoshop');
    await mkdir(directory, { recursive: true });
    return photoshop.capturePhotoshop({ scope, directory, expectedTarget, major: job.targetMajor,
      ...(job.action === 'cutout' && {forCutout:true}),
      ...(job.action === 'split' && { forSplit: true, splitMode: splitMode || 'auto' }) });
  }

  async function steps(owner, job, work) {
    const errors = [];
    job.progress = { current: 0, total: work.length };
    await store(owner, job);
    for (const [index, task] of work.entries()) {
      let stop = false;
      try { await task(); }
      catch (error) {
        errors.push('第 ' + (index + 1) + ' 项：' + safeMessage(error, '执行失败。'));
        stop = error.stopSequence === true;
      }
      job.progress.current = index + 1;
      await store(owner, job);
      if (stop) break;
    }
    return errors;
  }

  async function generatePages(owner, job, image, pages, size) {
    const errors = await steps(owner, job, pages.map(({ name, ...parameters }) => async () => {
      const result = await generateImage(image, { ...parameters, size });
      try { await output(owner, job, result, name); }
      catch (error) {
        error.stopSequence = true;
        throw error;
      }
    }));
    const done = job.outputs.length;
    job.status = errors.length ? (done ? 'partial' : 'failed') : 'ready';
    const skipped = pages.length - job.progress.current;
    job.message = '已完成 ' + done + ' / ' + pages.length + ' 张。' + (skipped ? '剩余 ' + skipped + ' 项未发送。' : '');
    job.canApply = done > 0;
    if (errors.length) job.error = errors.join('；').slice(0, 1000);
  }

  async function prepareGroup(owner, job, task, files, settings) {
    let inputs = files;
    if (task.action === 'series' && job.snapshot && task.source !== 'files') {
      const bytes = await readFile(job.snapshot.inputPath);
      if (completeImageType(bytes) !== 'image/png') throw new Error('Photoshop 导出的参考图格式异常。');
      inputs = [{bytes, mime:'image/png', name:'Photoshop 当前画面'}];
    }
    const directory = jobDir(owner, job.id);
    await mkdir(directory, {recursive:true});
    job.pageInputs = await Promise.all(inputs.map(async (input, index) => {
      const file = 'input-' + (index + 1) + '.' + extensions[input.mime];
      await writeFile(join(directory,file), input.bytes);
      return {file, name:input.name, mime:input.mime, hash:createHash('sha256').update(input.bytes).digest('hex')};
    }));
    job.pages = task.action === 'batch' ? inputs.map((_, index) => ({prompt:task.prompt, inputs:[index], status:'pending'})) :
      task.prompts.map((prompt,index) => {
        const chosen = task.pageReferences?.[index];
        return {prompt:[task.prompt,prompt].filter(Boolean).join('\n'), status:'pending',
          inputs:task.pageReferences ? pageRefIndexes(chosen) : inputs.map((_, index) => index)};
      });
    job.pageProvider = {model:settings.image.model, baseUrl:settings.image.baseUrl};
    job.progress = {current:0, total:job.pages.length};
    if (task.seriesLayout) job.seriesLayout = task.seriesLayout;
    if (task.seriesLayout === 'document') {
      job.seriesTarget = await photoshop.captureSeriesDestination({major:job.targetMajor, expectedTarget:task.expectedTarget});
    }
  }

  function settleGroup(job) {
    const total = job.pages.length, count = job.outputs.length, applied = job.appliedCount ?? 0;
    const uncertain = job.seriesApplyUncertain || Number.isInteger(job.applyingIndex);
    const placed = count > 0 && applied === count;
    job.progress = {current:job.pages.filter(page => !['pending','running'].includes(page.status)).length,total};
    const pending = total - job.progress.current;
    const errors = job.pages.flatMap((page,index) => page.error ? ['第 ' + (index + 1) + ' 项：' + page.error] : []);
    if (errors.length) job.error = errors.join('；').slice(0,1000);
    job.status = uncertain ? 'partial' : placed ? 'applied' : count === total ? 'ready' : count ? 'partial' : 'failed';
    job.canApply = !uncertain && (job.seriesLayout ? count === total && !placed : count > applied);
    job.message = placed && count === total ? (job.seriesLayout ? '已按页序排版到同一 Photoshop 文档。' : '已应用到 Photoshop。') :
      '已生成 ' + count + ' / ' + total + ' 张。' + (applied ? '已确认回贴 ' + applied + ' 张。' : '') +
      (pending ? '剩余 ' + pending + ' 项未发送。' : '') +
      (job.seriesLayout && count < total ? '补齐缺页后可在同一 PSD 排版。' : '');
  }

  async function runGroup(owner, job, settings, indexes) {
    try { await runGroupPages(owner,job,settings,indexes); }
    catch {
      const pages = job.pages.map(page => page.status === 'running' ?
        {...page, status:'interrupted', error:'此项回执未保存，请核对本机结果和供应商记录。'} : page);
      const next = {...job, pages};
      settleGroup(next);
      next.error = '本机未能保存任务进度。已落盘的成功图片会在重启后登记。';
      try { await store(owner,next); }
      finally { Object.assign(job,next); }
    }
  }

  async function runGroupPages(owner, job, settings, indexes) {
    const directory = jobDir(owner,job.id);
    job.status = 'running';
    job.message = '正在生成图片。';
    const files = new Map();
    let image;
    try {
      await store(owner,job);
      image = await settingsStore.credentials(settings.image);
      const limits = selectedImageLimits(settings);
      if (limits) image = {...image,limits};
    } catch (error) {
      const next = {...job, error:safeMessage(error, '无法读取生图配置。')};
      settleGroup(next);
      try { await store(owner,next); }
      finally { Object.assign(job,next); }
      return;
    }
    delete job.error;
    for (const index of indexes) {
      const page = job.pages[index];
      if (page.output) continue;
      let result;
      let sent = false;
      try {
        const references = [];
        for (const inputIndex of page.inputs) {
          if (!files.has(inputIndex)) {
            const input = job.pageInputs[inputIndex];
            const bytes = await readFile(join(directory,input.file));
            if (completeImageType(bytes) !== input.mime || createHash('sha256').update(bytes).digest('hex') !== input.hash) {
              throw new Error('保存的参考图已改变，请使用原图新建任务。');
            }
            files.set(inputIndex, {name:input.name, mime:input.mime, bytes});
          }
          references.push(files.get(inputIndex));
        }
        page.status = 'running';
        delete page.error;
        await store(owner,job);
        sent = true;
        const request = {prompt:page.prompt, references, size:job.recipe.options.size === 'auto' ? undefined : job.recipe.options.size};
        result = image.transport?.withImageOperation ?
          await image.transport.withImageOperation(transport => generateImage({...image,transport},request)) :
          await generateImage(image,request);
      } catch (error) {
        page.status = sent && (error.unknown || error.providerResultUnknown || error.name === 'AbortError' ||
          error.name === 'TimeoutError') ? 'interrupted' : 'failed';
        page.error = safeMessage(error, '生成失败。');
        if (page.status === 'interrupted') page.error += ' 请先核对供应商记录。';
        job.progress.current = job.pages.filter(item => !['pending','running'].includes(item.status)).length;
        await store(owner,job);
        if (error.stopSequence === true) break;
        continue;
      }
      const mime = completeImageType(result?.bytes), extension = extensions[mime];
      if (!extension || result.bytes.length > uploadsLimit) {
        page.status = 'interrupted';
        page.error = '服务已返回内容，但图片无法校验。请先核对供应商记录。';
        break;
      }
      const file = 'result-' + (index + 1) + '.' + extension;
      const temporary = join(directory, file + '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temporary, result.bytes, {flag:'wx'});
        await rename(temporary, join(directory,file));
      } catch {
        page.status = 'interrupted';
        page.error = '图片已生成，但写入缓存失败。请先核对缓存和供应商记录。';
        break;
      } finally {
        await rm(temporary,{force:true}).catch(() => {});
      }
      page.status = 'ready';
      page.output = file;
      job.outputs.push({file, mime, name:pageName(job.action,index) + '.' + extension});
      job.progress.current = job.pages.filter(item => !['pending','running'].includes(item.status)).length;
      await store(owner,job);
    }
    const next = {...job};
    settleGroup(next);
    try { await store(owner, next); }
    finally { Object.assign(job, next); }
  }

  async function openSplit(job, major = job.targetMajor) {
    const mode = job.splitMode || (legacySplitHasSource(job) ? 'regions' : undefined);
    const patchCopy = mode === 'layered' && job.splitResult;
    const copy = await photoshop.splitPhotoshop({ snapshot: job.snapshot, parts: job.parts, mode,
      ...(job.reconstruction && {reconstruction:job.reconstruction}),
      ...(mode === 'layered' && {backgroundRequested:job.layerRequests?.some(layer => layer.index === -1)}),
      ...(job.layeredDirected && {directed:true}),
      ...(patchCopy && {copy:patchCopy}),
      ...(major !== undefined && { major }) });
    if (mode) { job.splitMode = mode; job.splitResult = copy; }
    if (!mode) return '已应用到 Photoshop。';
    if (copy?.upgradedMovable) return '已在分层副本中整理旧版拆层。可整体移动物件，背景已锁定。沿用已有图层和位置，本次没有调用模型。';
    if (mode === 'native') return '已打开分层副本，保留原有图层，本次没有调用模型。如需重新识别，拆分范围可选「仅拆当前图层」或「按可见画面重拆」。';
    if (mode === 'layered') return (patchCopy ? '已补入原分层副本。' : '已打开分层副本。')+
      '背景 '+copy.backgroundCount+' 层、透明元素 '+copy.imageCount+' 层、可编辑文字 '+copy.editableTextCount+' 层。';
    if (mode !== 'semantic') return '已打开分层副本。' +
      (mode === 'regions' && copy?.layerIds ? '已分出 ' + copy.layerIds.length + ' 个区域，其余原图像素在底层。' : '');
    const count = copy.layerIds.length;
    const repairs = copy.reconstructedObjectCount ?? job.reconstruction?.objects.length ?? 0;
    if (Array.isArray(copy.names)) job.text = copy.names.join('\n');
    return '已在分层副本中建立 ' + count + ' 个可独立移动的前景。' +
      (copy.attachedCount ? '其中 ' + copy.attachedCount + ' 个附属元素随主体移动，双击主体的智能对象缩略图可单独编辑。' : '') +
      (job.reconstruction?.backgroundPath ? '背景已单独锁定。' : '') +
      (repairs ? '已补全 ' + repairs + ' 个物件被遮挡的部分。' : '') +
      (copy.skippedLinework?.length ? '生成结果没有可分离的笔画，' + copy.skippedLinework.join('、') + '保留原图可见部分。' : '') +
      (copy.editableTextCount ? '文字组中可切换原字形与可修改文字。' : '') +
      ((copy.elementCount ?? count) < job.parts.length ? '轮廓不清或被覆盖的元素留在底层。' : '');
  }

  async function autoOpenSplit(owner, job) {
    job.status = 'applying';
    job.canApply = false;
    job.message = job.splitMode === 'layered' && job.splitResult ? '正在向原分层副本补入图层。' : '正在 Photoshop 中建立分层副本。';
    await store(owner, job);
    try {
      job.message = await openSplit(job);
      job.status = job.splitMode === 'layered' ? layeredAppliedStatus(job) : 'applied';
    } catch (error) {
      if (job.splitMode !== 'layered' && (error.unknown || !error.safeToRetry &&
          !['photoshop_not_running', 'photoshop_ambiguous', 'photoshop_com_unavailable'].includes(error.code))) throw error;
      if (job.splitMode === 'layered' && error.unknown) job.layerPlacementUncertain = true;
      job.status = job.splitResult || error.unknown ? 'partial' : 'ready';
      job.canApply = !error.unknown;
      job.applyError = safeMessage(error, '无法打开分层副本。');
      job.message = error.unknown ? 'Photoshop 补层回执未确认，请检查副本。' : '分层素材已保存，可以检查 Photoshop 后继续回贴。';
    }
  }

  async function run(owner, job, task, settings) {
    const key = jobKey(owner, job.id);
    const files = uploads.get(key) ?? [];
    uploads.delete(key);
    job.status = 'running';
    job.message = '正在处理。';
    await store(owner, job);
    try {
      const action = task.action;
      if (action === 'cutout') {
        const cutout=await photoshop.cutoutPhotoshop({ snapshot: job.snapshot, major: job.targetMajor });
        if (cutout?.items) {
          job.cutoutResults={documentId:cutout.documentId,items:cutout.items};
          job.text=cutout.items.map(item=>item.name+' · '+(item.error || '已建立可编辑蒙版')).join('\n');
          job.message='多图层抠图完成 '+cutout.successful+' / '+cutout.items.length+' 层。';
          job.status=cutout.successful===cutout.items.length?'applied':cutout.successful?'partial':'failed';
          return;
        }
        job.message = '已在 Photoshop 建立抠图蒙版。';
        job.status = 'applied';
        return;
      }
      if (action === 'split' && job.snapshot.nativeSplit && task.splitMode !== 'regions') {
        const native = job.snapshot.nativeSplit;
        job.splitMode = 'native';
        job.status = 'ready';
        job.canApply = true;
        job.text = native.names.join('\n');
        job.message = '原稿已有 ' + native.visibleCount + ' 个可见内容图层。可打开保留原生结构的分层副本。';
        if (['semantic','layered'].includes(task.splitMode)) await autoOpenSplit(owner, job);
        return;
      }
      if (action === 'split' && !job.layerRequests && !(settings.vision?.secret && settings.vision.model && settings.vision.baseUrl)) {
        throw new Error('这是合并画面，拆分需要识别图中元素。请在 API 配置中保存可识图的文本模型和 Key。');
      }
      const reconstruct = action === 'split' && ['semantic','layered'].includes(task.splitMode);
      if (reconstruct && !(settings.image?.secret && settings.image.model && settings.image.baseUrl)) {
        throw new Error('合并图拆层需要生图模型补全遮挡区域。请在 API 配置中保存支持图像编辑的模型和 Key。');
      }
      const needsImage = action !== 'prompt' && (action !== 'split' || reconstruct);
      const credentials = needsImage ? await settingsStore.credentials(settings.image) : null;
      const limits = credentials && selectedImageLimits(settings);
      const image = limits ? {...credentials,limits} : credentials;
      const vision = action === 'prompt' || action === 'split' && !job.layerRequests ? await settingsStore.credentials(settings.vision) : null;
      let ref = null;
      if (job.snapshot) {
        const bytes = await readFile(job.snapshot.inputPath);
        if (completeImageType(bytes) !== 'image/png') throw new Error('Photoshop 导出的参考图格式异常。');
        ref = { bytes, mime: 'image/png', name: 'photoshop-source.png' };
      }
      const refs = action === 'retouch' || (action === 'reference' && ref) ? [ref, ...files] :
        task.source === 'files' ? files : (ref ? [ref] : []);
      if (action === 'prompt') {
        if (task.promptMode === 'series') {
          job.seriesPrompt = await organizeSeriesPrompts(askVision, vision, task.prompt, task.prompts,
            { revision: task.promptRevision, references: refs });
          job.message = '已整理共用提示词和 ' + job.seriesPrompt.pages.length + ' 张套系提示词。';
          job.status = 'ready';
          return;
        }
        job.text = task.promptRevision || refs.length > 1 || refs[0]?.role
          ? await reviseImagePrompt(askVision, vision, task.prompt, task.promptRevision, refs)
          : await organizeImagePrompt(askVision, vision, task.prompt, refs[0] ?? null);
        job.message = '提示词已生成。';
        job.status = 'ready';
        return;
      }
      if (action === 'split' && task.splitMode==='layered') {
        const provider=settings.providers?.find(item=>item.id===settings.image.providerId);
        const caps=provider?.models?.find(model=>model.id===settings.image.model)?.limits;
        if (caps?.edit === false || caps?.maxRefs === 0) {
          throw new Error('模型目录声明当前生图模型无法执行带参考图的编辑。请更换支持该能力的模型。');
        }
        if (task.size && caps?.sizes?.length && !caps.sizes.includes(task.size)) {
          throw new Error('模型目录未声明支持 '+task.size+'。请选择自动画幅或目录内的尺寸。');
        }
        if (job.snapshot.pixelHash && photoshopPixelHash(ref.bytes)!==job.snapshot.pixelHash) {
          throw new Error('拆分时保存的参考图已改变。请从原图重新发起拆分。');
        }
        if (!job.layerRequests) {
          job.message=task.layeredSelection ? '正在识别指定物件和叠放顺序。' : '正在联合分析背景、图像元素、逐行文字和叠放顺序。';
          await store(owner,job);
          const plan=await analyzeLayers(askVision,vision,ref,{selection:task.layeredSelection,background:task.layeredBackground});
          job.parts=plan.parts;
          job.splitMode='layered';
          if (plan.directed) job.layeredDirected=true;
          job.layerRequests=layerRequests(plan,ref.bytes.readUInt32BE(16),ref.bytes.readUInt32BE(20),task.size);
          job.layerItems=layerItems(job.layerRequests);
          job.reconstruction={objects:[]};
          job.layerProvider={model:settings.image.model,baseUrl:settings.image.baseUrl};
          job.progress={current:0,total:job.layerRequests.length};
          job.text=plan.parts.map(part=>(part.kind==='text'?'文字 · ':'图像 · ')+part.name).join('\n');
          await store(owner,job);
        }
        let canPlace=true;
        try {
          if (caps?.transparent === false && job.layerRequests.some(layer=>layer.index>=0)) {
            canPlace=false;
            throw new Error('模型目录声明当前生图模型无法输出透明图像。请更换支持该能力的模型后重新拆分。');
          }
          if (task.retryLayerIndices && job.splitResult) {
            canPlace=false;
            await photoshop.verifyLayeredCopy({snapshot:job.snapshot,copy:job.splitResult,major:job.targetMajor});
            canPlace=true;
          }
          await generateLayers({requests:job.layerRequests,source:ref,image,generateImage,directory:jobDir(owner,job.id),
            indices:task.retryLayerIndices,reconstruction:job.reconstruction,previous:job.layerItems,
            progress:async (saved,current,total,message,items)=>{
              job.reconstruction=saved; job.progress={current,total}; job.message=message;
              job.layerItems=items.map(item => item.error ? {...item,error:safeMessage({message:item.error},'生成失败。')} : item);
              await store(owner,job);
            }});
        } catch(error) {
          job.canApply=hasUnplacedLayer(job);
          job.status=job.canApply || job.splitResult ? 'partial':'failed';
          job.error=safeMessage(error,'生成分层素材失败。');
          job.message='已保留拆分方案和成功素材。';
        }
        const complete=layeredAppliedStatus(job) === 'applied';
        if (canPlace && hasUnplacedLayer(job) && ((complete && !job.error) || job.splitResult)) {
          await autoOpenSplit(owner,job);
        } else if (!job.error) {
          job.canApply=hasUnplacedLayer(job);
          job.status=complete ? 'ready' : 'partial';
          job.message='已保存已生成的分层素材。';
        }
        return;
      }
      if (action === 'split') {
        const semantic = task.splitMode === 'semantic';
        job.message = '视觉模型正在识别物件、文字和前后遮挡关系。';
        await store(owner, job);
        const answer = await askVision(vision, {
          system: semantic ? splitPlannerInstructions :
            '你是 PSD 分层分析器。定位可见前景物件、图形和文字，按从底到顶排序。背景由程序保留，不要列出整张图。' +
            '仅返回 {"parts":[{"kind":"image 或 text","name":"图层名","box":[左,上,宽,高],"polygon":[[x,y],...]}]}。' +
            '所有坐标都是相对整张画布的 0–1 数字，左上角为原点。尽量沿物件可见外轮廓给出 3–32 个有序多边形顶点。' +
            '文字按标题或文本块分区，小字不要逐字拆。无法给出轮廓时仅填写紧贴内容的 box。不要猜测遮挡部分。',
          prompt: semantic ? '请识别这张原稿，按视觉层级给出可独立编辑的图层方案，数量由画面决定，最多 24 个。' :
            '最多 ' + task.maxParts + ' 个区域，优先保留用户指定的主体和文字。' + task.prompt,
          reference: ref,
          json: true
        });
        const plan = parseSplitPlan(answer, task.maxParts, semantic);
        job.parts = plan.parts;
        job.splitMode = semantic ? 'semantic' : 'regions';
        job.text = job.parts.map(part => (part.kind === 'text' ? '文字 · ' : '图像 · ') + part.name).join('\n');
        if (semantic) {
          const masks = await photoshop.prepareSplitReconstruction({snapshot:job.snapshot, parts:job.parts});
          try {
            job.reconstruction = await reconstructSplit({source:ref, parts:job.parts, background:plan.background, masks,
              image, generateImage, directory:jobDir(owner, job.id),
              progress:async (saved, current, total, message) => {
                job.reconstruction = saved;
                job.progress = {current, total};
                job.message = message;
                await store(owner, job);
              }});
          } catch (error) {
            if (!job.reconstruction?.backgroundPath && !job.reconstruction?.objects.length) throw error;
            job.status = 'partial';
            job.canApply = true;
            job.error = safeMessage(error, '未完成全部遮挡区域的重构。');
            job.message = '已保存部分重构图。可打开副本，尚未补全的物件保留可见像素。';
            return;
          }
        }
        job.canApply = true;
        job.status = 'ready';
        job.message = '已定位 ' + job.parts.length + ' 个区域。应用后将原图像素按原位分到新文档，保留剩余底层。';
        if (semantic) await autoOpenSplit(owner, job);
        return;
      }
      let mask = null;
      if (action === 'retouch') {
        if (!job.snapshot?.maskPath) throw new Error('缺少 Photoshop 选区蒙版，请重新取图。');
        mask = selectionEditMask(await readFile(job.snapshot.maskPath), job.snapshot.bounds);
      }
      const parameters = { prompt: task.prompt, references: refs, mask };
      if (task.count > 1) {
        const pages = Array.from({ length: task.count }, (_, i) => ({ ...parameters, name: '候选图 ' + (i + 1) }));
        await generatePages(owner, job, image, pages, task.size);
        return;
      }
      const result = await generateImage(image, { ...parameters, size: task.size });
      await output(owner, job, result, '生成结果');
      job.canApply = true;
      job.status = 'ready';
      job.message = '图像已生成，可以在 Photoshop 中应用。';
    } catch (error) {
      job.status = job.outputs.length ? 'partial' : 'failed';
      job.error = safeMessage(error, '任务失败，请检查模型和 Photoshop 配置。');
      job.message = error.unknown ? 'Photoshop 结果未知，请检查画布。' : '任务未完成。';
      job.canApply = false;
    } finally {
      const settledStatus = job.status, settledCanApply = job.canApply;
      const snapshot = { ...job };
      if (!runningStatus.has(settledStatus)) {
        job.status = 'running';
        job.canApply = false;
      }
      try { await store(owner, snapshot); }
      finally { job.status = settledStatus; job.canApply = settledCanApply; }
    }
  }

  return {
    async saveAgentComposite(owner, {major, target}) {
      const jobs = await load(owner);
      const id = randomUUID();
      const directory = jobDir(owner, id);
      await mkdir(directory, {recursive:true});
      try {
        const snapshot = await photoshop.capturePhotoshop({major, directory, scope:'document', target});
        if (snapshot.documentId !== target.documentId || snapshot.historyId !== target.historyId ||
            snapshot.pid !== target.pid || snapshot.processStart !== target.processStart) {
          throw new WorkbenchError(409, '画布已切换，未保存本轮合成图。');
        }
        await rename(snapshot.inputPath, join(directory, 'result-1.png'));
        const job = {id, action:'design', status:'ready', createdAt:new Date().toISOString(),
          targetMajor:major, message:'已保存当前 Photoshop 画布的完整合成图。', canApply:false,
          outputs:[{file:'result-1.png', name:'设计成品.png', mime:'image/png'}]};
        await store(owner, job);
        jobs.set(id, job);
        return view(job);
      } catch (error) {
        await rm(directory, {recursive:true, force:true});
        throw error;
      }
    },
    async get(owner, id) {
      return view(await find(owner, id));
    },
    async storagePath(owner, id) {
      const job = await find(owner, id);
      return resolve(jobDir(owner, job.id));
    },
    async list(owner) {
      return [...(await load(owner)).values()].sort((a, b) =>
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))).slice(0, 48).map(view);
    },
    async enqueue(owner, body, settings, options) {
      const { files, ...task } = describeTask(body, settings, options);
      const jobs = await load(owner);
      const id = task.requestId || randomUUID();
      const key = jobKey(owner, id);
      const requestHash = createHash('sha256').update(JSON.stringify({ ...task,
        files: files.map(file => file.jobId ? {jobId:file.jobId, index:file.index, ...(file.role && { role:file.role })} :
          [file.name, createHash('sha256').update(file.bytes).digest('hex'), ...(file.role ? [file.role] : [])]) })).digest('hex');
      if (jobs.has(id)) {
        const existing = jobs.get(id);
        if (existing.action === 'damaged_history') {
          throw new WorkbenchError(409, '原提交的历史记录已损坏。请先核对已有结果和供应商记录，再决定是否发起新任务。');
        }
        if (existing.requestHash && existing.requestHash !== requestHash) {
          throw new WorkbenchError(409, '相同提交编号对应不同内容，请作为新任务提交。');
        }
        await accepting.get(key);
        return view(existing);
      }
      if ([...jobs.values()].filter((job) => runningStatus.has(job.status)).length >= 4 || uploads.size >= 8) {
        throw new WorkbenchError(409, '队列已有正在处理的任务，请等一项完成。');
      }
      const job = { id, requestHash, action: task.action, status: 'queued', createdAt: new Date().toISOString(),
        message: '任务已排队。', outputs: [], canApply: false };
      if (basic.has(task.action) || task.action === 'series' || task.action === 'batch') {
        job.recipe = { action:task.action, prompt:task.prompt,
          options:{count:task.count ?? 1, size:task.size ?? 'auto'},
          referenceCount: task.action === 'reference' && ['document','layer'].includes(task.source) ? files.length + 1 :
            files.length || (task.action !== 'retouch' && ['document','layer'].includes(task.source) ? 1 : 0),
          ...(task.action === 'series' && {prompts:task.prompts}),
          ...(task.seriesLayout && {seriesLayout:task.seriesLayout}),
          ...(task.pageReferences && {pageReferences:task.pageReferences}) };
      }
      if (task.count) job.requestedCount = task.count;
      if (task.expectedTarget?.pid) job.targetPid = task.expectedTarget.pid;
      if (task.expectedTarget?.processStart) job.targetProcessStart = task.expectedTarget.processStart;
      if (task.hostMajor) job.targetMajor = task.hostMajor;
      jobs.set(id, job);
      uploads.set(key, files);
      const scope = task.action === 'retouch' ? 'selection' : task.action === 'cutout' ? 'layer' :
        ['layer', 'document'].includes(task.source) ? task.source : null;
      const accepted = (async () => {
        try {
          if (files.some(file => file.jobId)) uploads.set(key, await readReferences(owner, files));
          if (scope) job.snapshot = await capture(owner, job, scope, task.expectedTarget,
            task.rebuildFromPixels ? 'rebuild' : task.splitMode);
          if (groupedAction(task.action)) {
            await prepareGroup(owner, job, task, uploads.get(key), settings);
          }
          await indexSource(owner, job);
          await store(owner, job);
        } catch (error) {
          jobs.delete(id);
          uploads.delete(key);
          if (error instanceof WorkbenchError) throw error;
          throw new WorkbenchError(409, safeMessage(error, '无法保存任务或读取当前 Photoshop 文档。'));
        }
      })();
      accepting.set(key, accepted);
      try {
        await accepted;
      } finally {
        accepting.delete(key);
      }
      if (job.pages) {
        uploads.delete(key);
        queue = queue.then(() => runGroup(owner,job,settings,job.pages.map((_, index) => index))).catch(() => {});
      } else {
        queue = queue.then(() => run(owner, job, task, settings)).catch(() => {});
      }
      return view(job);
    },
    getOutputFile,
    async retryPage(owner,id,settings,{index,requestId,acceptUncertain = false,accessOptions} = {}) {
      if (!Number.isInteger(index) || typeof requestId !== 'string' || !taskId.test(requestId) || typeof acceptUncertain !== 'boolean') {
        throw new WorkbenchError(400,'请选择要补做的一项并提供有效的提交编号。');
      }
      const jobs = await load(owner);
      const job = await find(owner,id), page = job.pages?.[index];
      if (!page) throw new WorkbenchError(404,'这项历史任务没有可补做的单项记录。');
      const retryKey = jobKey(owner,id) + ':page:' + requestId;
      const previous = job.pageRetries?.[requestId];
      if (previous !== undefined) {
        if (previous !== index) throw new WorkbenchError(409,'相同提交编号对应另一项补做。');
        await accepting.get(retryKey);
        return view(job);
      }
      if (runningStatus.has(job.status) || !['pending','failed','interrupted'].includes(page.status)) {
        throw new WorkbenchError(409,'此页已经生成，或任务正在运行。');
      }
      if ([...jobs.values()].filter(other => runningStatus.has(other.status)).length >= 4) {
        throw new WorkbenchError(409,'队列已有正在处理的任务，请等一项完成。');
      }
      if (page.status === 'interrupted' && acceptUncertain !== true) {
        throw new WorkbenchError(409,'请先核对供应商记录，再确认是否补做此项。');
      }
      requireAccess(job.action,settings,accessOptions);
      if (settings.image.model !== job.pageProvider?.model || settings.image.baseUrl !== job.pageProvider?.baseUrl) {
        throw new WorkbenchError(409,'请切回任务原来的生图平台和模型后补做。');
      }
      checkGroupPageLimits(settings,[page.inputs.length],job.recipe.options.size,index);
      const prior = {status:job.status, canApply:job.canApply, message:job.message};
      job.pageRetries ||= {};
      job.pageRetries[requestId] = index;
      job.status = 'queued'; job.canApply = false; job.message = '第 ' + (index + 1) + ' 项补做已排队。';
      const accepted = store(owner,job);
      accepting.set(retryKey,accepted);
      try { await accepted; }
      catch (error) { Object.assign(job,prior); delete job.pageRetries[requestId]; throw error; }
      finally { accepting.delete(retryKey); }
      queue = queue.then(() => runGroup(owner,job,settings,[index])).catch(() => {});
      return view(job);
    },
    async retryLayers(owner,id,settings,major,index) {
      const job=await find(owner,id);
      if (job.splitResult && !job.splitResult.slots) throw new WorkbenchError(409,'旧分层副本没有记录原组位置。已有素材可在缓存中查看。');
      const choices = job.layerRequests ? viewedLayers(job).filter(layer => layer.canRetry).map(layer => layer.index) : [];
      if (!choices.length) throw new WorkbenchError(409,'没有可补做的分层任务。');
      if (index !== undefined && (!Number.isSafeInteger(index) || !choices.includes(index))) {
        throw new WorkbenchError(400,'请选择当前任务未完成的图层。');
      }
      if (major && job.targetMajor && major!==job.targetMajor) throw new WorkbenchError(409,'请回到原 Photoshop 版本补做。');
      if (!settings.image?.secret || settings.image.baseUrl!==job.layerProvider?.baseUrl || settings.image.model!==job.layerProvider.model)
        throw new WorkbenchError(409,'请切回此任务原来的生图平台和模型后补做。');
      const prior={status:job.status,canApply:job.canApply,error:job.error,applyError:job.applyError};
      job.status='queued'; job.canApply=false; delete job.error; delete job.applyError;
      try { await store(owner,job); }
      catch (error) { Object.assign(job,prior); throw error; }
      const retryLayerIndices=index === undefined ? choices : [index];
      queue=queue.then(()=>run(owner,job,{action:'split',splitMode:'layered',retryLayerIndices},settings)).catch(()=>{});
      return view(job);
    },
    async getLayer(owner,id,index) {
      const job=await find(owner,id);
      const saved=index === -1 ? job.reconstruction?.backgroundPath : job.reconstruction?.objects?.find(item=>item.index===index)?.path;
      const file=typeof saved === 'string' && basename(saved);
      const stem='layered-'+(index === -1 ? 'background' : index);
      if (!file || !Object.values(extensions).some(ext=>file===stem+'.'+ext)) {
        throw new WorkbenchError(404,'此任务没有保存这张分层素材。');
      }
      const bytes=await readFile(join(jobDir(owner,id),file)).catch(error=>{
        if (error.code!=='ENOENT') throw error;
      });
      const mime=completeImageType(bytes);
      if (!mime) throw new WorkbenchError(404,'此任务没有保存完整的分层素材。');
      return {bytes,mime};
    },
    async getRecipe(owner, id) {
      const job = await find(owner, id);
      if (!job.recipe) throw new WorkbenchError(404, '这项历史任务没有保存可复用的参数。');
      return job.recipe;
    },
    async getSourcePreview(owner, id) {
      const job = await find(owner, id);
      const file = sourcePreviews.get(job);
      if (file && job.outputs.length) {
        try {
          const bytes = await readFile(file);
          if (completeImageType(bytes) === 'image/png') return bytes;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        sourcePreviews.delete(job);
      }
      throw new WorkbenchError(404, '此任务的原选区预览不可用。');
    },
    async getOutput(owner, id, index) {
      const file = await getOutputFile(owner, id, index);
      return { ...file, bytes: await readFile(file.path) };
    },
    async apply(owner, id, settings, { localResultOnly = false, outputIndex, opacity, major, target, onPlacement, seriesDestination } = {}) {
      const job = await find(owner, id);
      const originalMajor = job.targetMajor ?? job.snapshot?.major;
      if (major !== undefined && originalMajor !== undefined && major !== originalMajor) {
        throw new WorkbenchError(409, '请在 Photoshop ' + originalMajor + '.x 的面板中回贴这项任务。');
      }
      const targetMajor = major ?? originalMajor;
      const candidate = basic.has(job.action);
      if (seriesDestination !== undefined && (seriesDestination !== 'new' || job.seriesLayout !== 'document')) {
        throw new WorkbenchError(400, '只有排到原文档的套系可以改为新建长图。');
      }
      if (opacity !== undefined && (job.action !== 'retouch' || job.snapshot?.scope !== 'selection' ||
          !Number.isInteger(opacity) || opacity < 1 || opacity > 100)) {
        throw new WorkbenchError(400, '选区重绘的回贴强度应为 1 至 100 的整数。');
      }
      if (job.status === 'applied' && opacity !== undefined && opacity !== (job.appliedOpacity ?? 100)) {
        throw new WorkbenchError(409, '此候选已经回贴，可以在 Photoshop 图层面板里调整不透明度。');
      }
      if (outputIndex !== undefined && (!candidate || !Number.isInteger(outputIndex) ||
          outputIndex < 0 || outputIndex >= job.outputs.length)) {
        throw new WorkbenchError(400, '请选择此任务已生成的候选图。');
      }
      if (job.status === 'applied' && outputIndex !== undefined && outputIndex !== (job.appliedOutputIndex ?? 0)) {
        throw new WorkbenchError(409, '此任务已有一张候选图回贴到 Photoshop。其他候选图仍可保存。');
      }
      if (job.status === 'applied') return view(job);
      if (!localResultOnly) requireAccess(job.action, settings);
      const key = jobKey(owner, id);
      if (!job.canApply || applying.has(key) || !['ready', 'partial'].includes(job.status)) {
        throw new WorkbenchError(409, '当前任务不能应用，或正在应用。');
      }
      applying.add(key);
      const previousStatus = job.status;
      job.status = 'applying';
      job.canApply = false;
      if (candidate) job.applyingIndex = outputIndex ?? 0;
      else if (job.action !== 'split') job.applyingIndex = null;
      job.message = '正在应用到 Photoshop。';
      try {
        await store(owner, job);
        if (job.action === 'split') {
          job.message = await openSplit(job, targetMajor);
        } else if (job.seriesLayout) {
          const directory = jobDir(owner,job.id);
          const pages = job.pages.map((page,index) => ({imagePath:join(directory,page.output), name:pageName(job.action,index)}));
          job.seriesApplyStarted = true;
          await store(owner,job);
          job.seriesPlacement = await photoshop.placeSeriesPhotoshop({major:targetMajor, pages,
            destination:seriesDestination === 'new' || job.seriesLayout === 'new' ? null : job.seriesTarget});
          job.appliedCount = pages.length;
          delete job.seriesApplyStarted;
          await store(owner,job);
        } else {
          const start = candidate ? job.applyingIndex : job.appliedCount ?? 0;
          const end = candidate ? start + 1 : job.outputs.length;
          for (let index = start; index < end; index++) {
            const result = job.outputs[index];
            if (!candidate) {
              job.applyingIndex = index;
              await store(owner, job);
            }
            const placement = await photoshop.applyPhotoshop({
              snapshot: candidate ? job.snapshot ?? null : null,
              expectedPid: job.snapshot?.pid ?? job.targetPid,
              processStart: job.snapshot?.processStart ?? job.targetProcessStart,
              major: targetMajor,
              ...(target && {target}),
              ...(opacity !== undefined && {opacity}),
              imagePath: join(jobDir(owner, job.id), result.file),
              name: '图像工作台 · ' + result.name
            });
            if (onPlacement) onPlacement(placement);
            if (candidate) job.appliedOutputIndex = index;
            else job.applyingIndex = null;
            if (opacity !== undefined) job.appliedOpacity = opacity;
            job.appliedCount = candidate ? 1 : index + 1;
            await store(owner, job);
          }
        }
        job.status = job.splitMode === 'layered' ? layeredAppliedStatus(job) : 'applied';
        if (job.pages) settleGroup(job);
        else if (job.action !== 'split') job.message = job.appliedOpacity < 100 ?
          '已按 ' + job.appliedOpacity + '% 强度回贴，可在 Photoshop 图层面板继续调整。' : '已应用到 Photoshop。';
        delete job.applyError;
      } catch (error) {
        job.canApply = !error.unknown && (error.safeToRetry === true || ['photoshop_not_running',
          'photoshop_ambiguous', 'photoshop_version', 'photoshop_com_unavailable'].includes(error.code));
        if (job.splitMode === 'layered') {
          job.layerPlacementUncertain=Boolean(error.unknown);
          job.canApply=!error.unknown;
        }
        if (job.seriesLayout) {
          job.seriesApplyUncertain = !job.canApply;
          if (job.canApply) delete job.seriesApplyStarted;
        }
        if (job.canApply) delete job.applyingIndex;
        job.status = job.canApply && !job.appliedCount ? previousStatus : 'partial';
        job.applyError = safeMessage(error, '应用失败，结果文件已保留。');
        job.message = job.canApply ? '已保留生成结果，可按错误提示处理后继续回贴。' :
          'Photoshop 应用未全部确认。请查看当前文档，结果可独立保存。';
      } finally {
        const settledStatus = job.status, settledCanApply = job.canApply;
        const snapshot = { ...job };
        if (!runningStatus.has(settledStatus)) {
          job.status = 'applying';
          job.canApply = false;
        }
        try { await store(owner, snapshot); }
        finally {
          job.status = settledStatus;
          job.canApply = settledCanApply;
          applying.delete(key);
        }
      }
      return view(job);
    }
  };
}

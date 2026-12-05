import { randomUUID } from 'node:crypto';
import { savePhotoshopExport } from './photoshop-export.mjs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentTools, validateAgentInspection, validateAgentStep } from './ps-agent-tools.mjs';
import { layoutTool, layoutSteps } from './layout-tool.mjs';
import { readOnlyTools } from './design-routing.mjs';
import { WorkbenchError } from './service-utils.mjs';
import { openBundledPhotoshopMcp } from './embedded/server.mjs';
import { bundledPhotoshopMcpAvailable } from './embedded/catalog.mjs';

const imageDescriptions = {
  generate_image: '创作并在新文档中打开完整设计。本轮如有上传的参考图，会用它图生图（如保留商品或人物）；没有附件则文生图。结果保存到工作台。',
  edit_canvas_image: '按用户的图生图要求将当前可见画布发送给生图模型，结果回贴为同一文档的新图层。',
  retouch_selection: '将当前选区发送给生图模型，执行局部重绘并以原选区蒙版回贴。需要先有选区。'
};
const imageTools = Object.entries(imageDescriptions).map(([name, description]) => ({
  name, description, inputSchema: { type:'object', properties: {
    prompt:{ type:'string', minLength:1, maxLength:6000, description:'给生图模型的完整画面或修图要求' },
    ...(name === 'generate_image' && { size: {type:'string', description:'可选，auto 或宽x高，如 1024x1536'} })
  }, required:['prompt'], additionalProperties:false }
}));

function assertTarget(before, after, checkEdits = true) {
  if (before && (!after || before.major !== after.major || before.pid !== after.pid || before.processStart !== after.processStart ||
      before.documentId !== after.documentId || checkEdits &&
      (before.historyId !== after.historyId || before.activeLayerId !== after.activeLayerId))) {
    throw new WorkbenchError(409, 'Photoshop 的目标画布或图层已变更。请检查当前画面，在目标文档中重新发送指令。');
  }
}

function receipt(state) {
  const {preview, ...summary} = state;
  return {
    content: [{type:'text', text:JSON.stringify(summary)}, ...(preview ? [{type:'image', ...preview}] : [])],
    structuredContent: summary
  };
}

export function agentTarget({major, pid, processStart, documentId, historyId, activeLayerId}) {
  return {major, pid, processStart, documentId, historyId, activeLayerId};
}

// One session owns one host target. A read, a model reply or a reconnect must never retarget an edit.
export function createAgentSession({major, initial, includePreview, useExternal = bundledPhotoshopMcpAvailable(major), photoshop, jobs, owner,
  imageEnabled, imageProfile, referenceFile, exportFolder, signal, intent = 'execute'}) {
  if (!['execute','advise'].includes(intent)) throw new WorkbenchError(400, '设计模式无效。');
  let target = agentTarget(initial), firstRead = initial, enhanced;
  let documentName = typeof initial.name === 'string' ? initial.name : '';
  let imageCount = 0;
  let needsComposite = false;
  let uncertain = false;
  const knownLayers = new Set();
  if (Number.isInteger(initial.activeLayerId)) knownLayers.add(initial.activeLayerId);
  const nativeNames = new Set(agentTools.map(tool => tool.name));
  function remember(state) {
    if (state.documentId !== target.documentId) {
      knownLayers.clear();
      documentName = '';
    }
    if (typeof state.name === 'string') documentName = state.name;
    if (Number.isInteger(state.activeLayerId)) knownLayers.add(state.activeLayerId);
    for (const layer of state.layers || []) {
      if (Number.isInteger(layer.id)) knownLayers.add(layer.id);
    }
    for (const step of state.steps || []) {
      for (const field of ['layerId','sourceLayerId','lowLayerId','highLayerId','groupId']) {
        if (Number.isInteger(step[field])) knownLayers.add(step[field]);
      }
      if (Array.isArray(step.layerIds)) {
        for (const id of step.layerIds) if (Number.isInteger(id)) knownLayers.add(id);
      }
    }
    target = agentTarget(state);
  }
  function checkLayers(args) {
    const ids = [args?.layerId, args?.layer_id, args?.referenceLayerId, args?.targetLayerId,
      ...(Array.isArray(args?.layerIds) ? args.layerIds : [])];
    if (ids.some(id => Number.isInteger(id) && !knownLayers.has(id))) {
      throw new WorkbenchError(409, '尚未读到要修改的图层 ID。请先用 inspect_document 分页查找目标图层。');
    }
  }
  const inspect = (preview = false) => photoshop.inspectAgentDocument({major, includePreview:preview});
  async function current(preview = false, page = {}) {
    const actual = await photoshop.inspectAgentDocument({major, target, includePreview:preview, ...page});
    assertTarget(target, actual);
    return actual;
  }
  async function disconnect() {
    const previous = enhanced;
    enhanced = undefined;
    await previous?.close();
  }
  async function capabilities() {
    signal.throwIfAborted();
    if (intent === 'advise') return {tools:agentTools.filter(tool => readOnlyTools.has(tool.name))};
    if (useExternal && target.documentId !== null && !enhanced) {
      enhanced = await openBundledPhotoshopMcp({major, target, currentTarget:() => target, photoshop, signal});
    }
    return { tools: [...agentTools, layoutTool, ...(imageEnabled ? imageTools : []), ...(enhanced?.tools || [])] };
  }
  async function imageEdit(name, args) {
    const generate = name === 'generate_image';
    if (!args || Object.keys(args).some(k => k !== 'prompt' && !(generate && k === 'size')) ||
        typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 6000) {
      throw new WorkbenchError(400, '生图操作的参数无效。');
    }
    const state = await current();
    if (!generate && state.documentId === null) throw new WorkbenchError(409, '请先打开要修图的画布。');
    if (++imageCount > 3) throw new WorkbenchError(409, '本轮已提交三次图像请求，可在结果页查看。');
    const requestId = randomUUID();
    const profile = await imageProfile(requestId);
    signal.throwIfAborted();
    let job = await jobs.enqueue(owner, {
      action:generate ? (referenceFile ? 'reference' : 'generate') : name === 'edit_canvas_image' ? 'reference' : 'retouch',
      ...(generate && referenceFile && {source:'files'}),
      ...(referenceFile && {files:[{name:referenceFile.name, mime:referenceFile.mime, data:referenceFile.bytes.toString('base64')}]}),
      ...(name === 'edit_canvas_image' && {source:'document'}), prompt:args.prompt, hostMajor:major, requestId,
      options:{size:args.size ?? 'auto'},
      ...(!generate && {expectedTarget:{documentId:state.documentId, layerId:state.activeLayerId,
        pid:state.pid, processStart:state.processStart, historyId:state.historyId}})
    }, profile, {panelWorkflows:true});
    const jobId = job.id;
    try {
      while (['queued','running'].includes(job.status)) {
        await delay(350, undefined, {signal});
        job = await jobs.get(owner, jobId);
      }
      if (!job.canApply) throw new Error(job.error || job.message || '生成未完成。');
      await current();
      signal.throwIfAborted();
      let placed;
      job = await jobs.apply(owner, jobId, profile, {major, target, localResultOnly:true, outputIndex:0,
        onPlacement(value) { placed = value; }});
      if (job.status !== 'applied') throw new Error(job.error || job.message);
      const documentId = placed?.document?.id ?? placed?.documentId;
      const actual = placed?.historyId !== undefined ?
        await photoshop.inspectAgentDocument({major, target:agentTarget(placed), includePreview:Boolean(includePreview)}) :
        await inspect(Boolean(includePreview));
      if (!Number.isInteger(documentId) || actual.documentId !== documentId ||
          actual.pid !== state.pid || actual.processStart !== state.processStart ||
          (!generate && documentId !== state.documentId)) {
        throw new WorkbenchError(409, '图像已生成并回贴，当前画布已切换。请在结果页查看后再继续。');
      }
      if (placed.historyId !== undefined) assertTarget(agentTarget(placed), actual);
      if (generate) await disconnect();
      remember(actual);
      needsComposite = !generate;
      return receipt({...actual, jobId, message:job.message});
    } catch (error) {
      // The job was accepted. Preserve its link even if polling, generation or placement stops.
      throw Object.assign(new Error(error.message, {cause:error}), {jobId});
    }
  }
  return {
    listTools:capabilities,
    target:() => ({...target}),
    documentName:() => documentName,
    close:disconnect,
    async finalizeDesign() {
      if (intent === 'advise' || !needsComposite || !target.documentId) return null;
      signal.throwIfAborted();
      const job = await jobs.saveAgentComposite(owner, {major, target});
      needsComposite = false;
      return {jobId:job.id, message:job.message};
    },
    async callTool({name, arguments:args = {}}) {
      signal.throwIfAborted();
      if (name === 'inspect_document') {
        const {includePreview:requestedPreview, ...page} = validateAgentInspection(args);
        const preview = includePreview && requestedPreview === true;
        const paging = Object.keys(page).length > 0;
        const state = !paging && firstRead && (!preview || firstRead.preview || firstRead.documentId === null) ?
          firstRead : await current(preview, page);
        firstRead = null;
        remember(state);
        return receipt(preview ? state : {...state, preview:undefined});
      }
      if (name === 'list_fonts') {
        const validated = validateAgentStep({ name, arguments: args });
        if (!photoshop.listPhotoshopFonts) throw new WorkbenchError(409, '当前环境未启用字体列表查询。');
        return receipt(await photoshop.listPhotoshopFonts({ major, ...validated.arguments }));
      }
      if (intent === 'advise') throw new WorkbenchError(403, '方案模式仅允许读取画布或查询字体。');
      firstRead = null;
      if (name === 'export_document') {
        const validated = validateAgentStep({ name, arguments: args });
        if (target.documentId === null) throw new WorkbenchError(409, '请先在 Photoshop 打开要导出的文档。');
        if (!photoshop.exportPhotoshopDocument) throw new WorkbenchError(409, '当前环境未启用文档导出。');
        const folder = (await exportFolder?.()) || join(homedir(), 'Pictures', '自研图像工作台');
        const { filename, ...exportOptions } = validated.arguments;
        return receipt(await savePhotoshopExport(photoshop, folder, 'Agent导出',
          filename || win32.parse(documentName || '设计稿').name, { major, target, ...exportOptions }));
      }
      if (uncertain) throw new WorkbenchError(409, '上一项 Photoshop 修改尚未确认，请先检查当前画布。');
      checkLayers(args);
      if (name === layoutTool.name || nativeNames.has(name)) {
        const steps = name === layoutTool.name ? layoutSteps(args) : [{name, arguments:args}];
        const removedLayerId = name === 'delete_layer' && !args.ungroupOnly ? (args.layerId ?? target.activeLayerId) : null;
        let state;
        try { state = await photoshop.applyAgentSteps({major, target, steps}); }
        catch (error) {
          if (error.unknown) uncertain = true;
          throw error;
        }
        if (!state || state.major !== major || state.pid !== target.pid || state.processStart !== target.processStart ||
            !Number.isInteger(state.documentId) || !Number.isInteger(state.activeLayerId) || !Number.isInteger(state.historyId) ||
            (name === 'create_document' ? state.documentId === target.documentId : state.documentId !== target.documentId) ||
            !Array.isArray(state.steps) || state.steps.length !== steps.length ||
            steps.some((step,i) => state.steps[i]?.name !== step.name || !Number.isInteger(state.steps[i].layerId))) {
          uncertain = true;
          throw new WorkbenchError(409, 'Photoshop 返回的操作回执与本次指令不一致，请检查当前画布与历史记录。');
        }
        if (removedLayerId !== null) knownLayers.delete(removedLayerId);
        if (name === 'create_document') await disconnect();
        remember(state);
        if (name === 'create_document') needsComposite = false;
        else if (!['select_region','modify_selection'].includes(name)) needsComposite = true;
        return receipt(state);
      }
      if (imageEnabled && Object.hasOwn(imageDescriptions, name)) return imageEdit(name, args);
      if (!enhanced?.tools.some(tool => tool.name === name)) throw new WorkbenchError(400, '当前 Photoshop 未提供这项工具。');
      signal.throwIfAborted();
      const result = await enhanced.callTool(name, args);
      const state = result.structuredContent;
      if (target.historyId !== state.historyId) needsComposite = true;
      remember(state);
      return result;
    }
  };
}

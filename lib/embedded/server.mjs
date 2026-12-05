import { bundledPhotoshopMcpAvailable, embeddedTools, validateEmbeddedStep } from './catalog.mjs';
import { WorkbenchError } from '../service-utils.mjs';

// The MCP client and its document-scoped server run in the panel backend. The private
// transport never opens a port or launches an MCP executable. Photoshop's own host
// checks the process, document, active layer and history again inside each transaction.
const protocolVersion = '2025-03-26';
function rpcError(code, message) { return {error:{code, message}}; }

export function createBundledMcpTransport({major, target, photoshop, signal, currentTarget}) {
  let phase = 'new';
  let busy = false;
  let uncertain = false;
  return {
    close() { phase = 'closed'; },
    async dispatch(frame) {
      const {id, method, params = {}} = frame;
      const response = body => ({jsonrpc:'2.0', id, ...body});
      if (frame.jsonrpc !== '2.0' || typeof method !== 'string') return response(rpcError(-32600, 'Invalid Request'));
      if (phase === 'closed') throw new WorkbenchError(409, '本轮内置 MCP 已关闭。');
      signal?.throwIfAborted();
      if (method === 'initialize' && phase === 'new') {
        phase = 'initializing';
        return response({result:{protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'pswb-design-tools', version:'1.0.0'}}});
      }
      if (method === 'notifications/initialized' && phase === 'initializing' && id === undefined) {
        phase = 'ready';
        return;
      }
      if (method === 'ping') return response({result:{}});
      if (phase !== 'ready') return response(rpcError(-32002, '内置 MCP 尚未初始化。'));
      if (method === 'tools/list') return response({result:{tools:embeddedTools}});
      if (method !== 'tools/call') return response(rpcError(-32601, 'Method not found'));
      if (busy || uncertain) throw new WorkbenchError(409, '上一项 Photoshop 修改尚未确认。');
      const pin = currentTarget?.() ?? target;
      if (!Number.isInteger(target.documentId) || target.documentId <= 0 || pin.documentId !== target.documentId ||
          pin.pid !== target.pid || pin.processStart !== target.processStart || pin.major !== major) {
        throw new WorkbenchError(409, '本轮设计的 Photoshop 画布或进程已变更。');
      }
      const step = validateEmbeddedStep({name:params.name, arguments:params.arguments ?? {}}, major);
      busy = true;
      try {
        const state = await photoshop.applyAgentSteps({major, target:pin, steps:[step]});
        if (!state || state.documentId !== pin.documentId || state.pid !== pin.pid ||
            state.processStart !== pin.processStart || state.major !== major || !Number.isInteger(state.historyId) ||
            !Number.isInteger(state.activeLayerId) || state.steps?.[0]?.name !== step.name) {
          uncertain = true;
          throw new WorkbenchError(409, 'Photoshop 返回的操作回执与目标不一致，请检查画布。');
        }
        return response({result:{content:[{type:'text', text:JSON.stringify(state)}], structuredContent:state}});
      } catch (error) {
        if (error.unknown) uncertain = true;
        throw error;
      } finally { busy = false; }
    }
  };
}

export async function openBundledPhotoshopMcp(options) {
  if (!bundledPhotoshopMcpAvailable(options.major) || !options.target?.documentId) return null;
  const transport = createBundledMcpTransport(options);
  let sequence = 0;
  async function request(method, params) {
    const message = await transport.dispatch({jsonrpc:'2.0', id:++sequence, method, params});
    if (message.error) throw new Error(message.error.message);
    return message.result;
  }
  await request('initialize', {protocolVersion, capabilities:{}, clientInfo:{name:'pswb-panel', version:'1.0.0'}});
  await transport.dispatch({jsonrpc:'2.0', method:'notifications/initialized'});
  const {tools} = await request('tools/list', {});
  return {tools, close:transport.close, callTool:(name, args) => request('tools/call', {name, arguments:args})};
}

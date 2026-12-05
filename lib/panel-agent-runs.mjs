import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJson, WorkbenchError } from './service-utils.mjs';
import { runDesignAgent } from './design-agent.mjs';
import { agentTarget, createAgentSession } from './panel-agent-session.mjs';
import { decodeReferenceUpload } from './reference-upload.mjs';
import { normalizeModelBase } from './model-catalog.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const interrupted = '工作台服务已中断。请查看 Photoshop 历史记录及结果页，确认最后一步是否完成。';
function view({id, conversationId, intent, status, steps, reply, error}) {
  return {id, conversationId, intent:intent ?? 'execute', status, steps:[...steps], reply, error};
}
// Older releases persisted the dialogue, but not the run ID for each turn.
// Show those messages without attributing Photoshop operation receipts to them.
function previousEntries(history) {
  if (Array.isArray(history?.entries)) return history.entries;
  const messages = history?.messages ?? [], entries = [];
  for (let i = 0; i + 1 < messages.length; i++) {
    if (messages[i].role === 'user' && messages[i+1].role === 'assistant') {
      entries.push({prompt:messages[i].content, archivedReply:messages[++i].content});
    }
  }
  return entries;
}
function checkInput({prompt, requestId, conversationId, includePreview, useExternal, intent, textRecipient}) {
  if (textRecipient !== undefined && (typeof textRecipient?.baseUrl !== 'string' ||
      !textRecipient.baseUrl || textRecipient.baseUrl.length > 1024 || typeof textRecipient.model !== 'string' ||
      !textRecipient.model.trim() || textRecipient.model.length > 128 || /[\x00-\x1f]/.test(textRecipient.model))) {
    throw new WorkbenchError(400, '请重新打开设计面板并确认文本服务商。');
  }
  if (intent !== undefined && intent !== 'execute' && intent !== 'advise') {
    throw new WorkbenchError(400, '请选择执行设计或只给建议。');
  }
  if (typeof requestId !== 'string' || !uuid.test(requestId) ||
      (conversationId !== undefined && (typeof conversationId !== 'string' || !uuid.test(conversationId))) ||
      typeof prompt !== 'string' || !prompt.trim() || prompt.length > 6000 ||
      [includePreview, useExternal].some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new WorkbenchError(400, '请检查本轮提交编号和设计要求（1 至 6000 字）。');
  }
}
function sameDocument(current, previous) {
  return !previous || (current.pid === previous.pid && current.processStart === previous.processStart &&
    current.documentId === previous.documentId);
}

export function createAgentRuns(dataDirectory, {photoshop, jobs, panelAccounts, run = runDesignAgent}) {
  const pending = new Map(), active = new Map(), hosts = new Map();
  const directory = scope => join(dataDirectory, 'agent-runs', digest(JSON.stringify(scope)));
  const recordPath = (scope, id) => join(directory(scope), id + '.json');
  const historyPath = (scope, id) => join(directory(scope), 'conversations', id + '.json');
  async function load(scope, id) {
    const file = recordPath(scope, id);
    const live = active.get(file);
    if (live) return live.record;
    const stored = await readJson(file, null);
    if (stored?.status === 'running' && !active.has(file)) {
      stored.status = 'stopped';
      stored.reply = interrupted;
      await writeJson(file, stored);
    }
    return active.get(file)?.record ?? stored;
  }
  async function execute(context, options, record, controller, previous, file, profile, config) {
    const {scope, major, profileFor, owner} = context;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60 * 1000)]);
    let client;
    try {
      signal.throwIfAborted();
      const initial = await photoshop.inspectAgentDocument({major, includePreview:options.includePreview === true, limit:32});
      if (!sameDocument(initial, previous?.target)) throw new WorkbenchError(409,
        '这段对话对应的 Photoshop 文档已经切换。请返回原文档继续，或在当前文档新建对话。');
      previous.target = agentTarget(initial);
      previous.documentName = initial.name || '';
      await writeJson(historyPath(scope, record.conversationId), previous);
      signal.throwIfAborted();
      client = createAgentSession({major, initial, intent:options.intent ?? 'execute', includePreview:options.includePreview === true,
        referenceFile:options.reference,
        exportFolder: async () => (await panelAccounts?.read(owner, ''))?.folder,
        useExternal:options.useExternal === true, photoshop, jobs, owner, signal, imageProfile:profileFor,
        imageEnabled:Boolean(profile.image?.model && profile.image?.baseUrl && profile.image?.secret)});
      const result = await run({prompt:options.prompt, intent:options.intent ?? 'execute', config, client, signal,
        history:previous?.messages ?? [], includePreview:options.includePreview === true,
        referenceProvided:Boolean(options.reference), reference:options.includePreview ? options.reference : null,
        async onStep(step) {
          record.steps.push(step);
          await writeJson(file, record);
          const target = client.target();
          if (!sameDocument(target,previous.target)) {
            previous.target = target;
            previous.documentName = client.documentName?.() ?? '';
            await writeJson(historyPath(scope, record.conversationId),previous);
          }
        }});
      const direction = result.steps?.findLast(step => step.tool === 'design_brief')?.detail;
      const contextReply = direction && result.status === 'completed' ?
        result.message + '\n本轮设计方向：' + String(direction).slice(0, 800) : result.message;
      const messages = [...(previous?.messages ?? []), {role:'user', content:options.prompt},
        {role:'assistant', content:contextReply}].slice(-12);
      await writeJson(historyPath(scope, record.conversationId), {...previous, messages, target:client.target(),
        documentName:client.documentName?.() ?? (client.target().documentId === initial.documentId ? initial.name : '')});
      record.steps = result.steps;
      record.reply = result.message;
      record.status = result.status;
      if (signal.aborted && !controller.signal.aborted) record.reply = '任务已超时。请在步骤记录和画布中检查已完成的操作。';
    } catch (error) {
      record.status = signal.aborted ? 'stopped' : 'failed';
      const message = signal.aborted ? (controller.signal.aborted ? '任务已停止。' : '任务已超时。') :
        error.message || '设计任务执行失败。';
      record.error = message.slice(0, 750);
    } finally {
      try { await client?.close(); }
      finally {
        try { await writeJson(file, record); }
        finally {
          hosts.delete(major);
          active.delete(file);
        }
      }
    }
  }
  async function loadFromScopes(scopes, id) {
    for (const candidate of scopes) {
      const record = await load(candidate, id);
      if (record) return record;
    }
    return null;
  }
  async function findConversation(scopes, id) {
    for (const candidate of scopes) {
      const history = await readJson(historyPath(candidate, id), null).catch(error => {
        if (!(error instanceof SyntaxError)) throw error;
        return null;
      });
      if (history) return { scope: candidate, history };
    }
    return null;
  }
  async function begin(context, options, hash, file, controller) {
    const {scope, major, fallbackScopes = []} = context;
    const saved = await load(scope, options.requestId);
    if (saved) {
      if (saved.hash !== hash) throw new WorkbenchError(409, '这个提交编号已用于另一条指令。');
      return view(saved);
    }
    // A pre-consent receipt can be read with its original hash, but can never authorize a new run.
    const recipient = options.textRecipient;
    if (!recipient || recipient.baseUrl !== normalizeModelBase(recipient.baseUrl)) {
      throw new WorkbenchError(400, '请重新打开设计面板并确认文本服务商。');
    }
    const searchScopes = [scope, ...fallbackScopes];
    const found = options.conversationId ? await findConversation(searchScopes, options.conversationId) : null;
    if (options.conversationId && !found) throw new WorkbenchError(404, '这段对话已经不可用，请新建对话。');
    const previous = found?.history ?? null;
    const profile = await context.profileFor(options.requestId);
    function verifyRecipient(role) {
      if (!role?.baseUrl || recipient.baseUrl !== normalizeModelBase(role.baseUrl) || recipient.model !== role.model) {
        throw new WorkbenchError(409, '文本服务商或模型已经更改，请刷新面板并确认后重新发送。');
      }
    }
    verifyRecipient(profile.vision);
    const config = await context.credentials(profile.vision);
    verifyRecipient(config);
    if (controller.signal.aborted) throw new WorkbenchError(401, '请重新登录工作台。');
    // Reserve the host synchronously after checking the actual outbound configuration.
    if (hosts.has(major)) throw new WorkbenchError(409, '该 Photoshop 正在执行另一条设计指令，请待其完成。');
    const record = {id:options.requestId, conversationId:options.conversationId ?? options.requestId, intent:options.intent ?? 'execute',
      hash, status:'running', steps:[], reply:'', error:''};
    hosts.set(major, file);
    active.set(file, {record, controller, token:context.token});
    const priorList = previousEntries(previous);
    const entries = [...priorList, {id:record.id, prompt:options.prompt}].slice(-12);
    const history = {...(previous || {messages:[], target:null}), entries,
      title:previous?.title || entries[0].prompt.trim().slice(0,90)};
    try {
      if (found && found.scope !== scope) {
        for (const item of priorList) {
          if (item.id && uuid.test(item.id) && !(await load(scope, item.id))) {
            const legacyTurn = await load(found.scope, item.id);
            if (legacyTurn) await writeJson(recordPath(scope, item.id), legacyTurn);
          }
        }
      }
      await writeJson(file, record);
      await writeJson(historyPath(scope, record.conversationId), history);
    } catch (error) {
      hosts.delete(major);
      active.delete(file);
      throw error;
    }
    // The receipt is durable before Photoshop can be touched. A restart never replays a write.
    void execute(context, options, record, controller, history, file, profile, config).catch(() => {});
    return view(record);
  }
  return {
    async recent(scope, fallbackScopes = []) {
      const seen = new Set();
      const files = [];
      for (const candidate of [scope, ...fallbackScopes]) {
        const folder = join(directory(candidate), 'conversations');
        const names = await readdir(folder).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return [];
        });
        for (const name of names) {
          const id = name.endsWith('.json') ? name.slice(0, -5) : '';
          if (!uuid.test(id) || seen.has(id)) continue;
          seen.add(id);
          const {mtimeMs} = await stat(join(folder, name));
          files.push({id, updatedAt:mtimeMs, candidate});
        }
      }
      files.sort((a,b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      const conversations = [];
      for (const {id, updatedAt, candidate} of files) {
        const history = await readJson(historyPath(candidate, id), null).catch(error => {
          if (!(error instanceof SyntaxError)) throw error;
          return null;
        });
        const title = history?.title || previousEntries(history)[0]?.prompt;
        if (!title) continue;
        conversations.push({id, title:String(title).slice(0,90), updatedAt, documentName:history.documentName || ''});
        if (conversations.length === 16) break;
      }
      return conversations;
    },
    async conversation(scope, id, fallbackScopes = []) {
      if (!uuid.test(id)) throw new WorkbenchError(400, '对话编号无效。');
      const searchScopes = [scope, ...fallbackScopes];
      const found = await findConversation(searchScopes, id);
      if (!found) throw new WorkbenchError(404, '没有找到这段对话。');
      const entries = previousEntries(found.history);
      const turnScopes = found.scope === scope ? searchScopes : [scope, found.scope];
      const turns = await Promise.all(entries.map(async (entry, index) => {
        if (entry.archivedReply !== undefined) return {id:id + '-legacy-' + index, conversationId:id,
          prompt:entry.prompt, status:'history', reply:entry.archivedReply, error:'', steps:[]};
        if (!uuid.test(entry.id)) throw new WorkbenchError(409, '此对话的步骤记录不完整。');
        const record = await loadFromScopes(turnScopes, entry.id);
        if (record?.conversationId !== id) throw new WorkbenchError(409, '此对话的步骤记录不完整。');
        return {...view(record), prompt:entry.prompt};
      }));
      return {id, turns};
    },
    async start(context, options) {
      checkInput(options);
      const reference = options.referenceFile == null ? null : decodeReferenceUpload(options.referenceFile);
      const hash = digest(JSON.stringify([options.prompt, options.conversationId ?? null,
        Boolean(options.includePreview), Boolean(options.useExternal),
        ...(options.textRecipient ? [options.textRecipient.baseUrl, options.textRecipient.model] : []),
        ...(reference ? [digest(reference.bytes), reference.name] : []),
        // Keep the original hash for older receipts and for an explicit default.
        ...(options.intent === 'advise' ? ['advise'] : [])]));
      const file = recordPath(context.scope, options.requestId);
      const accepting = pending.get(file);
      if (accepting) {
        if (accepting.hash !== hash) throw new WorkbenchError(409, '这个提交编号已用于另一条指令。');
        return accepting.started;
      }
      const {referenceFile, ...request} = options;
      const controller = new AbortController();
      const started = begin(context, {...request, reference}, hash, file, controller);
      pending.set(file, {hash, started, controller, token:context.token});
      try { return await started; } finally { pending.delete(file); }
    },
    async get(scope, id, cancel = false, fallbackScopes = []) {
      if (!uuid.test(id)) throw new WorkbenchError(400, '任务编号无效。');
      for (const candidate of [scope, ...fallbackScopes]) {
        const file = recordPath(candidate, id);
        if (pending.has(file)) await pending.get(file).started;
        const record = await load(candidate, id);
        if (record) {
          if (cancel) active.get(file)?.controller.abort();
          return view(record);
        }
      }
      throw new WorkbenchError(404, '没有找到这条设计任务。');
    },
    logout(token) {
      for (const accepting of pending.values()) if (accepting.token === token) accepting.controller.abort();
      for (const activeRun of active.values()) if (activeRun.token === token) activeRun.controller.abort();
    }
  };
}

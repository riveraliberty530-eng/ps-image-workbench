'use strict';

const $ = (id) => document.getElementById(id);
const sources = {
  '': '不使用参考图',
  document: '当前 Photoshop 画布',
  layer: '当前 Photoshop 图层',
  files: '从电脑选择图片',
};
const tools = {
  generate: {
    title: '文生图',
    description: '描述你想做的画面，生成后预览并放入 Photoshop。',
    submit: '生成图片',
    usage: '每次生成一张图片。',
    placeholder: '例如，一只深灰色帆布包，放在自然采光的浅色桌面上，保留真实布纹。',
  },
  reference: {
    title: '图生图',
    description: '从 Photoshop 或本地图片读取参考图，生成保留主体或构图的新结果。',
    submit: '生成图片',
    usage: '每次生成一张图片。',
    placeholder: '例如，保留包型和标识，仅将背景改为浅灰色影棚背景。',
    sourceOptions: ['document', 'layer', 'files'],
    maxFiles: 8,
  },
  retouch: {
    title: '局部重绘',
    description: '在 Photoshop 中选好区域，用同一个选区蒙版把结果回贴到新图层。',
    submit: '重绘选区',
    usage: '每次生成一张图片。',
    placeholder: '例如，仅将这块布料改为黑色，保留原有缝线和材质。',
    needsPhotoshop: true,
  },
  cutout: {
    title: '一键抠图',
    description: '在 Photoshop 中为当前图层分离背景，原图保留。',
    submit: '抠出主体',
    usage: '由 Photoshop 在本机处理。',
    needsPhotoshop: true,
    advanced: true,
    hidesPrompt: true,
  },
  split: {
    title: '图层拆分',
    description: '在 Photoshop 中打开分层副本，单独移动、隐藏或编辑画面元素。',
    submit: '一键拆分图层',
    usage: '已有图层自动保留。全自动重拆使用视觉模型一次确定元素、文字与位置；生图模型生成 1 张底图，每个图像元素再调用 1 次。文字在 Photoshop 内建立。',
    sourceOptions: ['auto', 'layer', 'composite'],
    needsPhotoshop: true,
    advanced: true,
    hidesPrompt: true,
  },
  series: {
    title: '套图生成',
    description: '为同一款商品或同一主题逐张描述画面，并共用你选定的参考图。',
    submit: '生成套图',
    usage: '每条提示词对应一次生图调用。',
    sourceOptions: ['', 'document', 'layer', 'files'],
    maxFiles: 1,
    advanced: true,
    hidesPrompt: true,
  },
  batch: {
    title: '批量处理',
    description: '给多张图片应用同一条处理要求，逐张查看和下载结果。',
    submit: '开始批量处理',
    usage: '每张输入图片对应一次生图调用。',
    placeholder: '例如，将背景统一改为浅灰色，保留主体尺寸和原始文字。',
    fixedSource: 'files',
    maxFiles: 8,
    advanced: true,
  },
  prompt: {
    title: '提示词助手',
    description: '根据目标和参考图整理提示词，将输出复制到生图工具使用。',
    submit: '撰写提示词',
    usage: '调用视觉理解模型。',
    placeholder: '例如，需要一条保留商品材质和品牌标识、适合电商主图的提示词。',
    promptLabel: '创作要求',
    sourceOptions: ['', 'document', 'layer', 'files'],
    maxFiles: 1,
    advanced: true,
  },
};
const jobStatus = {
  queued: '排队中',
  running: '处理中',
  applying: '正在回贴',
  ready: '已完成',
  applied: '已回贴',
  failed: '失败',
  partial: '部分完成',
};
const roles = ['image', 'vision'];
const drafts = new Map();
const jobList = [];
const formatTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const imageMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
let state = {
  account: {},
  image: {},
  vision: {},
  access: {},
  photoshop: {},
};
let currentTool = 'generate';
let chosenFiles = [];
let selectedJob = null;
let settingsAfterLogin = false;
let registering = false;
let booting = true;
let bootError = '';
let loadingPhotoshop = false;
let submitting = false;
let applying = false;
let loadingHistory = false;
let pollTimer = null;
let toastTimer = null;
let sessionRevision = 0;
let jobRevision = 0;

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function showError(id, value = '') {
  const node = $(id);
  node.textContent = value;
  node.hidden = !value;
}

function showToast(text, isError = false) {
  const toast = $('toast');
  toast.textContent = text;
  toast.classList.toggle('error', isError);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, isError ? 6500 : 3000);
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

async function request(url, method = 'GET', body) {
  const options = {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new Error('无法连接本机工作台服务。请检查工作台是否在运行。');
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok === false) {
    const error = payload?.error;
    const detail = error?.message || payload?.message || (typeof error === 'string' ? error : '');
    if (response.status === 401 && state.account.signedIn && !url.startsWith('/api/account/')) {
      setState({ account: { ...state.account, signedIn: false, username: '' }, photoshop: {} });
    }
    throw new Error(detail || '工作台处理失败（' + response.status + '）。');
  }
  if (!payload || typeof payload !== 'object') throw new Error('工作台返回了无法识别的数据。');
  return payload;
}

function setState(value) {
  const next = value?.state || value || {};
  const previousAccount = state.account;
  state = {
    account: next.account || {},
    image: next.image || {},
    vision: next.vision || {},
    access: next.access || {},
    photoshop: next.photoshop || state.photoshop || {},
  };
  if (previousAccount.signedIn !== state.account.signedIn || previousAccount.username !== state.account.username) {
    sessionRevision += 1;
    jobList.length = 0;
    selectedJob = null;
    clearTimeout(pollTimer);
    renderHistory();
    renderResult();
  }
  renderStatus();
  renderGate();
  renderSource();
}

function modelReady(role) {
  return Boolean(state[role].hasKey && state[role].baseUrl && state[role].model);
}

function renderStatus() {
  const ps = state.photoshop;
  const account = state.account;
  $('photoshop-dot').classList.toggle('active', Boolean(ps.connected));
  $('photoshop-status').textContent = loadingPhotoshop
    ? '正在检查'
    : ps.connected ? 'Photoshop 已连接' : '检查 Photoshop';
  $('photoshop-check').disabled = loadingPhotoshop;
  $('account-open').textContent = account.signedIn && account.username ? account.username : '登录';
  $('account-open').title = account.signedIn ? '管理账号' : '登录工作台';
  for (const role of roles) {
    const ready = state.account.signedIn && modelReady(role);
    $(role + '-status').textContent = ready ? '已配置' : '未接入';
    $(role + '-dot').classList.toggle('active', Boolean(ready));
  }
  document.querySelector('.advanced-nav').classList.toggle('is-locked', !state.access.advanced);
  $('tier-label').classList.toggle('is-open', Boolean(state.access.advanced));
  $('tier-label').textContent = state.access.advanced ? '已开启' : '双模型';
}

function gateFor(tool) {
  if (booting) return { title: '正在连接工作台', detail: '正在读取本机配置。' };
  if (bootError) return { title: '连接失败', detail: bootError, action: '重试', type: 'retry' };
  if (!state.account.signedIn) {
    return { title: '请先登录', detail: '登录后可保存模型配置和查看任务。', action: '登录', type: 'account' };
  }
  if (tool === tools.split) return null;
  if (!state.access.basic) {
    return { title: '接入生图模型', detail: '保存生图服务地址、模型 ID 和 Key 后，即可使用三个基础工具。', action: '配置模型', type: 'settings' };
  }
  if (tool.advanced && !state.access.advanced) {
    return { title: '需要接入视觉理解模型', detail: '保留当前生图配置，再保存视觉服务地址、模型 ID 和 Key。', action: '配置模型', type: 'settings' };
  }
  return null;
}

function renderGate() {
  const gate = gateFor(tools[currentTool]);
  const notice = $('gate-notice');
  notice.hidden = !gate;
  $('workspace-tier').classList.toggle('is-open', Boolean(tools[currentTool].advanced && state.access.advanced));
  notice.classList.toggle('boot-error', Boolean(bootError));
  if (gate) {
    $('gate-title').textContent = gate.title;
    $('gate-detail').textContent = gate.detail;
    const button = $('gate-action');
    button.hidden = !gate.action;
    button.textContent = gate.action || '';
    button.dataset.type = gate.type || '';
  }
}

function readSource() {
  return tools[currentTool].fixedSource || $('job-source').value;
}

function readDocument(photoshop) {
  const doc = photoshop.document;
  if (typeof doc === 'string') return doc;
  return doc?.name || doc?.title || photoshop.documentName || '';
}

function requiresDocument(tool, source) {
  return tool.needsPhotoshop || source === 'document' || source === 'layer';
}

function renderSource() {
  const tool = tools[currentTool];
  const source = readSource();
  const ps = state.photoshop;
  const doc = readDocument(ps);
  const showContext = requiresDocument(tool, source);
  $('source-context').hidden = !showContext;
  $('source-context-title').textContent = doc || '当前 Photoshop 文档';
  $('source-context-detail').textContent = !ps.connected
    ? currentTool === 'split' ? '在 Photoshop 打开原图，点击一键拆分即可。' : '打开 Photoshop 后检查连接。'
    : !doc ? '请在 Photoshop 中打开一张图。'
      : currentTool === 'retouch' ? ps.hasSelection ? '已读取到选区。' : '请先在 Photoshop 中框选要重绘的区域。'
        : source === 'layer' || currentTool === 'cutout' ? '将使用当前选中的图层。' : '将使用当前画布。';
  $('source-check').disabled = loadingPhotoshop;
  if (currentTool === 'split') {
    $('job-usage').textContent = source === 'auto' ? tool.usage :
      '识图 1 次，再按需补全背景和被遮挡的物件，每项补全调用 1 次生图。结果在新副本中打开。';
  }
  $('file-group').hidden = source !== 'files';
  $('job-files').multiple = (tool.maxFiles || 1) > 1;
  $('file-group').querySelector('label').textContent = currentTool === 'batch' ? '选择要处理的图片' : '选择参考图';
  $('file-hint').textContent = (tool.maxFiles || 1) > 1
    ? '最多 ' + tool.maxFiles + ' 张 PNG、JPG 或 WebP。单张不超过 8 MB，合计不超过 24 MB。'
    : '请选择一张 PNG、JPG 或 WebP。不超过 8 MB。';
  $('file-list').replaceChildren(...chosenFiles.map((file) => element('li', '', file.name)));
  updateSubmit();
}

function updateSubmit() {
  const tool = tools[currentTool];
  const source = readSource();
  const ps = state.photoshop;
  const splitRunning = currentTool === 'split' &&
    jobList.some(job => job.action === 'split' && ['queued', 'running', 'applying'].includes(job.status));
  const unavailable = Boolean(gateFor(tool))
    || (currentTool !== 'split' && requiresDocument(tool, source) && (!ps.connected || !readDocument(ps)))
    || (currentTool === 'retouch' && !ps.hasSelection)
    || (source === 'files' && !chosenFiles.length);
  const button = $('job-submit');
  button.disabled = unavailable || submitting || splitRunning;
  const symbol = element('span', '', '↗');
  symbol.setAttribute('aria-hidden', 'true');
  button.replaceChildren(document.createTextNode(submitting ? '正在提交' : splitRunning ? '正在拆分…' : tool.submit), symbol);
}

function saveDraft() {
  drafts.set(currentTool, {
    source: readSource(),
    prompt: $('job-prompt').value,
    series: $('series-prompts').value,
    files: chosenFiles,
  });
}

function chooseTool(action, keepDraft = true) {
  if (!Object.hasOwn(tools, action)) return;
  if (keepDraft) saveDraft();
  currentTool = action;
  const tool = tools[action];
  const draft = drafts.get(action) || {};
  document.querySelectorAll('[data-tool]').forEach((button) => {
    if (button.dataset.tool === action) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $('tool-title').textContent = tool.title;
  $('tool-description').textContent = tool.description;
  $('workspace-tier').textContent = tool.advanced ? '进阶' : '基础';
  $('compose-title').textContent = action === 'cutout' || action === 'split' ? '处理对象' : action === 'prompt' ? '提示词设置' : '生成设置';
  $('source-group').hidden = !tool.sourceOptions;
  const select = $('job-source');
  const sourceLabels = action === 'split' ? {
    auto:'自动（分层稿保留原图层）', layer:'仅拆当前图层', composite:'按可见画面重拆'
  } : sources;
  select.replaceChildren(...(tool.sourceOptions || []).map((value) => {
    const option = element('option', '', sourceLabels[value]);
    option.value = value;
    return option;
  }));
  if (tool.sourceOptions?.includes(draft.source)) select.value = draft.source;
  $('job-prompt').value = draft.prompt || '';
  $('job-prompt').required = !(tool.hidesPrompt || tool.optionalPrompt);
  $('job-prompt').placeholder = tool.placeholder || '';
  $('prompt-label').textContent = tool.promptLabel || '提示词';
  $('prompt-group').hidden = Boolean(tool.hidesPrompt);
  $('series-group').hidden = action !== 'series';
  $('series-prompts').value = draft.series || '';
  $('job-files').value = '';
  chosenFiles = draft.files || [];
  $('job-usage').textContent = tool.usage;
  showError('job-error');
  renderGate();
  renderSource();
  renderResult();
}

function showDialog(id) {
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
}

function openSettings() {
  if (!state.account.signedIn) {
    openAccount(true);
    return;
  }
  for (const role of roles) {
    const config = state[role];
    $(role + '-url').value = config.baseUrl || '';
    $(role + '-model').value = config.model || '';
    const key = $(role + '-key');
    key.value = '';
    key.disabled = false;
    key.placeholder = config.hasKey ? '留空沿用已保存的 Key' : '输入 API Key';
    $('remove-' + role + '-key').checked = false;
    $('remove-' + role + '-key-label').hidden = !config.hasKey;
  }
  showError('settings-error');
  showDialog('settings-dialog');
}

function roleValues(role) {
  const result = {
    baseUrl: $(role + '-url').value.trim(),
    model: $(role + '-model').value.trim(),
  };
  const newKey = $(role + '-key').value.trim();
  const remove = $('remove-' + role + '-key').checked;
  if (remove || newKey) result.key = remove ? '' : newKey;
  if (!remove && (newKey || state[role].hasKey) && (!result.baseUrl || !result.model)) {
    throw new Error((role === 'image' ? '生图' : '视觉') + '模型有 Key 时，请同时填写 API 地址和模型 ID。');
  }
  return result;
}

async function saveSettings(event) {
  event.preventDefault();
  const button = $('settings-save');
  if (button.disabled) return;
  button.disabled = true;
  showError('settings-error');
  try {
    const response = await request('/api/settings', 'PUT', {
      image: roleValues('image'),
      vision: roleValues('vision'),
    });
    const next = response.state || response;
    if (next.account) setState(next);
    else await loadState();
    $('settings-dialog').close();
    showToast('模型配置已保存。');
  } catch (error) {
    const secretValues = roles.map((role) => $(role + '-key').value).filter(Boolean);
    let text = message(error);
    for (const key of secretValues) text = text.split(key).join('••••••');
    showError('settings-error', text);
  } finally {
    button.disabled = false;
  }
}

function renderAccount() {
  const account = state.account;
  $('account-form').hidden = Boolean(account.signedIn);
  $('account-details').hidden = !account.signedIn;
  $('account-username').textContent = account.username || '';
  $('account-title').textContent = account.signedIn ? '工作台账号' : registering ? '创建账号' : '登录工作台';
  $('account-mode').textContent = account.mode === 'server' || account.mode === 'remote'
    ? '使用工作台服务器上的账号。'
    : account.mode === 'local' ? '使用保存在本机的工作台账号。' : '';
  $('account-submit').textContent = registering ? '创建账号' : '登录';
  $('account-switch').textContent = registering ? '已有账号，去登录' : '创建账号';
  $('password').autocomplete = registering ? 'new-password' : 'current-password';
  $('password').required = !account.signedIn;
  $('password').minLength = registering ? 10 : 1;
  $('username-hint').hidden = !registering;
  $('password-hint').hidden = !registering;
}

function openAccount(openSettingsNext = false) {
  settingsAfterLogin = openSettingsNext;
  registering = false;
  $('password').value = '';
  showError('account-error');
  showError('account-logout-error');
  renderAccount();
  showDialog('account-dialog');
}

async function accountAction(event) {
  event.preventDefault();
  const button = $('account-submit');
  if (button.disabled) return;
  const username = $('username').value.trim();
  const password = $('password').value;
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/i.test(username)) {
    showError('account-error', '请输入 3–32 位英文、数字、点、下划线或连字符作为用户名。');
    return;
  }
  button.disabled = true;
  showError('account-error');
  try {
    const path = registering ? '/api/account/register' : '/api/account/login';
    await request(path, 'POST', { username, password });
    await loadState();
    if (!state.account.signedIn) {
      showToast(registering ? '账号已创建，请登录。' : '请重新检查账号状态。');
      registering = false;
      renderAccount();
      return;
    }
    const nextSettings = settingsAfterLogin;
    $('account-dialog').close();
    if (nextSettings) openSettings();
    showToast('已登录工作台。');
  } catch (error) {
    showError('account-error', password ? message(error).split(password).join('••••••') : message(error));
  } finally {
    $('password').value = '';
    button.disabled = false;
  }
}

async function logout() {
  const button = $('account-logout');
  button.disabled = true;
  showError('account-logout-error');
  try {
    const response = await request('/api/account/logout', 'POST');
    if (response.state) setState(response.state);
    else setState({ account: { ...state.account, signedIn: false, username: '' }, photoshop: state.photoshop });
    drafts.clear();
    chosenFiles = [];
    chooseTool('generate', false);
    $('account-dialog').close();
    showToast('已退出登录。');
  } catch (error) {
    showError('account-logout-error', message(error));
  } finally {
    button.disabled = false;
  }
}

async function checkPhotoshop() {
  if (loadingPhotoshop) return;
  if (!state.account.signedIn) {
    openAccount();
    return;
  }
  loadingPhotoshop = true;
  renderStatus();
  renderSource();
  try {
    const response = await request('/api/photoshop/check', 'POST');
    state.photoshop = response.photoshop || response;
    if (!state.photoshop.connected && state.photoshop.error) {
      const error = state.photoshop.error;
      showToast(error.message || String(error), true);
    }
  } catch (error) {
    state.photoshop = {};
    showToast(message(error), true);
  } finally {
    loadingPhotoshop = false;
    renderStatus();
    renderSource();
  }
}

function fileError(files, maxFiles) {
  if (files.length > maxFiles) return '一次最多选择 ' + maxFiles + ' 张图片。';
  let total = 0;
  for (const file of files) {
    if (!imageMimes.has(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name)) {
      return '请选择 PNG、JPG 或 WebP 图片。';
    }
    if (file.size <= 0 || file.size > 8 * 1024 * 1024) {
      return '图片为空或超过单张 8 MB 限制。';
    }
    total += file.size;
  }
  if (total > 24 * 1024 * 1024) return '所有图片合计不能超过 24 MB。';
  return '';
}

function encodeFile(file) {
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => {
      const value = String(reader.result || '');
      const offset = value.indexOf(',');
      if (offset < 0) {
        reject(new Error('无法读取图片 ' + file.name));
        return;
      }
      resolve({ name: file.name, data: value.slice(offset + 1) });
    };
    reader.onerror = () => reject(new Error('无法读取图片 ' + file.name));
    reader.readAsDataURL(file);
  });
}

async function submitJob(event) {
  event.preventDefault();
  if (submitting || $('job-submit').disabled) return;
  const action = currentTool;
  const tool = tools[action];
  const source = readSource();
  const prompt = tool.hidesPrompt ? '' : $('job-prompt').value.trim();
  const fileSnapshot = [...chosenFiles];
  const session = sessionRevision;
  showError('job-error');

  const payload = { action, requestId: crypto.randomUUID() };
  if (action !== 'split') payload.prompt = prompt;
  if (source) payload.source = source;
  if (!tool.hidesPrompt && !tool.optionalPrompt && !prompt) {
    showError('job-error', '请填写提示词。');
    return;
  }
  if (action === 'series') {
    const prompts = $('series-prompts').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (prompts.length < 2 || prompts.length > 8 || prompts.some((line) => line.length > 6000)) {
      showError('job-error', '请填写 2–8 条套图提示词，每行一条，单条最多 6000 字。');
      return;
    }
    payload.prompts = prompts;
  }
  submitting = true;
  updateSubmit();
  try {
    if (action === 'split') {
      const ps = await request('/api/photoshop/check', 'POST');
      if (session !== sessionRevision) return;
      state.photoshop = ps;
      renderStatus();
      renderSource();
      const doc = ps.document;
      if (!ps.connected || !doc) throw new Error(ps.error || '请先在 Photoshop 打开要拆分的文档。');
      payload.expectedTarget = { documentId: doc.id, layerId: doc.layerId, pid: doc.pid };
      payload.source = source === 'layer' ? 'layer' : 'document';
      payload.options = { splitMode: source === 'auto' ? 'layered' : 'layeredRebuild' };
    }
    if (source === 'files') {
      const invalid = fileError(fileSnapshot, tool.maxFiles || 1);
      if (invalid) throw new Error(invalid);
      payload.files = await Promise.all(fileSnapshot.map(encodeFile));
    }
    if (session !== sessionRevision) return;
    const response = await request('/api/jobs', 'POST', payload);
    if (session !== sessionRevision) return;
    addJob(response.job, true);
  } catch (error) {
    if (session === sessionRevision) {
      if (currentTool === action) showError('job-error', message(error));
      else showToast(message(error), true);
    }
  } finally {
    submitting = false;
    updateSubmit();
  }
}

function outputUrl(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const url = new URL(raw, window.location.href);
    return url.origin === window.location.origin && /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function emptyPreview(text, progress, error) {
  const node = element('div', 'preview-empty' + (progress ? ' has-progress' : ''));
  if (!progress && !error) {
    const placeholder = element('span', 'preview-placeholder');
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.append(element('b'), element('i'));
    node.append(placeholder);
  }
  node.append(element('p', '', text));
  if (progress) {
    const indicator = document.createElement('progress');
    const total = Number(progress.total);
    if (Number.isFinite(total) && total > 0) {
      indicator.max = total;
      indicator.value = Math.max(0, Math.min(total, Number(progress.current) || 0));
      indicator.setAttribute('aria-label', '已完成 ' + indicator.value + ' 项，共 ' + total + ' 项');
    } else {
      indicator.setAttribute('aria-label', '任务进度');
    }
    node.append(indicator);
  }
  if (error) node.append(element('p', 'form-error', error));
  return node;
}

function renderGallery(outputs) {
  const gallery = element('div', 'gallery' + (outputs.length === 1 ? ' is-single' : ''));
  outputs.forEach((output) => {
    const url = outputUrl(output.url);
    if (!url) return;
    const node = element('figure', 'output-tile');
    const image = element('img', 'output-image');
    image.alt = output.name || '生成结果';
    image.src = url;
    const caption = document.createElement('figcaption');
    const name = element('span', '', output.name || '生成结果');
    name.title = name.textContent;
    const download = element('a', 'button small ghost', '下载');
    download.href = url;
    download.download = output.name || '';
    download.setAttribute('aria-label', '下载 ' + name.textContent);
    caption.append(name, download);
    node.append(image, caption);
    gallery.append(node);
  });
  return gallery;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制到剪贴板。');
  } catch {
    const result = document.querySelector('.result-text');
    if (result && window.getSelection()) {
      const range = document.createRange();
      range.selectNodeContents(result);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      showToast('已选中文字，按 Ctrl+C 复制。');
    }
  }
}

function statusLabel(job) {
  if (job.action === 'split' && job.splitMode && job.status === 'applied') return '已打开分层副本';
  return jobStatus[job.status] || job.status || '';
}

function renderResult() {
  const target = $('result-body');
  const tag = $('result-status');
  const job = jobList.find((row) => row.id === selectedJob);
  target.replaceChildren();
  tag.hidden = !job;
  const title = job && tools[job.action]?.title;
  $('result-title').textContent = title && job.action !== currentTool ? '结果 · ' + title : '结果';
  if (!job) {
    target.append(emptyPreview('这次的结果会显示在这里'));
    return;
  }
  tag.textContent = statusLabel(job);
  tag.dataset.status = job.status || '';
  if (Array.isArray(job.outputs) && job.outputs.length > 0) target.append(renderGallery(job.outputs));
  if (job.text) target.append(element('pre', 'result-text', job.text));

  const active = ['queued', 'running', 'applying'].includes(job.status);
  const summary = job.message || (active ? '任务正在处理。' : '任务已结束。');
  const error = typeof job.error === 'string' ? job.error : job.error?.message;
  if (!target.childElementCount) {
    target.append(emptyPreview(summary, active ? job.progress || {} : undefined, error));
  } else {
    if (job.message) target.append(element('p', 'result-message', job.message));
    if (error) target.append(element('p', 'form-error', error));
  }

  const buttons = element('div', 'result-actions');
  if (job.text) {
    const copy = element('button', 'button small', '复制文本');
    copy.type = 'button';
    copy.addEventListener('click', () => copyText(String(job.text)));
    buttons.append(copy);
  }
  if (job.canRetryLayers) {
    const retry = element('button', 'button small', '补做缺失图层');
    retry.type = 'button';
    retry.disabled = applying;
    retry.addEventListener('click', () => applyResult(job.id,'retry-layers'));
    buttons.append(retry);
  }
  if (job.canApply && (job.status === 'ready' || job.status === 'partial')) {
    const label = job.splitMode ? '打开分层副本' : '回贴到 Photoshop';
    const apply = element('button', 'button primary small', applying ? '正在处理' : label);
    apply.type = 'button';
    apply.disabled = applying;
    apply.addEventListener('click', () => applyResult(job.id));
    buttons.append(apply);
  }
  if (buttons.childElementCount) target.append(buttons);
}

function renderHistory() {
  const list = $('job-list');
  if (!jobList.length) {
    list.replaceChildren(element('li', 'job-list-empty', '暂无任务'));
    return;
  }
  list.replaceChildren(...jobList.slice(0, 36).map((job) => {
    const entry = document.createElement('li');
    const button = element('button', 'job-row');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(job.id === selectedJob));
    const label = element('span', 'job-row-label');
    const when = new Date(job.createdAt);
    label.append(element('strong', '', tools[job.action]?.title || job.action || '工作台任务'));
    if (Number.isFinite(when.getTime())) label.append(element('small', '', formatTime.format(when)));
    button.append(label);
    const status = element('span', 'status-pill', statusLabel(job));
    status.dataset.status = job.status || '';
    button.append(status);
    button.addEventListener('click', () => {
      selectedJob = job.id;
      renderResult();
      for (const row of list.querySelectorAll('[aria-pressed]')) {
        row.setAttribute('aria-pressed', String(row === button));
      }
    });
    entry.append(button);
    return entry;
  }));
}

function updatePolling() {
  clearTimeout(pollTimer);
  if (currentTool === 'split') updateSubmit();
  if (state.account.signedIn && jobList.some((row) => ['queued', 'running', 'applying'].includes(row.status))) {
    pollTimer = setTimeout(() => refreshHistory(false), 1250);
  }
}

function addJob(job, select) {
  if (!job || typeof job.id !== 'string') throw new Error('工作台没有返回任务。');
  const index = jobList.findIndex((row) => row.id === job.id);
  if (index === -1) jobList.unshift(job);
  else jobList[index] = job;
  jobRevision += 1;
  if (select || !selectedJob) selectedJob = job.id;
  renderHistory();
  renderResult();
  updatePolling();
}

async function refreshHistory(announce = false) {
  if (loadingHistory || !state.account.signedIn) return;
  loadingHistory = true;
  $('history-refresh').disabled = true;
  const revision = sessionRevision;
  try {
    const beforeRequest = jobRevision;
    const response = await request('/api/jobs');
    if (revision !== sessionRevision || beforeRequest !== jobRevision) return;
    const jobs = (Array.isArray(response.jobs) ? response.jobs : [])
      .filter((job) => typeof job?.id === 'string')
      .sort((a, b) => (new Date(b.createdAt).getTime() || 0) - (new Date(a.createdAt).getTime() || 0));
    if (JSON.stringify(jobList) !== JSON.stringify(jobs)) {
      jobList.splice(0, jobList.length, ...jobs);
      if (!jobs.some((job) => job.id === selectedJob)) selectedJob = jobs[0]?.id || null;
      renderHistory();
      renderResult();
    }
  } catch (error) {
    if (announce) showToast(message(error), true);
  } finally {
    loadingHistory = false;
    $('history-refresh').disabled = false;
    updatePolling();
  }
}

async function applyResult(id,operation='apply') {
  if (applying) return;
  applying = true;
  renderResult();
  const revision = sessionRevision;
  try {
    const response = await request('/api/jobs/' + encodeURIComponent(id) + '/' + operation, 'POST', operation==='retry-layers'?{}:undefined);
    if (revision !== sessionRevision) return;
    addJob(response.job, false);
    showToast(response.job?.message || '已处理回贴请求。');
  } catch (error) {
    showToast(message(error), true);
  } finally {
    applying = false;
    renderResult();
  }
}

async function loadState() {
  booting = true;
  bootError = '';
  renderGate();
  updateSubmit();
  try {
    const response = await request('/api/state');
    setState(response);
  } catch (error) {
    bootError = message(error);
  } finally {
    booting = false;
    renderStatus();
    renderGate();
    renderSource();
    if (state.account.signedIn) refreshHistory(false);
  }
}

$('tool-nav').addEventListener('click', (event) => {
  const toolButton = event.target.closest('[data-tool]');
  if (toolButton) chooseTool(toolButton.dataset.tool);
});
$('job-source').addEventListener('change', () => {
  showError('job-error');
  renderSource();
});
$('job-files').addEventListener('change', (event) => {
  const files = Array.from(event.target.files);
  const invalid = fileError(files, tools[currentTool].maxFiles || 1);
  chosenFiles = invalid ? [] : files;
  if (invalid) event.target.value = '';
  showError('job-error', invalid);
  renderSource();
});
$('job-form').addEventListener('submit', submitJob);
$('settings-open').addEventListener('click', openSettings);
$('sidebar-settings').addEventListener('click', openSettings);
$('settings-form').addEventListener('submit', saveSettings);
$('settings-dialog').addEventListener('close', () => {
  for (const role of roles) $(role + '-key').value = '';
});
for (const role of roles) {
  $('remove-' + role + '-key').addEventListener('change', (event) => {
    const key = $(role + '-key');
    key.disabled = event.target.checked;
    if (key.disabled) key.value = '';
  });
}
$('account-open').addEventListener('click', () => openAccount());
$('account-dialog').addEventListener('close', () => {
  settingsAfterLogin = false;
  $('password').value = '';
});
$('account-switch').addEventListener('click', () => {
  registering = !registering;
  $('password').value = '';
  showError('account-error');
  renderAccount();
});
$('account-form').addEventListener('submit', accountAction);
$('account-logout').addEventListener('click', logout);
$('photoshop-check').addEventListener('click', checkPhotoshop);
$('source-check').addEventListener('click', checkPhotoshop);
$('history-refresh').addEventListener('click', () => refreshHistory(true));
$('gate-action').addEventListener('click', (event) => {
  const type = event.currentTarget.dataset.type;
  if (type === 'retry') loadState();
  if (type === 'account') openAccount();
  if (type === 'settings') openSettings();
});
document.querySelectorAll('[data-close]').forEach((button) => {
  button.addEventListener('click', () => $(button.dataset.close).close());
});

chooseTool('generate', false);
loadState();

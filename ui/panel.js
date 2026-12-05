'use strict';
const el = (id) => document.getElementById(id);
const cepHost = window.__adobe_cep__;
const hostMajor = panelHostMajor();
const hostHint = '请从目标 Photoshop 的扩展菜单打开工作台。';

// Focused HTML text fields already receive normal keyboard and IME input in CEP.
// Clear registrations left by a previous version when this persistent dock reloads.
if (cepHost && typeof cepHost.registerKeyEventsInterest === 'function') {
  try { cepHost.registerKeyEventsInterest(''); } catch (ignored) {}
}

function panelHostMajor() {
  const versions = new URLSearchParams(window.location.search).getAll('host');
  if (versions.length !== 1 || !/^2[0-8]$/.test(versions[0])) return 0;
  if (cepHost && typeof cepHost.getHostEnvironment === 'function') {
    let environment;
    try { environment = JSON.parse(cepHost.getHostEnvironment()); } catch (ignored) {}
    if (environment && (
      (environment.appId && !['PHXS', 'PHSP'].includes(environment.appId)) ||
      (environment.appVersion && String(environment.appVersion).trim().split('.')[0] !== versions[0])
    )) return 0;
  }
  return Number(versions[0]);
}

let user = '',
  lastPsStatus = null,
  configured = false,
  textConfigured = false,
  busy = false,
  jobs = [],
  selected = '',
  liveComposeJobId = '',
  timer,
  toastTimer,
  revision = 0,
  membership = false;
let dirty = false,
  savedConfig = '',
  activePreset = '1',
  loadedSettings = null;
let jobsLoaded = false,
  listVersion = 0,
  imageStep = '',
  pendingImage = '';
let pendingSeriesRewrite = null,
  nativeDraftField = null;
let writerByMode = {};
const writerReferenceIds = new WeakMap();
const writerRoles = {
  general: '综合参考', product: '商品或人物主体', composition: '构图和视角',
  material: '材质和局部细节', lighting: '光线和色彩', style: '风格'
};
let mode = 'retouch',
  count = 1,
  scale = 1,
  followDocumentRatio = true,
  pendingRatioCheck = null,
  refsByMode = {},
  seriesReferences = [],
  promptsByMode = {},
  missingRefs = {},
  draftTimer;
let view = 'compose',
  workspaceBeforeAccount = 'compose',
  returnToAgent = false,
  settingsTab = 'api',
  panelVisible = !document.hidden,
  accountData = null,
  savedLogin = {};
let outputIndex = 0,
  paintedJob = '',
  historyKey = '',
  candidateKey = '',
  compareJob = '',
  customSize = '',
  undoRecipe = null,
  quickRunning = '',
  libraryCache = [];
let libraryBuiltins = [], libraryEditing = null, libraryImport = null;
let providerDraftModels = [],
  provSessionSeq = 0,
  provTestSeq = 0,
  provKeyBoundBase = null,
  providerCardStatus = {},
  providerCardSeq = {},
  confirmDeleteId = '',
  confirmDeleteTimer = null;

const historyDate = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' });
const historyTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

const modes = {
  retouch: {
    name: '选区重绘',
    submit: '生成选区图像',
    needsDoc: true,
    candidates: true,
    maxRefs: 2,
    placeholder: '描述希望改变的区域、材质或颜色…'
  },
  generate: {
    name: '文生图',
    submit: '开始生成图像',
    candidates: true,
    placeholder: '描述画面主体、光线、构图与质感…'
  },
  reference: {
    name: '参考生图',
    submit: '按参考图生成',
    candidates: true,
    maxRefs: 4,
    placeholder: '说明如何参考所选图片的构图、角色或材质…'
  },
  cutout: {
    name: '图层抠图',
    submit: '抠出所选图层主体',
    needsDoc: true
  },
  split: {
    name: '图层拆分',
    submit: '拆分并生成分层副本',
    needsDoc: true
  },
  series: {
    name: '套系生成',
    submit: '生成套系组图',
    maxRefs: 8,
    placeholder: '选填，输入整组画面共用的风格或要求…'
  },
  batch: {
    name: '批量处理',
    submit: '开始批量处理',
    maxRefs: 8,
    placeholder: '描述要对每张输入图片做的相同修改…'
  }
};

const ratios = [
  ['1:1', 1024, 1024],
  ['16:9', 1280, 720],
  ['21:9', 1344, 576],
  ['9:16', 720, 1280],
  ['9:21', 576, 1344],
  ['5:4', 1120, 896],
  ['4:5', 896, 1120],
  ['4:3', 1152, 864],
  ['3:4', 864, 1152],
  ['3:2', 1248, 832],
  ['2:3', 832, 1248],
  ['3:1', 1776, 592],
  ['2:1', 1440, 720],
  ['1:3', 592, 1776],
  ['1:2', 720, 1440]
];

const statusNames = {
  queued: '排队中',
  running: '处理中',
  ready: '可回贴',
  applying: '回贴中',
  applied: '已回贴',
  failed: '失败',
  partial: '部分完成'
};

const resultOnlyLabels = { prompt: '提示词', design: '设计成品', damaged_history: '损坏的历史记录' };
const references = () => refsByMode[mode] || (refsByMode[mode] = []);
const currentJob = () => jobs.find((j) => j.id === selected);
const runningJob = (j) => ['queued', 'running', 'applying'].includes(j.status);

let cepProof = '';
if (hostMajor) {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const incoming = fragment.get('cep');
  const proofFormat = /^v1\.\d{13}\.[a-f0-9]{32}\.[a-f0-9]{64}$/;
  try {
    if (incoming && proofFormat.test(incoming)) sessionStorage.setItem('pswb-cep-proof', incoming);
    cepProof = incoming || sessionStorage.getItem('pswb-cep-proof') || '';
  } catch (ignored) {
    cepProof = incoming || '';
  }
  if (!proofFormat.test(cepProof)) cepProof = '';
  if (incoming) {
    try {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch (ignored) {}
  }
}

function showSettingsTab(tab) {
  settingsTab = tab;
  el('settings-pane-api').hidden = tab !== 'api';
  el('settings-pane-storage').hidden = tab !== 'storage';
  el('settings-pane-feedback').hidden = tab !== 'feedback';
  Array.from(document.querySelectorAll('.settings-nav button')).forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.settingsTab === tab));
  });
}

document.querySelector('.settings-nav').onclick = (event) => {
  const btn = event.target && event.target.closest ? event.target.closest('button[data-settings-tab]') : null;
  if (!btn) return;
  const next = btn.dataset.settingsTab;
  showSettingsTab(next);
  if ((next === 'storage' || next === 'feedback') && user && !accountData && !busy) {
    action(async () => {
      paintAccount(await api('/api/account/panel'));
    });
  }
};

function openSettingsView(tab, options) {
  const opts = options || {};
  if (view !== 'account') workspaceBeforeAccount = view;
  showSettingsTab(tab || 'api');
  showView('account');
  if ((tab === 'storage' || tab === 'feedback') && user && !accountData && !busy) {
    action(async () => {
      paintAccount(await api('/api/account/panel'));
    });
  }
  if (tab === 'api' && loadedSettings && !loadedSettings.platform) {
    const list = getProviders();
    if (!list.length && el('provider-form').hidden) {
      openProviderEditor(null);
    } else if (opts.focusVision) {
      el('sel-vision-provider').focus();
    } else if (opts.focusImage) {
      el('sel-image-provider').focus();
    }
  }
}

function showView(next) {
  if (view !== next) stopCompare();
  if (next === 'account' && view !== 'account') workspaceBeforeAccount = view;
  if (user && ['compose', 'agent', 'results'].includes(next)) {
    try { localStorage.setItem('pswb-workspace-' + user + ':' + hostMajor, next); } catch (ignored) {}
  }
  view = next;
  el('service').hidden = Boolean(user);
  el('header-tools').hidden = !user;
  el('account-open').hidden = !user || next === 'account';
  el('settings-open').hidden = !user || next === 'account';
  el('account-view').hidden = !user || next !== 'account';
  el('studio').hidden = !user || next === 'account';
  el('quick-studio').hidden = next === 'results';
  el('compose').hidden = next !== 'compose';
  el('agent').hidden = next !== 'agent';
  el('results').hidden = next !== 'results';
  el('tab-compose').setAttribute('aria-pressed', String(next === 'compose'));
  el('tab-agent').setAttribute('aria-pressed', String(next === 'agent'));
  el('tab-results').setAttribute('aria-pressed', String(next === 'results'));
  el('save-selection-btn').textContent = returnToAgent ? '保存并返回设计' : '保存模型指派';
  agentPanel.show(next === 'agent' && Boolean(user) && panelVisible);
  if (next === 'results') paint();
  window.scrollTo(0, 0);
}

function showAgentResult(jobId) {
  if (jobId) selected = jobId;
  showView('results');
  list().catch((error) => notice(error.message, true));
}

const agentPanel = createPanelAgent({
  el,
  api,
  newRequestId,
  readReference: readReferenceFile,
  capturePsReference: async () => {
    if (!hostMajor) throw Error('请从 Photoshop 面板打开后取图。');
    const res = await runPanelDocumentAction('/api/photoshop/reference', {scope:'auto'});
    referenceBytes(res.file);
    return res.file;
  },
  openResult: showAgentResult,
  onTerminal: () => { if (membership) refreshMembership().catch(() => {}); },
  context: () => ({
    user,
    slot: activePreset,
    major: hostMajor,
    busy,
    dirty,
    ready: textConfigured,
    imageReady: configured,
    textService: loadedSettings && loadedSettings.vision ? loadedSettings.vision.baseUrl : '',
    model: loadedSettings && loadedSettings.vision ? loadedSettings.vision.model : '',
    slotName: loadedSettings && loadedSettings.vision && loadedSettings.vision.providerName
      ? loadedSettings.vision.providerName
      : (loadedSettings && loadedSettings.profileName) || ''
  }),
  openSettings: () => {
    returnToAgent = true;
    openSettingsView('api', { focusVision: true });
  }
});

function labelOption(select, value, label) {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = label;
  select.appendChild(opt);
  return opt;
}

const commonRatioNames = new Set(['1:1', '4:5', '3:4', '9:16', '16:9', '4:3', '3:2', '2:3', '5:4']);

function updateRatio() {
  const select = el('ratio'),
    prior = select.value || 'auto';
  select.textContent = '';
  labelOption(select, 'auto', '自动 · 模型决定');
  const commonGroup = document.createElement('optgroup');
  commonGroup.label = '常用画幅';
  const wideGroup = document.createElement('optgroup');
  wideGroup.label = '宽幅与横幅';
  ratios.forEach((r) => {
    const label = r[0] + '　' + r[1] * scale + ' × ' + r[2] * scale;
    labelOption(commonRatioNames.has(r[0]) ? commonGroup : wideGroup, r[0], label);
  });
  select.appendChild(commonGroup);
  select.appendChild(wideGroup);
  if (customSize) labelOption(select, 'custom', '原任务 · ' + customSize.replace('x', ' × '));
  select.value = prior;
  if (select.value !== prior) select.value = 'auto';
  const finalValue = select.value;
  Array.from(el('size').children).forEach((b) =>
    b.setAttribute('aria-pressed', String(finalValue !== 'auto' && finalValue !== 'custom' && Number(b.dataset.value) === scale))
  );
}

function closestDocumentRatio(doc) {
  if (!doc || !(doc.width > 0) || !(doc.height > 0)) return '1:1';
  const docAspect = doc.width / doc.height;
  let best = '1:1', minDiff = Infinity;
  ratios.forEach((r) => {
    const diff = Math.abs(Math.log((r[1] / r[2]) / docAspect));
    if (diff < minDiff) {
      minDiff = diff;
      best = r[0];
    }
  });
  return minDiff <= 0.28 ? best : '1:1';
}

function sizeValue() {
  if (el('ratio').value === 'custom' && customSize) return customSize;
  const ratio = ratios.find((r) => r[0] === el('ratio').value);
  return ratio ? ratio[1] * scale + 'x' + ratio[2] * scale : 'auto';
}

function restoreOutputOptions(options) {
  pendingRatioCheck = null;
  const size = options.size || 'auto';
  let selectedRatio = 'auto';
  customSize = '';
  count = [1, 2, 3].includes(options.count) ? options.count : 1;
  scale = 1;
  for (const factor of [1, 2, 4]) {
    const match = ratios.find((r) => r[1] * factor + 'x' + r[2] * factor === size);
    if (match) { selectedRatio = match[0]; scale = factor; break; }
  }
  if (selectedRatio === 'auto' && /^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size)) {
    customSize = size;
    selectedRatio = 'custom';
  }
  followDocumentRatio = selectedRatio === 'auto' || options.followDocumentRatio === true;
  markButtons('count', count);
  updateRatio();
  el('ratio').value = selectedRatio;
  updateRatio();
}

function promptCount() {
  el('prompt-count').textContent = el('prompt').value.length + ' / 6000';
}

function saveDrafts() {
  clearTimeout(draftTimer);
  if (!user) return;
  promptsByMode[mode] = el('prompt').value;
  const counts = Object.assign({}, missingRefs);
  Object.keys(refsByMode).forEach((kind) => {
    if (refsByMode[kind].length) counts[kind] = refsByMode[kind].length + (counts[kind] || 0);
  });
  try {
    sessionStorage.setItem('pswb-drafts-' + user, JSON.stringify({
      mode, prompts: promptsByMode, pages: el('series-lines').value, refs: counts, seriesLayout:el('series-layout').value,
      options: { count, size: sizeValue(), followDocumentRatio }
    }));
  } catch (ignored) {}
}

function draftChanged() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDrafts, 250);
  if (mode === 'series' && Number(el('series-page-refs').dataset.length || 0) !== Math.min(seriesLines().length,8)) renderSeriesReferences();
  updateCreation();
}

function restoreDrafts() {
  const stored = priorIntent('pswb-drafts-' + user);
  if (!stored || !Object.prototype.hasOwnProperty.call(modes, stored.mode)) return;
  mode = stored.mode;
  Object.keys(modes).forEach((kind) => {
    if (stored.prompts && typeof stored.prompts[kind] === 'string') promptsByMode[kind] = stored.prompts[kind].slice(0, 6000);
    if (stored.refs && Number.isInteger(stored.refs[kind]) && stored.refs[kind] > 0) {
      missingRefs[kind] = Math.min(stored.refs[kind], modes[kind].maxRefs || 0);
    }
  });
  el('prompt').value = promptsByMode[mode] || '';
  el('series-lines').value = typeof stored.pages === 'string' ? stored.pages : '';
  el('series-layout').value = stored.seriesLayout === 'document' ? 'document' : 'new';
  if (stored.options) restoreOutputOptions(stored.options);
  updateMode();
}

window.addEventListener('pagehide', saveDrafts);

function setPrompt(v) {
  el('prompt').value = v;
  promptCount();
  draftChanged();
}

function syncModeGrid() {
  Array.from(el('mode-grid').querySelectorAll('.mode-tile')).forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
  });
}

function renderPsCapsule() {
  const capsule = el('read');
  const textNode = el('source');
  if (!hostMajor) {
    capsule.dataset.state = 'idle';
    textNode.textContent = hostHint;
    capsule.title = hostHint;
    return;
  }
  const requireSelection = mode === 'retouch';
  if (lastPsStatus && lastPsStatus.connected && lastPsStatus.document) {
    const doc = lastPsStatus.document;
    const hasSel = Boolean(lastPsStatus.hasSelection);
    const needWarn = requireSelection && !hasSel;
    capsule.dataset.state = needWarn ? 'warn' : 'ok';
    const summary = mode === 'split' && el('split-source').value !== 'layer'
      ? '当前文档 · ' + doc.name
      : doc.name + ' · ' + (doc.layerName || '当前图层') + (hasSel ? ' · 已有选区' : needWarn ? ' · 请建立选区' : '');
    textNode.textContent = summary;
    capsule.title = summary + '（点击刷新）';
    return;
  }
  if (lastPsStatus && lastPsStatus.error) {
    capsule.dataset.state = 'warn';
    textNode.textContent = lastPsStatus.error;
    capsule.title = lastPsStatus.error;
    return;
  }
  capsule.dataset.state = 'idle';
  const idleHint = mode === 'retouch'
    ? '生成时读取 PS 当前选区 · 点击检查'
    : mode === 'split'
      ? (el('split-source').value === 'layer' ? '读取选中图层并打开新副本 · 点击检查' : '读取当前文档并打开新副本 · 点击检查')
      : mode === 'cutout'
        ? '处理 PS 当前活动图层 · 点击检查'
        : 'Photoshop 已就绪 · 点击读取当前文档';
  textNode.textContent = idleHint;
  capsule.title = idleHint;
}

function updateMode() {
  const spec = modes[mode];
  el('mode').value = mode;
  syncModeGrid();
  el('ref-block').hidden = !spec.maxRefs;
  el('ref-block').open = ['reference', 'batch', 'series'].includes(mode) || Boolean(missingRefs[mode]) || references().length > 0;
  el('count-row').hidden = !spec.candidates;
  el('split-source-row').hidden = mode !== 'split';
  el('prompt-block').hidden = mode === 'cutout' || mode === 'split';
  el('series-row').hidden = mode !== 'series';
  el('image-parameters').hidden = mode === 'cutout' || mode === 'split';
  el('size-row').hidden = el('ratio-row').hidden = mode === 'cutout' || mode === 'split';
  el('prompt-label').textContent = mode === 'series' ? '共用提示词（选填）' : '提示词';
  el('prompt').placeholder = spec.placeholder || '';
  el('ref-heading').textContent = mode === 'batch'
    ? '待处理图片'
    : mode === 'series' ? '可供各页选择的参考图' : '参考图' + (mode === 'retouch' ? '（选填）' : '');
  updateRefHelp();
  renderPsCapsule();
  el('writer-instruction').value = writerState().instruction;
  renderRefs();
  promptCount();
  buttons();
}

function renderRefs() {
  const node = el('ref-list'),
    files = references();
  node.textContent = '';
  el('ref-restore').hidden = !missingRefs[mode];
  el('ref-restore-text').textContent = missingRefs[mode] ? '上次的 ' + missingRefs[mode] + ' 张附件需要重新添加。' : '';
  el('ref-count').textContent = files.length + ' / ' + (modes[mode].maxRefs || 0);
  files.forEach((file, index) => {
    const item = document.createElement('div'),
      img = document.createElement('img'),
      name = document.createElement('span'),
      remove = document.createElement('button');
    item.className = 'ref-item';
    name.className = 'ref-name';
    name.textContent = (files.length > 1 ? (index + 1) + '. ' : '') + file.name;
    name.title = file.name;
    img.alt = '';
    img.src = file.jobId ? file.url : 'data:' + file.mime + ';base64,' + file.data;
    remove.type = 'button';
    remove.className = 'link';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', '移除 ' + file.name);
    remove.onclick = () => {
      if (!busy) {
        if (mode === 'series') seriesReferences = seriesReferences.map(refs => refs.filter(ref => ref !== file));
        files.splice(index, 1);
        saveDrafts();
        renderRefs();
        buttons();
      }
    };
    item.appendChild(img);
    item.appendChild(name);
    if (files.length > 1) {
      const orderBox = document.createElement('div');
      orderBox.className = 'ref-order-btns';
      const move = (delta) => {
        if (busy) return;
        const targetIndex = index + delta;
        if (targetIndex < 0 || targetIndex >= files.length) return;
        const swapped = files[targetIndex];
        files[targetIndex] = files[index];
        files[index] = swapped;
        saveDrafts();
        renderRefs();
      };
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'ref-order-btn';
      up.textContent = '↑';
      up.title = '上移';
      up.setAttribute('aria-label', '上移 ' + file.name);
      up.disabled = busy || index === 0;
      up.onclick = () => move(-1);
      const down = document.createElement('button');
      down.type = 'button';
      down.className = 'ref-order-btn';
      down.textContent = '↓';
      down.title = '下移';
      down.setAttribute('aria-label', '下移 ' + file.name);
      down.disabled = busy || index === files.length - 1;
      down.onclick = () => move(1);
      orderBox.appendChild(up);
      orderBox.appendChild(down);
      item.appendChild(orderBox);
    }
    item.appendChild(remove);
    node.appendChild(item);
  });
  renderWriterReferences();
  if (mode === 'series') renderSeriesReferences();
}

function writerState() {
  return writerByMode[mode] || (writerByMode[mode] = { instruction: '', include: false, files: [], roles: new WeakMap() });
}

function collectWriterReferences() {
  const state = writerState();
  const files = state.include ? references().concat(state.files) : state.files.slice();
  return files.map((file) => {
    if (!writerReferenceIds.has(file)) writerReferenceIds.set(file, newRequestId());
    return { file, role: state.roles.get(file) || 'general', id: writerReferenceIds.get(file) };
  });
}

function writerSnapshot() {
  return {
    instruction: el('writer-instruction').value.trim(),
    refs: collectWriterReferences()
  };
}

function writerSignature(writer) {
  return JSON.stringify([writer.instruction, writer.refs.map((ref) => [ref.id, ref.role])]);
}

function renderWriterReferences() {
  const state = writerState(), composeFiles = references(), refs = collectWriterReferences();
  el('writer-include-row').hidden = !composeFiles.length;
  el('writer-include').checked = state.include;
  el('writer-count').textContent = '写词时发送的参考图 ' + refs.length + ' / 8';
  const list = el('writer-refs');
  list.textContent = '';
  refs.forEach(({ file, role }, index) => {
    const row = document.createElement('div'), img = document.createElement('img');
    const control = document.createElement('div'), name = document.createElement('span'), select = document.createElement('select');
    row.className = 'ref-item';
    img.alt = '';
    img.src = file.jobId ? file.url : 'data:' + file.mime + ';base64,' + file.data;
    name.className = 'ref-name';
    name.textContent = (index + 1) + '. ' + file.name;
    name.title = file.name;
    control.className = 'writer-ref-control';
    select.setAttribute('aria-label', '参考图 ' + (index + 1) + ' 的角色');
    Object.keys(writerRoles).forEach((key) => select.add(new Option(writerRoles[key], key)));
    select.value = role;
    select.onchange = () => state.roles.set(file, select.value);
    control.appendChild(name);
    control.appendChild(select);
    row.appendChild(img);
    row.appendChild(control);
    if (state.files.includes(file)) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link';
      remove.textContent = '移除';
      remove.onclick = () => {
        if (busy) return;
        state.files = state.files.filter((item) => item !== file);
        renderWriterReferences();
        buttons();
      };
      row.appendChild(remove);
    }
    list.appendChild(row);
  });
}

el('writer-instruction').oninput = () => {
  writerState().instruction = el('writer-instruction').value;
  updateCreation();
};
el('writer-include').onchange = () => {
  writerState().include = el('writer-include').checked;
  renderWriterReferences();
  buttons();
};
el('writer-add-files').onclick = () => {
  if (!busy) el('writer-files').click();
};
el('writer-files').onchange = (event) => {
  const chosen = Array.from(event.target.files || []);
  event.target.value = '';
  if (!chosen.length) return;
  action(async () => {
    const state = writerState(), accountRevision = revision;
    const current = collectWriterReferences().map((ref) => ref.file);
    if (current.length + chosen.length > 8) throw Error('写词最多使用 8 张参考图。');
    const total = current.reduce((sum, file) => sum + (file.jobId ? 0 : referenceBytes(file)), 0);
    if (total + chosen.reduce((sum, file) => sum + file.size, 0) > 24 * 1024 * 1024) {
      throw Error('写词参考图合计最多 24 MiB。');
    }
    const files = await Promise.all(chosen.map(readReferenceFile));
    if (revision !== accountRevision) return;
    state.files.push(...files);
    renderWriterReferences();
  });
};

function renderModeHelp() {
  const instructions={
    generate:'输入成图要求并选画幅。结果页可选候选、保存，或把已生成图片置入当前打开的 PS 文档。',
    reference:'从文件或 PS 添加参考图，按要引用的顺序排列。选“当前层 · 选区矩形”只读取该层局部，透明边缘会保留。',
    retouch:'先在 PS 建立选区，读取画布后描述修改内容。回贴沿用提交时的文档、选区和蒙版。',
    split:'指定物件可逐行填写。全自动模式拆分背景、物件和可编辑文字。生成画幅用于模型素材，分层副本沿用原 PSD 的画布。',
    cutout:'在 PS 多选像素图层或智能对象，点击抠图。每层独立生成可编辑蒙版，完成后在结果中核对各层。',
    series:'填写套系的共用要求和逐页内容，再为各页指定参考图。生成结果可按页查看和排版。',
    batch:'添加多张待处理图，填写共用要求。成功项可先保存或置入其他文档，失败项按输入核对。'
  };
  el('mode-help').textContent=instructions[mode] || '';
  const info=el('model-support');
  info.hidden=mode==='cutout';
  if (info.hidden) return;
  const saved=getSelection('image');
  const provider=getProviders().find(p=>p.id===saved.providerId);
  const caps=provider?.models?.find(m=>m.id===saved.model)?.limits;
  if (mode==='split') {
    const field=el('split-size'), sizes=caps?.sizes || [];
    const choices=sizes.length ? sizes : ['custom'];
    if (field.dataset.options!==choices.join(',')) {
      const value=field.value;
      field.options.length=1;
      for (const size of choices) field.appendChild(new Option(size==='custom'?'自填支持的尺寸':size.replace('x',' × '),size));
      field.value=choices.includes(value)?value:'auto';
      field.dataset.options=choices.join(',');
    }
    el('split-background-row').hidden=!splitElements().length;
    el('split-custom-size').hidden=field.value!=='custom';
  }
  const notes=[];
  if (caps?.maxRefs!==undefined) notes.push('参考图最多 '+caps.maxRefs+' 张');
  if (caps?.edit!==undefined) notes.push('图片编辑'+(caps.edit?'可用':'不支持'));
  if (caps?.transparent!==undefined) notes.push('透明输出'+(caps.transparent?'可用':'不支持'));
  if (caps?.sizes?.length) notes.push('支持尺寸 '+caps.sizes.join('、'));
  info.textContent=notes.length?'模型目录声明：'+notes.join('，')+'。未列出的能力待验证。':'模型目录未声明此模型的编辑、透明输出及尺寸能力。';
}

function estimate() {
  if (mode === 'cutout') return '在 PS 中多选像素层或智能对象，再提交逐层抠图。每个成功项保留原层并建立可编辑蒙版。';
  if (mode === 'split') {
    const names=splitElements();
    if (names.length) return '识图 1 次。各物件与所选底图各生成 1 次。';
    return (el('split-source').value === 'auto' ? '已有图层直接保留。合并稿' : '') +
      '全自动识图 1 次。底图和每个透明元素各生成 1 次，文字在 Photoshop 中建立。';
  }
  const n = mode === 'series' ? seriesLines().length : mode === 'batch' ? references().length : count;
  if (!n) return '';
  const scope = mode === 'retouch' ? '选区与蒙版' : mode === 'batch' ? n + ' 张原图' :
    mode === 'series' ? n + ' 张套图' : mode === 'reference' ? references().length + ' 张参考图' : '';
  return (scope ? scope + ' · ' : '') + '预计 ' + n + ' 次生图';
}

function splitElements() {
  return el('split-elements').value.split(/\r?\n/).map(item=>item.trim()).filter(Boolean);
}

function splitSize() {
  const value=el('split-size').value;
  return value==='custom' ? el('split-custom-size').value.trim().replace(/[×X]/g,'x') : value;
}

function seriesLines() {
  return el('series-lines')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function renderSeriesReferences() {
  const list = el('series-page-refs'), files = references(), length = Math.min(seriesLines().length,8);
  const opened = Array.from(list.children).map(details => details.open);
  list.dataset.length = String(length);
  list.textContent = '';
  list.hidden = !files.length || !length;
  if (list.hidden) return;
  for (let i = 0; i < length; i++) {
    const details = document.createElement('details'), summary = document.createElement('summary');
    details.open = Boolean(opened[i]);
    details.appendChild(summary);
    const labelSelection = () => {
      const count = seriesReferences[i]?.length || 0;
      summary.textContent = '第 ' + (i + 1) + ' 页参考图 · ' + (count ? '已选 ' + count + ' 张' : '未选');
    };
    files.forEach((file,index) => {
      const label = document.createElement('label'), checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(seriesReferences[i]?.includes(file));
      checkbox.onchange = () => {
        const refs = seriesReferences[i] || [];
        seriesReferences[i] = checkbox.checked ? [...refs,file] : refs.filter(ref => ref !== file);
        labelSelection();
      };
      label.appendChild(checkbox);
      label.appendChild(document.createTextNode((index + 1) + '. ' + file.name));
      details.appendChild(label);
    });
    labelSelection();
    list.appendChild(details);
  }
}

el('series-layout').onchange = draftChanged;

function fillSeriesPrompts(result) {
  if (mode !== 'series') {
    promptsByMode[mode] = el('prompt').value;
    mode = 'series';
    updateMode();
  }
  setPrompt(result.common);
  el('series-lines').value = result.pages.join('\n');
  saveDrafts();
  buttons();
}

function finishSeriesRewrite() {
  if (!pendingSeriesRewrite) return;
  const pending = pendingSeriesRewrite;
  const job = jobs.find((entry) => entry.id === pending.id);
  if (!job || runningJob(job)) return;
  pendingSeriesRewrite = null;
  if (!job.seriesPrompt) {
    notice(job.error || job.message, true);
    return;
  }
  if (mode === 'series' && view === 'compose' && savedConfig === pending.config &&
      !dirty && !nativeDraftField && el('editor').hidden && el('library').hidden &&
      el('prompt').value === pending.common && el('series-lines').value === pending.pages &&
      writerSignature(writerSnapshot()) === pending.writer) {
    fillSeriesPrompts(job.seriesPrompt);
    notice('已分别填入共用提示词和 ' + job.seriesPrompt.pages.length + ' 张套系提示词。');
  } else {
    notice('套系提示词已整理，可在结果中查看并填入。');
  }
}

// Floating Toast Notice: auto-dismisses normal feedback, keeps errors visible
function notice(text, error = false) {
  clearTimeout(toastTimer);
  undoRecipe = null;
  el('undo-recipe').hidden = true;
  el('notice-text').textContent = text;
  el('notice').hidden = !text;
  el('notice').classList.toggle('error', Boolean(error));
  if (text && !error) {
    toastTimer = setTimeout(() => {
      if (!undoRecipe && !el('notice').classList.contains('error')) {
        el('notice').hidden = true;
        el('notice-text').textContent = '';
      }
    }, 3400);
  }
}

el('notice-close').onclick = () => notice('');

// Canonical base normalization for form validation
function catalogBase(address) {
  let raw = address.trim();
  if (!raw || /[\s\\?#]/.test(raw)) return '';
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
    if (/^(?:\/|https?:)/i.test(raw)) return '';
    const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw);
    raw = (local ? 'http://' : 'https://') + raw;
  }
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
      return '';
    }
    const prefix = url.pathname
      .replace(/\/+$/, '')
      .replace(/\/(?:models|chat\/completions|images\/(?:generations|edits|variations)|responses|embeddings|completions)$/i, '');
    url.pathname = /\/v\d+(?:\.\d+)*(?:[a-z][a-z\d]*)?(?:\/|$)/i.test(prefix) ? prefix : prefix + '/v1';
    return url.href;
  } catch (ignored) {
    return '';
  }
}

function getProviders() {
  return loadedSettings && Array.isArray(loadedSettings.providers) ? loadedSettings.providers : [];
}

function getSelection(role) {
  if (loadedSettings && loadedSettings.selection && loadedSettings.selection[role]) {
    return {
      providerId: loadedSettings.selection[role].providerId || '',
      model: loadedSettings.selection[role].model || ''
    };
  }
  const legacy = loadedSettings && loadedSettings[role];
  return {
    providerId: (legacy && legacy.providerId) || '',
    model: (legacy && legacy.model) || ''
  };
}

function modelsForRole(models, role, showAll) {
  const targetKind = role === 'image' ? 'image' : 'text';
  const rows = Array.isArray(models) ? models : [];
  if (showAll) return rows;
  return rows.filter((m) => m.kind === targetKind || m.kind === 'both' || m.kind === 'unknown');
}

function strictModelsForRole(models, role) {
  const targetKind = role === 'image' ? 'image' : 'text';
  const rows = Array.isArray(models) ? models : [];
  return rows.filter((m) => m.kind === targetKind || m.kind === 'both');
}

function compactModelsForSave(models, pinnedIds) {
  const limit = 240;
  const rows = Array.isArray(models) ? models : [];
  const known = Object.create(null);
  rows.forEach((m) => {
    if (m && typeof m.id === 'string' && m.id.trim() && (!known[m.id] || known[m.id].kind === 'unknown')) {
      known[m.id] = m;
    }
  });
  const picked = [];
  const seen = {};
  (pinnedIds || []).forEach((raw) => {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen[id] || picked.length >= limit) return;
    seen[id] = true;
    const row=known[id];
    picked.push({id,kind:row?.kind || 'unknown',...(row?.limits && {limits:row.limits})});
  });
  const rank = (k) => (k === 'image' || k === 'text' || k === 'both' ? 0 : k === 'unknown' ? 1 : 2);
  const sorted = rows.slice().sort((a, b) => rank(a.kind) - rank(b.kind));
  for (let i = 0; i < sorted.length && picked.length < limit; i++) {
    const item = sorted[i];
    if (!item || typeof item.id !== 'string' || !item.id.trim() || seen[item.id]) continue;
    seen[item.id] = true;
    picked.push({id:item.id.trim(),kind:item.kind || 'unknown',...(item.limits && {limits:item.limits})});
  }
  return picked;
}

// Populate quick model switchers in Compose & Agent tabs
function renderQuickSwitchers() {
  const providers = getProviders();
  const isPlatform = Boolean(loadedSettings && loadedSettings.platform);
  [
    ['image', el('quick-image-select'), '生图模型'],
    ['vision', el('quick-vision-select'), '文本 / 视觉模型']
  ].forEach((entry) => {
    const role = entry[0], select = entry[1], roleTitle = entry[2];
    select.options.length = 0;
    if (isPlatform) {
      const m = loadedSettings[role] && loadedSettings[role].model;
      labelOption(select, '__platform__', '平台托管 · ' + (m || roleTitle));
      select.disabled = true;
      return;
    }
    select.disabled = busy;
    const current = getSelection(role);
    const legacyRole = loadedSettings && loadedSettings[role];
    let matchedValue = '';

    if (!providers.length) {
      if (legacyRole && legacyRole.model && legacyRole.hasKey) {
        labelOption(select, '__legacy__', legacyRole.model);
        matchedValue = '__legacy__';
      } else {
        labelOption(select, '', '尚未配置' + roleTitle + '（点击右侧设置）');
      }
      labelOption(select, '__manage__', '＋ 添加 API 服务商…');
      select.value = matchedValue;
      return;
    }

    if (!current.providerId || !current.model) {
      labelOption(select, '', '未选定' + roleTitle + '（展开选择）');
    }

    providers.forEach((prov) => {
      const group = document.createElement('optgroup');
      group.label = prov.name + (prov.hasKey ? '' : '（未填 Key）');
      const candidates = modelsForRole(prov.models, role, false);
      const seen = {};
      if (current.providerId === prov.id && current.model) {
        const val = prov.id + '\t' + current.model;
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = current.model;
        group.appendChild(opt);
        seen[current.model] = true;
        matchedValue = val;
      }
      candidates.forEach((item) => {
        if (seen[item.id]) return;
        seen[item.id] = true;
        const opt = document.createElement('option');
        opt.value = prov.id + '\t' + item.id;
        opt.textContent = item.id;
        group.appendChild(opt);
      });
      if (!group.children.length) {
        const opt = document.createElement('option');
        opt.value = '__pick__:' + prov.id;
        opt.textContent = '在「' + prov.name + '」中拉取或输入模型…';
        group.appendChild(opt);
      }
      select.appendChild(group);
    });

    labelOption(select, '__manage__', '⚙ 管理服务商与更多模型…');
    select.value = matchedValue || '';
  });
}

function handleQuickSwitch(role, selectEl) {
  const raw = selectEl.value;
  if (!raw) return;
  if (raw === '__manage__' || raw.indexOf('__pick__:') === 0) {
    const provId = raw.indexOf('__pick__:') === 0 ? raw.slice('__pick__:'.length) : '';
    renderQuickSwitchers();
    returnToAgent = role === 'vision' && view === 'agent';
    openSettingsView('api', { focusVision: role === 'vision', focusImage: role === 'image' });
    if (provId) {
      el(role === 'image' ? 'sel-image-provider' : 'sel-vision-provider').value = provId;
      checkSelectionDirty();
      rolePickers[role].open(true);
    }
    return;
  }
  const parts = raw.split('\t');
  if (parts.length !== 2) {
    renderQuickSwitchers();
    return;
  }
  const providerId = parts[0], modelId = parts[1];
  action(async () => {
    const payload = { selection: {} };
    payload.selection[role] = { providerId, model: modelId };
    try {
      const data = await api('/api/settings', 'PUT', payload);
      useSettings(data, activePreset);
      notice('已切换' + (role === 'image' ? '生图' : '文本') + '模型为 ' + modelId);
    } catch (err) {
      renderQuickSwitchers();
      try {
        const fresh = await api('/api/state', 'GET', undefined, activePreset);
        if (fresh && fresh.account && fresh.account.signedIn && fresh.account.username === user) {
          useSettings(fresh, activePreset);
        }
      } catch (ignored) {}
      throw err;
    }
  });
}

el('quick-image-select').onchange = () => handleQuickSwitch('image', el('quick-image-select'));
el('quick-vision-select').onchange = () => handleQuickSwitch('vision', el('quick-vision-select'));
el('quick-image-manage').onclick = () => {
  returnToAgent = false;
  openSettingsView('api', { focusImage: true });
};

// Searchable Model Picker for Role Assignment in Settings Page
function createRolePicker(role) {
  const prefix = 'sel-' + role + '-';
  const provSelect = el(prefix + 'provider');
  const modelInput = el(prefix + 'model');
  const toggleBtn = el('pick-' + role + '-model-btn');
  const box = el(prefix + 'picker');
  const search = el(prefix + 'search');
  const allCheck = el(prefix + 'all');
  const choices = el(prefix + 'choices');
  const status = el(prefix + 'status');
  const kindLabels = {
    image: '生图',
    text: '文本',
    both: '生图 / 文本',
    other: '其他',
    unknown: '未标明'
  };
  let loading = false, limit = 60;

  function activeProvider() {
    const id = provSelect.value;
    return getProviders().find((p) => p.id === id) || null;
  }

  function show(openState) {
    box.hidden = !openState;
    toggleBtn.setAttribute('aria-expanded', String(openState));
    toggleBtn.textContent = openState ? '收起模型目录' : '从目录选模型';
  }

  function render() {
    choices.textContent = '';
    if (box.hidden) return;
    const prov = activeProvider();
    if (!prov) {
      status.textContent = '请先选择一个已添加的服务商，或点击下方「＋ 添加」。';
      return;
    }
    const rows = Array.isArray(prov.models) ? prov.models : [];
    if (!rows.length && !loading) {
      status.textContent = '尚未缓存「' + prov.name + '」的模型目录，点击「拉取最新」即可读取。';
      return;
    }
    const q = search.value.trim().toLowerCase();
    const list = rows.filter((row) => {
      if (q) return row.id.toLowerCase().indexOf(q) !== -1;
      if (allCheck.checked) return true;
      const targetKind = role === 'image' ? 'image' : 'text';
      return row.kind === targetKind || row.kind === 'both' || row.kind === 'unknown';
    });
    const frag = document.createDocumentFragment();
    list.slice(0, limit).forEach((row) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.model = row.id;
      btn.setAttribute('aria-pressed', String(row.id === modelInput.value.trim()));
      const span = document.createElement('span');
      span.textContent = row.id;
      const tag = document.createElement('small');
      tag.textContent = kindLabels[row.kind] || kindLabels.unknown;
      btn.appendChild(span);
      btn.appendChild(tag);
      frag.appendChild(btn);
    });
    if (!list.length) {
      const empty = document.createElement('small');
      empty.className = 'muted block-note';
      empty.textContent = q ? '无匹配模型，可直接手动输入模型 ID。' : '当前筛选无结果，可勾选「显示全部类型」或手动输入。';
      frag.appendChild(empty);
    } else if (list.length > limit) {
      const more = document.createElement('button');
      more.type = 'button';
      more.dataset.more = '1';
      more.textContent = '加载更多（已显示 ' + limit + ' / ' + list.length + '）';
      frag.appendChild(more);
    }
    choices.appendChild(frag);
  }

  async function refresh() {
    const prov = activeProvider();
    if (!prov) {
      status.textContent = '请先选择服务商。';
      return;
    }
    if (!prov.hasKey) {
      status.textContent = '该服务商尚未保存 API Key，请先在下方列表编辑补充 Key。';
      return;
    }
    loading = true;
    status.textContent = '正在连接「' + prov.name + '」读取模型目录…';
    try {
      const res = await api('/api/models', 'POST', { providerId: prov.id, baseUrl: prov.baseUrl });
      prov.models = res.models || [];
      limit = 60;
      status.textContent = '✓ 已拉取 ' + prov.models.length + ' 个模型（' + res.latencyMs + ' ms）';
      render();
      renderQuickSwitchers();
      renderProviderList();
    } catch (err) {
      status.textContent = (err.message || '读取失败') + '（可手动输入模型 ID）';
    } finally {
      loading = false;
    }
  }

  function open(autoFetch) {
    show(true);
    const prov = activeProvider();
    render();
    if (prov && (!prov.models || !prov.models.length || autoFetch)) {
      refresh();
    }
    search.focus();
  }

  toggleBtn.onclick = () => {
    if (box.hidden) open(false);
    else show(false);
  };
  el(prefix + 'refresh').onclick = refresh;
  search.oninput = allCheck.onchange = () => {
    limit = 60;
    render();
  };
  choices.onclick = (event) => {
    const btn = event.target && event.target.closest ? event.target.closest('button') : null;
    if (!btn || busy) return;
    if (btn.dataset.more) {
      limit += 60;
      render();
      return;
    }
    modelInput.value = btn.dataset.model;
    show(false);
    checkSelectionDirty();
  };
  provSelect.onchange = () => {
    limit = 60;
    status.textContent = '';
    if (!provSelect.value) modelInput.value = '';
    else {
      const prov = activeProvider();
      if (prov && !modelInput.value.trim() && prov.models && prov.models.length) {
        const preferred = strictModelsForRole(prov.models, role);
        if (preferred.length) modelInput.value = preferred[0].id;
      }
    }
    if (!box.hidden) render();
    checkSelectionDirty();
  };
  modelInput.oninput = () => {
    if (!box.hidden) render();
    checkSelectionDirty();
  };

  return { open, close: () => show(false), render };
}

const rolePickers = {
  image: createRolePicker('image'),
  vision: createRolePicker('vision')
};

function currentSelectionSnapshot() {
  return JSON.stringify([
    el('sel-image-provider').value,
    el('sel-image-model').value.trim(),
    el('sel-vision-provider').value,
    el('sel-vision-model').value.trim()
  ]);
}

function membershipLocked(data = loadedSettings) {
  return Boolean(data && data.account && data.account.signedIn && data.account.membership && !data.account.canUseCustomApi);
}

function lockedApiUrl(data = loadedSettings) {
  return data && data.account && data.account.lockedBaseUrl || '';
}

async function refreshMembership() {
  if (!membership || !user || refreshMembership.pending) return;
  refreshMembership.pending = true;
  try {
    const data = await api('/api/state');
    if (!data.account || data.account.username !== user || !loadedSettings) return;
    const previous = loadedSettings.account;
    const next = data.account;
    const changed = previous.lockedBaseUrl !== next.lockedBaseUrl
      || previous.canUseCustomApi !== next.canUseCustomApi
      || previous.effectivePlan !== next.effectivePlan;
    if (changed) useSettings(data, activePreset);
    else {
      loadedSettings.account = next;
      paintMembership(next);
    }
  } finally {
    refreshMembership.pending = false;
  }
}

async function reloadLockedSettings() {
  if (!membership || !user) return;
  const data = await api('/api/state');
  if (!data.account || data.account.username !== user) return;
  useSettings(data, activePreset);
  if (!el('provider-form').hidden && membershipLocked() && lockedApiUrl()) el('prov-url').value = lockedApiUrl();
}

function checkSelectionDirty() {
  if (!loadedSettings || loadedSettings.platform || membershipLocked()) {
    dirty = false;
  } else {
    dirty = currentSelectionSnapshot() !== savedConfig || !el('provider-form').hidden;
  }
  const assignChanged = loadedSettings && !loadedSettings.platform && !membershipLocked() && currentSelectionSnapshot() !== savedConfig;
  el('selection-dirty-hint').hidden = !assignChanged;
  el('reset-selection-btn').hidden = !assignChanged;
  buttons();
}

function populateAssignmentControls() {
  const providers = getProviders();
  const selImg = getSelection('image');
  const selVis = getSelection('vision');
  [
    [el('sel-image-provider'), selImg.providerId, '不使用 / 请选择服务商'],
    [el('sel-vision-provider'), selVis.providerId, '不启用文本模型']
  ].forEach((pair) => {
    const select = pair[0], currentId = pair[1], emptyText = pair[2];
    select.options.length = 0;
    labelOption(select, '', emptyText);
    providers.forEach((p) => {
      labelOption(select, p.id, p.name + (p.hasKey ? '' : '（未填 Key）'));
    });
    select.value = providers.some((p) => p.id === currentId) ? currentId : '';
  });
  el('sel-image-model').value = el('sel-image-provider').value ? selImg.model : '';
  el('sel-vision-model').value = el('sel-vision-provider').value ? selVis.model : '';
  savedConfig = currentSelectionSnapshot();
  checkSelectionDirty();
}

el('save-selection-btn').onclick = () => {
  action(async () => {
    const imgProv = el('sel-image-provider').value;
    const imgModel = el('sel-image-model').value.trim();
    const visProv = el('sel-vision-provider').value;
    const visModel = el('sel-vision-model').value.trim();
    if (imgProv && !imgModel) throw Error('请填写或从目录选择生图模型 ID。');
    if (visProv && !visModel) throw Error('请填写或从目录选择文本 / 视觉模型 ID，或将服务商设为「不启用」。');
    const data = await api('/api/settings', 'PUT', {
      selection: {
        image: imgProv ? { providerId: imgProv, model: imgModel } : { providerId: '', model: '' },
        vision: visProv ? { providerId: visProv, model: visModel } : { providerId: '', model: '' }
      }
    });
    useSettings(data, activePreset);
    if (returnToAgent) {
      returnToAgent = false;
      showView('agent');
    }
    notice('默认模型指派已保存。');
  });
};

el('reset-selection-btn').onclick = () => {
  if (!loadedSettings) return;
  populateAssignmentControls();
  rolePickers.image.close();
  rolePickers.vision.close();
  notice('已恢复已保存的模型指派。');
};

// Provider List & Add/Edit Form
function invalidateProvDraftCatalog() {
  providerDraftModels = [];
  el('prov-quick-assign').hidden = true;
  el('prov-test-status').textContent = '';
  el('prov-test-status').className = 'muted';
}

// Bind a manually typed API Key to the canonical base URL so changing sites never leaks it.
function checkProvDraftKeyBinding() {
  const keyField = el('prov-key');
  if (!keyField.value) return true;
  const base = catalogBase(el('prov-url').value);
  if (!base) {
    if (provKeyBoundBase !== null) {
      keyField.value = '';
      provKeyBoundBase = null;
      invalidateProvDraftCatalog();
      el('prov-test-status').className = 'err';
      el('prov-test-status').textContent = '接口地址已更改，已清空刚才输入的 Key，请为新地址重新填写。';
      return false;
    }
    return true;
  }
  if (provKeyBoundBase === null) {
    provKeyBoundBase = base;
    return true;
  }
  if (provKeyBoundBase !== base) {
    keyField.value = '';
    provKeyBoundBase = null;
    invalidateProvDraftCatalog();
    el('prov-test-status').className = 'err';
    el('prov-test-status').textContent = '接口地址已更改，已清空刚才输入的 Key，请为新地址重新填写。';
    return false;
  }
  return true;
}

function closeProviderEditor() {
  ++provSessionSeq;
  ++provTestSeq;
  provKeyBoundBase = null;
  el('provider-form').hidden = true;
  el('prov-id').value = '';
  el('prov-name').value = '';
  el('prov-url').value = '';
  el('prov-key').value = '';
  el('prov-key').type = 'password';
  el('prov-key-toggle').textContent = '显示';
  el('prov-key-toggle').setAttribute('aria-pressed', 'false');
  el('prov-clear-key').checked = false;
  el('prov-clear-key-row').hidden = true;
  el('prov-test-btn').disabled = busy;
  invalidateProvDraftCatalog();
  renderProviderList();
  checkSelectionDirty();
}

function populateQuickAssignSelects(models, editingId) {
  const imgSel = el('prov-assign-image');
  const visSel = el('prov-assign-vision');
  imgSel.options.length = 0;
  visSel.options.length = 0;
  const imgModels = modelsForRole(models, 'image', false);
  const visModels = modelsForRole(models, 'vision', false);
  const strictImg = strictModelsForRole(models, 'image');
  const strictVis = strictModelsForRole(models, 'vision');
  const hasExistingImage = Boolean(getSelection('image').providerId && getSelection('image').model);
  const hasExistingVision = Boolean(getSelection('vision').providerId && getSelection('vision').model);

  labelOption(imgSel, '', editingId ? '保持当前默认生图模型不变' : (hasExistingImage ? '不更改当前默认生图模型' : '暂不指派'));
  imgModels.forEach((m) => labelOption(imgSel, m.id, m.id));
  if (!editingId && !hasExistingImage && strictImg.length) imgSel.value = strictImg[0].id;
  else imgSel.value = '';

  labelOption(visSel, '', editingId ? '保持当前默认文本模型不变' : (hasExistingVision ? '不更改当前默认文本模型' : '暂不指派'));
  visModels.forEach((m) => labelOption(visSel, m.id, m.id));
  if (!editingId && !hasExistingVision && strictVis.length) visSel.value = strictVis[0].id;
  else visSel.value = '';

  el('prov-quick-assign').hidden = !models.length;
}

function openProviderEditor(prov, isClone) {
  closeProviderEditor();
  ++provSessionSeq;
  el('provider-form').hidden = false;
  if (prov && !isClone) {
    el('provider-form-title').textContent = '编辑服务商 · ' + prov.name;
    el('prov-id').value = prov.id;
    el('prov-name').value = prov.name;
    el('prov-protocol').value = prov.protocol || 'openai';
    el('prov-url').value = membershipLocked() && lockedApiUrl() ? lockedApiUrl() : prov.baseUrl;
    el('prov-key').placeholder = prov.hasKey ? '留空则沿用已加密保存的 Key' : '粘贴此服务商的 API Key';
    el('prov-clear-key-row').hidden = !prov.hasKey;
    providerDraftModels = Array.isArray(prov.models) ? prov.models.slice() : [];
    if (providerDraftModels.length) populateQuickAssignSelects(providerDraftModels, prov.id);
  } else {
    el('provider-form-title').textContent = isClone ? '复制新建服务商' : '添加 API 服务商';
    el('prov-id').value = '';
    el('prov-name').value = prov ? prov.name + ' 副本' : '';
    el('prov-protocol').value = 'openai';
    el('prov-url').value = membershipLocked() && lockedApiUrl() ? lockedApiUrl() : (prov ? prov.baseUrl : '');
    el('prov-key').placeholder = '粘贴 sk-... 密钥';
    el('prov-clear-key-row').hidden = true;
  }
  checkSelectionDirty();
  renderProviderList();
  if (el('provider-form').scrollIntoView) el('provider-form').scrollIntoView({ block: 'nearest' });
  el('prov-name').focus();
}

el('provider-add-open').onclick = () => openProviderEditor(null, false);
const grokPresetButton = el('prov-preset-grok');
if (grokPresetButton) grokPresetButton.onclick = () => {
  if (membershipLocked() && lockedApiUrl()) return;
  openProviderEditor(null, false);
  el('prov-name').value = 'xAI Grok';
  el('prov-url').value = 'https://api.x.ai/v1';
  el('prov-key').value = '';
  el('prov-key').placeholder = '粘贴你自己的 xAI API Key，不会写入项目';
};
el('provider-form-cancel').onclick = closeProviderEditor;

el('prov-key-toggle').onclick = () => {
  const show = el('prov-key').type === 'password';
  el('prov-key').type = show ? 'text' : 'password';
  el('prov-key-toggle').textContent = show ? '隐藏' : '显示';
  el('prov-key-toggle').setAttribute('aria-pressed', String(show));
};

el('prov-key').oninput = () => {
  ++provTestSeq;
  provKeyBoundBase = catalogBase(el('prov-url').value) || null;
  invalidateProvDraftCatalog();
};

el('prov-url').oninput = () => {
  ++provTestSeq;
  invalidateProvDraftCatalog();
  checkProvDraftKeyBinding();
};

el('prov-url').onchange = () => {
  const ok = checkProvDraftKeyBinding();
  const normalized = catalogBase(el('prov-url').value);
  if (normalized) el('prov-url').value = normalized;
  if (ok) checkProvDraftKeyBinding();
};

el('prov-clear-key').onchange = () => {
  ++provTestSeq;
  invalidateProvDraftCatalog();
};

el('prov-test-btn').onclick = async () => {
  if (busy) return;
  const statusEl = el('prov-test-status');
  if (!checkProvDraftKeyBinding()) return;
  const address = el('prov-url').value.trim();
  if (!address) {
    statusEl.className = 'err';
    statusEl.textContent = '请先填写 API 地址。';
    return;
  }
  const canonical = catalogBase(address);
  if (!canonical) {
    statusEl.className = 'err';
    statusEl.textContent = '请输入有效的域名或接口地址（本机支持 HTTP）。';
    return;
  }
  const key = el('prov-key').value.trim();
  if (key) provKeyBoundBase = canonical;
  const id = el('prov-id').value.trim();
  if (el('prov-clear-key').checked && !key) {
    statusEl.className = 'err';
    statusEl.textContent = '当前已勾选清除 API Key，请先取消勾选或输入新 Key。';
    return;
  }
  const payload = { baseUrl: canonical };
  if (id) payload.providerId = id;
  if (key) payload.key = key;

  const snapSession = provSessionSeq;
  const snapTicket = ++provTestSeq;
  const snapRev = revision;
  el('prov-test-btn').disabled = true;
  statusEl.className = 'muted';
  statusEl.textContent = '正在测试连接并读取模型目录（零扣费）…';

  const sameEditorContext = () =>
    snapRev === revision &&
    !el('provider-form').hidden &&
    snapSession === provSessionSeq &&
    snapTicket === provTestSeq &&
    el('prov-id').value.trim() === id &&
    catalogBase(el('prov-url').value) === canonical;

  try {
    const res = await api('/api/models', 'POST', payload);
    if (!sameEditorContext()) return;
    el('prov-url').value = res.baseUrl;
    providerDraftModels = res.models || [];
    const imgCount = providerDraftModels.filter((m) => m.kind === 'image' || m.kind === 'both').length;
    const txtCount = providerDraftModels.filter((m) => m.kind === 'text' || m.kind === 'both').length;
    statusEl.className = 'ok';
    statusEl.textContent = '✓ 连接成功（' + res.latencyMs + ' ms）· 共 ' + providerDraftModels.length +
      ' 个模型（生图 ' + imgCount + ' / 文本 ' + txtCount + '）';
    populateQuickAssignSelects(providerDraftModels, id);
  } catch (err) {
    if (!sameEditorContext()) return;
    statusEl.className = 'err';
    statusEl.textContent = '✕ ' + (err.message || '连接测试失败');
  } finally {
    if (!el('provider-form').hidden && snapSession === provSessionSeq && snapTicket === provTestSeq) {
      el('prov-test-btn').disabled = busy;
    }
  }
};

el('provider-form').onsubmit = (ev) => {
  ev.preventDefault();
  action(async () => {
    if (!checkProvDraftKeyBinding()) {
      throw Error('接口地址已更改，请为新地址重新填写 API Key 后再保存。');
    }
    const id = el('prov-id').value.trim();
    const rawUrl = el('prov-url').value.trim();
    const canonical = catalogBase(rawUrl);
    if (!canonical) throw Error('请填写有效的域名或 API 地址。');
    const typedKey = el('prov-key').value.trim();
    if (typedKey && provKeyBoundBase && provKeyBoundBase !== canonical) {
      el('prov-key').value = '';
      provKeyBoundBase = null;
      throw Error('接口地址已更改，请为新地址重新填写 API Key。');
    }
    const payload = {
      name: el('prov-name').value.trim(),
      protocol: el('prov-protocol').value,
      baseUrl: canonical
    };
    if (id) payload.id = id;
    if (el('prov-clear-key').checked) payload.clearKey = true;
    else if (typedKey) payload.key = typedKey;

    const assignImg = !el('prov-quick-assign').hidden ? el('prov-assign-image').value : '';
    const assignVis = !el('prov-quick-assign').hidden ? el('prov-assign-vision').value : '';
    if (assignImg) payload.assignImageModel = assignImg;
    if (assignVis) payload.assignVisionModel = assignVis;

    if (providerDraftModels.length) {
      const selImg = getSelection('image');
      const selVis = getSelection('vision');
      const pinned = [
        assignImg,
        assignVis,
        id && selImg.providerId === id ? selImg.model : '',
        id && selVis.providerId === id ? selVis.model : ''
      ];
      payload.models = compactModelsForSave(providerDraftModels, pinned);
    }

    const data = await api('/api/providers/save', 'POST', payload);
    closeProviderEditor();
    useSettings(data, activePreset);
    if (!configured && data.savedProviderId) {
      el('sel-image-provider').value = data.savedProviderId;
      checkSelectionDirty();
    }
    notice(id ? '服务商配置已更新。' : '已添加新的 API 服务商。');
  });
};

function clearDeleteConfirm() {
  confirmDeleteId = '';
  clearTimeout(confirmDeleteTimer);
}

async function testSavedProviderCard(prov, btn) {
  if (busy) return;
  btn.disabled = true;
  const snapRev = revision;
  const snapBase = prov.baseUrl;
  const ticket = (providerCardSeq[prov.id] || 0) + 1;
  providerCardSeq[prov.id] = ticket;
  providerCardStatus[prov.id] = { kind: 'muted', text: '正在测试连接…' };
  renderProviderList();
  try {
    const res = await api('/api/models', 'POST', { providerId: prov.id, baseUrl: prov.baseUrl });
    if (snapRev !== revision || providerCardSeq[prov.id] !== ticket) return;
    const latestProv = getProviders().find((p) => p.id === prov.id);
    if (!latestProv || latestProv.baseUrl !== snapBase) return;
    latestProv.models = res.models || [];
    providerCardStatus[prov.id] = {
      kind: 'ok',
      text: '✓ 连接正常（' + res.latencyMs + ' ms）· 已缓存 ' + latestProv.models.length + ' 个模型'
    };
    renderQuickSwitchers();
  } catch (err) {
    if (snapRev !== revision || providerCardSeq[prov.id] !== ticket) return;
    providerCardStatus[prov.id] = { kind: 'err', text: '✕ ' + (err.message || '连接失败') };
  } finally {
    if (snapRev === revision) renderProviderList();
  }
}

function renderProviderList() {
  const container = el('provider-list');
  container.textContent = '';
  const providers = getProviders();
  const selImg = getSelection('image');
  const selVis = getSelection('vision');

  if (!providers.length) {
    if (!el('provider-form').hidden) return;
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = '暂未添加服务商。点击右上角「＋ 添加」即可填入中转站、火山方舟或百炼等 OpenAI 兼容接口。';
    container.appendChild(empty);
    return;
  }

  providers.forEach((prov) => {
    const card = document.createElement('div');
    card.className = 'provider-card';

    const head = document.createElement('div');
    head.className = 'provider-card-head';
    const title = document.createElement('span');
    title.className = 'provider-title';
    title.textContent = prov.name;
    head.appendChild(title);

    const badges = document.createElement('div');
    badges.className = 'provider-badges';

    if (selImg.providerId === prov.id && selImg.model) {
      const b = document.createElement('span');
      b.className = 'in-use';
      b.textContent = '生图使用中';
      badges.appendChild(b);
    }
    if (prov.needsReconfigure) {
      const b = document.createElement('span');
      b.className = 'in-use';
      b.textContent = '地址已失效，需重填 Key';
      badges.appendChild(b);
    }
    if (selVis.providerId === prov.id && selVis.model) {
      const b = document.createElement('span');
      b.className = 'in-use';
      b.textContent = '文本使用中';
      badges.appendChild(b);
    }
    const keyBadge = document.createElement('span');
    keyBadge.className = prov.hasKey ? 'key-ok' : 'key-warn';
    keyBadge.textContent = prov.hasKey ? 'Key 已加密' : '未填 Key';
    badges.appendChild(keyBadge);
    head.appendChild(badges);
    card.appendChild(head);

    const urlLine = document.createElement('small');
    urlLine.className = 'provider-url';
    const modelCount = Array.isArray(prov.models) && prov.models.length ? ' · 已存 ' + prov.models.length + ' 个模型' : '';
    urlLine.textContent = prov.baseUrl + modelCount;
    urlLine.title = prov.baseUrl;
    card.appendChild(urlLine);

    const st = providerCardStatus[prov.id];
    if (st) {
      const stEl = document.createElement('small');
      stEl.className = 'provider-status ' + st.kind;
      stEl.textContent = st.text;
      card.appendChild(stEl);
    }

    const actions = document.createElement('div');
    actions.className = 'provider-card-actions';

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'quiet';
    testBtn.textContent = '⚡ 测试连接';
    testBtn.disabled = busy || !prov.hasKey;
    testBtn.title = prov.hasKey ? '零扣费验证连通性与 Key 并刷新模型目录' : '请先点击编辑填入 Key';
    testBtn.onclick = () => testSavedProviderCard(prov, testBtn);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'quiet';
    editBtn.textContent = '编辑';
    editBtn.disabled = busy;
    editBtn.onclick = () => openProviderEditor(prov, false);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'quiet';
    copyBtn.textContent = '复制';
    copyBtn.disabled = busy;
    copyBtn.onclick = () => openProviderEditor(prov, true);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    const confirming = confirmDeleteId === prov.id;
    delBtn.className = confirming ? 'danger-btn' : 'quiet';
    delBtn.textContent = confirming ? '确认删除？' : '删除';
    delBtn.disabled = busy;
    delBtn.onclick = () => {
      if (confirmDeleteId !== prov.id) {
        clearDeleteConfirm();
        confirmDeleteId = prov.id;
        renderProviderList();
        confirmDeleteTimer = setTimeout(() => {
          confirmDeleteId = '';
          renderProviderList();
        }, 3200);
        return;
      }
      clearDeleteConfirm();
      action(async () => {
        const data = await api('/api/providers/delete', 'POST', { id: prov.id });
        delete providerCardStatus[prov.id];
        useSettings(data, activePreset);
        notice('已删除服务商「' + prov.name + '」。');
      });
    };

    [testBtn, editBtn, copyBtn, delBtn].forEach((b) => actions.appendChild(b));
    card.appendChild(actions);
    container.appendChild(card);
  });
}

el('settings-open').onclick = () => {
  returnToAgent = view === 'agent';
  openSettingsView('api');
};

el('config-shortcut').onclick = () => {
  returnToAgent = false;
  const needVision = mode === 'split' && !textConfigured;
  openSettingsView('api', { focusVision: needVision, focusImage: !needVision });
};

el('ref-dismiss').onclick = () => {
  delete missingRefs[mode];
  saveDrafts();
  renderRefs();
  buttons();
};

function canRunMode(kind) {
  if (kind === 'prompt') return textConfigured;
  if (kind === 'split' && (el('split-source').value !== 'auto' || splitElements().length)) return textConfigured && configured;
  return kind === 'cutout' || kind === 'split' || configured;
}

function missingInput(lines, prompt = el('prompt').value) {
  if (modes[mode].needsDoc && !hostMajor) return hostHint;
  if (missingRefs[mode]) return '请重新添加上次的附件，或选择忽略。';
  if (mode==='split') {
    const names=splitElements(), size=splitSize();
    if (names.length>32 || names.some(name=>name.length>96) || new Set(names.map(name=>name.normalize('NFC').toLowerCase())).size!==names.length) {
      return '请填写最多 32 个不同的物件名称，每个最多 96 字。';
    }
    if (size!=='auto' && (!/^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size) || size.split('x').some(edge=>Number(edge)>8192))) {
      return '填写模型支持的宽x高，每边最多 8192 像素。';
    }
  }
  if (mode === 'series') {
    if (el('series-layout').value === 'document' && !hostMajor) return hostHint;
    if (lines.length < 2 || lines.length > 8) return '逐张提示词需填写 2–8 行，每行生成一张。';
    if (lines.some((line) => line.length > 6000)) return '逐张提示词每行最多 6000 字。';
  }
  if (['reference', 'batch'].includes(mode) && !references().length) {
    return mode === 'batch' ? '请添加至少一张待处理图片。' : '请添加至少一张参考图。';
  }
  if (!['cutout', 'split', 'series'].includes(mode) && !prompt.trim()) return '填写提示词后即可生成。';
  return '';
}

function elapsedLabel(createdAt) {
  const started = Date.parse(createdAt || '');
  if (!Number.isFinite(started)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  if (seconds < 60) return seconds + 's';
  return Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's';
}

function renderComposeLiveCard() {
  const card = el('compose-live');
  if (!user) {
    card.hidden = true;
    return;
  }
  const active = activeImage();
  const tracked = active || (liveComposeJobId ? jobs.find((j) => j.id === liveComposeJobId) : null);
  if (!tracked) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const isRunning = runningJob(tracked);
  card.dataset.state = isRunning ? 'run' : ['failed', 'partial'].includes(tracked.status) ? 'err' : 'ok';
  const label = resultOnlyLabels[tracked.action] || (modes[tracked.action] && modes[tracked.action].name) || tracked.action;
  const stName = statusNames[tracked.status] || tracked.status;
  const elapsed = isRunning ? elapsedLabel(tracked.createdAt) : '';
  el('compose-live-title').textContent = label + ' · ' + stName + (elapsed ? ' · ' + elapsed : '');
  const detailText = tracked.error || tracked.message || tracked.promptPreview || '';
  el('compose-live-detail').textContent = detailText;
  el('compose-live-detail').title = detailText;

  const prog = el('compose-live-progress');
  prog.hidden = !isRunning;
  if (isRunning && tracked.progress && tracked.progress.total > 0 && tracked.status !== 'applying') {
    prog.max = tracked.progress.total;
    prog.value = tracked.progress.current;
  } else {
    prog.removeAttribute('value');
  }

  const firstOutput = tracked.outputs && tracked.outputs[0];
  const thumb = el('compose-live-thumb');
  if (firstOutput && firstOutput.url) {
    thumb.hidden = false;
    if (thumb.getAttribute('src') !== firstOutput.url) thumb.src = firstOutput.url;
  } else {
    thumb.hidden = true;
    thumb.removeAttribute('src');
  }

  const otherHost = tracked.targetMajor && tracked.targetMajor !== hostMajor;
  const canQuickApply = Boolean(!isRunning && tracked.canApply && hostMajor && !otherHost && tracked.status !== 'applied');
  el('compose-live-apply').hidden = !canQuickApply;
  el('compose-live-apply').disabled = busy;
  el('compose-live-open').disabled = busy;
}

el('compose-live-open').onclick = () => {
  const active = activeImage();
  const targetId = (active && active.id) || liveComposeJobId;
  if (targetId) selected = targetId;
  showView('results');
};

function syncSelectedJobControls() {
  if (paintedJob !== selected) {
    outputIndex = 0;
    paintedJob = selected;
    el('apply-opacity').value = '100';
    el('opacity-value').textContent = '100%';
    el('opacity-settings').open = false;
  }
}

el('compose-live-apply').onclick = () => {
  const active = activeImage();
  const targetId = (active && active.id) || liveComposeJobId;
  if (!targetId) return;
  selected = targetId;
  syncSelectedJobControls();
  outputIndex = 0;
  el('apply').click();
};

function updateCreation() {
  const running = activeImage();
  const permitted = canRunMode(mode);
  const textRunning = jobs.some((j) => j.action === 'prompt' && runningJob(j));
  const seriesBusy = mode === 'series' && (textRunning || Boolean(pendingSeriesRewrite));
  const lines = mode === 'series' ? seriesLines() : [];
  const missing = missingInput(lines);
  el('generate').disabled = busy || Boolean(pendingRatioCheck) || !jobsLoaded || dirty || Boolean(running) || seriesBusy ||
    (!pendingImage && (!permitted || Boolean(missing)));
  el('generate').textContent =
    imageStep ||
    (running
      ? '任务生成中…'
      : pendingImage
        ? '核对并重试上次提交'
        : seriesBusy ? '正在整理提示词…' : modes[mode].submit);

  const rewriteSpan = el('rewrite').querySelector('span');
  el('rewrite').disabled =
    busy ||
    !jobsLoaded ||
    !textConfigured ||
    dirty ||
    textRunning || (!el('prompt').value.trim() && !lines.length) ||
    (mode === 'series' && (lines.length > 8 || lines.some((line) => line.length > 6000)));
  if (rewriteSpan) rewriteSpan.textContent = textRunning ? '正在整理…' :
    el('writer-instruction').value.trim() ? '按当前草稿续改' : '整理提示词';
  el('rewrite').title = textConfigured ? '调用 1 次文本模型润色或拆解提示词' : '在接口设置中配置文本模型后可用';

  el('estimate').textContent = permitted ? estimate() : '';
  renderModeHelp();
  el('estimate').hidden = !permitted;
  const dimensions = sizeValue();
  const sizeLabel = pendingRatioCheck ? '正在匹配画幅…' : dimensions === 'auto' ? '自动尺寸' : dimensions.replace('x', ' × ');
  el('parameter-summary').textContent = (modes[mode].candidates ? count + ' 张 · ' : '') + sizeLabel;

  const needsSetupCard = !dirty && !permitted;
  el('config-shortcut').hidden = !needsSetupCard;
  if (needsSetupCard) {
    el('config-shortcut-label').textContent = mode === 'split' && !textConfigured
      ? '重拆画面需要文本/视觉模型 · 点击前往配置'
      : '尚未配置生图模型 · 点击添加 API 服务商';
  }
  el('settings-dot').hidden = Boolean(configured);

  // Merged hint: never duplicate the setup guide card
  const hint = dirty ? '请先在设置页保存或取消正在编辑的接口配置。' :
    needsSetupCard ? '' :
    running ? '' :
    seriesBusy ? '提示词整理完成后即可生成套系。' : missing;
  el('create-hint').textContent = hint;
  el('create-hint').hidden = !hint;
  el('dirty-bar').hidden = !dirty;

  if (mode === 'series') el('series-count').textContent = '（' + lines.length + ' / 8 张）';
  renderComposeLiveCard();
}

el('dirty-go-settings').onclick = () => {
  returnToAgent = false;
  openSettingsView('api');
};

el('dirty-discard').onclick = () => {
  if (busy) return;
  closeProviderEditor();
  rolePickers.image.close();
  rolePickers.vision.close();
  populateAssignmentControls();
  notice('已放弃未保存的接口配置更改。');
};

function buttons() {
  updateCreation();
  agentPanel.update();
  syncLibraryButtons();
  for (const field of el('auth').elements) field.disabled = busy;
  for (const field of el('provider-form').elements) field.disabled = busy;
  for (const field of el('create').elements) {
    if (!['rewrite', 'generate', 'prompt', 'series-lines', 'prompt-native', 'prompt-expand', 'quick-image-select'].includes(field.id)) {
      field.disabled = busy;
    }
  }
  el('quick-image-select').disabled = busy || Boolean(loadedSettings && loadedSettings.platform);
  el('quick-vision-select').disabled = busy || Boolean(loadedSettings && loadedSettings.platform);
  for (const id of ['prompt-native', 'agent-native', 'editor-native']) {
    el(id).hidden = !hostMajor;
    el(id).disabled = Boolean(nativeDraftField);
  }
  el('prompt-expand').disabled = Boolean(nativeDraftField);
  el('editor-save').disabled = el('editor-close').disabled = nativeDraftField === el('editor-text');
  for (const id of [
    'apply',
    'series-new-document',
    'refresh',
    'logout',
    'adopt',
    'account-open',
    'settings-open',
    'download',
    'use-output-reference',
    'reuse-recipe',
    'open-output',
    'place-output',
    'account-close',
    'choose-folder',
    'history',
    'save-selection-btn',
    'reset-selection-btn',
    'provider-add-open',
    'sel-image-provider',
    'sel-image-model',
    'sel-vision-provider',
    'sel-vision-model',
    'wd-slot-switch',
    'dirty-go-settings',
    'dirty-discard'
  ]) {
    el(id).disabled = busy;
  }
  Array.from(el('quick-studio-grid').querySelectorAll('button[data-quick]')).forEach((btn) => {
    btn.disabled = busy || Boolean(quickRunning) || !hostMajor;
  });
  const current = currentJob(),
    length = current && current.outputs ? current.outputs.length : 0;
  el('previous').disabled = busy || outputIndex === 0;
  el('next').disabled = busy || outputIndex + 1 >= length;
  el('compare-source').disabled = busy;
  const full = references().length >= (modes[mode].maxRefs || 0);
  el('ref-disk').disabled = busy || full;
  el('ref-ps').disabled = busy || full || !hostMajor;
  el('job-page-results').querySelectorAll('button').forEach(button => {
    button.disabled = busy || (button.dataset.retryPage !== undefined && Boolean(activeImage() || dirty));
  });
  el('read').disabled = busy || !hostMajor;
}

function activeImage() {
  return jobs.find((j) => j.action !== 'prompt' && runningJob(j));
}

async function api(path, method = 'GET', body, slot = activePreset) {
  const options = {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'x-pswb-preset': slot }
  };
  if (hostMajor) options.headers['x-pswb-host'] = String(hostMajor);
  if (cepProof) options.headers['x-pswb-cep-proof'] = cepProof;
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    throw Error('未能连接本机工作台服务，请稍后重试。');
  }
  let json;
  try {
    json = await response.json();
  } catch (error) {
    throw Error('未能读取工作台服务的响应，请重新连接。');
  }
  if (!response.ok) {
    if (response.status === 401 && user && !['/api/account/login', '/api/account/register'].includes(path)) reset();
    const error = new Error(json.error || '请求失败 ' + response.status);
    error.status = response.status;
    error.code = json.code;
    if (path !== '/api/state' && json.code === 'MEMBERSHIP_CHANGED') Promise.resolve().then(() => reloadLockedSettings()).catch(() => {});
    if (path !== '/api/state' && (json.code === 'DAILY_LIMIT' || response.status === 429)) refreshMembership().catch(() => {});
    throw error;
  }
  return json;
}

async function action(fn) {
  if (busy) return;
  busy = true;
  buttons();
  try {
    await fn();
  } catch (e) {
    notice(e.message || '连接失败，请刷新后再试。', true);
  } finally {
    busy = false;
    buttons();
  }
}

function reset() {
  agentPanel.onLogout();
  returnToAgent = false;
  clearDeleteConfirm();
  rolePickers.image.close();
  rolePickers.vision.close();
  closeProviderEditor();
  providerCardStatus = {};
  if (user) {
    clearTimeout(draftTimer);
    sessionStorage.removeItem('pswb-drafts-' + user);
    sessionStorage.removeItem('pswb-text-intent-' + user);
  }
  dirty = false;
  savedConfig = '';
  activePreset = '1';
  loadedSettings = null;
  lastPsStatus = null;
  jobsLoaded = false;
  pendingSeriesRewrite = null;
  writerByMode = {};
  el('writer-details').open = false;
  el('writer-instruction').value = '';
  el('writer-files').value = '';
  el('writer-refs').textContent = '';
  pendingImage = '';
  liveComposeJobId = '';
  imageStep = '';
  ++listVersion;
  ++revision;
  clearTimeout(timer);
  user = '';
  jobs = [];
  selected = '';
  historyKey = '';
  configured = false;
  textConfigured = false;
  el('studio').hidden = true;
  el('header-tools').hidden = true;
  el('logout').hidden = true;
  el('auth').hidden = false;
  el('prompt').value = '';
  el('password').value = '';
  showSavedLogin();
  el('library').hidden = true;
  el('library-search').value = '';
  libraryCache = [];
  libraryBuiltins = [];
  resetLibraryControls();
  el('library-items').textContent = '';
  accountData = null;
  refsByMode = {};
  seriesReferences = [];
  el('series-layout').value = 'new';
  promptsByMode = {};
  missingRefs = {};
  outputIndex = 0;
  paintedJob = '';
  customSize = '';
  undoRecipe = null;
  mode = 'retouch';
  el('split-source').value = 'auto';
  el('split-elements').value = '';
  el('split-background').checked = false;
  el('split-size').value = 'auto';
  el('split-custom-size').value = '';
  count = 1;
  scale = 1;
  pendingRatioCheck = null;
  followDocumentRatio = true;
  el('ratio').value = 'auto';
  updateRatio();
  markButtons('count', 1);
  el('series-lines').value = '';
  el('editor-text').value = '';
  el('editor').hidden = true;
  document.body.classList.remove('editing');
  ['account-name', 'account-version', 'folder', 'messages', 'feedback-list'].forEach((id) => {
    el(id).textContent = '';
  });
  ['feedback-text', 'feedback-share-text', 'folder-input', 'job-storage-path', 'files'].forEach((id) => {
    el(id).value = '';
  });
  el('folder-form').hidden = true;
  el('feedback-share-text').hidden = true;
  el('job-storage-path').hidden = true;
  applyMembershipForm();
  showSettingsTab('api');
  showView('compose');
  updateMode();
  paint();
  buttons();
}

async function load() {
  el('reconnect').hidden = true;
  try {
    await loadPanel();
  } catch (error) {
    el('reconnect').hidden = false;
    if (!user) el('service').textContent = '本机工作台尚未连接。';
    throw error;
  }
}

el('reconnect').onclick = () => action(load);

function applyMembershipForm() {
  el('membership-register').hidden = !membership;
  el('auth-help').textContent = membership
    ? '新账号以字母或数字开头；注册密码至少 10 位。邮箱和手机号至少填一项。'
    : '新账号以字母或数字开头；注册密码至少 10 位。';
}

function paintMembership(account) {
  const card = el('membership-card');
  const active = Boolean(account && account.membership && account.signedIn);
  card.hidden = !active;
  if (!active) return;
  const pro = account.effectivePlan === 'pro';
  el('membership-plan').textContent = pro ? 'Pro，已绑定这台电脑' : account.deviceStatus === 'other-device' ? '普通用户（Pro 绑定在另一台电脑）' : '普通用户';
  const quota = account.quota;
  el('membership-quota').textContent = pro ? '不限每日次数，可使用自定义 API。' :
    quota && quota.limit != null ? '剩余 ' + quota.remaining + ' / ' + quota.limit + ' 次' : '每日 5 次';
  const shop = el('membership-shop');
  if (account.purchaseUrl) {
    shop.hidden = false;
    shop.href = account.purchaseUrl;
  } else shop.hidden = true;
}

async function loadPanel(allowAuto = true) {
  let data = await api('/api/state');
  membership = Boolean(data.account && data.account.membership);
  savedLogin = (data.account && data.account.savedLogin) || {};
  el('service').textContent =
    ((data.account && data.account.serviceLabel) || '工作台账号服务') +
    (data.account && data.account.signedIn ? ' · ' + data.account.username : '');
  if (!data.account || !data.account.signedIn) {
    reset();
    if (!allowAuto || !savedLogin.autoLogin) return;
    try {
      data = await api('/api/account/login', 'POST', { username: savedLogin.username, automatic: true });
    } catch (error) {
      if (error.status === 401 || error.status === 409) await loadPanel(false);
      notice(error.message, true);
      return;
    }
    el('service').textContent += ' · ' + data.account.username;
  }
  if (user && user !== data.account.username) reset();
  const opening = !user;
  user = data.account.username;
  if (opening) {
    try {
      const lastView = localStorage.getItem('pswb-workspace-' + user + ':' + hostMajor);
      if (lastView === 'agent' || lastView === 'results') view = lastView;
    } catch (ignored) {}
  }
  if (data.photoshop && data.photoshop.connected) {
    lastPsStatus = data.photoshop;
  }
  el('auth').hidden = true;
  el('studio').hidden = false;
  el('logout').hidden = false;
  const prior = priorIntent('pswb-intent-' + user);
  pendingImage = prior ? prior.requestId : '';
  useSettings(data, activePreset);
  if (opening) restoreDrafts();
  renderPsCapsule();
  showView(view);
  if (opening && hostMajor) {
    const initial = lastPsStatus, openingUser = user, openingRevision = revision;
    checkPhotoshopStatus().then(status => {
      if (user !== openingUser || revision !== openingRevision || lastPsStatus !== initial) return;
      lastPsStatus = status;
      renderPsCapsule();
    }).catch(() => {});
  }
  await list();
}

function useSettings(data, slot) {
  loadedSettings = data;
  activePreset = slot || '1';
  const isPlatform = Boolean(data.platform);
  const platformOwned = Boolean(data.account && data.account.platformOwned);
  const locked = membershipLocked(data);
  el('platform-managed-banner').hidden = !isPlatform && !platformOwned;
  el('membership-lock-banner').hidden = !locked;
  const grokPreset = el('prov-preset-grok');
  if (grokPreset) grokPreset.hidden = locked;
  if (locked) {
    const lockedUrl = data.account.lockedBaseUrl || '';
    el('membership-lock-text').textContent = lockedUrl
      ? '接口地址已锁定为 ' + lockedUrl + '。请填写你在中转站获取的 Key，不能改成其他地址。'
      : '管理员尚未设置接口地址。可以先填写 Key，地址设置后才能生成。';
  }
  paintMembership(data.account);
  el('wd-slot-switch').hidden = !platformOwned;
  if (platformOwned) {
    el('platform-banner-title').textContent = isPlatform ? '当前使用 WD 平台托管渠道' : '当前使用自定义 API';
    el('platform-banner-desc').textContent = isPlatform
      ? '生图与文本模型由已登录的平台账号自动分配，也可切换到自有 API Key。'
      : '当前已切换至自有服务商配置，可随时切回 WD 平台托管模型。';
    el('wd-slot-switch').textContent = isPlatform ? '切换到自定义 API' : '切换回平台托管';
  }
  el('role-assignment-card').hidden = isPlatform;
  el('providers-section').hidden = isPlatform;
  el('prov-url').readOnly = locked;
  if (!el('provider-form').hidden && locked) {
    const nextUrl = data.account.lockedBaseUrl || '';
    if (nextUrl && el('prov-url').value.trim() !== nextUrl) {
      el('prov-url').value = nextUrl;
      notice('接口地址已更新，请按新地址重新填写 Key。', true);
    }
  }

  configured = Boolean(data.access && data.access.basic);
  textConfigured = Boolean(data.vision && data.vision.baseUrl && data.vision.model && data.vision.hasKey);

  rolePickers.image.close();
  rolePickers.vision.close();
  populateAssignmentControls();
  renderProviderList();
  renderQuickSwitchers();
  buttons();
}

el('wd-slot-switch').onclick = () => {
  if (dirty) {
    notice('请先保存或取消当前未完成的接口修改。', true);
    return;
  }
  const nextSlot = activePreset === '1' ? '2' : '1';
  action(async () => {
    const data = await api('/api/state', 'GET', undefined, nextSlot);
    if (!data.account || !data.account.signedIn || data.account.username !== user) {
      reset();
      return;
    }
    useSettings(data, nextSlot);
    notice(nextSlot === '1' ? '已切换回 WD 平台托管模型。' : '已切换到自定义 API 模式。');
  });
};

async function checkPhotoshopStatus() {
  const ps = await api('/api/photoshop/check', 'POST', { major: hostMajor });
  if (ps.connected && ps.version && String(ps.version).split('.')[0] !== String(hostMajor)) {
    throw Error('连接到的 Photoshop 版本与此面板不一致，请重新打开面板。');
  }
  return ps;
}

function documentTarget(ps) {
  const doc = ps && ps.connected && ps.document;
  if (!doc || !Number.isInteger(doc.id) || !Number.isInteger(doc.layerId) ||
      !Number.isInteger(doc.historyId) || !Number.isInteger(doc.pid) || doc.pid <= 0 ||
      typeof doc.processStart !== 'string' || !doc.processStart) return null;
  return {documentId:doc.id, layerId:doc.layerId, historyId:doc.historyId, pid:doc.pid, processStart:doc.processStart};
}

async function readTarget(requireSelection = mode === 'retouch') {
  if (!hostMajor) throw Error(hostHint);
  el('source').textContent = requireSelection ? '正在读取 Photoshop 当前选区…' : '正在检查 Photoshop 当前文档…';
  let ps;
  try {
    ps = await checkPhotoshopStatus();
  } catch (error) {
    el('ps-source').querySelector('.ps-capsule').dataset.state = 'warn';
    el('source').textContent = requireSelection ? '未能读取当前选区' : '未能读取当前文档';
    throw error;
  }
  lastPsStatus = ps;
  renderPsCapsule();
  buttons();
  return ps;
}

function confirmPanelDocument(expected, ps, requireSelection) {
  const current = documentTarget(ps);
  if (!current) throw Error(ps.error || '请先打开 Photoshop 文档并读取当前画布。');
  if (requireSelection && !ps.hasSelection) throw Error('请先在 Photoshop 中建立选区。');
  if (!expected || Object.keys(current).some(key => expected[key] !== current[key])) {
    throw Error('已读取「' + ps.document.name + '」的当前图层和编辑状态。请核对 Photoshop 画布后再点击一次。');
  }
}

async function runPanelDocumentAction(path, body) {
  const expectedTarget = documentTarget(lastPsStatus);
  if (!expectedTarget) confirmPanelDocument(null, await readTarget(false), false);
  try {
    return await api(path, 'POST', Object.assign({major:hostMajor, expectedTarget}, body));
  } catch (error) {
    if (error.status === 409) await readTarget(false).catch(() => {});
    throw error;
  }
}

const compareControl = el('compare-source');
function stopCompare() {
  compareControl.dataset.holding = '';
  compareControl.setAttribute('aria-pressed', 'false');
  el('source-preview').hidden = true;
  if (el('preview').getAttribute('src')) el('preview').hidden = false;
  el('preview-kind').textContent = '候选图';
}

function showLoadedSource() {
  if (compareControl.dataset.holding !== '1') return;
  el('preview').hidden = true;
  el('source-preview').hidden = false;
  compareControl.setAttribute('aria-pressed', 'true');
  el('preview-kind').textContent = '生成时原选区';
}

function startCompare() {
  const job = currentJob(), source = el('source-preview');
  if (busy || !job || compareControl.hidden) return;
  const url = job.sourcePreviewUrl;
  if (!url) return;
  compareControl.dataset.holding = '1';
  if (source.getAttribute('src') === url && source.complete && source.naturalWidth) {
    showLoadedSource();
    return;
  }
  el('preview-kind').textContent = '正在读取原选区…';
  source.onload = () => {
    if (source.getAttribute('src') === url) showLoadedSource();
  };
  source.onerror = () => {
    if (source.getAttribute('src') !== url) return;
    const held = compareControl.dataset.holding === '1';
    source.removeAttribute('src');
    stopCompare();
    if (held) notice('原选区预览读取失败，可以再次按住重试。', true);
  };
  if (source.getAttribute('src') !== url) source.src = url;
}

compareControl.onmousedown = (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  startCompare();
};
compareControl.ontouchstart = (event) => {
  event.preventDefault();
  startCompare();
};
compareControl.ontouchend = compareControl.ontouchcancel = stopCompare;
window.addEventListener('mouseup', stopCompare, true);
compareControl.onkeydown = (event) => {
  if (event.key === 'Escape') stopCompare();
  if (![' ', 'Enter'].includes(event.key)) return;
  event.preventDefault();
  if (!event.repeat) startCompare();
};
compareControl.onkeyup = (event) => {
  if (![' ', 'Enter'].includes(event.key)) return;
  event.preventDefault();
  stopCompare();
};
compareControl.onblur = stopCompare;
window.addEventListener('blur', stopCompare);

function paintCandidates(job, outputs) {
  const group = el('candidate-choices');
  const key = job && outputs.length > 1 ? job.id + '/' + outputs.length + ':' + (outputs[0].url || '') : '';
  if (key !== candidateKey) {
    candidateKey = key;
    group.textContent = '';
    if (key) outputs.forEach((output, i) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.dataset.index = String(i);
      item.title = output.name;
      item.setAttribute('aria-label', '查看第 ' + (i + 1) + ' 张');
      if (output.url) {
        item.className = 'candidate-thumb-btn';
        const thumb = document.createElement('img');
        thumb.className = 'candidate-thumb';
        thumb.src = output.url;
        thumb.alt = '';
        const label = document.createElement('span');
        label.textContent = String(i + 1);
        item.appendChild(thumb);
        item.appendChild(label);
      } else {
        item.textContent = String(i + 1);
      }
      group.appendChild(item);
    });
  }
  group.hidden = !key;
  Array.from(group.children).forEach((item, i) => item.setAttribute('aria-pressed', String(i === outputIndex)));
}

el('candidate-choices').onclick = (event) => {
  const item = event.target && event.target.closest ? event.target.closest('button') : null;
  if (busy || !item) return;
  outputIndex = Number(item.dataset.index);
  paint();
};

function renderHistoryCards(select) {
  const listEl = el('history-list');
  const key = jobs.map((item) => item.id + ':' + item.status + ':' + (item.outputs ? item.outputs.length : 0)).join('|');
  if (key !== historyKey) {
    historyKey = key;
    select.options.length = 0;
    listEl.textContent = '';
    jobs.forEach((item) => {
      const date = new Date(item.createdAt);
      const label = resultOnlyLabels[item.action] || (modes[item.action] && modes[item.action].name) || item.action;
      const status = item.action === 'split' && item.splitMode && item.status === 'applied' ? '已打开分层副本' :
        item.status === 'ready' ? '已完成' : statusNames[item.status] || item.status;
      const time = Number.isFinite(date.getTime()) ? historyDate.format(date) + ' ' + historyTime.format(date) : '';
      const preview = item.promptPreview ? ' · ' + item.promptPreview : '';
      labelOption(select, item.id, (time ? time + ' · ' : '') + label + ' · ' + status + preview);

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'history-card';
      card.dataset.jobId = item.id;
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', String(item.id === selected));

      const firstOut = item.outputs && item.outputs[0];
      if (firstOut && firstOut.url) {
        const img = document.createElement('img');
        img.className = 'history-thumb';
        img.src = firstOut.url;
        img.alt = '';
        card.appendChild(img);
      } else {
        const ph = document.createElement('span');
        ph.className = 'history-thumb';
        ph.textContent = item.action === 'prompt' ? '词' : '图';
        card.appendChild(ph);
      }

      const meta = document.createElement('div');
      meta.className = 'history-meta';
      const top = document.createElement('div');
      top.className = 'history-top';
      const mSpan = document.createElement('span');
      mSpan.className = 'history-mode';
      mSpan.textContent = label;
      const sSpan = document.createElement('span');
      const sClass = runningJob(item) ? 'run' : ['failed', 'partial'].includes(item.status) ? 'err' : 'ok';
      sSpan.className = 'status-pill ' + sClass;
      sSpan.textContent = status;
      top.appendChild(mSpan);
      top.appendChild(sSpan);
      meta.appendChild(top);

      const sub = document.createElement('small');
      sub.className = 'history-sub';
      sub.textContent = [time, item.promptPreview || item.message || ''].filter(Boolean).join(' · ');
      meta.appendChild(sub);

      card.appendChild(meta);
      listEl.appendChild(card);
    });
  } else {
    Array.from(listEl.children).forEach((card) => {
      card.setAttribute('aria-selected', String(card.dataset.jobId === selected));
    });
  }
}

el('history-list').onclick = (event) => {
  const card = event.target && event.target.closest ? event.target.closest('button[data-job-id]') : null;
  if (busy || !card) return;
  selected = card.dataset.jobId;
  el('history').value = selected;
  paint();
};

el('empty-go-compose').onclick = () => showView('compose');

function paintLayeredResults(job, otherHost) {
  const list=el('split-layer-results'), rows=job?.layers || [];
  const canRetry=Boolean(hostMajor && !otherHost && !busy);
  list.hidden=!rows.length;
  const signature=JSON.stringify([job?.id,rows,canRetry]);
  if (list.dataset.signature===signature) return;
  list.dataset.signature=signature;
  list.textContent='';
  const status={pending:'待生成',running:'生成中',failed:'失败',ready:'待放入副本',applied:'已放入副本'};
  for (const layer of rows) {
    const row=document.createElement('li');
    if (layer.url) {
      const image=document.createElement('img');
      image.src=layer.url;
      image.alt=layer.name+'预览';
      image.loading='lazy';
      row.appendChild(image);
    }
    const label=document.createElement('div'), name=document.createElement('span'), detail=document.createElement('small');
    label.className='layer-summary';
    name.textContent=layer.name;
    detail.className='muted';
    detail.textContent=(layer.kind==='text'?'可编辑文字 · ':'')+(status[layer.status] || layer.status)+(layer.error?' · '+layer.error:'');
    label.appendChild(name);
    label.appendChild(detail);
    row.appendChild(label);
    if (layer.canRetry && canRetry) {
      const retry=document.createElement('button');
      retry.type='button';
      retry.className='quiet';
      retry.textContent='补做';
      retry.setAttribute('aria-label','补做 '+layer.name);
      retry.onclick=()=>retryLayer(layer.index);
      row.appendChild(retry);
    }
    list.appendChild(row);
  }
}

function paintJobPages(job) {
  const list = el('job-page-results');
  const key = JSON.stringify([job?.id,job?.pages,job?.outputs?.map(output => output.applyUncertain)]);
  const labels = {pending:'待生成',running:'生成中',ready:'已生成',failed:'失败',interrupted:'请求结果待核对'};
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.textContent = '';
    (job?.pages || []).forEach(page => {
      const row = document.createElement('li'), detail = document.createElement('div');
      const title = document.createElement('strong'), status = document.createElement('small');
      title.textContent = page.name;
      if (page.references.length) title.textContent += ' · ' + page.references.join('、');
      status.textContent = page.applied ? '已回贴' : job.outputs[page.outputIndex]?.applyUncertain ? '回贴待核对' : labels[page.status];
      if (page.error) status.textContent += ' · ' + page.error;
      detail.appendChild(title);
      detail.appendChild(status);
      row.appendChild(detail);
      if (page.outputIndex !== undefined || page.canRetry) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'quiet';
        if (page.outputIndex !== undefined) {
          button.textContent = '预览';
          button.dataset.outputIndex = String(page.outputIndex);
          button.onclick = () => { outputIndex = page.outputIndex; paint(); };
        } else {
          button.textContent = page.status === 'interrupted' ? '核对后补做' : '补做这一项';
          button.dataset.retryPage = String(page.index);
          button.onclick = () => retryJobPage(job.id,page);
        }
        row.appendChild(button);
      }
      list.appendChild(row);
    });
  }
  list.hidden = !job?.pages?.length;
  list.querySelectorAll('button[data-output-index]').forEach(button => {
    button.setAttribute('aria-pressed',String(Number(button.dataset.outputIndex) === outputIndex));
  });
}

function paint() {
  syncSelectedJobControls();
  el('job-total').textContent = jobs.length ? String(jobs.length) : '';
  renderComposeLiveCard();
  if (user && (view !== 'results' || !panelVisible)) {
    buttons();
    return;
  }
  const hasJobs = jobs.length > 0;
  el('results-empty').hidden = hasJobs;
  el('history-list').hidden = !hasJobs;
  el('result-detail').hidden = !hasJobs;

  const job = currentJob(), select = el('history');
  const storagePath = el('job-storage-path');
  if (!job || storagePath.dataset.job !== job.id) {
    storagePath.hidden = true;
    storagePath.value = '';
  }
  renderHistoryCards(select);
  if (job) select.value = selected;

  const active = job && runningJob(job), progressBar = el('result-progress');
  progressBar.hidden = !active;
  const measured = active && job.progress && job.progress.total > 0 && job.status !== 'applying';
  if (measured) {
    progressBar.max = job.progress.total;
    progressBar.value = job.progress.current;
  } else {
    progressBar.removeAttribute('value');
  }
  const progress = measured ? '已处理 ' + job.progress.current + ' / ' + job.progress.total : '';
  const elapsed = active ? elapsedLabel(job.createdAt) : '';
  const otherHost = job && job.targetMajor && job.targetMajor !== hostMajor;
  const applyHint = job && job.canApply && otherHost
    ? '请从 Photoshop ' + job.targetMajor + '.x 的工作台回贴此任务。' : '';
  const resultText = job
    ? [job.message, [progress, elapsed ? '已用 ' + elapsed : ''].filter(Boolean).join(' · '), job.error, applyHint].filter(Boolean).join('\n')
    : '暂无生成记录。';
  if (el('result').textContent !== resultText) el('result').textContent = resultText;
  el('results').classList.toggle('has-error', Boolean(job && (job.error || ['failed', 'partial'].includes(job.status))));
  const outputs = (job && job.outputs) || [];
  outputIndex = Math.max(0, Math.min(outputs.length - 1, outputIndex));
  const output = outputs[outputIndex],
    image = el('preview');
  const comparable = Boolean(output && job.action === 'retouch' && job.hasSourcePreview === true);
  if (compareJob !== (comparable ? job.id : '')) {
    stopCompare();
    el('source-preview').removeAttribute('src');
    compareJob = comparable ? job.id : '';
  }
  el('compare-source').hidden = !comparable;
  el('reuse-recipe').hidden = !(job && job.hasRecipe && modes[job.action]);
  el('use-output-reference').hidden = !output;
  el('preview-wrap').hidden = image.hidden = el('download').hidden = !output;
  el('open-output').hidden = !output || !hostMajor;
  el('place-output').hidden = !output || !hostMajor || !['generate','reference','batch','series'].includes(job.action);
  if (output) {
    image.alt = output.name || '当前生成结果';
    if (image.getAttribute('src') !== output.url) { stopCompare(); image.src = output.url; }
  } else {
    image.removeAttribute('src');
  }
  paintCandidates(job, job?.pages ? [] : outputs);
  paintJobPages(job);
  el('pager').hidden = Boolean(job?.pages) || outputs.length < 4;
  el('previous').disabled = busy || outputIndex <= 0;
  el('next').disabled = busy || outputIndex + 1 >= outputs.length;
  el('page').textContent = outputIndex + 1 + ' / ' + outputs.length;
  el('output-name').textContent = output ?
    (output.applied ? '已回贴 · ' : output.applyUncertain ? '请到 Photoshop 核对回贴 · ' : '') + output.name : '';
  el('output-name').title = el('output-name').textContent;
  el('output-name').hidden = !output;
  paintLayeredResults(job,otherHost);
  el('retry-layers').hidden = !(job && job.canRetryLayers && hostMajor && !otherHost);
  el('apply').hidden = !(job && job.canApply && hostMajor && !otherHost);
  el('series-new-document').hidden = el('apply').hidden || job.seriesLayout !== 'document';
  el('opacity-settings').hidden = el('apply').hidden || job.action !== 'retouch';
  const grouped = job && ['series', 'batch'].includes(job.action);
  const remaining = grouped ? outputs.filter((item) => !item.applied).length : 0;
  el('apply').textContent =
    job && job.action === 'split' && job.splitMode ? (job.hasLayeredCopy ? '补入原分层副本' : '打开分层副本') :
    job?.seriesLayout === 'document' ? '排到「' + (job.seriesTargetName || '原文档') + '」' :
    job?.seriesLayout === 'new' ? '排到新建长图' :
    grouped ? (remaining < outputs.length ? '继续回贴剩余 ' : '回贴已生成的 ') + remaining + ' 张' :
    job && job.action === 'split'
      ? '应用整组到 Photoshop'
      : outputs.length > 1
        ? '回贴这一张'
        : '回贴到 Photoshop';
  const seriesPrompt = job && job.seriesPrompt;
  const textResult = seriesPrompt
    ? '共用提示词\n' + (seriesPrompt.common || '（无）') + '\n\n套系提示词\n' +
      seriesPrompt.pages.map((line, i) => (i + 1) + '. ' + line).join('\n')
    : job && job.action === 'prompt' && job.text;
  el('suggestion').textContent = textResult || (job && (job.action === 'cutout' || job.action === 'split' && !job.layers) && job.text) || '';
  el('suggestion').hidden = !el('suggestion').textContent;
  el('adopt').hidden = !textResult;
  el('adopt').textContent = seriesPrompt ? '分别填入套系提示词' : '采用此提示词';
  buttons();
}

async function list() {
  const rev = revision,
    version = ++listVersion;
  clearTimeout(timer);
  if (!user) return;
  try {
    const data = await api('/api/jobs');
    if (rev !== revision || version !== listVersion) return;
    const previousStatus = new Map(jobs.map((job) => [job.id, job.status]));
    jobs = data.jobs
      .filter((j) => Object.prototype.hasOwnProperty.call(modes, j.action) || Object.prototype.hasOwnProperty.call(resultOnlyLabels, j.action))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const ended = jobs.some((job) => previousStatus.has(job.id) && runningJob({ status: previousStatus.get(job.id) }) && !runningJob(job));
    if (membership && ended) refreshMembership().catch(() => {});
    jobsLoaded = true;
    if (pendingImage && jobs.some((j) => j.id === pendingImage)) {
      selected = pendingImage;
      liveComposeJobId = pendingImage;
      showView('results');
      notice('已找回上次提交的任务。');
      sessionStorage.removeItem('pswb-intent-' + user);
      pendingImage = '';
    }
    if (!jobs.some((j) => j.id === selected)) selected = jobs.length ? jobs[0].id : '';
    paint();
    if (pendingSeriesRewrite) {
      finishSeriesRewrite();
      updateCreation();
    }
  } finally {
    if (
      rev === revision &&
      version === listVersion &&
      user &&
      panelVisible &&
      jobs.some(runningJob)
    ) {
      timer = setTimeout(pollActiveJobs, 850);
    }
  }
}

function pollActiveJobs() {
  if (document.hidden) {
    setPanelVisibility(false);
    return;
  }
  if (cepHost && cepHost.invokeSync && !document.hasFocus()) {
    try {
      const visible = cepHost.invokeSync('isWindowVisible', '');
      if (visible === false || visible === 'false') {
        panelVisible = false;
        timer = setTimeout(pollActiveJobs, 3000);
        return;
      }
    } catch (ignored) {}
  }
  panelVisible = true;
  list().catch((error) => notice(error.message, true));
}

function setPanelVisibility(visible) {
  if (panelVisible === visible) return;
  panelVisible = visible;
  agentPanel.show(visible && view === 'agent' && Boolean(user));
  if (!visible) stopCompare();
  clearTimeout(timer);
  if (!visible || !user) return;
  if (!jobsLoaded || jobs.some(runningJob)) {
    list().catch((error) => notice(error.message, true));
  } else if (view === 'results') {
    paint();
  }
}

document.addEventListener('visibilitychange', () => setPanelVisibility(!document.hidden));
window.addEventListener('focus', () => {
  if (!document.hidden && !panelVisible) setPanelVisibility(true);
});

if (cepHost && cepHost.addEventListener && cepHost.getExtensionId) {
  try {
    const ownId = cepHost.getExtensionId();
    cepHost.addEventListener('com.adobe.csxs.events.panelWindowStatusChanged', (event) => {
      if (event.extensionId && event.extensionId !== ownId) return;
      setPanelVisibility(String(event.data) === 'true' && !document.hidden);
    });
  } catch (ignored) {}
}

function usesSavedLogin() {
  return savedLogin.remembered && savedLogin.username === el('username').value.trim().toLowerCase();
}

function loginPasswordHint() {
  const stored = usesSavedLogin();
  el('password').placeholder = stored ? '已保存密码，可直接登录' : '输入登录密码';
  el('password').required = !stored;
}

function revealPassword(show) {
  el('password').type = show ? 'text' : 'password';
  el('show-password').textContent = show ? '隐藏' : '显示';
  el('show-password').setAttribute('aria-pressed', String(show));
}

el('show-password').onclick = () => revealPassword(el('password').type === 'password');

function showSavedLogin() {
  revealPassword(false);
  el('username').value = savedLogin.username || '';
  el('remember-login').checked = Boolean(savedLogin.remembered);
  el('auto-login').checked = Boolean(savedLogin.autoLogin);
  loginPasswordHint();
}

el('username').oninput = loginPasswordHint;
el('auto-login').onchange = () => {
  if (el('auto-login').checked) el('remember-login').checked = true;
};
el('remember-login').onchange = () => {
  if (el('remember-login').checked) return;
  el('auto-login').checked = false;
  if (!savedLogin.remembered) return;
  action(async () => {
    try {
      savedLogin = await api('/api/account/forget-login', 'POST', { username: savedLogin.username });
      loginPasswordHint();
    } catch (error) {
      el('remember-login').checked = Boolean(savedLogin.remembered);
      el('auto-login').checked = Boolean(savedLogin.autoLogin);
      throw error;
    }
  });
};

function authenticate(registering) {
  action(async () => {
    const password = el('password').value;
    const useSaved = !registering && !password && usesSavedLogin();
    if (!password && !useSaved) throw Error('请输入密码。');
    const payload = {
      username: el('username').value.trim(),
      password,
      useSaved,
      remember: el('remember-login').checked,
      autoLogin: el('auto-login').checked
    };
    if (registering && membership) {
      const confirmPassword = el('confirm-password').value;
      const email = el('register-email').value.trim();
      const phone = el('register-phone').value.trim();
      if (confirmPassword !== password) throw Error('两次输入的密码不一致。');
      if (!email && !phone) throw Error('请至少填写邮箱或手机号。');
      payload.confirmPassword = confirmPassword;
      if (email) payload.email = email;
      if (phone) payload.phone = phone;
    }
    let result;
    try {
      result = await api('/api/account/' + (registering ? 'register' : 'login'), 'POST', payload);
    } catch (error) {
      if (useSaved && (error.status === 401 || error.status === 409)) await loadPanel(false);
      throw error;
    }
    el('password').value = '';
    el('confirm-password').value = '';
    revealPassword(false);
    await load();
    if (result.loginNotice) notice(result.loginNotice, true);
    else if (view !== 'results' && registering) notice('账号已注册并登录。');
  });
}

el('auth').onsubmit = (ev) => {
  ev.preventDefault();
  authenticate(false);
};
el('register').onclick = () => {
  if (el('auth').reportValidity()) authenticate(true);
};
el('redeem-form').onsubmit = (event) => {
  event.preventDefault();
  action(async () => {
    const cardCode = el('redeem-code').value.trim();
    if (!cardCode) throw Error('请输入卡密。');
    const data = await api('/api/account/redeem', 'POST', { cardCode });
    el('redeem-code').value = '';
    useSettings(data);
    notice(data.account && data.account.effectivePlan === 'pro'
      ? '卡密已兑换，Pro 已绑定这台电脑。'
      : '卡密已记录，当前仍是普通用户。');
  });
};
el('logout').onclick = () =>
  action(async () => {
    await api('/api/account/logout', 'POST');
    reset();
    await load();
  });

el('read').onclick = () => action(() => readTarget(mode === 'retouch'));

function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join('-');
}

function priorIntent(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key));
  } catch (ignored) {
    return null;
  }
}

function submitTask(kind) {
  const textTask = kind === 'prompt';
  if (!textTask && pendingRatioCheck) return;
  const seriesLayout = kind === 'series' ? el('series-layout').value : null;
  const needsDocument = !textTask && (modes[kind].needsDoc || seriesLayout === 'document');
  const target = needsDocument ? documentTarget(lastPsStatus) : null;
  const seriesRewrite = textTask && mode === 'series';
  action(async () => {
    const draft = el('prompt').value, pages = el('series-lines').value;
    const prompt = kind === 'split' ? '' : draft.trim();
    const lines = mode === 'series' ? seriesLines() : [];
    const seriesFiles = seriesLayout ? references().slice() : [];
    const assignments = lines.map((_,index) => seriesFiles.flatMap((file,fileIndex) =>
      seriesReferences[index]?.includes(file) ? [fileIndex] : []));
    const writer = textTask ? writerSnapshot() : null;
    const key = (textTask ? 'pswb-text-intent-' : 'pswb-intent-') + user;
    const prior = priorIntent(key);
    await list();
    if (!user) return;
    if (textTask) {
      const accepted = jobs.find(
        (j) => j.action === 'prompt' && (runningJob(j) || (prior && prior.requestId === j.id))
      );
      if (accepted) {
        selected = accepted.id;
        sessionStorage.removeItem(key);
        paint();
        showView('results');
        notice('已定位上次的提示词任务。');
        return;
      }
    }
    if (!textTask) {
      if (!jobsLoaded) throw Error('请先刷新任务记录。');
      if (prior && jobs.some((job) => job.id === prior.requestId)) {
        selected = prior.requestId;
        liveComposeJobId = prior.requestId;
        paint();
        showView('results');
        notice('已找到上次提交的任务。');
        return;
      }
      if (activeImage()) {
        selected = activeImage().id;
        liveComposeJobId = selected;
        paint();
        notice('上一项生图任务正在处理中，可在下方卡片或结果页查看。');
        return;
      }
      if (kind === 'series' && (pendingSeriesRewrite || jobs.some((job) => job.action === 'prompt' && runningJob(job)))) {
        throw Error('请等待提示词整理完成后再生成套系。');
      }
    }
    if (dirty) throw Error('请先保存或取消设置页中未完成的接口修改。');
    if (!canRunMode(kind)) throw Error(textTask || kind === 'split' ? '请先配置文本 / 视觉模型。' : '请先配置生图模型。');
    if (seriesRewrite && !prompt && !lines.length) throw Error('请填写共用或套系提示词。');
    if (textTask && !seriesRewrite && !prompt) throw Error('请填写提示词。');
    if (!textTask) {
      const required = missingInput(lines, prompt);
      if (required) throw Error(required);
      let checkedHost;
      if (needsDocument) {
        imageStep = kind === 'retouch' ? '正在读取当前选区…' : '正在检查当前文档…';
        buttons();
        try {
          checkedHost = await readTarget(kind === 'retouch');
          confirmPanelDocument(target, checkedHost, kind === 'retouch');
        } finally {
          imageStep = '';
          buttons();
        }
      }
      if (hostMajor && followDocumentRatio && el('ratio').value !== 'auto' && !['cutout','split'].includes(kind)) {
        const ps = checkedHost || await checkPhotoshopStatus();
        if (!ps.connected) throw Error(ps.error || '无法读取当前画布。请重试或手动选择画幅。');
        lastPsStatus = ps;
        renderPsCapsule();
        el('ratio').value = closestDocumentRatio(ps.document);
        updateRatio();
        saveDrafts();
        buttons();
      }
    }
    const payload = { action: kind };
    if (kind !== 'split') payload.prompt = prompt;
    if (seriesRewrite) {
      payload.promptMode = 'series';
      payload.prompts = lines;
      if (payload.prompts.length > 8 || payload.prompts.some((line) => line.length > 6000)) {
        throw Error('套系草稿最多 8 行，每行最多 6000 字。');
      }
    }
    if (writer) {
      if (writer.instruction) payload.promptRevision = writer.instruction;
      if (writer.refs.length > 8) throw Error('写词最多使用 8 张参考图。');
      if (writer.refs.length) payload.files = writer.refs.map(({ file, role }) => file.jobId
        ? { jobId: file.jobId, index: file.index, role }
        : { name: file.name, data: file.data, role });
    }
    if (hostMajor) payload.hostMajor = hostMajor;
    if (!textTask) {
      if (needsDocument) payload.expectedTarget = target;
      if (kind === 'split') {
        const scope = el('split-source').value;
        const elements=splitElements();
        payload.source = scope === 'layer' ? 'layer' : 'document';
        payload.options = { splitMode: scope === 'auto' && !elements.length ? 'layered' : 'layeredRebuild', size:splitSize(),
          ...(elements.length && {layeredSelection:elements,layeredBackground:el('split-background').checked}) };
      }
      if (!['cutout', 'split'].includes(kind)) {
        payload.options = { size: sizeValue() };
        if (modes[kind].candidates) payload.options.count = count;
        const files = seriesLayout ? seriesFiles : references();
        if (modes[kind].maxRefs && files.length) {
          payload.files = files.map((f) => f.jobId ? { jobId: f.jobId, index: f.index } : { name: f.name, data: f.data });
          if (kind !== 'retouch') payload.source = 'files';
        }
        if (seriesLayout) {
          payload.prompts = lines;
          payload.pageReferences = assignments;
          payload.options.seriesLayout = seriesLayout;
        }
      }
    }
    const signature = JSON.stringify([savedConfig, prompt, seriesRewrite ? payload.prompts : textTask ? null : target,
      ...(writer && (writer.instruction || writer.refs.length) ? [writerSignature(writer)] : [])]);
    const requestId =
      prior && (!textTask || prior.signature === signature) ? prior.requestId : newRequestId();
    sessionStorage.setItem(
      key,
      JSON.stringify(textTask ? { signature, requestId } : { requestId })
    );
    if (!textTask) {
      pendingImage = requestId;
      imageStep = '正在提交…';
      buttons();
    }
    let reply;
    payload.requestId = requestId;

    try {
      reply = await api('/api/jobs', 'POST', payload);
    } catch (e) {
      if (e.status && e.status < 500) {
        sessionStorage.removeItem(key);
        if (!textTask) pendingImage = '';
      } else if (!textTask) {
        throw Error('尚未收到生图受理结果。再次点击将先核对任务，并沿用同一请求编号。');
      }
      throw e;
    } finally {
      if (!textTask) imageStep = '';
    }
    ++listVersion;
    sessionStorage.removeItem(key);
    if (!textTask) pendingImage = '';
    selected = reply.job.id;
    if (!textTask) liveComposeJobId = selected;
    jobs = [reply.job, ...jobs.filter((j) => j.id !== selected)];
    paint();
    if (seriesRewrite) {
      pendingSeriesRewrite = { id: selected, config: savedConfig, common: draft, pages, writer: writerSignature(writer) };
      notice('正在分别整理共用提示词和每张图的要求…');
      finishSeriesRewrite();
    } else if (textTask) {
      showView('results');
      notice('提示词正在整理中…');
    } else {
      notice('任务已提交，可在下方实时查看进度。');
    }
    try {
      await list();
    } catch (ignored) {
      notice('任务已受理，暂时无法刷新进度。可点击刷新查看。', true);
    }
  });
}

el('create').onsubmit = (ev) => {
  ev.preventDefault();
  submitTask(mode);
};
el('rewrite').onclick = () => submitTask('prompt');

el('adopt').onclick = () => {
  const job = currentJob();
  if (!job || job.action !== 'prompt') return;
  if (job.seriesPrompt) {
    fillSeriesPrompts(job.seriesPrompt);
    showView('compose');
    el('series-lines').focus();
    notice('已分别填入共用提示词和 ' + job.seriesPrompt.pages.length + ' 张套系提示词。');
  } else if (job.text) {
    if (mode === 'cutout') {
      mode = 'generate';
      updateMode();
    }
    showView('compose');
    setPrompt(job.text);
    el('prompt').focus();
    notice('已填入提示词。');
  }
};

function retryLayer(index) {
  return action(async () => {
    const job = currentJob();
    if (!job?.canRetryLayers || !hostMajor || (index!==undefined && !job.layers?.some(layer=>layer.index===index && layer.canRetry))) return;
    await api('/api/jobs/' + job.id + '/retry-layers','POST',{major:hostMajor,...(index!==undefined && {index})});
    await list();
  });
}

el('retry-layers').onclick = () => retryLayer();

function retryJobPage(jobId,page) {
  return action(async () => {
    if (dirty || activeImage()) throw Error('请先保存配置，并等待当前任务完成。');
    const key = 'pswb-page-retry-' + user + '-' + jobId + '-' + page.index;
    const requestId = priorIntent(key)?.requestId || newRequestId();
    const acceptUncertain = page.status === 'interrupted';
    if (acceptUncertain && !window.confirm('请先核对供应商记录。确认要再次发送「' + page.name + '」吗？')) return;
    sessionStorage.setItem(key,JSON.stringify({requestId}));
    try {
      await api('/api/jobs/' + jobId + '/retry-page','POST',{index:page.index,requestId,acceptUncertain});
    } catch (error) {
      if (error.status && error.status < 500) sessionStorage.removeItem(key);
      throw error;
    }
    sessionStorage.removeItem(key);
    await list();
  });
}

function applyCurrentJob(seriesDestination) {
  return action(async () => {
    const job = currentJob();
    if (!job || !job.canApply) return;
    if (!hostMajor) throw Error(hostHint);
    if (job.targetMajor && job.targetMajor !== hostMajor) throw Error('请从 Photoshop ' + job.targetMajor + '.x 的工作台回贴此任务。');
    const body = { major: hostMajor };
    if (seriesDestination) body.seriesDestination = seriesDestination;
    if (modes[job.action] && modes[job.action].candidates) body.outputIndex = outputIndex;
    if (job.action === 'retouch') body.opacity = Number(el('apply-opacity').value);
    const response = await api(
      '/api/jobs/' + selected + '/apply',
      'POST',
      body
    );
    await list();
    notice(response.job.error || response.job.message, Boolean(response.job.error));
  });
}

el('apply').onclick = () => applyCurrentJob();
el('series-new-document').onclick = () => applyCurrentJob('new');

el('apply-opacity').oninput = () => {
  el('opacity-value').textContent = el('apply-opacity').value + '%';
};
el('refresh').onclick = () => action(list);

el('reuse-recipe').onclick = () => action(async () => {
  const job = currentJob();
  if (!job || !job.hasRecipe || !modes[job.action]) return;
  const res = await api('/api/jobs/' + job.id + '/recipe');
  const recipe = res.recipe;
  if (!user || view !== 'results' || selected !== job.id || !recipe || recipe.action !== job.action) return;
  promptsByMode[mode] = el('prompt').value;
  const before = {
    mode,
    prompts: Object.assign({}, promptsByMode),
    pages: el('series-lines').value,
    seriesLayout:el('series-layout').value,
    seriesReferences,
    refs: refsByMode[recipe.action] || [],
    missing: missingRefs[recipe.action] || 0,
    size: sizeValue(),
    followDocumentRatio,
    count
  };
  mode = recipe.action;
  refsByMode[mode] = [];
  missingRefs[mode] = Math.min(recipe.referenceCount || 0, modes[mode].maxRefs || 0);
  if (mode === 'series') {
    seriesReferences = [];
    el('series-lines').value = (recipe.prompts || []).join('\n');
    el('series-layout').value = recipe.seriesLayout === 'document' ? 'document' : 'new';
  }
  el('prompt').value = recipe.prompt || '';
  restoreOutputOptions(recipe.options || {});
  updateMode();
  saveDrafts();
  showView('compose');
  clearTimeout(toastTimer);
  notice('已填入任务参数。' + (missingRefs[mode] ? '请重新添加 ' + missingRefs[mode] + ' 张图片。' : ''));
  undoRecipe = () => {
    refsByMode[recipe.action] = before.refs;
    missingRefs[recipe.action] = before.missing;
    mode = before.mode;
    promptsByMode = before.prompts;
    el('prompt').value = promptsByMode[mode] || '';
    el('series-lines').value = before.pages;
    el('series-layout').value = before.seriesLayout;
    seriesReferences = before.seriesReferences;
    restoreOutputOptions(before);
    updateMode();
    saveDrafts();
  };
  el('undo-recipe').hidden = false;
  toastTimer = setTimeout(() => {
    if (undoRecipe) notice('');
  }, 6500);
});

el('undo-recipe').onclick = () => {
  if (!undoRecipe || busy) return;
  const fn = undoRecipe;
  undoRecipe = null;
  fn();
  notice('已恢复填入前的草稿。');
};

function dismissUndo() {
  if (undoRecipe) notice('');
}

el('create').addEventListener('input', dismissUndo, true);
el('create').addEventListener('change', dismissUndo, true);
el('create').addEventListener('click', (event) => {
  if (event.target && event.target.closest && event.target.closest('button')) dismissUndo();
}, true);

el('job-storage').onclick = async () => {
  const job = currentJob(), accountRevision = revision;
  if (!job) return;
  try {
    const result = await api('/api/jobs/' + job.id + '/storage');
    if (revision !== accountRevision || selected !== job.id) return;
    const field = el('job-storage-path');
    field.dataset.job = job.id;
    field.value = result.path;
    field.hidden = false;
    field.focus();
    field.select();
  } catch (error) {
    if (revision === accountRevision) notice(error.message, true);
  }
};

el('use-output-reference').onclick = () => {
  const job = currentJob(), output = job && job.outputs[outputIndex];
  if (busy || !output) return;
  const refs = refsByMode.reference || (refsByMode.reference = []);
  const exists = refs.some((file) => file.jobId === job.id && file.index === outputIndex);
  if (!exists && refs.length >= modes.reference.maxRefs) {
    notice('参考生图已放满 ' + modes.reference.maxRefs + ' 张图片，请先移除一张。', true);
    return;
  }
  promptsByMode[mode] = el('prompt').value;
  if (!exists) {
    refs.push({ jobId: job.id, index: outputIndex, name: output.name, url: output.url });
    if (missingRefs.reference > 1) missingRefs.reference--;
    else delete missingRefs.reference;
  }
  mode = 'reference';
  el('prompt').value = promptsByMode[mode] || '';
  updateMode();
  saveDrafts();
  showView('compose');
  el('prompt').focus();
  notice(exists ? '这张图已在参考栏中。' : '已将第 ' + (outputIndex + 1) + ' 张结果加入参考。');
};

el('history').onchange = () => {
  selected = el('history').value;
  paint();
};

function markButtons(group, value) {
  Array.from(el(group).children).forEach((b) =>
    b.setAttribute('aria-pressed', String(Number(b.dataset.value) === value))
  );
}

el('count').onclick = (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('button[data-value]') : null;
  if (busy || !btn) return;
  count = Number(btn.dataset.value);
  markButtons('count', count);
  saveDrafts();
  buttons();
};

el('ratio').onchange = () => {
  pendingRatioCheck = null;
  followDocumentRatio = el('ratio').value === 'auto';
  updateRatio();
  saveDrafts();
  buttons();
};

el('size').onclick = async (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('button[data-value]') : null;
  if (busy || !btn) return;
  scale = Number(btn.dataset.value);
  if (followDocumentRatio || el('ratio').value === 'custom') {
    let doc = null;
    if (hostMajor) {
      const status = checkPhotoshopStatus();
      pendingRatioCheck = status;
      buttons();
      try {
        const ps = await status;
        if (status !== pendingRatioCheck) return;
        if (!ps.connected) throw Error(ps.error || '无法读取当前画布。');
        doc = ps.document;
        lastPsStatus = ps;
        renderPsCapsule();
      } catch (error) {
        if (status !== pendingRatioCheck) return;
        el('ratio').value = 'auto';
        followDocumentRatio = true;
        notice((error.message || '无法读取当前画布。') + ' 请重试或手动选择画幅。', true);
        pendingRatioCheck = null;
        updateRatio();
        saveDrafts();
        buttons();
        return;
      }
    }
    followDocumentRatio = true;
    el('ratio').value = closestDocumentRatio(doc);
  }
  pendingRatioCheck = null;
  updateRatio();
  saveDrafts();
  buttons();
};

function switchModeTo(nextMode) {
  if (busy || !modes[nextMode] || nextMode === mode) return;
  promptsByMode[mode] = el('prompt').value;
  mode = nextMode;
  el('mode').value = mode;
  setPrompt(promptsByMode[mode] || '');
  updateMode();
}

el('mode').onchange = () => {
  if (busy) return;
  const nextMode = el('mode').value;
  if (!modes[nextMode]) return;
  promptsByMode[mode] = el('prompt').value;
  mode = nextMode;
  setPrompt(promptsByMode[mode] || '');
  updateMode();
};

el('mode-grid').onclick = (event) => {
  const tile = event.target && event.target.closest ? event.target.closest('button[data-mode]') : null;
  if (!tile || busy) return;
  switchModeTo(tile.dataset.mode);
};

el('split-source').onchange = updateMode;
el('split-elements').oninput = buttons;
el('split-background').onchange = buttons;
el('split-size').onchange = buttons;
el('split-custom-size').oninput = buttons;

// Prompt Library Modal
const libraryStates = {
  add: '新增', same: '相同内容，跳过', conflict: '与收藏同名',
  duplicate: '文件内重复，跳过', fileConflict: '文件内同名，保留第一条'
};
const libraryTitle = (item) => item.title || item.text.trim().split(/\r?\n/)[0].slice(0, 48);
const libraryGroup = (item) => item.group || '';
const libraryGroupLabel = (item) => libraryGroup(item) || '未分组';
const inLibraryGroup = (item) => !el('library-group').value || 'g:' + libraryGroup(item) === el('library-group').value;

function syncLibraryButtons() {
  el('library-add').disabled = busy || !el('prompt').value.trim();
  el('library-export').disabled = busy || !libraryCache.some(inLibraryGroup);
  el('library-import').disabled = busy;
  el('library-import-apply').disabled = busy || !libraryImport ||
    !(libraryImport.plan.counts.add || (libraryImport.plan.counts.conflict && el('library-conflicts').value === 'replace'));
}

function renderLibraryGroups() {
  const filter = el('library-group'), current = filter.value;
  const groups = [...new Set(libraryCache.concat(libraryBuiltins).map(libraryGroup))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  filter.textContent = '';
  filter.add(new Option('全部分组', ''));
  const choices = el('library-group-options');
  choices.textContent = '';
  groups.forEach((group) => {
    filter.add(new Option(group || '未分组', 'g:' + group));
    if (group) choices.appendChild(new Option(group, group));
  });
  if (Array.from(filter.options).some((option) => option.value === current)) filter.value = current;
}

function renderLibrary() {
  const query = el('library-search').value.trim().toLowerCase();
  const listEl = el('library-items');
  listEl.textContent = '';
  const items = libraryCache.concat(libraryBuiltins).filter((item) =>
    inLibraryGroup(item) && [item.title || '', libraryGroupLabel(item), item.text].some((value) => value.toLowerCase().includes(query)));
  if (!items.length) listEl.textContent = '没有匹配的提示词。';
  items.forEach((item, index) => {
    const builtin = libraryBuiltins.includes(item);
    const row = document.createElement('div'),
      title = document.createElement('h3'),
      group = document.createElement('small'),
      body = document.createElement('p'),
      btns = document.createElement('div');
    row.className = 'library-item';
    title.textContent = libraryTitle(item);
    group.className = 'muted';
    group.textContent = libraryGroupLabel(item) + (builtin ? ' · 内置' : ' · 收藏');
    row.setAttribute('aria-label', '模板 ' + (index + 1) + '：' + title.textContent);
    body.textContent = item.text;
    btns.className = 'actions';
    const use = document.createElement('button'),
      edit = document.createElement('button'),
      remove = document.createElement('button');
    use.type = edit.type = remove.type = 'button';
    use.className = 'quiet small-btn';
    use.textContent = '填入提示词';
    edit.className = 'link';
    edit.textContent = builtin ? '存入收藏' : '编辑';
    edit.onclick = () => showLibraryEditor(item, builtin);
    remove.className = 'link';
    remove.textContent = '删除';
    use.onclick = () => {
      if (!busy) {
        setPrompt(item.text);
        closeLibrary();
      }
    };
    remove.onclick = () => editLibrary('/api/account/prompts/remove', { id: item.id }, '已从提示词库删除。');
    btns.appendChild(use);
    btns.appendChild(edit);
    if (!builtin) btns.appendChild(remove);
    row.appendChild(title);
    row.appendChild(group);
    row.appendChild(body);
    row.appendChild(btns);
    listEl.appendChild(row);
  });
  syncLibraryButtons();
}

function showLibraryEditor(item, copy) {
  if (busy) return;
  libraryEditing = { id: copy ? '' : item.id, text: item.text };
  el('library-name').value = item.title || '';
  el('library-group-name').value = item.group || '';
  el('library-text').value = item.text;
  el('library-form').hidden = false;
  el('library-name').focus();
}

function resetLibraryEditor() {
  libraryEditing = null;
  el('library-form').reset();
  el('library-form').hidden = true;
}

function resetLibraryImport() {
  libraryImport = null;
  el('library-preview').hidden = true;
  el('library-import-rows').textContent = '';
  el('library-import-count').textContent = '';
  el('library-file').value = '';
  syncLibraryButtons();
}

function resetLibraryControls() {
  resetLibraryEditor();
  resetLibraryImport();
  el('library-status').textContent = '';
  el('library-export-path').value = '';
  el('library-export-path').hidden = true;
}

function libraryAction(fn) {
  action(async () => {
    try {
      await fn();
    } catch (e) {
      if (el('library').hidden) throw e;
      el('library-status').textContent = e.message;
    }
  });
}

function acceptLibrary(response, status) {
  if (Array.isArray(response.templates)) libraryBuiltins = response.templates;
  libraryCache = Array.isArray(response.prompts) ? response.prompts : [];
  el('library-status').textContent = status || '';
  renderLibraryGroups();
  renderLibrary();
}

function editLibrary(path, payload, success) {
  libraryAction(async () => {
    const response = await api(path, 'POST', payload);
    if (!user) return;
    resetLibraryEditor();
    acceptLibrary(response, success);
  });
}

function renderLibraryPreview(source, plan) {
  libraryImport = { source, plan };
  const kind = plan.kind || 'CSV';
  el('library-preview-title').textContent = kind + ' 导入预览';
  const counts = plan.counts;
  el('library-import-count').textContent = '新增 ' + counts.add + ' 条 · 相同 ' + counts.same + ' 条 · 与收藏冲突 ' +
    counts.conflict + ' 条 · 文件内重复或同名 ' + (counts.duplicate + counts.fileConflict) + ' 条。';
  const list = el('library-import-rows');
  list.textContent = '';
  const fragment = document.createDocumentFragment();
  plan.rows.forEach(({ row, status, item, current }) => {
    const detail = document.createElement('details'), summary = document.createElement('summary'), body = document.createElement('p');
    summary.textContent = row + ' · ' + libraryStates[status] + ' · ' + libraryGroupLabel(item) + ' / ' + libraryTitle(item);
    body.textContent = current && status === 'conflict' ? kind + ' 正文\n' + item.text + '\n\n收藏中的正文\n' + current.text : item.text;
    detail.appendChild(summary);
    detail.appendChild(body);
    fragment.appendChild(detail);
  });
  list.appendChild(fragment);
  el('library-conflicts').value = 'skip';
  el('library-conflicts').disabled = !counts.conflict;
  el('library-preview').hidden = false;
  syncLibraryButtons();
}

el('library-search').oninput = renderLibrary;
el('library-group').onchange = renderLibrary;

function closeLibrary() {
  el('library').hidden = true;
  resetLibraryControls();
  document.body.classList.remove('editing');
  el('prompt').focus();
}

el('library-open').onclick = () => libraryAction(async () => {
  const response = await api('/api/account/prompts');
  if (!user) return;
  resetLibraryControls();
  el('library-search').value = '';
  el('library-group').value = '';
  acceptLibrary(response, '');
  el('library').hidden = false;
  document.body.classList.add('editing');
  el('library-close').focus();
});
el('library-close').onclick = () => {
  if (!busy) closeLibrary();
};
el('library').onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && !busy) closeLibrary();
  if (e.key === 'Tab') {
    const controls = Array.from(el('library').querySelectorAll('button, input, select, textarea, summary')).filter(control =>
      !control.disabled && !control.closest('[hidden]') && control.offsetParent);
    const first = controls[0],
      last = controls[controls.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
};
el('library-add').onclick = () => {
  const text = el('prompt').value.trim();
  if (!text) return;
  const group = el('library-group').value.slice(2);
  showLibraryEditor({ title: group ? text.split(/\r?\n/)[0].slice(0, 80) : '', group, text }, true);
};
el('library-edit-cancel').onclick = () => {
  if (!busy) resetLibraryEditor();
};
el('library-form').onsubmit = (event) => {
  event.preventDefault();
  if (!libraryEditing) return;
  const { id, text: original } = libraryEditing;
  const text = el('library-text').value;
  const entry = {
    title: el('library-name').value, group: el('library-group-name').value,
    text: text === original.replace(/\r\n?/g, '\n') ? original : text
  };
  editLibrary('/api/account/prompts' + (id ? '/edit' : ''), { ...entry, ...(id && { id }) }, '已保存到收藏。');
};
el('library-import').onclick = () => {
  if (!busy) el('library-file').click();
};
el('library-file').onchange = (event) => {
  const file = event.target.files[0];
  if (!file) return;
  resetLibraryImport();
  libraryAction(async () => {
    const xlsx = /\.xlsx$/i.test(file.name);
    if (!xlsx && !/\.csv$/i.test(file.name)) throw Error('请选择 CSV 或 XLSX 文件。');
    if (!file.size || file.size > 8 * 1024 * 1024) throw Error('请选择 8 MiB 以内的非空 CSV 或 XLSX 文件。');
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(Error('无法读取模板文件。'));
      if (xlsx) reader.readAsDataURL(file);
      else reader.readAsArrayBuffer(file);
    });
    let source;
    try {
      source = xlsx ? { xlsx: data.slice(data.indexOf(',') + 1) }
        : { csv: new TextDecoder('utf-8', { fatal: true }).decode(data) };
    }
    catch (ignored) { throw Error('CSV 请用 UTF-8 编码保存。'); }
    const plan = await api('/api/account/prompts/preview', 'POST', source);
    if (user) {
      el('library-status').textContent = '';
      renderLibraryPreview(source, plan);
    }
  });
};
el('library-conflicts').onchange = syncLibraryButtons;
el('library-import-cancel').onclick = () => {
  if (!busy) resetLibraryImport();
};
el('library-import-apply').onclick = () => libraryAction(async () => {
  if (!libraryImport) return;
  const { source, plan } = libraryImport;
  try {
    const response = await api('/api/account/prompts/import', 'POST', {
      ...source, token: plan.token, conflicts: el('library-conflicts').value
    });
    if (!user) return;
    resetLibraryImport();
    acceptLibrary(response, '已导入 ' + response.imported.added + ' 条，覆盖 ' + response.imported.replaced + ' 条。');
  } catch (error) {
    if (error.status !== 409) throw error;
    renderLibraryPreview(source, await api('/api/account/prompts/preview', 'POST', source));
    el('library-status').textContent = error.message;
  }
});
el('library-export').onclick = () => libraryAction(async () => {
  const group = el('library-group').value;
  const response = await api('/api/account/prompts/export', 'POST', group ? { group: group.slice(2) } : {});
  if (!user) return;
  el('library-status').textContent = '已导出 ' + response.count + ' 条到保存目录。';
  el('library-export-path').hidden = false;
  el('library-export-path').value = response.path;
  el('library-export-path').select();
});

// IME-safe Draft Bindings (do NOT alter the IME recovery contract)
const creationDraftIdentity = () => [revision, activePreset, mode, view].join(':');
const seriesImeKey = bindPanelDraft(el('series-lines'), draftChanged, creationDraftIdentity);
const promptImeKey = bindPanelDraft(el('prompt'), () => {
  promptCount();
  draftChanged();
}, creationDraftIdentity);
const expandedImeKey = bindPanelDraft(el('editor-text'), () => {}, () =>
  creationDraftIdentity() + ':' + el('editor').hidden);

function bindComposeShortcut(field, imeKey) {
  field.addEventListener('keydown', (event) => {
    if (imeKey(event)) return;
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.repeat) return;
    event.preventDefault();
    if (!el('generate').disabled) submitTask(mode);
  });
}

bindComposeShortcut(el('prompt'), promptImeKey);
bindComposeShortcut(el('series-lines'), seriesImeKey);

el('prompt-clear').onclick = () => {
  setPrompt('');
  el('prompt').focus();
};

el('prompt-expand').onclick = () => {
  el('editor-text').value = el('prompt').value;
  el('editor').hidden = false;
  el('editor-native').hidden = !hostMajor;
  el('editor-status').textContent = '';
  document.body.classList.add('editing');
  el('editor-text').focus();
};

function closeEditor() {
  el('editor').hidden = true;
  document.body.classList.remove('editing');
  el('prompt').focus();
}

async function editInPhotoshop(id) {
  if (!user || !hostMajor || nativeDraftField) return;
  const field = el(id), original = field.value, owner = user, slot = activePreset, kind = mode, rev = revision;
  const expanded = id === 'editor-text', waiting = '请在 Photoshop 弹窗中输入…';
  const sameDraft = () => user === owner && revision === rev && activePreset === slot &&
    (id === 'agent-prompt' || mode === kind) && (!expanded || !el('editor').hidden);
  const status = (message, error = false) => {
    if (expanded) el('editor-status').textContent = message;
    else notice(message, error);
  };
  nativeDraftField = field;
  buttons();
  status(waiting);
  try {
    const result = await api('/api/photoshop/prompt-editor', 'POST', { major: hostMajor, text: original });
    if (!sameDraft()) return;
    if (typeof result.text === 'string' && field.value !== original && field.value !== result.text) {
      status('原草稿已更新，本次系统输入未覆盖它。', true);
      return;
    }
    if (typeof result.text === 'string' && result.text !== original) {
      field.value = result.text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (expanded || el('notice-text').textContent === waiting) status('');
    if (field.getClientRects().length) field.focus();
  } catch (error) {
    if (sameDraft()) status(error.message, true);
  } finally {
    nativeDraftField = null;
    buttons();
  }
}

el('prompt-native').onclick = () => editInPhotoshop('prompt');
el('agent-native').onclick = () => editInPhotoshop('agent-prompt');
el('editor-native').onclick = () => editInPhotoshop('editor-text');
el('editor-save').onclick = () => {
  setPrompt(el('editor-text').value);
  closeEditor();
};
el('editor-close').onclick = closeEditor;
el('editor').onkeydown = (e) => {
  if (e.target === el('editor-text') && expandedImeKey(e)) return;
  if (!el('editor-close').disabled && e.key === 'Escape') {
    e.preventDefault();
    closeEditor();
  }
  if (e.key === 'Tab') {
    if (!e.shiftKey && document.activeElement === el('editor-save')) {
      e.preventDefault();
      (hostMajor ? el('editor-native') : el('editor-close')).focus();
    } else if (
      e.shiftKey &&
      document.activeElement === (hostMajor ? el('editor-native') : el('editor-close'))
    ) {
      e.preventDefault();
      el('editor-save').focus();
    }
  }
};

// Reference File Uploads & PS Snapshots
function referenceBytes(file) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mime) || !file.data) {
    throw Error('请选择 PNG、JPEG 或 WebP 图片。');
  }
  const bytes = Math.floor((file.data.length * 3) / 4) - (file.data.match(/=+$/) || [''])[0].length;
  if (bytes > 8 * 1024 * 1024) throw Error('每张参考图最多 8 MiB。');
  return bytes;
}

function attach(files) {
  const prior = references(),
    maximum = modes[mode].maxRefs;
  if (!maximum || files.length + prior.length > maximum) {
    throw Error('当前模式最多添加 ' + maximum + ' 张图片。');
  }
  const total = prior.concat(files).reduce((sum, file) => sum + (file.jobId ? 0 : referenceBytes(file)), 0);
  if (total > 24 * 1024 * 1024) throw Error('参考图合计最多 24 MiB。');
  prior.push(...files);
  if (missingRefs[mode] > files.length) missingRefs[mode] -= files.length;
  else delete missingRefs[mode];
  saveDrafts();
  renderRefs();
  buttons();
}

async function readReferenceFile(file) {
  if (file.size > 8 * 1024 * 1024) throw Error('每张参考图最多 8 MiB。');
  const image = await new Promise((ok, fail) => {
    const reader = new FileReader();
    reader.onerror = () => fail(Error('无法读取文件：' + file.name));
    reader.onload = () => {
      const result = String(reader.result),
        comma = result.indexOf(',');
      const inferred = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp'
      }[file.name.split('.').pop().toLowerCase()];
      ok({ name: file.name, mime: file.type || inferred, data: result.slice(comma + 1) });
    };
    reader.readAsDataURL(file);
  });
  referenceBytes(image);
  return image;
}

function importDroppedOrPastedImages(fileList) {
  const chosen = Array.from(fileList || []).filter((f) =>
    ['image/png', 'image/jpeg', 'image/webp'].includes(f.type) || /\.(?:png|jpe?g|webp)$/i.test(f.name || '')
  );
  if (!chosen.length) throw Error('仅支持 PNG、JPEG 或 WebP 图片。');
  if (!modes[mode].maxRefs) throw Error('当前模式不支持参考图附件。');
  if (chosen.length + references().length > modes[mode].maxRefs) {
    throw Error('所选图片超出此模式上限。');
  }
  if (
    chosen.some((f) => f.size > 8 * 1024 * 1024) ||
    chosen.reduce((n, f) => n + f.size, 0) > 24 * 1024 * 1024
  ) {
    throw Error('每张最多 8 MiB，参考图合计最多 24 MiB。');
  }
  return Promise.all(chosen.map(readReferenceFile)).then((images) => {
    attach(images);
    if (!el('ref-block').hidden) el('ref-block').open = true;
    notice('已添加 ' + images.length + ' 张参考图。');
  });
}

function bindImageDropTarget(zone) {
  zone.addEventListener('dragover', (event) => {
    if (busy || !modes[mode].maxRefs) return;
    const types = event.dataTransfer && Array.from(event.dataTransfer.types || []);
    if (!types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    zone.classList.add('is-dragover');
  });
  zone.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && zone.contains(event.relatedTarget)) return;
    zone.classList.remove('is-dragover');
  });
  zone.addEventListener('drop', (event) => {
    zone.classList.remove('is-dragover');
    if (busy || !modes[mode].maxRefs) return;
    const files = event.dataTransfer && event.dataTransfer.files;
    if (!files || !files.length) return;
    event.preventDefault();
    action(() => importDroppedOrPastedImages(files));
  });
}

bindImageDropTarget(el('ref-block'));
bindImageDropTarget(el('prompt-block'));

el('prompt').addEventListener('paste', (event) => {
  if (busy || !modes[mode].maxRefs || !event.clipboardData) return;
  const plain = event.clipboardData.getData('text/plain');
  if (plain) return;
  const imageFiles = Array.from(event.clipboardData.files || []).filter((f) => String(f.type || '').startsWith('image/'));
  if (!imageFiles.length) return;
  event.preventDefault();
  action(() => importDroppedOrPastedImages(imageFiles));
});

el('ref-disk').onclick = () => el('files').click();
el('files').onchange = (e) => {
  const chosen = Array.from(e.target.files);
  el('files').value = '';
  if (!chosen.length) return;
  action(async () => {
    if (chosen.length + references().length > modes[mode].maxRefs) {
      throw Error('所选图片超出此模式上限。');
    }
    if (
      chosen.some((f) => f.size > 8 * 1024 * 1024) ||
      chosen.reduce((n, f) => n + f.size, 0) > 24 * 1024 * 1024
    ) {
      throw Error('每张最多 8 MiB，参考图合计最多 24 MiB。');
    }
    attach(await Promise.all(chosen.map(readReferenceFile)));
  });
};

el('quick-studio-grid').onclick = (event) => {
  const tile = event.target && event.target.closest ? event.target.closest('button[data-quick]') : null;
  if (!tile || busy || quickRunning) return;
  const quickId = tile.dataset.quick;
  if (!hostMajor) {
    notice(hostHint, true);
    return;
  }
  action(async () => {
    quickRunning = quickId;
    tile.classList.add('is-running');
    try {
      const outcome = await runPanelDocumentAction('/api/photoshop/quick-action', {action:quickId});
      if (outcome && outcome.photoshop) {
        lastPsStatus = outcome.photoshop;
        renderPsCapsule();
      }
      notice(outcome.message || '已在 Photoshop 执行快捷操作。');
    } finally {
      tile.classList.remove('is-running');
      quickRunning = '';
    }
  });
};

function updateRefHelp() {
  el('ref-help').textContent = {
    auto: '自动取图优先选区，其次为当前图层。',
    layer: '整层取图会读取当前图层。',
    selection: '选区取图仅保留选中像素。',
    layerSelection: '仅取活动层在选区外接矩形中的像素。'
  }[el('ref-scope').value];
}

el('ref-scope').onchange = updateRefHelp;
el('ref-ps').onclick = () =>
  action(async () => {
    if (!hostMajor) throw Error('请从 Photoshop 面板取图，或使用从文件添加。');
    const response = await runPanelDocumentAction('/api/photoshop/reference', {scope:el('ref-scope').value});
    attach([response.file]);
    notice(response.scope === 'layerSelection' ? '已添加当前层的选区矩形。' :
      response.scope === 'selection' ? '已添加当前选区快照。' : '已添加当前图层快照。');
  });

el('previous').onclick = () => {
  if (!busy && outputIndex > 0) {
    outputIndex--;
    paint();
  }
};
el('next').onclick = () => {
  if (!busy && currentJob() && outputIndex + 1 < currentJob().outputs.length) {
    outputIndex++;
    paint();
  }
};
el('download').onclick = () =>
  action(async () => {
    const result = await api('/api/jobs/' + selected + '/save', 'POST', { index: outputIndex });
    notice('图片已保存到 ' + result.path);
  });
el('place-output').onclick = () => action(async () => {
  const job=currentJob(), index=outputIndex;
  if (!job?.outputs[index] || !hostMajor) return;
  const previous=documentTarget(lastPsStatus);
  const ps=await readTarget(false);
  confirmPanelDocument(previous,ps,false);
  await api('/api/jobs/'+job.id+'/place','POST',{major:hostMajor,index,expectedTarget:documentTarget(ps)});
  notice('已将保存的结果置入「'+ps.document.name+'」。');
});
el('open-output').onclick = () =>
  action(async () => {
    const job = currentJob();
    if (!hostMajor || !job || !job.outputs[outputIndex]) return;
    await api('/api/jobs/' + job.id + '/open', 'POST', { index: outputIndex, major: hostMajor });
    notice('已在 Photoshop 单独打开这张图。');
  });

for (const name of ['compose', 'agent', 'results']) {
  el('tab-' + name).onclick = () => {
    returnToAgent = false;
    if (name === 'results' && view === 'agent') showAgentResult();
    else showView(name);
  };
}

// Account, Folder & Feedback inside Settings Page
async function copyFeedback(description) {
  const text = String(description || '').trim();
  if (!text) {
    el('feedback-text').focus();
    notice('请先填写要转交的问题描述。', true);
    return;
  }
  if (!accountData || !accountData.version) {
    const author = user;
    try {
      const data = await api('/api/account/panel');
      if (!author || author !== user) return;
      paintAccount(data);
    } catch (error) {
      if (author === user) notice(error.message, true);
      return;
    }
  }
  const template = [
    '自研图像工作台内测反馈',
    '插件版本 ' + accountData.version,
    'Photoshop ' + (hostMajor ? hostMajor + '.x' : '版本未识别'),
    '问题描述', text
  ].join('\n');
  const field = el('feedback-share-text');
  field.value = template;
  field.hidden = false;
  try {
    await navigator.clipboard.writeText(template);
    notice('已复制反馈模板，请发回内测邀请或安装包的原渠道。');
  } catch (ignored) {
    field.focus();
    field.select();
    notice('请按 Ctrl+C 复制选中的模板，再发回内测原渠道。');
  }
}

el('feedback-copy').onclick = () => copyFeedback(el('feedback-text').value);

function showNotes(id, listItems, feedback) {
  const box = el(id);
  box.textContent = '';
  if (!listItems.length) {
    box.textContent = feedback ? '暂无本机反馈记录。' : '暂无系统消息。';
    return;
  }
  listItems.forEach((item) => {
    const entry = document.createElement('div'),
      date = document.createElement('small'),
      body = document.createElement('p');
    entry.className = 'note-item';
    date.textContent = (item.date || '').slice(0, 10);
    if (item.title) {
      const title = document.createElement('strong');
      title.textContent = item.title;
      entry.appendChild(title);
    }
    body.textContent = feedback ? item.text : item.body;
    entry.appendChild(date);
    entry.appendChild(body);
    if (feedback) {
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'link';
      copy.textContent = '复制这条反馈';
      copy.onclick = () => copyFeedback(item.text);
      entry.appendChild(copy);
    }
    box.appendChild(entry);
  });
}

function paintAccount(data) {
  accountData = Object.assign({}, accountData || {}, data);
  el('account-name').textContent = accountData.username || user;
  el('account-version').textContent = accountData.version || '';
  el('folder').textContent = accountData.folder || '尚未设置自定义文件夹';
  el('folder-input').value = accountData.folder || '';
  showNotes('messages', accountData.messages || [], false);
  showNotes('feedback-list', accountData.feedback || [], true);
}

el('account-open').onclick = () =>
  action(async () => {
    paintAccount(await api('/api/account/panel'));
    openSettingsView('storage');
  });

el('account-close').onclick = () => {
  closeProviderEditor();
  rolePickers.image.close();
  rolePickers.vision.close();
  if (returnToAgent) {
    returnToAgent = false;
    showView('agent');
  } else {
    showView(workspaceBeforeAccount);
  }
};

async function saveFolder(folder) {
  const result = await api('/api/account/panel', 'PUT', { folder });
  paintAccount(result);
  el('folder-form').hidden = true;
  notice('图片保存位置已更新。');
}

el('choose-folder').onclick = () =>
  action(async () => {
    const fs = window.cep && window.cep.fs,
      picker = fs && (fs.showOpenDialogEx || fs.showOpenDialog);
    if (picker) {
      const response = picker.call(
        fs,
        false,
        true,
        '选择图片保存位置',
        (accountData && accountData.folder) || '',
        []
      );
      if (response && response.err === 0) {
        if (response.data && response.data[0]) await saveFolder(response.data[0]);
        return;
      }
    }
    if (hostMajor) {
      const result = await api('/api/account/folder-picker', 'POST', { major: hostMajor });
      if (result.folder) await saveFolder(result.folder);
    } else {
      el('folder-form').hidden = false;
      el('folder-input').focus();
    }
  });

el('folder-form').onsubmit = (e) => {
  e.preventDefault();
  action(() => saveFolder(el('folder-input').value.trim()));
};

el('feedback-form').onsubmit = (e) => {
  e.preventDefault();
  action(async () => {
    const text = el('feedback-text').value.trim();
    if (!text) throw Error('请输入反馈内容。');
    paintAccount(await api('/api/account/feedback', 'POST', { text }));
    el('feedback-text').value = '';
    notice('已保存到本机反馈记录。');
  });
};

updateRatio();
updateMode();
action(load);

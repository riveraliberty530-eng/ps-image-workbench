'use strict';

function createPanelAgent({ el, api, context, newRequestId, openSettings, openResult, readReference, capturePsReference, onTerminal }) {
  const tools = {
    inspect_document: '读取画布与图层', list_fonts: '查询可用字体', create_document: '新建画布', create_text: '添加文字',
    edit_text: '编辑文字', create_rectangle: '绘制矩形', create_shape: '绘制矢量形状', create_gradient_fill: '创建渐变图层',
    set_layer: '设置图层', apply_layer_style: '添加图层样式', transform_layer: '变换图层', align_layer: '对齐图层',
    distribute_layers: '等间距分布图层', duplicate_layer: '复制图层', reorder_layer: '调整图层顺序', delete_layer: '删除或解组图层',
    group_layers: '图层编组', adjust_brightness_contrast: '调整亮度与对比度', adjust_hue_saturation: '调整色相与饱和度',
    adjust_color_balance: '调整色彩平衡', adjust_levels: '调整色阶', adjust_vibrance: '调整自然饱和度',
    smart_filter: '添加智能滤镜', select_region: '设置选区', modify_selection: '修改选区', mask_selection: '从选区建立蒙版',
    resize_canvas: '调整画布尺寸', cutout_subject: '抠出主体', generate_image: '生成图片', edit_canvas_image: '重绘画布',
    retouch_selection: '重绘选区', export_document: '导出成品图片', photoshop_create_text_advanced: '创建排版文字',
    photoshop_edit_text_advanced: '调整文字排版', photoshop_create_vector_shape: '创建矢量形状',
    photoshop_create_curves_adjustment: '添加曲线调整层', photoshop_set_mask_properties: '调整蒙版属性',
    photoshop_apply_smart_filter: '应用智能滤镜', photoshop_create_frequency_separation: '创建高低频图层',
    photoshop_create_bezier_path: '绘制贝塞尔路径', photoshop_path_to_selection: '将路径转为选区',
    photoshop_select_polygon: '建立多边形选区', photoshop_set_document_guides: '添加参考线',
    compose_layout: '创建可编辑排版', design_brief: '拟定设计简报', refine_image_prompt: '整理生图提示词',
    review_design: '复核成品', save_design_result: '保存排版成品'
  };
  const statusLabels = {
    running: '执行中', completed: '已完成', stopped: '已停止', failed: '未完成', history: '历史记录'
  };
  let key = '', turns = [], timer, polling = false, stopping = false, stoppingSent = false;
  let visible = false, needsReconnect = false, message = '', enhancedAvailable = false;
  let enhancedPreferred = true, capabilityPending = null;
  let consentRecipient = '';
  let generation = 0, capabilityRequest = 0, lastLog = '', lastTurnId = '';
  let reference = null, readingReference = false, referenceVersion = 0;
  let draftBeforeTemplate = null, previousChat = null, intent = 'execute', checking = false;
  let historyRequest = 0;
  const suggestions = {
    execute: [['对象等间距', '将三个或更多独立对象沿水平方向等间距排列，保留两端位置和对象尺寸。对象不明确时先问我。'],
      ['添加标题', '添加可编辑标题「春日上新」，与商品左侧对齐，保留原有图层。']],
    advise: [['点评版式', '根据当前画布和图层，给出三条可操作的版式建议，按优先级排序。'],
      ['检查文字', '检查当前文档的标题和正文层级，指出最需要调整的一处并说明原因。']],
    continueExecute: [['微调间距', '沿用刚才的方案，统一同组元素间距，保持两端位置。'],
      ['统一字号', '沿用刚才的版式，把同级标题统一为相同字号，保留可编辑文字。']],
    continueAdvise: [['细化第一条', '把刚才的第一条建议细化成具体的 Photoshop 操作。'],
      ['再给一个方案', '在相同约束下，再给一个不同的设计方案，说明适合哪种使用场景。']]
  };

  function latest() { return turns[turns.length - 1]; }
  function running() { return latest() && latest().status === 'running'; }
  function validTurn(turn) {
    return turn && typeof turn.id === 'string' && typeof turn.prompt === 'string' &&
      Object.prototype.hasOwnProperty.call(statusLabels, turn.status);
  }
  function closeHistory() {
    ++historyRequest;
    el('agent-history-toggle').setAttribute('aria-expanded','false');
    el('agent-history').hidden = true;
    el('agent-history-list').textContent = '';
    el('agent-history-status').textContent = '';
    el('agent-history-retry').hidden = true;
  }
  function clearReference() {
    ++referenceVersion;
    reference = null;
    readingReference = false;
    el('agent-ref-file').value = '';
  }
  function save() {
    if (!key) return;
    try {
      sessionStorage.setItem(key, JSON.stringify({ turns, draft: el('agent-prompt').value, intent }));
    } catch (ignored) {}
    try {
      const marker = key + ':active';
      if (running()) localStorage.setItem(marker, latest().id);
      else if (latest() && localStorage.getItem(marker) === latest().id) localStorage.removeItem(marker);
    } catch (ignored) {}
  }
  function bindAccount() {
    const { user, slot, major } = context();
    const nextKey = user ? 'pswb-agent-' + [user, slot, major].join(':') : '';
    if (nextKey === key) return;
    clearTimeout(timer);
    ++generation;
    ++capabilityRequest;
    capabilityPending = null;
    enhancedPreferred = true;
    key = nextKey;
    turns = [];
    previousChat = null;
    intent = 'execute';
    resetCheck();
    closeHistory();
    el('agent-announcement').textContent = '';
    draftBeforeTemplate = null;
    el('agent-templates').open = el('agent-options').open = false;
    clearReference();
    el('agent-prompt').value = '';
    el('agent-preview').checked = false;
    el('agent-external').checked = false;
    polling = stopping = stoppingSent = needsReconnect = enhancedAvailable = false;
    message = '';
    if (key) {
      const legacyKey = slot === '1' ? 'pswb-agent-' + [user, '2', major].join(':') : '';
      try {
        let rawSaved = sessionStorage.getItem(key);
        if (!rawSaved && legacyKey) {
          const legacySaved = sessionStorage.getItem(legacyKey);
          if (legacySaved) {
            rawSaved = legacySaved;
            sessionStorage.setItem(key, legacySaved);
            sessionStorage.removeItem(legacyKey);
          }
        }
        const saved = JSON.parse(rawSaved) || {};
        if (Array.isArray(saved.turns)) turns = saved.turns.filter(validTurn).slice(-12);
        el('agent-prompt').value = typeof saved.draft === 'string' ? saved.draft : '';
        if (saved.intent === 'advise') intent = 'advise';
      } catch (ignored) {}
      try {
        if (localStorage.getItem(key + ':enhanced') === null && legacyKey && localStorage.getItem(legacyKey + ':enhanced') !== null) {
          localStorage.setItem(key + ':enhanced', localStorage.getItem(legacyKey + ':enhanced'));
        }
        enhancedPreferred = localStorage.getItem(key + ':enhanced') !== 'false';
        let id = localStorage.getItem(key + ':active');
        if (!id && legacyKey) {
          const legacyActive = localStorage.getItem(legacyKey + ':active');
          if (legacyActive) {
            id = legacyActive;
            localStorage.setItem(key + ':active', legacyActive);
            localStorage.removeItem(legacyKey + ':active');
          }
        }
        if (id && /^[a-z0-9-]{36}$/i.test(id) && (!latest() || latest().id !== id)) {
          turns.push({ id, prompt: '上一次的设计指令', status: 'running' });
        }
      } catch (ignored) {}
    }
    lastLog = '';
    if (visible && key) {
      checkCapabilities();
      schedule(0);
    }
  }
  function onLogout() {
    consentRecipient = '';
    el('agent-data-consent').checked = false;
    if (key) {
      // A shared workstation must not show a previous user's design conversations.
      const prefix = 'pswb-agent-' + context().user + ':';
      try {
        for (const name of Object.keys(sessionStorage)) {
          if (name.startsWith(prefix)) sessionStorage.removeItem(name);
        }
      } catch (ignored) {}
    }
    key = '';
    turns = [];
    previousChat = null;
    intent = 'execute';
    resetCheck();
    closeHistory();
    el('agent-announcement').textContent = '';
    draftBeforeTemplate = null;
    clearReference();
    clearTimeout(timer);
    ++generation;
    ++capabilityRequest;
    capabilityPending = null;
    visible = polling = stopping = stoppingSent = needsReconnect = enhancedAvailable = false;
    message = lastLog = '';
    el('agent-prompt').value = '';
    el('agent-preview').checked = false;
    el('agent-external').checked = false;
    el('agent-log').textContent = '';
  }
  function fold(entry, id, title, expanded, initiallyOpen) {
    const details = document.createElement('details'), summary = document.createElement('summary');
    details.dataset.id = id;
    details.open = id in expanded ? expanded[id] : Boolean(initiallyOpen);
    summary.textContent = title;
    details.appendChild(summary);
    entry.appendChild(details);
    return details;
  }
  function addCopy(parent, source, label, originalField) {
    const copy = document.createElement('button');
    let field = originalField;
    copy.type = 'button';
    copy.className = 'link';
    copy.textContent = label;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(source);
        copy.textContent = '已复制';
        return;
      } catch (ignored) {}
      if (!field) {
        field = document.createElement('textarea');
        field.readOnly = true;
        field.className = 'agent-image-prompt';
        field.setAttribute('aria-label', '完整原文');
        field.value = source;
        parent.appendChild(field);
      }
      field.hidden = false;
      field.focus();
      field.select();
      try {
        if (document.execCommand('copy')) {
          copy.textContent = '已复制';
          if (!originalField) { field.hidden = true; copy.focus(); }
          return;
        }
      } catch (ignored) {}
      copy.textContent = '已选中，请按 Ctrl+C';
    };
    parent.appendChild(copy);
  }
  function promptReceipt(details, prompt) {
    const field = document.createElement('textarea');
    field.className = 'agent-image-prompt';
    field.readOnly = true;
    field.rows = 5;
    field.setAttribute('aria-label', '完整生图提示词');
    field.value = prompt;
    details.appendChild(field);
    addCopy(details, prompt, '复制提示词', field);
  }
  function formattedText(parent, source) {
    let list = null, type = '';
    for (const line of source.split(/\r?\n/)) {
      const numbered = /^\s*(\d{1,4})(?:[.)]\s+|[、）]\s*)(\S.*)$/.exec(line);
      const bullet = !numbered && /^\s*[-*+]\s+(\S.*)$/.exec(line);
      const next = numbered ? 'ol' : bullet ? 'ul' : '';
      if (next !== type || !line.trim()) list = null;
      type = next;
      if (!line.trim()) continue;
      const part = document.createElement(type ? 'li' : 'p');
      if (type && !list) { list = document.createElement(type); parent.appendChild(list); }
      if (numbered) part.value = Number(numbered[1]);
      const body = numbered ? numbered[2] : bullet ? bullet[1] : line;
      const pieces = body.split(/\*\*(.+?)\*\*/g);
      if (pieces.length === 1) part.textContent = body;
      else pieces.forEach((piece, index) => {
        if (!piece) return;
        const inline = document.createElement(index % 2 ? 'strong' : 'span');
        inline.textContent = piece;
        part.appendChild(inline);
      });
      (list || parent).appendChild(part);
    }
  }
  function designReceipts(entry, turn, expanded) {
    const steps = turn.steps, submittedPrompts = steps.filter(step =>
      step.tool !== 'refine_image_prompt' && (step.status === 'completed' || step.jobId) && step.imagePrompt);
    const hasComposite = steps.some(step => step.tool === 'save_design_result' && step.jobId);
    steps.forEach((step, index) => {
      const id = turn.id + '-' + index;
      const needsReview = step.tool === 'review_design' && step.status === 'needs_review';
      if ((step.tool === 'design_brief' || step.tool === 'review_design') && (step.detail || needsReview)) {
        const title = step.tool === 'design_brief' ? '设计简报' :
          needsReview ? '复核发现问题' :
          step.status === 'skipped' ? '成品复核 · 已跳过' : step.status === 'failed' ? '成品复核 · 未完成' : '成品复核';
        const details = fold(entry, id, title, expanded, needsReview || step.status === 'failed');
        const text = document.createElement('div');
        text.className = 'agent-design-note agent-prose';
        const detail = step.detail || '';
        const note = needsReview && step.issue && !detail.includes(step.issue) ?
          [detail, step.issue].filter(Boolean).join('\n') : detail;
        formattedText(text, note);
        details.appendChild(text);
        if (note) addCopy(details, note, step.tool === 'review_design' ? '复制复核意见' : '复制简报');
      }
      if (typeof step.imagePrompt === 'string' && step.imagePrompt) {
        const submitted = submittedPrompts.includes(step);
        if (submitted || !submittedPrompts.some(done => done.imagePrompt === step.imagePrompt)) {
          const title = submitted ? '实际生图提示词' : '拟用生图提示词';
          promptReceipt(fold(entry, id + '-prompt', title, expanded), step.imagePrompt);
        }
      }
      if (step.jobId) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'link agent-result-link';
        button.textContent = step.status !== 'completed' ? '查看图像任务' :
          step.tool === 'save_design_result' ? '查看排版成品' : hasComposite ? '查看生成底图' : '查看图片';
        button.onclick = () => openResult(step.jobId);
        entry.appendChild(button);
      }
    });
  }
  function renderLog() {
    if (!visible) return;
    const fingerprint = JSON.stringify(turns);
    if (fingerprint === lastLog) return;
    lastLog = fingerprint;
    const log = el('agent-log');
    log.hidden = !turns.length;
    const activeId = latest() ? latest().id : '';
    const follow = activeId !== lastTurnId || log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    lastTurnId = activeId;
    const previousScroll = log.scrollTop;
    const expanded = {};
    for (const details of log.querySelectorAll('details')) expanded[details.dataset.id] = details.open;
    log.textContent = '';
    let activeReply;
    for (const turn of turns) {
      const article = document.createElement('article');
      article.className = 'agent-turn';
      const kind = turn.status === 'history' ? '历史记录' : turn.intent === 'advise' ? '建议' : '执行';
      const entry = turn === latest() ? article : fold(article, turn.id + '-past', kind + ' · ' + turn.prompt, expanded, false);
      if (entry !== article) entry.className = 'agent-past';
      const request = document.createElement('p');
      request.className = 'agent-request';
      request.textContent = turn.prompt;
      if (turn.prompt.length > 140 || turn.prompt.split('\n').length > 3) {
        const full = fold(entry, turn.id + '-request', '本轮指令 · ' + turn.prompt.slice(0, 26) + '…', expanded);
        full.appendChild(request);
      } else entry.appendChild(request);
      if (turn.referenceName) {
        const file = document.createElement('small');
        file.textContent = '本轮参考图 · ' + turn.referenceName;
        entry.appendChild(file);
      }
      const reply = document.createElement('div');
      reply.className = 'agent-reply agent-prose' + (turn.status === 'failed' ? ' agent-error' : '');
      const replySource = [turn.reply, turn.error].filter(Boolean).join('\n');
      formattedText(reply, replySource ||
        (turn.status === 'running' && turn.steps && turn.steps.length
          ? '正在处理 · ' + (tools[turn.steps[turn.steps.length - 1].tool] || 'Photoshop 操作') : statusLabels[turn.status]));
      entry.appendChild(reply);
      if (turn.reply) addCopy(entry, replySource, '复制答复');
      if (turn === latest()) activeReply = reply;
      if (turn.steps && turn.steps.length) {
        designReceipts(entry, turn, expanded);
        const details = fold(entry, turn.id, '操作记录 · ' + turn.steps.length + ' 步', expanded);
        const list = document.createElement('ol');
        for (const step of turn.steps) {
          const item = document.createElement('li');
          item.textContent = (tools[step.tool] || step.tool || 'Photoshop 操作') +
            (step.status === 'skipped' ? ' · 已跳过' : '') +
            (step.detail && step.tool !== 'design_brief' && step.tool !== 'review_design' ? ' · ' + step.detail : '');
          if (step.status === 'failed') item.className = 'agent-error';
          list.appendChild(item);
        }
        details.appendChild(list);
      }
      if (turn.status === 'failed' || turn.status === 'stopped') {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'link';
        edit.textContent = '取回指令';
        edit.onclick = () => {
          if (el('agent-prompt').value.trim() === turn.prompt.trim()) el('agent-prompt').focus();
          else appendDraft(turn.prompt);
        };
        entry.appendChild(edit);
      }
      log.appendChild(article);
    }
    log.scrollTop = follow && activeReply ? Math.min(log.scrollHeight, activeReply.offsetTop || 0) : previousScroll;
  }
  function update() {
    bindAccount();
    const { user, slot, slotName, textService, model, ready, imageReady, dirty, major, busy } = context();
    const recipient = user && ready ? JSON.stringify([user, slot, textService, model]) : '';
    const consent = el('agent-data-consent');
    if (consentRecipient !== recipient) {
      consentRecipient = recipient;
      consent.checked = false;
    }
    let destination = slotName || '所选文本服务商';
    try { destination = new URL(textService).host; } catch (ignored) {}
    el('agent-data-notice').hidden = !recipient;
    el('agent-data-scope').textContent = '在此面板使用 ' + destination + ' 时，允许发送设计指令、近期对话、当前文档名、图层名和文字图层内容。可随时取消。';
    const inProgress = Boolean(running());
    const advice = intent === 'advise', field = el('agent-prompt');
    const preview = el('agent-preview').checked;
    const follows = Boolean(latest() && latest().conversationId);
    el('agent-execute').setAttribute('aria-pressed', String(!advice));
    el('agent-advise').setAttribute('aria-pressed', String(advice));
    el('agent-prompt-label').textContent = inProgress ? '起草下一条' : follows ? '继续这次设计' : advice ? '想听哪方面的建议？' : '设计指令';
    field.placeholder = inProgress ? '可以先写好下一条，完成后再发送…' : follows ? '补充要求，或描述下一步要改的地方…' :
      advice ? '例如，手机上看这张主图，标题该放在哪里？' : '把商品居中，保留原尺寸和阴影…';
    const examples = suggestions[follows ? (advice ? 'continueAdvise' : 'continueExecute') : intent];
    ['agent-quick-a','agent-quick-b'].forEach((id, i) => {
      el(id).textContent = examples[i][0];
      el(id).dataset.example = examples[i][1];
    });
    el('agent-quick').hidden = Boolean(field.value.trim()) || inProgress;
    el('agent-model').textContent = [slotName, model || '未设置文本模型'].filter(Boolean).join(' · ');
    el('agent-model').title = el('agent-model').textContent;
    el('agent-hint').textContent = !major ? '从 Photoshop 的扩展菜单打开工作台即可执行。' :
      dirty ? '请先保存或撤销当前模型设置。' :
      !ready ? '先在「模型设置」中配置文本模型。下方的交付检查可直接使用。' : '';
    el('agent-hint').hidden = !el('agent-hint').textContent;
    el('agent-send').hidden = inProgress;
    const blockedReference = Boolean(reference && !preview && (advice || !imageReady));
    el('agent-send').disabled = !user || !ready || !consent.checked || dirty || busy || inProgress || readingReference || checking || blockedReference || !major || !field.value.trim();
    el('agent-send').textContent = advice ? '获取设计建议' : '在 PS 中执行';
    el('agent-settings').disabled = busy || inProgress;
    el('agent-stop').hidden = !inProgress || needsReconnect;
    el('agent-stop').disabled = stopping || stoppingSent || !latest() || !latest().confirmed;
    el('agent-stop').textContent = stopping || stoppingSent ? '正在停止…' : '停止后续步骤';
    el('agent-reconnect').hidden = !inProgress || !needsReconnect;
    el('agent-reconnect').disabled = polling;
    el('agent-new').hidden = !turns.length;
    el('agent-new').disabled = inProgress;
    el('agent-history-toggle').disabled = !user || !major || inProgress;
    el('agent-restore-chat').hidden = !previousChat || inProgress;
    el('agent-check').disabled = !major || !user || inProgress || busy || checking;
    el('agent-edit-examples').hidden = advice;
    el('agent-advice-examples').hidden = !advice;
    el('agent-image-examples').hidden = advice;
    el('agent-image-examples').disabled = !imageReady || advice;
    el('agent-image-examples-hint').hidden = advice || Boolean(imageReady);
    el('agent-undo-template').hidden = draftBeforeTemplate === null;
    el('agent-ref-add').disabled = !user || inProgress;
    el('agent-ref-add').textContent = reference ? '替换图片' : '＋ 参考图';
    el('agent-ref-ps').hidden = !capturePsReference || !major;
    el('agent-ref-ps').disabled = !user || inProgress || busy || readingReference || !major;
    el('agent-ref-name').textContent = readingReference ? '正在读取…' : reference ? reference.name : '';
    el('agent-form').dataset.reference = String(Boolean(reference || readingReference));
    el('agent-ref-name').title = reference ? reference.name : '';
    el('agent-ref-remove').hidden = !reference && !readingReference;
    el('agent-ref-remove').disabled = inProgress;
    el('agent-ref-help').hidden = !reference;
    el('agent-ref-help').textContent = blockedReference ? '请在「图像与工具」中允许文本模型看图，或点击下方直接允许本轮看图。' :
      preview ? (imageReady && !advice ? '本轮参考图可发给文本模型，也可用于生图。' : '本轮参考图会发给文本模型。') :
      '本轮参考图仅在调用图像模型时发送。';
    el('agent-ref-allow').hidden = !blockedReference;
    el('agent-ref-allow').disabled = inProgress;
    el('agent-external-row').hidden = !enhancedAvailable || advice;
    el('agent-external').checked = enhancedAvailable && enhancedPreferred;
    el('agent-next-options').hidden = !inProgress;
    el('agent-options-summary').textContent = '视觉复核' + (preview ? '开' : '关') +
      (enhancedAvailable && !advice ? (enhancedPreferred ? ' · 增强工具开' : ' · 增强工具关') : '');
    el('agent-images').textContent = [
      el('agent-preview').checked ? '文本模型可接收画布预览和参考图。' : '',
      imageReady && !advice ? '重绘时，画布或选区图像将发送给图像模型。' : ''
    ].join('');
    el('agent-images').hidden = !el('agent-images').textContent;
    el('agent-status').textContent = message;
    renderLog();
  }
  function checkCapabilities() {
    if (capabilityPending || !key || context().major !== 27) return;
    const token = ++capabilityRequest;
    capabilityPending = Promise.resolve().then(() => api('/api/agent/capabilities')).then(response => {
      if (token !== capabilityRequest) return;
      enhancedAvailable = Boolean(response && (typeof response.bundledAvailable === 'boolean'
        ? response.bundledAvailable : response.externalAvailable === true));
    }, () => {
      if (token === capabilityRequest) enhancedAvailable = false;
    }).then(() => {
      if (token !== capabilityRequest) return;
      capabilityPending = null;
      update();
    });
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (visible && running() && !needsReconnect && !polling) timer = setTimeout(checkRun, delay);
  }
  function accept(turn, run) {
    if (!run || run.id !== turn.id || !statusLabels[run.status]) throw Error('服务返回的任务状态无效。');
    if (!turn.confirmed && turn.referenceName) clearReference();
    turn.confirmed = true;
    if (run.intent === 'advise' || run.intent === 'execute') turn.intent = run.intent;
    turn.status = run.status;
    if (run.conversationId) turn.conversationId = run.conversationId;
    if (typeof run.prompt === 'string') turn.prompt = run.prompt;
    turn.steps = Array.isArray(run.steps) ? run.steps : [];
    turn.reply = run.reply || '';
    turn.error = run.error || '';
    needsReconnect = false;
    if (run.status !== 'running') {
      stoppingSent = false;
      el('agent-announcement').textContent = statusLabels[run.status] + '，可在设计对话中查看答复。';
      if (typeof onTerminal === 'function') onTerminal(run);
    }
    message = stoppingSent ? '已请求停止，正在等待当前步骤结束。' :
      run.status === 'stopped' && turn.intent !== 'advise' ? '任务已停止。已执行的操作保留在 Photoshop 中。' : '';
    save();
  }
  function offline(error) {
    needsReconnect = true;
    message = (error.message || '未能读取任务状态。') + ' 重新连接可查看原任务。';
  }
  async function checkRun() {
    if (polling || !running()) return;
    const token = generation, turn = latest();
    polling = true;
    update();
    try {
      const data = await api('/api/agent/runs/' + encodeURIComponent(turn.id));
      if (token === generation) accept(turn, data.run);
    } catch (error) {
      if (token !== generation) return;
      if (error.status === 404) {
        turn.status = 'failed';
        turn.error = '服务未找到这次任务。请查看 Photoshop 中已执行的操作。';
        needsReconnect = false;
        message = '';
        save();
      } else offline(error);
    } finally {
      if (token === generation) {
        polling = false;
        update();
        schedule(1000);
      }
    }
  }
  function show(isVisible) {
    const changed = visible !== isVisible;
    visible = isVisible;
    update();
    if (!isVisible) {
      clearTimeout(timer);
      if (changed) closeHistory();
      return;
    }
    if (changed) {
      checkCapabilities();
      schedule(0);
    }
  }
  async function submit(event) {
    event.preventDefault();
    update();
    if (!visible || el('agent-send').disabled) return;
    const token = generation, previous = latest(), prompt = el('agent-prompt').value.trim();
    const acceptedRecipient = consentRecipient;
    const selectedIntent = intent, selectedReference = reference, preview = el('agent-preview').checked;
    if (selectedIntent === 'execute' && capabilityPending) {
      await capabilityPending;
      update();
      if (token !== generation || !visible || previous !== latest() || selectedIntent !== intent ||
        selectedReference !== reference || preview !== el('agent-preview').checked || prompt !== el('agent-prompt').value.trim()) return;
    }
    if (el('agent-send').disabled || acceptedRecipient !== consentRecipient) return;
    const { textService, model } = context();
    const requestId = newRequestId();
    const body = {
      requestId, major: context().major, prompt, intent,
      textRecipient:{baseUrl:textService, model},
      includePreview: el('agent-preview').checked,
      useExternal: intent === 'execute' && enhancedAvailable && enhancedPreferred
    };
    if (previous && previous.conversationId) body.conversationId = previous.conversationId;
    const turn = { id: requestId, prompt, intent, status: 'running', confirmed: false, conversationId: body.conversationId };
    if (reference) {
      body.referenceFile = reference;
      turn.referenceName = reference.name;
    }
    turns = turns.slice(-11).concat(turn);
    previousChat = null;
    closeHistory();
    draftBeforeTemplate = null;
    el('agent-prompt').value = '';
    el('agent-preview').checked = false;
    polling = true;
    needsReconnect = stoppingSent = false;
    message = '正在提交指令…';
    el('agent-announcement').textContent = '';
    save();
    update();
    try {
      const data = await api('/api/agent/runs', 'POST', body);
      if (token === generation) accept(turn, data.run);
    } catch (error) {
      if (token !== generation) return;
      if (error.status >= 400 && error.status < 500) {
        turn.status = 'failed';
        turn.error = error.message;
        if (!el('agent-prompt').value) el('agent-prompt').value = prompt;
        message = '';
        save();
      } else offline(error);
    } finally {
      if (token === generation) {
        polling = false;
        update();
        schedule(650);
      }
    }
  }
  async function stop() {
    if (!running() || stopping || stoppingSent) return;
    const token = generation, turn = latest();
    stopping = true;
    update();
    try {
      await api('/api/agent/runs/' + encodeURIComponent(turn.id) + '/cancel', 'POST', {});
      if (token === generation && latest() === turn && running()) {
        stoppingSent = true;
        message = '已请求停止，正在等待当前步骤结束。';
      }
    } catch (error) {
      if (token === generation && latest() === turn && running()) offline(error);
    } finally {
      if (token === generation) {
        stopping = false;
        update();
        schedule(0);
      }
    }
  }
  function resetCheck() {
    checking = false;
    el('agent-preflight').open = false;
    el('agent-check-status').textContent = '';
    el('agent-check-result').textContent = '';
  }
  function showCheck(result) {
    const box = el('agent-check-result');
    const findings = Array.isArray(result.findings) ? result.findings : [];
    const doc = result.document;
    const description = document.createElement('p');
    description.textContent = doc.name + ' · ' + doc.width + ' × ' + doc.height + ' px';
    box.appendChild(description);
    const summary = document.createElement('p');
    summary.textContent = result.summary;
    box.appendChild(summary);
    if (result.partial) {
      const partial = document.createElement('small');
      partial.textContent = '本次仅检查了部分图层。';
      box.appendChild(partial);
    }
    const layerTitle = item => [Array.isArray(item.groupPath) ? item.groupPath.join(' / ') : item.groupPath,
      item.layerName].filter(Boolean).join(' / ') || '文档';
    function addFinding(parent, item) {
      const row = document.createElement('div'), title = document.createElement('strong');
      row.className = 'agent-finding';
      title.textContent = layerTitle(item);
      row.appendChild(title);
      if (typeof item.sampleText === 'string' && item.sampleText.trim()) {
        const sample = document.createElement('small');
        sample.textContent = '当前文字「' + item.sampleText + '」';
        row.appendChild(sample);
      }
      const detail = document.createElement('p');
      detail.textContent = item.message;
      row.appendChild(detail);
      parent.appendChild(row);
    }
    findings.slice(0,3).forEach(item => addFinding(box, item));
    if (findings.length > 3) {
      const more = fold(box, 'preflight-more', '其余 ' + (findings.length - 3) + ' 项', {}, false);
      const list = document.createElement('div'), next = document.createElement('button');
      next.type = 'button';
      next.className = 'link';
      next.textContent = '再显示 20 项';
      more.appendChild(list);
      more.appendChild(next);
      let cursor = 3;
      function addPage() {
        const page = findings.slice(cursor, cursor + 20);
        page.forEach(item => addFinding(list, item));
        cursor += page.length;
        next.hidden = cursor >= findings.length;
      }
      more.ontoggle = () => { if (more.open && cursor === 3) addPage(); };
      next.onclick = addPage;
    }
    if (findings.length) {
      const draft = document.createElement('button');
      draft.type = 'button';
      draft.className = 'link';
      draft.textContent = findings.length > 3 ? '将前 3 项带入草稿' : '将检查项带入草稿';
      draft.onclick = () => {
        const points = findings.slice(0,3).map(f => '「' + layerTitle(f) + '」' +
          (f.sampleText ? '（当前文字「' + f.sampleText + '」）' : '') + f.message);
        appendDraft('请针对「' + doc.name + '」的交付检查结果提出调整建议。\n' + points.join('\n'));
      };
      box.appendChild(draft);
    }
  }
  el('agent-check').onclick = async () => {
    if (el('agent-check').disabled) return;
    const scope = generation;
    checking = true;
    el('agent-check-result').textContent = '';
    el('agent-check-status').textContent = '正在读取当前文档…';
    update();
    try {
      const result = await api('/api/agent/preflight', 'POST', {major:context().major});
      if (generation === scope) {
        showCheck(result);
        el('agent-check-status').textContent = '';
      }
    } catch (error) {
      if (generation === scope) el('agent-check-status').textContent = error.message || '无法读取文档，请重新检查。';
    } finally {
      if (generation === scope) { checking = false; update(); }
    }
  };
  el('agent-form').onsubmit = submit;
  const instructionImeKey = bindPanelDraft(el('agent-prompt'), () => {
    draftBeforeTemplate = null;
    save();
    update();
  }, () => generation);
  el('agent-prompt').onkeydown = event => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey ||
      instructionImeKey(event) || event.repeat) return;
    return submit(event);
  };
  ['execute','advise'].forEach(choice => {
    el('agent-' + choice).onclick = () => { intent = choice; save(); update(); };
  });
  el('agent-preview').onchange = update;
  el('agent-data-consent').onchange = update;
  el('agent-external').onchange = () => {
    if (!key || !enhancedAvailable) return;
    enhancedPreferred = el('agent-external').checked;
    try { localStorage.setItem(key + ':enhanced', String(enhancedPreferred)); } catch (ignored) {}
    update();
  };
  el('agent-ref-add').onclick = () => el('agent-ref-file').click();
  el('agent-ref-ps').onclick = async () => {
    if (!capturePsReference || !key || running() || readingReference || !context().major) return;
    const version = ++referenceVersion;
    readingReference = true;
    message = '';
    update();
    try {
      const image = await capturePsReference();
      if (version === referenceVersion) reference = image;
    } catch (error) {
      if (version === referenceVersion) message = error.message || '无法从 Photoshop 读取参考图。';
    } finally {
      if (version === referenceVersion) {
        readingReference = false;
        update();
      }
    }
  };
  el('agent-ref-allow').onclick = () => {
    if (running()) return;
    el('agent-preview').checked = true;
    update();
  };
  el('agent-ref-file').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || !key || running()) return;
    const version = ++referenceVersion;
    readingReference = true;
    message = '';
    update();
    try {
      const image = await readReference(file);
      if (version === referenceVersion) reference = image;
    } catch (error) {
      if (version === referenceVersion) message = error.message || '无法读取参考图。';
    } finally {
      if (version === referenceVersion) {
        readingReference = false;
        update();
      }
    }
  };
  el('agent-ref-remove').onclick = () => {
    if (running()) return;
    clearReference();
    update();
  };
  el('agent-stop').onclick = stop;
  el('agent-reconnect').onclick = checkRun;
  el('agent-settings').onclick = openSettings;
  async function loadConversation(id) {
    if (running() || el('agent-history').hidden) return;
    const request = ++historyRequest;
    el('agent-history-status').textContent = '正在打开对话…';
    el('agent-history-retry').hidden = true;
    try {
      const result = await api('/api/agent/conversations/' + encodeURIComponent(id));
      if (request !== historyRequest || running()) return;
      const recovered = Array.isArray(result.turns) ? result.turns.map((turn, index) => {
        if (turn && turn.status === 'history' && !turn.id) return Object.assign({}, turn, {id:id + '-history-' + index});
        return turn;
      }) : [];
      if (result.id !== id || !recovered.length || !recovered.every(turn => validTurn(turn) && turn.conversationId === id)) {
        throw Error('未能读取完整对话，请重试。');
      }
      if (turns.length) previousChat = turns;
      turns = recovered.map(turn => Object.assign({}, turn, {confirmed:true}));
      needsReconnect = stoppingSent = false;
      message = '';
      el('agent-preview').checked = false;
      closeHistory();
      save();
      update();
      schedule(0);
      el('agent-prompt').focus();
    } catch (error) {
      if (request === historyRequest) el('agent-history-status').textContent = error.message || '暂时无法打开对话。';
    }
  }
  async function showHistory() {
    if (!key || running()) return;
    const request = ++historyRequest;
    const list = el('agent-history-list'), status = el('agent-history-status');
    el('agent-history').hidden = false;
    el('agent-history-toggle').setAttribute('aria-expanded','true');
    el('agent-history-retry').hidden = true;
    list.textContent = '';
    status.textContent = '正在读取最近对话…';
    try {
      const {conversations} = await api('/api/agent/conversations');
      if (request !== historyRequest) return;
      if (!Array.isArray(conversations)) throw Error('最近对话的格式无效。');
      status.textContent = conversations.length ? '' : '还没有已保存的设计对话。';
      for (const row of conversations) {
        const button = document.createElement('button'), title = document.createElement('span');
        const contextLine = document.createElement('small');
        button.type = 'button';
        button.className = 'agent-history-item';
        const current = Boolean(latest() && latest().conversationId === row.id);
        button.setAttribute('aria-current', String(current));
        title.textContent = row.title || '设计对话';
        const date = new Date(row.updatedAt);
        contextLine.textContent = [current ? '当前对话' : '', row.documentName,
          Number.isFinite(date.getTime()) ? date.toLocaleDateString() : ''].filter(Boolean).join(' · ');
        button.appendChild(title);
        button.appendChild(contextLine);
        button.onclick = () => loadConversation(row.id);
        list.appendChild(button);
      }
    } catch (error) {
      if (request === historyRequest) {
        status.textContent = error.message || '暂时无法读取最近对话。';
        el('agent-history-retry').hidden = false;
      }
    }
  }
  el('agent-history-toggle').onclick = () => el('agent-history').hidden ? showHistory() : closeHistory();
  el('agent-history-retry').onclick = showHistory;
  el('agent-new').onclick = () => {
    if (running() || !turns.length) return;
    previousChat = turns;
    turns = [];
    draftBeforeTemplate = null;
    message = '';
    el('agent-preview').checked = false;
    closeHistory();
    save();
    update();
    el('agent-prompt').focus();
  };
  el('agent-restore-chat').onclick = () => {
    if (!previousChat || running()) return;
    turns = previousChat;
    previousChat = null;
    closeHistory();
    save();
    update();
    el('agent-prompt').focus();
  };
  function appendDraft(text) {
    const field = el('agent-prompt');
    const original = field.value;
    const appended = original + (original.trim() ? '\n' : '') + text;
    if (appended.length > field.maxLength) {
      message = '当前指令接近字数上限，请缩短后再添加任务。';
      update();
      return;
    }
    draftBeforeTemplate = original;
    field.value = appended;
    message = '';
    el('agent-templates').open = false;
    save();
    update();
    field.focus();
  }
  el('agent-quick').onclick = el('agent-examples').onclick = event => {
    const example = event.target.closest('button[data-example]');
    if (example && !example.matches(':disabled')) appendDraft(example.dataset.example);
  };
  el('agent-undo-template').onclick = () => {
    if (draftBeforeTemplate === null) return;
    el('agent-prompt').value = draftBeforeTemplate;
    draftBeforeTemplate = null;
    save();
    update();
    el('agent-prompt').focus();
  };
  return { update, show, onLogout };
}

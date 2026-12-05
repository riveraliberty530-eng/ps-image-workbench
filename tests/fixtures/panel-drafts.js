(() => {
  const role = {baseUrl:'https://fixture.invalid', model:'test-model', hasKey:true};
  const result = {jobRequests:[], agentRequests:[], agentDrafts:[], dialogInputs:[], unexpectedRequests:[]};
  const capturedTextKeys = new Set();
  const reply = (data, status = 200) => ({status, ok:status < 400, json:async () => data});
  let interests = [], dialogResult, holdList = true, resumeList, inputPhase = 'editing';
  let listJobs = [];
  window.__adobe_cep__ = {
    getHostEnvironment: () => JSON.stringify({appId:'PHXS', appVersion:'27.2'}),
    registerKeyEventsInterest: raw => {
      interests = raw ? JSON.parse(raw) : [];
      for (const entry of interests) {
        const code = entry.keyCode;
        const inputMethod = [21, 25, 28, 29, 229, 231].includes(code);
        const textKey = [8, 9, 13, 27, 32, 45, 46, 226].includes(code) ||
          (code >= 33 && code <= 40) || (code >= 48 && code <= 90) ||
          (code >= 96 && code <= 111) || (code >= 186 && code <= 192) || (code >= 219 && code <= 222);
        if (inputMethod || (textKey && !entry.ctrlKey && !entry.metaKey && !entry.altKey)) capturedTextKeys.add(code);
      }
    }
  };
  window.fetch = async (path, {method, body}) => {
    if (path === '/api/state' && method === 'GET') return reply({
      account:{signedIn:true, username:'draft-test'}, access:{basic:true}, image:role, vision:role
    });
    if (path === '/api/photoshop/check' && method === 'POST') return reply({connected:true,version:'27.2',document:null});
    if (path === '/api/jobs' && method === 'GET') {
      if (holdList) {
        holdList = false;
        await new Promise(resolve => { resumeList = resolve; });
        resumeList = undefined;
      }
      return reply({jobs:listJobs});
    }
    if (path === '/api/agent/capabilities' && method === 'GET') return reply({bundledAvailable:false});
    if (path === '/api/agent/runs' && method === 'POST') {
      const {prompt} = JSON.parse(body);
      result.agentRequests.push({phase:inputPhase, prompt});
      return reply({error:'The fixture records the attempted send and leaves the draft editable.'}, 400);
    }
    if (path === '/api/photoshop/prompt-editor' && method === 'POST') {
      const request = JSON.parse(body);
      if (request.major !== 27) throw Error('Incorrect Photoshop host for native input');
      result.dialogInputs.push(request.text);
      return reply({text:dialogResult});
    }
    if (path === '/api/jobs' && method === 'POST') {
      const {action, prompt, prompts, files, pageReferences, options} = JSON.parse(body);
      result.jobRequests.push({action, prompt, prompts});
      if (action === 'series') result.seriesPayload = {files:files?.map(file=>file.name),pageReferences,layout:options.seriesLayout};
      return reply({error:'Fixture ends after receiving the submission.'}, 400);
    }
    if (path === '/api/jobs/00000000-0000-4000-8000-000000000001/retry-page' && method === 'POST') {
      const {index, requestId, acceptUncertain} = JSON.parse(body);
      result.seriesRetry = {index, hasRequestId:/^[a-f0-9-]{36}$/.test(requestId), acceptUncertain};
      return reply({job:listJobs[0]},202);
    }
    result.unexpectedRequests.push(method + ' ' + path);
    return reply({}, 404);
  };

  // The isolated engine probe drives the real keyboard and composition APIs itself.
  if (new URLSearchParams(location.search).has('engine-probe')) {
    holdList = false;
    window.panelDraftProbe = result;
    return;
  }

  const field = id => document.getElementById(id);
  function replaceText(id, text) {
    const node = field(id);
    node.focus();
    if (document.activeElement !== node || node.readOnly) throw Error(id + ' cannot be edited');
    node.select();
    if (!document.execCommand('insertText', false, text) || node.value !== text) throw Error('Input failed in ' + id);
  }
  const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0));
  async function exerciseAgentComposition() {
    field('tab-agent').click();
    field('agent-data-consent').click();
    const agent = field('agent-prompt');
    const enter = (ctrlKey = false) => {
      const params = {key:'Enter', code:'Enter', keyCode:13, isComposing:false, ctrlKey, bubbles:true, cancelable:true};
      const allowed = agent.dispatchEvent(new KeyboardEvent('keydown', params));
      agent.dispatchEvent(new KeyboardEvent('keyup', params));
      return allowed;
    };
    replaceText('agent-prompt', '构图草稿');
    inputPhase = 'composition';
    // Deliberately inconsistent keyboard metadata models CEP dropping the IME flag.
    // These synthetic DOM events exercise the panel listener, not the Windows IME.
    agent.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
    agent.dispatchEvent(new CompositionEvent('compositionupdate', {data:'gai', bubbles:true}));
    result.candidateEnterAllowed = enter();
    enter(true);
    await nextTurn();
    inputPhase = 'commit';
    agent.dispatchEvent(new CompositionEvent('compositionend', {data:'改色', bubbles:true}));
    document.execCommand('insertText', false, '改色');
    enter(true);
    await nextTurn();
    await new Promise(resolve => setTimeout(resolve, 1000));
    inputPhase = 'editing';
    result.plainEnterAllowed = enter();
    // Synthetic key events do not perform Chromium's default edit. Exercise the
    // textarea editing command separately when the listener lets Enter through.
    if (result.plainEnterAllowed) document.execCommand('insertLineBreak');
    document.execCommand('insertText', false, '继续');
    field('tab-compose').click();
    field('tab-agent').click();
    result.agentAfterTabSwitch = agent.value;
    agent.focus();
    inputPhase = 'explicit shortcut';
    enter(true);
    await nextTurn();
  }
  async function candidateCommit(id, scenario) {
    field(id === 'prompt' ? 'tab-compose' : 'tab-agent').click();
    const node = field(id), before = '你好👝', selected = '旧词', after = '结尾';
    const initial = before + selected + after;
    replaceText(id, initial);
    node.setSelectionRange(before.length, before.length + selected.length);
    const compose = (name, data) => node.dispatchEvent(new CompositionEvent(name, {bubbles:true, data}));
    const browserWrite = (value, isComposing) => {
      node.setRangeText(value, node.selectionStart, node.selectionEnd, 'end');
      node.dispatchEvent(new InputEvent('input', {bubbles:true, data:value, isComposing,
        inputType:isComposing ? 'insertCompositionText' : 'insertText'}));
    };
    let committedEdits = 0;
    const observeCommit = () => { if (node.value === before + '你好' + after) committedEdits++; };
    node.addEventListener('input', observeCommit);
    try {
      compose('compositionstart', '');
      compose('compositionupdate', 'nihao');
      if (scenario === 'preedit remains' || scenario === 'final input without mutation') browserWrite('nihao', true);
      if (scenario === 'browser wrote before end') browserWrite('你好', true);
      compose('compositionend', scenario === 'cancel' ? '' : '你好');
      if (scenario === 'final input without mutation') {
        node.dispatchEvent(new InputEvent('input', {bubbles:true, data:'你好', inputType:'insertText'}));
      }
      if (scenario === 'browser wrote after end') browserWrite('你好', false);
      if (scenario === 'late native commit' || scenario === 'late noncancelable commit') {
        await new Promise(resolve => setTimeout(resolve, 120));
        const cancelable = scenario === 'late native commit';
        const beforeInput = new InputEvent('beforeinput', {
          bubbles:true, cancelable, data:'你好', inputType:cancelable ? 'insertText' : 'insertCompositionText'
        });
        if (node.dispatchEvent(beforeInput)) browserWrite('你好', !cancelable);
      }
      if (scenario === 'new edit') replaceText(id, '用户自己换上的草稿');
      if (scenario === 'another composition with same candidate') {
        await new Promise(resolve => setTimeout(resolve, 120));
        compose('compositionstart', '');
        compose('compositionupdate', 'nihao');
        browserWrite('你好', true);
        compose('compositionend', '你好');
      }
      if (scenario === 'candidate window') {
        node.blur();
        if (document.activeElement !== document.body) throw Error('Candidate window simulation did not yield native focus.');
      }
      if (scenario === 'focus moved') {
        field('tab-agent').click();
        field('agent-prompt').focus();
      }
      await new Promise(resolve => setTimeout(resolve, 250));
      const outcome = {value:node.value, committedEdits};
      if (scenario === 'candidate window') outcome.bodyStillFocused = document.activeElement === document.body;
      return outcome;
    } finally {
      node.removeEventListener('input', observeCommit);
    }
  }
  window.addEventListener('load', async () => {
    try {
      await nextTurn();
      if (!resumeList) throw Error('Expected the initial job list to be pending');
      replaceText('prompt', '加载期间的草稿');
      result.whileLoading = field('prompt').value;
      field('tab-agent').focus();
      result.releasedKeys = interests.length === 0;
      resumeList();
      await nextTurn();

      field('tab-agent').click();
      replaceText('agent-prompt', '保留这条指令');
      for (const response of [null, '原生确认的指令']) {
        dialogResult = response;
        field('agent-native').click();
        await nextTurn();
        result.agentDrafts.push(field('agent-prompt').value);
      }
      field('tab-compose').click();
      dialogResult = '原生确认的提示词';
      field('prompt-native').click();
      await nextTurn();
      result.composeDraft = field('prompt').value;

      field('mode').value = 'series';
      field('mode').dispatchEvent(new Event('change', {bubbles:true}));
      replaceText('prompt', '共用风格');
      replaceText('series-lines', '第一张正面\n第二张背面\n第三张包装');
      const payload = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9QsCkAAAAASUVORK5CYII=');
      const data = Uint8Array.from(payload, char => char.charCodeAt(0));
      const transfer = new DataTransfer();
      for (const name of ['正面.png','共用皮料.png']) transfer.items.add(new File([data],name,{type:'image/png'}));
      field('files').files = transfer.files;
      field('files').dispatchEvent(new Event('change',{bubbles:true}));
      const pageRefs = field('series-page-refs');
      for (let i = 0; i < 60 && pageRefs.children.length < 3; i++) await nextTurn();
      const inputs = [...pageRefs.querySelectorAll('input')];
      if (inputs.length !== 6) throw Error('Missing series reference checkboxes');
      inputs[0].click(); inputs[1].click(); inputs[3].click();
      field('ref-list').querySelector('button[title="下移"]').click();
      holdList = true;
      field('generate').click();
      if (!resumeList) throw Error('Submit did not reach the job-list check');
      replaceText('prompt', '下一组风格');
      replaceText('series-lines', '第三张细节\n第四张结构');
      resumeList();
      await nextTurn();
      result.unsentPrompt = field('prompt').value;
      result.unsentPages = field('series-lines').value;
      listJobs = [{id:'00000000-0000-4000-8000-000000000001',action:'series',status:'partial',
        createdAt:'2026-11-30T00:00:00.000Z',outputs:[{name:'套图 1.png'},{name:'套图 3.png'}],seriesLayout:'new',
        pages:[{index:0,name:'套图 1',status:'ready',outputIndex:0,references:['正面.png','共用皮料.png']},
          {index:1,name:'套图 2',status:'failed',canRetry:true,references:['共用皮料.png'],error:'本页未生成'},
          {index:2,name:'套图 3',status:'ready',outputIndex:1,references:[]}]}];
      field('tab-results').click();
      field('refresh').click();
      await nextTurn();
      const rows = field('job-page-results');
      rows.querySelector('button[data-output-index="1"]').click();
      result.seriesPreview = field('output-name').textContent;
      rows.querySelector('button[data-retry-page="1"]').click();
      await nextTurn();
      listJobs = [];
      await exerciseAgentComposition();
      result.commits = {};
      for (const [id, scenario] of [
        ['prompt','missing commit'], ['agent-prompt','preedit remains'], ['prompt','browser wrote before end'],
        ['agent-prompt','browser wrote after end'], ['agent-prompt','final input without mutation'], ['prompt','late native commit'],
        ['agent-prompt','late noncancelable commit'], ['prompt','another composition with same candidate'],
        ['agent-prompt','candidate window'], ['prompt','cancel'], ['agent-prompt','new edit'], ['prompt','focus moved']
      ]) result.commits[scenario] = await candidateCommit(id, scenario);
    } catch (error) {
      result.error = error.message;
    }
    result.capturedTextKeys = [...capturedTextKeys].sort((a, b) => a - b);
    document.body.dataset.draftResult = encodeURIComponent(JSON.stringify(result));
  });
})();

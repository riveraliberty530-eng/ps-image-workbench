(() => {
  const role = { baseUrl: 'https://fixture.invalid', model: 'fixture', hasKey: true };
  const old = { id: 'old', text: '旧收藏' }, bag = { id: 'bag', title: '五金精修', group: '箱包', text: '保留刻字' };
  const extra = { id: 'extra', title: '通勤上身', group: '我的组', text: '保持肩带长度' };
  const result = { requests: [], importChoices: [], exportChoices: [] };
  const list = [], reply = data => ({ ok: true, status: 200, json: async () => data });
  window.__adobe_cep__ = {
    getHostEnvironment: () => JSON.stringify({ appId: 'PHXS', appVersion: '27.2' }),
    registerKeyEventsInterest: () => {}
  };
  window.fetch = async (path, { method, body }) => {
    if (path === '/api/state') return reply({
      account: { signedIn: true, username: 'fixture' }, access: { basic: true }, image: role, vision: role
    });
    if (path === '/api/photoshop/check') return reply({ connected: true, version: '27.2', document: null });
    if (path === '/api/agent/capabilities') return reply({ bundledAvailable: false });
    if (path === '/api/jobs') {
      if (method === 'GET') return reply({ jobs: list });
      const { requestId, hostMajor, ...payload } = JSON.parse(body);
      payload.files = payload.files.map(({ name, role }) => ({ name, role }));
      result.requests.push(payload);
      const job = { id: requestId, createdAt: new Date().toISOString(), action: 'prompt', status: 'ready', outputs: [] };
      if (payload.promptMode === 'series') job.seriesPrompt = { common: '银色五金', pages: ['封面侧逆光', '五金近摄侧逆光'] };
      else job.text = '银色五金，侧逆光，保留提手。';
      list.push(job);
      return reply({ job });
    }
    if (path === '/api/account/prompts') return reply({ prompts: [old], templates: [bag] });
    if (path === '/api/account/prompts/preview') {
      const { xlsx } = JSON.parse(body);
      if (xlsx) result.xlsxUpload = xlsx;
      return reply({
        kind: xlsx ? 'XLSX' : 'CSV', token: 'fixture-token',
        counts: { add: 1, same: 0, conflict: 1, duplicate: 0, fileConflict: 0 },
        rows: [{ row: 2, status: 'add', item: extra }, { row: 3, status: 'conflict', item: { ...old, text: '新收藏' }, current: old }]
      });
    }
    if (path === '/api/account/prompts/import') {
      result.importChoices.push(JSON.parse(body).conflicts);
      return reply({ prompts: [old, extra], imported: { added: 1, replaced: 1 } });
    }
    if (path === '/api/account/prompts/export') {
      result.exportChoices.push(JSON.parse(body));
      return reply({ count: 1, path: 'D:\\test\\提示词.csv' });
    }
    throw Error('Unexpected request ' + method + ' ' + path);
  };

  const field = id => document.getElementById(id);
  const set = (id, value, event = 'input') => {
    field(id).value = value;
    field(id).dispatchEvent(new Event(event, { bubbles: true }));
  };
  const selectFiles = (id, entries) => {
    const transfer = new DataTransfer();
    entries.forEach(({ name, type, body }) => transfer.items.add(new File([body], name, { type })));
    field(id).files = transfer.files;
    field(id).dispatchEvent(new Event('change', { bubbles: true }));
  };
  async function waitFor(check, label) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error('Timed out: ' + label);
  }
  const images = ['外观.png', '光线.png'].map(name => ({ name, type: 'image/png', body: 'fake browser bytes' }));
  window.addEventListener('load', async () => {
    try {
      await waitFor(() => !field('studio').hidden, 'workspace');
      set('mode', 'generate', 'change');
      set('prompt', '金色五金，保留提手。');
      set('prompt', '银色五金，保留提手。');
      field('writer-details').open = true;
      set('writer-instruction', '只改成侧逆光');
      selectFiles('writer-files', images);
      const refs = () => field('writer-refs').querySelectorAll('select');
      await waitFor(() => refs().length === 2 && !field('rewrite').disabled, 'writer references');
      ['product', 'lighting'].forEach((value, index) => {
        refs()[index].value = value;
        refs()[index].dispatchEvent(new Event('change', { bubbles: true }));
      });
      field('rewrite').click();
      await waitFor(() => !field('adopt').hidden && !field('adopt').disabled, 'show rewritten prompt');
      field('adopt').click();
      result.adopted = field('prompt').value;

      set('mode', 'series', 'change');
      set('prompt', '银色五金');
      set('series-lines', '封面\n五金近摄');
      set('writer-instruction', '补充侧逆光');
      selectFiles('writer-files', images);
      await waitFor(() => refs().length === 2 && !field('rewrite').disabled, 'series references');
      field('rewrite').click();
      await waitFor(() => field('series-lines').value.includes('侧逆光') && !field('rewrite').disabled, 'series revision');
      result.seriesDraft = [field('prompt').value, field('series-lines').value];

      field('library-open').click();
      await waitFor(() => !field('library').hidden && !field('library-import').disabled, 'template library');
      set('library-group', 'g:箱包', 'change');
      result.groupCards = Array.from(field('library-items').querySelectorAll('h3'), item => item.textContent);
      selectFiles('library-file', [{ name: 'fixture.csv', type: 'text/csv', body: '名称,分组,提示词\n通勤上身,我的组,保持肩带长度' }]);
      await waitFor(() => !field('library-preview').hidden && !field('library-import-apply').disabled, 'import preview');
      result.preview = field('library-import-count').textContent;
      set('library-conflicts', 'replace', 'change');
      field('library-import-apply').click();
      await waitFor(() => field('library-status').textContent.includes('已导入'), 'CSV import');
      set('library-group', 'g:我的组', 'change');
      field('library-export').click();
      await waitFor(() => !field('library-export-path').hidden, 'CSV export path');
      result.exportPath = field('library-export-path').value;
      selectFiles('library-file', [{
        name: 'fixture.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: 'xlsx bytes'
      }]);
      await waitFor(() => !field('library-preview').hidden && !field('library-import-apply').disabled, 'XLSX import preview');
      result.xlsxPreview = field('library-preview-title').textContent;
    } catch (error) {
      result.error = error.stack || error.message;
    } finally {
      document.body.dataset.promptWorkflow = encodeURIComponent(JSON.stringify(result));
    }
  });
})();

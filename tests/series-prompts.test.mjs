import test from 'node:test';
import assert from 'node:assert/strict';
import { describeTask } from '../lib/jobs.mjs';
import { organizeSeriesPrompts } from '../lib/series-prompts.mjs';

const textOnly = { image: {}, vision: { baseUrl: 'http://localhost/v1', model: 'copy', secret: 'fixture' } };
const panel = { panelWorkflows: true };
const input = { action: 'prompt', promptMode: 'series' };

test('series organization accepts either draft with a text-only configuration', () => {
  for (const body of [{ prompt: '做一套三张商品图' }, { prompts: ['正面', '侧面'] }, { prompts: ['五金特写'] }]) {
    const task = describeTask({ ...input, ...body }, textOnly, panel);
    assert.equal(task.promptMode, 'series');
    assert.deepEqual(task.prompts, body.prompts || []);
  }
  for (const body of [{}, { prompts: Array(9).fill('封面') }, { prompts: ['字'.repeat(6001)] }]) {
    assert.throws(() => describeTask({ ...input, ...body }, textOnly, panel), {status: 400});
  }
  assert.throws(() => describeTask({ action: 'prompt', prompts: ['草稿'] }, textOnly, panel), {status: 400});
});

test('organizing passes both drafts and returns one ordered, single-line entry per source image', async () => {
  let requests = 0;
  const result = await organizeSeriesPrompts(async (_role, params) => {
    requests++;
    assert.equal(params.json, true);
    assert.match(params.system, /已有 2 张/);
    assert.match(params.prompt, /保留文字“春”/);
    assert.match(params.prompt, /1\. 外观\n2\. 五金特写/);
    return '```json\n' + JSON.stringify({common: '保留文字“春”', pages: ['正面全景', '近摄\r\n 五金件']}) + '\n```';
  }, textOnly.vision, '保留文字“春”', ['外观', '五金特写']);
  assert.equal(requests, 1);
  assert.deepEqual(result, {common: '保留文字“春”', pages: ['正面全景', '近摄 五金件']});
});

test('incomplete or mismatched results fail without producing a partial draft', async () => {
  for (const reply of ['普通单段文字', 'null', '{"common":"没有逐张"}',
    {common: '', pages: ['一', '二', '三']}, {common: '风格', pages: ['', '二']},
    {common: '字'.repeat(6001), pages: ['一', '二']}]) {
    await assert.rejects(organizeSeriesPrompts(async () => typeof reply === 'string' ? reply : JSON.stringify(reply),
      textOnly.vision, '共用', ['第一页', '第二页']));
  }
  const generated = await organizeSeriesPrompts(async (_role, params) => {
    assert.match(params.system, /规划 2–8 张/);
    return JSON.stringify({common: '', pages: ['正面', '侧面', '背面']});
  }, textOnly.vision, '三个角度', []);
  assert.equal(generated.pages.length, 3);
});

test('the organizer instructs the model to keep page-specific material in its original page', async () => {
  const pages = ['正面展示外形', '侧面展示五金件', '收纳页展示包内结构'];
  const organized = await organizeSeriesPrompts(async (_model, request) => {
    assert.match(request.system, /对每一张图都无条件成立/);
    assert.match(request.system, /common 中禁止写“仅第 N 页/);
    assert.match(request.system, /pages 第 N 项必须对应原第 N 项/);
    assert.match(request.prompt, /1\. 正面展示外形\n2\. 侧面展示五金件\n3\. 收纳页展示包内结构/);
    return JSON.stringify({ common: '米色帆布包', pages });
  }, textOnly.vision, '米色帆布包', pages);
  assert.deepEqual(organized, { common: '米色帆布包', pages });
});

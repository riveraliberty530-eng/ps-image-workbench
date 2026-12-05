import { openStore,createUser,operationPattern } from './database.mjs';
import { readFile } from 'node:fs/promises';
import { listProviderModels } from '../lib/model-catalog.mjs';
import { normalizeChannels } from './channels.mjs';
import { loadAdapters } from './adapter-loader.mjs';
const [action,arg]=process.argv.slice(2);
if (['validate','routes','catalog'].includes(action)) {
  try {
    let config;
    const data = await readFile(arg || '/etc/pswb-gateway/providers.json', 'utf8');
    try { config = JSON.parse(data); } catch { throw Error('配置文件不是有效的 JSON。'); }
    const routing = normalizeChannels(config, { adapters: await loadAdapters(config) });
    const queried = new Set();
    for (const model of routing.catalog) {
      for (const endpoint of model.endpoints) {
        const candidates = routing.resolve(model.id, endpoint.slice(1));
        if (action === 'routes') console.log(JSON.stringify({ model: model.id, endpoint, channels: candidates.map(c => c.name) }));
        if (action !== 'catalog') continue;
        for (const { name, config: cfg } of candidates) {
          if (queried.has(cfg)) continue;
          queried.add(cfg);
          if (cfg.protocol !== 'openai') {
            console.log(JSON.stringify({ channel: name, model: cfg.model, protocol: cfg.protocol, catalog: 'configured' }));
            continue;
          }
          const { models } = await listProviderModels(cfg);
          const listed = models.some(row => row.id === cfg.model);
          console.log(JSON.stringify({ channel: name, model: cfg.model, listed, count: models.length }));
          if (!listed) process.exitCode = 1;
        }
      }
    }
    if (action === 'validate') console.log('配置校验通过，公开模型数 ' + routing.catalog.length);
  } catch (error) {
    // Only display diagnostics controlled by the configuration validator; plugin errors may contain vendor data.
    console.error('配置或目录检查失败。' + (/^[\u3400-\u9fff]/.test(error.message) && error.message.length < 150 && !error.message.includes('sk-') ? error.message : '请核对文件、适配器和上游连接。'));
    process.exitCode = 1;
  }
} else {
  const db=openStore(process.env.STATE_DIRECTORY || '/var/lib/pswb-gateway');
  if(action==='create') {
    process.stdin.setEncoding('utf8');
    let password=''; for await(const part of process.stdin) password+=part;
    await createUser(db,arg,password.trimEnd());
    console.log('Account created.');
  } else if(action==='receipt' && operationPattern.test(arg)) {
    const jobs=db.prepare('SELECT username,op,route,state,created,size,http FROM jobs WHERE op=?').all(arg);
    const calls=db.prepare('SELECT op,upstream,model,route,started,http,trace,outcome,source_bytes,mask_bytes FROM attempts WHERE op=? ORDER BY id').all(arg);
    console.log(JSON.stringify({jobs,calls}));
  } else if(action==='counts') {
    console.log(JSON.stringify(db.prepare('SELECT upstream,route,outcome,count(*) n FROM attempts GROUP BY upstream,route,outcome').all()));
  } else throw new Error('Expected create, receipt, counts or catalog.');
  db.close();
}

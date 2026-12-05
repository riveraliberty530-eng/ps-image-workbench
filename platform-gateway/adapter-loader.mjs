import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Only the server configuration selects modules installed by its administrator.
export async function loadAdapters(config, directory = '/opt/pswb-gateway/adapters') {
  const entries = config?.channels ?? [config?.primary, config?.alternate];
  const adapters = new Map();
  if (!Array.isArray(entries)) throw new Error('channels 必须是数组。');
  for (const channel of entries) {
    for (const role of ['image', 'vision']) {
      for (const entry of [channel?.[role]].flat()) {
        if (entry?.protocol !== 'adapter') continue;
        const name = entry.adapter;
        if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error('适配器名称无效。');
        if (adapters.has(name)) continue;
        const root = await realpath(resolve(directory));
        const path = await realpath(join(root, name + '.mjs'));
        if (dirname(path) !== root) throw new Error('适配器文件必须安装在适配器目录内。');
        const mod = await import(pathToFileURL(path).href);
        if (typeof mod.request !== 'function') throw new Error(name + ' 缺少导出的 request 函数。');
        adapters.set(name, mod.request);
      }
    }
  }
  return adapters;
}

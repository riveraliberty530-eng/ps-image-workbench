import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, win32 } from 'node:path';
import { extensions, imageType } from './images.mjs';
import { protectWindows } from './settings.mjs';
import { readJson, WorkbenchError, writeJson } from './service-utils.mjs';
import { bagPromptTemplates, commitPromptImport, planPromptImport, promptCsv, promptKey, promptTemplate } from './prompt-templates.mjs';

const messages = [{
  title: '1.2.1 · 导出与原生修图修复',
  body: '快捷导出固定当前文档并避免同名覆盖，支持保留 16 位 PNG。追加图层样式可保留原有效果，并修复选区保护、透明边缘分频、文字遮挡检查和当前画幅匹配。',
  date: '2026-11-24'
}, {
  title: '1.2.0 · PS 快捷工坊与全能排版 Agent',
  body: '新增「⚡ PS 快捷工坊」（免模型秒级执行落地阴影、暗角衬底、双曲线光影、质感锐化、全版本高低频磨皮、三分构图线、导出 PNG 与撤销）；设计 Agent 新增矢量圆角形状、渐变填充、图层样式（投影/描边/外发光）、混合模式与填充不透明度、色彩平衡/色阶/自然饱和度、字体列表查询、选区羽化扩缩与画布裁切导出，单轮可执行多达 24 步编排与复合排版，交付检查新增文字重叠检测；面板支持拖拽与剪贴板贴入参考图、Ctrl+Enter 生成与快速放弃未保存设置。',
  date: '2026-11-24'
}, {
  title: '1.0.0 · 设计建议与交付检查',
  body: '可以先让 Agent 给设计建议，再决定如何改稿。交付检查可在本机定位越界内容和小字。排多个对象时，可保留首尾自动等距，也可指定像素间距。',
  date: '2026-11-23'
}, {
  title: '0.8.1 · 连续调色与只读检查',
  body: '单层调色后可继续对同一商品叠加亮度调整。以“只检查尺寸和图层”提问时，Agent 只会读取文档。',
  date: '2026-11-23'
}, {
  title: '0.8.0 · 图层对齐与局部调色',
  body: '在设计 Agent 的「常用任务」中选示例，改好后即可执行。可以把图层对齐到画布或选区，也能用可编辑的剪贴调整层单独修改商品颜色、亮度和对比度。',
  date: '2026-11-23'
}, {
  title: '0.6.0 · Photoshop 设计 Agent',
  body: '在面板内输入修图或排版要求，设计 Agent 会读取 Photoshop 文档和图层，调用本机工具完成编辑，并显示执行结果。',
  date: '2026-11-23'
}, {
  title: '0.5.5 · 包装图与文字拆分',
  body: '改善带边框、徽标和印字的实物拆分，以及文字位置和透明边缘的背景补全。若 PSD 内置入了一张整图，可选“仅拆当前图层”单独处理，也可按整幅可见画面重拆。',
  date: '2026-11-23'
}, {
  title: '0.5.4 · 拖动完整物件',
  body: '拆层后可用移动工具直接拖动物件。遮挡补片和确认属于它的图文会跟随移动，双击智能对象可编辑内部。生成的背景默认锁定。',
  date: '2026-11-23'
}, {
  title: '0.5.3 · 候选对照与连续改稿',
  body: '在结果页按住对照按钮可查看原选区。点“用作参考”可以从选中的候选图继续改，也可把一项历史任务的提示词、张数和画幅取回创作页。',
  date: '2026-11-23'
}, {
  title: '0.5.2 · 生成式拆层',
  body: '合并图可先识别物件与遮挡关系，再用生图模型补全背景和物件。拆好的元素可独立移动。',
  date: '2026-11-23'
}, {
  title: '0.5.1 · 面板启动与回贴',
  body: '旧版面板可以通过 Photoshop 找回启动目录。切换账号后会清除上一个账号的文档预览。历史任务缺少来源时，可以单独打开结果图。',
  date: '2026-11-20'
}, {
  title: '0.5.0 · Photoshop 桌面版本兼容',
  body: 'Windows x64 面板覆盖 Photoshop 20.x 至 28.x。多版本同装时，选区回贴和拆分跟随最初取图的宿主。',
  date: '2026-11-20'
}, {
  title: '0.4.4 · 记住登录与一键拆分',
  body: '登录时可以记住账号密码并开启自动登录。打开图像后点“一键拆分图层”，工作台会自动建立分层副本。',
  date: '2026-11-19'
}, {
  title: '0.4.3 · 选区回贴宽度修正',
  body: '修正了选区重绘的一处回贴偏差。此前在 Photoshop 2020 中，同一张结果图有时会比 Photoshop 2026 横向多占 1 像素。',
  date: '2026-11-19'
}, {
  title: '0.4.2 · 草稿、批量任务和回贴',
  body: '可以继续刷新前的提示词草稿，逐张查看套系进度。原稿已变化时，结果也能在 Photoshop 单独打开。批量任务遇到余额不足会停下，已生成的图片仍可使用。',
  date: '2026-11-19'
}, {
  title: '0.4.1 · 面板开关修复',
  body: '工作台收起后可保留页面。重新点开停靠图标，可以继续上次的操作。',
  date: '2026-11-19'
}, {
  title: '0.4.0 · 原位拆分与套系整理',
  body: '图层拆分可保留已有图层或按元素原位拆出像素。套系整理会分别填写共用要求和每张图的提示词。',
  date: '2026-11-19'
}, {
  title: '0.3.1 · API 配置和模型选择',
  body: '填写供应商地址和 Key 后即可选择模型。生图和文本分别读取各自 Key 的模型目录，也可以手动填写模型 ID。',
  date: '2026-11-19'
}, {
  title: '0.3.0 工作台更新',
  body: '可以为生成结果选择保存目录。试用时遇到的问题可以记在「我的反馈」中，记录仅保存在本机。',
  date: '2026-11-19'
}];

// Each Windows profile remembers one account per login service. Only metadata
// crosses the panel boundary; the password is sent directly to the login service.
export function createPanelLogin(dataDirectory, authority, accounts, protect = protectWindows) {
  const path = join(dataDirectory, 'panel-login', createHash('sha256').update(authority).digest('hex') + '.json');
  let pending = Promise.resolve();
  async function load() {
    try { return await readJson(path, null); }
    catch (error) {
      // A damaged preference must not block a fresh password login.
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  function update(fn) {
    const task = pending.then(async () => fn(await load()));
    pending = task.catch(() => {});
    return task;
  }

  function publicOptions(saved) {
    return { username: saved?.username || '', remembered: Boolean(saved?.secret), autoLogin: Boolean(saved?.secret && saved.autoLogin) };
  }

  return {
    options() { return update(publicOptions); },
    forget(username) {
      return update(async saved => {
        if (saved && saved.username === username) await writeJson(path, null);
      });
    },
    disableAutoLogin() {
      return update(async saved => {
        if (saved?.autoLogin) await writeJson(path, { ...saved, autoLogin: false });
      });
    },
    signIn(action, body, address) {
      return update(async saved => {
        const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
        const automatic = body.automatic === true;
        const reuse = action === 'login' && (automatic || body.useSaved === true);
        let password = body.password;
        if (reuse) {
          if (!saved?.secret || saved.username !== username || (automatic && !saved.autoLogin)) {
            throw new WorkbenchError(409, '请手动登录这个账号。');
          }
          try { password = await protect('unprotect', saved.secret); }
          catch {
            await writeJson(path, { username });
            throw new WorkbenchError(409, '无法读取已保存的密码，请重新输入。');
          }
        }
        const payload = { username, password };
        if (accounts.mode === 'membership') {
          if (typeof body.confirmPassword === 'string') payload.confirmPassword = body.confirmPassword;
          if (typeof body.email === 'string') payload.email = body.email;
          if (typeof body.phone === 'string') payload.phone = body.phone;
        }
        let signed;
        try { signed = await accounts[action](payload, address); }
        catch (error) {
          if (reuse && error.status === 401) {
            await writeJson(path, { username });
            throw new WorkbenchError(401, '已保存的密码已失效，请重新输入。');
          }
          throw error;
        }
        const autoLogin = automatic || body.autoLogin === true;
        const remember = autoLogin || body.remember === true;
        let loginNotice = '';
        try {
          if (remember) {
            const secret = reuse ? saved.secret : await protect('protect', password);
            if (!reuse || autoLogin !== saved.autoLogin) {
              await writeJson(path, { username: signed.username, secret, autoLogin });
            }
          } else if (saved) {
            await writeJson(path, null);
          }
        } catch {
          if (saved?.autoLogin) await writeJson(path, null).catch(() => {});
          loginNotice = '登录成功，本机登录偏好保存失败。';
        }
        return { signed, persistent: autoLogin && !loginNotice, loginNotice };
      });
    }
  };
}

function localDirectory(value) {
  const folder = typeof value === 'string' ? value.trim() : '';
  if (!isAbsolute(folder) || /[\0\r\n]/.test(folder) ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(folder))) {
    throw new WorkbenchError(400, '请选择本机文件夹，或输入带盘符的完整目录。');
  }
  return normalize(folder);
}

async function prepareFolder(folder) {
  try {
    await mkdir(folder, { recursive: true });
    await access(folder, constants.W_OK);
  } catch {
    throw new WorkbenchError(400, '无法使用这个图片保存目录，请选择可写的文件夹。');
  }
}

function imageFilename(jobId, index, name) {
  const stem = win32.parse(typeof name === 'string' ? name : '').name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 72) || '生成图';
  // The display name may come from an uploaded file or model output. The fixed
  // prefix also keeps Windows device names such as CON usable as image titles.
  return '工作台-' + stem + '-' + jobId.slice(0, 8) + '-' + (index + 1);
}

async function saveFile(folder, stem, extension, bytes, label = '图片') {
  await prepareFolder(folder);
  for (let copy = 1; ; copy++) {
    const suffix = copy === 1 ? '' : ' (' + copy + ')';
    const path = join(folder, stem + suffix + '.' + extension);
    let handle;
    try {
      handle = await open(path, 'wx');
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw new WorkbenchError(400, '无法写入' + label + '，请检查保存目录的权限和可用空间。');
    }
    try {
      await handle.writeFile(bytes);
      await handle.close();
      return { path };
    } catch {
      await handle.close().catch(() => {});
      await rm(path, { force: true }).catch(() => {});
      throw new WorkbenchError(500, label + '写入失败，请检查磁盘空间后重试。');
    }
  }
}

export function createPanelAccount(dataDirectory, {
  version, defaultFolder = join(homedir(), 'Pictures', '自研图像工作台')
}) {
  const pending = new Map();
  const dataPath = owner => join(dataDirectory, 'panel-accounts',
    createHash('sha256').update(owner).digest('hex') + '.json');
  const load = owner => readJson(dataPath(owner), { folder: defaultFolder, feedback: [] });

  function update(owner, modify) {
    const task = (pending.get(owner) ?? Promise.resolve()).then(async () => {
      const current = await load(owner);
      const changes = await modify(current);
      await writeJson(dataPath(owner), { ...current, ...changes });
      return changes;
    });
    const settled = task.catch(() => {}).finally(() => {
      if (pending.get(owner) === settled) pending.delete(owner);
    });
    pending.set(owner, settled);
    return task;
  }

  return {
    async read(owner, username) {
      await pending.get(owner);
      const { folder, feedback } = await load(owner);
      return { username, version, folder, messages, feedback };
    },
    async setFolder(owner, value) {
      const folder = localDirectory(value);
      return update(owner, async () => {
        await prepareFolder(folder);
        return { folder };
      });
    },
    async feedback(owner, value) {
      const text = typeof value === 'string' ? value.trim() : '';
      if (!text || text.length > 2000) throw new WorkbenchError(400, '反馈内容请填写 1–2000 个字符。');
      return update(owner, current => ({
        feedback: [{ text, date: new Date().toISOString() }, ...current.feedback]
      }));
    },
    async prompts(owner) {
      await pending.get(owner);
      const { prompts = [] } = await load(owner);
      return { prompts };
    },
    async addPrompt(owner, value) {
      const entry = promptTemplate(typeof value === 'string' ? { text: value.trim() } : value);
      return update(owner, ({ prompts = [] }) => {
        const existing = prompts.find(item => entry.title ? promptKey(item) === promptKey(entry) : item.text === entry.text);
        if (existing && existing.text !== entry.text) {
          throw new WorkbenchError(409, '该分组下已有同名模板。请选择其他名称，或编辑已有模板。');
        }
        return { prompts: existing ? prompts : [{ id: randomUUID(), ...entry }, ...prompts] };
      });
    },
    async editPrompt(owner, id, value) {
      const entry = promptTemplate(value);
      return update(owner, ({ prompts = [] }) => {
        if (!prompts.some(item => item.id === id)) throw new WorkbenchError(404, '这个收藏模板已不存在。');
        if (prompts.some(item => item.id !== id && promptKey(item) === promptKey(entry))) {
          throw new WorkbenchError(409, '该分组下已有同名模板，请更换名称或分组。');
        }
        return { prompts: prompts.map(item => item.id === id ? { id, ...entry } : item) };
      });
    },
    builtinPrompts() {
      return { templates: bagPromptTemplates };
    },
    async previewPromptImport(owner, source) {
      await pending.get(owner);
      return planPromptImport((await load(owner)).prompts || [], source);
    },
    async importPromptTemplates(owner, { csv, xlsx, token, conflicts }) {
      if (!['skip', 'replace'].includes(conflicts)) throw new WorkbenchError(400, '请选择跳过或覆盖同名模板。');
      let result;
      await update(owner, ({ prompts = [] }) => {
        const plan = planPromptImport(prompts, { csv, xlsx });
        if (token !== plan.token) throw new WorkbenchError(409, '提示词库或文件已变化，请重新预览后再导入。');
        result = commitPromptImport(prompts, plan, conflicts);
        return { prompts: result.prompts };
      });
      return result;
    },
    async exportPromptCsv(owner, group) {
      await pending.get(owner);
      const { prompts = [], folder } = await load(owner);
      if (group !== undefined && (typeof group !== 'string' || group.length > 48)) {
        throw new WorkbenchError(400, '请选择要导出的分组。');
      }
      const selected = group === undefined ? prompts : prompts.filter(item => (item.group || '') === group);
      if (!selected.length) throw new WorkbenchError(400, '当前范围没有可导出的收藏模板。');
      const stem = '工作台-提示词模板-' + new Date().toISOString().slice(0, 10);
      const saved = await saveFile(folder, stem, 'csv', Buffer.from(promptCsv(selected), 'utf8'), 'CSV');
      return { ...saved, count: selected.length };
    },
    async removePrompt(owner, id) {
      if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
        throw new WorkbenchError(400, '请选择要移除的提示词。');
      }
      return update(owner, ({ prompts = [] }) => ({ prompts: prompts.filter(item => item.id !== id) }));
    },
    async save(owner, jobId, index, output) {
      if (typeof jobId !== 'string' || !/^[a-f0-9-]{36}$/i.test(jobId) ||
          !Number.isSafeInteger(index) || index < 0) throw new WorkbenchError(400, '请选择要保存的结果。');
      const mime = Buffer.isBuffer(output?.bytes) && imageType(output.bytes);
      if (!mime || (output.mime && mime !== output.mime)) throw new WorkbenchError(409, '结果文件的图像格式无效。');
      await pending.get(owner);
      const { folder } = await load(owner);
      return saveFile(folder, imageFilename(jobId, index, output.name), extensions[mime], output.bytes);
    }
  };
}

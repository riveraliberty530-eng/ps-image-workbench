import { win32 } from 'node:path';
import { savePhotoshopExport } from './photoshop-export.mjs';
import { panelActionTarget } from './photoshop.mjs';
import { WorkbenchError } from './service-utils.mjs';

export const quickActions = [
  { id: 'contact_shadow', label: '落地阴影', category: '电商', description: '为当前商品层在底部生成接触与环境双层模糊阴影组' },
  { id: 'gradient_scrim', label: '暗角衬底', category: '排版', description: '在当前层上方添加半幅黑色渐变压暗衬底，提升文字对比度' },
  { id: 'dodge_burn', label: '双曲线光影', category: '修图', description: '创建带黑蒙版的提亮与压暗双曲线调整组（D&B）' },
  { id: 'high_pass_sharpen', label: '高反差锐化', category: '精修', description: '盖印可见图层并添加 2px 高反差保留叠加智能锐化' },
  { id: 'layout_guides', label: '三分参考线', category: '版式', description: '一键添加 5% 四周安全边距与三分法构图参考线' },
  { id: 'frequency_split', label: '高低频磨皮', category: '人像', description: '在 RGB 8 位或 16 位图像上分别编辑低频色调与高频纹理' },
  { id: 'quick_export_png', label: '导出高清PNG', category: '交付', description: '将当前画布保存为 sRGB PNG，保留 RGB 图像的 8 位或 16 位精度' },
  { id: 'undo_last', label: '撤销上一步', category: '历史', description: '安全回退当前文档的最近一次 Photoshop 历史记录' }
];

const byId = new Map(quickActions.map(item => [item.id, item]));

export function validateQuickAction(body) {
  const id = typeof body?.action === 'string' ? body.action.trim() : '';
  const spec = byId.get(id);
  if (!spec) throw new WorkbenchError(400, '不支持的快捷操作。');
  const options = {};
  if (body?.position !== undefined) {
    if (id !== 'gradient_scrim' || !['bottom', 'top'].includes(body.position)) {
      throw new WorkbenchError(400, '渐变位置参数无效。');
    }
    options.position = body.position;
  }
  if (body?.radius !== undefined) {
    if (id !== 'frequency_split' || typeof body.radius !== 'number' || !Number.isFinite(body.radius) ||
        body.radius < 0.5 || body.radius > 100) {
      throw new WorkbenchError(400, '高低频半径应为 0.5 至 100 的数值。');
    }
    options.radius = body.radius;
  }
  return { id, spec, options };
}

export async function runQuickAction({ photoshop, panelAccounts, owner, username, major, body }) {
  const { id, options } = validateQuickAction(body);
  const status = await photoshop.photoshopStatus({ major });
  if (!status.connected) throw new WorkbenchError(409, status.error || '请先连接 Photoshop。');
  const doc = status.document;
  const target = panelActionTarget(doc, major, body.expectedTarget);
  if (id === 'quick_export_png') {
    const account = await panelAccounts.read(owner, username);
    const exported = await savePhotoshopExport(photoshop, account.folder, '工作台导出',
      win32.parse(doc.name).name, { major, target, format: 'png' });
    const latest = await photoshop.photoshopStatus({ major });
    return {
      ok: true,
      action: id,
      message: '已导出高清 PNG（' + exported.width + ' × ' + exported.height + ' px）到保存目录。',
      savedPath: exported.outputPath,
      photoshop: latest
    };
  }
  const result = await photoshop.runPhotoshopQuickAction({ major, quickAction: id, options, target });
  const latest = await photoshop.photoshopStatus({ major });
  return {
    ok: true,
    action: id,
    message: result.message || '已完成快捷操作。',
    detail: result,
    photoshop: latest
  };
}

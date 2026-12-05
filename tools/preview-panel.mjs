// 本地预览面板界面（不连接真实 Photoshop）。
// 用法：node tools/preview-panel.mjs [端口]
// 使用模拟的 Photoshop 宿主，数据目录放在 work/panel-preview-*，每次启动都是全新数据。
// Windows 下沿用真实的 Windows DPAPI 加密；其他平台使用仅保存在当前进程内存中的随机 AES-256-GCM 密钥，绝不明文落盘。
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { createWorkbench } from '../server.mjs';
import { issuePanelProof } from '../lib/panel-session-proof.mjs';

await mkdir('work', { recursive: true });
const dataDirectory = await mkdtemp('work/panel-preview-');
const ephemeralKey = randomBytes(32);

async function ephemeralProtector(action, value) {
  if (action === 'protect') {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', ephemeralKey, iv);
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
  }
  const raw = Buffer.from(String(value), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', ephemeralKey, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

const historyId = 10;
const doc = () => ({ id: 1, layerId: 3, name: '春日海报.psd', layerName: '商品主体', pid: 4321,
  processStart: '20261123080000.000000+000', width: 1080, height: 1440 });
const photoshop = {
  async photoshopStatus() {
    return { connected: true, version: '27.2.0', document: doc(), hasSelection: true, needsInspection: false };
  },
  async inspectAgentDocument() {
    return { major: 27, pid: 4321, processStart: '20261123080000.000000+000', documentId: 1, historyId,
      activeLayerId: 3, width: 1080, height: 1440, name: '春日海报.psd', layers: [] };
  },
  async editPhotoshopPrompt({ text }) { return { text, cancelled: false }; },
  async choosePhotoshopFolder() { return { cancelled: true }; }
};
const panelKey = randomBytes(32);
const server = createWorkbench({
  dataDirectory,
  photoshop,
  ...(process.platform !== 'win32' ? { protector: ephemeralProtector } : {}),
  panel: { key: panelKey, serviceLabel: '本机预览' }
});
server.listen(Number(process.argv[2] || 0), '127.0.0.1', () => {
  console.log('http://127.0.0.1:' + server.address().port + '/panel?host=27#cep=' + issuePanelProof(panelKey));
});

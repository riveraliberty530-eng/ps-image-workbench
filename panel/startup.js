(() => {
  'use strict';

  const status = document.getElementById('status');
  const retry = document.getElementById('retry');
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const host = window.__adobe_cep__;
  let hostInfo = {};
  if (host) {
    try { hostInfo = JSON.parse(host.getHostEnvironment()) || {}; } catch (ignored) {}
    try {
      host.dispatchEvent({
        type: 'com.adobe.PhotoshopPersistent', scope: 'APPLICATION',
        appId: hostInfo.appId || 'PHXS', extensionId: host.getExtensionId(), data: ''
      });
    } catch (ignored) {
      // Hosts which decline persistence can still open the panel normally.
    }
  }

  function windowsPath(kind) {
    const raw = host.getSystemPath(kind);
    if (/^(?:[a-z]:[\\/]|\\\\)/i.test(raw)) return raw.replace(/\//g, '\\');
    const location = new URL(raw);
    if (location.protocol !== 'file:') throw Error('无法定位已安装的面板文件。');
    const localPath = decodeURIComponent(location.pathname).replace(/^\/(?=[A-Za-z]:\/)/, '');
    return (location.host ? '//' + location.host + localPath : localPath).replace(/\//g, '\\');
  }

  function versionMajor(version) {
    const match = /^(\d+)(?:\.|$)/.exec(String(version).trim());
    return match ? Number(match[1]) : 0;
  }

  function installedEnvironment() {
    const major = versionMajor(hostInfo.appVersion);
    if (!major) return null;
    let result;
    try {
      const locator = windowsPath('userData') + '\\PSWB-ImagePanel\\launch-paths.txt';
      result = window.cep.fs.readFile(locator);
    } catch (ignored) {
      // Some CEP environments cannot resolve userData. Ask Photoshop for the paths instead.
      return null;
    }
    if (!result || result.err !== 0 || typeof result.data !== 'string') return null;
    const [systemRoot, localData] = result.data.replace(/^\uFEFF/, '').split(/\r?\n/);
    if (![systemRoot, localData].every(value => typeof value === 'string' && /^(?:[a-z]:[\\/]|\\\\)/i.test(value))) return null;
    return { systemRoot, localData, major };
  }

  // Legacy/manual installations may not have an installer-provided path file.
  function legacyEnvironment() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Photoshop 没有回应。请关闭阻塞的对话框后重新连接。')), 6000);
      const expression = "[$.getenv('SystemRoot'), $.getenv('LOCALAPPDATA'), app.version].join('\\n')";
      window.__adobe_cep__.evalScript(expression, (response) => {
        clearTimeout(timer);
        const parts = String(response).split(/\r?\n/);
        if (parts.length !== 3 || parts.slice(0, 2).some((value) => !/^(?:[a-z]:[\\/]|\\\\)/i.test(value))) {
          reject(Error('无法读取当前 Windows 用户的程序目录。'));
          return;
        }
        const major = versionMajor(parts[2]);
        resolve({ systemRoot: parts[0], localData: parts[1], major });
      });
    });
  }

  async function connect() {
    retry.hidden = true;
    status.textContent = '正在连接本机工作台服务…';
    try {
      if (!host || !window.cep || (hostInfo.appId && !['PHXS', 'PHSP'].includes(hostInfo.appId))) {
        throw Error('请从 Windows 版 Photoshop 的扩展菜单打开工作台。');
      }
      const root = windowsPath('extension');
      const { systemRoot, localData, major } = installedEnvironment() || await legacyEnvironment();
      const declaredMajor = versionMajor(hostInfo.appVersion);
      if (declaredMajor && major !== declaredMajor) throw Error('Photoshop 返回的版本与面板宿主不一致，请重新打开面板。');
      if (major < 20 || major > 28) throw Error('此面板支持带有 CEP 扩展功能的 Windows x64 Photoshop 20.x 至 28.x。');
      const ticket = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const receipt = localData + '\\PSWB-ImagePanel\\launch\\' + ticket + '.json';
      const result = window.cep.process.createProcess(
        systemRoot + '\\System32\\wscript.exe', '//B', '//NoLogo', root + '\\launcher.vbs', ticket
      );
      if (result.err !== 0) throw Error('启动本机服务失败，请检查 Windows 脚本宿主和插件安装。');

      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const reply = window.cep.fs.readFile(receipt);
        if (reply.err === 0) {
          const data = JSON.parse(reply.data);
          window.cep.fs.deleteFile(receipt);
          if (data.ticket !== ticket) throw Error('服务启动回执与本次请求不一致。');
          if (data.ok !== true) throw Error(data.error || '本机服务启动失败。');
          const match = typeof data.proof === 'string' && /^v1\.\d{13}\.([a-f0-9]{32})\.[a-f0-9]{64}$/.exec(data.proof);
          if (!match || match[1] !== ticket) throw Error('本机面板启动凭证无效，请重新连接。');
          if (!Number.isInteger(data.port) || data.port < 1024 || data.port > 65535) throw Error('工作台启动回执的端口无效，请重新连接。');
          window.location.replace('http://127.0.0.1:' + data.port + '/panel?host=' + major + '#cep=' + encodeURIComponent(data.proof));
          return;
        }
        await pause(180);
      }
      throw Error('等待本机服务超时。请确认安装完整，且 Windows 脚本宿主可以运行。');
    } catch (error) {
      status.textContent = error.message || '无法连接本机工作台。';
      retry.hidden = false;
    }
  }

  retry.addEventListener('click', connect);
  // Give the local status page a frame to paint. Some hidden CEP docks suspend rAF entirely.
  setTimeout(connect, 16);
})();

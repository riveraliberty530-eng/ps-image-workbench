import { remoteAccounts } from './accounts.mjs';
import { createPlatformPanel } from './platform-panel.mjs';

export function panelPlatform(preset, accountUrl) {
  return preset?.platformUrl && createPlatformPanel(preset.platformUrl, remoteAccounts(accountUrl));
}

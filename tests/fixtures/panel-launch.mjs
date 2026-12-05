import { issuePanelProof } from '../../lib/panel-session-proof.mjs';

// These isolated workbenches all use the same synthetic key for the CEP launcher.
export const panelHeaders = { 'x-pswb-cep-proof': issuePanelProof(Buffer.alloc(32)) };

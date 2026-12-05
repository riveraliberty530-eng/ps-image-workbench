import { openMembership } from '../lib/membership.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0) {
  console.error('请用会员服务用户运行，不要用 root 直接管理卡密。');
  process.exit(1);
}

const dataDirectory = process.env.PSWB_MEMBERSHIP_DATA || process.env.PSWB_ACCOUNTS_DATA;
const hmacFile = process.env.PSWB_MEMBERSHIP_HMAC_FILE;
if (!dataDirectory || !hmacFile) {
  console.error('请设置 PSWB_MEMBERSHIP_DATA 和 PSWB_MEMBERSHIP_HMAC_FILE。');
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);
function flag(name) {
  const index = rest.indexOf('--' + name);
  return index >= 0 ? rest[index + 1] : undefined;
}

const membership = openMembership({
  dataDirectory: resolve(dataDirectory),
  hmacKey: readFileSync(hmacFile),
  configPath: process.env.PSWB_MEMBERSHIP_CONFIG || ''
});

try {
  if (command === 'issue') {
    const days = flag('days');
    const issued = await membership.issueCards({
      days: days === 'permanent' ? 0 : Number(days),
      count: Number(flag('count') ?? 1)
    });
    const out = flag('out');
    if (out) {
      const file = resolve(out);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, issued.map((card) => card.code).join('\n') + '\n', { mode: 0o600 });
      const inventory = file.replace(/\.txt$/i, '') + '.ids.txt';
      writeFileSync(inventory, issued.map((card) => card.cardId + '\t' + (card.days === 0 ? 'permanent' : card.days)).join('\n') + '\n', { mode: 0o600 });
      console.error('已写入 ' + issued.length + ' 张卡密，每行一张，可直接导入卡网：' + file);
      console.error('卡号清单不含卡密：' + inventory);
    } else {
      console.error('卡密只显示这一次。下面每行一张，可直接粘贴到卡网。');
      for (const card of issued) console.error(card.cardId + '\t' + card.days);
      for (const card of issued) console.log(card.code);
    }
  } else if (command === 'list') {
    for (const card of await membership.listCards()) {
      console.log([card.card_id, card.status, card.duration_days, card.redeemed_by || '-', card.bound ? 'bound' : 'free', card.pro_expires_at || '-'].join('\t'));
    }
  } else if (command === 'revoke') {
    await membership.revokeCard(flag('card'));
    console.log('已吊销。');
  } else if (command === 'unbind') {
    await membership.unbindAccount(flag('username'));
    console.log('已解绑。');
  } else if (command === 'forget') {
    await membership.forgetUser(flag('username'));
    console.log('已删除未绑卡账号。');
  } else {
    console.error('用法：issue --days 30 [--count 1] [--out 卡密.txt] | list | revoke --card card_id | unbind --username 用户 | forget --username 用户');
    process.exit(1);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '会员管理失败。');
  process.exit(1);
}

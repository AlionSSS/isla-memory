import { BotRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from './support/robots.mjs';

const registry = new BotRegistry();
const [root, mode, timestamp] = process.argv.slice(2);
try {
  await registry.init(root, {});
  const engine = await openTestEngine(registry, { platform: 'onebot', accountId: '42' });
  if (mode === 'write') {
    await engine.handleOneBotEvent({
      platform: 'onebot', self_id: 42, post_type: 'message', message_type: 'group', group_id: 10,
      user_id: 100, message_id: '9223372036854775807', time: Number(timestamp), message: 'first',
    });
  }
  process.on('disconnect', () => void registry.shutdownAll());
  process.send({ status: 'open' });
} catch (error) {
  process.send({ status: error.name, message: error.message });
  process.disconnect();
}

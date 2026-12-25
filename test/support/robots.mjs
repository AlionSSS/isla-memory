function deriveTestBotId(bot) {
  const platform = String(bot.platform).toLowerCase();
  const slug = String(bot.accountId).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return `${platform}_${slug || 'account'}`.slice(0, 56);
}

export async function ensureRobot(registry, bot, botId = deriveTestBotId(bot)) {
  const existing = registry.findRobotByAccount(bot);
  if (existing) return existing;
  return registry.createRobot({
    botId,
    platform: bot.platform,
    accountId: bot.accountId,
  });
}

export async function openTestEngine(registry, bot, botId) {
  await ensureRobot(registry, bot, botId);
  return registry.getEngine(bot);
}

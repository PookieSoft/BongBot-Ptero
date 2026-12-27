import type { ExtendedClient } from '@pookiesoft/bongbot-core';
import { startWithFunctions } from '@pookiesoft/bongbot-core';
import buildCommands from './commands/build_commands.js';
import pterodactyl from './commands/pterodactyl/master.js';

// TODO: [TECHNICAL_DEBT 3.6] Allow env var overrides for forkability
const GITHUB_REPO_OWNER = 'PookieSoft';
const GITHUB_REPO_NAME = 'BongBot-Ptero';

const bot: ExtendedClient = await startWithFunctions(GITHUB_REPO_OWNER, GITHUB_REPO_NAME, buildCommands, [
    'setupCollector',
]);

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, stop);

async function stop(): Promise<void> {
    await pterodactyl.close().catch(logError);
    await bot.destroy().catch(logError);
    process.exit(0);
}

function logError(error: Error): void {
    bot.logger.error(error);
}

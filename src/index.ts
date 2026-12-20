import { runReporter } from './agents/reporter.ts';
import { loadConfig } from './config.ts';
import { GithubError } from './integrations/github.ts';
import { createCrew, log, recoverOnStart, runTick } from './omega/run.ts';
import { runWindow } from './omega/schedule.ts';

// npm run ledgerline            run the whole window (WINDOW_HOURS, a tick every TICK_MINUTES), then report
// npm run ledgerline -- --once  one tick, then report (used by scripts/crash-test.sh)
// npm run ledgerline -- --report  write the report and notify Discord, nothing else
async function main(): Promise<void> {
  try { process.loadEnvFile('.env'); } catch { /* env may come from the real environment */ }
  const flags = new Set(process.argv.slice(2));
  const cfg = loadConfig();
  const crew = await createCrew(cfg);
  const { ctx } = crew;

  await recoverOnStart(ctx);
  log(`run ${ctx.run.id} ${ctx.run.resumed ? 'RESUMED' : 'started'}${cfg.dryRun ? ' (DRY_RUN)' : ''}; cap ${ctx.run.state().claimedTonight}/${cfg.limits.maxFixesPerNight}`);

  if (!flags.has('--report')) {
    try {
      if (flags.has('--once')) await runTick(crew);
      else {
        const deadline = Date.parse(ctx.run.startedAt) + cfg.windowHours * 3600_000;
        const { ticks } = await runWindow({ tickMinutes: cfg.tickMinutes, deadline, tick: () => runTick(crew) });
        log(`window over after ${ticks} tick(s) this session`);
      }
    } catch (e) {
      if (!(e instanceof GithubError)) throw e;
      log(`STOPPING: ${e.message}`);
      await ctx.ledger.append({ agent: 'runner', action: 'github_rate_limit_stop', subject: 'run', detail: { error: e.message } });
    }
    await ctx.run.finish(flags.has('--once') ? 'single tick complete' : 'window complete');
  }
  const { path } = await runReporter(ctx);
  log(`report written: ${path}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});

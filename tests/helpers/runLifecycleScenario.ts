import { fileURLToPath } from 'node:url';

const asyncLifecycleRunnerPath = fileURLToPath(
  new URL('./asyncLifecycleRunner.ts', import.meta.url)
);

const SCENARIO_TIMEOUT_MS = 15_000;

export function runLifecycleScenario(scenario: string, timeoutMs = SCENARIO_TIMEOUT_MS): void {
  const result = Bun.spawnSync([process.execPath, asyncLifecycleRunnerPath, scenario], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: timeoutMs,
  });
  if (!result.success || result.exitCode !== 0) {
    const output = `${result.stderr.toString()}\n${result.stdout.toString()}`.trim();
    const reason =
      result.exitCode === null && result.signalCode
        ? `timed out or killed by ${result.signalCode} after ${timeoutMs}ms`
        : `exit ${String(result.exitCode)}`;
    throw new Error(`Scenario "${scenario}" failed (${reason}):\n${output}`);
  }
}

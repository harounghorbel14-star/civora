import { readFileSync } from 'node:fs';
import { startSimulatedSource } from './simulated-source';

/** Entry point of the SIMULATED record source (its own process and network segment in the cell). */
const env = process.env.CIVORA_ENV ?? 'dev';
if (!['dev', 'test'].includes(env)) {
  process.stderr.write('the simulated record source runs only in dev and test (ADR-025, ADR-028)\n');
  process.exit(1);
}
const secretFile = process.env.SOURCE_SECRET_FILE;
if (!secretFile) {
  process.stderr.write('SOURCE_SECRET_FILE is not set\n');
  process.exit(1);
}
const secret = readFileSync(secretFile, 'utf8').trim();
const port = Number(process.env.PORT ?? 3110);
void startSimulatedSource(port, secret).then(() => {
  process.stdout.write(JSON.stringify({ level: 'info', service: 'health-source-sim', msg: `SIMULATED record source listening on ${port} (synthetic data only)` }) + '\n');
});

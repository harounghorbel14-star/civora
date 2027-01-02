'use strict';
/**
 * Loss drills (Phase 11, P11-T4; docs/phase-11/09): a service CIVORA needs is taken away while people are using it, then
 * given back. Used by the journeys of run.sh, on the services run.sh started and on nothing else:
 *   workspace.cjs       the object store of the case documents (kr-s3): stopped, and hanging (paused)
 *   health.cjs          the health key service (the OpenBao of the health cluster)
 *   guide-history.cjs   guide-ai: gone, and hanging (stopped by a signal)
 * What is asked of every loss: a clean refusal in the person's language and soon, nothing half done, the rest of CIVORA
 * still at work, and recovery by itself once the service is back, with no restart of CIVORA.
 */
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');

/** The longest a person waits for the answer when a service is gone, and when it hangs. */
const GONE_MS = 10_000;
const HANGS_MS = 30_000;

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Runs a step and says how long it took: `{ value, ms }`. */
async function timed(step) {
  const at = Date.now();
  const value = await step();
  return { value, ms: Date.now() - at };
}

/** guide-ai as run.sh started it: its process id in a file, and the script that starts it the same way. */
const guide = {
  pid: () => Number(fs.readFileSync(process.env.GUIDE_PID_FILE, 'utf8')),
  signal(name) { process.kill(guide.pid(), name); },
  async start(url) {
    const log = fs.openSync(process.env.GUIDE_LOG, 'a');
    const child = spawn('bash', [process.env.GUIDE_START], { detached: true, stdio: ['ignore', log, log] });
    child.unref();
    fs.writeFileSync(process.env.GUIDE_PID_FILE, String(child.pid));
    for (let i = 0; i < 60; i++) {
      if (await fetch(`${url}/healthz/ready`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  },
};

const seconds = (ms) => `${ms / 1000} s`;

module.exports = { docker, timed, seconds, guide, GONE_MS, HANGS_MS };

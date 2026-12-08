// ==============================================================================
// CONTROLLED COMMAND RUNNER (Permission-Gated Execution & Task Resumption)
// ==============================================================================

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const STOP_SIGNAL = path.join(__dirname, 'stop.signal');
const activeExecutions = new Set();

function runShellCommand(pm, requestId) {
  if (activeExecutions.has(requestId)) {
    return Promise.reject(new Error(`Duplicate execution prevented for ${requestId}`));
  }

  let req;
  try {
    req = pm.markExecuting(requestId);
  } catch (err) {
    return Promise.reject(err);
  }

  activeExecutions.add(requestId);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (exitCode, error = null) => {
      if (settled) return;
      settled = true;
      activeExecutions.delete(requestId);
      const finalReq = pm.markFinished(requestId, { exitCode, error });
      resolve(finalReq);
    };

    try {
      const child = spawn(req.command, {
        cwd: req.cwd || process.cwd(),
        shell: true,
        windowsHide: true,
        env: process.env
      });

      child.stdout.on('data', chunk => pm.appendOutput(requestId, 'stdout', chunk.toString('utf8')));
      child.stderr.on('data', chunk => pm.appendOutput(requestId, 'stderr', chunk.toString('utf8')));

      child.on('error', err => finish(-1, err.message));
      child.on('close', code => finish(code ?? 0, null));
    } catch (err) {
      finish(-1, err.message);
    }
  });
}

/**
 * Pause only the calling async operation until the user approves, denies,
 * cancels, or lets the request expire. Other independent tasks continue.
 */
async function requestAndRun(pm, opts) {
  if (fs.existsSync(STOP_SIGNAL)) {
    throw new Error('Agent stop signal active; skipping new command request.');
  }

  const { request, autoApproved } = pm.createRequest(opts);

  if (autoApproved) {
    return await runShellCommand(pm, request.requestId);
  }

  const decided = await new Promise((resolve, reject) => {
    const onUpdate = (updated) => {
      if (updated.requestId !== request.requestId) return;
      if (updated.status === 'APPROVED_ONCE' || updated.status === 'APPROVED_SESSION') {
        cleanup();
        resolve(updated);
      } else if (updated.status === 'DENIED' || updated.status === 'EXPIRED' || updated.status === 'CANCELLED') {
        cleanup();
        reject(new Error(`Permission ${updated.status.toLowerCase()} for request ${updated.requestId}`));
      }
    };

    const stopCheck = setInterval(() => {
      if (fs.existsSync(STOP_SIGNAL)) {
        pm.cancelRequest(request.requestId, 'agent-stop-signal');
      }
    }, 1000);
    if (stopCheck.unref) stopCheck.unref();

    function cleanup() {
      pm.removeListener('request_updated', onUpdate);
      clearInterval(stopCheck);
    }

    pm.on('request_updated', onUpdate);
  });

  return await runShellCommand(pm, decided.requestId);
}

module.exports = {
  runShellCommand,
  requestAndRun
};

/**
 * Host power control.
 *
 * Restarting or shutting down a server from a web page is the most destructive
 * thing this console can do, so it is deliberately conservative:
 *
 *   1. the operator must re-enter their password (not just click OK) — this
 *      defeats a stolen session cookie and a mis-click alike;
 *   2. a short countdown runs and is reported to the UI, so an accidental
 *      action can still be cancelled;
 *   3. the request is written to the journal before the action fires, giving an
 *      audit trail even if the machine never comes back.
 *
 * Privilege model
 *
 * `systemctl reboot` needs root. This process runs with NoNewPrivileges=true, so
 * it cannot escalate — the same constraint as nginx/db/cert. The action therefore
 * goes through a root-owned helper triggered by a systemd path unit.
 *
 * The countdown lives in the helper, not here. It used to be a Node setTimeout,
 * which meant a console restart during the 20-second window silently discarded
 * the request: the UI had already said "rebooting", and nothing happened. A
 * detached root-owned process survives both the console restarting and this
 * request completing.
 */
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { ApiError } from '../errors.mjs';
import { hasBinary, tryRun } from '../util.mjs';
import { verifyPassword } from '../auth.mjs';
import { writeAtomic } from '../lib/atomic.mjs';

const HELPER_DIR = '/var/lib/neko-console/helper';
const POWER_REQUEST = `${HELPER_DIR}/power-request.json`;
const POWER_RESULT = `${HELPER_DIR}/power-result.json`;

/** How long the operator has to cancel. */
const COUNTDOWN_SECONDS = 20;

export function powerCapabilities() {
  const systemd = hasBinary('systemctl');
  return {
    available: systemd,
    canReboot: systemd,
    canShutdown: systemd,
    countdown: COUNTDOWN_SECONDS,
    reason: systemd ? undefined : '该系统未使用 systemd，无法执行关机/重启',
  };
}

/**
 * Send one request to the privileged power helper and wait for the answer.
 *
 * @param {{ op: 'reboot'|'poweroff'|'cancel'|'status', token: string, seconds?: number }} request
 */
async function callPowerHelper(request) {
  await rm(POWER_RESULT, { force: true }).catch(() => {});

  // The nonce makes a repeated identical request register as a file change so
  // systemd re-fires the path unit.
  await writeAtomic(POWER_REQUEST, JSON.stringify({ ...request, nonce: Date.now() }), { mode: 0o644 });

  const deadline = Date.now() + 30000;
  let raw = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    raw = await readFile(POWER_RESULT, 'utf8').catch(() => null);
    if (raw !== null) break;
  }
  if (raw === null) {
    await tryRun('systemctl', ['reset-failed', 'neko-power-helper.path'], { timeout: 10000 });
    await tryRun('systemctl', ['start', 'neko-power-helper.path'], { timeout: 15000 });
    throw new ApiError(
      'DOCKER_ACTION_FAILED',
      '电源辅助程序未响应',
      '请确认 deploy/neko-power-helper.path 与 .service 已安装并启用（deploy/install.sh 会处理）',
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError('DOCKER_ACTION_FAILED', '电源辅助程序返回了无法解析的结果');
  }
  if (!parsed.ok) {
    throw new ApiError('DOCKER_ACTION_FAILED', String(parsed.message ?? '电源操作失败'));
  }
  return parsed;
}

/**
 * Schedule a power action.
 *
 * Returns a token and the countdown; the caller shows it to the user, who can
 * then POST /api/power/cancel with the token during the window.
 *
 * @param {'reboot'|'shutdown'} action
 * @param {string} password       Re-authentication of the operator
 * @param {object} config
 * @param {(line: string) => void} log  Journal writer
 */
export async function schedulePowerAction(action, password, config, log) {
  if (action !== 'reboot' && action !== 'shutdown') throw new ApiError('VALIDATION_BAD_ACTION', '不支持的操作');
  if (!powerCapabilities().available) throw new ApiError('POWER_UNAVAILABLE', '该系统未使用 systemd，无法执行该操作');

  // Re-authentication: a session cookie alone must not be enough to power off a
  // server, otherwise an XSS or a stolen cookie becomes a denial-of-service.
  if (typeof password !== 'string' || password.length === 0) {
    throw new ApiError('AUTH_MISSING_FIELDS', '请输入当前账号密码以确认');
  }
  if (!verifyPassword(password, config.passwordHash)) throw new ApiError('AUTH_PASSWORD_MISMATCH', '密码错误，已取消操作');

  // Refuse only when something actually *blocks* shutdown.
  //
  // `systemctl list-jobs` reports every queued job and treated any output as
  // "busy", which refused ordinary requests for no good reason. `systemd-inhibit`
  // is the right source, but its MODE column matters:
  //
  //   block  — the action is refused until the inhibitor exits
  //   delay  — the action happens after a short grace period (the default on
  //            Ubuntu for unattended-upgrades, and not a reason to say no)
  //
  // Every stock Ubuntu server has an `unattended-upgrades` *delay* inhibitor for
  // shutdown, so treating any inhibitor as blocking made power control unusable
  // out of the box — which is exactly the bug this replaced.
  const inhibitors = await tryRun('systemd-inhibit', ['--list', '--no-legend', '--no-pager', '--what=shutdown'], {
    timeout: 5000,
  });
  if (inhibitors !== null) {
    const blocking = inhibitors
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((line) => /\bshutdown\b/i.test(line) && /\bblock\b/i.test(line));
    if (blocking.length > 0) {
      throw new ApiError('POWER_BUSY', `有进程正在阻止关机：${blocking[0].slice(0, 100)}`);
    }
  }

  const token = randomBytes(16).toString('base64url').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  const op = action === 'reboot' ? 'reboot' : 'poweroff';

  log(`power: ${action} scheduled by admin (token ${token.slice(0, 8)}…), fires in ${COUNTDOWN_SECONDS}s`);

  const result = await callPowerHelper({ op, token, seconds: COUNTDOWN_SECONDS });

  return {
    token,
    action,
    firesAt: Number(result.firesAt ?? Date.now() + COUNTDOWN_SECONDS * 1000),
    countdown: COUNTDOWN_SECONDS,
    message: action === 'reboot' ? '服务器将在倒计时结束后重启' : '服务器将在倒计时结束后关机',
  };
}

/**
 * Cancel a pending action.
 *
 * Returns false when the token is unknown or the countdown already fired — the
 * helper reports both distinctly so the UI does not claim a cancel that missed.
 */
export async function cancelPowerAction(token, log) {
  try {
    const result = await callPowerHelper({ op: 'cancel', token: String(token) });
    if (result.message === 'not-found') return false;
    log(`power: cancelled by admin (token ${String(token).slice(0, 8)}…)`);
    return true;
  } catch {
    return false;
  }
}/** Introspection for the UI's countdown display. */
export async function pendingActions() {
  try {
    const result = await callPowerHelper({ op: 'status', token: 'statustoken00' });
    // The helper returns [{ token, action }]; older builds returned bare strings,
    // so accept both rather than breaking on an un-updated helper.
    const entries = Array.isArray(result.pending) ? result.pending : [];
    return entries.map((entry) => {
      if (typeof entry === 'string') return { token: entry, action: 'pending' };
      return { token: String(entry.token ?? ''), action: String(entry.action ?? 'pending') };
    });
  } catch {
    return [];
  }
}

/**
 * Verify power control end to end without actually rebooting the host.
 *
 * Strategy: schedule a reboot, confirm the countdown was accepted and the
 * detached process exists, then cancel it and confirm the process is gone. If
 * cancel ever failed, the following test would reboot the machine — so every
 * scheduling test cancels immediately.
 */
import http from 'node:http';
import { execFileSync } from 'node:child_process';

function request(method, path, body, cookie) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 8737,
        path,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(cookie ? { cookie } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      },
    );
    if (payload) req.write(payload);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const login = await request('POST', '/api/auth/login', { username: 'admin', password: 'NekoTest2026!' });
const cookie = (login.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

console.log('=== 能力检测 ===');
const cap = await request('GET', '/api/power', null, cookie);
const capabilities = JSON.parse(cap.body).data;
check('power 接口可用', cap.status === 200);
check('systemd 已检测', capabilities.available === true);
check('可重启', capabilities.canReboot === true);
check('可关机', capabilities.canShutdown === true);
check('倒计时为 20 秒', capabilities.countdown === 20);

console.log('\n=== 认证防护 ===');
const noPw = await request('POST', '/api/power', { action: 'reboot' }, cookie);
check('拒绝无密码重启', JSON.parse(noPw.body).code === 'AUTH_MISSING_FIELDS', JSON.parse(noPw.body).code);
const badPw = await request('POST', '/api/power', { action: 'reboot', password: 'wrong-password' }, cookie);
check('拒绝错误密码重启', JSON.parse(badPw.body).code === 'AUTH_PASSWORD_MISMATCH', JSON.parse(badPw.body).code);
const badAction = await request('POST', '/api/power', { action: 'format-disk', password: 'NekoTest2026!' }, cookie);
check('拒绝非法操作', JSON.parse(badAction.body).code === 'VALIDATION_BAD_ACTION', JSON.parse(badAction.body).code);

console.log('\n=== 调度与取消（不会真的重启）===');
const sched = await request('POST', '/api/power', { action: 'reboot', password: 'NekoTest2026!' }, cookie);
const schedBody = JSON.parse(sched.body);
check('调度重启返回 token', sched.status === 200 && typeof schedBody.data?.token === 'string', sched.body.slice(0, 200));

const token = schedBody.data?.token;
if (token) {
  check('返回倒计时秒数', schedBody.data.countdown === 20);
  check('返回触发时间', typeof schedBody.data.firesAt === 'number' && schedBody.data.firesAt > Date.now());

  // The countdown must live in systemd, not in a Node timer. A transient timer
  // unit is what proves it will fire even if the console restarts meanwhile.
  let timerCount = 0;
  try {
    const out = execFileSync('bash', ['-c', 'systemctl list-timers --all --no-pager | grep -c "neko-power" || true'], {
      encoding: 'utf8',
    });
    timerCount = Number(out.trim()) || 0;
  } catch {
    timerCount = 0;
  }
  check('systemd 定时器已创建（脱离 Node 运行）', timerCount >= 1, `found ${timerCount}`);

  // Give the helper a moment to finish writing its state files.
  await sleep(600);
  const pendingList = await request('GET', '/api/power', null, cookie);
  const pending = JSON.parse(pendingList.body).data.pending ?? [];
  check('pending 列表包含该 token', pending.some((entry) => entry.token === token), JSON.stringify(pending).slice(0, 120));

  await sleep(500);
  const cancel = await request('POST', '/api/power/cancel', { token }, cookie);
  check('取消成功', JSON.parse(cancel.body).data?.cancelled === true, cancel.body.slice(0, 160));

  await sleep(800);
  let afterCancel = 0;
  try {
    const out = execFileSync('bash', ['-c', 'systemctl list-timers --all --no-pager | grep -c "neko-power" || true'], {
      encoding: 'utf8',
    });
    afterCancel = Number(out.trim()) || 0;
  } catch {
    afterCancel = 0;
  }
  check('取消后定时器已移除', afterCancel === 0, `still ${afterCancel}`);

  const pendingAfter = await request('GET', '/api/power', null, cookie);
  check('取消后 pending 为空', (JSON.parse(pendingAfter.body).data.pending ?? []).length === 0);

  const cancelAgain = await request('POST', '/api/power/cancel', { token }, cookie);
  check('重复取消返回 false', JSON.parse(cancelAgain.body).data?.cancelled === false);
}

console.log('\n=== 关机调度（同样取消）===');
const sdSched = await request('POST', '/api/power', { action: 'shutdown', password: 'NekoTest2026!' }, cookie);
const sdBody = JSON.parse(sdSched.body);
check('调度关机成功', sdBody.ok === true, sdSched.body.slice(0, 160));
if (sdBody.data?.token) {
  await sleep(400);
  const sdCancel = await request('POST', '/api/power/cancel', { token: sdBody.data.token }, cookie);
  check('关机已取消', JSON.parse(sdCancel.body).data?.cancelled === true);
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);

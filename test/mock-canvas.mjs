// 临时与自动化测试共用的模拟画布：模拟「需要飞书登录」的线上画布，只实现连接器用到的接口。
import http from 'node:http';

export const APP = '/app/app_17kq7dgcxh9';
export const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000', 'hex'), Buffer.alloc(16)]);

function body(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/** 启动模拟画布。state 记录收到的请求，供测试断言 */
export async function startMockCanvas({port = 8080, host = 'localhost'} = {}) {
  const state = {uploads: [], results: [], checks: 0, claims: 0, queue: []};
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const base = `${url.protocol}//${url.host}${APP}`;
    const cookie = req.headers.cookie || '';
    const cookieValue = name => new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(cookie)?.[1];
    // 测试可以模拟登录失效（state.revoked），重新登录后恢复
    const loggedIn = () => !!cookieValue('sid') && !state.revoked;
    const json = (status, value) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(value)); };
    const redirect = location => { res.writeHead(302, {Location: location}); res.end(); };
    const route = url.pathname.slice(APP.length) || '/';
    // 文件的真实地址不在应用路径下
    if (url.pathname === '/files/direct.png') {
      res.writeHead(200, {'Content-Type': 'image/png'});
      res.end(PNG);
      return;
    }
    if (url.pathname !== APP && !url.pathname.startsWith(APP + '/')) { res.writeHead(404); res.end(); return; }
    const path = route.split('?')[0];
    if (path === '/api/mock-login') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!doctype html><title>模拟登录</title><form method="post" action="${APP}/api/mock-login/submit"><button id="go">登录</button></form>`);
    } else if (path === '/api/mock-login/submit') {
      await body(req);
      // 登录 cookie 带有效期，重启应用后仍然保留
      state.revoked = false;
      res.writeHead(302, {'Set-Cookie': 'sid=login-ok; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400', Location: APP + '/'});
      res.end();
    } else if (path === '/' ) {
      if (!loggedIn()) return redirect(`${APP}/api/mock-login`);
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end('<!doctype html><title>画布</title><p>已登录</p>');
    } else if (path === '/api/v1/auth/me') {
      if (!loggedIn()) return redirect(`${APP}/api/mock-login`);
      json(200, {ok: true, data: {username: '测试用户', role: 'owner'}});
    } else if (path === '/api/v1/qjin/media/ref1') {
      // 画布上的素材：要求登录，然后跳到文件的真实地址
      if (!loggedIn()) return redirect(`${APP}/api/mock-login`);
      redirect('/files/direct.png');
    } else if (path === '/api/test/queue') {
      // 测试辅助：往任务队列里放一条任务
      state.queue.push(JSON.parse((await body(req)).toString()));
      json(200, {success: true});
    } else if (path === '/api/test/revoke') {
      state.revoked = true;
      json(200, {success: true});
    } else if (path === '/api/test/state') {
      // 测试辅助：读出模拟画布收到的请求
      json(200, state);
    } else if (path === '/api/canvas/doubao/security/check') {
      await body(req);
      if (!loggedIn()) return redirect(`${APP}/api/mock-login`);
      state.checks++;
      json(200, {success: true, banned: false});
    } else if (path.startsWith('/api/canvas/doubao/pairing/')) {
      const payload = JSON.parse((await body(req)).toString() || '{}');
      if (!loggedIn()) return redirect(`${APP}/api/mock-login`);
      if (path.endsWith('/preview')) {
        json(200, {success: true, userId: 'user-1', tenantId: 'tenant-1', userName: '测试用户', tenantName: '测试组织', expiresAt: new Date(Date.now() + 300000).toISOString()});
      } else {
        json(200, {success: true, apiVersion: 1, baseUrl: base, token: 'dbwd_' + 't'.repeat(43), workerId: payload.workerId,
          binding: {workerId: payload.workerId, deviceId: payload.deviceId, userId: 'user-1', tenantId: 'tenant-1'}});
      }
    } else if (path.startsWith('/api/canvas/doubao/')) {
      const isUpload = path === '/api/canvas/doubao/upload';
      const raw = await body(req);
      if (!loggedIn()) return redirect(`${APP}/api/mock-login`);
      // 执行器接口要求 cookie 里的防跨站凭据与请求头同值
      if (cookieValue('suda-csrf-token') !== req.headers['x-suda-csrf-token']) return json(403, {success: false, error: 'CSRF'});
      if (req.headers.authorization !== 'Bearer dbwd_' + 't'.repeat(43)) return json(401, {success: false, error: 'TOKEN_INVALID'});
      const payload = isUpload ? {} : JSON.parse(raw.toString() || '{}');
      if (path === '/api/canvas/doubao/workers/connect') {
        json(200, {success: true, capabilities: {deviceBindingV1: true, claimReplayV1: true, workerReconcileV1: true, imageTaskV1: true},
          binding: {workerId: payload.workerId, deviceId: payload.deviceId}});
      } else if (path === '/api/canvas/doubao/skills/sync') {
        json(200, {success: true, synced: payload.skills.length});
      } else if (path === '/api/canvas/doubao/tasks/claim') {
        state.claims++;
        json(200, {success: true, task: state.queue.shift() ?? null});
      } else if (isUpload) {
        state.uploads.push({type: req.headers['content-type'], bytes: raw.length,
          fields: {taskId: /name="taskId"\r\n\r\n([^\r]*)/.exec(raw.toString('latin1'))?.[1], file: /name="file"; filename="([^"]*)"/.exec(raw.toString('latin1'))?.[1]}});
        json(200, {success: true, url: `${APP}/api/v1/qjin/media/out1`});
      } else if (/\/tasks\/[^/]+\/result$/.test(path)) {
        state.results.push(payload);
        json(200, {success: true});
      } else json(200, {success: true});
    } else json(404, {success: false});
  });
  await new Promise(resolve => server.listen(port, host, resolve));
  return {server, state, base: `http://${host}:${port}${APP}`};
}

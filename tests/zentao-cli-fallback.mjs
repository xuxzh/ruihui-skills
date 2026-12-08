import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { MOCK_API_ACCOUNT, MOCK_API_ACCOUNTS, createMockApiState, startMockApi } from './mock-zentao-api.mjs';
import { findZentaoCli, runEntryScript } from './zentao-client.mjs';

const ACCOUNT = MOCK_API_ACCOUNT;
const PASSWORD = MOCK_API_ACCOUNTS[ACCOUNT];
const ZENTAO_CLI = findZentaoCli();
const NEEDS_CLI = ZENTAO_CLI ? false : '没装禅道 CLI（npm i -g zentao-cli）：入口脚本靠它取数，装好再跑这份测试';

async function getClosedPortUrl() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return `http://127.0.0.1:${port}`;
}

function makeEnv(dir, { config, extraEnv = {} } = {}) {
  const credFile = path.join(dir, 'credentials');
  fs.writeFileSync(credFile, `ZENTAO_ACCOUNT=${ACCOUNT}\nZENTAO_PASSWORD=${PASSWORD}\n`);
  const pkgCfg = path.join(dir, 'config.local.json');
  fs.writeFileSync(pkgCfg, JSON.stringify(config));
  const env = {
    ...process.env,
    HOME: dir,
    ZENTAO_CREDENTIALS_FILE: credFile,
    ZENTAO_PACKAGE_CONFIG_FILE: pkgCfg,
    ...extraEnv,
  };
  delete env.APPDATA;
  if (!Object.prototype.hasOwnProperty.call(extraEnv, 'ZENTAO_WEB_URL')) {
    delete env.ZENTAO_WEB_URL;
  }
  return env;
}

test('F01 主地址网络不可达时回退到 zentaoWebFallbackUrl，且单据链接用实际可达地址', { skip: NEEDS_CLI }, async () => {
  const deadUrl = await getClosedPortUrl();
  const fallback = await startMockApi(createMockApiState());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-fallback-'));
  try {
    const env = makeEnv(dir, { config: { zentaoWebUrl: deadUrl, zentaoWebFallbackUrl: fallback.url } });
    const res = await runEntryScript(['products'], env);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /示例产品 A/);

    const payloadFile = path.join(dir, 'payload.json');
    fs.writeFileSync(payloadFile, JSON.stringify({ product: 101, type: 'bug', title: '兜底地址测试反馈', desc: '测试正文' }));
    const created = await runEntryScript(['feedback-create', '--payload-file', payloadFile], env);
    assert.equal(created.code, 0, created.stderr);
    const parsed = JSON.parse(created.stdout.trim());
    assert.equal(parsed.url, `${fallback.url}/feedback-view-${parsed.id}.html`);
  } finally {
    await fallback.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F02 主地址返回 401 鉴权失败时不回退到 zentaoWebFallbackUrl', async () => {
  const primary = await startMockApi(createMockApiState());
  const fallback = await startMockApi(createMockApiState());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-fallback-auth-'));
  try {
    const credFile = path.join(dir, 'credentials');
    fs.writeFileSync(credFile, `ZENTAO_ACCOUNT=${ACCOUNT}\nZENTAO_PASSWORD=wrong-password\n`);
    const pkgCfg = path.join(dir, 'config.local.json');
    fs.writeFileSync(pkgCfg, JSON.stringify({ zentaoWebUrl: primary.url, zentaoWebFallbackUrl: fallback.url }));
    const env = { ...process.env, HOME: dir, ZENTAO_CREDENTIALS_FILE: credFile, ZENTAO_PACKAGE_CONFIG_FILE: pkgCfg };
    delete env.APPDATA;
    delete env.ZENTAO_WEB_URL;

    const res = await runEntryScript(['products'], env);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /禅道拒绝了本机凭据/);
    assert.equal(fallback.state.calls.length, 0, '鉴权失败不应触发内网兜底请求');
  } finally {
    await primary.close();
    await fallback.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F03 显式设置 ZENTAO_WEB_URL 时不触发 zentaoWebFallbackUrl 兜底', async () => {
  const deadUrl = await getClosedPortUrl();
  const fallback = await startMockApi(createMockApiState());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-fallback-env-'));
  try {
    const env = makeEnv(dir, {
      config: { zentaoWebUrl: deadUrl, zentaoWebFallbackUrl: fallback.url },
      extraEnv: { ZENTAO_WEB_URL: deadUrl },
    });
    const res = await runEntryScript(['products'], env);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /连不上禅道/);
    assert.equal(fallback.state.calls.length, 0, '显式覆盖 ZENTAO_WEB_URL 时不应回退');
  } finally {
    await fallback.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 取附件与附件清单这条路径的外部行为：只看脚本对禅道说了什么、Agent 拿到什么。
// 运行：node --test tests/zentao-cli-file-get.mjs
//
// 关注点：
//   - 详情（bug / feedback / issue --id）输出 attachments：单据附件 + 正文引用 + 评论引用，
//     评论里挂的图片在单据的 files 里没有，只能从流水里的引用认出来
//   - file-get 把附件字节落到本机（--out 给目录或文件路径；不给放系统临时目录），字节与服务端一致
//   - 不存在的编号禅道回 200 空页：只读重试一次后如实报错，不落盘；权限不足如实报错
//   - 目标已存在不覆盖；用法错误一个请求都不发；令牌不进输出
//   - 清单取不到不拖垮详情：attachments: null + attachmentsError，退出码 0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MOCK_API_ACCOUNT, MOCK_API_ACCOUNTS } from './mock-zentao-api.mjs';
import { findZentaoCli, runEntryScript, withMockApi } from './zentao-client.mjs';

const ACCOUNT = MOCK_API_ACCOUNT;
const PASSWORD = MOCK_API_ACCOUNTS[ACCOUNT];
const FILE_GET_PATH = '/api.php/v1/files/';

// 入口脚本的详情读靠官方禅道 CLI；没装就别假装测过
const ZENTAO_CLI = findZentaoCli();
const NEEDS_CLI = ZENTAO_CLI ? false : '没装禅道 CLI（npm i -g zentao-cli）：入口脚本靠它读详情，装好再跑这份测试';

const withMock = (overrides, fn) =>
  withMockApi({ tag: 'rh-cli-file-get', config: { bugAssignee: '' }, ...overrides }, fn);

/** 假服务里的一张单据：正文引用 6530，评论里挂了 6531，附件列表只有 6530（评论里挂的不在列表里）。 */
const BODY_IMAGE = '<img src="/file-read-6530.png?v=1" alt="file-read-6530.png" />';
const COMMENT_IMAGE = '<p><img onload="setImageSize(this,0)" src="/file-read-6531.png" alt="file-read-6531.png" /></p>';

function seedFile(state, id, overrides = {}) {
  state.files.set(id, {
    id,
    title: `shot-${id}.png`,
    extension: 'png',
    size: Buffer.byteLength(`mock-file-${id}\n`),
    objectType: 'bug',
    objectId: 1900,
    addedBy: 'mock-user',
    addedDate: '2026-11-20 10:00:00',
    data: Buffer.from(`mock-file-${id}\n`),
    ...overrides,
  });
}

function seedBug(state, overrides = {}) {
  state.bugs.set(1900, {
    id: 1900,
    title: '设备列表导出无响应',
    product: 101,
    status: 'resolved',
    steps: `<p>点导出没反应</p>${BODY_IMAGE}`,
    openedBy: 'mock-user',
    assignedTo: 'dev',
    resolvedBy: 'dev',
    actions: [
      { id: 1, action: 'opened', actor: 'mock-user', date: '2026-11-20 10:00:00', comment: '' },
      { id: 2, action: 'resolved', actor: 'dev', date: '2026-11-21 09:00:00', comment: COMMENT_IMAGE },
    ],
    ...overrides,
  });
}

function singleLineJson(stdout) {
  const text = stdout.trim();
  assert.equal(text.split('\n').length, 1, `stdout 应是一行 JSON：${text}`);
  return JSON.parse(text);
}

function callsOf(server, method, prefix) {
  return server.state.calls.filter((call) => call.method === method && call.path.startsWith(prefix));
}

/** 输出里不能出现任何一枚换出来的令牌。 */
function assertNoTokenLeak(server, { stdout, stderr }) {
  for (const token of server.state.tokens.keys()) {
    assert.ok(!stdout.includes(token), 'stdout 不该有令牌');
    assert.ok(!stderr.includes(token), 'stderr 不该有令牌');
  }
}

// ---------------------------------------------------------------- file-get：成功路径

test('A01 取附件：字节与服务端一致，输出落盘路径；不给 --out 放系统临时目录', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => seedFile(state, 6530) }, async ({ server, env, dir }) => {
    // 系统临时目录指到测试目录里，落盘位置就能断言
    const { code, stdout, stderr } = await runEntryScript(['file-get', '--file-id', '6530'], { ...env, TMPDIR: dir, TEMP: dir });
    assert.equal(code, 0, stderr);

    const result = singleLineJson(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'file');
    assert.equal(result.fileId, 6530);
    assert.equal(result.title, 'shot-6530.png');
    assert.equal(result.extension, 'png');
    assert.equal(result.size, server.state.files.get(6530).size);
    assert.equal(result.path, path.join(dir, 'rh-zentao-files', '6530-shot-6530.png'));
    assert.deepEqual(fs.readFileSync(result.path), server.state.files.get(6530).data);

    // 只读：一个带令牌头的 GET，没有任何写请求
    const gets = callsOf(server, 'GET', FILE_GET_PATH);
    assert.equal(gets.length, 1);
    assert.equal(gets[0].path, `${FILE_GET_PATH}6530`);
    assert.ok(server.state.tokens.has(gets[0].token), '请求头里带的是本账号换来的令牌');
    assert.equal(server.state.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/tokens')).length, 0);
    assertNoTokenLeak(server, { stdout, stderr });
  });
});

test('A02 --out 是已存在的目录就存进目录，是文件路径就按它存（父目录建出来）', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => seedFile(state, 6530) }, async ({ env, dir }) => {
    const outDir = path.join(dir, 'downloads');
    fs.mkdirSync(outDir);
    const toDir = await runEntryScript(['file-get', '--file-id', '6530', '--out', outDir], env);
    assert.equal(toDir.code, 0, toDir.stderr);
    assert.equal(JSON.parse(toDir.stdout).path, path.join(outDir, '6530-shot-6530.png'));

    const wanted = path.join(dir, 'nested', 'renamed.png');
    const toFile = await runEntryScript(['file-get', '--file-id', '6530', '--out', wanted], env);
    assert.equal(toFile.code, 0, toFile.stderr);
    const result = JSON.parse(toFile.stdout);
    assert.equal(result.path, wanted);
    assert.deepEqual(fs.readFileSync(wanted), Buffer.from('mock-file-6530\n'));
  });
});

test('A08 文件名清洗：标题里的路径分隔符与特殊字符不决定目录，扩展名保留，实体还原', { skip: NEEDS_CLI }, async () => {
  const title = '../../evil<a>"b"&amp;c.png';
  await withMock({ seed: (state) => seedFile(state, 6531, { title }) }, async ({ env, dir }) => {
    const outDir = path.join(dir, 'downloads');
    fs.mkdirSync(outDir);
    const { code, stdout, stderr } = await runEntryScript(['file-get', '--file-id', '6531', '--out', outDir], env);
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.title, '../../evil<a>"b"&c.png');
    assert.equal(path.dirname(result.path), outDir, '必须落在 --out 目录里，不能被标题带出去');
    const name = path.basename(result.path);
    assert.ok(name.startsWith('6531-'));
    assert.ok(name.endsWith('.png'));
    assert.ok(!/[\\/:*?"<>|]/.test(name), `落盘文件名不能含路径分隔符或特殊字符：${name}`);
    assert.ok(fs.existsSync(result.path));
  });
});

test('A14 端到端：详情 attachments 给出编号 → file-get 取回 → 字节与假服务里的一致', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => { seedBug(state); seedFile(state, 6530); seedFile(state, 6531); } }, async ({ server, env, dir }) => {
    const detail = await runEntryScript(['bug', '--id', '1900'], env);
    assert.equal(detail.code, 0, detail.stderr);
    const { attachments } = singleLineJson(detail.stdout);
    assert.deepEqual(attachments.map((a) => a.fileId), [6530, 6531]);

    const outDir = path.join(dir, 'downloads');
    fs.mkdirSync(outDir);
    for (const attachment of attachments) {
      const got = await runEntryScript(['file-get', '--file-id', String(attachment.fileId), '--out', outDir], env);
      assert.equal(got.code, 0, got.stderr);
      const result = JSON.parse(got.stdout);
      assert.deepEqual(fs.readFileSync(result.path), server.state.files.get(attachment.fileId).data);
    }
  });
});

// ---------------------------------------------------------------- file-get：失败与边界

test('A03 目标文件已存在：按用法错误退 2，不覆盖旧文件', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => seedFile(state, 6530) }, async ({ env, dir }) => {
    const target = path.join(dir, 'keep.png');
    fs.writeFileSync(target, 'old content');
    const { code, stdout, stderr } = await runEntryScript(['file-get', '--file-id', '6530', '--out', target], env);
    assert.equal(code, 2);
    assert.match(stderr, /目标文件已存在/);
    assert.equal(JSON.parse(stdout).ok, false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old content');
  });
});

test('A04 编号不存在：禅道回 200 空页，只读重试一次后如实报错，不落盘', { skip: NEEDS_CLI }, async () => {
  await withMock({}, async ({ server, env, dir }) => {
    const { code, stdout, stderr } = await runEntryScript(['file-get', '--file-id', '4040', '--out', dir], env);
    assert.equal(code, 1);
    assert.match(stderr, /没有取到内容/);
    assert.equal(JSON.parse(stdout).ok, false);
    assert.equal(callsOf(server, 'GET', FILE_GET_PATH).length, 2, '空页只重试一次');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('4040')), []);
  });
});

test('A05 偶发空页：第一次空、第二次有内容 → 取回成功', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => seedFile(state, 6530), fileGetEmptyFirst: 1 }, async ({ server, env, dir }) => {
    const { code, stdout, stderr } = await runEntryScript(['file-get', '--file-id', '6530', '--out', dir], env);
    assert.equal(code, 0, stderr);
    assert.equal(callsOf(server, 'GET', FILE_GET_PATH).length, 2);
    assert.deepEqual(fs.readFileSync(JSON.parse(stdout).path), server.state.files.get(6530).data);
  });
});

test('A06 没有权限（403）：如实报错，不落盘', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => seedFile(state, 6530), fileGetDenied: true }, async ({ server, env, dir }) => {
    const { code, stdout, stderr } = await runEntryScript(['file-get', '--file-id', '6530', '--out', dir], env);
    assert.equal(code, 1);
    assert.match(stderr, /没有权限读取附件 #6530/);
    assert.equal(callsOf(server, 'GET', FILE_GET_PATH).length, 1, '权限不足不重试');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('6530')), []);
  });
});

test('A07 用法错误：编号非数字 / 缺编号 / --out 缺值 / 不认识的选项 → 退 2，一个请求都不发', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => seedFile(state, 6530) }, async ({ server, env, dir }) => {
    const cases = [
      ['file-get', '--file-id', 'abc'],
      ['file-get'],
      ['file-get', '--file-id', '6530', '--out'],
      ['file-get', '--file-id', '6530', '--bogus', 'x'],
    ];
    for (const args of cases) {
      const { code, stderr } = await runEntryScript(args, { ...env, TMPDIR: dir, TEMP: dir });
      assert.equal(code, 2, `${args.join(' ')} 应退 2：${stderr}`);
      assert.match(stderr, /用法/);
    }
    assert.equal(callsOf(server, 'GET', FILE_GET_PATH).length, 0);
    assert.equal(callsOf(server, 'GET', '/api.php/v2/').length, 0, '不调 CLI、不读详情');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => !['credentials', 'config.local.json'].includes(name)), [], '什么都没落盘');
  });
});

// ---------------------------------------------------------------- 详情里的附件清单

test('A09 缺陷详情 attachments：单据附件 + 正文引用 + 评论引用；评论里挂的图片不在附件列表里 → unlisted', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => { seedBug(state); seedFile(state, 6530); } }, async ({ server, env }) => {
    const { code, stdout, stderr } = await runEntryScript(['bug', '--id', '1900'], env);
    assert.equal(code, 0, stderr);
    const result = singleLineJson(stdout);
    assert.equal(result.attachmentsError, undefined);
    assert.deepEqual(result.attachments, [
      {
        fileId: 6530,
        title: 'shot-6530.png',
        extension: 'png',
        size: server.state.files.get(6530).size,
        addedBy: 'mock-user',
        addedDate: '2026-11-20 10:00:00',
        inBody: true,
        inComment: false,
      },
      { fileId: 6531, title: '', extension: '', size: 0, addedBy: '', addedDate: '', inBody: false, inComment: true, unlisted: true },
    ]);
    // CLI 给的记录里没有 files（--fields 不带）：附件清单另读了一次详情（v2，带 actions），不走 CLI
    assert.equal(callsOf(server, 'GET', '/api.php/v2/bugs/1900').length, 2, 'CLI 一次 + 附件清单一次');
    assertNoTokenLeak(server, { stdout, stderr });
  });
});

test('A11 附件清单那次 v2 被拒（403）→ 回退 v1，清单照常给出', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => { seedBug(state); seedFile(state, 6530); }, detailV2GetAfter: 403 }, async ({ server, env }) => {
    const { code, stdout, stderr } = await runEntryScript(['bug', '--id', '1900'], env);
    assert.equal(code, 0, stderr);
    const { attachments, attachmentsError } = singleLineJson(stdout);
    assert.equal(attachmentsError, undefined);
    assert.deepEqual(attachments.map((a) => [a.fileId, a.inBody, a.inComment]), [[6530, true, false], [6531, false, true]]);
    assert.equal(callsOf(server, 'GET', '/api.php/v1/bugs/1900').length, 1);
  });
});

test('A12 清单取不到：v2 回 500 不回退，attachments: null + attachmentsError，单据本体照常输出、退出码 0', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => { seedBug(state); seedFile(state, 6530); }, detailV2GetAfter: 500 }, async ({ server, env }) => {
    const { code, stdout, stderr } = await runEntryScript(['bug', '--id', '1900'], env);
    assert.equal(code, 0, stderr);
    const result = singleLineJson(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.id, 1900);
    assert.equal(result.title, '设备列表导出无响应');
    assert.equal(result.attachments, null);
    assert.match(result.attachmentsError, /v2 缺陷详情请求失败（HTTP 500）/);
    assert.equal(callsOf(server, 'GET', '/api.php/v1/bugs/1900').length, 0, '不是 403 就不回退');
    assertNoTokenLeak(server, { stdout, stderr });
  });
});

test('A10 反馈单走 v1 回退（8.7）：附件清单复用回退记录，不多请求一次', { skip: NEEDS_CLI }, async () => {
  await withMock(
    {
      feedbackV2GetDenied: true,
      seed: (state) => {
        state.feedbacks.set(900, {
          id: 900,
          title: '导出慢',
          product: 101,
          status: 'wait',
          desc: `导出要等很久${BODY_IMAGE}`,
          openedBy: 'mock-user',
          actions: [
            { id: 9, action: 'opened', actor: 'mock-user', date: '2026-11-20 10:00:00', comment: '' },
            { id: 10, action: 'edited', actor: 'qa', date: '2026-11-22 10:00:00', comment: COMMENT_IMAGE },
          ],
        });
        seedFile(state, 6532, { objectType: 'feedback', objectId: 900 });
      },
    },
    async ({ server, env }) => {
      const { code, stdout, stderr } = await runEntryScript(['feedback', '--id', '900'], env);
      assert.equal(code, 0, stderr);
      const { attachments, attachmentsError } = singleLineJson(stdout);
      assert.equal(attachmentsError, undefined);
      assert.deepEqual(attachments.map((a) => [a.fileId, a.title, a.inBody, a.inComment]), [
        [6530, '', true, false],
        [6531, '', false, true],
        [6532, 'shot-6532.png', false, false],
      ]);
      assert.equal(callsOf(server, 'GET', '/api.php/v1/feedbacks/900').length, 1, '回退记录直接复用，不再读一次');
    },
  );
});

test('A13 项目问题详情也带 attachments（评论引用从 v2 的 actions 里认出来）', { skip: NEEDS_CLI }, async () => {
  await withMock(
    {
      seed: (state) => {
        state.issues.set(2900, {
          id: 2900,
          project: 11,
          title: '环境依赖未就绪',
          status: 'open',
          type: 'env',
          desc: '<p>测试环境还没开通</p>',
          owner: 'mock-user',
          createdBy: 'mock-user',
          actions: [{ id: 29, action: 'opened', actor: 'mock-user', date: '2026-11-20 10:00:00', comment: COMMENT_IMAGE }],
        });
      },
    },
    async ({ server, env }) => {
      const { code, stdout, stderr } = await runEntryScript(['issue', '--id', '2900'], env);
      assert.equal(code, 0, stderr);
      const { attachments, attachmentsError } = singleLineJson(stdout);
      assert.equal(attachmentsError, undefined);
      assert.deepEqual(attachments, [{ fileId: 6531, title: '', extension: '', size: 0, addedBy: '', addedDate: '', inBody: false, inComment: true, unlisted: true }]);
      assert.equal(callsOf(server, 'GET', '/api.php/v2/issues/2900').length, 2);
    },
  );
});

test('A15 没有附件的单据：attachments 是空数组，不是 null', { skip: NEEDS_CLI }, async () => {
  await withMock({ seed: (state) => state.bugs.set(1901, { id: 1901, title: '纯文字', product: 101, status: 'active', steps: '<p>没有图</p>', actions: [] }) }, async ({ env }) => {
    const { code, stdout, stderr } = await runEntryScript(['bug', '--id', '1901'], env);
    assert.equal(code, 0, stderr);
    const { attachments } = singleLineJson(stdout);
    assert.deepEqual(attachments, []);
  });
});

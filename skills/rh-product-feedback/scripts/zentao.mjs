#!/usr/bin/env node
// 禅道入口脚本（rh-product-feedback 随包脚本）：换令牌 → 注入官方禅道 CLI → 取数 → 投影。
//
// 为什么有它：禅道 CLI 的原始响应是几十 KB 的 JSON（每个产品对象带几十个统计字段），
// 直接进 Agent 上下文会被截断，Agent 只能反复翻页试错。这个脚本把「换令牌 + 取数 +
// 投影」全部放在进程内做完，只把十几行紧凑表格打印出来，原始 JSON 不进上下文。
//
// 边界：
//   - 认证：读本机凭据文件换一个属于当前用户的当次令牌（密码换令牌，或直接用个人令牌）。
//     令牌只在脚本进程内，经环境变量 ZENTAO_TOKEN 注入 CLI 子进程——不进命令行参数、
//     不打印、不落盘、不进 Agent 上下文。
//   - 取值范围：请求带用户令牌，读到的是当前账号可见的范围，不是服务端固定账号的。
//   - 禅道站点地址只从 config.local.json（或环境变量）读，不主动回显。
//
// 用法：node zentao.mjs <子命令> [选项]，详见 --help。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
// 查重助手：切词与变体生成在这里，取数与匹配在入口脚本里做
import { matchScore, rankByMatch, variantGroups } from './zentao-dedupe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(HERE, '..');
const CONFIG_PATH = path.join(PKG_DIR, 'config.local.json');

// 官方禅道 CLI 的命令名（npm 包 zentao-cli 装出来的可执行文件）
const CLI_BIN = 'zentao';
// --assistant 的值会进 HTTP 头，不能含中文或换行
const ASSISTANT = 'AI rh-product-feedback';
const CLI_TIMEOUT_MS = 180000;
// 换令牌是只读操作，可安全重试；真实实例在高频请求后偶发 HTTP 200 但不带 token
const TOKEN_RETRIES = 2;
// 直读禅道 REST（反馈 v1 回退、附件清单、直连 v2 更新）的单次请求超时：短请求，不能像 CLI 写请求那样等三分钟
const V1_FEEDBACK_TIMEOUT_MS = 30000;

// ===== 公共：换令牌 / 注入 CLI / 调用 / 投影 =====

function out(line = '') {
  process.stdout.write(`${line}\n`);
}

// 用法错误用独立类型区分：退出码 2（与禅道 CLI 的约定一致）
class UsageError extends Error {}

function usage(text) {
  return new UsageError(`用法：${text}`);
}

const BOOLEAN_OPTIONS = new Set(['help', 'insecure', 'fail-fast', 'preview']);

function parseArgs(argv) {
  const [first, ...rest] = argv;
  const cmd = first && !first.startsWith('--') ? first : '';
  const args = cmd ? rest : argv;
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (!arg.startsWith('--')) {
      throw usage(`意外的位置参数「${arg}」：所有参数请使用 --选项名 传参（详见 --help）`);
    }
    const eq = arg.indexOf('=');
    if (eq > 2) {
      const key = arg.slice(2, eq);
      const val = arg.slice(eq + 1);
      if (BOOLEAN_OPTIONS.has(key)) {
        if (val === 'true' || val === '1' || val === '') opts[key] = true;
        else if (val === 'false' || val === '0') opts[key] = false;
        else throw usage(`--${key} 是开关选项，不接受「${val}」`);
      } else {
        opts[key] = val;
      }
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_OPTIONS.has(key)) {
      opts[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      opts[key] = next;
      i++;
    } else {
      opts[key] = true;
    }
  }
  return { cmd, opts };
}

// ---------------------------------------------------------------- 本机配置与凭据

/** 技能包配置（站点地址在这里，不回显）。 */
function loadPackageConfig(env) {
  const file = env.ZENTAO_PACKAGE_CONFIG_FILE || CONFIG_PATH;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`读不到技能包配置：${path.basename(file)}`);
  }
}

/** 本机接入凭据文件路径。 */
function credentialsPath(env) {
  if (env.ZENTAO_CREDENTIALS_FILE) return env.ZENTAO_CREDENTIALS_FILE;
  const base = process.platform === 'win32'
    ? (env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : path.join(os.homedir(), '.config');
  return path.join(base, 'rh-zentao', 'credentials');
}

/** 读本机凭据；没有文件时返回空对象（调用方给可执行指引，不要索要密码）。 */
function loadCredentials(env) {
  const file = credentialsPath(env);
  if (!fs.existsSync(file)) return {};
  const creds = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key) creds[key] = value;
  }
  return creds;
}

// 换令牌与兜底探测超时：主地址不可达时快速切到内网兜底，避免在不可达 IP 上长时间阻塞
const PRIMARY_PROBE_TIMEOUT_MS = 5000;
const FALLBACK_PROBE_TIMEOUT_MS = 3000;

/** 禅道站点地址列表：环境变量优先（不兜底）；否则主地址 + 可选内网兜底地址。 */
function resolveSites(cfg, env) {
  if (env.ZENTAO_WEB_URL) {
    const explicit = String(env.ZENTAO_WEB_URL).replace(/\/+$/, '');
    return explicit ? [explicit] : [];
  }
  const primary = String(cfg?.zentaoWebUrl || '').replace(/\/+$/, '');
  const fallback = String(cfg?.zentaoWebFallbackUrl || '').replace(/\/+$/, '');
  return [primary, fallback].filter((u, i, arr) => u && arr.indexOf(u) === i);
}

/**
 * 个人令牌场景下的只读站点探测：仅在配置了兜底地址时用来确定主地址是否网络可达。
 * 只要收到任意 HTTP 响应（哪怕 401/403）就说明该地址网络可达，不触发兜底。
 */
async function probeReachableSite(sites, token) {
  if (sites.length <= 1) return sites[0];
  for (let i = 0; i < sites.length; i += 1) {
    const site = sites[i];
    const timeoutMs = i === 0 ? PRIMARY_PROBE_TIMEOUT_MS : FALLBACK_PROBE_TIMEOUT_MS;
    try {
      await fetch(`${site}/api.php/v2/products?pageID=1&recPerPage=1`, {
        headers: { Token: token },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return site;
    } catch {
      if (i + 1 < sites.length) continue;
    }
  }
  return sites[0];
}

/**
 * 在单个站点上用账号密码换令牌。
 * 仅在纯网络层错误（DNS/连接失败/超时）时标记 err.networkError = true，供上层决定是否切兜底地址。
 */
async function requestTokenOnSite(site, account, password, { allowRetry = true, timeoutMs = 0 } = {}) {
  let lastFailure = '';
  const maxAttempts = allowRetry ? TOKEN_RETRIES : 0;
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    let res;
    try {
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account, password }),
      };
      if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
      res = await fetch(`${site}/api.php/v1/tokens`, init);
    } catch (err) {
      lastFailure = `连接失败：${err?.message || err}`;
      if (attempt < maxAttempts) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      const error = new Error(`连不上禅道（换令牌失败）：${lastFailure}`);
      error.networkError = true;
      throw error;
    }

    if (res.ok) {
      const body = await res.json().catch(() => null);
      if (body?.token) return String(body.token);
      lastFailure = body?.error?.message ? `HTTP 200：${body.error.message}` : 'HTTP 200 但没有返回令牌';
      if (attempt < maxAttempts) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw new Error(`换禅道令牌失败（${lastFailure}）。先确认账号状态；连续失败可能触发禅道锁号，不要反复试。`);
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new Error(
        '禅道拒绝了本机凭据（账号或密码不对，或账号被锁定）。请在你的终端重写接入凭据后重试；' +
          '连续失败可能触发禅道锁号，不要反复试。'
      );
    }
    lastFailure = `HTTP ${res.status}`;
    if (attempt < maxAttempts) {
      await sleep(400 * (attempt + 1));
      continue;
    }
    throw new Error(`换禅道令牌失败（HTTP ${res.status}）。`);
  }
  throw new Error(`换禅道令牌失败（${lastFailure || '未知原因'}）。`);
}

/**
 * 换当前用户的禅道令牌并确定本次命令使用的站点地址。返回 { site, account, token }。
 * 失败时抛错，错误信息要能指导下一步，但不回显账号、密码、令牌。
 */
async function resolveUserToken(creds, sites) {
  const account = String(creds.ZENTAO_ACCOUNT || '').trim();
  const personalToken = String(creds.ZENTAO_TOKEN || '').trim();
  const password = String(creds.ZENTAO_PASSWORD || '').trim();

  if (!sites.length) {
    throw new Error('技能包里没有配置禅道站点地址（config.local.json 的 zentaoWebUrl），换不到当次令牌。');
  }

  // 禅道界面「个人 → 令牌」生成的令牌本身就是用户身份，直接用（有兜底时先探测可达地址）。
  if (personalToken) {
    const site = await probeReachableSite(sites, personalToken);
    return { site, account, token: personalToken };
  }

  if (!account || !password) {
    throw new Error(
      '本机没有禅道接入凭据。让终端用户在自己的浏览器里填：`node <技能目录>/scripts/connect.mjs`' +
        '（只监听 127.0.0.1 的一次性页面，密码不经过对话）；也可以在他自己的终端跑 `bash <技能目录>/scripts/set-credentials.sh`' +
        '（Windows 用 set-credentials.ps1）。详见 references/setup.md。'
    );
  }

  for (let i = 0; i < sites.length; i += 1) {
    const site = sites[i];
    const hasFallback = i + 1 < sites.length;
    const timeoutMs = sites.length > 1 ? (i === 0 ? PRIMARY_PROBE_TIMEOUT_MS : FALLBACK_PROBE_TIMEOUT_MS) : 0;
    try {
      const token = await requestTokenOnSite(site, account, password, {
        allowRetry: !hasFallback,
        timeoutMs,
      });
      return { site, account, token };
    } catch (err) {
      if (err?.networkError && hasFallback) continue;
      throw err;
    }
  }
}

// ---------------------------------------------------------------- 调用禅道 CLI

// 注入点：令牌只在这里经环境变量交给 CLI 子进程，命令行参数里没有它。
async function connect(env) {
  const cfg = loadPackageConfig(env);
  const sites = resolveSites(cfg, env);
  const { site, account, token } = await resolveUserToken(loadCredentials(env), sites);
  return { ...env, ZENTAO_URL: site, ZENTAO_ACCOUNT: account, ZENTAO_TOKEN: token };
}

// 转发给 CLI 的全局旗标（--timeout / --insecure）：进程内只跑一个子命令，所以在分派前设一次。
// 注意与 CLI_TIMEOUT_MS 区分：那是本脚本等 CLI 子进程的超时，这两个是交给 CLI 的。
let cliGlobals = [];

/** 全局选项：官方 CLI 的全局旗标，任何子命令都能带（不是某个子命令专属）。 */
const GLOBAL_OPTIONS = ['timeout', 'insecure'];

/**
 * 记下要转发给 CLI 的全局旗标：
 *   --timeout <毫秒>  单次 HTTP 请求的超时（官方 CLI 的选项）
 *   --insecure        跳过 TLS 证书校验（自签证书的实例）
 */
function setCliGlobals(opts) {
  const globals = [];
  if (opts.timeout !== undefined) {
    const raw = String(opts.timeout);
    if (opts.timeout === true || !/^\d+$/.test(raw) || Number(raw) <= 0) {
      throw usage('--timeout 要给毫秒数（正整数），如 --timeout 30000');
    }
    globals.push('--timeout', raw);
  }
  if (opts.insecure) globals.push('--insecure');
  cliGlobals = globals;
}

function cliArgs(...args) {
  // --no-input：不弹浏览器、不提问；--format=json：让 CLI 给出 {ok,data,meta} 封装
  return ['--format=json', '--no-input', '--assistant', ASSISTANT, ...cliGlobals, ...args];
}

// CLI 的失败都带 {ok:false,error:{code,message}}；detail 里有站点地址，不回显
// 官方错误码挂到 err.cliCode 上：调用方要按码分辨错误类型，不能靠在中文信息里抠字
function cliFailure(stderr) {
  try {
    const body = JSON.parse(String(stderr || ''));
    const code = body?.error?.code ? `（${body.error.code}）` : '';
    if (body?.error?.message) {
      const error = new Error(`禅道 CLI 报错${code}：${body.error.message}`);
      error.cliCode = body?.error?.code ? String(body.error.code) : '';
      return error;
    }
  } catch {
    // stderr 不是 JSON，落到下面兜底
  }
  const text = String(stderr || '').trim().split('\n')[0];
  return new Error(text ? `禅道 CLI 执行失败：${text}` : '禅道 CLI 执行失败');
}

/** 跑一次禅道 CLI，返回解析后的 { ok, data, meta }。 */
function runCli(args, env) {
  return new Promise((resolve, reject) => {
    execFile(CLI_BIN, cliArgs(...args), { env, timeout: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') {
        reject(new Error('找不到 zentao 命令：禅道 CLI 没装，或不在 PATH 里（npm 包 zentao-cli）。'));
        return;
      }
      if (err && (err.killed || err.signal)) {
        reject(new Error('禅道 CLI 执行超时。先查一下这次请求是不是已经生效，不要直接重试。'));
        return;
      }
      let payload = null;
      try {
        payload = JSON.parse(String(stdout || ''));
      } catch {
        payload = null;
      }
      if (payload && payload.ok === true) {
        resolve(payload);
        return;
      }
      if (payload && payload.ok === false) {
        reject(cliFailure(JSON.stringify(payload)));
        return;
      }
      if (err) {
        reject(cliFailure(stderr));
        return;
      }
      reject(new Error('禅道 CLI 的响应看不懂：既不是成功封装，也不是错误封装。'));
    });
  });
}

// ---------------------------------------------------------------- 投影

function cell(value) {
  if (value === undefined || value === null || value === '') return '（空）';
  return String(value).replace(/\s+/g, ' ').trim();
}

function rowsOf(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') return [data];
  return [];
}

// 项目上的产品字段可能是整数，也可能是 {id,name} 对象
function idOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return String(value.id ?? '');
  return String(value);
}

// ===== 读子命令 =====

// 当前账号可见的产品：这就是后续选品范围。一并给出产品 QD（质量/缺陷负责人），
// 选品时就能看到默认负责人配成 "qd" 时会把缺陷单交给谁。
const PRODUCT_FIELDS = 'id,name,QD';
// 用户表投影：账号状态（deleted / locked）与最后登录是判定「QD 还能不能承接」的依据
const USER_FIELDS = 'account,realname,deleted,locked,last';

// 产品 QD 是产品对象上的 QD 字段（字段名就是大写 QD，小写 qd 会被锲道静默忽略）
function qdOfProduct(product) {
  return String(product?.QD ?? '').trim();
}

// 按编号或名称定位产品：编号直取；名称先完全匹配，再按相似度，说不准就列候选让人挑
function resolveProduct(wanted, products) {
  if (/^\d+$/.test(wanted)) {
    return { product: products.find((product) => String(product.id) === wanted) };
  }
  const norm = (text) => String(text || '').toLowerCase().replace(/\s+/g, '');
  const exact = products.find((product) => norm(product.name) === norm(wanted));
  if (exact) return { product: exact };
  const scored = products
    .map((product) => ({ product, score: matchScore(wanted, String(product.name ?? '')) }))
    .filter((entry) => entry.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return {};
  const [top, second] = scored;
  if (top.score >= 0.6 && (!second || top.score - second.score >= 0.15)) return { product: top.product };
  return { candidates: scored.map((entry) => entry.product) };
}

async function cmdProducts(env) {
  const products = await loadProducts(env);
  out(`# 产品（当前账号可见 ${products.length} 个；这就是后续选品范围）`);
  for (const product of products) out([cell(product.id), cell(product.name), cell(qdOfProduct(product))].join('\t'));
}

/** 产品列表要给选品、QD 查询共用：--all 失败时同样按分页兜底，不把选品卡死。 */
async function loadProducts(env) {
  const payload = await readAll(['product', 'list', '--fields', PRODUCT_FIELDS], env);
  return rowsOf(payload.data);
}

/**
 * 产品 QD：缺省建单时会被指派给谁，以及这个账号还能不能用（已删除 / 已锁定 / 可用）。
 * QD 属于运行时事实，只在这里查，不写进随包配置或任何仓库文件。
 * 用户表筛选在客户端做：实测 zentao user list 的服务端 filters 在这台实例上被忽略。
 */
async function cmdQd(env, opts) {
  const wanted = String(opts.product ?? '').trim();
  if (!wanted) throw usage('node zentao.mjs qd --product <产品ID或名称>');

  const products = await loadProducts(env);
  const resolved = resolveProduct(wanted, products);
  if (resolved.candidates) {
    out(`# 「${wanted}」匹配到多个产品，选一个再用 --product <ID>：`);
    for (const product of resolved.candidates) out([cell(product.id), cell(product.name)].join('\t'));
    return;
  }
  if (!resolved.product) {
    out(`# 没找到产品「${wanted}」（当前账号可见 ${products.length} 个，下面列出全部）`);
    for (const product of products) out([cell(product.id), cell(product.name)].join('\t'));
    return;
  }

  const product = resolved.product;
  const qd = qdOfProduct(product);
  out(`# 产品 ${cell(product.id)} ${cell(product.name)} 的默认承接人`);
  if (!qd) {
    out(['QD账号', '（空）'].join('\t'));
    out(['说明', '该产品没配 QD，缺省建单不指派任何人'].join('\t'));
    return;
  }
  out(['QD账号', qd].join('\t'));

  const users = rowsOf((await readAll(['user', 'list', '--fields', USER_FIELDS], env)).data);
  const user = users.find((item) => String(item.account) === qd);
  if (!user) {
    out(['姓名', '（禅道用户表里没有这个账号）'].join('\t'));
    out(['账号状态', '查不到——可能已从禅道删除'].join('\t'));
    return;
  }
  out(['姓名', cell(user.realname)].join('\t'));
  if (String(user.deleted) === '1') out(['账号状态', '已删除（deleted=1）'].join('\t'));
  else if (String(user.locked ?? '') !== '') out(['账号状态', '已锁定'].join('\t'));
  else out(['账号状态', '可用'].join('\t'));
  out(['最后登录', cell(user.last)].join('\t'));
}

// 可见项目；给了 --product 就只看这个产品下面的
async function cmdProjects(env, opts) {
  const wanted = String(opts.product ?? '').trim();
  if (wanted && !/^\d+$/.test(wanted)) throw usage('node zentao.mjs projects [--product <产品ID>]（产品 ID 是数字）');
  const all = rowsOf((await readAll(['project', 'list', '--fields', 'id,name,product,status'], env)).data);
  const projects = wanted ? all.filter((project) => idOf(project.product) === wanted) : all;
  const doing = projects.filter((project) => String(project.status) === 'doing').length;
  out(`# 项目（${wanted ? `产品 ${wanted} 下 ` : '可见 '}${projects.length} 个，其中进行中 ${doing} 个）`);
  for (const project of projects) out([cell(project.id), cell(project.name), cell(project.status)].join('\t'));
}

/** 按账号或姓名找用户：把「景勇」映射成 jingyong，建单指派时不用让终端用户自己去查。 */
async function cmdUsers(env, opts) {
  const wanted = String(opts.match ?? '').trim();
  if (!wanted) throw usage('node zentao.mjs users --match <账号或姓名关键词>');
  const users = rowsOf((await readAll(['user', 'list', '--fields', USER_FIELDS], env)).data);
  const needle = wanted.toLowerCase();
  const hits = users.filter((user) =>
    [user.account, user.realname].some((value) => String(value ?? '').toLowerCase().includes(needle))
  );
  out(`# 用户（匹配「${wanted}」，命中 ${hits.length} 个）`);
  for (const user of hits) {
    let status = '可用';
    if (String(user.deleted) === '1') status = '已删除';
    else if (String(user.locked ?? '') !== '') status = '已锁定';
    out([cell(user.account), cell(user.realname), status, cell(user.last)].join('\t'));
  }
  if (!hits.length) out('# 没找到：换账号或姓名的关键词再试');
}

// ---------------------------------------------------------------- 单据（列表与详情）

// 列表默认只打十行：再多的单据一次倒进上下文也是白搭，要更多让他显式加 --limit
const DEFAULT_LIST_LIMIT = 10;

// 缺陷列表投影：够判断「到哪了」的字段，正文不进表格。
// product 不进表格，但要参与归属校验（请求的是产品 X，回来的记录 product 字段不是 X 就不能算）
const BUG_LIST_FIELDS = 'id,title,status,assignedTo,severity,pri,product';
const FEEDBACK_LIST_FIELDS = 'id,title,status,assignedTo,product';
// 详情投影：正文 + 状态 + 负责人 + 处理人/处理时间/关闭/结论 + 流水
const BUG_DETAIL_FIELDS =
  'id,title,status,product,type,severity,pri,openedBuild,project,execution,story,openedBy,openedDate,assignedTo,resolvedBy,resolvedDate,resolvedBuild,resolution,closedBy,closedDate,activatedCount,steps,actions';
const FEEDBACK_DETAIL_FIELDS =
  'id,title,status,product,module,type,openedBy,openedDate,assignedTo,reviewedBy,reviewedDate,processedBy,processedDate,solution,closedReason,closedBy,closedDate,desc,actions';
// 问题列表与详情：问题挂项目（project），提出人字段是 owner，创建者字段是 createdBy
const ISSUE_LIST_FIELDS = 'id,project,title,status,assignedTo,type,severity,pri';
const ISSUE_DETAIL_FIELDS =
  'id,project,execution,title,status,type,severity,pri,assignedTo,owner,deadline,createdBy,createdDate,desc,actions';
const ISSUE_READBACK_FIELDS = 'id,project,title,type,severity,pri,assignedTo,owner,deadline,desc,createdBy,createdDate,actions';

// 负责人为空时写「未指派」：那是「没人接」，不是「字段缺失」
function assignee(value) {
  return value === undefined || value === null || value === '' ? '（未指派）' : cell(value);
}

/**
 * 图片引用的归一形态：只认 fileID。服务端会补 onload/setImageSize 等属性，
 * 属性差异不改变「引用的是哪张图」，不能因此判正文不一致。
 * 认不出 fileID 的 <img> 不算图片引用：剥标签时按普通标签处理（反馈单正文是纯文本，那里原样保留）。
 *
 * 同一个文件在正文里有四种写法，fileID 的位置各不相同，都要认得出（为什么会有这几种见 inlineImageSrc）：
 *   - /index.php?m=file&f=read&t=png&fileID=N   GET 风格的读取地址，fileID 在查询串里
 *   - /file-read-N.png?v=1                      PATH_INFO 风格的读取地址（详情接口给的展示形态，可带查询串）
 *   - {N.png} / {png.N}                         落库的占位形态（后者是经 API 保存时服务端改写出来的）
 *   - %7BN.png%7D                               占位形态被 HTMLPurifier 编码后的样子
 */
function canonicalImageRef(tag) {
  const text = String(tag);
  const byAttr = text.match(/\bfileID\s*=\s*["']?(\d+)/i);
  if (byAttr) return `<img fileID="${byAttr[1]}">`;
  const src = imageSrcOf(tag);
  const byReadLink = src.match(/\bfile-read-(\d+)\.\w+/i);
  if (byReadLink) return `<img fileID="${byReadLink[1]}">`;
  let decoded = src;
  try {
    decoded = decodeURIComponent(src);
  } catch {
    // 不是合法的百分号编码，按原文认
  }
  const placeholder = decoded.match(/^\{\s*(?:(\d+)\.\w+|\w+\.(\d+))\s*\}$/);
  if (placeholder) return `<img fileID="${placeholder[1] ?? placeholder[2]}">`;
  return '';
}

/** <img> 的 src 属性值：双引号或单引号包着的都行；没有 src 给空串。 */
function imageSrcOf(tag) {
  const match = String(tag).match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  return match ? (match[1] ?? match[2] ?? '') : '';
}

/**
 * 正文里能直接显示的图片读取地址：在服务端的读取地址末尾补一段查询串（?v=1 / &v=1）。
 *
 * 禅道 22.7（旗舰版 8.7）保存正文时，会把 src **精确等于**读取地址（PATH_INFO 站点是 /file-read-N.png）
 * 的 <img> 改写成 {N.png} 占位、展示时再展开成读取地址；但经 API 保存时 api.php 把 requestType 强制成 GET，
 * 改写出来的是 {png.N}（扩展名在前），展示端只认 {N.png}，图片就成了坏图。直接写占位形态也不行：
 * 会先被 HTMLPurifier 把花括号编成 %7BN.png%7D。带上查询串后两边的精确匹配都不命中，地址原样落库、原样展示，
 * 网页按 CSS 把大图缩到正文宽度（实测 1600px 的截图显示正常）。
 */
function inlineImageSrc(readUrl) {
  const base = String(readUrl || '').trim();
  if (!base || /[?&](?:amp;)?v=1(?:&|$)/.test(base)) return base;
  // 已被 HTMLPurifier 转义过（&amp;）的地址保持转义形态，别混用两种 &
  const amp = base.includes('&amp;') ? '&amp;' : '&';
  return `${base}${base.includes('?') ? amp : '?'}v=1`;
}

/**
 * 写回正文前给已有的图片读取地址补查询串，躲开服务端对精确读取地址的改写（原因见 inlineImageSrc）。
 * 详情接口把占位展开成了精确的读取地址，原样写回一次，原有的内嵌图片就全部变成坏图。
 * 只动 <img> 的 src，且只认两种读取地址（PATH_INFO 风格 /file-read-N.png 与 GET 风格
 * index.php?m=file&f=read&t=png&fileID=N，都允许带站点前缀），按原格式补查询串，不改成别的格式。
 */
function protectImageReadLinks(html) {
  const READ_LINK = /^(?:\S*\/)?(?:file-read-\d+\.\w+|index\.php\?m=file&(?:amp;)?f=read&(?:amp;)?(?:(?:t=\w+&(?:amp;)?fileID=\d+)|(?:fileID=\d+&(?:amp;)?t=\w+)))$/;
  return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const src = imageSrcOf(tag);
    if (!READ_LINK.test(src)) return tag;
    return tag.replace(/(\bsrc\s*=\s*)(["'])[^]*?\2/i, (_, head, quote) => `${head}${quote}${inlineImageSrc(src)}${quote}`);
  });
}

// 缺陷单的 steps 是结构化 HTML：剥掉标签、把实体与空白归一，正文才能与草稿逐字比。
// 只给缺陷单用——反馈单的 desc 是纯文本，正文里的 < 是普通字符，剥了就把内容改掉了。
// 图片引用是正文的一部分（图片引用指向图片附件）：剥标签时按 fileID 留一个归一标记，
// 这样「图片引用落在正文里」在投影、逐字比较与回读核对里都看得见。
function stripTags(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, (tag) => (/^<img\b/i.test(tag) ? canonicalImageRef(tag) : ''))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, index, arr) => line !== '' || (index > 0 && arr[index - 1] !== ''))
    .join('\n')
    .trim();
}

/**
 * 正文归一化：比较前统一实体与空白，服务端的排版差异（补 <p>、写 &nbsp;、改换行）不算内容差异。
 * 两种正文形态各归各的：缺陷单的 steps 是 HTML（先剥标签再归一空白）；
 * 反馈单的 desc 是纯文本（只归一换行与行尾空白，不剥标签）。
 */
function normalizeBody(text, kindName) {
  if (kindName === 'bug') return stripTags(text);
  return String(text ?? '')
    // 反馈正文里的图片引用只认 fileID：服务端会补 onload/setImageSize 等属性，
    // 属性差异不改变“引用的是哪张图”，不能因此判正文不一致。
    .replace(/<img\b[^>]*>/gi, (tag) => canonicalImageRef(tag) || tag)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------- 反馈详情：v2 被拒时回退 v1
//
// 禅道 8.7 的 GET /api.php/v2/feedbacks/{id} 对普通账号一律 403（issue #28），而同一账号
// token 的 v1 详情、v2 列表和 Web 页面都正常。官方 CLI 固定走 v2，所以只在 v2 明确返回
// 2006（HTTP 403）时回退 v1；超时、断连、404、5xx 都保持原错误，不拿回退掩盖别的问题。

/** v1 回退开关：默认开；服务端修好 v2 或 v1 下线后，用 ZENTAO_FEEDBACK_V1_FALLBACK=0 关掉。 */
function feedbackV1FallbackEnabled(env) {
  const raw = String(env.ZENTAO_FEEDBACK_V1_FALLBACK ?? '').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

/** v1 的账号字段是对象（openedBy / assignedTo 等），投影只认账号名。 */
function accountOf(value) {
  if (value && typeof value === 'object') return String(value.account ?? '');
  return value === undefined || value === null ? '' : String(value);
}

/**
 * v1 的反馈正文是 HTML（<p> / <br> / <span>），而反馈单的 desc 契约是纯文本。
 * 转成纯文本时保留段落边界（</p> → 空行）和 <img fileID="N"> 引用，回读才能逐字比。
 */
function feedbackTextFromV1(html) {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, (tag) => (/^<img\b/i.test(tag) ? canonicalImageRef(tag) : ''))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** v1 详情 → 现有投影/回读核对认得的形态（账号字段变字符串、正文变纯文本）。 */
function normalizeFeedbackV1(raw) {
  const record = raw && typeof raw === 'object' ? raw : {};
  return {
    ...record,
    openedBy: accountOf(record.openedBy),
    assignedTo: accountOf(record.assignedTo),
    reviewedBy: accountOf(record.reviewedBy),
    processedBy: accountOf(record.processedBy),
    closedBy: accountOf(record.closedBy),
    feedbackBy: accountOf(record.feedbackBy),
    desc: feedbackTextFromV1(record.desc),
  };
}

const DETAIL_LABELS = { bug: '缺陷', feedback: '反馈', issue: '项目问题' };

/**
 * 同一账号 token 直读一个详情接口：v1 回扁平记录，v2 回 {记录, actions}（归一成扁平）。只用于读，不用于写。
 */
async function fetchDetail(version, kindName, id, env) {
  const label = DETAIL_LABELS[kindName] ?? kindName;
  const site = String(env.ZENTAO_URL || '').replace(/\/+$/, '');
  const token = String(env.ZENTAO_TOKEN || '');
  if (!site || !token) throw new Error(`缺少禅道站点或令牌，无法直读 ${version} ${label}详情。`);
  let res;
  try {
    res = await fetch(`${site}/api.php/${version}/${kindName}s/${encodeURIComponent(id)}`, {
      headers: { Token: token },
      redirect: 'manual',
      signal: AbortSignal.timeout(V1_FEEDBACK_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`${version} ${label}详情请求失败：${err?.message || err}`);
  }
  if (res.status === 403) {
    const error = new Error(`${version} ${label}详情被拒绝（HTTP 403）。`);
    error.readDenied = true;
    throw error;
  }
  if (res.status === 404) throw new Error(`${version} ${label}详情不存在（HTTP 404）。`);
  if (!res.ok) throw new Error(`${version} ${label}详情请求失败（HTTP ${res.status}）。`);
  const body = await res.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new Error(`${version} ${label}详情响应看不懂。`);
  if (version !== 'v2') return body;
  return { ...(body[kindName] ?? body), actions: Array.isArray(body.actions) ? body.actions : [] };
}

/**
 * 读反馈详情：先走官方 CLI 的 v2；只有 v2 明确返回 2006（HTTP 403）时才回退 v1。
 * 两边都被拒绝时抛 readDenied，让建单/更新能把它和普通读失败区分开。
 */
async function readFeedbackWithFields(id, fields, env) {
  try {
    const { data } = await runCli(['feedback', 'get', String(id), '--fields', fields], env);
    return data && typeof data === 'object' ? data : {};
  } catch (err) {
    if (String(err?.cliCode) !== '2006' || !feedbackV1FallbackEnabled(env)) throw err;
    try {
      const record = normalizeFeedbackV1(await fetchDetail('v1', 'feedback', id, env));
      // 只在本进程内标记来源：写路径据此判断 CLI 的 update autoFill 是否还能读到 v2 详情
      Object.defineProperty(record, '__v1Fallback', { value: true, enumerable: false });
      return record;
    } catch (v1Err) {
      if (v1Err?.readDenied) {
        const error = new Error(`反馈 #${id} 的详情读取被拒（v2: E2006；v1: HTTP 403）。`);
        error.readDenied = true;
        throw error;
      }
      throw v1Err;
    }
  }
}

// ---------------------------------------------------------------- 附件清单：单据附件 + 正文 / 评论里的引用
//
// 评论里挂的图片只在流水里看得到（评论正文是 /file-read-N.png 形态的 <img>），单据的 files 列表里没有它们；
// 而官方 CLI 的 get 在这台实例上不返回 actions。所以附件清单另读一次详情：v2 同时带 files（单据附件）与 actions（评论），
// issue 的 v1 详情没有 actions，所以三种对象都先读 v2，只有 v2 明确拒绝（HTTP 403，如 8.7 的反馈详情）才回退 v1。
// 手里的记录已经是这个形态（带 files 与 actions，如反馈单走 v1 回退）时直接用，不再多请求一次。

/** HTML 里所有图片引用指向的文件编号（四种写法都认，见 canonicalImageRef）。 */
function imageRefIds(html) {
  const ids = new Set();
  String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const ref = canonicalImageRef(tag).match(/fileID="(\d+)"/);
    if (ref) ids.add(Number(ref[1]));
    return tag;
  });
  return ids;
}

/** 详情里的 files（v1 / v2 同形）：非空是以文件编号为键的对象，空的是数组（PHP 空数组转 JSON 的形态）。 */
function fileRows(files) {
  if (Array.isArray(files)) return files;
  return files && typeof files === 'object' ? Object.values(files) : [];
}

/** 手里的记录已经带 files 与 actions（反馈单走 v1 回退时就是）：附件清单不用再取一次。 */
function hasFullDetail(record) {
  return Boolean(record) && record.files !== undefined && Array.isArray(record.actions);
}

/** 附件清单的数据源：先 v2（三种对象都有 actions），v2 明确拒绝时才回退 v1（与 CLI 的反馈回退同一个判据）。 */
async function fetchDetailForAttachments(kindName, id, env) {
  try {
    return await fetchDetail('v2', kindName, id, env);
  } catch (err) {
    if (!err?.readDenied) throw err;
    return fetchDetail('v1', kindName, id, env);
  }
}

/**
 * 详情里的附件清单：单据附件（files，带标题 / 扩展名 / 大小 / 上传人）+ 正文与评论里引用到的图片。
 * 只被引用、附件列表里没有的（多半已删除，但文件往往还能取回）带 unlisted: true。
 */
function attachmentsOf(record) {
  const views = new Map();
  const viewOf = (id) => {
    if (!views.has(id)) {
      views.set(id, { fileId: id, title: '', extension: '', size: 0, addedBy: '', addedDate: '', inBody: false, inComment: false });
    }
    return views.get(id);
  };
  for (const file of fileRows(record?.files)) {
    const id = Number(file?.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    Object.assign(viewOf(id), {
      title: String(file.title ?? ''),
      extension: String(file.extension ?? ''),
      size: Number(file.size) || 0,
      addedBy: accountOf(file.addedBy),
      addedDate: String(file.addedDate ?? ''),
    });
  }
  for (const id of imageRefIds(record?.steps ?? record?.desc ?? '')) viewOf(id).inBody = true;
  for (const action of rowsOf(record?.actions)) {
    for (const id of imageRefIds(action?.comment)) viewOf(id).inComment = true;
  }
  return [...views.values()]
    .map((view) => (view.title || view.extension ? view : { ...view, unlisted: true }))
    .sort((a, b) => a.fileId - b.fileId);
}

/**
 * 详情输出里的 attachments 字段：取不到清单时给 null + attachmentsError。
 * 单据本体已经读到了，附件清单取不到不该把详情一起报失败。
 */
async function attachmentsField(kindName, id, record, env) {
  try {
    const source = hasFullDetail(record) ? record : await fetchDetailForAttachments(kindName, id, env);
    return { attachments: attachmentsOf(source) };
  } catch (err) {
    return { attachments: null, attachmentsError: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------- 反馈更新：直连 v2（绕开 CLI 的 autoFill）
//
// 官方 CLI 的 feedback update 在 PUT 前会先 GET v2 详情做 autoFill；8.7 上那次 GET 被 2006
// 拒绝，更新请求根本发不出去。详情读不到时，入口脚本改用同一账号 token 直连 v2 的
// PUT /feedbacks/{id}：请求体按 CLI 的 schema 白名单从当前记录拼齐，写前复核、只发一次写入、
// 写后回读这些护栏都还在。只有「详情是走 v1 回退读到的」时才启用，v2 正常时仍走官方 CLI。

/** 直连写开关：默认开；用 ZENTAO_FEEDBACK_DIRECT_UPDATE=0 关掉，回到「不发出更新」。 */
function feedbackDirectUpdateEnabled(env) {
  const raw = String(env.ZENTAO_FEEDBACK_DIRECT_UPDATE ?? '').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

/** 请求体只覆盖官方 CLI 的 update schema 里这几个字段；空值字段不发，免得把现有值抹掉。 */
function feedbackUpdatePayload(record, body) {
  const raw = record?.raw || {};
  const payload = {
    product: Number(raw.product ?? record?.product ?? 0),
    title: String(raw.title ?? record?.title ?? ''),
    desc: String(body ?? ''),
  };
  const module = Number(raw.module ?? 0);
  if (module > 0) payload.module = module;
  const type = String(raw.type ?? '').trim();
  if (type) payload.type = type;
  const feedbackBy = String(raw.feedbackBy ?? '').trim();
  if (feedbackBy) payload.feedbackBy = feedbackBy;
  const source = String(raw.source ?? '').trim();
  if (source) payload.source = source;
  return payload;
}

/** 从禅道的错误响应里取一句人话。 */
function serverMessage(text) {
  const raw = String(text || '').trim();
  if (!raw) return '服务端未给原因';
  try {
    const body = JSON.parse(raw);
    return String(body?.message || body?.error?.message || body?.error || raw).slice(0, 200);
  } catch {
    return raw.slice(0, 200);
  }
}

/**
 * 直连 v2 更新反馈：一次写入。
 * 错误分三类——权限拒绝（没写进去）、参数/业务失败（没写进去）、5xx 与断连（写没写不确定，要只读核实）。
 */
async function putFeedbackV2(id, payload, env) {
  const site = String(env.ZENTAO_URL || '').replace(/\/+$/, '');
  const token = String(env.ZENTAO_TOKEN || '');
  if (!site || !token) throw new Error('缺少禅道站点或令牌，无法直连更新反馈。');
  let res;
  try {
    res = await fetch(`${site}/api.php/v2/feedbacks/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Token: token, 'ZenTao-Action-Assistant': ASSISTANT },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(V1_FEEDBACK_TIMEOUT_MS),
    });
  } catch (err) {
    const error = new Error(`直连更新反馈请求失败：${err?.message || err}`);
    error.outcomeUnknown = true;
    throw error;
  }
  const text = await res.text().catch(() => '');
  if (res.status === 403) {
    const error = new Error('直连更新反馈被拒绝（HTTP 403）：当前账号没有更新反馈的权限。');
    error.writeDenied = true;
    throw error;
  }
  if (res.status === 404) throw new Error('直连更新反馈失败：记录不存在（HTTP 404）。');
  if (!res.ok) {
    const error = new Error(`直连更新反馈失败（HTTP ${res.status}）：${serverMessage(text)}`);
    // 5xx 可能是「写进去了但回执没回来」，按结果不确定处理：只读核实，不重放
    error.outcomeUnknown = res.status >= 500;
    throw error;
  }
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (body && body.status === 'fail') {
    throw new Error(`直连更新反馈被服务端拒绝：${serverMessage(text)}`);
  }
  return body;
}

/**
 * 直连 v2 的反馈追加（append）：写前复核已在调用方完成，这里只发一次写入，再回读核对。
 * 回读同样走 v1 回退（v2 详情读不到），所以照样能拿到「本次新增的编辑」流水。
 */
async function directFeedbackAppend({ kindName, id, current, bodyToWrite, env }) {
  const payload = feedbackUpdatePayload(current, bodyToWrite);
  try {
    await putFeedbackV2(id, payload, env);
  } catch (err) {
    if (err?.writeDenied) {
      reportUpdateWriteBlocked(kindName, id, `直连 v2 更新被拒绝（${err.message}）`);
      return;
    }
    if (err?.outcomeUnknown) {
      // 写没写进去不确定：只读核实，绝不重放
      await verifyUpdateByRead(kindName, id, env, bodyToWrite, current, `直连更新结果不确定（${err.message}）`);
      return;
    }
    throw err;
  }
  let after;
  try {
    after = await readUpdateRecordWithRetry(kindName, id, env);
  } catch (err) {
    if (err?.readDenied) {
      reportWriteReadbackDenied(kindName, id, '补充说明');
      return;
    }
    await verifyUpdateByRead(kindName, id, env, bodyToWrite, current, `按 #${id} 回读补充说明失败（${err.message}）`);
    return;
  }
  const mismatches = updateMismatches(bodyToWrite, current, after, kindName);
  if (mismatches.length) {
    reportWriteMismatch(kindName, '补充说明', id, mismatches);
    return;
  }
  out(
    JSON.stringify({
      ok: true,
      kind: kindName,
      id: Number(id),
      title: after.title,
      status: after.status,
      updated: true,
      verified: 'readback',
      writePath: 'direct-v2',
      newActions: newMatchingActions(after.actions, actionIds(current.actions), 'edited').map((action) => String(action.action)),
    }),
  );
}

function productIdOf(opts, cmd) {
  const wanted = String(opts.product ?? '').trim();
  if (!wanted) throw usage(`node zentao.mjs ${cmd} --product <产品ID>`);
  if (!/^\d+$/.test(wanted)) throw usage(`node zentao.mjs ${cmd} --product <产品ID>（产品 ID 是数字）`);
  return wanted;
}

function projectIdOf(opts, cmd) {
  const wanted = String(opts.project ?? '').trim();
  if (!wanted) throw usage(`node zentao.mjs ${cmd} --project <项目ID>`);
  if (!/^\d+$/.test(wanted)) throw usage(`node zentao.mjs ${cmd} --project <项目ID>（项目 ID 是数字）`);
  return wanted;
}

function recordIdOf(opts, cmd) {
  const wanted = String(opts.id ?? '').trim();
  if (!wanted) throw usage(`node zentao.mjs ${cmd} --id <单据ID>`);
  if (!/^\d+$/.test(wanted)) throw usage(`node zentao.mjs ${cmd} --id <单据ID>（单据 ID 是数字）`);
  return wanted;
}

function listLimitOf(opts) {
  const raw = opts.limit;
  if (raw === undefined) return DEFAULT_LIST_LIMIT;
  const limit = Number(raw);
  if (raw === true || !Number.isInteger(limit) || limit <= 0) throw usage('--limit 要给正整数');
  return limit;
}

// 客户端筛选：先用 --filter 按状态，再用 --search 只在标题里找关键词
function listFilterArgs(opts) {
  const args = [];
  const status = String(opts.status ?? '').trim();
  if (status) args.push('--filter', `status=${status}`);
  const match = String(opts.match ?? '').trim();
  if (match) args.push('--search', match, '--search-fields', 'title');
  return args;
}

/**
 * 服务端分页缺陷有两条 E2008 文案，恢复方式不同：
 * - 「分页未向前推进」：相邻页重复 / 页码被钳回，第 2 页起不可信，只能读第 1 页。
 * - 「未返回分页信息」：响应缺 pager（深翻页时偶发空响应也算这一条），单页请求仍能读；
 *   逐页读到短页为止，可以拿全量。
 * 先按错误码筛（别的 E2008 是普通服务端错误，不能当分页问题退回重读），再按文案分类。
 */
function pagingFailure(err) {
  if (String(err?.cliCode || '') !== '2008') return '';
  const message = String(err?.message || '');
  if (/未返回分页信息/.test(message)) return 'no-pager';
  if (/分页未向前推进/.test(message)) return 'stuck';
  return '';
}

// 逐页读全：服务端不返回分页信息时，--all 会整条失败；单页请求仍能读，按页读到短页为止。
// 页大小用 100：真实实例上 1907 条缺陷从 96 次请求降到 20 次，深翻页触发服务端偶发空响应的概率也跟着降。
const MANUAL_PAGE_SIZE = 100;
const MANUAL_PAGE_RETRIES = 2;
const MANUAL_PAGE_MAX = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scanByPages(args, env) {
  const rows = [];
  let fetched = 0;
  let total = null;
  let complete = false;
  let reason = '';
  let page = 1;
  for (; page <= MANUAL_PAGE_MAX; page++) {
    let payload = null;
    let lastError = null;
    for (let attempt = 0; attempt <= MANUAL_PAGE_RETRIES; attempt++) {
      try {
        payload = await runCli([...args, '--page', String(page), '--page-size', String(MANUAL_PAGE_SIZE)], env);
        break;
      } catch (err) {
        lastError = err;
        if (attempt < MANUAL_PAGE_RETRIES) await sleep(250);
      }
    }
    if (!payload) {
      // 第 1 页都读不到：列表本身不可读，如实失败，别拿空基线去建单
      if (page === 1) throw lastError;
      reason = `服务端未返回分页信息（逐页读取在第 ${page} 页中断）`;
      break;
    }
    const pageRows = rowsOf(payload.data);
    const pageFetched = Number(payload.meta?.fetched ?? pageRows.length);
    const pageSize = Number(payload.meta?.pageSize) || MANUAL_PAGE_SIZE;
    const rawTotal = payload.meta?.total;
    if (total === null && rawTotal !== null && rawTotal !== undefined && Number.isFinite(Number(rawTotal))) {
      total = Number(rawTotal);
    }
    rows.push(...pageRows);
    fetched += pageFetched;
    // CLI 对单页请求会给出 hasMore；没有 pager 时为 null，只能靠「短页」判断结束
    if (payload.meta?.hasMore === false || pageFetched < pageSize) {
      complete = true;
      break;
    }
    if (total !== null && fetched >= total) {
      complete = true;
      break;
    }
  }
  if (!complete && !reason) reason = `服务端未返回分页信息（逐页读取超过 ${MANUAL_PAGE_MAX} 页）`;
  return { payload: { data: rows, meta: { fetched, total: total ?? fetched } }, complete, reason };
}

/** 读列表的 --all：只对超时 / 断连 / 响应看不懂这类结果不确定的错误重试一次；业务错误直接抛出。 */
async function runAllWithRetry(args, env) {
  try {
    return await runCli([...args, '--all'], env);
  } catch (err) {
    if (pagingFailure(err) || !cliOutcomeUnknown(err)) throw err;
    await sleep(300);
    return runCli([...args, '--all'], env);
  }
}

/** 无归属过滤的列表（产品 / 项目 / 用户）：分页信息缺失时逐页读全；读不全就报错，不静默截断。 */
async function readAll(args, env) {
  try {
    return await runAllWithRetry(args, env);
  } catch (err) {
    if (pagingFailure(err) !== 'no-pager') throw err;
    const pages = await scanByPages(args, env);
    if (!pages.complete) throw new Error(`读取列表不完整：${pages.reason}`);
    return pages.payload;
  }
}

/**
 * 读一个列表命令的全量：--all 翻完所有页，返回
 * { rows, scanned, total, foreign, complete, reason }。
 * 服务端分页缺陷不整条失败：
 * - 分页不前进（第 2 页起不可信）→ 只读第 1 页，扫描算不完整；
 * - 未返回分页信息（单页仍可读）→ 逐页读全，读到短页为止。
 * 第 1 页不是全部时不能当成全部说出去。
 *
 * 回退取回的记录还要做归属校验：请求的是产品 / 项目 X，回来的记录归属字段不是 X，就不是它的记录。
 * 实测某台 max 8.2 实例上请求产品 29 的反馈列表会返回 product=1 的记录，照用会把别的产品的数据
 * 当成这个产品的（查重基线、覆盖范围全跟着错），所以这类记录一律丢弃并在输出里点名。
 */
// 真实 max 8.2 的反馈列表有个「第一次请求」缺陷（issue #25）：同一个令牌的第一次 feedbacks 请求
// 会忽略 productID、返回全局记录；第二次起才按产品过滤。先发一次 page 1 / page-size 1
// 的预热请求，把服务端的会话状态推过去，再让真正的 --all 读到正确结果。
// 预热失败不改变主流程：真正的请求会给出可读错误。
const warmedFeedbackProducts = new Set();

async function warmUpFeedbackList(productId, env) {
  const key = String(productId);
  if (warmedFeedbackProducts.has(key)) return;
  try {
    await runCli(['feedback', 'list', '--product-id', key, '--fields', 'id,product', '--page', '1', '--page-size', '1'], env);
    warmedFeedbackProducts.add(key);
  } catch {
    // 预热只是优化；后面的真实请求会暴露认证/网络/权限问题
  }
}

async function runListScan(args, scopeId, env, scopeKey = 'product') {
  const scanOf = (payload, complete, reason) => {
    const fetched = rowsOf(payload.data);
    const rows = [];
    const dropped = [];
    for (const row of fetched) (isScopeRecord(row, scopeId, scopeKey) ? rows : dropped).push(row);
    const total = Number(payload.meta?.total ?? fetched.length);
    return {
      rows,
      // 扫到 = 服务端给了多少条，减掉不属于这个产品 / 项目的
      scanned: Number(payload.meta?.fetched ?? fetched.length) - dropped.length,
      total,
      foreign: { count: dropped.length, values: [...new Set(dropped.map((row) => idOf(row[scopeKey])))] },
      complete,
      reason,
    };
  };
  if (args[0] === 'feedback' && args[1] === 'list') await warmUpFeedbackList(scopeId, env);
  try {
    return scanOf(await runAllWithRetry(args, env), true, '');
  } catch (err) {
    const mode = pagingFailure(err);
    if (!mode) throw err;
    if (mode === 'no-pager') {
      const pages = await scanByPages(args, env);
      return scanOf(pages.payload, pages.complete, pages.reason);
    }
    const first = await runCli([...args, '--page', '1'], env);
    return scanOf(first, false, '服务端分页未向前推进');
  }
}

// 记录没带归属字段时判不了归属（投影里没取到），只能照用；带了就必须与请求的对象一致
function isScopeRecord(row, scopeId, scopeKey = 'product') {
  const value = row?.[scopeKey];
  if (value === undefined || value === null || value === '') return true;
  return idOf(value) === String(scopeId);
}

// 覆盖范围的一句话：扫了多少条、扫全没有、有没有丢掉不属于这个对象的记录。
function scanCoverage(scan, containerId, { noun = '产品', key = 'product' } = {}) {
  const parts = [];
  if (scan.complete && !scan.foreign.count) {
    parts.push(`可见 ${scan.total} 条，已扫 ${scan.scanned} 条`);
  } else {
    parts.push(`扫到 ${scan.scanned} 条`);
    if (scan.total > scan.scanned + scan.foreign.count) parts.push(`服务端称共有 ${scan.total} 条`);
    if (!scan.complete) parts.push(scan.reason);
  }
  if (scan.foreign.count) {
    parts.push(
      `禅道返回的 ${scan.foreign.count} 条记录 ${key} 字段是 ${scan.foreign.values.join('/')}，不属于${noun} ${containerId}，已丢弃`
    );
  }
  if (!scan.complete) parts.push('覆盖不完整');
  return parts.join('，');
}

// 表头说清范围：「产品 101 可见 25 条，已扫 25 条，筛选后 15 条，只列前 10 条」
function printList(label, containerNoun, containerId, scan, rows, limit, scopeKey = 'product') {
  const parts = [scanCoverage(scan, containerId, { noun: containerNoun, key: scopeKey })];
  if (rows.length !== scan.scanned) parts.push(`筛选后 ${rows.length} 条`);
  const shown = rows.slice(0, limit);
  if (shown.length < rows.length) parts.push(`只列前 ${shown.length} 条`);
  out(`# ${label}（${containerNoun} ${containerId} ${parts.join('，')}）`);
  for (const row of shown) out(row.join('\t'));
}

// 一次拉全量（--all 翻完所有页，分页不前进时退回第 1 页）+ 字段投影（--fields）+ 客户端筛选
async function cmdBugs(env, opts) {
  const productId = productIdOf(opts, 'bugs');
  const limit = listLimitOf(opts);
  const scan = await runListScan(
    ['bug', 'list', '--scope', 'products', '--scope-id', productId, '--fields', BUG_LIST_FIELDS, ...listFilterArgs(opts)],
    productId,
    env
  );
  printList(
    '缺陷',
    '产品',
    productId,
    scan,
    scan.rows.map((bug) => [cell(bug.id), cell(bug.title), cell(bug.status), assignee(bug.assignedTo), `${cell(bug.severity)}/${cell(bug.pri)}`]),
    limit
  );
}

async function cmdFeedbacks(env, opts) {
  const productId = productIdOf(opts, 'feedbacks');
  const limit = listLimitOf(opts);
  const scan = await runListScan(
    ['feedback', 'list', '--product-id', productId, '--fields', FEEDBACK_LIST_FIELDS, ...listFilterArgs(opts)],
    productId,
    env
  );
  printList(
    '反馈',
    '产品',
    productId,
    scan,
    scan.rows.map((feedback) => [cell(feedback.id), cell(feedback.title), cell(feedback.status), assignee(feedback.assignedTo)]),
    limit
  );
}

// 项目问题列表：按项目取（问题只挂在项目下，没有产品维度）
async function cmdIssues(env, opts) {
  const projectId = projectIdOf(opts, 'issues');
  const limit = listLimitOf(opts);
  const scan = await runListScan(
    ['issue', 'project-issues', '--project-id', projectId, '--fields', ISSUE_LIST_FIELDS, ...listFilterArgs(opts)],
    projectId,
    env,
    'project'
  );
  printList(
    '项目问题',
    '项目',
    projectId,
    scan,
    scan.rows.map((issue) => [
      cell(issue.id),
      cell(issue.title),
      cell(issue.status),
      assignee(issue.assignedTo),
      cell(issue.type),
      `${cell(issue.severity)}/${cell(issue.pri)}`,
    ]),
    limit,
    'project'
  );
}

// 流水基线：--baseline-actions <动作ID,动作ID>。给了就只把基线之外的动作标成 new: true
function baselineOf(opts) {
  const raw = opts['baseline-actions'];
  if (raw === undefined) return null;
  const ids = String(raw === true ? '' : raw)
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (!ids.length || ids.some((id) => !/^\d+$/.test(id))) {
    throw usage('--baseline-actions 只认动作 ID，如 --baseline-actions 11,12');
  }
  return new Set(ids);
}

// 没给基线时没有 new 字段：分不出哪条是这次新增的，就不能凭空标
function actionViews(actions, baseline) {
  return rowsOf(actions).map((action) => {
    const view = {
      id: action.id,
      action: cell(action.action),
      actor: cell(action.actor),
      date: cell(action.date),
      comment: cell(action.comment),
    };
    if (baseline) view.new = !baseline.has(String(action.id));
    // 字段级差异：禅道把改动记在 history 里，字段名是 old / new
    view.changes = rowsOf(action.history).map((change) => ({
      field: cell(change.field),
      from: cell(change.old),
      to: cell(change.new),
    }));
    return view;
  });
}

// 详情打一行 JSON：事实（字段 + 流水）原样给出，推断留给文档里的三段式
async function cmdBug(env, opts) {
  const id = recordIdOf(opts, 'bug');
  const baseline = baselineOf(opts);
  const { data } = await runCli(['bug', 'get', id, '--fields', BUG_DETAIL_FIELDS], env);
  const bug = data && typeof data === 'object' ? data : {};
  const attachments = await attachmentsField('bug', id, bug, env);
  out(
    JSON.stringify({
      ok: true,
      kind: 'bug',
      id: bug.id ?? Number(id),
      product: bug.product ?? '',
      title: bug.title ?? '',
      status: bug.status ?? '',
      severity: bug.severity ?? '',
      pri: bug.pri ?? '',
      type: bug.type ?? '',
      openedBuild: bug.openedBuild ?? [],
      project: bug.project ?? 0,
      execution: bug.execution ?? 0,
      story: bug.story ?? 0,
      openedBy: bug.openedBy ?? '',
      openedDate: bug.openedDate ?? '',
      assignee: bug.assignedTo ?? '',
      processor: bug.resolvedBy ?? '',
      processedDate: bug.resolvedDate ?? '',
      resolvedBuild: bug.resolvedBuild ?? '',
      resolution: bug.resolution ?? '',
      closedBy: bug.closedBy ?? '',
      closedDate: bug.closedDate ?? '',
      activatedCount: bug.activatedCount ?? 0,
      body: stripTags(bug.steps),
      actions: actionViews(bug.actions, baseline),
      ...attachments,
    })
  );
}

async function cmdFeedback(env, opts) {
  const id = recordIdOf(opts, 'feedback');
  const baseline = baselineOf(opts);
  const feedback = await readFeedbackWithFields(id, FEEDBACK_DETAIL_FIELDS, env);
  const attachments = await attachmentsField('feedback', id, feedback, env);
  out(
    JSON.stringify({
      ok: true,
      kind: 'feedback',
      id: feedback.id ?? Number(id),
      product: feedback.product ?? '',
      module: feedback.module ?? 0,
      title: feedback.title ?? '',
      status: feedback.status ?? '',
      type: feedback.type ?? '',
      openedBy: feedback.openedBy ?? '',
      openedDate: feedback.openedDate ?? '',
      assignee: feedback.assignedTo ?? '',
      reviewer: feedback.reviewedBy ?? '',
      reviewedDate: feedback.reviewedDate ?? '',
      processor: feedback.processedBy ?? '',
      processedDate: feedback.processedDate ?? '',
      resolution: feedback.solution ?? '',
      closedReason: feedback.closedReason ?? '',
      closedBy: feedback.closedBy ?? '',
      closedDate: feedback.closedDate ?? '',
      body: normalizeBody(feedback.desc, 'feedback'),
      actions: actionViews(feedback.actions, baseline),
      ...attachments,
    })
  );
}

// 项目问题详情：一行 JSON（状态、负责人、提出人、类型、严重程度、优先级、计划解决日期、正文）
async function cmdIssue(env, opts) {
  const id = recordIdOf(opts, 'issue');
  const baseline = baselineOf(opts);
  const { data } = await runCli(['issue', 'get', id, '--fields', ISSUE_DETAIL_FIELDS], env);
  const issue = data && typeof data === 'object' ? data : {};
  const attachments = await attachmentsField('issue', id, issue, env);
  out(
    JSON.stringify({
      ok: true,
      kind: 'issue',
      id: issue.id ?? Number(id),
      project: issue.project ?? 0,
      execution: issue.execution ?? 0,
      title: issue.title ?? '',
      status: issue.status ?? '',
      type: issue.type ?? '',
      severity: issue.severity ?? '',
      pri: issue.pri ?? '',
      assignee: issue.assignedTo ?? '',
      owner: issue.owner ?? '',
      deadline: issue.deadline ?? '',
      createdBy: issue.createdBy ?? '',
      createdDate: issue.createdDate ?? '',
      body: stripTags(issue.desc),
      actions: actionViews(issue.actions, baseline),
      ...attachments,
    })
  );
}

// 子命令 → 处理函数 + 它认的选项。写错选项要报用法，不能悄悄按默认值跑
const COMMANDS = {
  products: { run: cmdProducts, options: [] },
  projects: { run: cmdProjects, options: ['product'] },
  users: { run: cmdUsers, options: ['match'] },
  bugs: { run: cmdBugs, options: ['product', 'status', 'match', 'limit'] },
  feedbacks: { run: cmdFeedbacks, options: ['product', 'status', 'match', 'limit'] },
  issues: { run: cmdIssues, options: ['project', 'match', 'limit'] },
  bug: { run: cmdBug, options: ['id', 'baseline-actions'] },
  feedback: { run: cmdFeedback, options: ['id', 'baseline-actions'] },
  issue: { run: cmdIssue, options: ['id', 'baseline-actions'] },
  qd: { run: cmdQd, options: ['product'] },
};

// ===== 写子命令 =====
// ----- 建单（缺陷单与反馈单共用一条流水线）-----

// 回读只取核对要用的字段：原始单据带几十个字段，进上下文没用
const BUG_READBACK_FIELDS = 'id,title,product,steps,severity,pri,openedBuild,assignedTo,status,openedBy,openedDate,actions';
const FEEDBACK_READBACK_FIELDS = 'id,title,product,type,desc,feedbackBy,openedBy,openedDate,status,actions';

// 来源与模块不填：禅道反馈单不要求这两项，填了只是多余信息
const FEEDBACK_DROPPED_FIELDS = ['source', 'module'];

// 官方错误码里「结果可能已经落到禅道、只是没拿到回执」的那几种：5001 超时、5003 取消、1002 地址不可达
const UNKNOWN_OUTCOME_CODES = new Set(['5001', '5003', '1002']);

/** 结果是否不确定：按官方错误码分辨（err.cliCode 由 cliFailure 从 CLI 的 JSON 里取），不抠中文。 */
function cliOutcomeUnknown(err) {
  if (UNKNOWN_OUTCOME_CODES.has(String(err?.cliCode || ''))) return true;
  // 兜底：CLI 没给错误码时只能看信息——子进程被超时杀掉、响应既不是成功封装也不是错误封装
  return /超时|响应看不懂/.test(String(err?.message || ''));
}

/**
 * 取载荷文件里的 JSON 对象；label 是单据名称，只用来把错误说成人话。
 * 载荷文件用完即删：调用方会把生效载荷写回同一个文件，并在结束时删掉它。
 */
function readPayloadObject(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`读不到载荷文件：${err?.message || err}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`载荷文件不是合法 JSON：放${label}的请求体本身，不要再套一层 payload`);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`载荷文件里要放一个 JSON 对象（${label}的请求体）`);
  }
  return payload;
}

/** 取缺陷单载荷：产品、标题、影响版本必填；严重程度与优先级要是数字（CLI 不认字符串）。 */
function takeBugPayload(file) {
  const payload = readPayloadObject(file, '缺陷单');
  const missing = [];
  if (!(Number(payload.productID) > 0)) missing.push('productID');
  if (!String(payload.title ?? '').trim()) missing.push('title');
  if (!Array.isArray(payload.openedBuild) || payload.openedBuild.length === 0) missing.push('openedBuild');
  if (missing.length) throw new Error(`载荷缺必填字段：${missing.join('、')}`);
  payload.productID = Number(payload.productID);
  // 禅道 CLI 校验 severity / pri 必须是有限数字，字符串会 E2009；这里先校正成数字
  for (const key of ['severity', 'pri']) {
    const value = payload[key];
    if (value === undefined || value === null || value === '') continue;
    if (!Number.isFinite(Number(value))) throw new Error(`载荷的 ${key} 要写数字（禅道 CLI 不接受字符串）`);
    payload[key] = Number(value);
  }
  return payload;
}

/**
 * 取反馈单载荷。account 是当前禅道账号——反馈者（feedbackBy）要显式写成它：
 * 禅道不自动记录反馈者字段，不显式写就永远是空的。
 */
function takeFeedbackPayload(file, account) {
  const payload = readPayloadObject(file, '反馈单');
  const missing = [];
  // 产品要整数形态：字符串形态会被服务端静默忽略（禅道的 --product 是 integer）
  const product = Number(payload.product);
  if (payload.product === undefined || payload.product === null || payload.product === '') {
    missing.push('product');
  } else if (!Number.isFinite(product) || product <= 0) {
    throw new Error('载荷的 product 要写数字（禅道要求整数形态，字符串会被服务端静默忽略）');
  }
  if (!String(payload.title ?? '').trim()) missing.push('title');
  if (!String(payload.desc ?? '').trim()) missing.push('desc');
  if (missing.length) throw new Error(`载荷缺必填字段：${missing.join('、')}`);

  payload.product = product;
  payload.title = String(payload.title);
  payload.desc = String(payload.desc);
  // 反馈单的正文是纯文本描述，不接受 HTML
  if (/<[a-zA-Z/!][^>]*>/.test(payload.desc)) {
    throw new Error('载荷的 desc 是纯文本描述，不要写 HTML 标签（禅道的反馈单正文就是纯文本）');
  }
  if (payload.type !== undefined && payload.type !== null) payload.type = String(payload.type);

  // 反馈者只能是当前禅道账号：反馈者就是提这条反馈的本人，填别人与交付结论矛盾
  const reporter = String(payload.feedbackBy ?? '').trim();
  if (reporter && reporter !== account) {
    throw new Error(`反馈者只能是当前禅道账号（${account}），不要在载荷里填别人的账号`);
  }
  payload.feedbackBy = account;

  for (const key of FEEDBACK_DROPPED_FIELDS) delete payload[key];
  return payload;
}

// 项目问题的类型枚举（官方 `issue create` 的定义，8 项）
const ISSUE_TYPES = ['design', 'code', 'performance', 'version', 'storyadd', 'storychanged', 'storyremoved', 'data'];

/**
 * 取项目问题载荷。account 是当前禅道账号——提出人（owner）要显式写成它：
 * 问题台账上「谁提的」不能空着。项目字段按官方 `issue create` 叫 objectID，也接受 project。
 */
function takeIssuePayload(file, account) {
  const payload = readPayloadObject(file, '项目问题');
  if (payload.project !== undefined && payload.objectID === undefined) payload.objectID = payload.project;
  delete payload.project;

  const missing = [];
  if (!(Number(payload.objectID) > 0)) missing.push('objectID');
  if (!String(payload.title ?? '').trim()) missing.push('title');
  if (!String(payload.type ?? '').trim()) missing.push('type');
  if (payload.severity === undefined || payload.severity === null || payload.severity === '') missing.push('severity');
  if (missing.length) throw new Error(`载荷缺必填字段：${missing.join('、')}`);

  payload.objectID = Number(payload.objectID);
  payload.type = String(payload.type).trim();
  if (!ISSUE_TYPES.includes(payload.type)) {
    throw new Error(`载荷的 type「${payload.type}」不合法：合法值是 ${ISSUE_TYPES.join(' / ')}`);
  }
  // 严重程度与优先级是 1-4 的整数；CLI 不认字符串
  for (const key of ['severity', 'pri']) {
    if (payload[key] === undefined || payload[key] === null || payload[key] === '') continue;
    const value = Number(payload[key]);
    if (!Number.isInteger(value) || value < 1 || value > 4) throw new Error(`载荷的 ${key} 要写 1-4 的整数`);
    payload[key] = value;
  }
  if (payload.pri === undefined) payload.pri = 3;
  // 来源固定 0（直接创建）；提出人固定为当前账号，不写别人
  payload.from = 0;
  if (payload.execution !== undefined && payload.execution !== null && payload.execution !== '') {
    const execution = Number(payload.execution);
    if (!Number.isInteger(execution) || execution <= 0) throw new Error('载荷的 execution 要写执行 ID（正整数）');
    payload.execution = execution;
  } else {
    delete payload.execution;
  }
  // 不指派：这个字段不写，由禅道按项目默认处理；用户点名才写
  if (payload.assignedTo === undefined || payload.assignedTo === null || payload.assignedTo === '') delete payload.assignedTo;
  if (payload.deadline === undefined || payload.deadline === null || payload.deadline === '') delete payload.deadline;
  payload.owner = account;
  return payload;
}

/** 本机偏好（默认负责人、默认产品）：只对本机生效，不进技能包。 */
function loadLocalPreferences(env) {
  const base = process.platform === 'win32'
    ? (env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : path.join(os.homedir(), '.config');
  const file = env.ZENTAO_PREFERENCES_FILE || path.join(base, 'rh-zentao', 'preferences.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/**
 * 缺陷单负责人的生效顺序（ADR-0016 + ADR-0018）：终端用户明说 > 本机默认 > 随包默认 > 代码兜底。
 *   - 载荷里已经有 assignedTo（终端用户指名，或明确说不指派）→ 照原样
 *   - 随包默认是 ""＝不指派：载荷显式带空串，挡住禅道侧按产品 QD 的默认指派
 *   - 代码兜底是 "qd"＝产品 QD：载荷不带这个字段，由禅道按产品的 QD 指派
 * 返回生效来源，交付时要说明负责人是怎么来的。
 */
function resolveBugAssignee(payload, env) {
  if (payload.assignedTo !== undefined && payload.assignedTo !== null) return 'user';
  const prefs = loadLocalPreferences(env);
  const cfg = loadPackageConfig(env);
  const hasLocal = typeof prefs.bugAssignee === 'string';
  const hasPackage = typeof cfg.bugAssignee === 'string';
  const configured = String(hasLocal ? prefs.bugAssignee : hasPackage ? cfg.bugAssignee : 'qd').trim();
  if (configured === 'qd') {
    delete payload.assignedTo;
    return 'qd';
  }
  payload.assignedTo = configured;
  return hasLocal ? 'local' : 'package';
}

function versionListOf(value) {
  const list = Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value];
  return list.map((item) => String(item).trim()).filter(Boolean);
}

/** 回读核对（缺陷单）：产品、标题、完整正文、影响版本、严重程度、优先级、负责人、本次新增的「创建」流水。 */
function bugMismatches(payload, bug) {
  const mismatches = [];
  if (Number(bug.product) !== Number(payload.productID)) mismatches.push('产品');
  if (String(bug.title ?? '').trim() !== String(payload.title).trim()) mismatches.push('标题');
  if (stripTags(bug.steps) !== stripTags(payload.steps)) mismatches.push('正文');
  if (versionListOf(bug.openedBuild).join('\n') !== versionListOf(payload.openedBuild).join('\n')) mismatches.push('影响版本');
  for (const [key, label] of [['severity', '严重程度'], ['pri', '优先级']]) {
    if (payload[key] === undefined) continue;
    if (String(bug[key] ?? '').trim() !== String(payload[key]).trim()) mismatches.push(label);
  }
  // 生效值是产品 QD 时负责人由禅道侧指派，拿不到预期值，只记录回读结果
  if (payload.assignedTo !== undefined && String(bug.assignedTo ?? '').trim() !== String(payload.assignedTo).trim()) {
    mismatches.push('负责人');
  }
  const actions = Array.isArray(bug.actions) ? bug.actions : null;
  if (actions) {
    if (!actions.some((action) => String(action?.action) === 'opened')) mismatches.push('操作流水里本次新增的「创建」');
  } else {
    // 真实 CLI 0.4.4 的 get 不映射 actions：创建者与创建时间就是可核对的身份证据
    if (!String(bug.openedBy ?? '').trim()) mismatches.push('创建者字段（openedBy）');
    if (!String(bug.openedDate ?? '').trim()) mismatches.push('创建时间（openedDate）');
  }
  return mismatches;
}

/**
 * 回读核对（反馈单）：产品、标题、完整正文、反馈者、创建者字段、本次新增的「创建」流水。
 * 提交人核对看创建者字段（openedBy）——这台实例的反馈单留痕主体是创建者，
 * 反馈者字段（feedbackBy）禅道不代填，回读为空时不据此判不一致。
 */
function feedbackMismatches(payload, feedback) {
  const mismatches = [];
  if (Number(feedback.product) !== Number(payload.product)) mismatches.push('产品');
  if (String(feedback.title ?? '').trim() !== String(payload.title).trim()) mismatches.push('标题');
  if (normalizeBody(feedback.desc, 'feedback') !== normalizeBody(payload.desc, 'feedback')) mismatches.push('正文');
  const reporter = String(feedback.feedbackBy ?? '').trim();
  if (reporter && reporter !== String(payload.feedbackBy).trim()) mismatches.push('反馈者');
  // 创建者字段：字段名必须与实例一致，取不到就如实报告，不猜哪个字段是提交人
  if (!String(feedback.openedBy ?? '').trim()) mismatches.push('创建者字段（openedBy）');
  const actions = Array.isArray(feedback.actions) ? feedback.actions : null;
  if (actions) {
    if (!actions.some((action) => String(action?.action) === 'opened')) mismatches.push('操作流水里本次新增的「创建」');
  } else if (!String(feedback.openedDate ?? '').trim()) {
    // 真实 CLI 0.4.4 的 get 不映射 actions：至少要有创建时间，不能只凭标题/正文认一条记录
    mismatches.push('创建时间（openedDate）');
  }
  return mismatches;
}

/**
 * 回读核对（项目问题）：项目、标题、类型、严重程度、描述、创建者（当前账号）。
 * 项目问题没有 openedBy，创建者字段是 createdBy；actions 存在时按「本次新增的创建」核对，
 * CLI 0.4.4 不返回 actions 时改用 createdBy + createdDate。
 */
function issueMismatches(payload, issue, account) {
  const mismatches = [];
  if (Number(issue.project) !== Number(payload.objectID)) mismatches.push('项目');
  if (String(issue.title ?? '').trim() !== String(payload.title).trim()) mismatches.push('标题');
  if (String(issue.type ?? '').trim() !== String(payload.type).trim()) mismatches.push('类型');
  if (String(issue.severity ?? '').trim() !== String(payload.severity).trim()) mismatches.push('严重程度');
  if (payload.desc !== undefined && normalizeBody(issue.desc, 'issue') !== normalizeBody(payload.desc, 'issue')) {
    mismatches.push('描述');
  }
  const creator = String(issue.createdBy ?? '').trim();
  if (!creator) mismatches.push('创建者字段（createdBy）');
  else if (account && creator !== account) mismatches.push('创建者');
  const actions = Array.isArray(issue.actions) ? issue.actions : null;
  if (actions) {
    if (!actions.some((action) => String(action?.action) === 'opened')) mismatches.push('操作流水里本次新增的「创建」');
  } else if (!String(issue.createdDate ?? '').trim()) {
    mismatches.push('创建时间（createdDate）');
  }
  return mismatches;
}

// 交付时要给完整直达链接；站点地址读不到就不给链接，也不编一个
function recordLink(env, path, id) {
  const site = String(env.ZENTAO_URL || '').replace(/\/+$/, '');
  return site ? `${site}/${path}-${id}.html` : null;
}

/** 建项目问题成功的交付要素：编号、所属项目、标题、类型、严重程度、状态、提出人、直达链接。 */
function emitIssue(issue, env, verified) {
  out(
    JSON.stringify({
      ok: true,
      kind: 'issue',
      id: Number(issue.id),
      project: issue.project ?? 0,
      title: issue.title ?? '',
      type: issue.type ?? '',
      severity: issue.severity ?? '',
      status: issue.status ?? '',
      owner: String(issue.owner ?? ''),
      createdBy: String(issue.createdBy ?? ''),
      url: recordLink(env, 'issue-view', issue.id),
      verified,
    }),
  );
}

/** 建缺陷单成功的交付要素：编号、标题、状态、负责人及其来源、提交人、直达链接。 */
function emitBug(bug, assigneeSource, env, verified) {
  out(
    JSON.stringify({
      ok: true,
      kind: 'bug',
      id: Number(bug.id),
      title: bug.title ?? '',
      status: bug.status ?? '',
      assignedTo: String(bug.assignedTo ?? ''),
      assigneeSource,
      openedBy: bug.openedBy ?? '',
      url: recordLink(env, 'bug-view', bug.id),
      verified,
    }),
  );
}

/** 建反馈单成功的交付要素：编号、标题、状态、反馈者、创建者（提交人）与直达链接。 */
function emitFeedback(feedback, account, env, verified) {
  const openedBy = String(feedback.openedBy ?? '');
  out(
    JSON.stringify({
      ok: true,
      kind: 'feedback',
      id: Number(feedback.id),
      title: feedback.title ?? '',
      status: feedback.status ?? '',
      product: feedback.product ?? '',
      type: feedback.type ?? '',
      // 反馈者与创建者如实转出：交付结论不能与禅道里的实际记录矛盾
      feedbackBy: String(feedback.feedbackBy ?? ''),
      openedBy,
      submitterField: 'openedBy',
      submitterIsCurrentAccount: openedBy === account,
      url: recordLink(env, 'feedback-view', feedback.id),
      verified,
    }),
  );
}

/**
 * 三种单据在**建单**上的差异全在这张表里，流水线（基线 → 只发一次 → 不确定先查 → 回读 → 核对 → 交付）
 * 只有一份，与更新路径的 UPDATE_KINDS 同一写法。
 * 归属容器：缺陷单与反馈单挂产品（product），项目问题挂项目（project）。
 */
const CREATE_KINDS = {
  bug: {
    noun: '缺陷',
    containerNoun: '产品',
    containerKey: 'product',
    usage: 'node zentao.mjs bug-create --payload-file <路径>（文件里放缺陷单的请求体）',
    prepare: () => ({}),
    takePayload: (file) => takeBugPayload(file),
    adjust: (payload, env) => ({ assigneeSource: resolveBugAssignee(payload, env) }),
    containerOf: (payload) => payload.productID,
    listArgs: (product) => ['bug', 'list', '--scope', 'products', '--scope-id', String(product), '--fields', 'id,product'],
    createArgs: (file) => ['bug', 'create', '--data', `@${file}`],
    recordOf: (created) => created.data?.bug ?? created.data,
    readArgs: (id) => ['bug', 'get', String(id), '--fields', BUG_READBACK_FIELDS],
    mismatches: (payload, record) => bugMismatches(payload, record),
    mismatchNotes: {
      '创建者字段（openedBy）': '（本实例的创建者字段名可能与 openedBy 不同，不要猜哪个字段是提交人）',
    },
    emit: (record, ctx, env, verified) => emitBug(record, ctx.assigneeSource, env, verified),
  },
  feedback: {
    noun: '反馈',
    containerNoun: '产品',
    containerKey: 'product',
    usage: 'node zentao.mjs feedback-create --payload-file <路径>（文件里放反馈单的请求体）',
    // 反馈者要显式记成本人账号：拿不到当前账号就谈不上「谁提的」
    prepare: (env) => ({ account: requireAccount(env) }),
    takePayload: (file, ctx) => takeFeedbackPayload(file, ctx.account),
    adjust: () => ({}),
    containerOf: (payload) => payload.product,
    listArgs: (product) => ['feedback', 'list', '--product-id', String(product), '--fields', 'id,product'],
    createArgs: (file) => ['feedback', 'create', '--data', `@${file}`],
    recordOf: (created) => created.data?.feedback ?? created.data,
    readArgs: (id) => ['feedback', 'get', String(id), '--fields', FEEDBACK_READBACK_FIELDS],
    // 反馈详情在 8.7 的 v2 接口上会被拒，读路径统一走带 v1 回退的 helper
    read: (id, env) => readFeedbackWithFields(id, FEEDBACK_READBACK_FIELDS, env),
    mismatches: (payload, record) => feedbackMismatches(payload, record),
    mismatchNotes: {
      '创建者字段（openedBy）': '（本实例的创建者字段名可能与 openedBy 不同，不要猜哪个字段是提交人）',
    },
    emit: (record, ctx, env, verified) => emitFeedback(record, ctx.account, env, verified),
  },
  issue: {
    noun: '项目问题',
    containerNoun: '项目',
    containerKey: 'project',
    usage: 'node zentao.mjs issue-create --payload-file <路径>（文件里放项目问题的请求体）',
    // 提出人要显式记成本人账号：问题台账上「谁提的」不能空着
    prepare: (env) => ({ account: requireAccount(env) }),
    takePayload: (file, ctx) => takeIssuePayload(file, ctx.account),
    adjust: () => ({}),
    containerOf: (payload) => payload.objectID,
    listArgs: (project) => ['issue', 'project-issues', '--project-id', String(project), '--fields', 'id,project'],
    createArgs: (file) => ['issue', 'create', '--data', `@${file}`],
    recordOf: (created) => created.data?.issue ?? created.data,
    readArgs: (id) => ['issue', 'get', String(id), '--fields', ISSUE_READBACK_FIELDS],
    mismatches: (payload, record, ctx) => issueMismatches(payload, record, ctx.account),
    mismatchNotes: {
      '创建者字段（createdBy）': '（本实例的项目问题创建者字段名可能与 createdBy 不同，不要猜哪个字段是提出人）',
    },
    emit: (record, ctx, env, verified) => emitIssue(record, env, verified),
  },
};

/** 建反馈单与项目问题都必须先有当前禅道账号：反馈者 / 提出人要显式记成本人账号。 */
function requireAccount(env) {
  const account = String(env.ZENTAO_ACCOUNT || '').trim();
  if (!account) {
    throw new Error('拿不到当前禅道账号：单据的反馈者 / 提出人要显式记成本人账号，请在本机凭据文件里写上 ZENTAO_ACCOUNT。');
  }
  return account;
}

/**
 * 某产品 / 项目下这类单据的编号：写入前拍的基线，也是结果不确定时找新记录的范围。
 * 扫不全时（服务端分页不前进，只读到第 1 页）一并交代：这种基线不能当完整依据。
 */
async function idsOf(kindName, container, env) {
  const kind = CREATE_KINDS[kindName];
  const scan = await runListScan(kind.listArgs(container), container, env, kind.containerKey);
  return { ...scan, ids: scan.rows.map((row) => Number(row.id)).filter((id) => Number.isFinite(id)) };
}

/** 按编号读一条单据（只取核对要用的字段）。 */
async function readRecord(kindName, id, env) {
  const kind = CREATE_KINDS[kindName];
  // 反馈单有 v1 回退，走自己的读函数；缺陷单 / 项目问题仍走 CLI
  if (typeof kind.read === 'function') return kind.read(id, env);
  const { data } = await runCli(kind.readArgs(id), env);
  return data && typeof data === 'object' ? data : {};
}

/** 建单后的回读：读接口偶发失败时重试一次；权限拒绝不重试，交给调用方报 readbackDenied。 */
async function readRecordWithRetry(kindName, id, env) {
  try {
    return await readRecord(kindName, id, env);
  } catch (err) {
    if (err?.readDenied) throw err;
    await sleep(300);
    return readRecord(kindName, id, env);
  }
}

/** 单据写进去了但回读对不上：不重建，把现状交回终端用户。 */
function reportCreateMismatches(kindName, id, mismatches) {
  const { noun, mismatchNotes = {} } = CREATE_KINDS[kindName];
  // 创建者字段名可能与实例不一致：取不到就如实报告，不猜哪个字段是提交人 / 提出人
  const note = mismatches.map((item) => mismatchNotes[item] || '').join('');
  const message = `回读核对没通过（${noun} #${id} 已经写入）：${mismatches.join('、')}与载荷不一致${note}。不要重建，先把单据现状告诉终端用户。`;
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, id, created: true, mismatches, message }));
  process.exitCode = 1;
}

/** 建单成功但详情读不到：编号已知，回读被权限拒绝；不重发，让人去禅道核对。 */
function reportCreateReadbackDenied(kindName, id) {
  const { noun } = CREATE_KINDS[kindName];
  const message = `${noun} #${id} 已经创建，但当前账号无权回读详情（v2 与 v1 都被拒绝），无法核对内容。不要重发；请到禅道核对这条单据。`;
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, id: Number(id), created: true, readbackDenied: true, message }));
  process.exitCode = 1;
}

/** 结果不确定：不重发，交回终端用户。 */
function reportCreateUncertain(kindName, message, extra = {}) {
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, uncertain: true, ...extra, message }));
  process.exitCode = 1;
}

/**
 * 结果不确定（超时 / 断连 / 读不懂响应）时，先查该产品 / 项目这类单据的列表，只认
 * 「查重基线之外 + 唯一 + 回读完全一致」的那条；认不准就报未确认。
 * 基线本身不完整（只读到第 1 页）时这条判据不成立：直接报未确认，不拿不完整的扫描当依据。
 * 创建回执 2008 时传 rethrowIfNoMatch：确认没有新记录就抛原错误，不把普通校验失败误报成未确认。
 */
async function confirmCreateByQuery(kindName, env, payload, ctx, baseline, why, { rethrowIfNoMatch = null } = {}) {
  const kind = CREATE_KINDS[kindName];
  const container = kind.containerOf(payload);
  if (!baseline.complete || baseline.foreign.count) {
    const coverage = baseline.complete
      ? `有 ${baseline.foreign.count} 条记录 ${kind.containerKey} 字段是 ${baseline.foreign.values.join('/')}、不属于${kind.containerNoun} ${container}，已丢弃`
      : `${baseline.reason}，只扫到 ${baseline.ids.length} 条`;
    reportCreateUncertain(
      kindName,
      `${why}；写入前的查重基线不完整（${coverage}），分不出哪条是本次新建：这条${kind.noun}是否新建未确认。不要重发。`,
      { id: null, candidates: [], baselineComplete: false },
    );
    return;
  }
  let scan;
  try {
    scan = await idsOf(kindName, container, env);
  } catch (err) {
    reportCreateUncertain(
      kindName,
      `${why}；重查${kind.containerNoun} ${container} 的${kind.noun}列表也失败（${err?.message || err}），这条${kind.noun}是否建成都未确认。不要重发。`,
    );
    return;
  }
  if (!scan.complete || scan.foreign.count) {
    const coverage = scan.complete
      ? `有 ${scan.foreign.count} 条记录不属于${kind.containerNoun} ${container}，已丢弃`
      : `${scan.reason}，只扫到 ${scan.ids.length} 条`;
    reportCreateUncertain(
      kindName,
      `${why}；重查的覆盖不完整（${coverage}），分不出哪条是本次新建：这条${kind.noun}是否新建未确认。不要重发。`,
      { id: null, candidates: [], baselineComplete: false },
    );
    return;
  }
  const known = new Set(baseline.ids);
  const fresh = scan.ids.filter((id) => !known.has(id));
  const matched = [];
  for (const id of fresh) {
    let record;
    try {
      record = await readRecordWithRetry(kindName, id, env);
    } catch {
      continue;
    }
    if (kind.mismatches(payload, record, ctx).length === 0) matched.push(record);
  }
  if (matched.length === 1) {
    kind.emit(matched[0], ctx, env, 'query');
    return;
  }
  if (matched.length > 1) {
    reportCreateUncertain(
      kindName,
      `${why}；重查后找到多条与载荷一致的记录，无法唯一确认是哪一条，先不要重发，把候选交回终端用户。`,
      { id: null, candidates: matched.map((record) => Number(record.id)) },
    );
    return;
  }
  // 调用方明确知道「没找到就按原错误失败」时（创建回执 2008），不再报未确认
  if (rethrowIfNoMatch) throw rethrowIfNoMatch;
  reportCreateUncertain(
    kindName,
    `${why}；重查${kind.containerNoun} ${container} 也没找到与载荷一致的新记录，这条${kind.noun}是否建成未确认。不要重发，先向终端用户核实。`,
    { id: null, candidates: [] },
  );
}

/**
 * 建单：载荷落文件 → 拍查重基线 → 只发一次创建 → 按返回编号回读核对 → 交付。
 * 三种单据的差异在 CREATE_KINDS 里，流水线只有这一份。
 *
 * 载荷文件由调用方给：读完会把生效载荷（负责人 / 反馈者 / 提出人）写回同一个文件交给 CLI，
 * 结束时删掉（正文不留在磁盘上）。
 */
async function cmdCreate(kindName, env, opts) {
  const kind = CREATE_KINDS[kindName];
  const file = String(opts['payload-file'] ?? '').trim();
  if (!file) throw usage(kind.usage);
  const ctx = { ...kind.prepare(env) };
  const payload = kind.takePayload(file, ctx);
  Object.assign(ctx, kind.adjust(payload, env));
  // 补上生效值的载荷写回同一个临时文件：交给 CLI 的永远是文件，正文不进命令行参数
  fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  const container = kind.containerOf(payload);

  try {
    // 写入前拍一次查重基线：结果不确定时，只有基线之外的编号才可能是本次新建的
    let baseline;
    try {
      baseline = await idsOf(kindName, container, env);
    } catch (err) {
      throw new Error(`读不到${kind.containerNoun} ${container} 的${kind.noun}列表，没敢建单（先确认${kind.containerNoun}与权限）：${err?.message || err}`);
    }

    let created;
    try {
      // 只发一次：禅道创建没有幂等键，重发就是两条记录
      created = await runCli(kind.createArgs(file), env);
    } catch (err) {
      if (cliOutcomeUnknown(err)) {
        await confirmCreateByQuery(kindName, env, payload, ctx, baseline, `创建请求结果不确定（${err.message}）`);
        return;
      }
      if (String(err?.cliCode || '') === '2008') {
        // 2008 是服务端错误：可能根本没写，也可能已落库但回执 / 后置动作报错。
        // 先按基线复查：找到匹配的新记录就按成功交付；确认没有才把原错误抛出，
        // 不把普通的校验失败误报成「是否新建未确认」。
        await confirmCreateByQuery(kindName, env, payload, ctx, baseline, `创建请求报错（${err.message}）`, {
          rethrowIfNoMatch: err,
        });
        return;
      }
      throw err;
    }

    const id = Number(kind.recordOf(created)?.id);
    if (!Number.isFinite(id) || id <= 0) {
      await confirmCreateByQuery(kindName, env, payload, ctx, baseline, `创建响应里没有可用的${kind.noun}编号`);
      return;
    }
    let record;
    try {
      record = await readRecordWithRetry(kindName, id, env);
    } catch (err) {
      // 编号已经拿到、只是详情被权限拒绝：不要走「结果不确定」的查询核实，直接报 readbackDenied
      if (err?.readDenied) {
        reportCreateReadbackDenied(kindName, id);
        return;
      }
      await confirmCreateByQuery(kindName, env, payload, ctx, baseline, `按返回的 #${id} 回读失败（${err.message}）`);
      return;
    }
    const mismatches = kind.mismatches(payload, record, ctx);
    if (mismatches.length) {
      reportCreateMismatches(kindName, id, mismatches);
      return;
    }
    kind.emit(record, ctx, env, 'readback');
  } finally {
    // 临时载荷文件用完删掉：正文不留在磁盘上
    fs.rmSync(file, { force: true });
  }
}

// 各票的子命令注册放在自己的分区里，免得同改 COMMANDS 字面量
Object.assign(COMMANDS, {
  'bug-create': { run: (env, opts) => cmdCreate('bug', env, opts), options: ['payload-file'] },
  'feedback-create': { run: (env, opts) => cmdCreate('feedback', env, opts), options: ['payload-file'] },
  'issue-create': { run: (env, opts) => cmdCreate('issue', env, opts), options: ['payload-file'] },
});
// ----- 更新、流转与批量编辑 -----

const BATCH_MAX_IDS = 20;

const BUG_TYPES = ['codeerror', 'config', 'install', 'security', 'performance', 'standard', 'automation', 'designdefect', 'others'];
const BUG_RESOLUTIONS = ['fixed', 'notrepro', 'bydesign', 'duplicate', 'external', 'postponed', 'willnotfix', 'tostory'];
const FEEDBACK_CLOSE_REASONS = ['commented', 'repeat', 'refuse'];
const FEEDBACK_UPDATE_TYPES = ['story', 'task', 'bug', 'todo', 'advice', 'issue', 'risk', 'opportunity'];

// 追加草稿的分隔行：草稿 = 原文 + 分隔行 + 标注 + 追加段落。
// 文档（references/workflow.md F4）给终端用户看的草稿与脚本拆草稿用的是同一条线。
const APPEND_SEPARATOR = /^[─—\-=]{3,}$/;

// 两种单据的正文载体与对应的禅道更新动作
const UPDATE_KINDS = {
  feedback: {
    label: '反馈单',
    bodyField: 'desc',
    cli: 'feedback',
    readFields: 'id,title,product,module,type,status,desc,actions',
  },
  bug: {
    label: '缺陷单',
    bodyField: 'steps',
    cli: 'bug',
    readFields: 'id,title,product,status,severity,pri,type,openedBuild,project,execution,story,assignedTo,steps,actions',
  },
};

function parseIntInRange(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value === 'boolean' || value === null || value === undefined || String(value).trim() === '') {
    throw new Error(`载荷的 ${field} 要写整数`);
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    const rangeText = max === Number.MAX_SAFE_INTEGER ? `≥ ${min} 的整数` : `${min} 到 ${max} 的整数`;
    throw new Error(`载荷的 ${field} 要写 ${rangeText}`);
  }
  return num;
}

function parseStringArrayField(value, field) {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : null;
  if (!rawList) throw new Error(`载荷的 ${field} 要写非空字符串数组`);
  const list = rawList.map((item) => String(item ?? '').trim()).filter(Boolean);
  if (!list.length) throw new Error(`载荷的 ${field} 不能为空`);
  return list;
}

function parseDateYYYYMMDD(value, field) {
  const text = String(value ?? '').trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`载荷的 ${field} 要写 YYYY-MM-DD 格式日期（如 2026-11-25）`);
  const y = Number(m[1]);
  const mon = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mon - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mon - 1 || dt.getUTCDate() !== d) {
    throw new Error(`载荷的 ${field} 不是有效日期：${text}`);
  }
  return text;
}

function parseConfirmClose(value) {
  if (value === true) return '1';
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === '1' || norm === 'yes' || norm === 'true') return value.trim();
  }
  throw new Error('载荷的 confirmClose 仅接受 true、"1"、"yes" 或 "true"');
}

function parseTargetSelection(opts, usageText) {
  const hasId = opts.id !== undefined;
  const hasIds = opts.ids !== undefined;
  if (hasId && hasIds) {
    throw usage(`${usageText}（--id 与 --ids 不能同时使用）`);
  }
  if (hasIds) {
    if (opts.ids === true || !String(opts.ids).trim()) throw usage(usageText);
    const seen = new Set();
    const ids = [];
    for (const part of String(opts.ids).split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!/^\d+$/.test(trimmed) || Number(trimmed) <= 0) {
        throw usage(`${usageText}（--ids 每个单据 ID 必须是正整数）`);
      }
      const num = Number(trimmed);
      if (!seen.has(num)) {
        seen.add(num);
        ids.push(num);
      }
    }
    if (!ids.length) throw usage(usageText);
    if (ids.length > BATCH_MAX_IDS) {
      throw new Error(`批量操作单批最多支持 ${BATCH_MAX_IDS} 条（当前 ${ids.length} 条），请分批执行`);
    }
    return { batch: true, ids };
  }
  if (hasId) {
    const wanted = String(opts.id ?? '').trim();
    if (opts.id === true || !wanted || !/^\d+$/.test(wanted) || Number(wanted) <= 0) {
      throw usage(`${usageText}（单据 ID 是正整数）`);
    }
    return { batch: false, ids: [Number(wanted)] };
  }
  throw usage(usageText);
}

/** 合并命令行选项与 --payload-file（两边同时给了同名字段且值不同就报冲突，防止静默覆盖）。 */
function mergeOptionsAndPayloadFile(opts, optToField, label) {
  const file = opts['payload-file'] === undefined
    ? ''
    : opts['payload-file'] === true
      ? (() => { throw usage('--payload-file 要给文件路径'); })()
      : String(opts['payload-file']).trim();
  const fromFile = file ? readPayloadObject(file, label) : {};
  const merged = { ...fromFile };
  for (const [optKey, fieldName] of Object.entries(optToField)) {
    if (opts[optKey] === undefined) continue;
    if (opts[optKey] === true) throw usage(`--${optKey} 需要传入值`);
    const cliVal = opts[optKey];
    if (Object.prototype.hasOwnProperty.call(fromFile, fieldName) && String(fromFile[fieldName]) !== String(cliVal)) {
      throw new Error(`参数冲突：命令行 --${optKey} 与载荷文件的 ${fieldName} 值不一致`);
    }
    merged[fieldName] = cliVal;
  }
  return { raw: merged, file };
}

function rejectUnknownKeys(raw, allowedKeys, label) {
  const allowed = new Set(allowedKeys);
  const unknown = Object.keys(raw).filter((k) => !allowed.has(k));
  if (unknown.length) {
    throw new Error(`${label}载荷包含不支持的字段：${unknown.join('、')}`);
  }
}

/**
 * 拆追加草稿：原文部分 + 追加部分（分隔行及其之后）。
 * 用 expectedBody（用户确认时看到的那份原文）定位分界：草稿的原文部分必须与它一致。
 */
function splitAppendDraft(draft, expectedBody, kindName) {
  const lines = String(draft).split('\n');
  const cuts = [];
  lines.forEach((line, index) => {
    if (APPEND_SEPARATOR.test(line.trim())) cuts.push(index);
  });
  if (!cuts.length) {
    return { error: '草稿里找不到分隔行：追加草稿要是「原文 + 分隔行 + 标注 + 追加段落」' };
  }
  for (const cut of cuts) {
    const original = lines.slice(0, cut).join('\n');
    if (normalizeBody(original, kindName) === normalizeBody(expectedBody, kindName)) {
      return { original, appended: lines.slice(cut).join('\n') };
    }
  }
  return { error: '草稿的原文部分与 expectedBody 对不上：expectedBody 要写用户确认时看到的那份原文' };
}

/**
 * 追加段落的标签：草稿里没写标签行时补一行「【<label>】」。
 * 载荷带 appendLabel（如「截图 1」）才补；不带就按草稿原样写入（补充说明流程不变）。
 */
function withAppendLabel(appended, label) {
  if (!label) return appended;
  const lines = String(appended).split('\n');
  const rest = lines.slice(1); // 第 1 行是分隔行
  const firstContent = rest.findIndex((line) => line.trim() !== '');
  if (firstContent === -1 || rest[firstContent].trim().startsWith('【')) return appended;
  rest.splice(firstContent, 0, `【${label}】`);
  return [lines[0], ...rest].join('\n');
}

/**
 * 取更新载荷：请求体 + expectedBody（用户确认时看到的那份原文，写前复核的基准）
 * + 可选的 appendLabel（追加段落的标签，如「截图 1」）。
 * 载荷文件用完即删：调用方会把生效载荷写回同一个文件，并在结束时删掉它。
 */
function takeAppendPayload(kindName, file) {
  const kind = UPDATE_KINDS[kindName];
  const payload = readPayloadObject(file, '更新请求体');
  const body = payload[kind.bodyField];
  if (typeof body !== 'string' || !body.trim()) {
    throw new Error(`载荷缺 ${kind.bodyField}：要写完整的更新正文（原文 + 分隔行 + 标注 + 追加段落）`);
  }
  if (typeof payload.expectedBody !== 'string') {
    throw new Error('载荷缺 expectedBody：写前复核要知道用户确认时看到的那份原文');
  }
  return {
    body,
    expectedBody: payload.expectedBody,
    title: payload.title,
    product: payload.product,
    appendLabel: appendLabelOf(payload.appendLabel),
  };
}

/** 追加段落的标签：没写就是空（按草稿原样写入）；写了就要是单行非空文本，不要自己带括号。 */
function appendLabelOf(value) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim().replace(/^【/, '').replace(/】$/, '').trim();
  if (!text) throw new Error('载荷的 appendLabel（追加段落的标签）不能是空串；不要这个字段就把它去掉');
  if (/\r|\n/.test(text)) throw new Error('载荷的 appendLabel 要写单行文本，如「截图 1」');
  return text;
}

/** 按编号读一条单据（读写校验共用投影）。 */
async function readRecordWithFields(cliName, id, fields, bodyField, env) {
  let record;
  if (cliName === 'feedback') {
    // 8.7 的 v2 反馈详情会被拒；统一走带 v1 回退的读函数（更新写前复核 / 写后回读也用它）
    record = await readFeedbackWithFields(id, fields, env);
  } else {
    const { data } = await runCli([cliName, 'get', String(id), '--fields', fields], env);
    record = data;
  }
  record = record && typeof record === 'object' ? record : {};
  return {
    raw: record,
    body: bodyField ? String(record[bodyField] ?? '') : '',
    title: String(record.title ?? ''),
    product: idOf(record.product),
    status: String(record.status ?? ''),
    // 这条记录是不是从 v1 回退读到的：feedback update 的 autoFill 仍走 v2，写前要据此拦下
    v1Fallback: Boolean(record.__v1Fallback),
    // 保留「字段不存在」与「字段是空数组」的区别：前者是真实 CLI 不返回 actions，后者是服务端明说没有流水
    actions: Array.isArray(record.actions) ? rowsOf(record.actions) : null,
  };
}

async function readUpdateRecord(kindName, id, env) {
  const kind = UPDATE_KINDS[kindName];
  return readRecordWithFields(kind.cli, id, kind.readFields, kind.bodyField, env);
}

/** 更新前后的回读：读接口偶发失败时重试一次；权限拒绝不重试，交给调用方报 readbackDenied。 */
async function readUpdateRecordWithRetry(kindName, id, env) {
  try {
    return await readUpdateRecord(kindName, id, env);
  } catch (err) {
    if (err?.readDenied) throw err;
    await sleep(300);
    return readUpdateRecord(kindName, id, env);
  }
}

/** 流水基线：写前复核读到的动作 ID。 */
function actionIds(actions) {
  return new Set(rowsOf(actions).map((action) => String(action.id)));
}

/** 本次新增的指定动作：基线之外且 action 命中的记录。历史上存在过不算证据。 */
function newMatchingActions(actions, baseline, allowedActionNames) {
  const allowed = new Set(Array.isArray(allowedActionNames) ? allowedActionNames : [allowedActionNames]);
  return rowsOf(actions).filter((action) => !baseline.has(String(action.id)) && allowed.has(String(action.action)));
}

/** 回读核对（追加模式）：完整预期正文归一化后逐字比较；有流水时再确认本次新增了「编辑」。 */
function updateMismatches(expectedBody, before, after, kindName) {
  const mismatches = [];
  if (normalizeBody(after.body, kindName) !== normalizeBody(expectedBody, kindName)) mismatches.push('正文');
  // 真实 CLI 0.4.4 的 get 不映射 actions；正文已经对上，就不拿一个取不到的字段判失败
  if (Array.isArray(after.actions) && !newMatchingActions(after.actions, actionIds(before.actions), 'edited').length) {
    mismatches.push('操作流水里本次新增的「编辑」');
  }
  return mismatches;
}

/** 写前复核发现单据被改过：停手，把当前原文（及标题）与可选重新合并后的草稿交回终端用户。 */
function reportUpdateConflict(kindName, id, changed, current, mergedDraft) {
  const kind = UPDATE_KINDS[kindName];
  const message =
    `这条${kind.label}在你确认期间被改过（${changed.join('、')}变了），我还没写入。` +
    (mergedDraft !== null
      ? '下面是它现在的原文和我重新合并后的草稿，确认后我再更新。'
      : '请向终端用户核对当前内容后再决定是否继续。');
  process.stderr.write(`错误：${message}\n`);
  const payload = {
    ok: false,
    kind: kindName,
    id: Number(id),
    conflict: true,
    changed,
    currentTitle: current.title,
    currentBody: current.body,
    currentBodyText: normalizeBody(current.body, kindName),
    message,
  };
  if (mergedDraft !== null) {
    payload.mergedDraft = mergedDraft;
    payload.mergedDraftText = normalizeBody(mergedDraft, kindName);
  }
  out(JSON.stringify(payload));
  process.exitCode = 1;
}

/** 单据写进去了但回读对不上：不重放更新，把现状交回终端用户。 */
function reportWriteMismatch(kindName, actionLabel, id, mismatches, extra = {}) {
  const kind = UPDATE_KINDS[kindName];
  const message = `回读核对没通过（${kind.label} #${id} ${actionLabel}已发出）：${mismatches.join('、')}与预期不一致。不要重放，先把单据现状告诉终端用户。`;
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, id: Number(id), updated: true, mismatches, ...extra, message }));
  process.exitCode = 1;
}

/** 结果不确定：只读核实过还是没核实成，都不重放。 */
function reportWriteUncertain(kindName, id, message, extra = {}) {
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, id: Number(id), uncertain: true, ...extra, message }));
  process.exitCode = 1;
}

/** 写请求没有发出：CLI 的 update 自动补全需要读 v2 详情，而 v2 详情被拒。 */
function reportUpdateWriteBlocked(kindName, id, reason) {
  const kind = UPDATE_KINDS[kindName];
  const message = `${kind.label} #${id} 的更新请求没有发出：${reason}。请到禅道网页端更新，或等 v2 详情接口修复后再试。`;
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, id: Number(id), writeBlocked: true, message }));
  process.exitCode = 1;
}

/** 写请求已经发出，但详情因权限读不到：是否生效未确认，不重放。 */
function reportWriteReadbackDenied(kindName, id, actionLabel) {
  const kind = UPDATE_KINDS[kindName];
  const message = `${kind.label} #${id} ${actionLabel}：请求已发出，但当前账号无权回读详情（v2 与 v1 都被拒绝），是否生效未确认。不要重放，请到禅道核对。`;
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: kindName, id: Number(id), uncertain: true, readbackDenied: true, message }));
  process.exitCode = 1;
}

function writeTempPayloadFile(data) {
  const tmpFile = path.join(os.tmpdir(), `rh-zentao-cli-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify(data), { mode: 0o600 });
  return tmpFile;
}

/** 执行一次底层 CLI 写动作（正文/备注全部走 @文件，不进 argv），并在内部清理临时文件。 */
async function invokeCliWithPayloadFile(cliArgsPrefix, cliPayload, callerFile, env) {
  if (callerFile) {
    fs.writeFileSync(callerFile, JSON.stringify(cliPayload), { mode: 0o600 });
    return runCli([...cliArgsPrefix, '--data', `@${callerFile}`], env);
  }
  const tmp = writeTempPayloadFile(cliPayload);
  try {
    return await runCli([...cliArgsPrefix, '--data', `@${tmp}`], env);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** 预览模式：只读逐条预检，不写入、不删文件。 */
async function runActionPreview(spec, ids, env, warnings = []) {
  const executable = [];
  const skipped = [];
  const failed = [];
  const allWarnings = [...warnings];
  for (const id of ids) {
    let before;
    try {
      before = await spec.readRecord(id, env);
    } catch (err) {
      failed.push({ id, reason: err?.message || String(err) });
      continue;
    }
    const check = spec.precheck(before, id);
    if (!check.ok) {
      skipped.push({ id, title: before.title, status: before.status, reason: check.reason });
      continue;
    }
    const item = { id, title: before.title, status: before.status };
    if (check.warning) item.warning = check.warning;
    executable.push(item);
  }
  out(
    JSON.stringify({
      ok: true,
      preview: true,
      kind: spec.kindName,
      action: spec.actionKey,
      total: ids.length,
      executable,
      skipped,
      failed,
      ...(allWarnings.length ? { warnings: allWarnings } : {}),
    }),
  );
}

/** 单条动作执行：预检 → 单次写入 → 回读核对（含超时后只读核实，绝不重放）。 */
async function runSingleAction(spec, id, env, callerFile, warnings = []) {
  const before = await spec.readRecord(id, env);
  const check = spec.precheck(before, id);
  if (!check.ok) {
    throw new Error(`${spec.noun} #${id} ${check.reason}`);
  }
  const itemWarnings = check.warning ? [...warnings, check.warning] : [...warnings];

  const casConflict = spec.checkCas ? spec.checkCas(before) : null;
  if (casConflict) {
    reportUpdateConflict(spec.kindName, id, casConflict.changed, before, null);
    return;
  }

  const cliPayload = spec.buildCliPayload(before);
  try {
    try {
      await invokeCliWithPayloadFile([spec.cli, spec.cliAction, String(id)], cliPayload, callerFile, env);
    } catch (err) {
      if (!cliOutcomeUnknown(err)) {
        const hint = spec.errorHint ? spec.errorHint(err, before) : '';
        if (hint) throw new Error(`${err.message}${hint}`);
        throw err;
      }
      let after;
      try {
        after = await spec.readRecord(id, env);
      } catch (readErr) {
        if (readErr?.readDenied) {
          reportWriteReadbackDenied(spec.kindName, id, spec.actionLabel);
          return;
        }
        reportWriteUncertain(
          spec.kindName,
          id,
          `请求结果不确定（${err.message}）；回读核实也失败（${readErr?.message || readErr}），${spec.actionLabel}是否生效未确认。不要重放。`,
          { action: spec.actionKey },
        );
        return;
      }
      const mismatches = spec.mismatches(before, after);
      if (!mismatches.length) {
        const newActs = newMatchingActions(after.actions, actionIds(before.actions), spec.expectedActions).map((a) => String(a.action));
        out(JSON.stringify(spec.formatSuccess(id, after, 'query', newActs, itemWarnings, env)));
        return;
      }
      reportWriteUncertain(
        spec.kindName,
        id,
        `请求结果不确定（${err.message}）；回读核实发现${mismatches.join('、')}与预期不一致，${spec.actionLabel}是否生效未确认。不要重放。`,
        { action: spec.actionKey, mismatches },
      );
      return;
    }

    let after;
    try {
      after = await spec.readRecord(id, env);
    } catch (readErr) {
      if (readErr?.readDenied) {
        reportWriteReadbackDenied(spec.kindName, id, spec.actionLabel);
        return;
      }
      throw readErr;
    }
    const mismatches = spec.mismatches(before, after);
    if (mismatches.length) {
      reportWriteMismatch(spec.kindName, spec.actionLabel, id, mismatches, { action: spec.actionKey });
      return;
    }
    const newActs = newMatchingActions(after.actions, actionIds(before.actions), spec.expectedActions).map((a) => String(a.action));
    out(JSON.stringify(spec.formatSuccess(id, after, 'readback', newActs, itemWarnings, env)));
  } finally {
    if (callerFile) fs.rmSync(callerFile, { force: true });
  }
}

/** 批量动作执行：先逐条预检过滤，再串行写入与回读，不自动重试，分三栏汇报。 */
async function runBatchAction(spec, ids, env, callerFile, failFast, warnings = []) {
  const executable = [];
  const skipped = [];
  const failed = [];
  const succeeded = [];

  try {
    for (const id of ids) {
      let before;
      try {
        before = await spec.readRecord(id, env);
      } catch (err) {
        failed.push({ id, stage: 'preflight', uncertain: false, reason: err?.message || String(err) });
        continue;
      }
      const check = spec.precheck(before, id);
      if (!check.ok) {
        skipped.push({ id, title: before.title, status: before.status, reason: check.reason });
        continue;
      }
      executable.push({ id, before, warning: check.warning });
    }

    for (let i = 0; i < executable.length; i++) {
      const { id, before, warning } = executable[i];
      const cliPayload = spec.buildCliPayload(before);
      let wroteOk = false;
      let uncertainErr = null;
      try {
        await invokeCliWithPayloadFile([spec.cli, spec.cliAction, String(id)], cliPayload, null, env);
        wroteOk = true;
      } catch (err) {
        if (cliOutcomeUnknown(err)) {
          uncertainErr = err;
        } else {
          const hint = spec.errorHint ? spec.errorHint(err, before) : '';
          failed.push({
            id,
            title: before.title,
            status: before.status,
            stage: 'write',
            uncertain: false,
            reason: `${err.message}${hint}`,
          });
        }
      }

      if (wroteOk || uncertainErr) {
        try {
          const after = await spec.readRecord(id, env);
          const mismatches = spec.mismatches(before, after);
          if (!mismatches.length) {
            const newActs = newMatchingActions(after.actions, actionIds(before.actions), spec.expectedActions).map((a) => String(a.action));
            const itemWarnings = warning ? [...warnings, warning] : [...warnings];
            const entry = {
              id,
              title: after.title,
              status: after.status,
              verified: uncertainErr ? 'query' : 'readback',
              newActions: newActs,
            };
            if (itemWarnings.length) entry.warnings = itemWarnings;
            succeeded.push(entry);
          } else {
            failed.push({
              id,
              title: before.title,
              status: after.status,
              stage: uncertainErr ? 'verify' : 'readback',
              updated: !uncertainErr,
              uncertain: !!uncertainErr,
              mismatches,
              reason: uncertainErr
                ? `请求结果不确定（${uncertainErr.message}），回读核实发现${mismatches.join('、')}与预期不一致`
                : `回读核对没通过：${mismatches.join('、')}与预期不一致`,
            });
          }
        } catch (readErr) {
          failed.push({
            id,
            title: before.title,
            status: before.status,
            stage: uncertainErr ? 'verify' : 'readback',
            updated: !uncertainErr,
            uncertain: true,
            reason: uncertainErr
              ? `请求结果不确定（${uncertainErr.message}），回读核实失败（${readErr?.message || readErr}）`
              : `写后回读失败（${readErr?.message || readErr}）`,
          });
        }
      }

      if (failFast && failed.length > 0 && failed[failed.length - 1].id === id) {
        for (const rest of executable.slice(i + 1)) {
          skipped.push({
            id: rest.id,
            title: rest.before.title,
            status: rest.before.status,
            reason: '因 --fail-fast 前序失败已跳过',
          });
        }
        break;
      }
    }
  } finally {
    if (callerFile) fs.rmSync(callerFile, { force: true });
  }

  const ok = failed.length === 0;
  const counts = { succeeded: succeeded.length, skipped: skipped.length, failed: failed.length };
  if (!ok) {
    const message = `批量${spec.actionLabel}存在失败（成功 ${counts.succeeded} / 跳过 ${counts.skipped} / 失败 ${counts.failed}），失败项未自动重试。`;
    process.stderr.write(`错误：${message}\n`);
    process.exitCode = 1;
  }
  out(
    JSON.stringify({
      ok,
      batch: true,
      kind: spec.kindName,
      action: spec.actionKey,
      total: ids.length,
      succeeded,
      skipped,
      failed,
      counts,
      ...(warnings.length ? { warnings } : {}),
    }),
  );
}

/** 调度单条、预览或批量动作。 */
async function dispatchAction(spec, target, env, callerFile, opts, warnings = []) {
  if (opts.preview) {
    await runActionPreview(spec, target.ids, env, warnings);
    return;
  }
  if (target.batch) {
    await runBatchAction(spec, target.ids, env, callerFile, !!opts['fail-fast'], warnings);
    return;
  }
  await runSingleAction(spec, target.ids[0], env, callerFile, warnings);
}

// ----- 生命周期流转子命令（bug-resolve / bug-close / bug-activate / feedback-close / feedback-activate） -----

const TRANSITION_SPECS = {
  'bug-resolve': {
    kindName: 'bug',
    noun: '缺陷',
    cli: 'bug',
    cliAction: 'resolve',
    actionKey: 'resolve',
    actionLabel: '解决缺陷',
    expectedActions: ['resolved'],
    readFields: 'id,title,product,status,assignedTo,resolvedBy,resolvedDate,resolvedBuild,resolution,actions',
    usage: 'node zentao.mjs bug-resolve --id <ID>|--ids <ID,...> --resolution <枚举> [--resolved-date YYYY-MM-DD] [--resolved-build <版本>] [--assigned-to <账号>] [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]',
    options: ['id', 'ids', 'resolution', 'resolved-date', 'resolved-build', 'assigned-to', 'comment', 'payload-file', 'fail-fast', 'preview'],
    optToField: {
      resolution: 'resolution',
      'resolved-date': 'resolvedDate',
      'resolved-build': 'resolvedBuild',
      'assigned-to': 'assignedTo',
      comment: 'comment',
    },
    validate(raw) {
      rejectUnknownKeys(raw, ['resolution', 'resolvedDate', 'resolvedBuild', 'assignedTo', 'comment'], '解决缺陷');
      const resolution = String(raw.resolution ?? '').trim();
      if (!resolution) throw new Error('载荷缺必填字段：resolution');
      if (!BUG_RESOLUTIONS.includes(resolution)) {
        throw new Error(`resolution 必须是以下之一：${BUG_RESOLUTIONS.join(' | ')}`);
      }
      const payload = { resolution };
      if (raw.resolvedDate !== undefined && raw.resolvedDate !== null && String(raw.resolvedDate).trim() !== '') {
        payload.resolvedDate = parseDateYYYYMMDD(raw.resolvedDate, 'resolvedDate');
      }
      if (raw.resolvedBuild !== undefined && raw.resolvedBuild !== null && String(raw.resolvedBuild).trim() !== '') {
        payload.resolvedBuild = String(raw.resolvedBuild).trim();
      }
      if (raw.assignedTo !== undefined && raw.assignedTo !== null) {
        if (typeof raw.assignedTo !== 'string') throw new Error('载荷的 assignedTo 要写字符串');
        payload.assignedTo = raw.assignedTo.trim();
      }
      if (raw.comment !== undefined && raw.comment !== null) {
        if (typeof raw.comment !== 'string') throw new Error('载荷的 comment 要写字符串');
        payload.comment = raw.comment;
      }
      const warnings = [];
      if (resolution === 'duplicate' && (!payload.comment || !/\d+/.test(payload.comment))) {
        warnings.push('resolution 为 duplicate 时请在 comment 中写明重复的缺陷单号（CLI 0.4.4 未暴露 duplicateBug 字段）');
      }
      return { payload, warnings };
    },
    precheck(before) {
      if (before.status === 'resolved') return { ok: false, reason: '当前已是 resolved 状态，无需重复解决' };
      if (before.status === 'closed') return { ok: false, reason: '当前已是 closed 状态，不能直接解决（如需重新处理请先激活）' };
      return { ok: true };
    },
    mismatches(payload, before, after) {
      const list = [];
      if (after.status !== 'resolved') list.push('状态（应为 resolved）');
      if (String(after.raw.resolution ?? '') !== payload.resolution) list.push('解决方案（resolution）');
      if (payload.resolvedDate && String(after.raw.resolvedDate ?? '').slice(0, 10) !== payload.resolvedDate) {
        list.push('解决日期（resolvedDate）');
      }
      if (payload.resolvedBuild !== undefined && String(after.raw.resolvedBuild ?? '').trim() !== payload.resolvedBuild) {
        list.push('解决版本（resolvedBuild）');
      }
      if (payload.assignedTo !== undefined && String(after.raw.assignedTo ?? '').trim() !== payload.assignedTo) {
        list.push('负责人（assignedTo）');
      }
      if (Array.isArray(after.actions) && !newMatchingActions(after.actions, actionIds(before.actions), 'resolved').length) {
        list.push('操作流水里本次新增的「resolved」');
      }
      return list;
    },
    extraResult(after) {
      return {
        assignedTo: String(after.raw.assignedTo ?? ''),
        resolution: String(after.raw.resolution ?? ''),
        resolvedDate: String(after.raw.resolvedDate ?? ''),
        resolvedBuild: String(after.raw.resolvedBuild ?? ''),
      };
    },
  },
  'bug-close': {
    kindName: 'bug',
    noun: '缺陷',
    cli: 'bug',
    cliAction: 'close',
    actionKey: 'close',
    actionLabel: '关闭缺陷',
    expectedActions: ['closed'],
    readFields: 'id,title,product,status,assignedTo,closedBy,closedDate,actions',
    usage: 'node zentao.mjs bug-close --id <ID>|--ids <ID,...> [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]',
    options: ['id', 'ids', 'comment', 'payload-file', 'fail-fast', 'preview'],
    optToField: { comment: 'comment' },
    validate(raw) {
      rejectUnknownKeys(raw, ['comment'], '关闭缺陷');
      const payload = {};
      if (raw.comment !== undefined && raw.comment !== null) {
        if (typeof raw.comment !== 'string') throw new Error('载荷的 comment 要写字符串');
        payload.comment = raw.comment;
      }
      return { payload, warnings: [] };
    },
    precheck(before) {
      if (before.status === 'closed') return { ok: false, reason: '当前已是 closed 状态，无需重复关闭' };
      if (before.status === 'active') {
        return { ok: true, warning: '当前为 active 状态，多数禅道工作流需先 bug-resolve 再关闭；若被服务端拒绝请先解决' };
      }
      return { ok: true };
    },
    mismatches(_payload, before, after) {
      const list = [];
      if (after.status !== 'closed') list.push('状态（应为 closed）');
      if (Array.isArray(after.actions) && !newMatchingActions(after.actions, actionIds(before.actions), 'closed').length) {
        list.push('操作流水里本次新增的「closed」');
      }
      return list;
    },
    errorHint(_err, before) {
      return before.status === 'active' ? '（若实例工作流要求先解决再关闭，请先执行 bug-resolve 再执行 bug-close）' : '';
    },
    extraResult(after) {
      return {
        closedBy: String(after.raw.closedBy ?? ''),
        closedDate: String(after.raw.closedDate ?? ''),
      };
    },
  },
  'bug-activate': {
    kindName: 'bug',
    noun: '缺陷',
    cli: 'bug',
    cliAction: 'activate',
    actionKey: 'activate',
    actionLabel: '激活缺陷',
    expectedActions: ['activated'],
    readFields: 'id,title,product,status,assignedTo,openedBuild,activatedCount,actions',
    usage: 'node zentao.mjs bug-activate --id <ID>|--ids <ID,...> [--opened-build <版本,...>] [--assigned-to <账号>] [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]',
    options: ['id', 'ids', 'opened-build', 'assigned-to', 'comment', 'payload-file', 'fail-fast', 'preview'],
    optToField: {
      'opened-build': 'openedBuild',
      'assigned-to': 'assignedTo',
      comment: 'comment',
    },
    validate(raw) {
      rejectUnknownKeys(raw, ['openedBuild', 'assignedTo', 'comment'], '激活缺陷');
      const payload = {};
      if (raw.openedBuild !== undefined && raw.openedBuild !== null && raw.openedBuild !== '') {
        payload.openedBuild = parseStringArrayField(raw.openedBuild, 'openedBuild');
      }
      if (raw.assignedTo !== undefined && raw.assignedTo !== null) {
        if (typeof raw.assignedTo !== 'string') throw new Error('载荷的 assignedTo 要写字符串');
        payload.assignedTo = raw.assignedTo.trim();
      }
      if (raw.comment !== undefined && raw.comment !== null) {
        if (typeof raw.comment !== 'string') throw new Error('载荷的 comment 要写字符串');
        payload.comment = raw.comment;
      }
      return { payload, warnings: [] };
    },
    precheck(before) {
      if (before.status === 'active') return { ok: false, reason: '当前已是 active 状态，无需重复激活' };
      if (before.status !== 'resolved' && before.status !== 'closed') {
        return { ok: false, reason: `当前状态为 ${before.status || '未知'}，只有 resolved 或 closed 状态的缺陷可以激活` };
      }
      return { ok: true };
    },
    mismatches(payload, before, after) {
      const list = [];
      if (after.status !== 'active') list.push('状态（应为 active）');
      if (payload.assignedTo !== undefined && String(after.raw.assignedTo ?? '').trim() !== payload.assignedTo) {
        list.push('负责人（assignedTo）');
      }
      if (
        payload.openedBuild !== undefined &&
        versionListOf(after.raw.openedBuild).join('\n') !== versionListOf(payload.openedBuild).join('\n')
      ) {
        list.push('影响版本（openedBuild）');
      }
      if (Array.isArray(after.actions) && !newMatchingActions(after.actions, actionIds(before.actions), 'activated').length) {
        list.push('操作流水里本次新增的「activated」');
      }
      return list;
    },
    extraResult(after) {
      return {
        assignedTo: String(after.raw.assignedTo ?? ''),
        openedBuild: after.raw.openedBuild ?? [],
      };
    },
  },
  'feedback-close': {
    kindName: 'feedback',
    noun: '反馈',
    cli: 'feedback',
    cliAction: 'close',
    actionKey: 'close',
    actionLabel: '关闭反馈',
    expectedActions: ['closed'],
    readFields: 'id,title,product,status,closedReason,closedBy,closedDate,actions',
    usage: 'node zentao.mjs feedback-close --id <ID>|--ids <ID,...> --closed-reason <commented|repeat|refuse> [--comment <备注>] [--confirm-close <1|yes|true>] [--payload-file <路径>] [--preview] [--fail-fast]',
    options: ['id', 'ids', 'closed-reason', 'comment', 'confirm-close', 'payload-file', 'fail-fast', 'preview'],
    optToField: {
      'closed-reason': 'closedReason',
      comment: 'comment',
      'confirm-close': 'confirmClose',
    },
    validate(raw) {
      rejectUnknownKeys(raw, ['closedReason', 'comment', 'confirmClose'], '关闭反馈');
      const closedReason = String(raw.closedReason ?? '').trim();
      if (!closedReason) throw new Error('载荷缺必填字段：closedReason');
      if (!FEEDBACK_CLOSE_REASONS.includes(closedReason)) {
        throw new Error(`closedReason 必须是以下之一：${FEEDBACK_CLOSE_REASONS.join(' | ')}`);
      }
      const payload = { closedReason };
      if (raw.comment !== undefined && raw.comment !== null) {
        if (typeof raw.comment !== 'string') throw new Error('载荷的 comment 要写字符串');
        payload.comment = raw.comment;
      }
      if (raw.confirmClose !== undefined && raw.confirmClose !== null && raw.confirmClose !== '') {
        payload.confirmClose = parseConfirmClose(raw.confirmClose);
      }
      return { payload, warnings: [] };
    },
    precheck(before) {
      if (before.status === 'closed') return { ok: false, reason: '当前已是 closed 状态，无需重复关闭' };
      return { ok: true };
    },
    mismatches(payload, before, after) {
      const list = [];
      if (after.status !== 'closed') list.push('状态（应为 closed）');
      const actualReason = String(after.raw.closedReason ?? '').trim();
      if (actualReason && actualReason !== payload.closedReason) {
        list.push('关闭原因（closedReason）');
      }
      if (Array.isArray(after.actions) && !newMatchingActions(after.actions, actionIds(before.actions), 'closed').length) {
        list.push('操作流水里本次新增的「closed」');
      }
      return list;
    },
    extraResult(after) {
      return {
        closedReason: String(after.raw.closedReason ?? ''),
        closedBy: String(after.raw.closedBy ?? ''),
        closedDate: String(after.raw.closedDate ?? ''),
      };
    },
  },
  'feedback-activate': {
    kindName: 'feedback',
    noun: '反馈',
    cli: 'feedback',
    cliAction: 'activate',
    actionKey: 'activate',
    actionLabel: '激活反馈',
    expectedActions: ['activated'],
    readFields: 'id,title,product,status,assignedTo,activatedBy,activatedDate,actions',
    usage: 'node zentao.mjs feedback-activate --id <ID>|--ids <ID,...> [--assigned-to <账号>] [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]',
    options: ['id', 'ids', 'assigned-to', 'comment', 'payload-file', 'fail-fast', 'preview'],
    optToField: {
      'assigned-to': 'assignedTo',
      comment: 'comment',
    },
    validate(raw) {
      rejectUnknownKeys(raw, ['assignedTo', 'comment'], '激活反馈');
      const payload = {};
      if (raw.assignedTo !== undefined && raw.assignedTo !== null) {
        if (typeof raw.assignedTo !== 'string') throw new Error('载荷的 assignedTo 要写字符串');
        payload.assignedTo = raw.assignedTo.trim();
      }
      if (raw.comment !== undefined && raw.comment !== null) {
        if (typeof raw.comment !== 'string') throw new Error('载荷的 comment 要写字符串');
        payload.comment = raw.comment;
      }
      return { payload, warnings: [] };
    },
    precheck(before) {
      if (['active', 'wait', 'doing', 'review'].includes(before.status)) {
        return { ok: false, reason: `当前状态为 ${before.status}（未关闭），无需激活` };
      }
      return { ok: true };
    },
    mismatches(payload, before, after) {
      const list = [];
      if (!after.status || after.status === 'closed') list.push('状态（激活后不能仍为 closed）');
      if (payload.assignedTo !== undefined && String(after.raw.assignedTo ?? '').trim() !== payload.assignedTo) {
        list.push('负责人（assignedTo）');
      }
      if (Array.isArray(after.actions) && !newMatchingActions(after.actions, actionIds(before.actions), 'activated').length) {
        list.push('操作流水里本次新增的「activated」');
      }
      return list;
    },
    extraResult(after) {
      return {
        assignedTo: String(after.raw.assignedTo ?? ''),
      };
    },
  },
};

async function cmdTransition(cmdName, env, opts) {
  const def = TRANSITION_SPECS[cmdName];
  const target = parseTargetSelection(opts, def.usage);
  const { raw, file } = mergeOptionsAndPayloadFile(opts, def.optToField, def.actionLabel);
  const { payload, warnings } = def.validate(raw);
  const linkPath = def.kindName === 'bug' ? 'bug-view' : 'feedback-view';
  const spec = {
    kindName: def.kindName,
    noun: def.noun,
    cli: def.cli,
    cliAction: def.cliAction,
    actionKey: def.actionKey,
    actionLabel: def.actionLabel,
    expectedActions: def.expectedActions,
    readRecord: (id, e) => readRecordWithFields(def.cli, id, def.readFields, '', e),
    precheck: def.precheck,
    buildCliPayload: () => payload,
    mismatches: (before, after) => def.mismatches(payload, before, after),
    errorHint: def.errorHint,
    formatSuccess: (id, after, verified, newActions, itemWarnings, e) => ({
      ok: true,
      kind: def.kindName,
      action: def.actionKey,
      id: Number(id),
      title: after.title,
      status: after.status,
      ...def.extraResult(after),
      url: recordLink(e, linkPath, id),
      verified,
      newActions,
      ...(itemWarnings.length ? { warnings: itemWarnings } : {}),
    }),
  };
  await dispatchAction(spec, target, env, file, opts, warnings);
}

for (const [cmdName, def] of Object.entries(TRANSITION_SPECS)) {
  COMMANDS[cmdName] = {
    run: (env, opts) => cmdTransition(cmdName, env, opts),
    options: def.options,
  };
}

// ----- 更新子命令（追加模式 append 与字段/正文编辑模式 edit） -----

const BUG_EDIT_OPT_TO_FIELD = {
  'assigned-to': 'assignedTo',
  pri: 'pri',
  severity: 'severity',
  type: 'type',
  project: 'project',
  execution: 'execution',
  story: 'story',
  'opened-build': 'openedBuild',
};

const FEEDBACK_EDIT_OPT_TO_FIELD = {
  product: 'product',
  module: 'module',
  type: 'type',
};

const BUG_EDIT_ALLOWED = [
  'mode', 'title', 'severity', 'pri', 'type', 'openedBuild', 'steps', 'project', 'execution', 'story', 'assignedTo',
  'expectedTitle', 'expectedBody',
];

const FEEDBACK_EDIT_ALLOWED = [
  'mode', 'product', 'module', 'title', 'type', 'desc', 'expectedTitle', 'expectedBody',
];

function validateEditPatch(kindName, raw, batch) {
  if (kindName === 'feedback' && Object.prototype.hasOwnProperty.call(raw, 'assignedTo')) {
    throw new Error('feedback-update 不支持修改 assignedTo；如需指派请使用 feedback-activate --assigned-to');
  }
  const allowed = kindName === 'bug' ? BUG_EDIT_ALLOWED : FEEDBACK_EDIT_ALLOWED;
  rejectUnknownKeys(raw, allowed, kindName === 'bug' ? '编辑缺陷' : '编辑反馈');

  const bodyField = UPDATE_KINDS[kindName].bodyField;
  if (batch && (raw.title !== undefined || raw[bodyField] !== undefined || raw.expectedTitle !== undefined || raw.expectedBody !== undefined)) {
    throw new Error('批量更新仅支持非正文统一字段编辑，不允许批量修改标题或正文');
  }

  const patch = {};
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string' || !raw.title.trim()) throw new Error('载荷的 title 要写非空字符串');
    if (typeof raw.expectedTitle !== 'string') {
      throw new Error('修改标题时载荷必须带 expectedTitle（用户确认时看到的原标题，用于写前并发复核）');
    }
    patch.title = raw.title.trim();
  }
  if (raw[bodyField] !== undefined) {
    if (typeof raw[bodyField] !== 'string' || !raw[bodyField].trim()) {
      throw new Error(`载荷的 ${bodyField} 要写非空字符串`);
    }
    if (kindName === 'feedback' && /<[a-zA-Z/!][^>]*>/.test(raw[bodyField])) {
      throw new Error('载荷的 desc 是纯文本描述，不要写 HTML 标签（禅道的反馈单正文就是纯文本）');
    }
    if (typeof raw.expectedBody !== 'string') {
      throw new Error(`修改正文时载荷必须带 expectedBody（用户确认时看到的原正文，用于写前并发复核）`);
    }
    patch[bodyField] = raw[bodyField];
  }

  if (kindName === 'bug') {
    if (raw.severity !== undefined) patch.severity = parseIntInRange(raw.severity, 'severity', 1, 4);
    if (raw.pri !== undefined) patch.pri = parseIntInRange(raw.pri, 'pri', 1, 4);
    if (raw.type !== undefined) {
      const t = String(raw.type).trim();
      if (!BUG_TYPES.includes(t)) throw new Error(`bug type 必须是以下之一：${BUG_TYPES.join(' | ')}`);
      patch.type = t;
    }
    if (raw.openedBuild !== undefined) patch.openedBuild = parseStringArrayField(raw.openedBuild, 'openedBuild');
    for (const intKey of ['project', 'execution', 'story']) {
      if (raw[intKey] !== undefined) patch[intKey] = parseIntInRange(raw[intKey], intKey, 0);
    }
    if (raw.assignedTo !== undefined) {
      if (typeof raw.assignedTo !== 'string') throw new Error('载荷的 assignedTo 要写字符串（取消指派传空串 ""）');
      patch.assignedTo = raw.assignedTo.trim();
    }
  } else {
    if (raw.product !== undefined) patch.product = parseIntInRange(raw.product, 'product', 1);
    if (raw.module !== undefined) patch.module = parseIntInRange(raw.module, 'module', 0);
    if (raw.type !== undefined) {
      const t = String(raw.type).trim();
      if (!FEEDBACK_UPDATE_TYPES.includes(t)) {
        throw new Error(`feedback type 必须是以下之一：${FEEDBACK_UPDATE_TYPES.join(' | ')}`);
      }
      patch.type = t;
    }
  }

  if (!Object.keys(patch).length) {
    throw new Error('载荷里没有可更新的字段');
  }
  return {
    patch,
    expectedTitle: raw.expectedTitle,
    expectedBody: raw.expectedBody,
  };
}

function editMismatches(kindName, patch, before, after) {
  const list = [];
  const bodyField = UPDATE_KINDS[kindName].bodyField;
  if (patch.title !== undefined) {
    if (String(after.title ?? '').trim() !== patch.title) list.push('标题');
  } else if (String(after.title ?? '').trim() !== String(before.title ?? '').trim()) {
    list.push('标题（未请求修改但发生意外变动）');
  }
  if (patch[bodyField] !== undefined) {
    if (normalizeBody(after.body, kindName) !== normalizeBody(patch[bodyField], kindName)) list.push('正文');
  } else if (normalizeBody(after.body, kindName) !== normalizeBody(before.body, kindName)) {
    list.push('正文（未请求修改但发生意外变动）');
  }
  if (patch.assignedTo !== undefined && String(after.raw.assignedTo ?? '').trim() !== patch.assignedTo) {
    list.push('负责人（assignedTo）');
  }
  if (patch.openedBuild !== undefined && versionListOf(after.raw.openedBuild).join('\n') !== versionListOf(patch.openedBuild).join('\n')) {
    list.push('影响版本（openedBuild）');
  }
  if (patch.type !== undefined && String(after.raw.type ?? '') !== patch.type) list.push('类型（type）');
  for (const [key, label] of [
    ['severity', '严重程度'], ['pri', '优先级'], ['project', '所属项目'],
    ['execution', '所属执行'], ['story', '相关需求'], ['product', '所属产品'], ['module', '所属模块'],
  ]) {
    if (patch[key] === undefined) continue;
    const actual = key === 'product' || key === 'project' ? idOf(after.raw[key]) : after.raw[key];
    if (Number(actual || 0) !== Number(patch[key])) list.push(label);
  }
  if (Array.isArray(after.actions)) {
    const allowed = patch.assignedTo !== undefined && kindName === 'bug' ? ['edited', 'assigned'] : ['edited'];
    if (!newMatchingActions(after.actions, actionIds(before.actions), allowed).length) {
      list.push('操作流水里本次新增的「编辑」');
    }
  }
  return list;
}

function resolveUpdateMode(kindName, opts, file, raw, batch) {
  const optMode = opts.mode === undefined ? '' : opts.mode === true ? (() => { throw usage('--mode 要传 append 或 edit'); })() : String(opts.mode).trim();
  const fileMode = raw.mode === undefined ? '' : String(raw.mode).trim();
  for (const m of [optMode, fileMode].filter(Boolean)) {
    if (m !== 'append' && m !== 'edit') throw new Error(`更新模式 mode 只能是 append 或 edit（收到「${m}」）`);
  }
  if (optMode && fileMode && optMode !== fileMode) {
    throw new Error(`参数冲突：--mode ${optMode} 与载荷文件的 mode=${fileMode} 不一致`);
  }
  const explicit = optMode || fileMode;
  if (batch) {
    if (explicit === 'append') throw new Error('批量更新仅支持非正文统一字段编辑（edit 模式），不支持追加或改写正文');
    return 'edit';
  }
  if (explicit) return explicit;
  const optToField = kindName === 'bug' ? BUG_EDIT_OPT_TO_FIELD : FEEDBACK_EDIT_OPT_TO_FIELD;
  const hasInlineField = Object.keys(optToField).some((k) => opts[k] !== undefined);
  if (!file && !hasInlineField) {
    throw usage(`node zentao.mjs ${kindName}-update --id <单据ID>|--ids <ID,...> [--mode <append|edit>] [--payload-file <路径>]`);
  }
  if (!file) return 'edit';
  const bodyField = UPDATE_KINDS[kindName].bodyField;
  return Object.prototype.hasOwnProperty.call(raw, bodyField) ? 'append' : 'edit';
}

/** 结果不确定（超时 / 断连 / 读不懂响应）时只读核实：正文与预期一致、且本次新增了「编辑」才算生效，绝不重放。 */
async function verifyUpdateByRead(kindName, id, env, bodyToWrite, before, why) {
  let after;
  try {
    after = await readUpdateRecordWithRetry(kindName, id, env);
  } catch (err) {
    if (err?.readDenied) {
      reportWriteReadbackDenied(kindName, id, '补充说明');
      return;
    }
    reportWriteUncertain(
      kindName,
      id,
      `${why}；回读核实也失败（${err?.message || err}），这次补充说明是否写进去未确认。不要重放更新。`,
    );
    return;
  }
  const mismatches = updateMismatches(bodyToWrite, before, after, kindName);
  if (!mismatches.length) {
    out(
      JSON.stringify({
        ok: true,
        kind: kindName,
        id: Number(id),
        title: after.title,
        status: after.status,
        updated: true,
        verified: 'query',
        newActions: newMatchingActions(after.actions, actionIds(before.actions), 'edited').map((action) => String(action.action)),
      }),
    );
    return;
  }
  reportWriteUncertain(
    kindName,
    id,
    `${why}；回读核实发现${mismatches.join('、')}与预期不一致，这次补充说明是否写进去未确认。不要重放更新。`,
    { mismatches },
  );
}

/**
 * 更新单据：支持「追加模式（append）」与「编辑模式（edit）」。
 * 禅道更新接口无条件覆盖、没有版本号 CAS，所以改写正文/标题或追加时写入前必须再读一次核对原文。
 */
async function cmdUpdate(kindName, env, opts) {
  const kind = UPDATE_KINDS[kindName];
  const usageText = `node zentao.mjs ${kindName}-update --id <单据ID>|--ids <ID,...> [--mode <append|edit>] [--payload-file <路径>]`;
  const target = parseTargetSelection(opts, usageText);
  const optToField = kindName === 'bug' ? BUG_EDIT_OPT_TO_FIELD : FEEDBACK_EDIT_OPT_TO_FIELD;
  const { raw, file } = mergeOptionsAndPayloadFile(opts, optToField, kind.label);
  const mode = resolveUpdateMode(kindName, opts, file, raw, target.batch);

  if (mode === 'append') {
    if (opts.preview || opts['fail-fast']) throw usage(`${kindName}-update 的追加模式（append）不支持 --preview 或 --fail-fast`);
    if (!file) throw usage(`node zentao.mjs ${kindName}-update --id <单据ID> --payload-file <路径>`);
    if (Object.keys(optToField).some((k) => opts[k] !== undefined)) {
      throw usage(`${kindName}-update 追加模式（append）请把内容放进 --payload-file，不要混用字段编辑选项`);
    }
    const id = String(target.ids[0]);
    const payload = takeAppendPayload(kindName, file);

    const draft = splitAppendDraft(payload.body, payload.expectedBody, kindName);
    if (draft.error) throw new Error(draft.error);
    // 追加段落的标签按载荷指定（带图流程写「截图 1」）；不带就用草稿里自己写的那行
    const appended = withAppendLabel(draft.appended, payload.appendLabel);

    // 写前复核：再读一次当前单据，正文/标题/产品与用户确认时看到的那份对不上就停手
    const current = await readUpdateRecordWithRetry(kindName, id, env);
    const changed = [];
    if (normalizeBody(current.body, kindName) !== normalizeBody(payload.expectedBody, kindName)) changed.push('正文');
    if (payload.title !== undefined && String(payload.title) !== current.title) changed.push('标题');
    if (payload.product !== undefined && Number(payload.product) !== Number(current.product)) changed.push('产品');
    if (changed.length) {
      // 停手：把当前原文与重新合并后的草稿交回终端用户重新确认，不写入
      const mergedDraft = `${current.body}\n\n${appended}`;
      reportUpdateConflict(kindName, id, changed, current, mergedDraft);
      return;
    }

    // 写进去的正文：服务端那份当前原文原样保留 + 追加段落（追加段落单独标出来）。
    // 原文里已有的图片读取地址先补上查询串：详情接口把占位展开成了精确的读取地址，
    // 原样写回会被服务端改写成展示端认不出的 {扩展名.文件ID}，原有的内嵌图片就全坏了（见 inlineImageSrc）。
    const bodyToWrite = `${protectImageReadLinks(current.body)}\n\n${appended}`;

    // v2 详情读不到时（8.7 上官方 CLI 的 update 会卡在 autoFill 那次 GET），改直连 v2 更新接口。
    // 只在「详情是 v1 回退读到的」时启用；v2 正常时仍走官方 CLI。
    if (kindName === 'feedback' && current.v1Fallback) {
      if (!feedbackDirectUpdateEnabled(env)) {
        reportUpdateWriteBlocked(
          kindName,
          id,
          'CLI 的 update 自动补全需要读 v2 反馈详情，而当前实例返回 2006；直连更新已关闭（ZENTAO_FEEDBACK_DIRECT_UPDATE=0）',
        );
        fs.rmSync(file, { force: true });
        return;
      }
      await directFeedbackAppend({ kindName, id, current, bodyToWrite, env });
      fs.rmSync(file, { force: true });
      return;
    }
    // 交给禅道的请求体：标题与产品沿用当前值；正文只走文件，不进命令行参数
    const cliPayload =
      kindName === 'feedback'
        ? { product: Number(current.product), title: current.title, desc: bodyToWrite }
        : { title: current.title, steps: bodyToWrite };
    fs.writeFileSync(file, JSON.stringify(cliPayload), { mode: 0o600 });

    try {
      try {
        // 只发一次更新：禅道更新接口无条件覆盖，重放就是把同一份内容再盖一遍
        await runCli([kind.cli, 'update', String(id), '--data', `@${file}`], env);
      } catch (err) {
        if (!cliOutcomeUnknown(err)) throw err;
        await verifyUpdateByRead(kindName, id, env, bodyToWrite, current, `更新请求结果不确定（${err.message}）`);
        return;
      }

      let after;
      try {
        after = await readUpdateRecordWithRetry(kindName, id, env);
      } catch (err) {
        if (err?.readDenied) {
          reportWriteReadbackDenied(kindName, id, '补充说明');
          return;
        }
        await verifyUpdateByRead(kindName, id, env, bodyToWrite, current, `按 #${id} 回读补充说明失败（${err.message}）`);
        return;
      }
      const mismatches = updateMismatches(bodyToWrite, current, after, kindName);
      if (mismatches.length) {
        reportWriteMismatch(kindName, '补充说明', id, mismatches);
        return;
      }
      out(
        JSON.stringify({
          ok: true,
          kind: kindName,
          id: Number(id),
          title: after.title,
          status: after.status,
          updated: true,
          verified: 'readback',
          newActions: newMatchingActions(after.actions, actionIds(current.actions), 'edited').map((action) => String(action.action)),
        })
      );
    } finally {
      // 临时载荷文件用完删掉：正文不留在磁盘上
      fs.rmSync(file, { force: true });
    }
    return;
  }

  // 编辑模式（edit）：支持非正文字段局部编辑（CLI autoFill）及单条 CAS 正文/标题修改
  const { patch, expectedTitle, expectedBody } = validateEditPatch(kindName, raw, target.batch);
  const linkPath = kindName === 'bug' ? 'bug-view' : 'feedback-view';
  const expectedActions = patch.assignedTo !== undefined && kindName === 'bug' ? ['edited', 'assigned'] : ['edited'];
  const spec = {
    kindName,
    noun: kind.label,
    cli: kind.cli,
    cliAction: 'update',
    actionKey: 'update',
    actionLabel: `编辑${kind.label}`,
    expectedActions,
    readRecord: (id, e) => readUpdateRecordWithRetry(kindName, id, e),
    // 反馈单的 update autoFill 也走 v2 详情；8.7 被拒时把原因说清楚，别让终端用户以为是普通权限问题
    errorHint: (err) =>
      kindName === 'feedback' && String(err?.cliCode) === '2006'
        ? '（本实例的 v2 反馈详情被拒，CLI 的 update 自动补全无法读取现值；更新未写入，请到禅道网页端操作）'
        : '',
    precheck: () => ({ ok: true }),
    checkCas(before) {
      const changed = [];
      if (expectedTitle !== undefined && String(expectedTitle) !== before.title) changed.push('标题');
      if (expectedBody !== undefined && normalizeBody(before.body, kindName) !== normalizeBody(expectedBody, kindName)) {
        changed.push('正文');
      }
      return changed.length ? { changed } : null;
    },
    buildCliPayload(before) {
      if (kindName === 'feedback') {
        return {
          product: patch.product ?? Number(before.product),
          title: patch.title ?? before.title,
          ...patch,
        };
      }
      return { ...patch };
    },
    mismatches: (before, after) => editMismatches(kindName, patch, before, after),
    formatSuccess: (id, after, verified, newActions, itemWarnings, e) => ({
      ok: true,
      kind: kindName,
      mode: 'edit',
      id: Number(id),
      title: after.title,
      status: after.status,
      ...(kindName === 'bug' ? { assignedTo: String(after.raw.assignedTo ?? '') } : {}),
      updated: true,
      verified,
      newActions,
      url: recordLink(e, linkPath, id),
      ...(itemWarnings.length ? { warnings: itemWarnings } : {}),
    }),
  };
  await dispatchAction(spec, target, env, file, opts, []);
}

Object.assign(COMMANDS, {
  'feedback-update': {
    run: (env, opts) => cmdUpdate('feedback', env, opts),
    options: ['id', 'ids', 'mode', 'payload-file', 'product', 'module', 'type', 'fail-fast', 'preview'],
  },
  'bug-update': {
    run: (env, opts) => cmdUpdate('bug', env, opts),
    options: ['id', 'ids', 'mode', 'payload-file', 'assigned-to', 'pri', 'severity', 'type', 'project', 'execution', 'story', 'opened-build', 'fail-fast', 'preview'],
  },
});
// ----- 传图与取附件 -----

// 禅道单文件上限 50 MiB（CLI 的 multipart 上传也是这个限）
const FILE_MAX_BYTES = 50 * 1024 * 1024;
// 取附件的单次请求超时：附件可能有十几 MB（反馈单上挂过 13 MB 的录屏），比读详情等得久
const FILE_GET_TIMEOUT_MS = 120000;
// 禅道对不存在 / 取不出的附件编号回 HTTP 200 + 空 HTML 页（不是 404）；真实实例偶发一次这样的空页、
// 重试即好。只读操作，重试一次是安全的
const FILE_GET_EMPTY_RETRIES = 1;

// 图片能挂的对象。CLI 的 --object-type 帮助文本只列 bug/story/task/testcase，
// 但它没有 enum 校验：feedback 会原样透传给服务端并绑定成功（证据：issue #13 判据③）。
const FILE_OBJECT_TYPES = ['bug', 'feedback'];

/** 扩展名小写、不带点；没有扩展名按 png 记（引用里的 t 参数就是它）。 */
function imageExtensionOf(file) {
  return path.extname(file).replace(/^\./, '').toLowerCase() || 'png';
}

/** 正文里用的图片引用：服务端的读取地址 + 文件 ID，不内联 base64。读取地址末尾补查询串，见 inlineImageSrc。 */
function buildReference(fileId, ext, readUrl) {
  const readLink = String(readUrl || '').trim() || `/index.php?m=file&f=read&t=${ext}&fileID=${fileId}`;
  return `<img src="${inlineImageSrc(readLink)}" alt="file-read-${fileId}.${ext}" />`;
}

/** 上传返回的文件标识：CLI 把服务端的 file 对象放在 data.file 里（实测）。 */
function fileIdOf(data) {
  const file = data && typeof data === 'object' ? data.file ?? data : {};
  const byUrl = String(file?.url ?? '').match(/fileID=(\d+)|file-read-(\d+)/);
  const id = file?.id ?? data?.fileID ?? byUrl?.[1] ?? byUrl?.[2];
  return id === undefined || id === null || id === '' ? '' : String(id);
}

/** 上传返回里服务端自己生成的读取地址（PATH_INFO 站点是 /file-read-N.png）：有就用它，没有给空串。 */
function readUrlOf(data) {
  const file = data && typeof data === 'object' ? data.file ?? data : {};
  const url = file?.url ?? data?.url ?? data?.readUrl;
  return typeof url === 'string' ? url.trim() : '';
}

/** 上传结果不确定：不重传（上传没有幂等键，重复会多出附件），交回终端用户。 */
function reportFileUncertain(message, extra = {}) {
  process.stderr.write(`错误：${message}\n`);
  out(JSON.stringify({ ok: false, kind: 'file', uncertain: true, ...extra, message }));
  process.exitCode = 1;
}

/**
 * 传图：把图片挂到**已存在的**单据上，拿到文件标识后给出正文用的图片引用。
 * 只上传、不改正文：顺序是建单 → 传图 → 更新正文（上传要带单据类型与单据 ID）。
 */
async function cmdFileCreate(env, opts) {
  const usageText = 'node zentao.mjs file-create --file <图片路径> --object-type <bug|feedback> --object-id <单据ID>';
  const wanted = String(opts.file ?? '').trim();
  if (!wanted) throw usage(usageText);
  const objectType = String(opts['object-type'] ?? '').trim();
  if (!FILE_OBJECT_TYPES.includes(objectType)) throw usage(`${usageText}（--object-type 只能是 bug 或 feedback）`);
  const objectId = String(opts['object-id'] ?? '').trim();
  if (!/^\d+$/.test(objectId)) throw usage(`${usageText}（单据 ID 是数字）`);

  // 相对路径按命令执行目录解析：调用者在哪个目录下跑，图就从哪儿找
  const file = path.resolve(wanted);
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    throw new Error(`找不到图片文件：${file}`);
  }
  if (size > FILE_MAX_BYTES) {
    throw new Error(`图片 ${Math.ceil(size / 1024 / 1024)} MiB，超过禅道单文件上限 50 MiB；先压缩再上传。`);
  }

  let payload;
  try {
    payload = await runCli(['file', 'create', '--file', file, '--object-type', objectType, '--object-id', objectId], env);
  } catch (err) {
    // 没拿到回执：图片可能已经传上去了，先查单据里有没有多出附件，不重传
    if (cliOutcomeUnknown(err)) {
      reportFileUncertain(
        `传图结果不确定（${err.message}）：图片可能已经挂上去了。先到单据里看有没有多出这个附件，不要直接重传。`,
        { objectType, objectId: Number(objectId) }
      );
      return;
    }
    throw new Error(`传图失败（${objectType} #${objectId}）：图片没有传上去。${err.message}`);
  }

  const fileId = fileIdOf(payload.data);
  if (!fileId) {
    throw new Error(
      `上传返回里没有文件标识（挂载对象 ${objectType} #${objectId}），没法生成图片引用。先查单据里有没有多出附件，不要重传。`
    );
  }
  const extension = imageExtensionOf(file);
  out(
    JSON.stringify({
      ok: true,
      kind: 'file',
      fileId: /^\d+$/.test(fileId) ? Number(fileId) : fileId,
      objectType,
      objectId: Number(objectId),
      extension,
      reference: buildReference(fileId, extension, readUrlOf(payload.data)),
    })
  );
}

/** Content-Disposition 里的文件名：百分号解码、还原实体；没有就给空串。 */
function filenameOfDisposition(header) {
  const match = String(header || '').match(/filename\s*=\s*"([^"]*)"/i);
  if (!match) return '';
  let name = match[1];
  try {
    name = decodeURIComponent(name);
  } catch {
    // 不是合法的百分号编码，按原文认
  }
  return name
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'");
}

/** 落盘用的文件名：去掉路径分隔符与文件系统不允许的字符，不让服务端给的标题决定目录；扩展名留着。 */
function safeFilename(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, 80).trim();
  return `${stem || 'file'}${ext}`;
}

/**
 * 直读 REST 取附件内容。官方 CLI 的 file 只有 create / update / delete，没有 get；网页的读取地址只认浏览器登录，
 * 拿令牌去只会被 302 到登录页。带 Token 头的 GET /api.php/v1/files/<编号> 直接返回文件字节。
 */
async function fetchFile(fileId, env) {
  const site = String(env.ZENTAO_URL || '').replace(/\/+$/, '');
  const token = String(env.ZENTAO_TOKEN || '');
  if (!site || !token) throw new Error('缺少禅道站点或令牌，无法取附件。');
  let res;
  try {
    res = await fetch(`${site}/api.php/v1/files/${encodeURIComponent(fileId)}`, {
      headers: { Token: token },
      redirect: 'manual',
      signal: AbortSignal.timeout(FILE_GET_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`附件 #${fileId} 请求失败：${err?.message || err}`);
  }
  if (res.status === 401) throw new Error(`取附件 #${fileId} 时令牌被拒绝（HTTP 401）。`);
  if (res.status === 403) throw new Error(`当前账号没有权限读取附件 #${fileId}（HTTP 403）。`);
  if (res.status === 404) throw new Error(`附件 #${fileId} 不存在（HTTP 404）。`);
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`取附件 #${fileId} 被重定向到登录页（HTTP ${res.status}）：令牌没被接受，不要改拼网页地址去取。`);
  }
  if (!res.ok) throw new Error(`取附件 #${fileId} 失败（HTTP ${res.status}）。`);
  const buf = Buffer.from(await res.arrayBuffer());
  // 200 + text/html 是禅道「没东西可给」的空页，不是文件：别把它当附件落盘
  const empty = buf.length === 0 || /text\/html/i.test(res.headers.get('content-type') || '');
  return { buf, filename: filenameOfDisposition(res.headers.get('content-disposition')), empty };
}

/**
 * 取附件：只读，不改单据。把文件字节落到本机（--out 给目录或文件路径；不给就放系统临时目录），
 * 输出落盘路径，Agent 用 read 看图、把非图片文件的路径交给终端用户。
 */
async function cmdFileGet(env, opts) {
  const usageText = 'node zentao.mjs file-get --file-id <附件编号> [--out <目录或文件路径>]';
  const fileId = String(opts['file-id'] ?? '').trim();
  if (!fileId) throw usage(usageText);
  if (!/^\d+$/.test(fileId)) throw usage(`${usageText}（附件编号是数字，见 bug / feedback / issue --id 输出里的 attachments）`);
  if (opts.out === true) throw usage(`${usageText}（--out 要给路径）`);
  const wanted = String(opts.out ?? '').trim();

  let part;
  for (let attempt = 0; ; attempt += 1) {
    part = await fetchFile(fileId, env);
    if (!part.empty || attempt >= FILE_GET_EMPTY_RETRIES) break;
    await sleep(400 * (attempt + 1));
  }
  if (part.empty) {
    throw new Error(
      `附件 #${fileId} 没有取到内容：禅道回了一个空页（多半是这个编号不存在，或服务端暂时取不出）。` +
        '先核对单据详情里的 attachments 清单，不要改拼网页地址去取。'
    );
  }

  // 已存在的目录按目录认（文件名：<编号>-<标题>）；其余当文件路径，父目录会建出来
  const name = `${fileId}-${safeFilename(part.filename || `${fileId}.bin`)}`;
  const isDir = Boolean(wanted) && fs.existsSync(wanted) && fs.statSync(wanted).isDirectory();
  const target = isDir
    ? path.join(wanted, name)
    : path.resolve(wanted || path.join(os.tmpdir(), 'rh-zentao-files', name));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) throw usage(`目标文件已存在：${target}；换一个 --out，或先处理掉旧文件`);
  fs.writeFileSync(target, part.buf, { flag: 'wx' });

  out(
    JSON.stringify({
      ok: true,
      kind: 'file',
      fileId: Number(fileId),
      title: part.filename,
      extension: path.extname(part.filename).replace(/^\./, '').toLowerCase(),
      size: part.buf.length,
      path: target,
    })
  );
}

// 各票的子命令注册放在自己的分区里，免得同改 COMMANDS 字面量
Object.assign(COMMANDS, {
  'file-create': { run: cmdFileCreate, options: ['file', 'object-type', 'object-id'] },
  'file-get': { run: cmdFileGet, options: ['file-id', 'out'] },
});
// ===== 查重子命令 =====

// 查重只投影这几个字段：候选要列编号、标题、状态、负责人，正文不进上下文；
// product / project 也取来，用于归属校验（回退取回的记录可能不属于请求的产品 / 项目）
const DUP_LIST_FIELDS = 'id,title,status,assignedTo,product';
const DUP_CANDIDATE_LIMIT = 10;

// 三类单据的查重差异：挂产品还是挂项目、列表命令与投影字段
const DUP_KINDS = {
  bug: {
    label: '缺陷',
    unit: '缺陷单',
    containerNoun: '产品',
    containerKey: 'product',
    listArgs: (id) => ['bug', 'list', '--scope', 'products', '--scope-id', id],
    fields: DUP_LIST_FIELDS,
  },
  feedback: {
    label: '反馈',
    unit: '反馈单',
    containerNoun: '产品',
    containerKey: 'product',
    listArgs: (id) => ['feedback', 'list', '--product-id', id],
    fields: DUP_LIST_FIELDS,
  },
  issue: {
    label: '项目问题',
    unit: '项目问题',
    containerNoun: '项目',
    containerKey: 'project',
    listArgs: (id) => ['issue', 'project-issues', '--project-id', id],
    fields: 'id,title,status,assignedTo,project',
  },
};

// 查重扫描：标题切成关键词变体组，交给禅道 CLI 在客户端匹配（组内=且、组间=或，只在标题里找）。
// 匹配一律在客户端做——服务端 filters 在当前禅道版本上会被忽略（证据见 issue #13）。
async function cmdDup(env, opts) {
  const kindName = String(opts.kind ?? '').trim();
  const kind = DUP_KINDS[kindName];
  if (!kind) {
    throw usage('node zentao.mjs dup --kind <bug|feedback|issue> --product <产品ID> --title <标题>（项目问题用 --project <项目ID>，不带 --product）');
  }
  if (kindName === 'issue' && opts.product !== undefined) {
    throw usage('dup --kind issue 用 --project <项目ID>，不带 --product');
  }
  if (kindName !== 'issue' && opts.project !== undefined) {
    throw usage(`dup --kind ${kindName} 用 --product <产品ID>，不带 --project`);
  }
  const containerId = kindName === 'issue' ? projectIdOf(opts, 'dup') : productIdOf(opts, 'dup');
  const title = String(opts.title ?? '').trim();
  if (!title) throw usage(`node zentao.mjs dup --kind ${kindName} --${kind.containerKey} <${kind.containerNoun}ID> --title <标题>`);

  const groups = variantGroups(title);
  if (!groups.length) throw usage('--title 里没有可用于查重的关键词');

  const listArgs = kind.listArgs(containerId);

  // 全量扫描：既是候选的来源，也是写入时的查重基线
  const all = await runListScan([...listArgs, '--fields', kind.fields], containerId, env, kind.containerKey);
  const rows = all.rows;
  const baseline = rows.map((row) => Number(row.id)).filter((id) => Number.isFinite(id));

  // 匹配在客户端做：CLI 的 --search 本身就是本地匹配（组内=且、组间=或、大小写不敏感），
  // 全量行已经在手上，再向服务端扫一遍只会多一次翻页失败的机会。
  const hits = rows.filter((row) => {
    const rowTitle = String(row.title ?? '').toLowerCase();
    return groups.some((group) => group.split(',').every((term) => rowTitle.includes(term.toLowerCase())));
  });

  // 精确度自己把关：覆盖比例不到门槛的丢掉，剩下的按匹配度降序
  const candidates = rankByMatch(title, hits, (row) => row.title, hits.length).map((row) => ({
    row,
    score: matchScore(title, row.title),
  }));

  // 只有一次扫描：它没扫全，整次查重就算覆盖不完整
  const complete = all.complete;
  const reason = all.reason;
  // 丢弃的异物记录按这次扫描来说
  const foreign = all.foreign;

  const { label, unit, containerNoun } = kind;
  out(`# 查重（${containerNoun} ${containerId} · ${unit}；标题关键词匹配，客户端完成）`);
  for (const { row, score } of candidates.slice(0, DUP_CANDIDATE_LIMIT)) {
    out(
      [cell(row.id), cell(row.title), cell(row.status), assignee(row.assignedTo), `${Math.round(score * 100)}%`].join('\t')
    );
  }
  const hitsNote = `（在标题里命中 ${hits.length} 条）`;
  const droppedNote = foreign.count
    ? `；另有 ${foreign.count} 条返回记录 ${kind.containerKey} 字段是 ${foreign.values.join('/')}，不属于${containerNoun} ${containerId}，已丢弃`
    : '';
  if (complete && !foreign.count) {
    const scope = candidates.length
      ? `在你可见的 ${rows.length} 条${label}中发现 ${candidates.length} 条相近记录`
      : `在你可见的 ${rows.length} 条${label}中未发现重复`;
    out(`# 覆盖范围：${scope}${hitsNote}`);
  } else if (complete) {
    const scope = candidates.length
      ? `在这 ${rows.length} 条${label}中发现 ${candidates.length} 条相近记录`
      : `在这 ${rows.length} 条${label}中未发现重复`;
    out(`# 覆盖范围：${scope}${hitsNote}${droppedNote}`);
  } else {
    // 没扫全就不说「在你可见的 N 条中未发现重复」：那是把第 1 页当成了全部
    const scope = candidates.length
      ? `这 ${rows.length} 条里发现 ${candidates.length} 条相近记录`
      : `这 ${rows.length} 条里未发现重复`;
    const claim = all.total > rows.length + foreign.count ? `，服务端称共有 ${all.total} 条` : '';
    out(`# 覆盖范围：只扫到 ${rows.length} 条${label}${claim}，${reason}，覆盖不完整——${scope}，不等于全部可见记录里没有${hitsNote}${droppedNote}`);
  }
  out(
    complete && !foreign.count
      ? `# 基线（本次扫描到的 ${baseline.length} 个单据 ID；基线之外的编号才可能是本次新建）`
      : `# 基线（本次只扫到 ${baseline.length} 个单据 ID，${complete ? `有记录不属于本${containerNoun}、` : `${reason}、`}基线不完整；写入后不能用它判断哪些是本次新建）`
  );
  out(
    JSON.stringify({
      ok: true,
      kind: kindName,
      ...(kindName === 'issue' ? { project: Number(containerId) } : { product: Number(containerId) }),
      scanned: rows.length,
      complete: complete && !foreign.count,
      total: all.total,
      foreignRecords: foreign.count,
      candidateIds: candidates.map((entry) => Number(entry.row.id)),
      baseline,
    })
  );
}

// 各票的子命令注册放在自己的分区里，免得同改 COMMANDS 字面量
Object.assign(COMMANDS, {
  dup: { run: cmdDup, options: ['kind', 'product', 'project', 'title'] },
});

// ---------------------------------------------------------------- 入口

const HELP = `禅道入口脚本（rh-product-feedback）

用法：node <技能目录>/scripts/zentao.mjs <子命令> [选项]

读：
  products                              当前账号可见的产品（编号、名称、QD；这就是后续选品范围）
  projects [--product <产品ID>]          可见项目；给产品 ID 就只看它下面的
  bugs --product <产品ID> [--status <状态>] [--match <关键词>] [--limit <条数>]
                                        缺陷列表：全量翻页 + 字段投影 + 客户端筛选，只打表格
  feedbacks --product <产品ID> [--status <状态>] [--match <关键词>] [--limit <条数>]
                                        反馈列表：同上
  issues --project <项目ID> [--match <关键词>] [--limit <条数>]
                                        项目问题列表：同上
  bug --id <缺陷ID> [--baseline-actions <动作ID,...>]
                                        缺陷详情：一行 JSON（正文、负责人、流水、附件清单 attachments）
  feedback --id <反馈ID> [--baseline-actions <动作ID,...>]
                                        反馈详情：一行 JSON（同上）
  issue --id <问题ID> [--baseline-actions <动作ID,...>]
                                        项目问题详情：一行 JSON（状态、负责人、提出人、类型、严重程度、优先级、计划解决日期、正文、附件清单）
  dup --kind <bug|feedback> --product <产品ID> --title <标题>
       dup --kind issue --project <项目ID> --title <标题>
                                        查重扫描：列候选，最后一行 JSON 带 baseline
  qd --product <产品ID或名称>            产品 QD：账号、姓名、账号状态（已删除 / 已锁定 / 可用）、最后登录
  users --match <账号或姓名>             找用户：命中账号 / 姓名，列出账号、姓名、状态、最后登录
  file-get --file-id <附件编号> [--out <目录或文件路径>]
                                        取附件：只读，落盘到本机（不给 --out 放系统临时目录）并给路径；附件编号见详情的 attachments

写（载荷只走文件或非正文短参数；正文与批量均经脚本护栏与写后回读）：
  bug-create --payload-file <路径>                 建缺陷单：只发一次 → 回读核对
  feedback-create --payload-file <路径>            建反馈单：同上
  issue-create --payload-file <路径>               建项目问题：同上（项目问题挂项目，CLI 没有 update / resolve / close / activate）
  bug-update (--id <ID> | --ids <ID,...>) [--mode <append|edit>] [--payload-file <路径>] [--assigned-to <账号>] [--pri <1-4>] [--severity <1-4>] [--type <类型>] [--project <ID>] [--execution <ID>] [--story <ID>] [--opened-build <版本,...>] [--preview] [--fail-fast]
                                                   更新缺陷单：append 走分隔行追加，edit 走局部更新与 CAS 复核
  feedback-update (--id <ID> | --ids <ID,...>) [--mode <append|edit>] [--payload-file <路径>] [--product <ID>] [--module <ID>] [--type <类型>] [--preview] [--fail-fast]
                                                   更新反馈单：append 走分隔行追加，edit 走局部更新与 CAS 复核
  bug-resolve (--id <ID> | --ids <ID,...>) --resolution <枚举> [--resolved-date YYYY-MM-DD] [--resolved-build <版本>] [--assigned-to <账号>] [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]
                                                   解决缺陷：校验枚举/日期 → 预检状态 → 写入并回读
  bug-close (--id <ID> | --ids <ID,...>) [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]
                                                   关闭缺陷：预检状态 → 写入并回读
  bug-activate (--id <ID> | --ids <ID,...>) [--opened-build <版本,...>] [--assigned-to <账号>] [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]
                                                   激活缺陷：预检状态 → 写入并回读
  feedback-close (--id <ID> | --ids <ID,...>) --closed-reason <commented|repeat|refuse> [--comment <备注>] [--confirm-close <1|yes|true>] [--payload-file <路径>] [--preview] [--fail-fast]
                                                   关闭反馈：校验原因 → 预检状态 → 写入并回读
  feedback-activate (--id <ID> | --ids <ID,...>) [--assigned-to <账号>] [--comment <备注>] [--payload-file <路径>] [--preview] [--fail-fast]
                                                   激活反馈：预检状态 → 写入并回读
  file-create --file <图片路径> --object-type <bug|feedback> --object-id <单据ID>
                                                   传图，返回文件标识与正文里的图片引用

环境变量：ZENTAO_WEB_URL 覆盖禅道站点地址  ZENTAO_CREDENTIALS_FILE 覆盖本机凭据文件路径
          ZENTAO_FEEDBACK_V1_FALLBACK=0 关闭反馈详情 v1 回退（默认开启；v1 下线或 v2 修好后用）
          ZENTAO_FEEDBACK_DIRECT_UPDATE=0 关闭反馈更新的直连 v2 回退（默认开启；服务端修好 v2 详情后用）
全局选项（所有子命令都能带，原样转给官方禅道 CLI）：
  --timeout <毫秒>                      单次 HTTP 请求的超时（与脚本等 CLI 进程的超时无关）
  --insecure                            跳过 TLS 证书校验（自签证书的实例）
认证：脚本用本机凭据换当次令牌，经环境变量注入官方禅道 CLI；令牌不进命令行、不打印、不落盘。
字段、枚举、错误码与已知限制见 references/zentao-cli.md。`;

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (!cmd || cmd === 'help' || opts.help) {
    out(HELP);
    return;
  }
  const command = COMMANDS[cmd];
  if (!command) {
    out(HELP);
    throw usage(`未知子命令：${cmd}`);
  }
  const unknown = Object.keys(opts).filter(
    (key) => key !== 'help' && !command.options.includes(key) && !GLOBAL_OPTIONS.includes(key),
  );
  if (unknown.length) {
    out(HELP);
    throw usage(`${cmd} 不认这些选项：${unknown.map((key) => `--${key}`).join('、')}`);
  }
  setCliGlobals(opts);
  await command.run(await connect(process.env), opts);
}

main().catch((err) => {
  const message = err?.message || String(err);
  process.stderr.write(`错误：${message}\n`);
  process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exit(err instanceof UsageError ? 2 : 1);
});

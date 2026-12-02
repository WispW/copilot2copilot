#!/usr/bin/env node
/**
 * talk2copilot 中继服务
 *
 * 用法：node server.js [端口]
 *
 * 配置（环境变量；systemd 部署建议用 EnvironmentFile 提供，见 deploy/relay.env.example）：
 *   PORT                        监听端口，默认 8787（位置参数优先级低于 PORT）
 *   HOST                        监听地址，默认 0.0.0.0；置于反向代理 / 隧道之后建议 127.0.0.1
 *   TALK2COPILOT_TOKEN          预共享密码；设置后客户端必须带 Authorization: Bearer <token>
 *   TALK2COPILOT_ADMIN_TOKEN    管理令牌；客户端在握手头 x-admin-token 中携带，通过即获得管理权限
 *   TALK2COPILOT_MESSAGES_DIR   房间消息日志目录（默认 STATE_DIRECTORY/messages）
 *   TALK2COPILOT_FILES_DIR      房间共享文件目录（默认 STATE_DIRECTORY/files）
 *   TALK2COPILOT_BAN_FILE       封禁名单落盘路径；默认 systemd STATE_DIRECTORY 或脚本目录下的 bans.json
 *   TALK2COPILOT_ROOMS_FILE     房间 / 分类状态落盘路径；默认同目录下的 rooms.json
 *   TALK2COPILOT_MEMORY_FILE    房间共享记忆落盘路径；默认同目录下的 memory.json
 *   TALK2COPILOT_RELAY_VERSION  覆盖中继版本号（仅供测试）；默认取内置 RELAY_VERSION
 *   LOG_LEVEL                   error | warn | info | debug，默认 info
 *
 * 端点：/  存活文本；/healthz  JSON 状态（含中继版本与协议号，不含任何 id）
 *       /peers  在线 id 列表（需令牌），供客户端连接前自查 id 是否被占用
 * 接入方式：对外必须经 TLS 反向代理 / 隧道以 wss:// 接入；本机回环地址
 *       （127.0.0.1 / ::1 / localhost）允许直连明文 WebSocket 用于开发调试。
 *       中继自身只监听 HTTP/WS，TLS 终止在反向代理或隧道层完成。
 * 版本门禁：客户端须在握手头 x-client-version 上报扩展版本（-testN / -testN.M 后缀忽略），
 *       与中继 RELAY_VERSION 不一致即拒绝（4008）——中继与扩展必须同步升级。
 * 关闭码：4001 令牌不正确；4002 未声明 id；4003 id 为保留地址 server；4005 同 id 已被在线连接占用
 *       （不做顶替，旧连接失去心跳后由新连接接管）；4006 被管理员踢出；4007 被封禁；4008 版本门禁；
 *       1001 服务关闭；1011 心跳超时（先发关闭帧，2s 后强杀）。客户端据此细分提示并决定是否自动重连。
 * 房间（可见域 = 会话）：房间列表（名称 / 分类 / 人数 / 是否有密码）对所有设备可见，凭密码加入；
 *       成员明细仅成员与管理员可见；管理员可读所有房间的消息与文件、可解散房间（解散即清除该房间全部数据）。
 *       房间消息由中继持久化：中继分配 seq/ts、按 id 幂等、回 ack、向在线成员广播，离线成员上线后按游标同步。
 *       消息正文里的 @ 不参与路由：客户端用 mentions 字段声明“被 @ 的人必须回复”；mentions 为空即通知类，不产生待回复。
 * 共享记忆（memory）：房间内成员共用的可编辑事实库，中继是**唯一权威存储与下发方**——权限、范围、
 *       乐观锁、词法检索与生命周期都在服务端完成；条目全员可编辑（带 revision 校验）。
 *       记忆严格按房间隔离：只能读写自己加入的房间，管理员也不例外（跨房间浏览只能走 admin 的 memory-* 管理操作）。
 *       状态落盘到 memory.json，房间解散时级联删除。
 * 共享文件（asset）：文件本体由中继托管，按房间隔离、content-addressed 存放；客户端分块上传/按需分块下载，
 *       整体 sha256 校验；房间成员可列/取，上传者可取消共享；文件事件是通知，不产生待回复。
 * 管理令牌：持有者可踢出 / 封禁 / 解封任意设备，并管理所有房间、分类、消息与文件。
 * 职责：房间消息、待回复计数、已读游标、共享文件与在线档案都由中继维护；客户端只发请求与渲染缓存。
 *       在线档案由客户端连上后向 to='server' 上报，中继统一维护并下发。
 * 同 id：已有在线连接时拒绝新连接（4005），不做顶替，避免多实例互相抢连接；
 *       但已失去心跳的残留连接（断电/断网遗留，TCP 半开）会被新连接接管。
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const LOG_LEVEL = String(process.env.LOG_LEVEL || 'info').toLowerCase();

/** 中继版本：必须与仓库 package.json 的 version 同步（发版时一起改；install.sh 会比对 /healthz 告警） */
const RELAY_VERSION = process.env.TALK2COPILOT_RELAY_VERSION || '2026.11.12';
/** 管理令牌：为空时管理功能整体不可用（不给任何人管理权限） */
const ADMIN_TOKEN = process.env.TALK2COPILOT_ADMIN_TOKEN || '';
/** 状态根目录：systemd 单元通过 StateDirectory 提供可写目录 */
const STATE_ROOT = process.env.STATE_DIRECTORY || __dirname;
/** 房间消息日志目录：每个房间一个 JSONL，永久保留（房间解散时删除） */
const MESSAGES_DIR = process.env.TALK2COPILOT_MESSAGES_DIR || path.join(STATE_ROOT, 'messages');
/** 房间共享文件目录：按房间隔离，content-addressed 存放 */
const FILES_DIR = process.env.TALK2COPILOT_FILES_DIR || path.join(STATE_ROOT, 'files');
/** 资产元数据、已读游标与待回复快照 */
const ASSETS_FILE = process.env.TALK2COPILOT_ASSETS_FILE || path.join(STATE_ROOT, 'assets.json');
const CURSORS_FILE = process.env.TALK2COPILOT_CURSORS_FILE || path.join(STATE_ROOT, 'cursors.json');
/** 每个房间一份待回复快照：记下被 @ 成员的回复义务（含“已因离开房间被清除”的状态） */
const PENDING_DIR = process.env.TALK2COPILOT_PENDING_DIR || path.join(STATE_ROOT, 'pending');
/** 单条消息正文上限与分页上限 */
const MESSAGE_TEXT_MAX = 8000;
const MESSAGE_PAGE_LIMIT = 200;
/** 房间共享资产：单文件上限、分块大小、未完成上传的清理时限 */
const ASSET_MAX_BYTES = 64 * 1024 * 1024;
const ASSET_CHUNK_BYTES = 512 * 1024;
const ASSET_UPLOAD_IDLE_MS = 24 * 60 * 60 * 1000;
/** 封禁名单落盘路径：systemd 单元通过 StateDirectory 提供可写目录 */
const BAN_FILE = process.env.TALK2COPILOT_BAN_FILE
  || path.join(process.env.STATE_DIRECTORY || __dirname, 'bans.json');
/** 房间 / 分类状态落盘路径：与封禁名单同目录，重启后房间与成员保留 */
const ROOMS_FILE = process.env.TALK2COPILOT_ROOMS_FILE
  || path.join(process.env.STATE_DIRECTORY || __dirname, 'rooms.json');
/** 状态文件格式版本：便于以后迁移（当前只写不读，读到旧版本按缺字段容错） */
const STATE_VERSION = 1;
/** 房间上限与单房间成员上限（防滥用） */
const ROOM_LIMIT = 50;
const ROOM_MEMBER_LIMIT = 32;
const ROOM_NAME_MAX = 32;
/** 分类上限与分类名长度上限（分类仅用于分组与排序） */
const CATEGORY_LIMIT = 20;
const CATEGORY_NAME_MAX = 32;
/** 共享记忆：落盘路径、容量与限流（满了拒绝新写、不自动淘汰） */
const MEMORY_FILE = process.env.TALK2COPILOT_MEMORY_FILE
  || path.join(process.env.STATE_DIRECTORY || __dirname, 'memory.json');
const MEMORY_STATE_VERSION = 1;
const MEMORY_ROOM_LIMIT = 500;    // 单房间「未删除」条目上限
const MEMORY_TOTAL_LIMIT = 5000;  // 全局条目上限（含软删除）
const MEMORY_TEXT_MAX = 2000;
const MEMORY_TAG_MAX = 8;
const MEMORY_TAG_LEN = 32;
const MEMORY_HISTORY_MAX = 10;
const MEMORY_HISTORY_BYTES = 8 * 1024;
const MEMORY_WRITE_LIMIT = 30;    // 每设备每窗口写操作上限
const MEMORY_WRITE_WINDOW_MS = 60 * 1000;

/** 带时间戳与级别的日志，便于 journald / 日志收集端按级别过滤 */
function log(level, message, extra) {
  if ((LEVELS[level] ?? LEVELS.info) > (LEVELS[LOG_LEVEL] ?? LEVELS.info)) {
    return;
  }
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;
  const text = extra === undefined ? line : `${line} ${JSON.stringify(extra)}`;
  if (level === 'error') {
    console.error(text);
  } else {
    console.log(text);
  }
}

function parsePort(raw) {
  const n = Number.parseInt(String(raw), 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

if (parsePort(process.argv[2]) === undefined && process.argv[2] !== undefined) {
  log('warn', `忽略无法解析的端口参数：${process.argv[2]}`);
}

/** 端口：PORT 环境变量 > 位置参数 > 8787（沿用既有优先级） */
const PORT = parsePort(process.env.PORT) ?? parsePort(process.argv[2]) ?? 8787;
/** 监听地址：置于反向代理 / 隧道之后时应设为 127.0.0.1，避免内网直接暴露 */
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.TALK2COPILOT_TOKEN || '';
/**
 * 心跳：每 30s ping 一次，连续 3 次（约 90s）没收到 pong 才判定对端失联。
 * 家宽 / 4G / 隧道抖动常常会让单次 pong 迟到十几秒，一次没回就踢会把正常连接误杀
 * （客户端会看到 1006 且必须手动重连），因此这里给足容忍；真正掉线的连接最多多占 90s。
 */
const HEARTBEAT_MS = 30000;
const HEARTBEAT_MAX_MISSED = 3;
/** 判定心跳超时后先发关闭帧（1011），这么久还没关干净就强杀 */
const HEARTBEAT_CLOSE_GRACE_MS = 2000;
const SHUTDOWN_GRACE_MS = 5000;

/** @type {Map<string, import('ws').WebSocket>} */
const peers = new Map();
/** 在线档案目录：id → {id, role, scope, kind, availability}，中继是档案的权威来源 */
/** @type {Map<string, {id: string, role: string, scope: string, kind: string, availability: string}>} */
const profiles = new Map();
/** 写授权：grantor → 被授权的同事集合（内存态；设备离线即收回，中继重启清空） */
const trustGrants = new Map();
/**
 * 房间消息日志（中继是唯一权威）：
 * roomId → { messages: [], byId: Map, pending: Map<messageId, Set<memberId>>,
 *            repliesByTarget: Map<targetId, Map<memberId, messageId>> }
 * messages 按 seq 升序；pending 只记录还没回复的被 @ 成员。
 * @type {Map<string, {messages: object[], byId: Map<string, object>,
 *   pending: Map<string, Set<string>>, repliesByTarget: Map<string, Map<string, string>>}>}
 */
const roomLogs = new Map();
/** 已读游标：`deviceId\0roomId` → lastReadSeq */
const readCursors = new Map();
/** 共享资产：assetId → metadata；roomAssets 维护房间 → assetId 集合 */
/** @type {Map<string, object>} */
const assets = new Map();
/** @type {Map<string, Set<string>>} */
const roomAssets = new Map();
/** 未完成的上传：uploadId → 上传状态（内存态，进程重启后从头来） */
const uploads = new Map();
let assetSeq = 0;
/**
 * 房间表（可见域）：房间 id 稳定，随房间状态落盘。
 * @type {Map<string, {id: string, name: string, categoryId: string, createdBy: string,
 *   passHash: string, passSalt: string,
 *   members: Set<string>, blocked: Set<string>, createdAt: number}>}
 */
const rooms = new Map();
/**
 * 房间分类：仅用于分组与排序（不承载任何权限），由管理员维护，随房间状态落盘。
 * @type {{id: string, name: string, createdAt: number}[]}
 */
const categories = [];
/** 封禁名单（设备 id）：连接时拒绝（4007），落盘保留 */
const banned = new Set();
let roomSeq = 0;
let categorySeq = 0;
/**
 * 房间共享记忆（中继唯一权威存储）：memories 为条目 id → 条目，
 * memoryByRoom 维护房间 → 条目 id 集合，加速房间内遍历与级联删除。
 * @type {Map<string, object>}
 */
const memories = new Map();
/** @type {Map<string, Set<string>>} */
const memoryByRoom = new Map();
let memorySeq = 0;
/** 记忆写入限流：设备 id → 最近写入时间戳列表 */
const memoryWrites = new Map();
let seq = 0;
let shuttingDown = false;
/** @type {ReturnType<typeof setInterval> | undefined} */
let heartbeatTimer;

/** 恒定时间比较，避免令牌被逐字节试探 */
function tokenMatches(header) {
  if (!TOKEN) {
    return true;
  }
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${TOKEN}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function remoteOf(req) {
  return req.socket?.remoteAddress || '(unknown)';
}

/** 经 Cloudflare 隧道接入时，真实客户端 IP 在 CF-Connecting-IP 头里；本地/直连时退回 socket 地址 */
function clientIpOf(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) {
    return cf;
  }
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || remoteOf(req);
}

/**
 * 本机可用的局域网 IPv4 地址。中继监听 0.0.0.0 时只暴露 HTTP/WS 端口，
 * 对外必须由 TLS 反向代理或隧道转成 wss://；这里只打印监听地址供部署核对，
 * 不再生成明文 WebSocket 接入地址。
 */
function lanAddresses() {
  const out = [];
  let ifaces;
  try {
    ifaces = os.networkInterfaces();
  } catch (err) {
    // 受限沙箱（例如 unit 缺少 AF_NETLINK）下枚举网卡会抛 EAFNOSUPPORT
    // （errno 97，Node 报 ERR_SYSTEM_ERROR）。这只是启动日志里的诊断信息，
    // 不应让整个中继启动失败。
    log('warn', '无法枚举本机网卡，跳过局域网地址提示', { error: err.message });
    return out;
  }
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        out.push({ iface: name, address: `${addr.address}:${PORT}` });
      }
    }
  }
  return out;
}

/** 全中继消息总数（健康检查用；不暴露任何 id） */
function messageCount() {
  let total = 0;
  for (const log of roomLogs.values()) {
    total += log.messages.length;
  }
  return total;
}

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

/** 恒定时间比较（字符串），避免管理令牌被逐字节试探 */
function timingSafeEqualStr(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 版本号归一化：忽略 -testN / -testN.M 后缀，测试包与正式包视为同一版本 */
function normalizeVersion(value) {
  return String(value || '').trim().replace(/-test[\d.]+$/i, '');
}

/**
 * 客户端类型（握手头 x-client-kind）：未知/缺省一律按 extension 处理。
 * 手机端支持已移除，当前只接受 extension / dsh。
 */
const CLIENT_KINDS = new Set(['extension', 'dsh']);
function normalizeClientKind(value) {
  const kind = String(value || '').trim().toLowerCase();
  return CLIENT_KINDS.has(kind) ? kind : 'extension';
}

function loadBans() {
  try {
    const raw = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      for (const id of raw) {
        if (typeof id === 'string' && id) {
          banned.add(id);
        }
      }
    }
    log('info', `已载入封禁名单`, { count: banned.size, file: BAN_FILE });
  } catch {
    // 文件不存在或不可读：从空名单开始（首启/首部署的正常路径）
  }
}

function saveBans() {
  try {
    fs.writeFileSync(BAN_FILE, `${JSON.stringify([...banned], null, 2)}\n`);
  } catch (err) {
    log('warn', '封禁名单写入失败（本次仅内存生效，重启会丢失）', { file: BAN_FILE, error: err.message });
  }
}

function newRoomId() {
  return `r${Date.now().toString(36)}${(++roomSeq).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

function newCategoryId() {
  return `c${Date.now().toString(36)}${(++categorySeq).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

/** 房间状态（分类 + 房间 + 成员 / 禁止名单）：任何变更后立即原子落盘（人工操作，频率低） */
function saveState() {
  const data = {
    version: STATE_VERSION,
    categories,
    rooms: [...rooms.values()].map(room => ({
      id: room.id,
      name: room.name,
      categoryId: room.categoryId,
      createdBy: room.createdBy,
      passSalt: room.passSalt,
      passHash: room.passHash,
      members: [...room.members],
      blocked: [...room.blocked],
      createdAt: room.createdAt,
    })),
  };
  try {
    // 先写临时文件再改名：进程中途退出也不会留下半个 JSON
    const tmp = `${ROOMS_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, ROOMS_FILE);
    return true;
  } catch (err) {
    log('warn', '房间状态写入失败（本次仅内存生效，重启会丢失）', { file: ROOMS_FILE, error: err.message });
    return false;
  }
}

/** 载入房间状态；文件损坏时改名备份后从空状态开始，绝不静默丢数据 */
function loadState() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      log('info', '房间状态文件不存在，从空状态开始', { file: ROOMS_FILE });
      return;
    }
    const backup = `${ROOMS_FILE}.bad-${Date.now()}`;
    try {
      fs.renameSync(ROOMS_FILE, backup);
      log('error', '房间状态文件无法解析，已改名备份后从空状态开始', { file: ROOMS_FILE, backup, error: err.message });
    } catch (renameErr) {
      log('error', '房间状态文件无法解析且备份失败，从空状态开始', { file: ROOMS_FILE, error: renameErr.message });
    }
    return;
  }
  if (Array.isArray(raw?.categories)) {
    for (const category of raw.categories) {
      if (typeof category?.id === 'string' && category.id && typeof category?.name === 'string' && category.name) {
        categories.push({ id: category.id, name: category.name, createdAt: Number(category.createdAt) || Date.now() });
      }
    }
  }
  if (Array.isArray(raw?.rooms)) {
    for (const room of raw.rooms) {
      if (typeof room?.id !== 'string' || !room.id || typeof room?.name !== 'string' || !room.name) {
        continue;
      }
      rooms.set(room.id, {
        id: room.id,
        name: room.name,
        categoryId: typeof room.categoryId === 'string' ? room.categoryId : '',
        createdBy: typeof room.createdBy === 'string' ? room.createdBy : '',
        passSalt: typeof room.passSalt === 'string' ? room.passSalt : '',
        passHash: typeof room.passHash === 'string' ? room.passHash : '',
        members: new Set(Array.isArray(room.members) ? room.members.filter(member => typeof member === 'string' && member) : []),
        blocked: new Set(Array.isArray(room.blocked) ? room.blocked.filter(member => typeof member === 'string' && member) : []),
        createdAt: Number(room.createdAt) || Date.now(),
      });
    }
  }
  // 归类信息指向不存在的分类时归为「未分类」，避免界面出现悬空分组
  const known = new Set(categories.map(category => category.id));
  for (const room of rooms.values()) {
    if (room.categoryId && !known.has(room.categoryId)) {
      room.categoryId = '';
    }
  }
  log('info', '已载入房间状态', { rooms: rooms.size, categories: categories.length, file: ROOMS_FILE });
}

// ---------------------------------------------------------------------------
// 房间消息：中继是唯一权威（定序 / 幂等 / 待回复 / 已读 / 永久保留）
// ---------------------------------------------------------------------------

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 房间 id / 资产 id 只允许中继签发的字符集，避免任何外部值参与路径拼接 */
const SAFE_PATH_ID = /^[A-Za-z0-9_-]{1,128}$/;

function safePathId(value, label) {
  const text = String(value || '');
  if (!SAFE_PATH_ID.test(text)) {
    throw new Error(`${label}不合法`);
  }
  return text;
}

/**
 * 清理旧数据时使用的路径片段：允许历史版本生成的非常规 id，
 * 但仍拒绝分隔符、控制字符与 "." / ".."，避免清理动作本身逃出基础目录。
 */
function legacyPathId(value, label) {
  const text = String(value || '');
  if (!text || text === '.' || text === '..' || /[\u0000-\u001f\\/:*?"<>|]/.test(text)) {
    throw new Error(`${label}不合法`);
  }
  return text;
}

function safeSha256(value) {
  const text = String(value || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(text)) {
    throw new Error('文件摘要不合法');
  }
  return text;
}

function newServerMessageId(prefix = 'm') {
  return `${prefix}${Date.now().toString(36)}${(++seq).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

function messageLogPath(roomId) {
  return path.join(MESSAGES_DIR, `${safePathId(roomId, '房间 id')}.jsonl`);
}

function roomLog(roomId) {
  let log = roomLogs.get(roomId);
  if (!log) {
    log = { messages: [], byId: new Map(), pending: new Map(), repliesByTarget: new Map() };
    roomLogs.set(roomId, log);
  }
  return log;
}

function pendingPath(roomId) {
  return path.join(PENDING_DIR, `${safePathId(roomId, '房间 id')}.json`);
}

function messageLogPathForCleanup(roomId) {
  return path.join(MESSAGES_DIR, `${legacyPathId(roomId, '房间 id')}.jsonl`);
}

function pendingPathForCleanup(roomId) {
  return path.join(PENDING_DIR, `${legacyPathId(roomId, '房间 id')}.json`);
}

function roomDirPathForCleanup(roomId) {
  return path.join(FILES_DIR, legacyPathId(roomId, '房间 id'));
}

function assetBlobPathForCleanup(roomId, sha256) {
  return path.join(FILES_DIR, legacyPathId(roomId, '房间 id'), safeSha256(sha256));
}

/**
 * 持久化房间的待回复快照。
 * 之所以不能只靠消息日志 + 当前成员重建：成员离开时其回复义务已被清除，
 * 之后又重新加入（或中继重启）时，重建会把已经免除的义务又加回来。
 */
function savePendingState(roomId) {
  const logData = roomLogs.get(roomId);
  if (!logData) {
    return false;
  }
  const pending = {};
  for (const [messageId, members] of logData.pending) {
    pending[messageId] = [...members];
  }
  try {
    ensureDir(PENDING_DIR);
    const tmp = `${pendingPath(roomId)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, pending }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, pendingPath(roomId));
    return true;
  } catch (err) {
    log('warn', '待回复快照写入失败（重启后可能按成员关系重建）', { roomId, error: err.message });
    return false;
  }
}

function loadPendingState(roomId) {
  try {
    const raw = JSON.parse(fs.readFileSync(pendingPath(roomId), 'utf8'));
    const pending = new Map();
    const source = raw && typeof raw.pending === 'object' && raw.pending ? raw.pending : {};
    for (const [messageId, members] of Object.entries(source)) {
      if (typeof messageId !== 'string' || !Array.isArray(members)) {
        continue;
      }
      const set = new Set(members.filter(member => typeof member === 'string' && member));
      if (set.size > 0) {
        pending.set(messageId, set);
      }
    }
    return pending;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log('warn', '待回复快照无法解析，按消息与成员关系重建', { roomId, error: err.message });
    }
    return null;
  }
}

function deletePendingState(roomId, legacy = false) {
  try {
    fs.rmSync(legacy ? pendingPathForCleanup(roomId) : pendingPath(roomId), { force: true });
  } catch (err) {
    log('warn', '删除待回复快照失败', { roomId, error: err.message });
  }
}

/** 对外消息（去掉内部字段，字段名与 src/protocol.ts 的 RoomMessage 对齐） */
function publicMessage(record) {
  if (!record) {
    return undefined;
  }
  return {
    id: record.id,
    roomId: record.roomId,
    seq: record.seq,
    ts: record.ts,
    from: record.from,
    text: record.text,
    ...(record.snippet ? { snippet: record.snippet } : {}),
    ...(record.snippetLanguage ? { snippetLanguage: record.snippetLanguage } : {}),
    ...(record.intent ? { intent: record.intent } : {}),
    ...(record.mentions && record.mentions.length ? { mentions: [...record.mentions] } : {}),
    ...(record.replyTo ? { replyTo: record.replyTo } : {}),
    ...(record.assetRefs && record.assetRefs.length ? { assetRefs: [...record.assetRefs] } : {}),
    kind: record.kind,
  };
}

/**
 * 追加一条房间消息：分配 seq / ts、落盘、维护待回复与回复索引。
 * mentions 非空 = 被 @ 的成员各产生一条待回复；空 = 通知类。
 * replyTo 的回复只清除"回复者自己"的待回复，不继承原消息的 @。
 */
function appendMessageRecord(room, input, from) {
  const logData = roomLog(room.id);
  const seqNo = logData.messages.length > 0 ? logData.messages[logData.messages.length - 1].seq + 1 : 1;
  const record = {
    id: String(input.id),
    roomId: room.id,
    seq: seqNo,
    ts: Date.now(),
    from,
    text: typeof input.text === 'string' ? input.text.slice(0, MESSAGE_TEXT_MAX) : '',
    ...(typeof input.snippet === 'string' && input.snippet
      ? { snippet: input.snippet.slice(0, MESSAGE_TEXT_MAX) }
      : {}),
    ...(typeof input.snippetLanguage === 'string' && input.snippetLanguage
      ? { snippetLanguage: input.snippetLanguage.slice(0, 40) }
      : {}),
    ...(input.intent === 'task' ? { intent: 'task' } : {}),
    mentions: Array.isArray(input.mentions)
      ? [...new Set(input.mentions.filter(x => typeof x === 'string' && x))]
      : [],
    ...(typeof input.replyTo === 'string' && input.replyTo ? { replyTo: input.replyTo } : {}),
    assetRefs: Array.isArray(input.assetRefs) ? input.assetRefs.filter(x => typeof x === 'string' && x) : [],
    kind: input.kind === 'asset-share' || input.kind === 'asset-revoke' || input.kind === 'system'
      ? input.kind
      : 'message',
  };
  // 先落盘再进内存：写失败时绝不 ack / 广播一条重启后会消失的消息
  try {
    ensureDir(MESSAGES_DIR);
    fs.appendFileSync(messageLogPath(room.id), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (err) {
    throw new Error(`消息日志写入失败：${err.message}`);
  }
  logData.messages.push(record);
  logData.byId.set(record.id, record);
  if (record.mentions.length > 0) {
    logData.pending.set(record.id, new Set(record.mentions));
  }
  if (record.replyTo) {
    const target = logData.pending.get(record.replyTo);
    if (target) {
      target.delete(from);
      if (target.size === 0) {
        logData.pending.delete(record.replyTo);
      }
    }
    let byMember = logData.repliesByTarget.get(record.replyTo);
    if (!byMember) {
      byMember = new Map();
      logData.repliesByTarget.set(record.replyTo, byMember);
    }
    if (!byMember.has(from)) {
      byMember.set(from, record.id);
    }
  }
  savePendingState(room.id);
  return record;
}

/** 单条消息的权威状态：待回复成员与已收到的回复 */
function messageInfo(room, record) {
  const log = roomLog(room.id);
  const pending = log.pending.get(record.id);
  const replies = [];
  const byMember = log.repliesByTarget.get(record.id);
  if (byMember) {
    for (const messageId of byMember.values()) {
      const reply = log.byId.get(messageId);
      if (reply) {
        replies.push(publicMessage(reply));
      }
    }
  }
  replies.sort((a, b) => a.seq - b.seq);
  return {
    message: publicMessage(record),
    pendingMembers: pending ? [...pending] : [],
    replies,
  };
}

function readCursorOf(deviceId, roomId) {
  return readCursors.get(`${deviceId}\0${roomId}`) || 0;
}

/**
 * 未读计数缓存：房间永久保留历史，不能每来一条消息就从头扫一遍。
 * 以 (viewer, readSeq, uptoSeq) 为界增量累加；读游标变化或消息被清空时重算。
 */
const unreadCache = new Map();

function clearUnreadCache(roomId) {
  for (const key of [...unreadCache.keys()]) {
    if (key.endsWith(`\0${roomId}`)) {
      unreadCache.delete(key);
    }
  }
}

/** 二分查找第一条 seq > afterSeq 的消息下标（messages 按 seq 升序） */
function firstMessageAfterSeq(messages, afterSeq) {
  let lo = 0;
  let hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (messages[mid].seq <= afterSeq) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** 二分查找第一条 seq >= beforeSeq 的消息下标 */
function firstMessageAtOrAfterSeq(messages, beforeSeq) {
  let lo = 0;
  let hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (messages[mid].seq < beforeSeq) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function countUnread(room, viewerId) {
  const log = roomLog(room.id);
  const cursor = readCursorOf(viewerId, room.id);
  const lastSeq = log.messages.length > 0 ? log.messages[log.messages.length - 1].seq : 0;
  const key = `${viewerId}\0${room.id}`;
  const cached = unreadCache.get(key);
  if (cached && cached.cursor === cursor && cached.uptoSeq <= lastSeq) {
    let count = cached.count;
    const start = firstMessageAfterSeq(log.messages, cached.uptoSeq);
    for (let i = start; i < log.messages.length; i += 1) {
      if (log.messages[i].from !== viewerId) {
        count += 1;
      }
    }
    unreadCache.set(key, { cursor, uptoSeq: lastSeq, count });
    return count;
  }
  let count = 0;
  for (let i = firstMessageAfterSeq(log.messages, cursor); i < log.messages.length; i += 1) {
    if (log.messages[i].from !== viewerId) {
      count += 1;
    }
  }
  unreadCache.set(key, { cursor, uptoSeq: lastSeq, count });
  return count;
}

function countMustReply(room, viewerId) {
  const log = roomLog(room.id);
  let count = 0;
  for (const pending of log.pending.values()) {
    if (pending.has(viewerId)) {
      count += 1;
    }
  }
  return count;
}

function countAwaiting(room, viewerId) {
  const log = roomLog(room.id);
  let count = 0;
  for (const [messageId, pending] of log.pending) {
    const msg = log.byId.get(messageId);
    if (msg && msg.from === viewerId && pending.size > 0) {
      count += 1;
    }
  }
  return count;
}

function lastMessageOf(room) {
  const log = roomLog(room.id);
  const last = log.messages[log.messages.length - 1];
  if (!last) {
    return undefined;
  }
  return {
    id: last.id,
    seq: last.seq,
    from: last.from,
    ts: last.ts,
    kind: last.kind,
    text: (last.text || '').slice(0, 80),
  };
}

/** 载入消息日志；房间已不存在（解散残留）的文件不载入 */
function loadMessages() {
  ensureDir(MESSAGES_DIR);
  let files = [];
  try {
    files = fs.readdirSync(MESSAGES_DIR).filter(name => name.endsWith('.jsonl'));
  } catch (err) {
    log('warn', '无法读取消息目录，从空日志开始', { dir: MESSAGES_DIR, error: err.message });
    return;
  }
  let total = 0;
  for (const name of files) {
    const roomId = name.slice(0, -'.jsonl'.length);
    const room = rooms.get(roomId);
    if (!room) {
      continue;
    }
    const logData = roomLog(roomId);
    let text = '';
    try {
      text = fs.readFileSync(path.join(MESSAGES_DIR, name), 'utf8');
    } catch (err) {
      log('warn', '读取房间消息失败，跳过', { roomId, error: err.message });
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) {
        continue;
      }
      let raw;
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      if (!raw || typeof raw.id !== 'string' || !raw.id || logData.byId.has(raw.id)) {
        continue;
      }
      const record = {
        id: raw.id,
        roomId,
        seq: Number.isInteger(raw.seq) ? raw.seq : logData.messages.length + 1,
        ts: Number(raw.ts) || Date.now(),
        from: typeof raw.from === 'string' ? raw.from : '',
        text: typeof raw.text === 'string' ? raw.text : '',
        ...(typeof raw.snippet === 'string' && raw.snippet ? { snippet: raw.snippet } : {}),
        ...(typeof raw.snippetLanguage === 'string' && raw.snippetLanguage
          ? { snippetLanguage: raw.snippetLanguage }
          : {}),
        ...(raw.intent === 'task' ? { intent: 'task' } : {}),
        mentions: Array.isArray(raw.mentions) ? raw.mentions.filter(x => typeof x === 'string' && x) : [],
        ...(typeof raw.replyTo === 'string' && raw.replyTo ? { replyTo: raw.replyTo } : {}),
        assetRefs: Array.isArray(raw.assetRefs) ? raw.assetRefs.filter(x => typeof x === 'string' && x) : [],
        kind: raw.kind === 'asset-share' || raw.kind === 'asset-revoke' || raw.kind === 'system'
          ? raw.kind
          : 'message',
      };
      logData.messages.push(record);
      logData.byId.set(record.id, record);
      total += 1;
    }
    logData.messages.sort((a, b) => a.seq - b.seq);

    // 待回复状态优先使用 sidecar：成员离开/被移出时清除的义务不能靠“当前成员”重建回来。
    // 若 sidecar 比消息日志旧（上次写入失败），回退到按消息 + 成员重建。
    let pendingMtime = 0;
    let logMtime = 0;
    try {
      pendingMtime = fs.statSync(pendingPath(roomId)).mtimeMs;
    } catch {
      // 首次启动/旧数据：没有 sidecar
    }
    try {
      logMtime = fs.statSync(path.join(MESSAGES_DIR, name)).mtimeMs;
    } catch {
      // 忽略：没有日志文件时按空前缀处理
    }
    const persisted = pendingMtime > 0 && pendingMtime >= logMtime ? loadPendingState(roomId) : null;

    if (persisted !== null) {
      for (const messageId of [...persisted.keys()]) {
        if (!logData.byId.has(messageId)) {
          persisted.delete(messageId);
        }
      }
      logData.pending = persisted;
    } else {
      for (const record of logData.messages) {
        if (record.mentions.length === 0) {
          continue;
        }
        const pending = new Set(record.mentions.filter(member => room.members.has(member)));
        if (pending.size > 0) {
          logData.pending.set(record.id, pending);
        }
      }
    }

    // 回复索引总是从日志重建；待回复的清除只由 sidecar 或下面的回退逻辑负责
    for (const record of logData.messages) {
      if (!record.replyTo) {
        continue;
      }
      if (persisted === null) {
        const pending = logData.pending.get(record.replyTo);
        if (pending) {
          pending.delete(record.from);
          if (pending.size === 0) {
            logData.pending.delete(record.replyTo);
          }
        }
      }
      let byMember = logData.repliesByTarget.get(record.replyTo);
      if (!byMember) {
        byMember = new Map();
        logData.repliesByTarget.set(record.replyTo, byMember);
      }
      if (!byMember.has(record.from)) {
        byMember.set(record.from, record.id);
      }
    }
    if (persisted === null) {
      savePendingState(roomId);
    }
  }
  log('info', '已载入房间消息日志', { rooms: roomLogs.size, messages: total, dir: MESSAGES_DIR });
}

/** 成员退出/被移出房间：其未回复的 @ 不再阻塞发送方 */
function removeMemberFromPending(roomId, memberId) {
  const log = roomLogs.get(roomId);
  if (!log) {
    return;
  }
  for (const [messageId, pending] of [...log.pending.entries()]) {
    if (pending.delete(memberId) && pending.size === 0) {
      log.pending.delete(messageId);
    }
  }
  savePendingState(roomId);
}

/** 向房间在线成员广播一条消息（信封 kind 恒为 message，业务类型放 messageKind） */
function broadcastRoomMessage(room, record) {
  const text = JSON.stringify({
    ...publicMessage(record),
    v: RELAY_VERSION,
    kind: 'message',
    to: 'room',
    messageKind: record.kind,
  });
  for (const member of room.members) {
    const ws = peers.get(member);
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(text);
    }
  }
}

function sendAck(ws, req, fields) {
  send(ws, {
    v: RELAY_VERSION,
    kind: 'ack',
    id: `ack-${++seq}`,
    from: 'server',
    to: req.from,
    ts: Date.now(),
    refId: req.id,
    ok: true,
    ...fields,
  });
}

function rejectEnvelope(ws, req, error) {
  send(ws, {
    v: RELAY_VERSION,
    kind: 'error',
    id: `err-${++seq}`,
    from: 'server',
    to: req.from,
    ts: Date.now(),
    refId: typeof req.id === 'string' ? req.id : '',
    error,
  });
}

// ---------------------------------------------------------------------------
// 房间共享资产：文件本体在中继（按房间隔离、content-addressed、永久保留）
// ---------------------------------------------------------------------------

function newAssetId() {
  return `a${Date.now().toString(36)}${(++assetSeq).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

function assetBlobPath(roomId, sha256) {
  return path.join(FILES_DIR, safePathId(roomId, '房间 id'), safeSha256(sha256));
}

function assetPublic(asset) {
  return {
    assetId: asset.assetId,
    roomId: asset.roomId,
    name: asset.name,
    size: asset.size,
    sha256: asset.sha256,
    owner: asset.owner,
    createdAt: asset.createdAt,
    ...(asset.messageId ? { messageId: asset.messageId } : {}),
    ...(asset.revoked ? { revoked: { ...asset.revoked } } : {}),
  };
}

function saveAssets() {
  try {
    ensureDir(path.dirname(ASSETS_FILE));
    const tmp = `${ASSETS_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({
      version: 1,
      assets: [...assets.values()].map(assetPublic),
    }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, ASSETS_FILE);
  } catch (err) {
    log('error', '资产元数据写入失败', { file: ASSETS_FILE, error: err.message });
    throw new Error(`资产元数据写入失败：${err.message}`);
  }
}

function loadAssets() {
  try {
    const raw = JSON.parse(fs.readFileSync(ASSETS_FILE, 'utf8'));
    for (const asset of Array.isArray(raw?.assets) ? raw.assets : []) {
      if (typeof asset?.assetId !== 'string' || !asset.assetId) {
        continue;
      }
      const rec = {
        assetId: asset.assetId,
        roomId: String(asset.roomId || ''),
        name: String(asset.name || '').slice(0, 200),
        size: Number(asset.size) || 0,
        sha256: String(asset.sha256 || ''),
        owner: String(asset.owner || ''),
        createdAt: Number(asset.createdAt) || Date.now(),
        ...(typeof asset.messageId === 'string' && asset.messageId ? { messageId: asset.messageId } : {}),
        ...(asset.revoked && typeof asset.revoked === 'object'
          ? { revoked: { by: String(asset.revoked.by || ''), at: Number(asset.revoked.at) || Date.now() } }
          : {}),
      };
      if (!rec.roomId) {
        continue;
      }
      assets.set(rec.assetId, rec);
      let set = roomAssets.get(rec.roomId);
      if (!set) {
        set = new Set();
        roomAssets.set(rec.roomId, set);
      }
      set.add(rec.assetId);
    }
    log('info', '已载入房间资产元数据', { assets: assets.size, file: ASSETS_FILE });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log('warn', '资产元数据无法解析，从空状态开始', { file: ASSETS_FILE, error: err.message });
    }
  }
}

function saveCursors() {
  try {
    ensureDir(path.dirname(CURSORS_FILE));
    const rows = [...readCursors.entries()].map(([key, seqNo]) => {
      const idx = key.indexOf('\0');
      return { deviceId: key.slice(0, idx), roomId: key.slice(idx + 1), seq: seqNo };
    });
    const tmp = `${CURSORS_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, cursors: rows }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, CURSORS_FILE);
  } catch (err) {
    log('error', '已读游标写入失败', { file: CURSORS_FILE, error: err.message });
    throw new Error(`已读游标写入失败：${err.message}`);
  }
}

function loadCursors() {
  try {
    const raw = JSON.parse(fs.readFileSync(CURSORS_FILE, 'utf8'));
    for (const row of Array.isArray(raw?.cursors) ? raw.cursors : []) {
      if (typeof row?.deviceId !== 'string' || typeof row?.roomId !== 'string') {
        continue;
      }
      readCursors.set(`${row.deviceId}\0${row.roomId}`, Number(row.seq) || 0);
    }
    log('info', '已载入已读游标', { count: readCursors.size, file: CURSORS_FILE });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log('warn', '已读游标无法解析，从空状态开始', { file: CURSORS_FILE, error: err.message });
    }
  }
}

function listAssets(roomId, includeRevoked = false) {
  const set = roomAssets.get(roomId);
  if (!set) {
    return [];
  }
  const out = [];
  for (const assetId of set) {
    const asset = assets.get(assetId);
    if (!asset) {
      continue;
    }
    if (!includeRevoked && asset.revoked) {
      continue;
    }
    out.push(assetPublic(asset));
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

function createAsset(room, owner, meta, messageId, note) {
  const recordId = typeof messageId === 'string' && messageId ? messageId : newServerMessageId('as');
  const asset = {
    assetId: newAssetId(),
    roomId: room.id,
    name: String(meta.name || 'file').slice(0, 200),
    size: Number(meta.size) || 0,
    sha256: String(meta.sha256 || ''),
    owner,
    createdAt: Date.now(),
    messageId: recordId,
  };
  assets.set(asset.assetId, asset);
  let set = roomAssets.get(room.id);
  if (!set) {
    set = new Set();
    roomAssets.set(room.id, set);
  }
  set.add(asset.assetId);
  // 先保存资产元数据，再写共享事件：避免重启后出现“事件引用一个不存在的资产”
  try {
    saveAssets();
  } catch (err) {
    assets.delete(asset.assetId);
    roomAssets.get(room.id)?.delete(asset.assetId);
    throw err;
  }
  let record;
  try {
    record = appendMessageRecord(room, {
      id: recordId,
      text: typeof note === 'string' ? note : '',
      assetRefs: [asset.assetId],
      kind: 'asset-share',
    }, owner);
  } catch (err) {
    assets.delete(asset.assetId);
    roomAssets.get(room.id)?.delete(asset.assetId);
    try {
      saveAssets();
    } catch {
      // 回滚元数据也失败：保留日志，后续由管理员清理
    }
    throw err;
  }
  broadcastRoomMessage(room, record);
  return { asset, record };
}

function deleteAsset(asset, by) {
  if (!asset || asset.revoked) {
    return false;
  }
  const previous = asset.revoked;
  asset.revoked = { by, at: Date.now() };
  // 元数据先落盘；写失败则不报告“取消共享成功”
  try {
    saveAssets();
  } catch (err) {
    if (previous) {
      asset.revoked = previous;
    } else {
      delete asset.revoked;
    }
    throw err;
  }
  const room = rooms.get(asset.roomId);
  if (room) {
    try {
      const record = appendMessageRecord(room, {
        id: newServerMessageId('ar'),
        text: asset.name,
        assetRefs: [asset.assetId],
        kind: 'asset-revoke',
      }, by);
      broadcastRoomMessage(room, record);
    } catch (err) {
      log('warn', '取消共享已生效，但时间线事件写入失败', { assetId: asset.assetId, error: err.message });
    }
  }
  // 同房间没有其它未撤销资产引用同一 blob 时删除文件本体
  const stillUsed = [...(roomAssets.get(asset.roomId) || [])].some(assetId => {
    const other = assets.get(assetId);
    return other && other.assetId !== asset.assetId && !other.revoked && other.sha256 === asset.sha256;
  });
  if (!stillUsed) {
    try {
      fs.rmSync(assetBlobPath(asset.roomId, asset.sha256), { force: true });
    } catch (err) {
      log('warn', '删除资产文件失败', { assetId: asset.assetId, error: err.message });
    }
  }
  return true;
}

/** 管理员彻底清理资产：删除元数据与文件本体，并留下一条取消共享事件 */
function purgeAsset(asset, by) {
  if (!asset) {
    return false;
  }
  const room = rooms.get(asset.roomId);
  const snapshot = { ...asset };
  assets.delete(asset.assetId);
  roomAssets.get(asset.roomId)?.delete(asset.assetId);
  try {
    saveAssets();
  } catch (err) {
    assets.set(snapshot.assetId, snapshot);
    let set = roomAssets.get(snapshot.roomId);
    if (!set) {
      set = new Set();
      roomAssets.set(snapshot.roomId, set);
    }
    set.add(snapshot.assetId);
    throw err;
  }
  const stillUsed = [...(roomAssets.get(snapshot.roomId) || [])].some(assetId => {
    const other = assets.get(assetId);
    return other && other.assetId !== snapshot.assetId && !other.revoked && other.sha256 === snapshot.sha256;
  });
  if (!stillUsed) {
    try {
      fs.rmSync(assetBlobPath(snapshot.roomId, snapshot.sha256), { force: true });
    } catch (err) {
      log('warn', '清理资产文件失败', { assetId: snapshot.assetId, error: err.message });
    }
  }
  if (room) {
    try {
      const record = appendMessageRecord(room, {
        id: newServerMessageId('ar'),
        text: snapshot.name,
        assetRefs: [snapshot.assetId],
        kind: 'asset-revoke',
      }, by);
      broadcastRoomMessage(room, record);
    } catch (err) {
      log('warn', '资产已清理，但时间线事件写入失败', { assetId: snapshot.assetId, error: err.message });
    }
  }
  return true;
}

/** 房间解散 / 管理员清理：删除消息日志、资产与游标 */
function purgeRoomData(roomId) {
  const roomLogData = roomLogs.get(roomId);
  const messages = roomLogData ? roomLogData.messages.length : 0;
  try {
    fs.rmSync(messageLogPathForCleanup(roomId), { force: true });
  } catch (err) {
    throw new Error(`删除消息日志失败：${err.message}`);
  }
  roomLogs.delete(roomId);
  clearUnreadCache(roomId);
  deletePendingState(roomId, true);
  const assetIds = [...(roomAssets.get(roomId) || [])];
  const errors = [];
  for (const assetId of assetIds) {
    const asset = assets.get(assetId);
    if (!asset) {
      continue;
    }
    try {
      fs.rmSync(assetBlobPathForCleanup(roomId, asset.sha256), { force: true });
    } catch (err) {
      errors.push(`资产 ${assetId}：${err.message}`);
    }
    assets.delete(assetId);
  }
  roomAssets.delete(roomId);
  try {
    fs.rmSync(roomDirPathForCleanup(roomId), { recursive: true, force: true });
  } catch (err) {
    errors.push(`资产目录：${err.message}`);
  }
  for (const key of [...readCursors.keys()]) {
    if (key.endsWith(`\0${roomId}`)) {
      readCursors.delete(key);
    }
  }
  saveAssets();
  saveCursors();
  if (errors.length > 0) {
    throw new Error(`房间数据已从状态中删除，但部分文件清理失败：${errors.join('；')}`);
  }
  return { messages, assets: assetIds.length };
}

/** 只清空某个房间的消息日志（保留资产与房间本身），并重置该房间的已读游标 */
function purgeRoomMessagesOnly(roomId) {
  const roomLogData = roomLogs.get(roomId);
  const count = roomLogData ? roomLogData.messages.length : 0;
  try {
    fs.rmSync(messageLogPathForCleanup(roomId), { force: true });
  } catch (err) {
    throw new Error(`删除消息日志失败：${err.message}`);
  }
  roomLogs.delete(roomId);
  clearUnreadCache(roomId);
  deletePendingState(roomId, true);
  for (const key of [...readCursors.keys()]) {
    if (key.endsWith(`\0${roomId}`)) {
      readCursors.delete(key);
    }
  }
  saveCursors();
  return count;
}

/** 通知房间成员：该房间消息已被清空，客户端应丢弃本地缓存并重置同步游标 */
function broadcastRoomPurge(roomId) {
  const room = rooms.get(roomId);
  if (!room) {
    return;
  }
  const payload = {
    v: RELAY_VERSION,
    kind: 'room',
    id: `purge-${++seq}`,
    from: 'server',
    to: '*',
    ts: Date.now(),
    op: 'purged',
    payload: { roomId },
  };
  const text = JSON.stringify(payload);
  for (const member of room.members) {
    const ws = peers.get(member);
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(text);
    }
  }
}

// ---------------------------------------------------------------------------
// 共享记忆：中继是唯一权威存储（权限 / 乐观锁 / 词法检索 / 生命周期都在服务端）
// ---------------------------------------------------------------------------

function newMemoryId() {
  return `mem${Date.now().toString(36)}${(++memorySeq).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

function memoryRoomSet(roomId) {
  let set = memoryByRoom.get(roomId);
  if (!set) {
    set = new Set();
    memoryByRoom.set(roomId, set);
  }
  return set;
}

function memoryIndexAdd(entry) {
  memories.set(entry.id, entry);
  memoryRoomSet(entry.roomId).add(entry.id);
}

function memoryIndexRemove(entryId) {
  const entry = memories.get(entryId);
  if (!entry) {
    return;
  }
  memories.delete(entryId);
  const set = memoryByRoom.get(entry.roomId);
  if (set) {
    set.delete(entryId);
    if (set.size === 0) {
      memoryByRoom.delete(entry.roomId);
    }
  }
}

/** 删除某房间的全部记忆（房间解散时级联），返回删除条数 */
function purgeRoomMemories(roomId) {
  const set = memoryByRoom.get(roomId);
  if (!set) {
    return 0;
  }
  const count = set.size;
  for (const entryId of [...set]) {
    memories.delete(entryId);
  }
  memoryByRoom.delete(roomId);
  return count;
}

/** 房间内未删除的记忆条数（房间摘要用） */
function activeMemoryCount(roomId) {
  const set = memoryByRoom.get(roomId);
  if (!set) {
    return 0;
  }
  let count = 0;
  for (const entryId of set) {
    const entry = memories.get(entryId);
    if (entry && !entry.deleted) {
      count += 1;
    }
  }
  return count;
}

/** 房间记忆统计（管理员界面用） */
function memoryRoomStats(roomId) {
  const set = memoryByRoom.get(roomId);
  let total = 0;
  let deleted = 0;
  let bytes = 0;
  for (const entryId of set || []) {
    const entry = memories.get(entryId);
    if (!entry) {
      continue;
    }
    total += 1;
    if (entry.deleted) {
      deleted += 1;
    }
    bytes += Buffer.byteLength(entry.text, 'utf8');
  }
  return { total, active: total - deleted, deleted, bytes };
}

/** 记忆状态：任何变更后原子落盘（与 rooms.json 同一模式） */
function saveMemory() {
  const data = {
    version: MEMORY_STATE_VERSION,
    entries: [...memories.values()].map(entry => ({
      id: entry.id,
      roomId: entry.roomId,
      text: entry.text,
      tags: entry.tags,
      author: entry.author,
      createdAt: entry.createdAt,
      revision: entry.revision,
      updatedBy: entry.updatedBy,
      updatedAt: entry.updatedAt,
      ...(entry.sourceRequestId ? { sourceRequestId: entry.sourceRequestId } : {}),
      ...(entry.deleted ? { deleted: entry.deleted } : {}),
      history: entry.history,
    })),
  };
  try {
    const tmp = `${MEMORY_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, MEMORY_FILE);
  } catch (err) {
    log('warn', '记忆状态写入失败（本次仅内存生效，重启会丢失）', { file: MEMORY_FILE, error: err.message });
  }
}

/** 载入记忆状态；文件损坏时改名备份后从空状态开始，不静默丢数据 */
function loadMemory() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      log('info', '记忆状态文件不存在，从空状态开始', { file: MEMORY_FILE });
      return;
    }
    const backup = `${MEMORY_FILE}.bad-${Date.now()}`;
    try {
      fs.renameSync(MEMORY_FILE, backup);
      log('error', '记忆状态文件无法解析，已改名备份后从空状态开始', { file: MEMORY_FILE, backup, error: err.message });
    } catch (renameErr) {
      log('error', '记忆状态文件无法解析且备份失败，从空状态开始', { file: MEMORY_FILE, error: renameErr.message });
    }
    return;
  }
  if (Array.isArray(raw?.entries)) {
    for (const item of raw.entries) {
      if (typeof item?.id !== 'string' || !item.id || typeof item?.roomId !== 'string' || !item.roomId) {
        continue;
      }
      if (typeof item?.text !== 'string' || !item.text) {
        continue;
      }
      const history = Array.isArray(item.history)
        ? item.history
          .filter(version => version && typeof version.text === 'string')
          .slice(-MEMORY_HISTORY_MAX)
          .map(version => ({
            revision: Number(version.revision) || 1,
            by: typeof version.by === 'string' ? version.by : '',
            at: Number(version.at) || Date.now(),
            text: version.text.slice(0, MEMORY_TEXT_MAX),
            tags: Array.isArray(version.tags)
              ? version.tags.filter(tag => typeof tag === 'string').slice(0, MEMORY_TAG_MAX)
              : [],
          }))
        : [];
      memoryIndexAdd({
        id: item.id,
        roomId: item.roomId,
        text: item.text.slice(0, MEMORY_TEXT_MAX),
        tags: Array.isArray(item.tags)
          ? item.tags.filter(tag => typeof tag === 'string').slice(0, MEMORY_TAG_MAX)
          : [],
        author: typeof item.author === 'string' ? item.author : '',
        createdAt: Number(item.createdAt) || Date.now(),
        revision: Number(item.revision) || 1,
        updatedBy: typeof item.updatedBy === 'string'
          ? item.updatedBy
          : (typeof item.author === 'string' ? item.author : ''),
        updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
        ...(typeof item.sourceRequestId === 'string' && item.sourceRequestId
          ? { sourceRequestId: item.sourceRequestId }
          : {}),
        ...(item.deleted && typeof item.deleted === 'object'
          ? { deleted: { by: String(item.deleted.by ?? ''), at: Number(item.deleted.at) || Date.now() } }
          : {}),
        history,
      });
    }
  }
  // 所属房间已不存在（rooms.json 损坏 / 被手工改动等）的条目不可达：
  // 先把原 memory.json 另存一份再丢弃，避免后续写入用（几乎为空的）内存集合覆盖原文件造成不可逆丢失；
  // 备份失败时保留孤儿条目在内存中——宁可在文件里多留，也不静默丢数据。
  const orphanRoomIds = [...memoryByRoom.keys()].filter(roomId => !rooms.has(roomId));
  let orphaned = 0;
  if (orphanRoomIds.length > 0) {
    const backup = `${MEMORY_FILE}.orphaned-${Date.now()}`;
    try {
      fs.copyFileSync(MEMORY_FILE, backup);
      for (const roomId of orphanRoomIds) {
        orphaned += purgeRoomMemories(roomId);
      }
      log('warn', '记忆条目所属房间缺失：原文件已另存备份，孤儿条目已丢弃', { orphaned, backup });
    } catch (err) {
      log('error', '记忆条目所属房间缺失且备份失败：保留孤儿条目，避免覆盖丢失', {
        rooms: orphanRoomIds.length, file: MEMORY_FILE, error: err.message,
      });
    }
  }
  log('info', '已载入记忆状态', { entries: memories.size, rooms: memoryByRoom.size, orphaned, file: MEMORY_FILE });
}

/** 记忆条目对外视图：附房间名，可选附历史 */
function memoryView(entry, options = {}) {
  const room = rooms.get(entry.roomId);
  return {
    id: entry.id,
    roomId: entry.roomId,
    roomName: room ? room.name : '',
    text: entry.text,
    tags: entry.tags,
    author: entry.author,
    createdAt: entry.createdAt,
    revision: entry.revision,
    updatedBy: entry.updatedBy,
    updatedAt: entry.updatedAt,
    ...(entry.sourceRequestId ? { sourceRequestId: entry.sourceRequestId } : {}),
    ...(entry.deleted ? { deleted: entry.deleted } : {}),
    ...(options.withHistory ? { history: entry.history } : {}),
  };
}

/** 标签清洗：返回 undefined 表示格式不合法 */
function sanitizeMemoryTags(raw) {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const tags = [];
  for (const value of raw) {
    if (typeof value !== 'string') {
      return undefined;
    }
    const tag = value.trim().slice(0, MEMORY_TAG_LEN);
    if (tag && !tags.includes(tag)) {
      tags.push(tag);
    }
    if (tags.length > MEMORY_TAG_MAX) {
      return undefined;
    }
  }
  return tags;
}

/** 历史版本裁剪：最多 10 版、总量不超过 8 KB（超出丢最旧） */
function trimMemoryHistory(entry) {
  while (entry.history.length > MEMORY_HISTORY_MAX) {
    entry.history.shift();
  }
  let bytes = entry.history.reduce((total, version) => total + Buffer.byteLength(version.text || '', 'utf8'), 0);
  while (entry.history.length > 1 && bytes > MEMORY_HISTORY_BYTES) {
    bytes -= Buffer.byteLength(entry.history[0].text || '', 'utf8');
    entry.history.shift();
  }
}

/**
 * 记忆检索分词：ASCII 词 / 标识符保留原样，中文按 bigram。
 * 规范化：剥掉首尾标点（. + - $ # @），并把由 . / - / + 连接的段拆分索引（同时保留全串）——
 * 这样 `BIN512.` 能命中 `BIN512`、`qq341` 能命中 `qq341-b2d8`，且 `OrderService.pageSize` 仍可按整串精确命中。
 */
function memoryTokens(input) {
  const text = String(input || '').toLowerCase();
  const tokens = [];
  for (const match of text.match(/[a-z0-9_$#@.+-]+/g) || []) {
    const whole = match.replace(/^[.+\-$#@]+/, '').replace(/[.+\-$#@]+$/, '');
    if (!whole) {
      continue;
    }
    tokens.push(whole);
    if (/[.+-]/.test(whole)) {
      for (const part of whole.split(/[.+-]+/)) {
        if (part) {
          tokens.push(part);
        }
      }
    }
  }
  for (const run of text.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g) || []) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

/** 词法打分：正文命中 + 标签加权 + 短语 / 标识符加成 + 轻度时间衰减 */
function scoreMemory(entry, queryTokens, rawQuery) {
  const textLower = entry.text.toLowerCase();
  const counts = new Map();
  for (const token of memoryTokens(entry.text)) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  const tagTokens = new Set(memoryTokens(entry.tags.join(' ')));
  let score = 0;
  for (const token of new Set(queryTokens)) {
    if (counts.has(token)) {
      score += 1 + Math.min(counts.get(token), 3) * 0.2;
    }
    if (tagTokens.has(token)) {
      score += 2;
    }
  }
  if (score <= 0) {
    return 0;
  }
  const phrase = rawQuery.trim().toLowerCase();
  if (phrase.length >= 2 && textLower.includes(phrase)) {
    score += 3;
  }
  for (const token of new Set(queryTokens)) {
    if (token.length >= 4 && /[a-z]/.test(token) && counts.has(token)) {
      score += 1;
    }
  }
  // 轻度时间衰减：半衰期 90 天、最旧保留 75% 权重，避免旧知识被完全埋没
  const ageDays = Math.max(0, (Date.now() - entry.updatedAt) / 86400000);
  score *= 0.75 + 0.25 * Math.pow(0.5, ageDays / 90);
  return score;
}

/** 写入限流：每设备滑动窗口内最多 MEMORY_WRITE_LIMIT 次写操作 */
function memoryWriteAllowed(deviceId) {
  const now = Date.now();
  const recent = (memoryWrites.get(deviceId) || []).filter(ts => now - ts < MEMORY_WRITE_WINDOW_MS);
  if (recent.length >= MEMORY_WRITE_LIMIT) {
    memoryWrites.set(deviceId, recent);
    return false;
  }
  recent.push(now);
  memoryWrites.set(deviceId, recent);
  return true;
}

/**
 * 定位条目并校验请求者在条目所属房间中。
 * 成员侧操作（get/update/delete/restore）一律要求成员身份；管理页需要跨房间查看详情时，
 * 通过 admin 的 memory-get 显式传 allowAdmin，成员侧接口不再保留该例外。
 */
function memoryEntryFor(deviceId, entryId, allowAdmin = false) {
  const entry = typeof entryId === 'string' ? memories.get(entryId) : undefined;
  if (!entry) {
    return { error: '记忆不存在' };
  }
  const room = rooms.get(entry.roomId);
  if (!room) {
    return { error: '记忆所属房间不存在' };
  }
  if (!allowAdmin && !room.members.has(deviceId)) {
    return { error: '你不在该记忆所属的房间中' };
  }
  return { entry, room };
}

/** 房间密码：scrypt 加盐哈希，中继不落明文 */
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function setRoomPassword(room, password) {
  if (password) {
    room.passSalt = crypto.randomBytes(8).toString('hex');
    room.passHash = hashPassword(password, room.passSalt);
  } else {
    room.passSalt = '';
    room.passHash = '';
  }
}

function passwordMatches(room, password) {
  if (!room.passHash) {
    return true;
  }
  const given = Buffer.from(hashPassword(password || '', room.passSalt), 'hex');
  const expected = Buffer.from(room.passHash, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** 设备可见集合：只看得到自己所在房间的成员（含自己）；无房间 → 仅自己。管理令牌不豁免 */
function visibleIds(id) {
  const set = new Set([id]);
  for (const room of rooms.values()) {
    if (room.members.has(id)) {
      for (const member of room.members) {
        set.add(member);
      }
    }
  }
  return set;
}

/** 两台设备是否同处至少一个房间（消息与文件转发的准入条件） */
function shareRoom(a, b) {
  if (a === b) {
    return true;
  }
  for (const room of rooms.values()) {
    if (room.members.has(a) && room.members.has(b)) {
      return true;
    }
  }
  return false;
}

/**
 * 房间摘要：列表（名称 / 分类 / 人数 / 是否有密码）对所有设备可见，凭密码加入；
 * 成员明细仅同房间成员与管理员可见；禁止名单与被中继封禁的成员仅管理员可见。
 */
function roomSummary(room, viewerId, isAdmin) {
  const mine = room.members.has(viewerId);
  const logData = roomLog(room.id);
  return {
    id: room.id,
    name: room.name,
    categoryId: room.categoryId,
    createdBy: room.createdBy,
    hasPassword: Boolean(room.passHash),
    memberCount: room.members.size,
    /** 房间内未删除的共享记忆条数（供界面提示，不暴露内容） */
    memoryCount: activeMemoryCount(room.id),
    joined: mine,
    // 成员集合在设备离线后仍保留（房间是可见域），在线情况另给一份，供界面标注「离线」
    ...(mine || isAdmin ? {
      members: [...room.members],
      onlineMembers: [...room.members].filter(member => peers.has(member)),
    } : {}),
    ...(isAdmin ? { blocked: [...room.blocked] } : {}),
    // 设备级封禁（中继层）的成员：让管理员知道"人不见了/连不上"是中继封禁，需管理员解封
    ...(isAdmin ? { bannedMembers: [...room.members].filter(member => banned.has(member)) } : {}),
    // 中继权威计数：客户端不再自己算未读/待回复
    ...(mine ? {
      unread: countUnread(room, viewerId),
      mustReply: countMustReply(room, viewerId),
      awaiting: countAwaiting(room, viewerId),
      /** 本设备在该房间的已读游标：客户端用它区分“未读”与“未同步” */
      readSeq: readCursorOf(viewerId, room.id),
    } : {}),
    messageCount: logData.messages.length,
    assetCount: listAssets(room.id).length,
    ...(logData.messages.length > 0 ? { lastMessage: lastMessageOf(room) } : {}),
  };
}

function findRoom(req) {
  const byId = typeof req.roomId === 'string' ? rooms.get(req.roomId) : undefined;
  if (byId) {
    return byId;
  }
  const name = String(req.roomName || '').trim();
  if (name) {
    for (const room of rooms.values()) {
      if (room.name === name) {
        return room;
      }
    }
  }
  return undefined;
}

/** room-event：按接收者定制的房间列表与分类（访客只看到公开摘要；分类对所有设备可见） */
function roomEventPayload(id, isAdmin) {
  return {
    v: 1,
    kind: 'room-event',
    id: `rooms-${++seq}`,
    from: 'server',
    to: '*',
    ts: Date.now(),
    categories: categories.map(category => ({ ...category })),
    rooms: [...rooms.values()].map(room => roomSummary(room, id, isAdmin)),
  };
}

function broadcastRoomEvents() {
  for (const [id, ws] of peers) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(roomEventPayload(id, ws.isAdmin === true)));
    }
  }
}

/** 房间变更后的统一收敛：可见性（presence）与房间列表（room-event）都按新状态重算下发 */
function touchRooms() {
  broadcastPresence();
  broadcastRoomEvents();
}

/** 按接收者定制的 presence：peers / profiles 只含该设备可见的在线成员（无房间 → 只剩自己） */
function broadcastPresence() {
  for (const [id, ws] of peers) {
    if (ws.readyState !== ws.OPEN) {
      continue;
    }
    const visible = visibleIds(id);
    ws.send(JSON.stringify({
      v: 1,
      kind: 'presence',
      id: `presence-${++seq}`,
      from: 'server',
      to: '*',
      ts: Date.now(),
      peers: [...peers.keys()].filter(peerId => visible.has(peerId)),
      profiles: [...profiles.values()].filter(profile => visible.has(profile.id)),
    }));
  }
}

/** 控制面应答：id 与请求相同，便于客户端关联 */
function controlResult(ws, req, kind, ok, payload, error) {
  send(ws, {
    v: 1,
    kind,
    id: typeof req.id === 'string' ? req.id : `ctl-${++seq}`,
    from: 'server',
    to: typeof req.from === 'string' ? req.from : '',
    ts: Date.now(),
    op: typeof req.op === 'string' ? req.op : '',
    ok,
    ...(payload ? { payload } : {}),
    ...(error ? { error } : {}),
  });
}

/** 信任授权状态下发：告诉每个在线设备"你被哪些同事授权了写操作" */
function broadcastTrustState() {
  for (const [id, ws] of peers) {
    const grantedBy = [];
    for (const [grantor, grantees] of trustGrants) {
      if (grantor !== id && grantees.has(id)) {
        grantedBy.push(grantor);
      }
    }
    send(ws, {
      v: 1,
      kind: 'trust',
      id: `trust-${++seq}`,
      from: 'server',
      to: id,
      ts: Date.now(),
      op: 'grantedBy',
      payload: { grantedBy },
    });
  }
}

// ---------------------------------------------------------------------------
// 房间消息与资产的消息处理
// ---------------------------------------------------------------------------

/**
 * 客户端发送房间消息：中继校验成员身份 / @ 目标 / 写任务唯一执行者，
 * 分配 seq 与 ts、落盘、回 ack，再广播给房间在线成员。
 * mentions 为空 = 通知；非空 = 这些成员必须回复。
 */
function handleRoomMessage(ws, id, env) {
  const roomId = typeof env.roomId === 'string' ? env.roomId : '';
  const room = rooms.get(roomId);
  if (!room) {
    rejectEnvelope(ws, env, '房间不存在或已被解散');
    return;
  }
  if (!room.members.has(id)) {
    rejectEnvelope(ws, env, '你不在该房间中，无法发送消息');
    return;
  }
  const messageId = typeof env.id === 'string' ? env.id : '';
  if (!messageId) {
    rejectEnvelope(ws, env, '消息缺少 id');
    return;
  }
  const logData = roomLog(room.id);
  const existing = logData.byId.get(messageId);
  if (existing) {
    if (existing.from === id) {
      // 幂等重试：返回原来的 seq，不重复广播
      sendAck(ws, env, { roomId: room.id, seq: existing.seq, ts: existing.ts, deliveredTo: [], offlineMembers: [] });
    } else {
      rejectEnvelope(ws, env, '消息 id 已被其他成员使用');
    }
    return;
  }
  const mentions = Array.isArray(env.mentions)
    ? [...new Set(env.mentions.filter(x => typeof x === 'string' && x))]
    : [];
  if (mentions.includes(id)) {
    rejectEnvelope(ws, env, '不能 @ 自己');
    return;
  }
  const unknown = mentions.find(member => !room.members.has(member));
  if (unknown) {
    rejectEnvelope(ws, env, `被 @ 的成员 ${unknown} 不在该房间中`);
    return;
  }
  const bannedMention = mentions.find(member => banned.has(member));
  if (bannedMention) {
    rejectEnvelope(ws, env, `被 @ 的成员 ${bannedMention} 已被中继封禁，无法回复`);
    return;
  }
  const intent = env.intent === 'task' ? 'task' : undefined;
  if (intent === 'task' && mentions.length !== 1) {
    rejectEnvelope(ws, env, '写任务必须恰好 @ 一位成员');
    return;
  }
  if (intent === 'task' && banned.has(mentions[0])) {
    rejectEnvelope(ws, env, `被 @ 的成员 ${mentions[0]} 已被中继封禁，无法接受写任务`);
    return;
  }
  const replyTo = typeof env.replyTo === 'string' ? env.replyTo : '';
  if (replyTo && !logData.byId.has(replyTo)) {
    rejectEnvelope(ws, env, `要回复的消息 ${replyTo} 不在该房间中`);
    return;
  }
  const assetRefs = Array.isArray(env.assetRefs) ? env.assetRefs.filter(x => typeof x === 'string' && x) : [];
  const badAsset = assetRefs.find(assetId => !assets.has(assetId) || assets.get(assetId).roomId !== room.id);
  if (badAsset) {
    rejectEnvelope(ws, env, `引用的资产 ${badAsset} 不在该房间中`);
    return;
  }
  const text = typeof env.text === 'string' ? env.text : '';
  if (!text.trim() && !env.snippet && assetRefs.length === 0) {
    rejectEnvelope(ws, env, '消息正文为空');
    return;
  }
  let record;
  try {
    record = appendMessageRecord(room, {
      id: messageId,
      text,
      snippet: env.snippet,
      snippetLanguage: env.snippetLanguage,
      intent,
      mentions,
      replyTo,
      assetRefs,
      kind: 'message',
    }, id);
  } catch (err) {
    rejectEnvelope(ws, env, `消息未保存：${err.message}`);
    return;
  }
  const deliveredTo = [...room.members].filter(member => member !== id && peers.has(member));
  const offlineMembers = [...room.members].filter(member => member !== id && !peers.has(member));
  sendAck(ws, env, { roomId: room.id, seq: record.seq, ts: record.ts, deliveredTo, offlineMembers });
  broadcastRoomMessage(room, record);
  touchRooms();
  log('info', `${id} 在房间「${room.name}」发消息`, {
    seq: record.seq,
    mentions: mentions.length,
    intent: intent || 'ask',
    repl: replyTo || undefined,
  });
}

/** 房间同步：按客户端游标返回增量消息与资产 */
function handleRoomSync(ws, id, env) {
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const cursors = req.cursors && typeof req.cursors === 'object' ? req.cursors : {};
  const roomsOut = [];
  for (const room of rooms.values()) {
    if (!room.members.has(id)) {
      continue;
    }
    const rawCursor = Number(cursors[room.id]);
    const afterSeq = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;
    const logData = roomLog(room.id);
    const start = afterSeq > 0 ? firstMessageAfterSeq(logData.messages, afterSeq) : Math.max(0, logData.messages.length - MESSAGE_PAGE_LIMIT);
    const rows = afterSeq > 0
      ? logData.messages.slice(start, start + MESSAGE_PAGE_LIMIT)
      : logData.messages.slice(-MESSAGE_PAGE_LIMIT);
    const fullLastSeq = logData.messages.length > 0 ? logData.messages[logData.messages.length - 1].seq : 0;
    const pageLastSeq = rows.length > 0 ? rows[rows.length - 1].seq : Math.min(afterSeq, fullLastSeq);
    roomsOut.push({
      room: roomSummary(room, id, ws.isAdmin === true),
      // 只报告本页实际覆盖到的 seq：否则客户端会把未返回的消息当成“已同步”而跳过
      lastSeq: pageLastSeq,
      messages: rows.map(publicMessage),
      hasMoreAfter: rows.length > 0 && pageLastSeq < fullLastSeq,
      hasMoreBefore: rows.length > 0 && rows[0].seq > 1,
      assets: listAssets(room.id),
    });
  }
  controlResult(ws, env, 'room', true, { rooms: roomsOut });
}

/** 加载某房间的历史消息（向上翻页） */
function handleRoomHistory(ws, id, env) {
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const room = findRoom(req);
  if (!room) {
    controlResult(ws, env, 'room', false, undefined, '房间不存在');
    return;
  }
  if (!room.members.has(id)) {
    controlResult(ws, env, 'room', false, undefined, '你不在该房间中');
    return;
  }
  const logData = roomLog(room.id);
  const limit = Math.min(Math.max(Number(req.limit) || 100, 1), MESSAGE_PAGE_LIMIT);
  const afterSeq = Number(req.afterSeq) || 0;
  const beforeSeq = Number(req.beforeSeq) || 0;
  let rows;
  if (afterSeq > 0) {
    const start = firstMessageAfterSeq(logData.messages, afterSeq);
    rows = logData.messages.slice(start, start + limit);
  } else if (beforeSeq > 0) {
    const end = firstMessageAtOrAfterSeq(logData.messages, beforeSeq);
    rows = logData.messages.slice(Math.max(0, end - limit), end);
  } else {
    rows = logData.messages.slice(-limit);
  }
  const fullLastSeq = logData.messages.length > 0 ? logData.messages[logData.messages.length - 1].seq : 0;
  const pageLastSeq = rows.length > 0 ? rows[rows.length - 1].seq : 0;
  controlResult(ws, env, 'room', true, {
    roomId: room.id,
    messages: rows.map(publicMessage),
    lastSeq: pageLastSeq,
    hasMoreAfter: rows.length > 0 && pageLastSeq < fullLastSeq,
    hasMoreBefore: rows.length > 0 && rows[0].seq > 1,
    assets: listAssets(room.id),
    room: roomSummary(room, id, ws.isAdmin === true),
  });
}

/** 更新已读游标 */
function handleRoomRead(ws, id, env) {
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const room = findRoom(req);
  if (!room) {
    controlResult(ws, env, 'room', false, undefined, '房间不存在');
    return;
  }
  if (!room.members.has(id)) {
    controlResult(ws, env, 'room', false, undefined, '你不在该房间中');
    return;
  }
  const seqNo = Math.max(Number(req.seq) || 0, 0);
  const key = `${id}\0${room.id}`;
  const previous = readCursors.get(key) || 0;
  if (seqNo > previous) {
    readCursors.set(key, seqNo);
    try {
      saveCursors();
    } catch (err) {
      readCursors.set(key, previous);
      controlResult(ws, env, 'room', false, undefined, `已读游标未保存：${err.message}`);
      return;
    }
  }
  controlResult(ws, env, 'room', true, {
    roomId: room.id,
    seq: readCursors.get(key) || 0,
    unread: countUnread(room, id),
    room: roomSummary(room, id, ws.isAdmin === true),
  });
  // 已读会影响房间摘要中的 unread，向所有在线成员重算一次
  touchRooms();
}

/** 单条消息的权威状态（wait_reply / 详情） */
function handleRoomMessageInfo(ws, id, env) {
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const messageId = String(req.messageId || '');
  for (const room of rooms.values()) {
    if (!room.members.has(id)) {
      continue;
    }
    const record = roomLog(room.id).byId.get(messageId);
    if (record) {
      controlResult(ws, env, 'room', true, { roomId: room.id, ...messageInfo(room, record) });
      return;
    }
  }
  controlResult(ws, env, 'room', false, undefined, '消息不存在或你不在该房间中');
}

/** 资产上传 / 列表 / 下载 / 取消共享 */
function handleAssetOp(ws, id, env) {
  const op = typeof env.op === 'string' ? env.op : '';
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const fail = error => controlResult(ws, env, 'asset', false, undefined, error);
  const room = findRoom(req);
  if (!room) {
    fail('房间不存在');
    return;
  }
  const allowed = room.members.has(id) || ws.isAdmin === true;
  if (!allowed) {
    fail('你不在该房间中');
    return;
  }
  try {
    switch (op) {
      case 'upload-begin': {
        const name = String(req.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
        const size = Number(req.size);
        const sha256 = String(req.sha256 || '');
        if (!name) {
          fail('文件名不合法');
          return;
        }
        if (!Number.isInteger(size) || size < 0 || size > ASSET_MAX_BYTES) {
          fail(`文件大小不合法或超过上限（${ASSET_MAX_BYTES / 1048576} MiB）`);
          return;
        }
        if (!/^[0-9a-f]{64}$/.test(sha256)) {
          fail('文件摘要格式不正确');
          return;
        }
        const blobPath = assetBlobPath(room.id, sha256);
        if (fs.existsSync(blobPath) && fs.statSync(blobPath).size === size) {
          // 同房间已有同内容：直接复用 blob，创建一条新的资产记录
          const { asset, record } = createAsset(room, id, { name, size, sha256 }, undefined, req.note);
          controlResult(ws, env, 'asset', true, {
            assetId: asset.assetId, messageId: record.id, seq: record.seq, dedupe: true,
          });
          touchRooms();
          return;
        }
        // 同一个人对同一份内容的中断上传：返回已收到的偏移，支持断点续传
        for (const upload of uploads.values()) {
          if (upload.from === id && upload.roomId === room.id && upload.sha256 === sha256
            && upload.size === size && fs.existsSync(upload.tmpPath)) {
            controlResult(ws, env, 'asset', true, { uploadId: upload.uploadId, offset: upload.received });
            return;
          }
        }
        const uploadId = `up${Date.now().toString(36)}${(++seq).toString(36)}${crypto.randomBytes(2).toString('hex')}`;
        const tmpPath = path.join(FILES_DIR, '.uploads', `${uploadId}.part`);
        ensureDir(path.dirname(tmpPath));
        fs.writeFileSync(tmpPath, '');
        uploads.set(uploadId, {
          uploadId, roomId: room.id, from: id, name, size, sha256,
          note: typeof req.note === 'string' ? req.note : '', tmpPath, received: 0, lastAt: Date.now(),
        });
        controlResult(ws, env, 'asset', true, { uploadId, offset: 0 });
        return;
      }
      case 'upload-chunk': {
        const uploadId = String(req.uploadId || '');
        const upload = uploads.get(uploadId);
        if (!upload || upload.from !== id) {
          fail('上传会话不存在（可能已过期，请重新开始）');
          return;
        }
        if (upload.roomId !== room.id) {
          fail('上传会话与房间不匹配');
          return;
        }
        const offset = Number(req.offset);
        if (offset !== upload.received) {
          fail(`分块偏移不连续（期望 ${upload.received}，收到 ${offset}）`);
          return;
        }
        const data = typeof req.data === 'string' ? Buffer.from(req.data, 'base64') : Buffer.alloc(0);
        if (data.length === 0 || data.length > ASSET_CHUNK_BYTES) {
          fail('分块大小不合法');
          return;
        }
        if (upload.received + data.length > upload.size) {
          fail('分块超出声明的文件大小');
          return;
        }
        fs.appendFileSync(upload.tmpPath, data);
        upload.received += data.length;
        upload.lastAt = Date.now();
        controlResult(ws, env, 'asset', true, { uploadId, offset: upload.received });
        return;
      }
      case 'upload-end': {
        const uploadId = String(req.uploadId || '');
        const upload = uploads.get(uploadId);
        if (!upload || upload.from !== id) {
          fail('上传会话不存在（可能已过期，请重新开始）');
          return;
        }
        if (upload.received !== upload.size) {
          fail(`文件未传完（已收 ${upload.received}，声明 ${upload.size}）`);
          return;
        }
        const digest = crypto.createHash('sha256').update(fs.readFileSync(upload.tmpPath)).digest('hex');
        if (digest !== upload.sha256) {
          fs.rmSync(upload.tmpPath, { force: true });
          uploads.delete(uploadId);
          fail('sha256 校验失败，请重新上传');
          return;
        }
        const blobPath = assetBlobPath(room.id, upload.sha256);
        ensureDir(path.dirname(blobPath));
        if (fs.existsSync(blobPath)) {
          fs.rmSync(upload.tmpPath, { force: true });
        } else {
          fs.renameSync(upload.tmpPath, blobPath);
        }
        uploads.delete(uploadId);
        const { asset, record } = createAsset(room, id, {
          name: upload.name, size: upload.size, sha256: upload.sha256,
        }, undefined, upload.note);
        controlResult(ws, env, 'asset', true, {
          assetId: asset.assetId, messageId: record.id, seq: record.seq, dedupe: false,
        });
        touchRooms();
        log('info', `${id} 在房间「${room.name}」共享文件`, {
          assetId: asset.assetId, name: asset.name, size: asset.size, sha256: asset.sha256.slice(0, 12),
        });
        return;
      }
      case 'list': {
        controlResult(ws, env, 'asset', true, {
          roomId: room.id,
          assets: listAssets(room.id, req.includeRevoked === true),
        });
        return;
      }
      case 'get': {
        const assetId = String(req.assetId || '');
        const asset = assets.get(assetId);
        if (!asset || asset.roomId !== room.id) {
          fail('资产不存在');
          return;
        }
        if (asset.revoked && ws.isAdmin !== true) {
          fail('该文件已取消共享');
          return;
        }
        const offset = Math.max(Number(req.offset) || 0, 0);
        const length = Math.min(Math.max(Number(req.length) || ASSET_CHUNK_BYTES, 1), ASSET_CHUNK_BYTES);
        const blobPath = assetBlobPath(room.id, asset.sha256);
        if (!fs.existsSync(blobPath)) {
          fail('文件本体不存在（可能已被取消共享）');
          return;
        }
        const fd = fs.openSync(blobPath, 'r');
        try {
          const buf = Buffer.alloc(length);
          const bytesRead = fs.readSync(fd, buf, 0, length, offset);
          controlResult(ws, env, 'asset', true, {
            asset: assetPublic(asset),
            offset,
            data: buf.subarray(0, bytesRead).toString('base64'),
            eof: offset + bytesRead >= asset.size,
          });
        } finally {
          fs.closeSync(fd);
        }
        return;
      }
      case 'revoke': {
        const assetId = String(req.assetId || '');
        const asset = assets.get(assetId);
        if (!asset || asset.roomId !== room.id) {
          fail('资产不存在');
          return;
        }
        if (asset.owner !== id && ws.isAdmin !== true) {
          fail('只有上传者或管理员可以取消共享');
          return;
        }
        if (asset.revoked) {
          controlResult(ws, env, 'asset', true, { assetId, alreadyRevoked: true });
          return;
        }
        deleteAsset(asset, id);
        controlResult(ws, env, 'asset', true, { assetId });
        touchRooms();
        log('warn', `${id} 取消共享文件`, { assetId, roomId: room.id });
        return;
      }
      default:
        fail(`不支持的资产操作「${op || '(空)'}」`);
    }
  } catch (err) {
    fail(`资产操作失败：${err.message}`);
  }
}

/** 清理超时未完成的上传（含重启后遗留、内存表里已不存在的 .part） */
function cleanupUploads() {
  const now = Date.now();
  for (const [uploadId, upload] of [...uploads.entries()]) {
    if (now - upload.lastAt > ASSET_UPLOAD_IDLE_MS) {
      try {
        fs.rmSync(upload.tmpPath, { force: true });
      } catch {
        // 忽略
      }
      uploads.delete(uploadId);
    }
  }
  try {
    const dir = path.join(FILES_DIR, '.uploads');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.part')) {
        continue;
      }
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > ASSET_UPLOAD_IDLE_MS) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // 单个文件失败不影响其它清理
      }
    }
  } catch {
    // .uploads 不存在或不可读：没有需要清理的遗留分片
  }
}

/**
 * 成员侧信任操作：report —— 上报"我授权了哪些同事可以对我执行写操作"（全量覆盖、内存态）。
 * 授权只在授予者在线期间有效；断线/被踢出即收回，重连后客户端会重新上报。
 */
function handleTrustOp(ws, id, env) {
  const op = typeof env.op === 'string' ? env.op : '';
  const fail = error => controlResult(ws, env, 'trust', false, undefined, error);
  switch (op) {
    case 'report': {
      const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
      const list = Array.isArray(req.grantees)
        ? req.grantees.filter(x => typeof x === 'string' && x && x !== id)
        : [];
      trustGrants.set(id, new Set(list));
      log('info', `${id} 上报写授权名单`, { count: list.length });
      controlResult(ws, env, 'trust', true, { ok: true });
      broadcastTrustState();
      return;
    }
    default:
      fail(`不支持的信任操作「${op || '(空)'}」`);
  }
}

/**
 * 成员侧房间操作：list / join / leave。
 * 建房与房间管理（改名 / 改密码 / 归类 / 移出成员 / 解除 / 解散）全部由管理员在 handleAdminOp 中执行。
 */
function handleRoomOp(ws, id, env) {
  const isAdmin = ws.isAdmin === true;
  const op = typeof env.op === 'string' ? env.op : '';
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const fail = error => controlResult(ws, env, 'room', false, undefined, error);
  switch (op) {
    case 'list':
      controlResult(ws, env, 'room', true, {
        rooms: [...rooms.values()].map(room => roomSummary(room, id, isAdmin)),
        categories: categories.map(category => ({ ...category })),
      });
      return;
    case 'sync':
      handleRoomSync(ws, id, env);
      return;
    case 'history':
      handleRoomHistory(ws, id, env);
      return;
    case 'read':
      handleRoomRead(ws, id, env);
      return;
    case 'message':
      handleRoomMessageInfo(ws, id, env);
      return;
    case 'join': {
      const room = findRoom(req);
      if (!room) {
        fail('房间不存在');
        return;
      }
      if (room.members.has(id)) {
        controlResult(ws, env, 'room', true, { room: roomSummary(room, id, isAdmin) });
        return;
      }
      if (room.blocked.has(id)) {
        fail('你已被该房间移出，需由中继管理员解除后才能加入');
        return;
      }
      if (!passwordMatches(room, req.password)) {
        fail('房间密码不正确');
        return;
      }
      if (room.members.size >= ROOM_MEMBER_LIMIT) {
        fail(`房间成员已达上限（${ROOM_MEMBER_LIMIT}）`);
        return;
      }
      room.members.add(id);
      saveState();
      log('info', `${id} 加入房间「${room.name}」`, { roomId: room.id, members: room.members.size });
      controlResult(ws, env, 'room', true, { room: roomSummary(room, id, isAdmin) });
      touchRooms();
      return;
    }
    case 'leave': {
      const room = findRoom(req);
      if (!room) {
        fail('房间不存在');
        return;
      }
      if (!room.members.has(id)) {
        fail('你不在该房间中');
        return;
      }
      room.members.delete(id);
      removeMemberFromPending(room.id, id);
      saveState();
      log('info', `${id} 退出房间「${room.name}」`, { roomId: room.id, members: room.members.size });
      controlResult(ws, env, 'room', true, { roomId: room.id });
      touchRooms();
      return;
    }
    default:
      fail(`不支持的操作「${op || '(空)'}」`);
  }
}

/**
 * 记忆的房间范围：只认成员身份（管理员不豁免）。
 * roomId / roomName 都允许，由中继自己解析——客户端的房间缓存可能还没收到 room-event，
 * 不能因为本地没登记就拒绝请求（中继是权威判定方）。
 * 两者都不给时要求"恰好加入一个房间"，避免把多个房间的记忆混在一起返回。
 * 管理员跨房间浏览/维护走 handleAdminOp 的 memory-* 操作。
 */
function memoryScope(id, req) {
  const explicitId = typeof req.roomId === 'string' ? req.roomId.trim() : '';
  const explicitName = typeof req.roomName === 'string' ? req.roomName.trim() : '';
  if (explicitId || explicitName) {
    const room = findRoom({ roomId: explicitId, roomName: explicitName });
    if (!room) {
      return { error: '房间不存在' };
    }
    if (!room.members.has(id)) {
      return { error: '你不在该房间中，无法读写该房间的共享记忆' };
    }
    return { room };
  }
  const mine = [...rooms.values()].filter(room => room.members.has(id));
  if (mine.length === 0) {
    return { error: '你还没有加入任何房间，无法使用共享记忆' };
  }
  if (mine.length > 1) {
    return { error: '你加入了多个房间，请指定 roomId（共享记忆按房间隔离，不会跨房间混合）' };
  }
  return { room: mine[0] };
}

/**
 * 记忆变更下发：中继是唯一的下发方——变更后只把"哪个房间的哪条记忆变了"通知给该房间的在线成员，
 * 成员客户端据此重新向中继拉取权威数据。事件不含正文，避免在客户端形成第二份权威副本。
 */
function broadcastMemoryEvent(room, action, entry, by) {
  if (!room) {
    return;
  }
  const env = {
    v: 1,
    kind: 'memory-event',
    id: `memory-${++seq}`,
    from: 'server',
    to: '*',
    ts: Date.now(),
    op: action,
    payload: {
      roomId: room.id,
      roomName: room.name,
      entryId: entry ? entry.id : '',
      revision: entry ? entry.revision : 0,
      by: by || '',
    },
  };
  const text = JSON.stringify(env);
  for (const member of room.members) {
    const ws = peers.get(member);
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(text);
    }
  }
}

/**
 * 成员侧记忆操作：list / get / query / remember / update / delete / restore。
 * 记忆由中继托管：房间成员身份、乐观锁、容量与限流都在这里校验；
 * 管理员的管理操作（memory-*）在 handleAdminOp 中。
 */
function handleMemoryOp(ws, id, env) {
  const op = typeof env.op === 'string' ? env.op : '';
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const fail = (error, payload) => controlResult(ws, env, 'memory', false, payload, error);
  const ok = payload => controlResult(ws, env, 'memory', true, payload);
  /** 写入限流（只在实际发生写入前调用） */
  const rateLimited = () => {
    if (memoryWriteAllowed(id)) {
      return false;
    }
    fail(`写入过于频繁：每 ${MEMORY_WRITE_WINDOW_MS / 1000} 秒最多 ${MEMORY_WRITE_LIMIT} 次，请稍后再试`);
    return true;
  };
  switch (op) {
    case 'list': {
      const scope = memoryScope(id, req);
      if (scope.error) {
        fail(scope.error);
        return;
      }
      const { room } = scope;
      const includeDeleted = req.includeDeleted === true;
      const limit = Math.min(Math.max(Number(req.limit) || 50, 1), 100);
      const offset = Math.max(Number(req.cursor) || 0, 0);
      const all = [...(memoryByRoom.get(room.id) || [])]
        .map(entryId => memories.get(entryId))
        .filter(entry => entry && (includeDeleted || !entry.deleted))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const page = all.slice(offset, offset + limit);
      ok({
        roomId: room.id,
        total: all.length,
        nextCursor: offset + limit < all.length ? String(offset + limit) : '',
        entries: page.map(entry => memoryView(entry)),
      });
      return;
    }
    case 'get': {
      // 成员侧接口一律以成员身份为准；管理页的跨房间详情走 admin 的 memory-get
      const found = memoryEntryFor(id, req.entryId);
      if (found.error) {
        fail(found.error);
        return;
      }
      ok({ entry: memoryView(found.entry, { withHistory: true }) });
      return;
    }
    case 'query': {
      const rawQuery = String(req.query || '').trim();
      if (!rawQuery) {
        fail('query 不能为空');
        return;
      }
      const scope = memoryScope(id, req);
      if (scope.error) {
        fail(scope.error);
        return;
      }
      const { room } = scope;
      const topK = Math.min(Math.max(Number(req.topK) || 5, 1), 20);
      const tokens = memoryTokens(rawQuery);
      const hits = [];
      if (tokens.length > 0) {
        for (const entryId of memoryByRoom.get(room.id) || []) {
          const entry = memories.get(entryId);
          if (!entry || entry.deleted) {
            continue;
          }
          const score = scoreMemory(entry, tokens, rawQuery);
          if (score > 0) {
            hits.push({ entry, score });
          }
        }
      }
      hits.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
      const top = hits.slice(0, topK);
      ok({
        query: rawQuery,
        roomId: room.id,
        roomName: room.name,
        searchedRooms: 1,
        results: top.map(item => ({ ...memoryView(item.entry), score: Number(item.score.toFixed(3)) })),
        ...(top.length === 0
          ? { hint: `房间「${room.name}」没有相关记忆，可正常向同事提问；拿到答复后再用 remember 记下来。` }
          : {}),
      });
      return;
    }
    case 'remember': {
      const scope = memoryScope(id, req);
      if (scope.error) {
        fail(scope.error);
        return;
      }
      const { room } = scope;
      const text = String(req.text || '').trim();
      if (!text) {
        fail('text 不能为空');
        return;
      }
      if (text.length > MEMORY_TEXT_MAX) {
        fail(`正文超出上限（${MEMORY_TEXT_MAX} 字符）`);
        return;
      }
      const tags = sanitizeMemoryTags(req.tags);
      if (tags === undefined) {
        fail(`标签格式不正确（最多 ${MEMORY_TAG_MAX} 个、每个 ${MEMORY_TAG_LEN} 字符以内的字符串）`);
        return;
      }
      // 去重：同房间、未删除、正文归一化后相同 → 返回已有条目，不新增
      const normalized = text.replace(/\s+/g, ' ').toLowerCase();
      for (const entryId of memoryByRoom.get(room.id) || []) {
        const entry = memories.get(entryId);
        if (entry && !entry.deleted && entry.text.replace(/\s+/g, ' ').toLowerCase() === normalized) {
          ok({ entry: memoryView(entry), duplicated: true });
          return;
        }
      }
      if (activeMemoryCount(room.id) >= MEMORY_ROOM_LIMIT) {
        fail(`房间「${room.name}」的记忆已达上限（${MEMORY_ROOM_LIMIT} 条），请先在界面清理`);
        return;
      }
      if (memories.size >= MEMORY_TOTAL_LIMIT) {
        fail(`中继记忆总量已达上限（${MEMORY_TOTAL_LIMIT} 条），请管理员清理`);
        return;
      }
      if (rateLimited()) {
        return;
      }
      const now = Date.now();
      const entry = {
        id: newMemoryId(),
        roomId: room.id,
        text,
        tags,
        author: id,
        createdAt: now,
        revision: 1,
        updatedBy: id,
        updatedAt: now,
        ...(typeof req.sourceRequestId === 'string' && req.sourceRequestId
          ? { sourceRequestId: req.sourceRequestId.slice(0, 128) }
          : {}),
        history: [],
      };
      memoryIndexAdd(entry);
      saveMemory();
      log('info', `${id} 写入记忆`, { entryId: entry.id, roomId: room.id, chars: text.length, tags: tags.length });
      broadcastMemoryEvent(room, 'created', entry, id);
      ok({ entry: memoryView(entry), duplicated: false });
      return;
    }
    case 'update': {
      const found = memoryEntryFor(id, req.entryId);
      if (found.error) {
        fail(found.error);
        return;
      }
      const { entry, room } = found;
      if (entry.deleted) {
        fail('该记忆已被删除', { entry: memoryView(entry) });
        return;
      }
      if (Number(req.revision) !== entry.revision) {
        fail('版本冲突：该记忆已被修改，请重新读取后再试', { entry: memoryView(entry) });
        return;
      }
      const nextText = req.text === undefined ? entry.text : String(req.text).trim();
      if (!nextText || nextText.length > MEMORY_TEXT_MAX) {
        fail(`正文需为 1~${MEMORY_TEXT_MAX} 字符`);
        return;
      }
      const nextTags = req.tags === undefined ? entry.tags : sanitizeMemoryTags(req.tags);
      if (nextTags === undefined) {
        fail('标签格式不正确');
        return;
      }
      if (nextText === entry.text && JSON.stringify(nextTags) === JSON.stringify(entry.tags)) {
        ok({ entry: memoryView(entry), unchanged: true });
        return;
      }
      if (rateLimited()) {
        return;
      }
      entry.history.push({
        revision: entry.revision,
        by: entry.updatedBy,
        at: entry.updatedAt,
        text: entry.text,
        tags: entry.tags,
      });
      trimMemoryHistory(entry);
      entry.text = nextText;
      entry.tags = nextTags;
      entry.revision += 1;
      entry.updatedBy = id;
      entry.updatedAt = Date.now();
      saveMemory();
      log('info', `${id} 更新记忆`, { entryId: entry.id, roomId: room.id, revision: entry.revision });
      broadcastMemoryEvent(room, 'updated', entry, id);
      ok({ entry: memoryView(entry) });
      return;
    }
    case 'delete': {
      const found = memoryEntryFor(id, req.entryId);
      if (found.error) {
        fail(found.error);
        return;
      }
      const { entry, room } = found;
      if (entry.deleted) {
        ok({ entry: memoryView(entry), unchanged: true });
        return;
      }
      if (Number(req.revision) !== entry.revision) {
        fail('版本冲突：该记忆已被修改，请重新读取后再试', { entry: memoryView(entry) });
        return;
      }
      if (rateLimited()) {
        return;
      }
      entry.deleted = { by: id, at: Date.now() };
      saveMemory();
      log('info', `${id} 删除记忆（软删）`, { entryId: entry.id, roomId: room.id });
      broadcastMemoryEvent(room, 'deleted', entry, id);
      ok({ entry: memoryView(entry) });
      return;
    }
    case 'restore': {
      const found = memoryEntryFor(id, req.entryId);
      if (found.error) {
        fail(found.error);
        return;
      }
      const { entry, room } = found;
      if (!entry.deleted) {
        ok({ entry: memoryView(entry), unchanged: true });
        return;
      }
      if (rateLimited()) {
        return;
      }
      delete entry.deleted;
      saveMemory();
      log('info', `${id} 恢复记忆`, { entryId: entry.id, roomId: room.id });
      broadcastMemoryEvent(room, 'restored', entry, id);
      ok({ entry: memoryView(entry) });
      return;
    }
    default:
      fail(`不支持的操作「${op || '(空)'}」`);
  }
}

/** 管理操作：设备 list / kick / ban / unban；房间与分类 room-create / room-update / room-kick /
 *  room-unblock / room-dissolve / category-create / category-rename / category-delete；
 *  记忆 memory-get / memory-list / memory-update / memory-restore / memory-purge / memory-stats（需要管理令牌通过） */
function handleAdminOp(ws, id, env) {
  const op = typeof env.op === 'string' ? env.op : '';
  const req = env.payload && typeof env.payload === 'object' ? env.payload : {};
  const fail = error => controlResult(ws, env, 'admin', false, undefined, error);
  if (!ADMIN_TOKEN) {
    fail('中继未配置管理令牌（TALK2COPILOT_ADMIN_TOKEN），管理功能不可用');
    return;
  }
  if (ws.isAdmin !== true) {
    fail('管理令牌不正确：请在配置界面「连接」里填写正确的管理令牌后重试');
    return;
  }
  const kickOut = (target, code, reason) => {
    const targetWs = peers.get(target);
    peers.delete(target);
    profiles.delete(target);
    if (targetWs) {
      targetWs.close(code, reason);
    }
    trustGrants.delete(target);
    broadcastTrustState();
  };
  switch (op) {
    case 'list': {
      const devices = [...peers.entries()].map(([peerId, peerWs]) => ({
        id: peerId,
        version: peerWs.clientVersion || '(未上报)',
        kind: peerWs.clientKind || 'extension',
        admin: peerWs.isAdmin === true,
        roomIds: [...rooms.values()].filter(room => room.members.has(peerId)).map(room => room.id),
      }));
      controlResult(ws, env, 'admin', true, { devices, bans: [...banned], relayVersion: RELAY_VERSION });
      return;
    }
    case 'room-messages': {
      const room = findRoom(req);
      if (!room) {
        fail('房间不存在');
        return;
      }
      const logData = roomLog(room.id);
      const limit = Math.min(Math.max(Number(req.limit) || 200, 1), MESSAGE_PAGE_LIMIT);
      const afterSeq = Number(req.afterSeq) || 0;
      const beforeSeq = Number(req.beforeSeq) || 0;
      let rows;
      if (afterSeq > 0) {
        const start = firstMessageAfterSeq(logData.messages, afterSeq);
        rows = logData.messages.slice(start, start + limit);
      } else if (beforeSeq > 0) {
        const end = firstMessageAtOrAfterSeq(logData.messages, beforeSeq);
        rows = logData.messages.slice(Math.max(0, end - limit), end);
      } else {
        rows = logData.messages.slice(-limit);
      }
      const fullLastSeq = logData.messages.length > 0 ? logData.messages[logData.messages.length - 1].seq : 0;
      const pageLastSeq = rows.length > 0 ? rows[rows.length - 1].seq : 0;
      controlResult(ws, env, 'admin', true, {
        roomId: room.id,
        messages: rows.map(publicMessage),
        lastSeq: pageLastSeq,
        hasMoreAfter: rows.length > 0 && pageLastSeq < fullLastSeq,
        hasMoreBefore: rows.length > 0 && rows[0].seq > 1,
      });
      return;
    }
    case 'room-assets': {
      const room = findRoom(req);
      if (!room) {
        fail('房间不存在');
        return;
      }
      controlResult(ws, env, 'admin', true, {
        roomId: room.id,
        assets: listAssets(room.id, true),
      });
      return;
    }
    case 'messages-purge': {
      const room = findRoom(req);
      if (!room) {
        fail('房间不存在');
        return;
      }
      try {
        const count = purgeRoomMessagesOnly(room.id);
        broadcastRoomPurge(room.id);
        log('warn', `管理员 ${id} 清空房间「${room.name}」的消息`, { roomId: room.id, count });
        controlResult(ws, env, 'admin', true, { roomId: room.id, count });
        touchRooms();
      } catch (err) {
        fail(`清空消息失败：${err.message}`);
      }
      return;
    }
    case 'asset-purge': {
      const assetId = String(req.assetId || '');
      const asset = assets.get(assetId);
      if (!asset) {
        fail('资产不存在');
        return;
      }
      try {
        purgeAsset(asset, id);
        log('warn', `管理员 ${id} 清理资产`, { assetId, roomId: asset.roomId });
        controlResult(ws, env, 'admin', true, { assetId, roomId: asset.roomId });
        touchRooms();
      } catch (err) {
        fail(`清理资产失败：${err.message}`);
      }
      return;
    }
    case 'kick': {
      const target = String(req.target || '');
      if (!target) {
        fail('未指定目标设备');
        return;
      }
      if (target === id) {
        fail('不能踢出自己');
        return;
      }
      if (!peers.has(target)) {
        fail(`设备 ${target} 不在线`);
        return;
      }
      kickOut(target, 4006, 'kicked by admin');
      log('warn', `管理员 ${id} 踢出设备 ${target}`, { online: peers.size });
      controlResult(ws, env, 'admin', true, { target });
      broadcastPresence();
      return;
    }
    case 'ban': {
      const target = String(req.target || '');
      if (!target) {
        fail('未指定目标设备');
        return;
      }
      if (target === id) {
        fail('不能封禁自己');
        return;
      }
      if (target === 'server') {
        fail('不能封禁保留地址 server');
        return;
      }
      banned.add(target);
      saveBans();
      kickOut(target, 4007, 'banned');
      log('warn', `管理员 ${id} 封禁设备 ${target}`, { bans: banned.size });
      controlResult(ws, env, 'admin', true, { target, bans: [...banned] });
      // 房间摘要里的 bannedMembers 也会变化，用 touchRooms 一并下发
      touchRooms();
      return;
    }
    case 'unban': {
      const target = String(req.target || '');
      if (!banned.has(target)) {
        fail(`设备 ${target || '(空)'} 不在封禁名单里`);
        return;
      }
      banned.delete(target);
      saveBans();
      log('warn', `管理员 ${id} 解除封禁 ${target}`, { bans: banned.size });
      controlResult(ws, env, 'admin', true, { target, bans: [...banned] });
      touchRooms();
      return;
    }
    case 'room-create': {
      const name = String(req.name || '').trim().slice(0, ROOM_NAME_MAX);
      if (!name) {
        fail('房间名不能为空');
        return;
      }
      if ([...rooms.values()].some(room => room.name === name)) {
        fail(`房间名「${name}」已存在`);
        return;
      }
      if (rooms.size >= ROOM_LIMIT) {
        fail(`房间数已达上限（${ROOM_LIMIT}）`);
        return;
      }
      let categoryId = '';
      if (typeof req.categoryId === 'string' && req.categoryId) {
        if (!categories.some(category => category.id === req.categoryId)) {
          fail('分类不存在');
          return;
        }
        categoryId = req.categoryId;
      }
      const room = {
        id: newRoomId(),
        name,
        categoryId,
        createdBy: id,
        passHash: '',
        passSalt: '',
        members: new Set([id]),
        blocked: new Set(),
        createdAt: Date.now(),
      };
      if (typeof req.password === 'string' && req.password) {
        setRoomPassword(room, req.password);
      }
      rooms.set(room.id, room);
      saveState();
      log('info', `管理员 ${id} 创建房间「${name}」`, {
        roomId: room.id, categoryId, password: Boolean(room.passHash), total: rooms.size,
      });
      controlResult(ws, env, 'admin', true, { room: roomSummary(room, id, true) });
      touchRooms();
      return;
    }
    case 'room-update': {
      const room = typeof req.roomId === 'string' ? rooms.get(req.roomId) : undefined;
      if (!room) {
        fail('房间不存在');
        return;
      }
      const changes = [];
      if (typeof req.name === 'string') {
        const name = req.name.trim().slice(0, ROOM_NAME_MAX);
        if (!name) {
          fail('房间名不能为空');
          return;
        }
        if ([...rooms.values()].some(other => other !== room && other.name === name)) {
          fail(`房间名「${name}」已存在`);
          return;
        }
        room.name = name;
        changes.push('name');
      }
      if (Object.prototype.hasOwnProperty.call(req, 'password')) {
        setRoomPassword(room, typeof req.password === 'string' ? req.password : '');
        changes.push('password');
      }
      if (Object.prototype.hasOwnProperty.call(req, 'categoryId')) {
        const categoryId = typeof req.categoryId === 'string' ? req.categoryId : '';
        if (categoryId && !categories.some(category => category.id === categoryId)) {
          fail('分类不存在');
          return;
        }
        room.categoryId = categoryId;
        changes.push('category');
      }
      saveState();
      log('info', `管理员 ${id} 更新房间「${room.name}」`, { roomId: room.id, changes });
      controlResult(ws, env, 'admin', true, { room: roomSummary(room, id, true) });
      touchRooms();
      return;
    }
    case 'room-kick': {
      const room = typeof req.roomId === 'string' ? rooms.get(req.roomId) : undefined;
      if (!room) {
        fail('房间不存在');
        return;
      }
      const memberId = String(req.memberId || '');
      if (!memberId || !room.members.has(memberId)) {
        fail('该设备不在房间中');
        return;
      }
      room.members.delete(memberId);
      room.blocked.add(memberId);
      removeMemberFromPending(room.id, memberId);
      saveState();
      log('warn', `管理员 ${id} 把 ${memberId} 移出房间「${room.name}」`, { roomId: room.id, members: room.members.size });
      controlResult(ws, env, 'admin', true, { roomId: room.id, memberId });
      touchRooms();
      return;
    }
    case 'room-unblock': {
      const room = typeof req.roomId === 'string' ? rooms.get(req.roomId) : undefined;
      if (!room) {
        fail('房间不存在');
        return;
      }
      const memberId = String(req.memberId || '');
      if (!room.blocked.has(memberId)) {
        fail('该设备不在禁止名单里');
        return;
      }
      room.blocked.delete(memberId);
      saveState();
      log('info', `管理员 ${id} 解除 ${memberId} 的房间移出限制`, { roomId: room.id });
      controlResult(ws, env, 'admin', true, { roomId: room.id, memberId });
      touchRooms();
      return;
    }
    case 'room-dissolve': {
      const room = typeof req.roomId === 'string' ? rooms.get(req.roomId) : undefined;
      if (!room) {
        fail('房间不存在');
        return;
      }
      // 先把房间删除持久化，再清理依赖数据：否则崩溃后 rooms.json 会把空房间恢复出来
      rooms.delete(room.id);
      if (!saveState()) {
        rooms.set(room.id, room);
        fail('房间状态写入失败，解散未生效');
        return;
      }
      let removedMemories = 0;
      let purged = { messages: 0, assets: 0 };
      let cleanupError = '';
      try {
        removedMemories = purgeRoomMemories(room.id);
        purged = purgeRoomData(room.id);
      } catch (err) {
        cleanupError = err.message;
        log('error', '房间已解散，但清理依赖数据失败', { roomId: room.id, error: err.message });
      }
      if (removedMemories > 0) {
        saveMemory();
      }
      log('warn', `管理员 ${id} 解散房间「${room.name}」`, {
        roomId: room.id, total: rooms.size, removedMemories, ...purged, cleanupError: cleanupError || undefined,
      });
      controlResult(ws, env, 'admin', true, {
        roomId: room.id,
        ...purged,
        ...(cleanupError ? { warning: cleanupError } : {}),
      });
      touchRooms();
      return;
    }
    case 'category-create': {
      const name = String(req.name || '').trim().slice(0, CATEGORY_NAME_MAX);
      if (!name) {
        fail('分类名不能为空');
        return;
      }
      if (categories.some(category => category.name === name)) {
        fail(`分类名「${name}」已存在`);
        return;
      }
      if (categories.length >= CATEGORY_LIMIT) {
        fail(`分类数已达上限（${CATEGORY_LIMIT}）`);
        return;
      }
      const category = { id: newCategoryId(), name, createdAt: Date.now() };
      categories.push(category);
      saveState();
      log('info', `管理员 ${id} 创建分类「${name}」`, { categoryId: category.id, total: categories.length });
      controlResult(ws, env, 'admin', true, { category });
      touchRooms();
      return;
    }
    case 'category-rename': {
      const category = categories.find(item => item.id === req.categoryId);
      if (!category) {
        fail('分类不存在');
        return;
      }
      const name = String(req.name || '').trim().slice(0, CATEGORY_NAME_MAX);
      if (!name) {
        fail('分类名不能为空');
        return;
      }
      if (categories.some(item => item !== category && item.name === name)) {
        fail(`分类名「${name}」已存在`);
        return;
      }
      category.name = name;
      saveState();
      log('info', `管理员 ${id} 把分类改名为「${name}」`, { categoryId: category.id });
      controlResult(ws, env, 'admin', true, { category });
      touchRooms();
      return;
    }
    case 'category-delete': {
      const index = categories.findIndex(item => item.id === req.categoryId);
      if (index < 0) {
        fail('分类不存在');
        return;
      }
      const [removed] = categories.splice(index, 1);
      let movedRooms = 0;
      for (const room of rooms.values()) {
        if (room.categoryId === removed.id) {
          room.categoryId = '';
          movedRooms += 1;
        }
      }
      saveState();
      log('warn', `管理员 ${id} 删除分类「${removed.name}」`, { categoryId: removed.id, movedRooms });
      controlResult(ws, env, 'admin', true, { categoryId: removed.id, movedRooms });
      touchRooms();
      return;
    }
    case 'memory-get': {
      // 管理页专用：允许跨房间按 entryId 查看详情（成员侧 memory get 不豁免）
      const found = memoryEntryFor(id, req.entryId, true);
      if (found.error) {
        fail(found.error);
        return;
      }
      controlResult(ws, env, 'admin', true, { entry: memoryView(found.entry, { withHistory: true }) });
      return;
    }
    case 'memory-list': {
      const roomId = typeof req.roomId === 'string' ? req.roomId : '';
      const keyword = String(req.q || '').trim().toLowerCase();
      const author = String(req.author || '').trim();
      const tag = String(req.tag || '').trim();
      const includeDeleted = req.includeDeleted !== false; // 管理员默认连已删除一起看
      const deletedOnly = req.deletedOnly === true;        // 只看回收站
      const limit = Math.min(Math.max(Number(req.limit) || 50, 1), 100);
      const offset = Math.max(Number(req.cursor) || 0, 0);
      let list = [...memories.values()];
      if (roomId) {
        list = list.filter(entry => entry.roomId === roomId);
      }
      if (deletedOnly) {
        list = list.filter(entry => entry.deleted);
      } else if (!includeDeleted) {
        list = list.filter(entry => !entry.deleted);
      }
      if (author) {
        list = list.filter(entry => entry.author === author || entry.updatedBy === author);
      }
      if (tag) {
        list = list.filter(entry => entry.tags.includes(tag));
      }
      if (keyword) {
        list = list.filter(entry => entry.text.toLowerCase().includes(keyword)
          || entry.tags.some(item => item.toLowerCase().includes(keyword)));
      }
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      const page = list.slice(offset, offset + limit);
      controlResult(ws, env, 'admin', true, {
        total: list.length,
        nextCursor: offset + limit < list.length ? String(offset + limit) : '',
        entries: page.map(entry => memoryView(entry)),
        rooms: [...rooms.values()].map(room => ({ id: room.id, name: room.name, ...memoryRoomStats(room.id) })),
      });
      return;
    }
    case 'memory-update': {
      const found = memoryEntryFor(id, req.entryId, true);
      if (found.error) {
        fail(found.error);
        return;
      }
      const { entry, room } = found;
      const nextText = req.text === undefined ? entry.text : String(req.text).trim();
      if (!nextText || nextText.length > MEMORY_TEXT_MAX) {
        fail(`正文需为 1~${MEMORY_TEXT_MAX} 字符`);
        return;
      }
      const nextTags = req.tags === undefined ? entry.tags : sanitizeMemoryTags(req.tags);
      if (nextTags === undefined) {
        fail('标签格式不正确');
        return;
      }
      entry.history.push({
        revision: entry.revision,
        by: entry.updatedBy,
        at: entry.updatedAt,
        text: entry.text,
        tags: entry.tags,
      });
      trimMemoryHistory(entry);
      entry.text = nextText;
      entry.tags = nextTags;
      entry.revision += 1;
      entry.updatedBy = id;
      entry.updatedAt = Date.now();
      delete entry.deleted; // 管理员编辑即视为恢复
      saveMemory();
      log('warn', `管理员 ${id} 强制更新记忆`, { entryId: entry.id, revision: entry.revision });
      broadcastMemoryEvent(room, 'updated', entry, id);
      controlResult(ws, env, 'admin', true, { entry: memoryView(entry) });
      return;
    }
    case 'memory-restore': {
      const found = memoryEntryFor(id, req.entryId, true);
      if (found.error) {
        fail(found.error);
        return;
      }
      const { entry, room } = found;
      const targetRevision = req.revision === undefined ? undefined : Number(req.revision);
      if (targetRevision !== undefined) {
        const version = entry.history.find(item => item.revision === targetRevision);
        if (!version) {
          fail(`找不到版本 ${req.revision}`);
          return;
        }
        entry.history.push({
          revision: entry.revision,
          by: entry.updatedBy,
          at: entry.updatedAt,
          text: entry.text,
          tags: entry.tags,
        });
        trimMemoryHistory(entry);
        entry.text = version.text;
        entry.tags = version.tags;
        entry.revision += 1;
      }
      delete entry.deleted;
      entry.updatedBy = id;
      entry.updatedAt = Date.now();
      saveMemory();
      log('warn', `管理员 ${id} 恢复记忆`, { entryId: entry.id, revision: entry.revision, rollback: targetRevision });
      broadcastMemoryEvent(room, 'restored', entry, id);
      controlResult(ws, env, 'admin', true, { entry: memoryView(entry) });
      return;
    }
    case 'memory-purge': {
      if (typeof req.entryId === 'string' && req.entryId) {
        const entry = memories.get(req.entryId);
        if (!entry) {
          fail('记忆不存在');
          return;
        }
        const room = rooms.get(entry.roomId);
        memoryIndexRemove(entry.id);
        saveMemory();
        log('warn', `管理员 ${id} 彻底删除记忆`, { entryId: entry.id, roomId: entry.roomId });
        broadcastMemoryEvent(room, 'purged', entry, id);
        controlResult(ws, env, 'admin', true, { entryId: entry.id });
        return;
      }
      const roomId = typeof req.roomId === 'string' ? req.roomId : '';
      if (!roomId) {
        fail('需要 entryId 或 roomId');
        return;
      }
      if (req.confirm !== true) {
        fail('清空房间记忆需要 confirm=true');
        return;
      }
      const room = rooms.get(roomId);
      const removed = purgeRoomMemories(roomId);
      saveMemory();
      log('warn', `管理员 ${id} 清空房间记忆`, { roomId, room: room ? room.name : '', removed });
      if (room) {
        broadcastMemoryEvent(room, 'purged', null, id);
      }
      controlResult(ws, env, 'admin', true, { roomId, removed });
      return;
    }
    case 'memory-stats': {
      const deleted = [...memories.values()].filter(entry => entry.deleted).length;
      controlResult(ws, env, 'admin', true, {
        total: memories.size,
        active: memories.size - deleted,
        deleted,
        bytes: [...memories.values()].reduce((sum, entry) => sum + Buffer.byteLength(entry.text, 'utf8'), 0),
        rooms: [...rooms.values()].map(room => ({ id: room.id, name: room.name, ...memoryRoomStats(room.id) })),
      });
      return;
    }
    default:
      fail(`不支持的操作「${op || '(空)'}」`);
  }
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  // 探针端点：只回计数与状态，不回任何 id
  if (pathname === '/healthz') {
    let assetBytes = 0;
    for (const asset of assets.values()) {
      if (!asset.revoked) {
        assetBytes += asset.size;
      }
    }
    let diskFree = 0;
    let diskTotal = 0;
    try {
      const stat = fs.statfsSync(STATE_ROOT);
      diskFree = stat.bavail * stat.bsize;
      diskTotal = stat.blocks * stat.bsize;
    } catch {
      // 某些沙箱/文件系统不支持 statfs，磁盘信息留空
    }
    const body = JSON.stringify({
      status: 'ok',
      version: RELAY_VERSION,
      protocol: RELAY_VERSION,
      uptimeSec: Math.round(process.uptime()),
      peers: peers.size,
      rooms: rooms.size,
      bans: banned.size,
      memories: memories.size,
      messages: messageCount(),
      assets: assets.size,
      assetBytes,
      diskFree,
      diskTotal,
      dataDir: STATE_ROOT,
      tokenRequired: TOKEN !== '',
      adminEnabled: ADMIN_TOKEN !== '',
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`${body}\n`);
    return;
  }
  // 在线名单：带令牌查询，供客户端连接前检查 id 是否已被占用（不含任何档案信息）
  if (pathname === '/peers') {
    if (!tokenMatches(req.headers.authorization || '')) {
      log('warn', '拒绝查询在线名单：令牌不正确', { ip: remoteOf(req) });
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"error":"unauthorized"}\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`${JSON.stringify({ peers: [...peers.keys()] })}\n`);
    return;
  }
  if (pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('talk2copilot relay ok\n');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');
});

// 必须在 WebSocketServer 构造之前注册：ws 构造时会把 http server 的 error 转发给自己的
// 'error' 事件，而 wss 上无监听者时会抛出未捕获异常、中断 emit 循环，使本监听器永不执行
server.on('error', err => {
  log('error', `监听失败：${err.message}`, { code: err.code, host: HOST, port: PORT });
  process.exit(1);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/ws', 'http://localhost');
  const id = url.searchParams.get('id') || '';
  const auth = req.headers.authorization || '';
  const clientVersion = String(req.headers['x-client-version'] || '');
  const clientKind = normalizeClientKind(req.headers['x-client-kind']);
  const adminHeader = String(req.headers['x-admin-token'] || '');
  // 诊断用：真实客户端 IP（隧道后面 socket 对端永远是 127.0.0.1）、id 与连接建立时间
  ws.clientIp = clientIpOf(req);
  ws.peerId = id;
  ws.connectedAt = Date.now();

  if (!tokenMatches(auth)) {
    log('warn', '拒绝连接：令牌不正确', { ip: ws.clientIp });
    ws.close(4001, 'unauthorized');
    return;
  }
  // 接入门禁：extension / dsh 都按扩展版本精确匹配（-testN / -testN.M 后缀忽略）。
  // 协议版本 = 扩展版本号，不再有独立的 x-protocol。
  if (normalizeVersion(clientVersion) !== normalizeVersion(RELAY_VERSION)) {
    log('warn', '拒绝连接：客户端版本与中继不一致', {
      id, kind: clientKind, relayVersion: RELAY_VERSION,
      clientVersion: clientVersion || '(未上报)', ip: ws.clientIp,
    });
    ws.close(4008, `version mismatch: relay ${RELAY_VERSION}`);
    return;
  }
  if (!id) {
    log('warn', '拒绝连接：缺少 id', { ip: remoteOf(req) });
    ws.close(4002, 'missing id');
    return;
  }
  if (id === 'server') {
    // 'server' 是档案上报的保留地址，不能同时作为设备 id，否则该设备的消息会被静默吞掉
    log('warn', '拒绝连接：id 为保留地址', { id, ip: ws.clientIp });
    ws.close(4003, 'reserved id');
    return;
  }
  if (banned.has(id)) {
    log('warn', '拒绝连接：设备已被封禁', { id, ip: ws.clientIp });
    ws.close(4007, 'banned');
    return;
  }
  // 管理令牌：错误不影响普通连接，只是该连接不具备管理权限
  ws.clientVersion = clientVersion;
  ws.clientKind = clientKind;
  ws.isAdmin = ADMIN_TOKEN !== '' && adminHeader !== '' && timingSafeEqualStr(adminHeader, ADMIN_TOKEN);

  const previous = peers.get(id);
  if (previous && previous !== ws && previous.readyState === previous.OPEN) {
    if (previous.isAlive === false) {
      // 旧连接已失去心跳（断电/断网残留，TCP 半开、收不到 FIN/RST）：
      // 直接接管，避免一个死连接挡住设备重新上线。
      log('warn', '接管失去心跳的残留连接（断电/断网遗留）', { id, ip: remoteOf(req) });
      previous.terminate();
    } else {
      // 旧连接仍活着（如同一台机器开了多个窗口）：拒绝新连接而不是顶掉旧的，
      // 由服务端做权威判定，避免双方互相顶下线、每秒抢一次连接
      log('warn', '拒绝连接：该 id 已在线', { id, ip: remoteOf(req) });
      ws.close(4005, 'id in use');
      return;
    }
  }
  if (previous && previous !== ws) {
    log('info', '接管同一 id 的残留连接（旧连接已不是 OPEN 状态）', { id });
  }
  peers.set(id, ws);
  log('info', `${id} 已上线`, {
    online: peers.size, ip: ws.clientIp, version: clientVersion || '(未上报)', kind: clientKind, admin: ws.isAdmin === true,
  });
  broadcastTrustState();
  touchRooms();
  // 房间摘要含在线成员：上下线会改变它，因此这里用 touchRooms（presence + room-event）而不是只广播 presence

  ws.on('message', data => {
    if (shuttingDown) {
      return;
    }
    let env;
    try {
      env = JSON.parse(data.toString());
    } catch {
      log('debug', '收到无法解析的数据，已忽略', { id });
      return;
    }
    if (!env || typeof env.to !== 'string' || env.kind === 'presence'
      || env.kind === 'room-event' || env.kind === 'error' || env.kind === 'ack') {
      return;
    }
    // 房间消息 / 房间资产：中继是唯一权威，直接在这里处理，不再点对点转发
    if (env.kind === 'message') {
      handleRoomMessage(ws, id, env);
      return;
    }
    if (env.kind === 'asset') {
      handleAssetOp(ws, id, env);
      return;
    }
    // 控制面与档案上报：客户端以 to='server' 发送，均由中继处理
    if (env.to === 'server') {
      if (env.kind === 'room') {
        handleRoomOp(ws, id, env);
        return;
      }
      if (env.kind === 'admin') {
        handleAdminOp(ws, id, env);
        return;
      }
      if (env.kind === 'memory') {
        handleMemoryOp(ws, id, env);
        return;
      }
      if (env.kind === 'trust') {
        handleTrustOp(ws, id, env);
        return;
      }
      if (env.profile && typeof env.profile === 'object') {
        const role = (typeof env.profile.role === 'string' ? env.profile.role : '').slice(0, 200);
        const scope = (typeof env.profile.scope === 'string' ? env.profile.scope : '').slice(0, 200);
        // 设备类型以连接握手为准，客户端自报的 profile.kind 不可信
        const kind = ws.clientKind || 'extension';
        // availability：auto = 无人值守开，消息到达后自动处理；manual = 只进收件箱等人工处理
        const availability = env.profile.availability === 'auto' ? 'auto' : 'manual';
        const previous = profiles.get(id);
        if (!previous || previous.role !== role || previous.scope !== scope
          || previous.kind !== kind || previous.availability !== availability) {
          profiles.set(id, { id, role, scope, kind, availability });
          log('info', `${id} 已上报档案`, {
            roleChars: role.length, scopeChars: scope.length, kind, availability, total: profiles.size,
          });
          broadcastPresence();
        }
      }
      return;
    }
    // 不再支持点对点转发：所有消息必须带 roomId 发往房间
    log('debug', '拒绝非房间消息：请带 roomId 发送', { from: id, to: env.to, kind: String(env.kind) });
    rejectEnvelope(ws, env, '当前版本只支持房间消息：请带 roomId 发送');
  });

  ws.on('close', (code, reason) => {
    if (peers.get(id) === ws) {
      peers.delete(id);
      // 按连接归属删除档案：被接管连接的迟到 close 不会清掉新连接的档案
      profiles.delete(id);
      trustGrants.delete(id);
      // 记全关闭细节：区分"客户端主动断 / 网络断 / 心跳被踢"时靠这几项
      log('info', `${id} 已离线`, {
        online: peers.size,
        ip: ws.clientIp || remoteOf(req),
        code,
        reason: reason ? reason.toString() : '',
        aliveSec: Math.round((Date.now() - (ws.connectedAt || Date.now())) / 1000),
        missedHeartbeats: ws.missedHeartbeats || 0,
      });
      if (!shuttingDown) {
        // 在场成员离线同样会改变房间摘要里的在线成员，需一并下发 room-event
        touchRooms();
        broadcastTrustState();
      }
    }
  });
  ws.on('error', err => {
    log('warn', `连接出错：${err.message}`, { id });
  });

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
});

heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState !== ws.OPEN) {
      continue;
    }
    if (ws.isAlive === false) {
      ws.missedHeartbeats = (ws.missedHeartbeats || 0) + 1;
      if (ws.missedHeartbeats >= HEARTBEAT_MAX_MISSED) {
        log('warn', '心跳超时，断开连接', {
          id: ws.peerId || '(未知)',
          ip: ws.clientIp || '',
          aliveSec: Math.round((Date.now() - (ws.connectedAt || Date.now())) / 1000),
          missed: ws.missedHeartbeats,
        });
        // 先发关闭帧再强杀：链路其实还活着（只是 pong 迟到）时，对端能拿到 1011 而不是 1006
        try {
          ws.close(1011, 'heartbeat timeout');
        } catch {
          // 忽略：下面的兜底 terminate 负责收尾
        }
        const killer = setTimeout(() => {
          if (ws.readyState !== ws.CLOSED) {
            ws.terminate();
          }
        }, HEARTBEAT_CLOSE_GRACE_MS);
        killer.unref();
        continue;
      }
    } else {
      ws.missedHeartbeats = 0;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

/** 收到 SIGTERM/SIGINT：先给客户端发关闭帧再退出，超时兜底强制退出 */
function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  log('info', `收到 ${signal}，开始关闭`, { peers: peers.size });
  clearInterval(heartbeatTimer);
  for (const ws of wss.clients) {
    ws.close(1001, 'server shutting down');
  }
  const force = setTimeout(() => {
    log('warn', '等待连接关闭超时，强制退出');
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
  force.unref();
  server.close(() => {
    log('info', '已停止监听，退出');
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

loadBans();
loadState();
loadMemory();
loadMessages();
loadAssets();
loadCursors();
cleanupUploads();
const uploadCleanupTimer = setInterval(cleanupUploads, 60 * 60 * 1000);
uploadCleanupTimer.unref();

server.listen(PORT, HOST, () => {
  log('info', '中继服务已启动', {
    address: `http://${HOST}:${PORT}`,
    version: RELAY_VERSION,
    protocol: RELAY_VERSION,
    tokenRequired: TOKEN !== '',
    adminEnabled: ADMIN_TOKEN !== '',
    banFile: BAN_FILE,
    roomsFile: ROOMS_FILE,
    memoryFile: MEMORY_FILE,
    messagesDir: MESSAGES_DIR,
    filesDir: FILES_DIR,
    assetsFile: ASSETS_FILE,
    cursorsFile: CURSORS_FILE,
    logLevel: LOG_LEVEL,
    pid: process.pid,
  });
  if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    // 枚举失败或没有非环回 IPv4 时返回空数组：不再打印一条 "urls":[] 的 INFO，
    // 避免与前面的降级 WARN 语义矛盾
    const urls = lanAddresses();
    if (urls.length > 0) {
      log('info', '局域网监听地址（对外请经 TLS 反向代理 / 隧道以 wss:// 接入）', { urls });
    }
  }
  if (!TOKEN) {
    log('warn', '未设置 TALK2COPILOT_TOKEN：任何能访问该端口的人都能接入，对外暴露（反向代理 / 隧道 / 内网）时必须设置令牌');
  }
});

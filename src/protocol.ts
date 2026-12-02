/**
 * 双端共享的消息协议：扩展 / DSH ↔ 中继。
 * 中继是房间消息、待回复、共享文件与在线状态的权威；客户端只发请求、渲染缓存。
 * relay/server.js 直接按同样的字段处理，改动本文件时需同步中继。
 */

/**
 * 协议版本 = 扩展版本号（握手头 x-client-version，-testN 归一化）。
 * 不再维护独立的协议号：中继、扩展、DSH 必须同版本接入。
 */
export const PROTOCOL_VERSION = '2026.11.12';

/** 房间共享资产：单个文件大小上限与上传/下载分块大小 */
export const ASSET_MAX_BYTES = 64 * 1024 * 1024;
export const ASSET_CHUNK_BYTES = 512 * 1024;

/**
 * 设备类型（握手头 x-client-kind，缺省 extension）：
 * extension = VS Code 扩展、dsh = DeepSeek Harness。
 * 手机端支持已移除，后续按房间时间线重构。
 */
export type ClientKind = 'extension' | 'dsh';

/** 沟通方档案：角色 / 负责内容，用于双方 Copilot 相互理解 */
export interface ColleagueProfile {
  id: string;
  role: string;
  scope: string;
  /** 设备类型：由中继按连接握手标识下发；历史中继/旧客户端不带，按 extension 处理 */
  kind?: ClientKind;
  /** auto = 无人值守开（收到 @ 自动处理）；manual = 只进收件箱等人工处理 */
  availability?: 'auto' | 'manual';
}

/**
 * 房间摘要（中继下发，按接收者定制）。
 * 房间 = 可见域 = 会话：消息对房间成员可见，@ 决定谁必须回复。
 * members 仅同房间成员与管理员可见；blocked（禁止再加入名单）与 bannedMembers 仅管理员可见。
 */
export interface RoomSummary {
  id: string;
  name: string;
  /** 所属分类 id（中继分类只做分组与排序；空串表示未分类） */
  categoryId: string;
  /** 创建该房间的管理员 id（仅供展示与审计；房间管理权始终在管理令牌持有者手里） */
  createdBy: string;
  hasPassword: boolean;
  memberCount: number;
  /** 房间内未删除的共享记忆条数（中继下发，用于界面提示） */
  memoryCount: number;
  /** 请求者是否已在该房间中 */
  joined: boolean;
  members?: string[];
  /** 成员中当前在线的 id（与 members 同权限可见）：用于界面标注离线成员 */
  onlineMembers?: string[];
  blocked?: string[];
  /** 成员中被中继封禁（设备级）的 id：仅管理员可见；封禁需管理员解除，这里只做标注 */
  bannedMembers?: string[];
  /** 未读消息数（seq 大于本设备已读游标，且不是自己发的） */
  unread?: number;
  /** @我 且我还没回复的消息数 */
  mustReply?: number;
  /** 我发出、还有被 @ 成员未回复的消息数 */
  awaiting?: number;
  /** 本设备在该房间的已读游标（中继权威） */
  readSeq?: number;
  /** 房间内消息总数（永久保留；管理页统计用） */
  messageCount?: number;
  /** 房间内未撤销资产数 */
  assetCount?: number;
  /** 最近一条消息摘要（房间列表展示用，不含正文以外的隐私数据） */
  lastMessage?: { id: string; seq: number; from: string; ts: number; kind: string; text: string };
}

/** 房间消息：中继分配 seq 与 ts，客户端按 seq 排序 */
export interface RoomMessage {
  id: string;
  roomId: string;
  seq: number;
  ts: number;
  from: string;
  text: string;
  snippet?: string;
  snippetLanguage?: string;
  intent?: 'ask' | 'task';
  /** 被 @ 的成员 id：非空 = 这些成员必须回复；空/缺省 = 通知 */
  mentions?: string[];
  /** 回复哪条消息 */
  replyTo?: string;
  /** 引用的共享资产 id */
  assetRefs?: string[];
  kind: 'message' | 'asset-share' | 'asset-revoke' | 'system';
}

/** 房间共享资产：文件本体在中继，客户端按需下载 */
export interface RoomAsset {
  assetId: string;
  roomId: string;
  name: string;
  size: number;
  sha256: string;
  owner: string;
  createdAt: number;
  messageId?: string;
  revoked?: { by: string; at: number };
}

/** 单条消息的权威状态（wait_reply / 详情用） */
export interface RoomMessageInfo {
  message: RoomMessage;
  /** 还没回复的被 @ 成员 */
  pendingMembers: string[];
  /** 已收到的回复（按 seq 升序） */
  replies: RoomMessage[];
}

/** 房间分类：仅用于分组与排序，不承载任何权限；由中继管理员维护并随房间状态落盘 */
export interface RoomCategory {
  id: string;
  name: string;
  createdAt: number;
}

/** 记忆条目（中继 memory 操作返回；history 仅在 get 时下发） */
export interface MemoryEntry {
  id: string;
  roomId: string;
  roomName: string;
  text: string;
  tags: string[];
  author: string;
  createdAt: number;
  revision: number;
  updatedBy: string;
  updatedAt: number;
  /** 来源消息 / 文件编号（可选） */
  sourceRequestId?: string;
  /** 软删除标记 */
  deleted?: { by: string; at: number };
  /** 历史版本（get 时下发）：最近 10 版，不含当前版 */
  history?: MemoryHistoryVersion[];
  /** 检索分（仅 query 返回） */
  score?: number;
}

/** 记忆历史版本 */
export interface MemoryHistoryVersion {
  revision: number;
  by: string;
  at: number;
  text: string;
  tags: string[];
}

/** 管理员视角的在线设备（仅 admin.list 下发） */
export interface AdminDevice {
  id: string;
  /** 客户端上报的扩展版本（-testN / -testN.M 后缀会被中继忽略，但仍原样记录） */
  version: string;
  admin: boolean;
  /** 设备类型（中继按握手头 x-client-kind 标注；旧客户端为 extension） */
  kind?: ClientKind;
  /** 所在房间 id */
  roomIds: string[];
}

export type MessageKind = 'hello' | 'message' | 'presence' | 'room' | 'admin'
  | 'room-event' | 'memory' | 'memory-event' | 'trust' | 'error' | 'ack' | 'asset';

export interface MessageEnvelope {
  /** 协议版本 = 扩展版本号（仅诊断；接入门禁看握手头） */
  v: string;
  kind: MessageKind;
  /** 消息唯一 id（客户端生成时同时作为幂等键） */
  id: string;
  from: string;
  to: string;
  ts: number;
  /** 房间消息 / 房间控制面 / 资产操作：房间 id */
  roomId?: string;
  /** 房间消息：中继分配的房间内顺序号 */
  seq?: number;
  /** 房间消息的业务类型（信封 kind 恒为 message） */
  messageKind?: 'message' | 'asset-share' | 'asset-revoke' | 'system';
  /** 房间消息：被 @ 的成员 id；非空 = 这些成员必须回复，空/缺省 = 通知 */
  mentions?: string[];
  /** 房间消息：回复哪条消息 */
  replyTo?: string;
  /** 房间消息：引用的共享资产 id */
  assetRefs?: string[];
  /** hello：携带发送方档案（中继登记后下发） */
  profile?: ColleagueProfile;
  /** 房间消息：正文与可选代码片段 */
  text?: string;
  snippet?: string;
  snippetLanguage?: string;
  /**
   * 房间消息：意图标记。'task' = 请求被 @ 的那一位执行写操作
   *（需对方已授权，未授权会被拒）；缺省一律按 'ask'（只问信息）处理。
   */
  intent?: 'ask' | 'task';
  /** presence：中继广播的在线成员名单（仅由中继发往客户端） */
  peers?: string[];
  /** presence：中继广播的在线档案目录（含 availability） */
  profiles?: ColleagueProfile[];
  /**
   * 控制面（kind=room/admin/memory/trust/asset）：操作名与请求/应答载荷。
   * 请求由客户端发往 to='server'；中继的应答 id 与请求相同（用于关联）。
   */
  op?: string;
  payload?: Record<string, unknown>;
  /** 控制面应答：失败原因（ok=false 时） */
  error?: string;
  /** room-event：按接收者定制的房间列表与分类列表（仅由中继生成） */
  rooms?: RoomSummary[];
  categories?: RoomCategory[];
  /** error（中继拒收回执）：被拒的原消息 id */
  refId?: string;
  /** ack：发送回执 */
  ok?: boolean;
  deliveredTo?: string[];
  offlineMembers?: string[];
  /** 失败原因（ok=false 时） */
  reason?: string;
  /** asset：当前操作的资产 id */
  assetId?: string;
  /** asset：文件元数据 */
  file?: { name: string; size: number; sha256: string };
  /** asset：上传/下载分块内容（base64）与偏移 */
  data?: string;
  offset?: number;
  /** room-event / memory-event 附加定位信息 */
  entryId?: string;
  revision?: number;
  by?: string;
}

let seq = 0;

export function makeId(prefix = 'm'): string {
  seq = (seq + 1) % 1000;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function makeEnvelope(partial: Omit<MessageEnvelope, 'v' | 'id' | 'ts'> & { id?: string }): MessageEnvelope {
  return {
    v: PROTOCOL_VERSION,
    id: partial.id ?? makeId(),
    ts: Date.now(),
    ...partial,
  };
}

/** 中继模式下按 kind / id / from / to 做的最小校验（v 仅诊断，不参与门禁） */
export function isEnvelope(value: unknown): value is MessageEnvelope {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const e = value as Partial<MessageEnvelope>;
  return typeof e.id === 'string' && typeof e.from === 'string' && typeof e.to === 'string'
    && (e.kind === 'hello' || e.kind === 'message' || e.kind === 'presence'
      || e.kind === 'room' || e.kind === 'admin' || e.kind === 'room-event' || e.kind === 'memory'
      || e.kind === 'memory-event' || e.kind === 'trust' || e.kind === 'error'
      || e.kind === 'ack' || e.kind === 'asset');
}

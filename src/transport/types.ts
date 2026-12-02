import { Event } from 'vscode';
import { MessageEnvelope, RoomAsset, RoomMessage } from '../protocol';

export type ConnState = 'stopped' | 'connecting' | 'online' | 'offline';

export interface TransportStatus {
  state: ConnState;
  detail: string;
}

/** 中继控制面操作结果 */
export interface ControlResult {
  ok: boolean;
  error?: string;
  /** 原始应答信封（ok=true 时携带 payload） */
  env?: MessageEnvelope;
}

/**
 * 中继下发的共享记忆变更通知（memory-event）。
 * 只带定位信息、不带正文：客户端据此重新向中继拉取权威数据，不维护本地副本。
 */
export interface MemoryChange {
  roomId: string;
  roomName: string;
  /** created | updated | deleted | restored | purged */
  action: string;
  entryId: string;
  revision: number;
  by: string;
}

/** 发送一条房间消息的入参 */
export interface SendRoomMessageInput {
  /** 可复用的幂等键：重试同一条消息时传入上次的 message_id */
  id?: string;
  roomId: string;
  text: string;
  snippet?: string;
  snippetLanguage?: string;
  intent?: 'ask' | 'task';
  /** 被 @ 成员：非空 = 这些成员必须回复；空/缺省 = 通知 */
  mentions?: string[];
  replyTo?: string;
  assetRefs?: string[];
}

/** 中继对房间消息的发送回执 */
export interface SendRoomMessageResult {
  ok: boolean;
  error?: string;
  messageId: string;
  roomId: string;
  seq?: number;
  ts?: number;
  deliveredTo?: string[];
  offlineMembers?: string[];
}

/** 一次房间同步的结果（按加入的房间） */
export interface RoomSyncRow {
  room: {
    id: string;
    name: string;
    joined: boolean;
    unread?: number;
    mustReply?: number;
    awaiting?: number;
    messageCount?: number;
    assetCount?: number;
    lastMessage?: { id: string; seq: number; from: string; ts: number; kind: string; text: string };
    [key: string]: unknown;
  };
  lastSeq: number;
  messages: RoomMessage[];
  assets: RoomAsset[];
}

/** 历史消息（向上/向下翻页） */
export interface RoomHistoryResult {
  roomId: string;
  messages: RoomMessage[];
  lastSeq: number;
  hasMoreAfter?: boolean;
  hasMoreBefore?: boolean;
  assets?: RoomAsset[];
}

/** 单条消息的权威状态 */
export interface RoomMessageInfoResult {
  roomId: string;
  message: RoomMessage;
  pendingMembers: string[];
  replies: RoomMessage[];
}

/** 资产上传 / 下载结果 */
export interface AssetUploadResult {
  assetId: string;
  messageId: string;
  seq: number;
  dedupe?: boolean;
}

/** 通信通道统一抽象：中继是房间消息、待回复与共享文件的权威 */
export interface Transport {
  /** 中继推来的房间消息（所有加入房间的在线消息） */
  readonly onMessage: Event<MessageEnvelope>;
  readonly onStatus: Event<TransportStatus>;
  /** 中继以 error 信封拒收某条请求（原请求 id 在 refId） */
  readonly onRejected: Event<MessageEnvelope>;
  /** 中继下发的共享记忆变更通知 */
  readonly onMemoryEvent: Event<MemoryChange>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 发送房间消息并等待中继 ack（未连接时直接失败，不做本地排队） */
  sendRoomMessage(input: SendRoomMessageInput): Promise<SendRoomMessageResult>;
  /** 同步所有已加入房间的增量消息与资产；cursors 为 roomId → 已同步 seq */
  syncRooms(cursors: Record<string, number>): Promise<ControlResult>;
  /** 加载某房间历史消息 */
  history(roomId: string, options?: { afterSeq?: number; beforeSeq?: number; limit?: number }): Promise<ControlResult>;
  /** 更新房间已读游标 */
  markRead(roomId: string, seq: number): Promise<ControlResult>;
  /** 查询单条消息的待回复成员与已收到回复 */
  messageInfo(messageId: string): Promise<ControlResult>;
  /** 资产操作：upload-begin / upload-chunk / upload-end / list / get / revoke / purge */
  assetOp(op: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<ControlResult>;
  /** 某个同事当前是否可达（presence） */
  isOnline(peerId: string): boolean;
  /** 中继控制面操作（房间 / 管理 / 记忆 / 信任授权 / 资产） */
  controlOp(kind: 'room' | 'admin' | 'memory' | 'trust' | 'asset', op: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<ControlResult>;
  /** 上报"我授权了哪些同事可以对我执行写操作" */
  reportTrust(grantees: string[]): void;
  /** 上报当前档案与 availability（无人值守开/关）；未连接时静默丢弃，变化时才真正发送 */
  reportProfile(): void;
}

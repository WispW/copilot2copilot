import * as vscode from 'vscode';
import { AssetHub } from './assets';
import { Injector } from './injector';
import { disposeLogger, log, logError, showLogs } from './logger';
import { ConsolePanel } from './panel';
import { AdminDevice, RoomSummary } from './protocol';
import { StatusBar } from './statusBar';
import { CachedMessage, Store } from './store';
import { registerTools, ReplyWaiter, ToolDeps } from './tools';
import { RelayTransport } from './transport/relay';
import { Transport, TransportStatus } from './transport/types';

let currentTransport: Transport | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  log('扩展已激活');
  const store = new Store(context);
  const waiters = new ReplyWaiter();
  const injector = new Injector(store, waiters, context.extensionUri);
  const assetHub = new AssetHub(store, () => currentTransport);
  assetHub.cleanupStaleTransferFiles();
  let status: TransportStatus = { state: 'stopped', detail: '未启动' };
  let transportDisposables: vscode.Disposable[] = [];

  /**
   * 在线同事 id：状态栏与列表共用的实时数据源。
   * 只排除"指向自己"的条目；**不能**在这里排除已停用条目——列表用它判断"是否在线"，
   * 一旦剔除，用户点「停用」会让整行消失且无法再启用（停用的对端本身仍是在线的）。
   */
  const getOnlineIds = (): string[] =>
    store.config.colleagues
      .filter(c => c.id !== store.config.identity.id && c.relayPeerId !== store.config.identity.id)
      .filter(c => currentTransport?.isOnline(c.id))
      .map(c => c.id);

  const statusBar = new StatusBar(store, getOnlineIds);
  context.subscriptions.push(statusBar);

  /**
   * 写授权名单变化时上报中继（避免任意配置变更都重发；重连时由传输层在 onopen 自动整体重报）。
   * 初始哨兵与任何名单串都不同：取消最后一个授权时也能正确触发一次上报。
   */
  let lastTrustKey = '\u0000';
  const reportTrustIfChanged = (): void => {
    const list = store.execGrantees().sort();
    const key = list.join(',');
    if (key === lastTrustKey) {
      return;
    }
    lastTrustKey = key;
    currentTransport?.reportTrust(list);
  };

  /** 刷新管理员视角的在线设备与封禁名单（管理令牌未通过时清空并标记未验证） */
  const refreshAdmin = async (): Promise<void> => {
    const transport = currentTransport;
    if (!transport) {
      store.setAdminState([], [], false);
      return;
    }
    const result = await transport.controlOp('admin', 'list');
    if (!result.ok || !result.env) {
      store.setAdminState([], [], false);
      return;
    }
    const data = (result.env.payload ?? {}) as { devices?: AdminDevice[]; bans?: string[] };
    store.setAdminState(data.devices ?? [], data.bans ?? [], true);
  };

  /** 从众中继同步已加入房间的增量消息与游标（连接成功、加入/退出房间后调用） */
  const syncNow = async (): Promise<void> => {
    const transport = currentTransport;
    if (!transport) {
      return;
    }
    const before = store.getCursors();
    const result = await transport.syncRooms(before);
    if (!result.ok) {
      log(`[relay] 同步房间失败：${result.error ?? '未知原因'}`);
      return;
    }
    const payload = (result.env?.payload ?? {}) as {
      rooms?: Array<{
        room?: RoomSummary;
        lastSeq?: number;
        messages?: CachedMessage[];
      }>;
    };
    const messages: CachedMessage[] = [];
    const cursors = new Map<string, number>();
    const roomMap = new Map<string, RoomSummary>(store.getRooms().map(room => [room.id, room]));
    const returnedRooms = new Set<string>();
    for (const row of payload.rooms ?? []) {
      const roomId = row.room?.id;
      if (!roomId) {
        continue;
      }
      returnedRooms.add(roomId);
      roomMap.set(roomId, row.room as RoomSummary);
      const lastSeq = Number(row.lastSeq);
      if (Number.isFinite(lastSeq)) {
        // 中继序号回退（房间消息被 purge 后重新从 1 开始）：清掉本地缓存与同步游标
        if (lastSeq < (before[roomId] ?? 0)) {
          await store.clearRoomMessages(roomId);
        }
        cursors.set(roomId, lastSeq);
      }
      if (Array.isArray(row.messages)) {
        messages.push(...row.messages);
      }
    }
    // 已解散/被移出、不再出现在同步结果里的房间：清掉本地缓存
    for (const room of store.getRooms()) {
      if (room.joined && !returnedRooms.has(room.id)) {
        await store.clearRoomMessages(room.id);
      }
    }
    const existingIds = new Set(store.listMessages(5000).map(item => item.id));
    const fresh = messages.filter(item => !existingIds.has(item.id));
    // 先落消息，再落游标：中途退出不会留下“游标已过、消息未存”的空洞
    if (messages.length > 0) {
      await store.upsertMessages(messages);
    }
    for (const [roomId, seq] of cursors) {
      store.setCursor(roomId, seq);
    }
    if (roomMap.size > 0) {
      store.setRooms([...roomMap.values()]);
    }
    log(`[relay] 房间同步完成：${messages.length} 条消息（新增 ${fresh.length} 条）`);
    // 断线期间收到的 @ / 回复也要按无人值守规则处理
    for (const msg of fresh) {
      await injector.handleSyncedMessage(msg, true);
    }
  };

  const restart = async (): Promise<void> => {
    log('重启通道：中继模式');
    // 每次连接都记一笔历史（启动自动连接、点「连接」、切换中继都走这里）
    await store.rememberRelay(store.config.relay.url);
    transportDisposables.forEach(d => d.dispose());
    transportDisposables = [];
    await currentTransport?.stop();

    // 复用同一个传输实例：断开期间入队的未发消息保存在它的队列里，重连后补发；
    // 每次重建实例会让队列连同旧实例一起被丢弃（消息静默消失）
    const transport: Transport = currentTransport instanceof RelayTransport
      ? currentTransport
      : new RelayTransport(store);
    currentTransport = transport;
    transportDisposables.push(
      transport.onMessage(env => {
        void injector.handleIncoming(env);
      }),
      transport.onRejected(env => {
        // 中继拒收回执：工具层的发送 Promise 已按 refId 失败，这里只做事后提示
        log(`中继拒收回执：${env.error ?? ''}（原请求 ${env.refId ?? ''}）`);
        if (!env.refId) {
          void vscode.window.showWarningMessage(`Copilot2Copilot：${env.error ?? '中继拒绝了请求'}`);
        }
      }),
      // 中继下发记忆变更：命中界面正在查看的房间时重新拉取（数据始终以中继为准）
      transport.onMemoryEvent(change => panel.onMemoryChanged(change)),
      transport.onStatus(s => {
        log(`状态：${s.state} · ${s.detail}`);
        status = s;
        statusBar.update(s);
        if (s.state === 'online') {
          void refreshAdmin();
          void syncNow();
        }
        panel.postState();
      }),
    );
    try {
      await transport.start();
    } catch (err) {
      logError('通道启动失败', err);
    }
  };

  /** 手动断开：停止通道并停在「已断开」，之后不再自动重连（点界面上的「连接」恢复） */
  const disconnect = async (): Promise<void> => {
    log('手动断开中继通道');
    transportDisposables.forEach(d => d.dispose());
    transportDisposables = [];
    await currentTransport?.stop();
    // 保留实例（不置空）：断开前入队、且已告知模型"待其上线后自动重发"的消息留在它的
    // 待发队列里，下次「连接」复用同一实例时补发；断开期间新消息也照此入队
    status = { state: 'stopped', detail: '已手动断开（点「连接」恢复）' };
    statusBar.update(status);
    panel.postState();
  };

  const panel = new ConsolePanel(context, store, {
    getStatus: () => status,
    getOnlineIds,
    restart,
    disconnect,
    control: (kind, op, payload) => currentTransport
      ? currentTransport.controlOp(kind, op, payload)
      : Promise.resolve({ ok: false, error: '尚未连接中继，请在上方点「连接」后再试' }),
    refreshAdmin,
    syncNow,
    manualInject: item => injector.forceInject(item),
    openFilesDir: () => {
      void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(assetHub.cacheDir()));
    },
    listAssets: (roomId, includeRevoked) => assetHub.list(roomId, includeRevoked),
    downloadAsset: (roomId, assetId, token) => assetHub.download(roomId, assetId, token),
    revokeAsset: (roomId, assetId) => assetHub.revoke(roomId, assetId),
  });

  const deps: ToolDeps = { store, waiters, getTransport: () => currentTransport, assetHub };
  registerTools(context, deps);

  context.subscriptions.push(
    vscode.commands.registerCommand('talk2copilot.openConsole', () => panel.show()),
    vscode.commands.registerCommand('talk2copilot.showLogs', () => showLogs()),
    vscode.commands.registerCommand('talk2copilot.testConnection', async () => {
      await restart();
      void vscode.window.showInformationMessage(`Copilot2Copilot：${status.detail}`);
    }),
    vscode.commands.registerCommand('talk2copilot.disconnect', async () => {
      await disconnect();
      void vscode.window.showInformationMessage('Copilot2Copilot：已断开中继连接（可在配置界面点「连接」恢复）。');
    }),
    store.onDidChange(() => {
      statusBar.update(status);
      reportTrustIfChanged();
      // 无人值守开关变化会影响 availability；reportProfile 内部会做去重
      (currentTransport as { reportProfile?: () => void } | undefined)?.reportProfile?.();
    }),
    new vscode.Disposable(() => {
      void currentTransport?.stop();
      currentTransport = undefined;
    }),
  );

  // 自动连接只做一次：失败即停在离线态，由用户点「连接」重试（不做任何后台重连）
  if (store.config.relay.autoConnect === false) {
    log('配置为启动时不自动连接，等待用户手动连接');
    status = { state: 'stopped', detail: '未自动连接（点「连接」开始）' };
    statusBar.update(status);
  } else {
    await restart();
    statusBar.update(status);
  }

  if (!context.globalState.get('talk2copilot.consoleShown')) {
    await context.globalState.update('talk2copilot.consoleShown', true);
    panel.show();
  }
}

export function deactivate(): void {
  log('扩展已停用');
  void currentTransport?.stop();
  currentTransport = undefined;
  disposeLogger();
}

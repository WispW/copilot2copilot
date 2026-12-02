import { Fragment } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ConfirmButton, Hint, Section } from '../components';
import { onAssetState, post } from '../api';
import type { Snapshot } from '../state';
import type { RoomAsset, RoomMessage } from '../../protocol';

function formatSize(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) {
    return `${n} 字节`;
  }
  if (n < 1048576) {
    return `${(n / 1024).toFixed(1)} KiB`;
  }
  return `${(n / 1048576).toFixed(2)} MiB`;
}

function kindLabel(msg: RoomMessage): string {
  if (msg.kind === 'asset-share') {
    return '共享文件';
  }
  if (msg.kind === 'asset-revoke') {
    return '取消共享';
  }
  if (msg.kind === 'system') {
    return '系统';
  }
  if (msg.intent === 'task') {
    return '写任务';
  }
  if (msg.mentions && msg.mentions.length > 0) {
    return '需要回复';
  }
  if (msg.replyTo) {
    return '回复';
  }
  return '通知';
}

function Bubble({ msg, me }: { msg: RoomMessage; me: string }) {
  const mine = msg.from === me;
  const mentionedMe = (msg.mentions ?? []).includes(me);
  return (
    <div class={`chat-row ${mine ? 'out' : 'in'}`}>
      <div class={`bubble ${mine ? 'out' : 'in'}${msg.intent === 'task' ? ' task' : ''}`}>
        <div class="bubble-meta">
          <b>{msg.from}</b>
          <span>#{msg.seq}</span>
          <span>{new Date(msg.ts).toLocaleString()}</span>
          <span class={`badge ${mentionedMe && !mine ? 'danger' : ''}`}>{kindLabel(msg)}</span>
          {msg.replyTo && <span class="hint">回复 #{msg.replyTo.slice(-6)}</span>}
        </div>
        {msg.text && <div class="bubble-text">{msg.text}</div>}
        {msg.assetRefs && msg.assetRefs.length > 0 && (
          <div class="file">
            文件资产：<code>{msg.assetRefs.join('、')}</code>
            {msg.kind === 'asset-share' ? '（已在下方房间文件列表中；下载用「下载」）' : ''}
          </div>
        )}
        {msg.mentions && msg.mentions.length > 0 && (
          <div class="hint">@ {msg.mentions.join('、')}（被 @ 的成员必须回复）</div>
        )}
        {msg.snippet && (
          <details>
            <summary>代码片段</summary>
            <pre class="body">{msg.snippet}</pre>
          </details>
        )}
        {!mine && (
          <div class="row-wrap">
            <button class="small" onClick={() => post({ type: 'manualInject', id: msg.id })}>交给 Copilot</button>
          </div>
        )}
      </div>
    </div>
  );
}

export function InboxPage({ snap }: { snap: Snapshot }) {
  const state = snap.state;
  const me = state?.effectiveIdentity.id ?? '';
  const rooms = (state?.rooms ?? []).filter(room => room.joined);
  const [activeRoomId, setActiveRoomId] = useState<string | undefined>(undefined);
  const [assets, setAssets] = useState<RoomAsset[]>([]);
  const [assetError, setAssetError] = useState<string | undefined>(undefined);
  const active = rooms.find(room => room.id === activeRoomId);

  useEffect(() => {
    if (activeRoomId && !rooms.some(room => room.id === activeRoomId)) {
      setActiveRoomId(undefined);
    }
  }, [activeRoomId, rooms]);

  useEffect(() => onAssetState(msg => {
    if (!activeRoomId || msg.roomId !== activeRoomId) {
      return;
    }
    setAssets(msg.assets ?? []);
    setAssetError(msg.error);
  }), [activeRoomId]);

  useEffect(() => {
    if (!active) {
      setAssets([]);
      setAssetError(undefined);
      return;
    }
    post({ type: 'assetList', roomId: active.id });
    const seq = active.lastMessage?.seq ?? 0;
    if (seq > 0) {
      post({ type: 'roomOp', op: 'read', payload: { roomId: active.id, seq } });
    }
  }, [active?.id, active?.lastMessage?.seq]);

  if (active) {
    const messages = (state?.messages ?? [])
      .filter(msg => msg.roomId === active.id)
      .sort((a, b) => a.seq - b.seq);
    return (
      <Fragment>
        <Section
          title={`房间「${active.name}」`}
          extra={<button onClick={() => setActiveRoomId(undefined)}>返回房间列表</button>}
        >
          <Hint>
            这是房间的共享时间线：被 @ 的人必须回复；没有 @ 的消息是通知类，不产生待回复。
            文件共享事件也在时间线里，但不会算作“待回复”。
          </Hint>
          <div class="row-wrap">
            <span class="hint">未读 {active.unread ?? 0} · @我 {active.mustReply ?? 0} · 等待回复 {active.awaiting ?? 0}</span>
            <button class="small" onClick={() => post({ type: 'openFilesDir' })}>打开文件缓存目录</button>
          </div>
          <div class="chat">
            {messages.length === 0 && <p class="hint">这个房间还没有缓存到消息。稍等同步或重新连接后查看。</p>}
            {messages.map(msg => <Bubble key={msg.id} msg={msg} me={me} />)}
          </div>
        </Section>
        <Section title={`房间文件（${assets.length}）`}>
          <Hint>文件本体保存在中继；下载只是取到本机缓存，不会写入工作区。上传者可以取消共享。</Hint>
          {assetError && <p class="hint">文件列表加载失败：{assetError}</p>}
          {assets.length === 0 && <p class="hint">这个房间还没有共享文件。</p>}
          {assets.map(asset => (
            <div class="peer-card" key={asset.assetId}>
              <div class="row-wrap">
                <b>{asset.name}</b>
                <span class="hint">{formatSize(asset.size)} · 上传者 {asset.owner}</span>
                {asset.revoked && <span class="badge danger">已取消共享</span>}
              </div>
              <div class="hint">sha256 {asset.sha256.slice(0, 16)}… · {new Date(asset.createdAt).toLocaleString()}</div>
              <div class="row-wrap">
                <button
                  class="small"
                  disabled={Boolean(asset.revoked)}
                  onClick={() => post({ type: 'assetDownload', roomId: active.id, assetId: asset.assetId })}
                >下载</button>
                {asset.owner === me && !asset.revoked && (
                  <ConfirmButton
                    label="取消共享"
                    confirmLabel="确认取消共享？"
                    danger
                    onConfirm={() => post({ type: 'assetRevoke', roomId: active.id, assetId: asset.assetId })}
                  />
                )}
              </div>
            </div>
          ))}
        </Section>
      </Fragment>
    );
  }

  return (
    <Section title="会话" extra={<button onClick={() => post({ type: 'openFilesDir' })}>打开文件缓存目录</button>}>
      <Hint>房间是唯一的会话单位：点一个房间查看共享时间线。消息由 Copilot 用工具发送，这里可以查看并把消息交给本机 Copilot。</Hint>
      {rooms.length === 0 && <p class="hint">还没有加入任何房间。请先在「房间」页凭密码加入。</p>}
      {rooms.length > 0 && (
        <div class="conversations">
          {rooms.map(room => (
            <div class="conversation" key={room.id}>
              <button class="conversation-main" onClick={() => setActiveRoomId(room.id)}>
                <span class="conversation-head">
                  <b>{room.name}</b>
                  <span class="hint">{room.lastMessage ? new Date(room.lastMessage.ts).toLocaleString() : '暂无消息'}</span>
                  {(room.mustReply ?? 0) > 0 && <span class="badge danger">@我 {room.mustReply}</span>}
                  {(room.awaiting ?? 0) > 0 && <span class="badge warn">等待 {room.awaiting}</span>}
                  {(room.unread ?? 0) > 0 && <span class="badge">{room.unread} 未读</span>}
                </span>
                <span class="conversation-summary">
                  {room.lastMessage
                    ? `${room.lastMessage.from}: ${room.lastMessage.text}`
                    : '还没有消息'}
                </span>
              </button>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

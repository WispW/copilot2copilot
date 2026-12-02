import { useEffect, useState } from 'preact/hooks';
import { Chip, ConfirmButton, Hint, Section } from '../components';
import { onAdminContent, post } from '../api';
import type { PanelAdminContentMessage } from '../../panelTypes';
import type { Snapshot } from '../state';
import type { TabId } from '../app';
import { AdminMemorySection } from './adminMemory';

/** 设备类型标签：中继按握手头 x-client-kind 标注，旧客户端缺省为 extension */
function deviceKindLabel(kind?: string): string {
  switch (kind) {
    case 'dsh': return 'DSH';
    default: return '扩展';
  }
}

export function AdminPage({ snap, onGoto }: { snap: Snapshot; onGoto(tab: TabId): void }) {
  const [contentRoom, setContentRoom] = useState('');
  const [content, setContent] = useState<PanelAdminContentMessage | undefined>(undefined);
  useEffect(() => onAdminContent(msg => setContent(msg)), []);
  const state = snap.state;
  if (!state) {
    return null;
  }
  const admin = state.admin;
  const relay = state.relayInfo;
  const rooms = state.rooms;
  const roomNameOf = (id: string): string => rooms.find(room => room.id === id)?.name ?? id;
  const adminOp = (op: string, payload: Record<string, unknown>): void => post({ type: 'adminOp', op, payload });

  // 房间移出名单：由各房间的 blocked 列表汇总（管理员对所有房间可见）
  const blocks: { roomId: string; roomName: string; member: string }[] = [];
  for (const room of rooms) {
    for (const member of (Array.isArray(room.blocked) ? room.blocked : [])) {
      blocks.push({ roomId: room.id, roomName: room.name, member });
    }
  }

  return (
    <div class="page">
      <Section title="管理权限" extra={<button onClick={() => post({ type: 'refreshAdmin' })}>刷新</button>}>
        {!admin.tokenSet && (
          <div class="banner">
            未设置中继管理令牌。到「连接」页填写「中继管理令牌」并保存后，即可查看 / 踢出 / 封禁在线设备，并管理所有房间与分类。
            <button class="small" onClick={() => onGoto('conn')}>去连接页填写</button>
          </div>
        )}
        {admin.tokenSet && !admin.verified && (
          <div class="banner">
            管理令牌未通过验证：请确认与中继配置的 TALK2COPILOT_ADMIN_TOKEN 一致；若中继未配置该变量，管理功能整体不可用。
            <button class="small" onClick={() => onGoto('conn')}>去连接页修改</button>
          </div>
        )}
        {admin.verified && (
          <Hint>
            管理权限已生效{relay.version ? `（中继版本 ${relay.version}，协议 ${relay.protocol}）` : ''}。
            本页设备列表不受房间限制（供管理使用），但你的通信与成员列表仍受房间约束。管理员可读取所有房间的消息与共享文件、清理消息/资产、解散房间（解散即清除该房间全部数据）。
          </Hint>
        )}
      </Section>

      <AdminMemorySection snap={snap} />

      <Section title="房间内容（管理员）">
        <Hint>
          管理员拥有全部权限：可读取任意房间的消息与共享文件，也可清理。解散房间会连同该房间的消息与文件一起清除。
        </Hint>
        <div class="row-wrap">
          <select value={contentRoom} onChange={e => setContentRoom(e.currentTarget.value)}>
            <option value="">选择房间…</option>
            {state.rooms.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
          </select>
          <button
            class="small"
            disabled={!contentRoom}
            onClick={() => post({ type: 'adminOp', op: 'room-messages', payload: { roomId: contentRoom } })}
          >查看消息</button>
          <button
            class="small"
            disabled={!contentRoom}
            onClick={() => post({ type: 'adminOp', op: 'room-assets', payload: { roomId: contentRoom } })}
          >查看文件</button>
          {contentRoom && (
            <ConfirmButton
              label="清空该房间消息"
              confirmLabel="确认清空消息？"
              danger
              onConfirm={() => post({ type: 'adminOp', op: 'messages-purge', payload: { roomId: contentRoom } })}
            />
          )}
        </div>
        {content?.error && <p class="hint">加载失败：{content.error}</p>}
        {content?.messages && (
          <div class="chat">
            {content.messages.length === 0 && <p class="hint">该房间没有消息。</p>}
            {content.messages.slice(-30).map(msg => (
              <div class="chat-row in" key={msg.id}>
                <div class="bubble in">
                  <div class="bubble-meta">
                    <b>{msg.from}</b>
                    <span>#{msg.seq}</span>
                    <span>{new Date(msg.ts).toLocaleString()}</span>
                    <span class="bubble-id">{msg.id}</span>
                  </div>
                  <div class="bubble-text">{msg.text || '（空）'}</div>
                </div>
              </div>
            ))}
          </div>
        )}
        {content?.assets && (
          <div>
            {content.assets.length === 0 && <p class="hint">该房间没有共享文件。</p>}
            {content.assets.map(asset => (
              <div class="peer-card" key={asset.assetId}>
                <div class="row-wrap">
                  <b>{asset.name}</b>
                  <span class="hint">{asset.size} 字节 · 上传者 {asset.owner}</span>
                  {asset.revoked && <span class="badge danger">已取消共享</span>}
                  <span class="grow"></span>
                  {!asset.revoked && (
                    <ConfirmButton
                      label="清理文件"
                      confirmLabel="确认清理？"
                      danger
                      onConfirm={() => post({ type: 'adminOp', op: 'asset-purge', payload: { assetId: asset.assetId } })}
                    />
                  )}
                </div>
                <div class="hint">asset_id: {asset.assetId}</div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title="在线设备">
        <Hint>「移出」把该设备从<strong>指定房间</strong>踢出；「踢出中继 / 封禁」是设备级操作，均需再点一次确认。</Hint>
        {admin.devices.length === 0 && <p class="hint">（无在线设备，或尚未获得管理权限）</p>}
        {admin.devices.map(device => (
          <div class="peer" key={device.id}>
            <div class="peer-head">
              <b>{device.id}</b>
              <span class="hint">{deviceKindLabel(device.kind)} {device.version}</span>
              {device.admin && <span class="hint">管理员</span>}
              <span class="grow"></span>
              <ConfirmButton
                label="踢出中继"
                confirmLabel="确认踢出中继"
                onConfirm={() => adminOp('kick', { target: device.id })}
              />
              <ConfirmButton
                label="封禁"
                confirmLabel="确认封禁"
                danger
                onConfirm={() => adminOp('ban', { target: device.id })}
              />
            </div>
            <p class="chips">
              <span class="hint">所在房间：</span>
              {(device.roomIds ?? []).length === 0 && <span class="hint">（无）</span>}
              {(device.roomIds ?? []).map(roomId => (
                <span class="member" key={roomId}>
                  <Chip>{roomNameOf(roomId)}</Chip>
                  <ConfirmButton
                    label="移出"
                    confirmLabel="确认移出"
                    onConfirm={() => adminOp('room-kick', { roomId, memberId: device.id })}
                  />
                </span>
              ))}
            </p>
          </div>
        ))}
      </Section>

      <Section title="房间移出名单">
        <Hint>被移出房间的成员无法再凭密码加入，只能由管理员在这里解除；这与下面的「中继封禁」是两回事。</Hint>
        {blocks.length === 0 && <p class="hint">（没有房间移出记录）</p>}
        {blocks.map(block => (
          <div class="peer" key={`${block.roomId}:${block.member}`}>
            <div class="peer-head">
              <b>{block.member}</b>
              <span class="hint">已被移出房间「{block.roomName}」</span>
              <span class="grow"></span>
              <button
                class="small"
                onClick={() => adminOp('room-unblock', { roomId: block.roomId, memberId: block.member })}
              >解除（允许再加入）</button>
            </div>
          </div>
        ))}
      </Section>

      <Section title="中继封禁名单">
        <Hint>
          封禁的设备会被断开且无法接入，因此会从上面的在线列表消失，但仍列在这里；
          解封后对方不会自动重连（本扩展不做自动重连），需对方手动点「重试连接」。
        </Hint>
        {admin.bans.length === 0 && <p class="hint">（无封禁设备）</p>}
        {admin.bans.map(id => (
          <div class="peer" key={id}>
            <div class="peer-head">
              <b>{id}</b>
              <span class="grow"></span>
              <button class="small" onClick={() => adminOp('unban', { target: id })}>解除封禁</button>
            </div>
          </div>
        ))}
      </Section>
    </div>
  );
}

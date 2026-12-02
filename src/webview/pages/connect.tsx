import { ConfirmButton, CopyButton, Hint, Section } from '../components';
import { post } from '../api';
import { updateDraft, updateIdentity, updateTokens, type Snapshot } from '../state';

const STATE_LABEL: Record<string, string> = {
  stopped: '未连接',
  connecting: '连接中',
  online: '已连接',
  offline: '已断开',
};

/** 与扩展侧 normalizeRelayUrl 同一口径：未写协议默认补 wss、去结尾斜杠、协议与主机小写（用于「当前」标记比对） */
function normalizeRelay(u: string): string {
  let text = (u ?? '').trim();
  if (!text) {
    return '';
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    text = `wss://${text}`;
  }
  try {
    const parsed = new URL(text);
    parsed.protocol = parsed.protocol.toLowerCase().replace(/^http/, 'ws');
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/i, '');
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return text.replace(/\/+$/, '');
  }
}

export function ConnectPage({ snap }: { snap: Snapshot }) {
  const state = snap.state;
  if (!state) {
    return null;
  }
  const status = state.status;
  const relay = state.relayInfo;
  const mine = state.extensionVersion;
  // 与中继侧的门禁口径一致：忽略 -testN / -testN.M 后缀，测试包与正式包视为同一版本
  const norm = (v: string): string => v.replace(/-test[\d.]+$/i, '');
  const mismatch = Boolean(relay.version && mine && norm(relay.version) !== norm(mine));
  const myId = state.effectiveIdentity.id || '';
  const missing = state.identityMissing;
  const hasWorkspace = Boolean(state.workspaceLabel);

  return (
    <div class="page">
      <Section title="连接状态">
        <div class="status-line">
          <span class={`dot ${status.state}`}></span>
          <b>{STATE_LABEL[status.state] ?? status.state}</b>
          <span class="hint">{status.detail}</span>
          {status.state === 'offline' && (
            <button class="primary small" onClick={() => post({ type: 'connect' })}>重试连接</button>
          )}
        </div>
        <div class="kv">
          <div><span class="k">本机 id</span><span class="v">{myId || '（未填写）'}</span>{myId && <CopyButton text={myId} />}</div>
          <div><span class="k">中继地址</span><span class="v">{state.config.relay.url || '（未填写）'}</span></div>
          <div><span class="k">在线 Copilot</span><span class="v">{state.onlineIds.length} 位</span></div>
          <div><span class="k">中继版本</span><span class="v">{relay.version ? `${relay.version}（协议 ${relay.protocol}）` : '连接成功后显示'}</span></div>
          <div><span class="k">扩展版本</span><span class="v">{mine || '未知'}</span></div>
        </div>
        {mismatch
          ? <div class="banner">扩展版本（{mine}）与中继版本（{relay.version}）不一致，中继会拒绝接入。请把扩展与中继升到同一版本。</div>
          : <Hint>扩展与中继版本必须一致，否则中继拒绝接入（同一版本号、测试包除外）。</Hint>}
        <Hint>
          连接在三种时机发起：启动 VS Code 时自动一次（可在下面关掉）、你点「连接 / 重试连接」时，
          以及断开后的<strong>自动重连</strong>——退避从 1s 增长到 30s，中继重启、网络或隧道抖动都能自己接回来。
          点「断开连接」会停掉自动重连。
        </Hint>
      </Section>

      <Section title="中继服务器">
        <label>
          中继地址
          <input
            value={snap.draft.relayUrl}
            placeholder="wss://relay.example.com（本机调试可用 ws://127.0.0.1:8787）"
            onInput={e => updateDraft({ relayUrl: e.currentTarget.value })}
          />
        </label>
        <Hint>
          远程中继必须使用 <code>wss://</code>；只有 <code>localhost</code>、
          <code>127.0.0.1</code>、<code>::1</code> 允许明文 <code>ws://</code>。
          局域网或跨网络请给中继配置 TLS 反向代理（或 SSH 隧道）后填
          <code>wss://</code> 地址。
        </Hint>
        {/^ws:\/\//i.test(state.config.relay.url) && (
          <div class="banner">
            当前地址使用 ws://：仅本机回环地址允许，远程 ws:// 会被拒绝。
            令牌与消息在明文链路上不加密。
          </div>
        )}
        {state.relays.length > 0 && (
          <div class="relay-list">
            <p class="group-title">历史中继</p>
            {state.relays.map(r => {
              const current = normalizeRelay(r.url) === normalizeRelay(state.config.relay.url);
              return (
                <div class="relay-item" key={r.url}>
                  <span class="relay-url" title={r.url}>{r.url}</span>
                  <span class="hint">{new Date(r.lastUsedAt).toLocaleString()}</span>
                  <span class="grow"></span>
                  {current
                    ? <span class="badge ok">当前</span>
                    : (
                      <button class="small" onClick={() => post({ type: 'useRelay', url: r.url })}>
                        使用
                      </button>
                    )}
                  <ConfirmButton
                    label="删除"
                    confirmLabel="确认删除？"
                    danger
                    onConfirm={() => post({ type: 'forgetRelay', url: r.url })}
                  />
                </div>
              );
            })}
          </div>
        )}
        <label>
          中继令牌（可选）
          <input
            type="password"
            value={snap.tokens.token}
            placeholder="留空表示保持不变"
            onInput={e => updateTokens({ token: e.currentTarget.value })}
          />
        </label>
        <label>
          中继管理令牌（可选）
          <input
            type="password"
            value={snap.tokens.adminToken}
            placeholder="留空表示保持不变"
            onInput={e => updateTokens({ adminToken: e.currentTarget.value })}
          />
        </label>
        <label class="row">
          <input
            type="checkbox"
            checked={snap.draft.autoConnect}
            onChange={e => updateDraft({ autoConnect: e.currentTarget.checked })}
          />
          启动 VS Code 时自动连接一次
        </label>
        <Hint>
          令牌保存在系统密钥库（SecretStorage），不会写进配置文件，并且<strong>按中继分别保存</strong>——
          切到历史中继后留空即可沿用它的令牌；改动后需点右上角「保存并应用」。
          管理令牌用于获得中继管理权限（查看 / 踢出 / 封禁在线设备，并管理所有房间与分类）。
        </Hint>
      </Section>

      <Section title="我的档案（本工作区）">
        {missing.length > 0 && (
          <div class="banner">请先补全档案：缺少 {missing.join('、')}，未完成前无法与同事通信。</div>
        )}
        <Hint>
          当前工作区：{hasWorkspace ? state.workspaceLabel : '（未打开工作区，档案仍随本窗口保存）'}。
          档案按窗口独立保存，因此本机多个窗口不会在中继上互相顶下线。
        </Hint>
        <div class="grid">
          <label>
            id
            <input
              value={snap.identity.id}
              placeholder="唯一标识，需与同事约定一致"
              onInput={e => updateIdentity({ id: e.currentTarget.value })}
            />
          </label>
          <label>
            角色
            <input
              value={snap.identity.role}
              placeholder="如：后端工程师"
              onInput={e => updateIdentity({ role: e.currentTarget.value })}
            />
          </label>
          <label>
            负责内容
            <input
              value={snap.identity.scope}
              placeholder="如：订单服务、支付网关"
              onInput={e => updateIdentity({ scope: e.currentTarget.value })}
            />
          </label>
        </div>
        <Hint>把 id 告诉同事即可——双方的档案会经中继自动互相同步，不需要手工登记。</Hint>
      </Section>
    </div>
  );
}

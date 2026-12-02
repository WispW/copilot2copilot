import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { log, logError } from './logger';
import { ASSET_CHUNK_BYTES, ASSET_MAX_BYTES, RoomAsset } from './protocol';
import { Store } from './store';
import { AssetUploadResult, Transport } from './transport/types';

/**
 * 房间共享资产客户端：文件本体保存在中继，客户端只负责上传 / 按需下载 / 取消共享。
 * 中继是文件列表与权限的唯一权威；本地目录只是下载缓存，不进入工作区。
 */
export class AssetHub {
  constructor(
    private readonly store: Store,
    private readonly getTransport: () => Transport | undefined,
  ) {}

  private transport(): Transport {
    const transport = this.getTransport();
    if (!transport) {
      throw new Error('通信通道未连接。请打开 Copilot2Copilot 界面点「连接」，并确认中继地址、令牌与档案 id 无误。');
    }
    return transport;
  }

  /** 下载缓存根目录（扩展私有，不进入工作区） */
  cacheDir(): string {
    const dir = this.store.filesDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 启动时清理上次未完成的下载分片 */
  cleanupStaleTransferFiles(): void {
    try {
      let removed = 0;
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.name.endsWith('.part')) {
            fs.rmSync(full, { force: true });
            removed += 1;
          }
        }
      };
      walk(this.cacheDir());
      if (removed > 0) {
        log(`[asset] 已清理 ${removed} 个未完成的下载残留`);
      }
    } catch (err) {
      logError('[asset] 清理下载残留失败', err);
    }
  }

  /** 上传一个文件到房间，返回中继签发的资产与消息编号 */
  async shareFile(roomId: string, filePath: string, note: string, token: vscode.CancellationToken): Promise<AssetUploadResult> {
    const transport = this.transport();
    // 只打开一次并全程使用同一个句柄：避免校验后路径被替换成符号链接，
    // 导致 stat / 哈希 / 读取落到工作区外的另一个文件。
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fh: Awaited<ReturnType<typeof fs.promises.open>>;
    try {
      fh = await fs.promises.open(filePath, flags);
    } catch {
      throw new Error(`找不到要发送的文件：${filePath}`);
    }
    try {
      let stat: fs.Stats;
      try {
        stat = await fh.stat();
      } catch {
        throw new Error(`找不到要发送的文件：${filePath}`);
      }
      if (!stat.isFile()) {
        throw new Error(`只能发送普通文件（当前路径不是文件）：${filePath}`);
      }
      if (stat.size > ASSET_MAX_BYTES) {
        throw new Error(`文件 ${(stat.size / 1048576).toFixed(1)} MiB 超过上限 ${ASSET_MAX_BYTES / 1048576} MiB。`);
      }
      const name = path.basename(filePath);
      const sha256 = await hashHandle(fh);
      log(`[asset] 准备上传 ${name}（${stat.size} 字节，sha256 ${sha256.slice(0, 12)}…）→ 房间 ${roomId}`);

      const begin = await transport.assetOp('upload-begin', {
        roomId, name, size: stat.size, sha256, note: note || '',
      });
      if (!begin.ok) {
        throw new Error(begin.error || '中继拒绝了上传请求');
      }
      const beginData = (begin.env?.payload ?? {}) as {
        uploadId?: string; offset?: number; assetId?: string; messageId?: string; seq?: number; dedupe?: boolean;
      };
      if (beginData.dedupe && beginData.assetId && beginData.messageId) {
        log(`[asset] 房间内已有相同文件，直接复用资产 ${beginData.assetId}`);
        return {
          assetId: beginData.assetId,
          messageId: beginData.messageId,
          seq: beginData.seq ?? 0,
          dedupe: true,
        };
      }
      const uploadId = beginData.uploadId;
      if (!uploadId) {
        throw new Error('中继未返回上传会话编号');
      }
      let offset = Number(beginData.offset) || 0;
      const buf = Buffer.allocUnsafe(ASSET_CHUNK_BYTES);
      while (offset < stat.size) {
        if (token.isCancellationRequested) {
          throw new Error('上传已取消');
        }
        const { bytesRead } = await fh.read(buf, 0, ASSET_CHUNK_BYTES, offset);
        if (bytesRead <= 0) {
          throw new Error('读取源文件失败（提前到达文件末尾）');
        }
        const chunk = await transport.assetOp('upload-chunk', {
          roomId,
          uploadId,
          offset,
          data: buf.subarray(0, bytesRead).toString('base64'),
        });
        if (!chunk.ok) {
          throw new Error(chunk.error || '上传分块被拒绝');
        }
        const next = Number((chunk.env?.payload as { offset?: number } | undefined)?.offset);
        offset = Number.isFinite(next) ? next : offset + bytesRead;
        if (offset % (16 * ASSET_CHUNK_BYTES) === 0) {
          log(`[asset] 上传进度 ${name}：${offset}/${stat.size}`);
        }
      }
      const end = await transport.assetOp('upload-end', { roomId, uploadId });
      if (!end.ok) {
        throw new Error(end.error || '中继未能完成上传');
      }
      const done = (end.env?.payload ?? {}) as { assetId?: string; messageId?: string; seq?: number };
      if (!done.assetId || !done.messageId) {
        throw new Error('中继未返回资产编号');
      }
      log(`[asset] 已共享 ${name} → 房间 ${roomId}（assetId=${done.assetId}）`);
      return { assetId: done.assetId, messageId: done.messageId, seq: done.seq ?? 0 };
    } finally {
      await fh.close();
    }
  }

  /** 房间的权威文件列表 */
  async list(roomId: string, includeRevoked = false): Promise<RoomAsset[]> {
    const result = await this.transport().assetOp('list', { roomId, includeRevoked });
    if (!result.ok) {
      throw new Error(result.error || '拉取文件列表失败');
    }
    const payload = (result.env?.payload ?? {}) as { assets?: RoomAsset[] };
    return Array.isArray(payload.assets) ? payload.assets : [];
  }

  /** 按需下载到本地缓存；校验 sha256 后返回落盘路径 */
  async download(roomId: string, assetId: string, token?: vscode.CancellationToken): Promise<{ path: string; asset: RoomAsset }> {
    const transport = this.transport();
    // room_id / asset_id 都由中继签发；拒绝任何可能参与路径拼接的异常值
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(roomId)) {
      throw new Error('room_id 格式不正确');
    }
    // asset_id 由中继签发；先做格式与路径双重校验，避免 ../ 之类把临时文件删到缓存外
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(assetId)) {
      throw new Error('asset_id 格式不正确');
    }
    const cache = path.join(this.cacheDir(), safeFileName(roomId));
    fs.mkdirSync(cache, { recursive: true });
    const cacheRoot = path.resolve(cache);
    const partPath = path.resolve(cache, `${assetId}.part`);
    if (!partPath.startsWith(`${cacheRoot}${path.sep}`)) {
      throw new Error('asset_id 越出缓存目录');
    }
    fs.rmSync(partPath, { force: true });
    const fd = fs.openSync(partPath, 'wx', 0o600);
    let asset: RoomAsset | undefined;
    let offset = 0;
    let hash = createHash('sha256');
    try {
      for (;;) {
        if (token?.isCancellationRequested) {
          throw new Error('下载已取消');
        }
        const result = await transport.assetOp('get', { roomId, assetId, offset, length: ASSET_CHUNK_BYTES });
        if (!result.ok) {
          throw new Error(result.error || '下载失败');
        }
        const payload = (result.env?.payload ?? {}) as {
          asset?: RoomAsset; offset?: number; data?: string; eof?: boolean;
        };
        if (payload.asset) {
          asset = payload.asset;
        }
        const data = Buffer.from(payload.data || '', 'base64');
        if (data.length > 0) {
          fs.writeSync(fd, data);
          hash.update(data);
          offset += data.length;
        }
        if (payload.eof) {
          break;
        }
        if (data.length === 0) {
          throw new Error('中继返回空分块，下载中止');
        }
      }
    } catch (err) {
      fs.closeSync(fd);
      fs.rmSync(partPath, { force: true });
      throw err;
    }
    fs.closeSync(fd);
    if (!asset) {
      fs.rmSync(partPath, { force: true });
      throw new Error('中继未返回资产元数据');
    }
    if (offset !== asset.size) {
      fs.rmSync(partPath, { force: true });
      throw new Error(`下载大小不符（收到 ${offset}，声明 ${asset.size}）`);
    }
    const digest = hash.digest('hex');
    if (digest !== asset.sha256) {
      fs.rmSync(partPath, { force: true });
      throw new Error('sha256 校验失败，下载文件已丢弃');
    }
    const placed = placeFile(cache, `${assetId}-${asset.name}`, partPath);
    log(`[asset] 已下载 ${asset.name} → ${placed.finalPath}`);
    return { path: placed.finalPath, asset };
  }

  /** 上传者或管理员取消共享 */
  async revoke(roomId: string, assetId: string): Promise<void> {
    const result = await this.transport().assetOp('revoke', { roomId, assetId });
    if (!result.ok) {
      throw new Error(result.error || '取消共享失败');
    }
  }
}

async function hashHandle(fh: Awaited<ReturnType<typeof fs.promises.open>>): Promise<string> {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(ASSET_CHUNK_BYTES);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await fh.read(buf, 0, ASSET_CHUNK_BYTES, offset);
    if (bytesRead <= 0) {
      break;
    }
    hash.update(buf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest('hex');
}

/** 只保留基名并剔除路径分隔符/控制字符，确保落点始终在缓存目录内 */
function safeFileName(raw: string): string {
  const base = path.basename(String(raw ?? '').replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  if (!cleaned || /^\.+$/.test(cleaned)) {
    return `file-${Date.now().toString(36)}`;
  }
  return truncateName(cleaned, 200);
}

/** 按 UTF-8 字节截断文件名（保留扩展名、不切断多字节字符） */
function truncateName(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name) <= maxBytes) {
    return name;
  }
  const ext = path.extname(name);
  const keepExt = Buffer.byteLength(ext) <= 20;
  const stem = keepExt ? name.slice(0, -ext.length) : name;
  const budget = maxBytes - (keepExt ? Buffer.byteLength(ext) : 0);
  let out = '';
  let used = 0;
  for (const ch of stem) {
    const size = Buffer.byteLength(ch);
    if (used + size > budget) {
      break;
    }
    out += ch;
    used += size;
  }
  return out + (keepExt ? ext : '');
}

/** 把临时文件移入缓存目录；重名自动加序号，绝不覆盖已有文件 */
function placeFile(dir: string, rawName: string, tmpPath: string): { finalName: string; finalPath: string } {
  const base = safeFileName(rawName);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; i <= 100; i += 1) {
    const name = i === 1 ? base : `${stem} (${i})${ext}`;
    const target = path.resolve(dir, name);
    if (!target.startsWith(`${dir}${path.sep}`)) {
      throw new Error('文件名越出缓存目录');
    }
    try {
      fs.linkSync(tmpPath, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }
      throw err;
    }
    fs.unlinkSync(tmpPath);
    return { finalName: name, finalPath: target };
  }
  throw new Error('缓存目录内同名文件过多，请清理后重试');
}

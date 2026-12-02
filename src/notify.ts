import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { log } from './logger';

/**
 * 系统级通知：写任务开始 / 结束时提醒本机用户（不打断工作）。
 * Linux 走 notify-send、macOS 走 osascript；不可用或平台不支持时退回 VS Code 内通知。
 * 这里只用系统自带命令，不引第三方依赖（扩展打包用 --no-dependencies）。
 */
export function notify(title: string, body: string, enabled = true): void {
  if (!enabled) {
    return;
  }
  void systemNotify(title, body).catch(err => {
    log(`[notify] 系统通知不可用（${String(err)}），退回 VS Code 内通知`);
    void vscode.window.showInformationMessage(`Copilot2Copilot · ${title}：${body}`);
  });
}

function systemNotify(title: string, body: string): Promise<void> {
  if (process.platform === 'linux') {
    // -- 终止选项解析：标题/正文即使以 - 开头也只作为文本参数
    return run('linux', ['-a', 'Copilot2Copilot', '-u', 'normal', '--', title, body]);
  }
  if (process.platform === 'darwin') {
    const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
    return run('darwin', ['-e', script]);
  }
  return Promise.reject(new Error(`当前平台不支持系统通知：${process.platform}`));
}

/** 启动一次即忘的系统通知命令：可执行文件固定，绝不经过 shell */
function run(platform: 'linux' | 'darwin', args: string[]): Promise<void> {
  if (args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    return Promise.reject(new Error('系统通知参数包含非法字符'));
  }
  return new Promise<void>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    const options = { stdio: 'ignore' as const, detached: true, shell: false };
    try {
      child = platform === 'linux'
        ? spawn('notify-send', args, options)
        : spawn('osascript', args, options);
    } catch (err) {
      reject(err);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PickFoldersResult, WorkspaceGroup } from '../shared/protocol.js';

const execFileAsync = promisify(execFile);

/** 组合项目虚拟根前缀 */
export const GROUP_PREFIX = 'group:';
/** 组合项目内跨成员符号与执行流 ID 前缀 */
export const MEMBER_ID_PREFIX = 'wsg:';

/** 解析后的组合项目成员文件夹运行态信息 */
export interface ResolvedGroupMember {
  alias: string;
  rawPath: string;
  realPath: string;
  exists: boolean;
}

/** 判断标识是否为组合项目虚拟根（group:<id>） */
export function isGroupRef(ref?: string): boolean {
  return typeof ref === 'string' && ref.trim().startsWith(GROUP_PREFIX);
}

/** 从虚拟根标识提取组合项目 ID */
export function extractGroupId(ref: string): string {
  return ref.trim().slice(GROUP_PREFIX.length).trim();
}

/** 将组合项目 ID 组装为虚拟根标识 */
export function buildGroupRef(id: string): string {
  return `${GROUP_PREFIX}${id.trim()}`;
}

/** 构造带成员别名前缀的组合作用域 ID（用于符号 UID 与执行流 ID） */
export function buildMemberScopedId(alias: string, rawId: string): string {
  if (!rawId) return '';
  if (rawId.startsWith(MEMBER_ID_PREFIX)) return rawId;
  return `${MEMBER_ID_PREFIX}${alias}::${rawId}`;
}

/** 拆解带成员别名前缀的组合作用域 ID；不匹配格式时返回 null */
export function parseMemberScopedId(
  scopedId?: string,
): { alias: string; rawId: string } | null {
  if (!scopedId || !scopedId.startsWith(MEMBER_ID_PREFIX)) return null;
  const rest = scopedId.slice(MEMBER_ID_PREFIX.length);
  const sep = rest.indexOf('::');
  if (sep <= 0) return null;
  const alias = rest.slice(0, sep);
  const rawId = rest.slice(sep + 2);
  if (!alias || !rawId) return null;
  return { alias, rawId };
}

/** 将成员别名与成员内部相对路径拼接为 POSIX 风格虚拟路径 */
export function joinMemberRelPath(alias: string, innerRelPath: string): string {
  const cleanInner = innerRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return cleanInner ? `${alias}/${cleanInner}` : alias;
}

/** 展开 `~/` 并清理路径格式 */
export function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const expanded =
    trimmed.startsWith('~/') || trimmed === '~'
      ? path.join(os.homedir(), trimmed.slice(1))
      : trimmed;
  return path.resolve(expanded);
}

/** 并发解析组合项目各成员目录的真实路径与磁盘存在性 */
export async function resolveGroupMembers(group: WorkspaceGroup): Promise<ResolvedGroupMember[]> {
  return Promise.all(
    group.folders.map(async (folder) => {
      const resolved = expandUserPath(folder.path);
      try {
        const st = await fs.stat(resolved);
        if (!st.isDirectory()) {
          return { alias: folder.alias, rawPath: folder.path, realPath: resolved, exists: false };
        }
        const realPath = await fs.realpath(resolved);
        return { alias: folder.alias, rawPath: folder.path, realPath, exists: true };
      } catch {
        return { alias: folder.alias, rawPath: folder.path, realPath: resolved, exists: false };
      }
    }),
  );
}

/**
 * 将组合项目下的虚拟相对路径（<alias>/<innerRelPath>）拆分定位到具体成员文件夹：
 * 找不到成员或成员目录不存在时抛出明确的中文错误。
 */
export function splitGroupRelPath(
  members: ResolvedGroupMember[],
  rawRelPath: string,
): { member: ResolvedGroupMember; innerRelPath: string } {
  const norm = rawRelPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
  if (!norm) {
    throw new Error('缺少成员文件夹路径前缀');
  }
  const slashIdx = norm.indexOf('/');
  const alias = slashIdx >= 0 ? norm.slice(0, slashIdx) : norm;
  const innerRelPath = slashIdx >= 0 ? norm.slice(slashIdx + 1) : '';
  const member = members.find((m) => m.alias === alias);
  if (!member) {
    throw new Error(`未在当前组合项目中找到成员文件夹：${alias}`);
  }
  if (!member.exists) {
    throw new Error(`成员文件夹在磁盘上不存在：${member.alias}（${member.rawPath}）`);
  }
  return { member, innerRelPath };
}

/** 判断目标真实路径是否落在成员根目录下，防止符号链接逃逸 */
function isInsideMemberRoot(realRoot: string, targetPath: string): boolean {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return targetPath === realRoot || targetPath.startsWith(prefix);
}

/**
 * 在组合项目各成员内安全解析虚拟路径（或绝对路径）到磁盘真实文件，
 * 进行词法越界和 realpath 双重校验；无效或越界返回 null。
 */
export async function resolveMemberAbsFile(
  members: ResolvedGroupMember[],
  rawFilePath: string,
): Promise<{ member: ResolvedGroupMember; absPath: string; relPath: string } | null> {
  const trimmed = rawFilePath.trim();
  if (!trimmed) return null;

  // 1. 优先处理带 <alias>/ 前缀的虚拟相对路径
  if (!path.isAbsolute(trimmed)) {
    try {
      const { member, innerRelPath } = splitGroupRelPath(members, trimmed);
      if (!innerRelPath) return null;
      const candidate = path.resolve(member.realPath, innerRelPath);
      const lexicalRel = path.relative(member.realPath, candidate);
      if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
        return null;
      }
      const realTarget = await fs.realpath(candidate);
      if (!isInsideMemberRoot(member.realPath, realTarget)) return null;
      const safeInner = path.relative(member.realPath, realTarget).split(path.sep).join('/');
      return { member, absPath: realTarget, relPath: joinMemberRelPath(member.alias, safeInner) };
    } catch {
      return null;
    }
  }

  // 2. 若传入绝对路径，匹配所属成员并执行真实路径越界校验
  try {
    const realTarget = await fs.realpath(path.resolve(trimmed));
    for (const member of members) {
      if (!member.exists) continue;
      if (!isInsideMemberRoot(member.realPath, realTarget)) continue;
      const safeInner = path.relative(member.realPath, realTarget).split(path.sep).join('/');
      if (!safeInner) continue;
      return { member, absPath: realTarget, relPath: joinMemberRelPath(member.alias, safeInner) };
    }
    return null;
  } catch {
    return null;
  }
}

/** 对原生选择器返回的文件夹路径去尾部斜杠、展开 realpath 并去重 */
async function normalizePickedPaths(rawPaths: string[]): Promise<string[]> {
  const unique: string[] = [];
  for (const raw of rawPaths) {
    const cleaned = raw.trim().replace(/[\\/]+$/, '');
    if (!cleaned) continue;
    try {
      const real = await fs.realpath(cleaned);
      const st = await fs.stat(real);
      if (st.isDirectory() && !unique.includes(real)) {
        unique.push(real);
      }
    } catch {
      continue;
    }
  }
  return unique;
}

/**
 * 唤起系统原生文件夹选择弹窗（支持 macOS 多选 / Windows 单选 / Linux zenity）：
 * 用户主动取消返回 cancelled: true；当前平台无可用原生弹窗工具时返回 supported: false 提示回退。
 */
export async function pickNativeFolders(): Promise<PickFoldersResult> {
  if (process.platform === 'darwin') {
    const script = [
      'set picked to choose folder with prompt "选择要加入组合项目的文件夹（按住 Command 可多选）" with multiple selections allowed',
      'set out to ""',
      'repeat with f in picked',
      '  set out to out & POSIX path of f & linefeed',
      'end repeat',
      'return out',
    ].join('\n');
    try {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script], {
        timeout: 120_000,
      });
      const paths = await normalizePickedPaths(stdout.split(/\r?\n/));
      return { paths, cancelled: paths.length === 0, supported: true };
    } catch (err) {
      const msg = `${(err as Error)?.message || ''} ${(err as { stderr?: string })?.stderr || ''}`;
      // AppleScript 用户点击取消固定抛出 -128 或 User canceled
      if (msg.includes('-128') || /user canceled/i.test(msg)) {
        return { paths: [], cancelled: true, supported: true };
      }
      return {
        paths: [],
        cancelled: false,
        supported: false,
        message: '未能调起 macOS 文件夹选择器，请从下方列表勾选或手动输入路径',
      };
    }
  }

  if (process.platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择要加入组合项目的文件夹"',
      '$dlg.ShowNewFolderButton = $true',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
      '  Write-Output $dlg.SelectedPath',
      '}',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', psScript],
        { timeout: 120_000 },
      );
      const paths = await normalizePickedPaths(stdout.split(/\r?\n/));
      return { paths, cancelled: paths.length === 0, supported: true };
    } catch {
      return {
        paths: [],
        cancelled: false,
        supported: false,
        message: '未能调起 Windows 文件夹选择器，请从下方列表勾选或手动输入路径',
      };
    }
  }

  // Linux / 其他桌面尝试 zenity 多选目录
  try {
    const { stdout } = await execFileAsync(
      'zenity',
      [
        '--file-selection',
        '--directory',
        '--multiple',
        '--separator=\n',
        '--title=选择要加入组合项目的文件夹',
      ],
      { timeout: 120_000 },
    );
    const paths = await normalizePickedPaths(stdout.split(/\r?\n/));
    return { paths, cancelled: paths.length === 0, supported: true };
  } catch (err) {
    const code = (err as { code?: number | string })?.code;
    if (code === 1) {
      return { paths: [], cancelled: true, supported: true };
    }
    return {
      paths: [],
      cancelled: false,
      supported: false,
      message: '当前环境不支持系统原生弹窗，请从下方列表勾选或手动粘贴目录路径',
    };
  }
}

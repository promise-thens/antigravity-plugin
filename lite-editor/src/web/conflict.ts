import { diffLines } from 'diff';

/** 分别比较打开时的基线与两份修改，限制超大差异的计算时间和显示行数。 */
export function renderConflict(container: HTMLElement, base: string, mine: string, disk?: string): void {
  container.replaceChildren();
  for (const [title, content] of [['我的修改', mine], ['磁盘上的修改', disk]] as const) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('pre');
    container.append(heading, list);
    if (content === undefined) {
      list.textContent = '磁盘版本为二进制或超过 2 MiB，无法预览。';
      continue;
    }
    const changes = diffLines(base, content, { timeout: 80, stripTrailingCr: true });
    if (!changes) {
      list.textContent = '差异太大，无法生成逐行预览。';
      continue;
    }
    let oldLine = 1;
    let newLine = 1;
    let shown = 0;
    for (const part of changes) {
      if (part.added || part.removed) {
        for (const [index, line] of part.value.replace(/\n$/, '').split('\n').entries()) {
          if (shown >= 240) break;
          const row = document.createElement('span');
          row.className = part.added ? 'diff-added' : 'diff-removed';
          row.textContent = (part.added ? '+' : '−') + (index + (part.added ? newLine : oldLine)) +
            '  ' + (line.length > 600 ? line.slice(0, 600) + '…' : line) + '\n';
          list.append(row);
          shown++;
        }
        if (shown >= 240) {
          list.append('已达预览上限（240 行）');
          break;
        }
      }
      if (!part.added) oldLine += part.count;
      if (!part.removed) newLine += part.count;
    }
    if (!shown) list.textContent = '没有行级修改';
  }
}

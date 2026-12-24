// 统一的错误文本格式化：去遮罩、把 URL 收敛为 host、压掉换行，并截到 180 字。
// 供播放器插件与控制台共用的日志使用，避免把完整链接或过长的错误载荷写进环形日志。
import { unmaskText } from './unmask.js';

export function cleanErrorText(value) {
  let text = value && value.message ? value.message : String(value ?? '');
  text = unmaskText(text);
  text = text.replace(/https?:\/\/[^\s"'<>]+/g, (url) => {
    try { return new URL(url).host; } catch (_) { return '[链接]'; }
  });
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 180 ? text.slice(0, 177) + '…' : text;
}

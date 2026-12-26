// 插件设置默认值读取（独立纯模块便于离线测试与控制台默认值兜底）。
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_PLUGIN_SETTINGS = Object.freeze({
  signInProvider: 'netease',
  'qq:loginMode': 'wechat',
  quality: 'auto_best',
  searchMode: 'auto',
  sourceMode: 'auto',
  officialBridge: 'off',
  officialBridgeProvider: 'netease',
  noticeMode: 'unique',
  fallback: true,
  hideLyricTranslation: false,
});

export function readPluginSettingDefaults(pluginDir) {
  try {
    const plugin = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
    const defaults = { ...DEFAULT_PLUGIN_SETTINGS };
    for (const item of Array.isArray(plugin.settings) ? plugin.settings : []) {
      if (!item || !item.key || !Object.prototype.hasOwnProperty.call(item, 'default')) continue;
      defaults[item.key] = item.default;
    }
    if (!Object.prototype.hasOwnProperty.call(defaults, 'sourceMode')) defaults.sourceMode = 'auto';
    return defaults;
  } catch {
    return { ...DEFAULT_PLUGIN_SETTINGS };
  }
}

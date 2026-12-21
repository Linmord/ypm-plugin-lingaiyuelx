// 控制台（Node 服务，127.0.0.1:47800）此刻是否存活。
// 默认按存活处理，保持原有代理行为；启动探测或平台轮询证明连不上后再置假，
// 依赖本机代理的路径（QQ 封面）据此回落直连，不再把死地址交给宿主渲染。
let consoleAlive = true;

export function isConsoleAlive() {
  return consoleAlive;
}

export function setConsoleAlive(alive) {
  consoleAlive = Boolean(alive);
}

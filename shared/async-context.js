// 可注入的异步调用上下文存储（Node/控制台静态注入 AsyncLocalStorage；QuickJS 播放器无 ALS 时走 luoxue 的回退栈）。
let asyncLocalStorage = null;

export function installAsyncLocalStorage(AsyncLocalStorageClass) {
  try {
    if (typeof AsyncLocalStorageClass === 'function') {
      asyncLocalStorage = new AsyncLocalStorageClass();
      return true;
    }
  } catch (_) { /* ignore */ }
  return false;
}

export function getAsyncLocalStorage() {
  return asyncLocalStorage;
}

/** 仅用于测试模拟 Node 18/无 ALS 环境；传 null/undefined 清除注入。 */
export function setAsyncLocalStorageForTest(storage) {
  asyncLocalStorage = storage || null;
}

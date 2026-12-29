/** 观察型宿主钩子：同步抛错和异步拒绝都只记日志，不打断调用方或后续观察者。 */
export function observeHook(prefix: string, name: string, call: () => unknown): void {
  const report = (err: unknown) => console.error(`[${prefix}] ${name} hook error:`, err);
  try {
    void Promise.resolve(call()).catch(report);
  } catch (err) {
    report(err);
  }
}

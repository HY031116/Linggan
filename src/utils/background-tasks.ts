interface BackgroundTask {
  promise: Promise<unknown>;
  cancel?: () => void;
}

const activeTasks = new Set<BackgroundTask>();

/** 注册脱离主流程运行的任务，供测试和生命周期边界等待或取消。 */
export const trackBackgroundTask = <T>(promise: Promise<T>, cancel?: () => void): Promise<T> => {
  const task: BackgroundTask = { promise, cancel };
  activeTasks.add(task);
  void promise.then(
    () => activeTasks.delete(task),
    () => activeTasks.delete(task),
  );
  return promise;
};

/** 等待当前及等待期间新注册的后台任务全部结束。 */
export const drainBackgroundTasks = async (): Promise<void> => {
  while (activeTasks.size > 0) {
    await Promise.allSettled([...activeTasks].map(({ promise }) => promise));
  }
};

/** 请求取消支持取消的任务，并等待所有已登记任务退出。 */
export const cancelBackgroundTasks = async (): Promise<void> => {
  for (const task of activeTasks) {
    task.cancel?.();
  }
  await drainBackgroundTasks();
};

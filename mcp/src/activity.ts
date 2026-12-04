/** Tool calls in progress in this process, so that shutdown can wait for them. */
export class Activity {
  running = 0;
  spending = 0;
  async run<T>(spend: boolean, work: () => Promise<T>): Promise<T> {
    this.running++;
    if (spend) this.spending++;
    try {
      return await work();
    } finally {
      this.running--;
      if (spend) this.spending--;
    }
  }
}

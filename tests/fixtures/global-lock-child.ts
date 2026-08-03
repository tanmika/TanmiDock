import { acquireGlobalLock, releaseGlobalLock } from '../../src/utils/global-lock.js';

type ParentCommand = 'acquire' | 'release';

interface ParentMessage {
  command?: ParentCommand;
}

interface ChildMessage {
  event: 'ready' | 'acquired' | 'released' | 'error';
  pid: number;
  acquired?: boolean;
  message?: string;
}

let ownsLock = false;
let shuttingDown = false;

async function sendToParent(message: ChildMessage): Promise<void> {
  if (!process.send) return;
  await new Promise<void>((resolve, reject) => {
    process.send!(message, undefined, undefined, (error: Error | null) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function shutdown(exitCode: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (ownsLock) {
    await releaseGlobalLock();
    ownsLock = false;
  }
  process.exit(exitCode);
}

process.on('message', async (rawMessage: ParentMessage) => {
  try {
    if (rawMessage.command === 'acquire') {
      const acquired = await acquireGlobalLock();
      ownsLock = acquired;
      await sendToParent({ event: 'acquired', pid: process.pid, acquired });
      if (!acquired) await shutdown(0);
      return;
    }

    if (rawMessage.command === 'release') {
      await releaseGlobalLock();
      ownsLock = false;
      await sendToParent({ event: 'released', pid: process.pid });
      await shutdown(0);
    }
  } catch (error) {
    await sendToParent({
      event: 'error',
      pid: process.pid,
      message: (error as Error).message,
    });
    await shutdown(1);
  }
});

process.on('SIGTERM', () => {
  void shutdown(143);
});

process.on('disconnect', () => {
  void shutdown(0);
});

await sendToParent({ event: 'ready', pid: process.pid });

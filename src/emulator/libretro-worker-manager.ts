/**
 * Worker manager for isolated libretro core instances
 * Each worker runs in a separate Node.js process for complete isolation
 */

import { fork, ChildProcess } from 'child_process';
import * as path from 'path';
import { Logger } from '@nestjs/common';

interface WorkerMessage {
  type:
    | 'init'
    | 'load-game'
    | 'run-frame'
    | 'set-input'
    | 'stop'
    | 'get-frame'
    | 'get-audio'
    | 'serialize'
    | 'unserialize';
  data?: any;
}

interface WorkerResponse {
  type:
    | 'ready'
    | 'frame'
    | 'audio'
    | 'error'
    | 'stopped'
    | 'serialize-result'
    | 'unserialize-result';
  data?: any;
}

export class LibretroWorkerManager {
  private worker: ChildProcess | null = null;
  private logger = new Logger(LibretroWorkerManager.name);
  private frameCallback: ((frame: any) => void) | null = null;
  private readyCallback: (() => void) | null = null;
  private errorCallback: ((error: any) => void) | null = null;
  private sessionId: string;
  private pendingFrameResolve: ((frame: any) => void) | null = null;
  private pendingSerializeResolve: ((state: Buffer | null) => void) | null =
    null;
  private pendingUnserializeResolve: ((ok: boolean) => void) | null = null;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  async start(corePath: string, romPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const workerPath = path.join(__dirname, 'libretro-worker.js');

      this.logger.log(
        `[Session ${this.sessionId}] Forking worker process: ${workerPath}`,
      );

      this.worker = fork(workerPath, [], {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, SESSION_ID: this.sessionId },
      });

      // Handle worker messages
      this.worker.on('message', (message: WorkerResponse) => {
        this.handleWorkerMessage(message, resolve, reject);
      });

      // Handle worker errors
      this.worker.on('error', (error) => {
        this.logger.error(`[Session ${this.sessionId}] Worker error:`, error);
        if (this.errorCallback) {
          this.errorCallback(error);
        }
        reject(error);
      });

      // Handle worker exit
      this.worker.on('exit', (code, signal) => {
        this.logger.log(
          `[Session ${this.sessionId}] Worker exited with code ${code}, signal ${signal}`,
        );
        this.worker = null;
      });

      // Pipe worker stdout/stderr to main process
      if (this.worker.stdout) {
        this.worker.stdout.on('data', (data) => {
          this.logger.debug(
            `[Worker ${this.sessionId}] ${data.toString().trim()}`,
          );
        });
      }

      if (this.worker.stderr) {
        this.worker.stderr.on('data', (data) => {
          this.logger.error(
            `[Worker ${this.sessionId}] ${data.toString().trim()}`,
          );
        });
      }

      // Wait for ready signal, then initialize
      const readyTimeout = setTimeout(() => {
        reject(new Error('Worker failed to send ready signal'));
      }, 5000);

      const readyHandler = (message: WorkerResponse) => {
        if (message.type === 'ready') {
          clearTimeout(readyTimeout);
          this.worker?.removeListener('message', readyHandler);

          // Now send init message
          this.sendMessage({
            type: 'init',
            data: { corePath, romPath },
          });
        }
      };

      this.worker.on('message', readyHandler);
    });
  }

  private handleWorkerMessage(
    message: WorkerResponse,
    resolve?: () => void,
    reject?: (error: any) => void,
  ) {
    switch (message.type) {
      case 'ready':
        this.logger.log(`[Session ${this.sessionId}] Worker ready`);
        if (this.readyCallback) {
          this.readyCallback();
        }
        if (resolve) {
          resolve();
        }
        break;

      case 'frame':
        // Convert arrays back to Buffers
        const frameData = {
          ...message.data,
          frame:
            message.data.frame && Array.isArray(message.data.frame)
              ? Buffer.from(message.data.frame)
              : Buffer.isBuffer(message.data.frame)
                ? message.data.frame
                : null,
          audio:
            message.data.audio && Array.isArray(message.data.audio)
              ? Buffer.from(message.data.audio)
              : Buffer.isBuffer(message.data.audio)
                ? message.data.audio
                : null,
        };
        // Resolve pending promise first if exists
        if (this.pendingFrameResolve) {
          this.pendingFrameResolve(frameData);
          this.pendingFrameResolve = null;
        }
        // Also call the callback for compatibility
        if (this.frameCallback) {
          this.frameCallback(frameData);
        }
        break;

      case 'error':
        this.logger.error(
          `[Session ${this.sessionId}] Worker error:`,
          message.data,
        );
        if (this.errorCallback) {
          this.errorCallback(message.data);
        }
        if (reject) {
          reject(new Error(message.data.message));
        }
        break;

      case 'stopped':
        this.logger.log(`[Session ${this.sessionId}] Worker stopped`);
        break;

      case 'serialize-result': {
        const stateBuf =
          message.data?.state && Array.isArray(message.data.state)
            ? Buffer.from(message.data.state)
            : null;
        if (this.pendingSerializeResolve) {
          this.pendingSerializeResolve(stateBuf);
          this.pendingSerializeResolve = null;
        }
        break;
      }

      case 'unserialize-result': {
        const ok = Boolean(message.data?.ok);
        if (this.pendingUnserializeResolve) {
          this.pendingUnserializeResolve(ok);
          this.pendingUnserializeResolve = null;
        }
        break;
      }

      default:
        this.logger.warn(
          `[Session ${this.sessionId}] Unknown message type:`,
          message.type,
        );
    }
  }

  private sendMessage(message: WorkerMessage) {
    if (this.worker && this.worker.connected) {
      this.worker.send(message);
    } else {
      this.logger.error(
        `[Session ${this.sessionId}] Cannot send message: worker not connected`,
      );
    }
  }

  runFrame() {
    this.sendMessage({ type: 'run-frame' });
  }

  runFrameAsync(): Promise<any> {
    return new Promise((resolve) => {
      this.pendingFrameResolve = resolve;
      this.sendMessage({ type: 'run-frame' });
      // Timeout to avoid hanging forever
      setTimeout(() => {
        if (this.pendingFrameResolve === resolve) {
          this.pendingFrameResolve = null;
          resolve(null);
        }
      }, 100);
    });
  }

  serializeState(): Promise<Buffer | null> {
    return new Promise((resolve) => {
      this.pendingSerializeResolve = resolve;
      this.sendMessage({ type: 'serialize' });
      setTimeout(() => {
        if (this.pendingSerializeResolve === resolve) {
          this.pendingSerializeResolve = null;
          resolve(null);
        }
      }, 500);
    });
  }

  unserializeState(state: Buffer): Promise<boolean> {
    return new Promise((resolve) => {
      this.pendingUnserializeResolve = resolve;
      this.sendMessage({
        type: 'unserialize',
        data: { state: Array.from(state) },
      });
      setTimeout(() => {
        if (this.pendingUnserializeResolve === resolve) {
          this.pendingUnserializeResolve = null;
          resolve(false);
        }
      }, 500);
    });
  }

  setInput(button: number, pressed: boolean) {
    this.sendMessage({
      type: 'set-input',
      data: { button, pressed },
    });
  }

  onFrame(callback: (frame: any) => void) {
    this.frameCallback = callback;
  }

  onReady(callback: () => void) {
    this.readyCallback = callback;
  }

  onError(callback: (error: any) => void) {
    this.errorCallback = callback;
  }

  async stop() {
    this.logger.log(`[Session ${this.sessionId}] Stopping worker...`);

    if (this.worker && this.worker.connected) {
      this.sendMessage({ type: 'stop' });

      // Wait a bit for graceful shutdown
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Force kill if still running
      if (this.worker && !this.worker.killed) {
        this.worker.kill('SIGTERM');

        // Force kill after timeout
        setTimeout(() => {
          if (this.worker && !this.worker.killed) {
            this.worker.kill('SIGKILL');
          }
        }, 1000);
      }
    }

    this.worker = null;
    this.frameCallback = null;
    this.readyCallback = null;
    this.errorCallback = null;
    this.pendingFrameResolve = null;
    this.pendingSerializeResolve = null;
    this.pendingUnserializeResolve = null;
  }

  isActive(): boolean {
    return this.worker !== null && this.worker.connected && !this.worker.killed;
  }
}

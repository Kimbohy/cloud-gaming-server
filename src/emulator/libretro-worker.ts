/**
 * Worker process for running a single libretro core instance
 * This ensures complete isolation between multiple game sessions
 */

import { LibretroCore } from './libretro-wrapper';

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

class LibretroWorker {
  private core: LibretroCore | null = null;
  private corePath: string = '';
  private romPath: string = '';
  private isRunning: boolean = false;
  private emulationLoop: NodeJS.Timeout | null = null;
  private lastFrameData: any = null;
  private frameCounter: number = 0;
  private pendingAudioBuffer: Buffer | null = null;

  constructor() {
    // Listen for messages from parent process
    process.on('message', (message: WorkerMessage) => {
      this.handleMessage(message);
    });

    // Send ready signal
    this.sendMessage({ type: 'ready' });
  }

  private sendMessage(response: WorkerResponse) {
    if (process.send) {
      process.send(response);
    }
  }

  private async handleMessage(message: WorkerMessage) {
    try {
      switch (message.type) {
        case 'init':
          await this.init(message.data.corePath, message.data.romPath);
          break;
        case 'run-frame':
          await this.runFrame();
          break;
        case 'set-input':
          this.setInput(message.data.button, message.data.pressed);
          break;
        case 'serialize':
          await this.serialize();
          break;
        case 'unserialize':
          await this.unserialize(message.data.state);
          break;
        case 'stop':
          await this.stop();
          break;
        default:
          this.sendMessage({
            type: 'error',
            data: { message: `Unknown message type: ${message.type}` },
          });
      }
    } catch (error) {
      this.sendMessage({
        type: 'error',
        data: { message: error.message, stack: error.stack },
      });
    }
  }

  private async init(corePath: string, romPath: string) {
    this.corePath = corePath;
    this.romPath = romPath;

    console.log(`[Worker ${process.pid}] Initializing core: ${corePath}`);
    console.log(`[Worker ${process.pid}] Loading ROM: ${romPath}`);

    this.core = new LibretroCore();

    if (!this.core.loadCore(corePath)) {
      throw new Error('Failed to load core');
    }

    if (!this.core.loadGame(romPath)) {
      throw new Error('Failed to load game');
    }

    this.isRunning = true;
    console.log(`[Worker ${process.pid}] Initialized successfully`);

    // Start continuous emulation at 60 FPS
    this.startEmulationLoop();

    this.sendMessage({
      type: 'ready',
      data: {
        width: this.core.getFrameWidth(),
        height: this.core.getFrameHeight(),
      },
    });
  }

  private startEmulationLoop() {
    // Run emulation at 60 FPS continuously
    this.emulationLoop = setInterval(() => {
      if (!this.core || !this.isRunning) {
        return;
      }

      try {
        // Always run frame to keep emulation speed correct
        this.core.runFrame();
        this.frameCounter++;

        // Get frame data
        const frameBuffer = this.core.getFrameBuffer();
        const width = this.core.getFrameWidth();
        const height = this.core.getFrameHeight();
        const audioBuffer = this.core.getAudioBuffer();

        // Cache the latest frame data (no conversion yet to save CPU)
        this.lastFrameData = {
          frameBuffer,
          width,
          height,
        };

        // Accumulate audio so we don't drop samples when the parent polls at ~30fps
        if (audioBuffer && audioBuffer.length > 0) {
          this.pendingAudioBuffer = this.pendingAudioBuffer
            ? Buffer.concat([this.pendingAudioBuffer, Buffer.from(audioBuffer)])
            : Buffer.from(audioBuffer);
        }

        // Clear audio buffer after caching
        this.core.clearAudioBuffer();
      } catch (error) {
        console.error(
          `[Worker ${process.pid}] Error in emulation loop:`,
          error,
        );
      }
    }, 1000 / 60); // 60 FPS for correct game speed
  }

  private async runFrame() {
    // When parent requests a frame, send the last cached frame
    if (!this.lastFrameData) {
      return;
    }

    try {
      const { frameBuffer, width, height } = this.lastFrameData;
      const audioBuffer = this.pendingAudioBuffer;
      this.pendingAudioBuffer = null;

      // Debug log occasionally
      if (this.frameCounter % 300 === 0) {
        console.log(
          `[Worker ${process.pid}] Sending frame: video=${frameBuffer?.length ?? 0}, audio=${audioBuffer?.length ?? 0}`,
        );
      }

      // Only convert to arrays when sending (expensive operation)
      this.sendMessage({
        type: 'frame',
        data: {
          frame:
            frameBuffer && frameBuffer.length > 0
              ? Array.from(frameBuffer)
              : null,
          width,
          height,
          audio:
            audioBuffer && audioBuffer.length > 0
              ? Array.from(audioBuffer)
              : null,
        },
      });
    } catch (error) {
      console.error(`[Worker ${process.pid}] Error sending frame:`, error);
    }
  }

  private async serialize() {
    if (!this.core || !this.isRunning) {
      this.sendMessage({ type: 'serialize-result', data: { state: null } });
      return;
    }

    try {
      const state = this.core.serialize();
      this.sendMessage({
        type: 'serialize-result',
        data: { state: state ? Array.from(state) : null },
      });
    } catch (error) {
      console.error(`[Worker ${process.pid}] Error serializing:`, error);
      this.sendMessage({ type: 'serialize-result', data: { state: null } });
    }
  }

  private async unserialize(state: number[] | Buffer) {
    if (!this.core || !this.isRunning || !state) {
      this.sendMessage({ type: 'unserialize-result', data: { ok: false } });
      return;
    }

    try {
      const buf = Buffer.isBuffer(state) ? state : Buffer.from(state);
      const ok = this.core.unserialize(buf);
      this.sendMessage({ type: 'unserialize-result', data: { ok } });
    } catch (error) {
      console.error(`[Worker ${process.pid}] Error unserializing:`, error);
      this.sendMessage({ type: 'unserialize-result', data: { ok: false } });
    }
  }

  private setInput(button: number, pressed: boolean) {
    if (!this.core || !this.isRunning) {
      return;
    }

    // setInput expects button as number
    this.core.setInput(String(button), pressed);
  }

  private async stop() {
    console.log(`[Worker ${process.pid}] Stopping...`);
    this.isRunning = false;

    // Stop emulation loop
    if (this.emulationLoop) {
      clearInterval(this.emulationLoop);
      this.emulationLoop = null;
    }

    if (this.core) {
      this.core.cleanup();
      this.core = null;
    }

    this.sendMessage({ type: 'stopped' });

    // Exit the worker process
    setTimeout(() => {
      process.exit(0);
    }, 100);
  }
}

// Create worker instance
new LibretroWorker();

// Handle uncaught errors
process.on('uncaughtException', (error) => {
  console.error(`[Worker ${process.pid}] Uncaught exception:`, error);
  if (process.send) {
    process.send({
      type: 'error',
      data: { message: error.message, stack: error.stack },
    });
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error(`[Worker ${process.pid}] Unhandled rejection:`, reason);
  if (process.send) {
    process.send({ type: 'error', data: { message: String(reason) } });
  }
  process.exit(1);
});

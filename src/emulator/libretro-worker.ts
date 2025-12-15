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
    | 'get-audio';
  data?: any;
}

interface WorkerResponse {
  type: 'ready' | 'frame' | 'audio' | 'error' | 'stopped';
  data?: any;
}

class LibretroWorker {
  private core: LibretroCore | null = null;
  private corePath: string = '';
  private romPath: string = '';
  private isRunning: boolean = false;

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

    this.sendMessage({
      type: 'ready',
      data: {
        width: this.core.getFrameWidth(),
        height: this.core.getFrameHeight(),
      },
    });
  }

  private async runFrame() {
    if (!this.core || !this.isRunning) {
      return;
    }

    try {
      this.core.runFrame();

      // Get frame data
      const frameBuffer = this.core.getFrameBuffer();
      const width = this.core.getFrameWidth();
      const height = this.core.getFrameHeight();

      // Get audio data
      const audioBuffer = this.core.getAudioBuffer();

      // Convert Buffers to arrays for IPC serialization
      // Buffers cannot be directly serialized via process.send()
      // Only convert if we have data to avoid unnecessary allocations
      const frameArray =
        frameBuffer && frameBuffer.length > 0 ? Array.from(frameBuffer) : null;
      const audioArray =
        audioBuffer && audioBuffer.length > 0 ? Array.from(audioBuffer) : null;

      // Send frame back to parent only if we have data
      if (frameArray || audioArray) {
        this.sendMessage({
          type: 'frame',
          data: {
            frame: frameArray,
            width,
            height,
            audio: audioArray,
          },
        });
      }

      // Clear audio buffer
      this.core.clearAudioBuffer();
    } catch (error) {
      console.error(`[Worker ${process.pid}] Error in runFrame:`, error);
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

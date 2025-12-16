import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import sharp from 'sharp';
import { LibretroCore } from './libretro-wrapper';
import { LibretroWorkerManager } from './libretro-worker-manager';
import { WebRTCService } from './webrtc.service';

export interface GameSession {
  id: string;
  romPath: string;
  process?: ChildProcess;
  core?: LibretroCore;
  worker?: LibretroWorkerManager; // New: Worker process for isolation
  status: 'created' | 'running' | 'stopped';
  videoSocket?: string;
  audioSocket?: string;
  frameInterval?: NodeJS.Timeout;
  useNativeCore: boolean;
  useWorker: boolean; // New: Use worker process for better isolation
  streamMode: 'websocket' | 'webrtc' | 'both'; // Streaming mode
  lastFrameData?: any; // Cache for frame data
}

@Injectable()
export class EmulatorService {
  private readonly logger = new Logger(EmulatorService.name);
  private sessions = new Map<string, GameSession>();
  private readonly libretroCore =
    '/usr/lib/x86_64-linux-gnu/libretro/mgba_libretro.so';
  private gatewayCallback: ((sessionId: string, frame: any) => void) | null =
    null;
  private webrtcService: WebRTCService | null = null;

  setWebRTCService(webrtcService: WebRTCService) {
    this.webrtcService = webrtcService;
  }

  setGatewayCallback(callback: (sessionId: string, frame: any) => void) {
    this.gatewayCallback = callback;
  }

  async createSession(
    romPath: string,
    streamMode: 'websocket' | 'webrtc' | 'both' = 'websocket',
  ): Promise<GameSession> {
    const sessionId = this.generateSessionId();

    // Resolve ROM path relative to project root's rom directory
    const projectRoot = path.resolve(__dirname, '../../');

    const fullRomPath = path.join(projectRoot, romPath);

    // Verify ROM exists
    if (!fs.existsSync(fullRomPath)) {
      throw new Error(`ROM not found: ${fullRomPath}`);
    }

    // Default to worker mode for strong isolation across sessions; can disable via env
    const useWorker = process.env.EMULATOR_USE_WORKER !== 'false';

    const session: GameSession = {
      id: sessionId,
      romPath: fullRomPath,
      status: 'created',
      useNativeCore: true,
      useWorker,
      streamMode,
    };

    this.sessions.set(sessionId, session);
    this.logger.log(`Created session ${sessionId} for ROM: ${fullRomPath}`);

    return session;
  }

  async startSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    if (session.status === 'running') {
      this.logger.warn(`Session ${sessionId} is already running`);
      return;
    }

    if (session.useWorker) {
      // Use worker process for complete isolation
      try {
        this.logger.log(
          `[Session ${sessionId}] Creating worker process for isolated execution`,
        );

        const worker = new LibretroWorkerManager(sessionId);

        // Start the worker with core and ROM
        await worker.start(this.libretroCore, session.romPath);

        session.worker = worker;
        session.status = 'running';

        // Set up frame callback
        worker.onFrame((frameData) => {
          session.lastFrameData = frameData;
        });

        worker.onError((error) => {
          this.logger.error(`[Session ${sessionId}] Worker error:`, error);
        });

        // Start frame generation loop at 60fps
        this.startWorkerFrameStreaming(sessionId);

        this.logger.log(
          `[Session ${sessionId}] Started successfully with worker process`,
        );
      } catch (error) {
        this.logger.error(
          `Failed to start worker for session ${sessionId}:`,
          error,
        );
        throw error;
      }
    } else if (session.useNativeCore) {
      // Use native libretro core (direct, less isolated)
      try {
        this.logger.log(
          `[Session ${sessionId}] Creating new LibretroCore instance`,
        );
        const core = new LibretroCore();

        // Load the mGBA core
        this.logger.log(
          `[Session ${sessionId}] Loading core from ${this.libretroCore}`,
        );
        if (!core.loadCore(this.libretroCore)) {
          throw new Error('Failed to load libretro core');
        }

        // Load the game ROM
        this.logger.log(
          `[Session ${sessionId}] Loading ROM: ${session.romPath}`,
        );
        if (!core.loadGame(session.romPath)) {
          throw new Error('Failed to load game ROM');
        }

        session.core = core;
        session.status = 'running';

        // Start frame generation loop at 60fps
        this.startNativeCoreFrameStreaming(sessionId);

        this.logger.log(
          `[Session ${sessionId}] Started successfully with native libretro core`,
        );
      } catch (error) {
        this.logger.error(
          `Failed to start native core for session ${sessionId}:`,
          error,
        );
        throw error;
      }
    } else {
      // Fallback to mock frames
      session.status = 'running';
      this.startFrameStreaming(sessionId);
      this.logger.log(`Started session ${sessionId} (mock mode)`);
    }
  }

  async stopSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    this.logger.log(`[Session ${sessionId}] Stopping session...`);

    // Mark as stopping first to prevent race conditions
    session.status = 'stopped';

    // Stop the frame interval first
    if (session.frameInterval) {
      clearInterval(session.frameInterval);
      session.frameInterval = undefined;
      this.logger.log(`[Session ${sessionId}] Frame interval stopped`);
    }

    // Give a small delay for any in-flight frame operations to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Clean up worker process if used
    if (session.worker) {
      try {
        this.logger.log(`[Session ${sessionId}] Stopping worker...`);
        await session.worker.stop();
      } catch (error) {
        this.logger.error(
          `[Session ${sessionId}] Error stopping worker:`,
          error,
        );
      }
      session.worker = undefined;
    }

    // Clean up the native core properly
    if (session.core) {
      try {
        this.logger.log(`[Session ${sessionId}] Cleaning up core...`);
        session.core.cleanup();
      } catch (error) {
        this.logger.error(
          `[Session ${sessionId}] Error cleaning up core:`,
          error,
        );
      }
      session.core = undefined;
    }

    if (session.process) {
      session.process.kill('SIGTERM');
      session.process = undefined;
    }

    // Close WebRTC sessions for this game
    const webrtc = this.webrtcService as any;
    if (webrtc?.closeAllSessionsForGame) {
      await webrtc.closeAllSessionsForGame(sessionId);
    }

    this.sessions.delete(sessionId);

    this.logger.log(`[Session ${sessionId}] Session fully stopped and removed`);
  }

  private startNativeCoreFrameStreaming(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.core) return;

    // Run emulator at 60fps so timing/audio stay correct while still throttling network output
    let frameCount = 0;
    let isProcessing = false;

    session.frameInterval = setInterval(async () => {
      // Skip if already processing
      if (isProcessing) {
        return;
      }

      // Check all conditions before running frame
      if (
        session.status !== 'running' ||
        !session.core ||
        !session.core.isActive()
      ) {
        return;
      }

      isProcessing = true;

      try {
        // Run one frame of emulation
        session.core.runFrame();
        frameCount++;

        const width = session.core.getFrameWidth();
        const height = session.core.getFrameHeight();
        const rawFrameBuffer = session.core.getFrameBuffer();

        // Stream via WebRTC if enabled
        // Limit to 30 FPS for video (send every 2nd frame)
        const webrtc = this.webrtcService as any;

        if (
          (session.streamMode === 'webrtc' || session.streamMode === 'both') &&
          webrtc &&
          rawFrameBuffer &&
          frameCount % 2 === 0
        ) {
          // Send raw RGBA frame to all WebRTC sessions for this game
          const webrtcSessions = webrtc.getAllSessionsForGame(sessionId);

          // Log occasionally to debug
          if (frameCount % 300 === 0) {
            this.logger.log(
              `[WebRTC] Game ${sessionId}: Found ${webrtcSessions.length} WebRTC session(s), streamMode=${session.streamMode}`,
            );
            for (const ws of webrtcSessions) {
              this.logger.log(
                `[WebRTC]   - Session ${ws.id}: isConnected=${ws.isConnected}`,
              );
            }
          }

          for (const webrtcSession of webrtcSessions) {
            if (webrtcSession.isConnected) {
              webrtc.sendVideoFrame(
                webrtcSession.id,
                rawFrameBuffer,
                width,
                height,
              );
            }
          }
        }

        // Stream via WebSocket if enabled (also limited to 30 FPS)
        if (
          (session.streamMode === 'websocket' ||
            session.streamMode === 'both') &&
          frameCount % 2 === 0
        ) {
          // Get the frame that was just rendered (PNG encoded for WebSocket)
          const frame = await this.getFrameStream(sessionId);

          // Emit frame to gateway
          if (frame && this.gatewayCallback) {
            this.gatewayCallback(sessionId, frame);
          }
        }

        // Get and emit audio buffer
        if (session.core && session.status === 'running') {
          const audioBuffer = session.core.getAudioBuffer();
          if (audioBuffer && audioBuffer.length > 0) {
            // Stream audio via WebRTC if enabled
            if (
              (session.streamMode === 'webrtc' ||
                session.streamMode === 'both') &&
              this.webrtcService
            ) {
              const webrtcSessions = webrtc.getAllSessionsForGame(sessionId);
              for (const webrtcSession of webrtcSessions) {
                if (webrtcSession.isConnected) {
                  webrtc.sendAudioSamples(
                    webrtcSession.id,
                    audioBuffer,
                    32040,
                    2,
                  );
                }
              }
            }

            // Stream audio via WebSocket if enabled
            if (
              session.streamMode === 'websocket' ||
              session.streamMode === 'both'
            ) {
              const audioData = {
                data: audioBuffer.toString('base64'),
                sampleRate: 32040, // mGBA default sample rate
                channels: 2, // Stereo
                format: 'pcm_s16le', // Signed 16-bit little-endian
                timestamp: Date.now(),
              };

              if (this.audioGatewayCallback) {
                this.emitAudio(sessionId, audioData);
              }
            }

            // Clear the audio buffer after reading
            session.core.clearAudioBuffer();
          }
        }
      } catch (error) {
        this.logger.error(
          `Error running frame for session ${sessionId}:`,
          error,
        );
      } finally {
        isProcessing = false;
      }
    }, 1000 / 60); // 60 FPS for accurate emulation; video still throttled to ~30fps
  }

  private startWorkerFrameStreaming(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.worker) return;

    // Run emulator at 30fps to reduce CPU load when multiple sessions run
    // Each worker process will internally run at 60fps, we just sample at 30fps
    let frameCount = 0;
    let isProcessing = false;

    session.frameInterval = setInterval(async () => {
      // Skip if already processing a frame
      if (isProcessing) {
        return;
      }

      // Check all conditions before running frame
      if (
        session.status !== 'running' ||
        !session.worker ||
        !session.worker.isActive()
      ) {
        return;
      }

      isProcessing = true;

      try {
        // Request a frame from the worker and wait for response
        const frameData = await session.worker.runFrameAsync();

        // If neither video nor audio, skip
        if (!frameData || (!frameData.frame && !frameData.audio)) {
          return;
        }

        frameCount++;
        const {
          frame: rawFrameBuffer,
          width,
          height,
          audio: audioBuffer,
        } = frameData;

        // Video handling only if present and dimensions are valid
        const hasVideo = rawFrameBuffer && width && height;

        // Ensure rawFrameBuffer is a Buffer for WebRTC
        let frameBufferData: Buffer | null = null;

        if (hasVideo) {
          if (Buffer.isBuffer(rawFrameBuffer)) {
            frameBufferData = rawFrameBuffer;
          } else if (Array.isArray(rawFrameBuffer)) {
            frameBufferData = Buffer.from(rawFrameBuffer);
          } else {
            this.logger.warn(
              `[Session ${sessionId}] Invalid frame buffer type: ${typeof rawFrameBuffer}`,
            );
          }
        }

        const webrtc = this.webrtcService as any;

        // Stream via WebRTC if enabled
        // Already at 30 FPS, no need to skip frames
        if (
          hasVideo &&
          (session.streamMode === 'webrtc' || session.streamMode === 'both') &&
          webrtc &&
          frameBufferData &&
          frameBufferData.length > 0
        ) {
          const webrtcSessions = webrtc.getAllSessionsForGame(sessionId);

          for (const webrtcSession of webrtcSessions) {
            if (webrtcSession.isConnected) {
              webrtc.sendVideoFrame(
                webrtcSession.id,
                frameBufferData,
                width,
                height,
              );
            }
          }
        }

        // Stream via WebSocket if enabled (already at 30 FPS)
        if (
          hasVideo &&
          (session.streamMode === 'websocket' ||
            session.streamMode === 'both') &&
          frameBufferData
        ) {
          // Encode frame as PNG for WebSocket
          try {
            const png = await sharp(frameBufferData, {
              raw: {
                width,
                height,
                channels: 4,
              },
            })
              .png()
              .toBuffer();

            const frame = {
              width,
              height,
              data: png.toString('base64'),
              format: 'png',
              timestamp: Date.now(),
            };

            if (this.gatewayCallback) {
              this.gatewayCallback(sessionId, frame);
            }
          } catch (error) {
            this.logger.error(
              `[Session ${sessionId}] Error encoding frame:`,
              error,
            );
          }
        }

        // Handle audio - Only send if we have data
        if (audioBuffer && audioBuffer.length > 0) {
          // Ensure audioBuffer is a Buffer
          let audioBufferData: Buffer | null = null;

          if (Buffer.isBuffer(audioBuffer)) {
            audioBufferData = audioBuffer;
          } else if (Array.isArray(audioBuffer)) {
            audioBufferData = Buffer.from(audioBuffer);
          } else {
            this.logger.warn(
              `[Session ${sessionId}] Invalid audio buffer type: ${typeof audioBuffer}`,
            );
          }

          if (!audioBufferData || audioBufferData.length === 0) {
            // If no audio after conversion, still continue to next frame
            return;
          }

          // Debug log occasionally
          if (frameCount % 300 === 0) {
            this.logger.log(
              `[Session ${sessionId}] Audio buffer: ${audioBufferData.length} bytes, streamMode=${session.streamMode}`,
            );
          }

          // Stream audio via WebRTC if enabled
          if (
            (session.streamMode === 'webrtc' ||
              session.streamMode === 'both') &&
            webrtc
          ) {
            const webrtcSessions = webrtc.getAllSessionsForGame(sessionId);

            // Debug log occasionally
            if (frameCount % 300 === 0) {
              this.logger.log(
                `[Session ${sessionId}] Sending audio to ${webrtcSessions.length} WebRTC session(s)`,
              );
            }

            for (const webrtcSession of webrtcSessions) {
              if (webrtcSession.isConnected) {
                webrtc.sendAudioSamples(
                  webrtcSession.id,
                  audioBufferData,
                  32040,
                  2,
                );
              }
            }
          }

          // Stream audio via WebSocket if enabled
          if (
            session.streamMode === 'websocket' ||
            session.streamMode === 'both'
          ) {
            const audioData = {
              data: audioBufferData.toString('base64'),
              sampleRate: 32040,
              channels: 2,
              format: 'pcm_s16le',
              timestamp: Date.now(),
            };

            if (this.audioGatewayCallback) {
              this.emitAudio(sessionId, audioData);
            }
          }
        }
      } catch (error) {
        this.logger.error(
          `[Session ${sessionId}] Error in worker frame streaming:`,
          error,
        );
      } finally {
        isProcessing = false;
      }
    }, 1000 / 30); // 30 FPS - Better performance with multiple sessions
  }

  private emitAudio(sessionId: string, audioData: any): void {
    // Emit audio through the gateway
    if (this.audioGatewayCallback) {
      this.audioGatewayCallback(sessionId, audioData);
    }
  }

  private audioGatewayCallback:
    | ((sessionId: string, audio: any) => void)
    | null = null;

  setAudioGatewayCallback(callback: (sessionId: string, audio: any) => void) {
    this.audioGatewayCallback = callback;
  }

  private startFrameStreaming(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Generate mock frames at 60fps (fallback mode)
    let frameCount = 0;
    session.frameInterval = setInterval(() => {
      if (session.status === 'running') {
        frameCount++;
      }
    }, 1000 / 60);
  }

  private generateMockFrame(frameCount: number): any {
    // Generate a mock frame (240x160 for GBA)
    // In production: this would be actual RGBA pixel data from libretro
    return {
      width: 240,
      height: 160,
      frame: frameCount,
      timestamp: Date.now(),
    };
  }

  async getFrameStream(sessionId: string): Promise<any> {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'running') {
      return null;
    }

    if (session.core) {
      // Get real frame from native core
      const frameBuffer = session.core.getFrameBuffer();
      if (!frameBuffer) {
        this.logger.warn(`No frame buffer available for session ${sessionId}`);
        return null;
      }

      const width = session.core.getFrameWidth();
      const height = session.core.getFrameHeight();

      // console.log(
      //   `[Frame encoding] width=${width}, height=${height}, bufferSize=${frameBuffer.length}, expected=${width * height * 4}`,
      // );

      try {
        // Encode RGBA buffer as PNG for efficient transmission
        const png = await sharp(frameBuffer, {
          raw: {
            width,
            height,
            channels: 4,
          },
        })
          .png()
          .toBuffer();

        return {
          width,
          height,
          data: png.toString('base64'),
          format: 'png',
          timestamp: Date.now(),
        };
      } catch (error) {
        this.logger.error('Error encoding frame:', error);
        return null;
      }
    } else {
      // Return mock frame
      return this.generateMockFrame(Date.now());
    }
  }

  getSession(sessionId: string): GameSession | undefined {
    return this.sessions.get(sessionId);
  }

  getAllSessions(): GameSession[] {
    return Array.from(this.sessions.values());
  }

  sendInput(sessionId: string, input: any): void {
    const session = this.sessions.get(sessionId);
    this.logger.log(
      `[sendInput] sessionId=${sessionId}, exists=${!!session}, status=${session?.status}, hasWorker=${!!session?.worker}, hasCore=${!!session?.core}`,
    );

    if (!session) {
      this.logger.warn(`Cannot send input - session ${sessionId} not found`);
      this.logger.log(
        `Available sessions: ${Array.from(this.sessions.keys()).join(', ')}`,
      );
      return;
    }

    if (session.status !== 'running') {
      this.logger.warn(
        `Cannot send input - session ${sessionId} status is ${session.status}`,
      );
      return;
    }

    const { button, state } = input;

    if (session.worker) {
      // Send input to worker process
      this.logger.log(
        `Sending input to worker: button=${button}, state=${state}`,
      );
      session.worker.setInput(button, state === 'down');
    } else if (session.core) {
      // Send input to native libretro core
      this.logger.log(
        `Sending input to core: button=${button}, state=${state}`,
      );
      session.core.setInput(button, state === 'down');
    } else {
      this.logger.debug(`Mock input for session ${sessionId}:`, input);
    }
  }

  /**
   * Update the stream mode for a session
   */
  setStreamMode(
    sessionId: string,
    mode: 'websocket' | 'webrtc' | 'both',
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.logger.warn(
        `Cannot set stream mode - session ${sessionId} not found`,
      );
      return false;
    }

    session.streamMode = mode;
    this.logger.log(`Session ${sessionId} stream mode set to ${mode}`);
    return true;
  }

  /**
   * Get the current stream mode for a session
   */
  getStreamMode(sessionId: string): 'websocket' | 'webrtc' | 'both' | null {
    const session = this.sessions.get(sessionId);
    return session?.streamMode ?? null;
  }

  /**
   * Capture the current emulator state (save state)
   * @param sessionId The session ID
   * @returns Buffer containing the save state, or null if failed
   */
  async captureState(sessionId: string): Promise<Buffer | null> {
    this.logger.log(`[captureState] Called for session ${sessionId}`);
    const session = this.sessions.get(sessionId);

    if (!session) {
      this.logger.error(`[captureState] Session ${sessionId} not found`);
      this.logger.log(
        `[captureState] Available sessions: ${Array.from(this.sessions.keys()).join(', ')}`,
      );
      return null;
    }

    // Worker path supports serialize via IPC
    if (session.worker) {
      this.logger.log(`[captureState] Using worker serialize for ${sessionId}`);
      return session.worker.serializeState();
    }

    this.logger.log(
      `[captureState] Session status: ${session.status}, has core: ${!!session.core}`,
    );

    if (!session.core || session.status !== 'running') {
      this.logger.warn(
        `Cannot capture state - session ${sessionId} not valid (status: ${session.status})`,
      );
      return null;
    }

    const size = session.core.getSerializeSize();
    this.logger.log(`[captureState] Serialize size: ${size}`);

    if (size === 0) {
      this.logger.warn(`Serialization not supported for session ${sessionId}`);
      return null;
    }

    const stateData = session.core.serialize();
    if (stateData) {
      this.logger.log(
        `Captured state for session ${sessionId}: ${stateData.length} bytes`,
      );
    }
    return stateData;
  }

  /**
   * Restore an emulator state (load state)
   * @param sessionId The session ID
   * @param stateData Buffer containing the save state
   * @returns true if successful
   */
  async restoreState(sessionId: string, stateData: Buffer): Promise<boolean> {
    const session = this.sessions.get(sessionId);

    if (session?.worker) {
      this.logger.log(
        `[restoreState] Using worker unserialize for ${sessionId}`,
      );
      return session.worker.unserializeState(stateData);
    }

    if (!session || !session.core || session.status !== 'running') {
      this.logger.warn(`Cannot restore state - session ${sessionId} not valid`);
      return false;
    }

    const result = session.core.unserialize(stateData);
    if (result) {
      this.logger.log(
        `Restored state for session ${sessionId}: ${stateData.length} bytes`,
      );
    } else {
      this.logger.error(`Failed to restore state for session ${sessionId}`);
    }
    return result;
  }

  /**
   * Capture a thumbnail of the current frame
   * @param sessionId The session ID
   * @returns PNG buffer of the thumbnail, or null if failed
   */
  async captureThumbnail(sessionId: string): Promise<Buffer | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'running') {
      return null;
    }

    let frameBuffer: Buffer | null = null;
    let width = 0;
    let height = 0;

    if (session.core) {
      frameBuffer = session.core.getFrameBuffer();
      width = session.core.getFrameWidth();
      height = session.core.getFrameHeight();
    } else if (session.worker && session.lastFrameData?.frame) {
      frameBuffer = session.lastFrameData.frame as Buffer;
      width = session.lastFrameData.width;
      height = session.lastFrameData.height;
    }

    if (
      !frameBuffer ||
      frameBuffer.length === 0 ||
      width === 0 ||
      height === 0
    ) {
      return null;
    }

    try {
      // Convert RGBA frame to PNG thumbnail (scaled down)
      const thumbnail = await sharp(frameBuffer, {
        raw: { width, height, channels: 4 },
      })
        .resize(160, 144, { fit: 'inside' }) // Small thumbnail
        .png({ quality: 80 })
        .toBuffer();

      return thumbnail;
    } catch (error) {
      this.logger.error('Failed to create thumbnail', error);
      return null;
    }
  }

  private generateSessionId(): string {
    return `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }
}

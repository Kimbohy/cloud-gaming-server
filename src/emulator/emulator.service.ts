import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import sharp from 'sharp';
import { LibretroCore } from './libretro-wrapper';
import { WebRTCService } from './webrtc.service';

export interface GameSession {
  id: string;
  romPath: string;
  process?: ChildProcess;
  core?: LibretroCore;
  status: 'created' | 'running' | 'stopped';
  videoSocket?: string;
  audioSocket?: string;
  frameInterval?: NodeJS.Timeout;
  useNativeCore: boolean;
  streamMode: 'websocket' | 'webrtc' | 'both'; // Streaming mode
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

    const session: GameSession = {
      id: sessionId,
      romPath: fullRomPath,
      status: 'created',
      useNativeCore: true, // Use native libretro core by default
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

    if (session.useNativeCore) {
      // Use native libretro core
      try {
        const core = new LibretroCore();

        // Load the mGBA core
        if (!core.loadCore(this.libretroCore)) {
          throw new Error('Failed to load libretro core');
        }

        // Load the game ROM
        if (!core.loadGame(session.romPath)) {
          throw new Error('Failed to load game ROM');
        }

        session.core = core;
        session.status = 'running';

        // Start frame generation loop at 60fps
        this.startNativeCoreFrameStreaming(sessionId);

        this.logger.log(
          `Started session ${sessionId} with native libretro core`,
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

    // Mark as stopping first to prevent race conditions
    session.status = 'stopped';

    // Stop the frame interval first
    if (session.frameInterval) {
      clearInterval(session.frameInterval);
      session.frameInterval = undefined;
    }

    // Give a small delay for any in-flight frame operations to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Clean up the native core properly
    if (session.core) {
      try {
        session.core.cleanup();
      } catch (error) {
        this.logger.error(
          `Error cleaning up core for session ${sessionId}:`,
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
    if (this.webrtcService) {
      await this.webrtcService.closeAllSessionsForGame(sessionId);
    }

    this.sessions.delete(sessionId);

    this.logger.log(`Stopped session ${sessionId}`);
  }

  private startNativeCoreFrameStreaming(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.core) return;

    // Run emulator at 60fps and capture frames + audio
    let frameCount = 0;
    session.frameInterval = setInterval(async () => {
      // Check all conditions before running frame
      if (
        session.status !== 'running' ||
        !session.core ||
        !session.core.isActive()
      ) {
        return;
      }

      try {
        // Run one frame of emulation
        session.core.runFrame();
        frameCount++;

        const width = session.core.getFrameWidth();
        const height = session.core.getFrameHeight();
        const rawFrameBuffer = session.core.getFrameBuffer();

        // Stream via WebRTC if enabled
        // Limit to 30 FPS for video (send every 2nd frame)
        if (
          (session.streamMode === 'webrtc' || session.streamMode === 'both') &&
          this.webrtcService &&
          rawFrameBuffer &&
          frameCount % 2 === 0
        ) {
          // Send raw RGBA frame to all WebRTC sessions for this game
          const webrtcSessions =
            this.webrtcService.getAllSessionsForGame(sessionId);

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
              this.webrtcService.sendVideoFrame(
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
              const webrtcSessions =
                this.webrtcService.getAllSessionsForGame(sessionId);
              for (const webrtcSession of webrtcSessions) {
                if (webrtcSession.isConnected) {
                  this.webrtcService.sendAudioSamples(
                    webrtcSession.id,
                    audioBuffer,
                    32040, // mGBA sample rate
                    2, // Stereo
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
      }
    }, 1000 / 60); // 60 FPS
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
      `[sendInput] sessionId=${sessionId}, exists=${!!session}, status=${session?.status}, hasCore=${!!session?.core}`,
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

    if (session.core) {
      // Send input to native libretro core
      const { button, state } = input;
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
  captureState(sessionId: string): Buffer | null {
    this.logger.log(`[captureState] Called for session ${sessionId}`);
    const session = this.sessions.get(sessionId);

    if (!session) {
      this.logger.error(`[captureState] Session ${sessionId} not found`);
      this.logger.log(
        `[captureState] Available sessions: ${Array.from(this.sessions.keys()).join(', ')}`,
      );
      return null;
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
  restoreState(sessionId: string, stateData: Buffer): boolean {
    const session = this.sessions.get(sessionId);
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
    if (!session || !session.core || session.status !== 'running') {
      return null;
    }

    const frameBuffer = session.core.getFrameBuffer();
    if (!frameBuffer || frameBuffer.length === 0) {
      return null;
    }

    const width = session.core.getFrameWidth();
    const height = session.core.getFrameHeight();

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

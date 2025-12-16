import { Injectable, Logger } from '@nestjs/common';
import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  nonstandard,
} from '@roamhq/wrtc';
import { LibretroCore } from './libretro-wrapper';

const { RTCVideoSource } = nonstandard;

export interface WebRTCSession {
  id: string;
  gameSessionId: string;
  peerConnection: RTCPeerConnection;
  videoSource: any;
  videoTrack: any;
  dataChannel: any;
  audioDataChannel: any; // Dedicated channel for audio data (ADPCM)
  isConnected: boolean;
  inputCallback?: (data: any) => void;
}

@Injectable()
export class WebRTCService {
  private readonly logger = new Logger(WebRTCService.name);
  private sessions = new Map<string, WebRTCSession>();

  // ICE servers configuration - optimized for low latency
  private readonly iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
  ];

  async createSession(
    gameSessionId: string,
    clientId: string,
  ): Promise<string> {
    const sessionId = `webrtc_${clientId}_${Date.now()}`;

    // Create peer connection with low latency optimizations
    const peerConnection = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 10, // Pre-gather candidates for faster connection
      bundlePolicy: 'max-bundle', // Bundle all media on single transport
    } as any);

    // Create video source and track (video only - audio sent via DataChannel)
    const videoSource = new RTCVideoSource();
    const videoTrack = videoSource.createTrack();

    // Add video track to peer connection
    peerConnection.addTrack(videoTrack);

    // Create data channel for input (ultra-low latency, unreliable)
    const dataChannel = peerConnection.createDataChannel('input', {
      ordered: false, // Unordered for lowest latency
      maxRetransmits: 0, // Unreliable for lowest latency
    });

    // Create dedicated audio data channel with optimized settings
    // Audio is sent via DataChannel with ADPCM compression for lower latency
    // than WebRTC's built-in audio track (which adds jitter buffer)
    const audioDataChannel = peerConnection.createDataChannel('audio', {
      ordered: true, // Keep audio ordered
      maxRetransmits: 0, // No retransmits for low latency - drop late packets
    });

    const session: WebRTCSession = {
      id: sessionId,
      gameSessionId,
      peerConnection,
      videoSource,
      videoTrack,
      dataChannel,
      audioDataChannel,
      isConnected: false,
    };

    // Setup event handlers
    this.setupPeerConnectionHandlers(session);
    this.setupDataChannelHandlers(session);

    this.sessions.set(sessionId, session);
    this.logger.log(
      `Created WebRTC session ${sessionId} for game session ${gameSessionId}`,
    );

    return sessionId;
  }

  private setupPeerConnectionHandlers(session: WebRTCSession): void {
    const { peerConnection, id } = session;

    peerConnection.oniceconnectionstatechange = () => {
      this.logger.log(
        `[${id}] ICE connection state: ${peerConnection.iceConnectionState}`,
      );

      if (
        peerConnection.iceConnectionState === 'connected' ||
        peerConnection.iceConnectionState === 'completed'
      ) {
        session.isConnected = true;
        this.logger.log(`[${id}] WebRTC connection established`);
      } else if (
        peerConnection.iceConnectionState === 'disconnected' ||
        peerConnection.iceConnectionState === 'failed' ||
        peerConnection.iceConnectionState === 'closed'
      ) {
        session.isConnected = false;
        this.logger.warn(`[${id}] WebRTC connection lost`);
      }
    };

    peerConnection.onconnectionstatechange = () => {
      this.logger.log(
        `[${id}] Connection state: ${peerConnection.connectionState}`,
      );
    };
  }

  private setupDataChannelHandlers(session: WebRTCSession): void {
    const { dataChannel, id } = session;

    dataChannel.onopen = () => {
      this.logger.log(`[${id}] Data channel opened - ready for input`);
    };

    dataChannel.onclose = () => {
      this.logger.log(`[${id}] Data channel closed`);
    };

    dataChannel.onerror = (error: any) => {
      this.logger.error(`[${id}] Data channel error:`, error);
    };

    // Handle incoming messages on the data channel
    dataChannel.onmessage = (event: { data: any }) => {
      try {
        let data;

        // Check for binary data (Buffer or ArrayBuffer)
        const isBinary =
          Buffer.isBuffer(event.data) || event.data instanceof ArrayBuffer;

        if (isBinary) {
          // Binary protocol: [ButtonID, State]
          const buffer = Buffer.isBuffer(event.data)
            ? event.data
            : Buffer.from(event.data);

          if (buffer.length === 2) {
            const buttonId = buffer[0];
            const state = buffer[1] === 1 ? 'down' : 'up';

            const BUTTON_MAP_REV: Record<number, string> = {
              0: 'A',
              1: 'B',
              2: 'SELECT',
              3: 'START',
              4: 'UP',
              5: 'DOWN',
              6: 'LEFT',
              7: 'RIGHT',
              8: 'L',
              9: 'R',
            };

            const button = BUTTON_MAP_REV[buttonId];
            if (button) {
              data = { type: 'input', button, state };
            }
          }
        }

        // Fallback to JSON if not binary or parsing failed
        if (!data && typeof event.data === 'string') {
          data = JSON.parse(event.data);
        }

        if (data) {
          // Only log occasionally to avoid spamming logs with inputs
          if (Math.random() < 0.01) {
            this.logger.log(`[${id}] Input received: ${JSON.stringify(data)}`);
          }

          if (session.inputCallback) {
            session.inputCallback(data);
          } else {
            this.logger.warn(
              `[${id}] No input callback registered for session`,
            );
          }
        }
      } catch (error) {
        this.logger.error(
          `[${id}] Failed to parse data channel message:`,
          error,
        );
      }
    };
  }

  async createOffer(sessionId: string): Promise<RTCSessionDescription | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.logger.error(`Session ${sessionId} not found`);
      return null;
    }

    try {
      const offer = await session.peerConnection.createOffer();

      // Optimize SDP for low latency gaming
      let sdp = offer.sdp;

      // Add bandwidth constraints and low-latency hints after m=video line
      if (sdp?.includes('m=video')) {
        sdp = sdp.replace(
          /(m=video [^\r\n]*\r\n)/,
          '$1b=AS:5000\r\na=framerate:60\r\na=x-google-start-bitrate:5000\r\na=x-google-max-bitrate:5000\r\na=x-google-min-bitrate:1000\r\n',
        );
      }

      // Apply modified SDP
      const modifiedOffer = new RTCSessionDescription({
        type: offer.type,
        sdp,
      });

      await session.peerConnection.setLocalDescription(modifiedOffer);
      return modifiedOffer;
    } catch (error) {
      this.logger.error(
        `Failed to create offer for session ${sessionId}:`,
        error,
      );
      return null;
    }
  }

  async handleAnswer(
    sessionId: string,
    answer: RTCSessionDescription,
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.logger.error(`Session ${sessionId} not found`);
      return false;
    }

    try {
      await session.peerConnection.setRemoteDescription(answer);
      this.logger.log(`[${sessionId}] Answer processed successfully`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to process answer for session ${sessionId}:`,
        error,
      );
      return false;
    }
  }

  async addIceCandidate(
    sessionId: string,
    candidate: RTCIceCandidate,
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.logger.error(`Session ${sessionId} not found`);
      return false;
    }

    try {
      await session.peerConnection.addIceCandidate(
        new RTCIceCandidate(candidate),
      );
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to add ICE candidate for session ${sessionId}:`,
        error,
      );
      return false;
    }
  }

  onIceCandidate(
    sessionId: string,
    callback: (candidate: RTCIceCandidate) => void,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    session.peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        callback(event.candidate);
      }
    };
  }

  onDataChannelMessage(sessionId: string, callback: (data: any) => void): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Store the callback to be called when messages arrive
    session.inputCallback = callback;
    this.logger.log(`[${sessionId}] Input callback registered`);
  }

  /**
   * Send video frame through WebRTC
   * @param sessionId WebRTC session ID
   * @param frameData RGBA frame data
   * @param width Frame width
   * @param height Frame height
   */
  sendVideoFrame(
    sessionId: string,
    frameData: Buffer,
    width: number,
    height: number,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      // Log occasionally to avoid spam
      if (Math.random() < 0.01) {
        this.logger.warn(`[sendVideoFrame] Session ${sessionId} not found`);
      }
      return;
    }
    if (!session.isConnected) {
      if (Math.random() < 0.01) {
        this.logger.warn(
          `[sendVideoFrame] Session ${sessionId} not connected yet`,
        );
      }
      return;
    }

    try {
      // Convert RGBA to I420 format (YUV420) using native C++ implementation
      // This is significantly faster than the JS implementation
      const i420Frame = LibretroCore.convertRGBAToI420(
        frameData,
        width,
        height,
      );

      // Send frame through video source
      session.videoSource.onFrame({
        width,
        height,
        data: i420Frame,
      });
    } catch (error) {
      this.logger.error(`Failed to send video frame:`, error);
    }
  }

  /**
   * Send audio samples through WebRTC with low latency optimization
   * Uses native C++ resampling and ADPCM encoding for maximum performance
   * Falls back to PCM when ADPCM is unavailable
   * @param sessionId WebRTC session ID
   * @param audioData PCM audio samples (Int16)
   * @param sampleRate Sample rate (e.g., 32040)
   * @param channels Number of channels (1 or 2)
   */
  sendAudioSamples(
    sessionId: string,
    audioData: Buffer,
    sampleRate: number = 32040,
    channels: number = 2,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    if (!session.isConnected) {
      return;
    }

    try {
      // Debug: log audio channel state occasionally
      if (Math.random() < 0.01) {
        this.logger.debug(
          `[${sessionId}] Audio channel state: ${session.audioDataChannel?.readyState}, audioData size: ${audioData.length}`,
        );
      }

      // Send via DataChannel with native C++ ADPCM encoding when available; fallback to PCM
      if (
        session.audioDataChannel &&
        session.audioDataChannel.readyState === 'open'
      ) {
        const targetSampleRate = 48000;

        const adpcmData = LibretroCore.resampleAndEncodeADPCM(
          audioData,
          sampleRate,
          targetSampleRate,
          channels,
        );

        if (adpcmData && adpcmData.length > 0) {
          // ADPCM path
          const header = Buffer.alloc(16);
          header.writeUInt32LE(targetSampleRate, 0);
          header.writeUInt32LE(channels, 4);
          header.writeUInt32LE(1, 8); // Format: 1 = ADPCM
          header.writeUInt32LE(adpcmData.length, 12);

          const packet = Buffer.concat([header, adpcmData]);

          try {
            session.audioDataChannel.send(packet);
          } catch {
            // Data channel send failed silently
          }
        } else {
          // PCM fallback: send raw samples
          const header = Buffer.alloc(16);
          header.writeUInt32LE(sampleRate, 0);
          header.writeUInt32LE(channels, 4);
          header.writeUInt32LE(0, 8); // Format: 0 = PCM
          header.writeUInt32LE(audioData.length, 12);

          const packet = Buffer.concat([header, audioData]);

          try {
            session.audioDataChannel.send(packet);
          } catch {
            // Data channel send failed silently
          }
        }
      }
    } catch {
      // Silent fail to avoid log spam
    }
  }

  getSession(sessionId: string): WebRTCSession | undefined {
    return this.sessions.get(sessionId);
  }

  getSessionByGameId(gameSessionId: string): WebRTCSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.gameSessionId === gameSessionId) {
        return session;
      }
    }
    return undefined;
  }

  getAllSessionsForGame(gameSessionId: string): WebRTCSession[] {
    const sessions = Array.from(this.sessions.values()).filter(
      (s) => s.gameSessionId === gameSessionId,
    );
    return sessions;
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    try {
      session.videoTrack?.stop();
      session.dataChannel?.close();
      session.audioDataChannel?.close();
      session.peerConnection?.close();
    } catch (error) {
      this.logger.error(`Error closing session ${sessionId}:`, error);
    }

    this.sessions.delete(sessionId);
    this.logger.log(`Closed WebRTC session ${sessionId}`);
  }

  async closeAllSessionsForGame(gameSessionId: string): Promise<void> {
    const sessions = this.getAllSessionsForGame(gameSessionId);
    for (const session of sessions) {
      await this.closeSession(session.id);
    }
  }
}

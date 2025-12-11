import { Injectable, Logger } from '@nestjs/common';
import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  MediaStream,
  nonstandard,
} from '@roamhq/wrtc';

const { RTCAudioSource, RTCVideoSource } = nonstandard;

export interface WebRTCSession {
  id: string;
  gameSessionId: string;
  peerConnection: RTCPeerConnection;
  videoSource: any;
  audioSource: any;
  videoTrack: any;
  audioTrack: any;
  dataChannel: any;
  audioDataChannel: any; // Dedicated channel for audio data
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

  // IMA ADPCM Tables
  private readonly indexTable = [
    -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8,
  ];

  private readonly stepTable = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
    253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
    1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
    10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086,
    29794, 32767,
  ];

  private encodeADPCM(samples: Int16Array): Buffer {
    // Simple mono/stereo ADPCM encoder
    // Returns Buffer with: [PredictedL(2)][IndexL(1)][Reserved(1)] + [PredictedR(2)][IndexR(1)][Reserved(1)] (if stereo) + Data

    const channels = 2; // Assuming stereo for now as per sendAudioSamples
    const buffer = Buffer.alloc(8 + Math.ceil(samples.length / 2)); // Header + 4 bits per sample
    let bufferIdx = 0;

    // We process stereo interleaved: L R L R...
    // But ADPCM is usually per channel. For simplicity, let's encode interleaved nibbles: L-nibble R-nibble

    let predictedSample = [0, 0];
    let index = [0, 0];

    // Write initial state
    for (let ch = 0; ch < channels; ch++) {
      predictedSample[ch] = samples[ch]; // Start with first sample
      index[ch] = 0;

      buffer.writeInt16LE(predictedSample[ch], bufferIdx);
      bufferIdx += 2;
      buffer.writeInt8(index[ch], bufferIdx);
      bufferIdx += 1;
      bufferIdx += 1; // Reserved
    }

    // Encode
    // We start from sample 1 since sample 0 is the initial state
    // Actually, standard is to encode all, but let's stick to simple:
    // Store initial state, then encode deltas.

    let byte = 0;
    let bitPos = 0; // 0 = low nibble, 4 = high nibble

    for (let i = 0; i < samples.length; i++) {
      const ch = i % channels;
      const sample = samples[i];

      const step = this.stepTable[index[ch]];
      let diff = sample - predictedSample[ch];
      let sign = 0;

      if (diff < 0) {
        sign = 8;
        diff = -diff;
      }

      let delta = sign;
      let vpdiff = step >> 3;

      if (diff >= step) {
        delta |= 4;
        diff -= step;
        vpdiff += step;
      }
      if (diff >= step >> 1) {
        delta |= 2;
        diff -= step >> 1;
        vpdiff += step >> 1;
      }
      if (diff >= step >> 2) {
        delta |= 1;
        vpdiff += step >> 2;
      }

      if ((delta & 8) !== 0) predictedSample[ch] -= vpdiff;
      else predictedSample[ch] += vpdiff;

      if (predictedSample[ch] > 32767) predictedSample[ch] = 32767;
      else if (predictedSample[ch] < -32768) predictedSample[ch] = -32768;

      index[ch] += this.indexTable[delta & 7];
      if (index[ch] < 0) index[ch] = 0;
      else if (index[ch] > 88) index[ch] = 88;

      // Pack nibble
      if (bitPos === 0) {
        byte = delta & 0x0f;
        bitPos = 4;
      } else {
        byte |= (delta & 0x0f) << 4;
        buffer[bufferIdx++] = byte;
        bitPos = 0;
      }
    }

    // If we have an odd nibble left (shouldn't happen with stereo aligned data but good to be safe)
    if (bitPos === 4) {
      buffer[bufferIdx++] = byte;
    }

    return buffer.slice(0, bufferIdx);
  }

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

    // Create video source and track
    const videoSource = new RTCVideoSource();
    const videoTrack = videoSource.createTrack();

    // Create audio source and track
    const audioSource = new RTCAudioSource();
    const audioTrack = audioSource.createTrack();

    // Add tracks to peer connection
    peerConnection.addTrack(videoTrack);
    peerConnection.addTrack(audioTrack);

    // Create data channel for input (ultra-low latency, unreliable)
    const dataChannel = peerConnection.createDataChannel('input', {
      ordered: false, // Unordered for lowest latency
      maxRetransmits: 0, // Unreliable for lowest latency
    });

    // Create dedicated audio data channel with optimized settings
    const audioDataChannel = peerConnection.createDataChannel('audio', {
      ordered: true, // Keep audio ordered
      maxRetransmits: 0, // No retransmits for low latency - drop late packets
    });

    const session: WebRTCSession = {
      id: sessionId,
      gameSessionId,
      peerConnection,
      videoSource,
      audioSource,
      videoTrack,
      audioTrack,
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

      // Set max bandwidth to 5Mbps (5000 kbps) to prevent congestion
      // This helps keep latency low by avoiding buffer bloat
      if (sdp?.includes('m=video')) {
        sdp = sdp.replace(/(m=video .*\r\n)/, '$1b=AS:5000\r\n');
      }

      const optimizedOffer = new RTCSessionDescription({
        type: offer.type,
        sdp: sdp,
      });

      await session.peerConnection.setLocalDescription(optimizedOffer);
      return session.peerConnection.localDescription;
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
      await session.peerConnection.setRemoteDescription(
        new RTCSessionDescription(answer),
      );
      this.logger.log(`[${sessionId}] Answer processed successfully`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to handle answer for session ${sessionId}:`,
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
      // Convert RGBA to I420 format (YUV420)
      const i420Frame = this.rgbaToI420(frameData, width, height);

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
      // Convert Buffer to Int16Array properly
      const int16Array = new Int16Array(audioData.length / 2);
      for (let i = 0; i < int16Array.length; i++) {
        int16Array[i] = audioData.readInt16LE(i * 2);
      }

      // Calculate number of samples per channel
      const samplesPerChannel = Math.floor(int16Array.length / channels);

      if (samplesPerChannel === 0) return;

      // Resample from 32040 Hz to 48000 Hz for WebRTC compatibility
      const targetSampleRate = 48000;
      const resampledData = this.resampleAudio(
        int16Array,
        sampleRate,
        targetSampleRate,
        channels,
      );

      const resampledSamplesPerChannel = Math.floor(
        resampledData.length / channels,
      );

      // Method 1: Send via RTCAudioSource (WebRTC track) - for browsers that support it
      try {
        const audioFrame = {
          samples: resampledData,
          sampleRate: targetSampleRate,
          bitsPerSample: 16,
          channelCount: channels,
          numberOfFrames: resampledSamplesPerChannel,
        };
        session.audioSource.onData(audioFrame);
      } catch {
        // Track method failed silently
      }

      // Method 2: Send via DataChannel - primary method for reliability
      if (
        session.audioDataChannel &&
        session.audioDataChannel.readyState === 'open'
      ) {
        // Use ADPCM compression
        const adpcmData = this.encodeADPCM(resampledData);

        // Send audio data as binary with metadata header (16 bytes)
        // Format: [SampleRate(4)][Channels(4)][Format(4)][Length(4)]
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
      }
    } catch {
      // Silent fail to avoid log spam
    }
  }

  /**
   * Simple linear interpolation resampling
   */
  private resampleAudio(
    input: Int16Array,
    fromRate: number,
    toRate: number,
    channels: number,
  ): Int16Array {
    if (fromRate === toRate) {
      return input;
    }

    const ratio = fromRate / toRate;
    const inputFrames = Math.floor(input.length / channels);
    const outputFrames = Math.floor(inputFrames / ratio);
    const output = new Int16Array(outputFrames * channels);

    for (let i = 0; i < outputFrames; i++) {
      const srcIndex = i * ratio;
      const srcIndexFloor = Math.floor(srcIndex);
      const srcIndexCeil = Math.min(srcIndexFloor + 1, inputFrames - 1);
      const fraction = srcIndex - srcIndexFloor;

      for (let ch = 0; ch < channels; ch++) {
        const sample1 = input[srcIndexFloor * channels + ch];
        const sample2 = input[srcIndexCeil * channels + ch];
        // Linear interpolation
        output[i * channels + ch] = Math.round(
          sample1 + (sample2 - sample1) * fraction,
        );
      }
    }

    return output;
  }

  /**
   * Convert RGBA to I420 (YUV420) format
   */
  private rgbaToI420(rgba: Buffer, width: number, height: number): Buffer {
    const ySize = width * height;
    const uvSize = (width / 2) * (height / 2);
    const i420 = Buffer.alloc(ySize + uvSize * 2);

    const yPlane = i420.subarray(0, ySize);
    const uPlane = i420.subarray(ySize, ySize + uvSize);
    const vPlane = i420.subarray(ySize + uvSize);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const rgbaIndex = (y * width + x) * 4;
        const r = rgba[rgbaIndex];
        const g = rgba[rgbaIndex + 1];
        const b = rgba[rgbaIndex + 2];

        // Convert RGB to Y
        const yIndex = y * width + x;
        yPlane[yIndex] = Math.max(
          0,
          Math.min(255, ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16),
        );

        // Calculate U and V for every 2x2 block
        if (y % 2 === 0 && x % 2 === 0) {
          const uvIndex = (y / 2) * (width / 2) + x / 2;
          uPlane[uvIndex] = Math.max(
            0,
            Math.min(255, ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128),
          );
          vPlane[uvIndex] = Math.max(
            0,
            Math.min(255, ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128),
          );
        }
      }
    }

    return i420;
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
      session.audioTrack?.stop();
      session.dataChannel?.close();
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

import * as path from 'path';

// Button mapping constants matching the C++ addon
export const RETRO_DEVICE_ID_JOYPAD_B = 0;
export const RETRO_DEVICE_ID_JOYPAD_Y = 1;
export const RETRO_DEVICE_ID_JOYPAD_SELECT = 2;
export const RETRO_DEVICE_ID_JOYPAD_START = 3;
export const RETRO_DEVICE_ID_JOYPAD_UP = 4;
export const RETRO_DEVICE_ID_JOYPAD_DOWN = 5;
export const RETRO_DEVICE_ID_JOYPAD_LEFT = 6;
export const RETRO_DEVICE_ID_JOYPAD_RIGHT = 7;
export const RETRO_DEVICE_ID_JOYPAD_A = 8;
export const RETRO_DEVICE_ID_JOYPAD_X = 9;
export const RETRO_DEVICE_ID_JOYPAD_L = 10;
export const RETRO_DEVICE_ID_JOYPAD_R = 11;

export const BUTTON_MAP: Record<string, number> = {
  B: RETRO_DEVICE_ID_JOYPAD_B,
  Y: RETRO_DEVICE_ID_JOYPAD_Y,
  SELECT: RETRO_DEVICE_ID_JOYPAD_SELECT,
  START: RETRO_DEVICE_ID_JOYPAD_START,
  UP: RETRO_DEVICE_ID_JOYPAD_UP,
  DOWN: RETRO_DEVICE_ID_JOYPAD_DOWN,
  LEFT: RETRO_DEVICE_ID_JOYPAD_LEFT,
  RIGHT: RETRO_DEVICE_ID_JOYPAD_RIGHT,
  A: RETRO_DEVICE_ID_JOYPAD_A,
  X: RETRO_DEVICE_ID_JOYPAD_X,
  L: RETRO_DEVICE_ID_JOYPAD_L,
  R: RETRO_DEVICE_ID_JOYPAD_R,
};

interface NativeLibretroCore {
  loadCore(corePath: string): boolean;
  loadGame(romPath: string): boolean;
  runFrame(): void;
  getFrameBuffer(): Buffer | null;
  getAudioBuffer(): Buffer | null;
  setInput(button: number, pressed: boolean): void;
  getFrameWidth(): number;
  getFrameHeight(): number;
  clearAudioBuffer(): void;
  unloadGame(): void;
  unloadCore(): void;
  isActive(): boolean;
  // Save state functions
  getSerializeSize(): number;
  serialize(): Buffer | null;
  unserialize(data: Buffer): boolean;
}

let LibretroCoreClass: new () => NativeLibretroCore;

try {
  // Try to load the native addon
  const addonPath = path.join(
    __dirname,
    '../../build/Release/libretro_addon.node',
  );
  let addon;
  try {
    addon = require(addonPath);
  } catch {
    // Try alternative name

    const altPath = path.join(
      __dirname,
      '../../build/Release/retro_addon.node',
    );
    addon = require(altPath);
  }
  LibretroCoreClass = addon.LibretroCore;
} catch (error: any) {
  console.warn('Native libretro addon not available:', error.message);
  console.warn('Falling back to mock implementation');

  // Provide a mock implementation for development
  LibretroCoreClass = class MockLibretroCore implements NativeLibretroCore {
    loadCore(): boolean {
      return true;
    }
    loadGame(): boolean {
      return true;
    }
    runFrame(): void {}
    getFrameBuffer(): Buffer | null {
      return null;
    }
    getAudioBuffer(): Buffer | null {
      return null;
    }
    setInput(): void {}
    getFrameWidth(): number {
      return 240;
    }
    getFrameHeight(): number {
      return 160;
    }
    clearAudioBuffer(): void {}
    unloadGame(): void {}
    unloadCore(): void {}
    isActive(): boolean {
      return true;
    }
    getSerializeSize(): number {
      return 0;
    }
    serialize(): Buffer | null {
      return null;
    }
    unserialize(): boolean {
      return false;
    }
  };
}

export class LibretroCore {
  private core: NativeLibretroCore;
  private isLoaded = false;

  constructor() {
    this.core = new LibretroCoreClass();
  }

  loadCore(corePath: string): boolean {
    const result = this.core.loadCore(corePath);
    if (result) {
      this.isLoaded = true;
    }
    return result;
  }

  loadGame(romPath: string): boolean {
    if (!this.isLoaded) {
      throw new Error('Core not loaded. Call loadCore() first.');
    }
    return this.core.loadGame(romPath);
  }

  runFrame(): void {
    this.core.runFrame();
  }

  getFrameBuffer(): Buffer | null {
    return this.core.getFrameBuffer();
  }

  getAudioBuffer(): Buffer | null {
    return this.core.getAudioBuffer();
  }

  setInput(button: string, pressed: boolean): void {
    const buttonId = BUTTON_MAP[button.toUpperCase()];
    console.log(
      `[LibretroCore] setInput: button=${button}, buttonId=${buttonId}, pressed=${pressed}`,
    );
    if (buttonId !== undefined) {
      this.core.setInput(buttonId, pressed);
      console.log(`[LibretroCore] Input sent to native addon`);
    } else {
      console.warn(`[LibretroCore] Unknown button: ${button}`);
    }
  }

  getFrameWidth(): number {
    return this.core.getFrameWidth();
  }

  getFrameHeight(): number {
    return this.core.getFrameHeight();
  }

  clearAudioBuffer(): void {
    this.core.clearAudioBuffer();
  }

  unloadGame(): void {
    this.core.unloadGame();
  }

  unloadCore(): void {
    this.core.unloadCore();
    this.isLoaded = false;
  }

  isActive(): boolean {
    return this.core.isActive();
  }

  /**
   * Get the size of the serialized save state
   * @returns Size in bytes, or 0 if serialization is not supported
   */
  getSerializeSize(): number {
    return this.core.getSerializeSize();
  }

  /**
   * Serialize (save) the current emulator state
   * @returns Buffer containing the save state, or null if failed
   */
  serialize(): Buffer | null {
    return this.core.serialize();
  }

  /**
   * Unserialize (load) a previously saved state
   * @param data Buffer containing the save state
   * @returns true if successful, false otherwise
   */
  unserialize(data: Buffer): boolean {
    return this.core.unserialize(data);
  }

  // Clean up everything - call this before destroying the instance
  cleanup(): void {
    this.unloadGame();
    this.unloadCore();
  }

  /**
   * Convert RGBA buffer to I420 (YUV420) using native C++ implementation
   * This is much faster than doing it in JavaScript
   */
  static convertRGBAToI420(
    rgba: Buffer,
    width: number,
    height: number,
  ): Buffer {
    if ((LibretroCoreClass as any).convertRGBAToI420) {
      return (LibretroCoreClass as any).convertRGBAToI420(rgba, width, height);
    }
    throw new Error('Native convertRGBAToI420 not available');
  }

  /**
   * Resample audio and encode to ADPCM using native C++ implementation
   * This is much faster than doing it in JavaScript and reduces GC pressure
   * @param samples Int16 PCM buffer (interleaved stereo)
   * @param fromRate Source sample rate (e.g., 32040 for mGBA)
   * @param toRate Target sample rate (e.g., 48000 for WebRTC)
   * @param channels Number of channels (1 or 2)
   * @returns ADPCM encoded buffer with header
   */
  static resampleAndEncodeADPCM(
    samples: Buffer,
    fromRate: number,
    toRate: number,
    channels: number,
  ): Buffer | null {
    if ((LibretroCoreClass as any).resampleAndEncodeADPCM) {
      return (LibretroCoreClass as any).resampleAndEncodeADPCM(
        samples,
        fromRate,
        toRate,
        channels,
      );
    }
    return null; // Fallback to JS implementation if native not available
  }
}

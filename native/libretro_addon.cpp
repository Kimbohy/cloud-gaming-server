#include "libretro_addon.h"
#include <cmath>
#include <algorithm>

Napi::FunctionReference LibretroAddon::constructor;

// Static buffer for I420 conversion to avoid allocations per frame
std::vector<uint8_t> LibretroAddon::i420Buffer;
int LibretroAddon::i420BufferWidth = 0;
int LibretroAddon::i420BufferHeight = 0;

// IMA ADPCM Tables (static)
const int LibretroAddon::indexTable[16] = {
    -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8
};

const int LibretroAddon::stepTable[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
    253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
    1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
    10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086,
    29794, 32767
};

Napi::Object LibretroAddon::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "LibretroCore", {
        InstanceMethod("loadCore", &LibretroAddon::LoadCore),
        InstanceMethod("loadGame", &LibretroAddon::LoadGame),
        InstanceMethod("runFrame", &LibretroAddon::RunFrame),
        InstanceMethod("getFrameBuffer", &LibretroAddon::GetFrameBuffer),
        InstanceMethod("getAudioBuffer", &LibretroAddon::GetAudioBuffer),
        InstanceMethod("setInput", &LibretroAddon::SetInput),
        InstanceMethod("getFrameWidth", &LibretroAddon::GetFrameWidth),
        InstanceMethod("getFrameHeight", &LibretroAddon::GetFrameHeight),
        InstanceMethod("clearAudioBuffer", &LibretroAddon::ClearAudioBuffer),
        InstanceMethod("unloadGame", &LibretroAddon::UnloadGame),
        InstanceMethod("unloadCore", &LibretroAddon::UnloadCore),
        InstanceMethod("isActive", &LibretroAddon::IsActive),
        InstanceMethod("getSerializeSize", &LibretroAddon::GetSerializeSize),
        InstanceMethod("serialize", &LibretroAddon::Serialize),
        InstanceMethod("unserialize", &LibretroAddon::Unserialize),
        StaticMethod("convertRGBAToI420", &LibretroAddon::ConvertRGBAToI420),
        StaticMethod("resampleAndEncodeADPCM", &LibretroAddon::ResampleAndEncodeADPCM),
    });

    constructor = Napi::Persistent(func);
    constructor.SuppressDestruct();

    exports.Set("LibretroCore", func);
    return exports;
}

LibretroAddon::LibretroAddon(const Napi::CallbackInfo& info) : Napi::ObjectWrap<LibretroAddon>(info) {
}

LibretroAddon::~LibretroAddon() {
    // Ensure cleanup when the JS object is garbage collected
    core.UnloadGame();
    core.UnloadCore();
}

Napi::Value LibretroAddon::LoadCore(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String expected").ThrowAsJavaScriptException();
        return env.Null();
    }

    std::string core_path = info[0].As<Napi::String>().Utf8Value();
    bool result = core.LoadCore(core_path.c_str());

    return Napi::Boolean::New(env, result);
}

Napi::Value LibretroAddon::LoadGame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String expected").ThrowAsJavaScriptException();
        return env.Null();
    }

    std::string rom_path = info[0].As<Napi::String>().Utf8Value();
    bool result = core.LoadGame(rom_path.c_str());

    return Napi::Boolean::New(env, result);
}

Napi::Value LibretroAddon::RunFrame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    core.RunFrame();
    return env.Undefined();
}

Napi::Value LibretroAddon::GetFrameBuffer(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    // Make a copy to avoid race condition with VideoRefreshCallback
    auto buffer = core.GetFrameBufferCopy();
    
    if (buffer.empty()) {
        return env.Null();
    }

    return Napi::Buffer<uint8_t>::Copy(env, buffer.data(), buffer.size());
}

Napi::Value LibretroAddon::GetAudioBuffer(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    const auto& buffer = core.GetAudioBuffer();
    
    if (buffer.empty()) {
        return env.Null();
    }

    return Napi::Buffer<int16_t>::Copy(env, buffer.data(), buffer.size());
}

Napi::Value LibretroAddon::SetInput(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsBoolean()) {
        Napi::TypeError::New(env, "Number and Boolean expected").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    unsigned button = info[0].As<Napi::Number>().Uint32Value();
    bool pressed = info[1].As<Napi::Boolean>().Value();
    
    core.SetInput(button, pressed);
    return env.Undefined();
}

Napi::Value LibretroAddon::GetFrameWidth(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    return Napi::Number::New(env, core.GetFrameWidth());
}

Napi::Value LibretroAddon::GetFrameHeight(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    return Napi::Number::New(env, core.GetFrameHeight());
}

void LibretroAddon::ClearAudioBuffer(const Napi::CallbackInfo& info) {
    core.ClearAudioBuffer();
}

void LibretroAddon::UnloadGame(const Napi::CallbackInfo& info) {
    core.UnloadGame();
}

void LibretroAddon::UnloadCore(const Napi::CallbackInfo& info) {
    core.UnloadCore();
}

Napi::Value LibretroAddon::IsActive(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    return Napi::Boolean::New(env, core.IsActive());
}

Napi::Value LibretroAddon::ConvertRGBAToI420(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    if (info.Length() < 3 || !info[0].IsBuffer() || !info[1].IsNumber() || !info[2].IsNumber()) {
        Napi::TypeError::New(env, "Buffer, width, and height expected").ThrowAsJavaScriptException();
        return env.Null();
    }

    Napi::Buffer<uint8_t> rgbaBuffer = info[0].As<Napi::Buffer<uint8_t>>();
    int width = info[1].As<Napi::Number>().Int32Value();
    int height = info[2].As<Napi::Number>().Int32Value();
    
    uint8_t* rgba = rgbaBuffer.Data();
    size_t rgbaLen = rgbaBuffer.Length();
    
    if (rgbaLen < (size_t)(width * height * 4)) {
         Napi::Error::New(env, "Buffer too small").ThrowAsJavaScriptException();
         return env.Null();
    }

    int ySize = width * height;
    int uvSize = (width / 2) * (height / 2);
    size_t i420Size = ySize + uvSize * 2;
    
    // Reuse static buffer if dimensions match, otherwise reallocate
    if (width != i420BufferWidth || height != i420BufferHeight || i420Buffer.size() != i420Size) {
        i420Buffer.resize(i420Size);
        i420BufferWidth = width;
        i420BufferHeight = height;
    }
    
    uint8_t* yPlane = i420Buffer.data();
    uint8_t* uPlane = i420Buffer.data() + ySize;
    uint8_t* vPlane = i420Buffer.data() + ySize + uvSize;
    
    // Conversion loop (optimized)
    for (int y = 0; y < height; y++) {
        for (int x = 0; x < width; x++) {
            int rgbaIndex = (y * width + x) * 4;
            uint8_t r = rgba[rgbaIndex];
            uint8_t g = rgba[rgbaIndex + 1];
            uint8_t b = rgba[rgbaIndex + 2];
            
            // Y
            int yIndex = y * width + x;
            // Standard BT.601 conversion
            yPlane[yIndex] = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            
            // U and V (2x2 subsampling)
            if (y % 2 == 0 && x % 2 == 0) {
                int uvIndex = (y / 2) * (width / 2) + (x / 2);
                uPlane[uvIndex] = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                vPlane[uvIndex] = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            }
        }
    }
    
    // Return a copy from the static buffer (required for Napi buffer safety)
    return Napi::Buffer<uint8_t>::Copy(env, i420Buffer.data(), i420Size);
}

Napi::Value LibretroAddon::ResampleAndEncodeADPCM(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    // Args: Buffer (Int16 PCM), fromSampleRate, toSampleRate, channels
    if (info.Length() < 4 || !info[0].IsBuffer() || !info[1].IsNumber() || 
        !info[2].IsNumber() || !info[3].IsNumber()) {
        Napi::TypeError::New(env, "Buffer, fromRate, toRate, channels expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    
    Napi::Buffer<int16_t> inputBuffer = info[0].As<Napi::Buffer<int16_t>>();
    int fromRate = info[1].As<Napi::Number>().Int32Value();
    int toRate = info[2].As<Napi::Number>().Int32Value();
    int channels = info[3].As<Napi::Number>().Int32Value();
    
    int16_t* input = inputBuffer.Data();
    size_t inputLen = inputBuffer.Length();
    
    if (inputLen == 0 || channels < 1 || channels > 2) {
        return env.Null();
    }
    
    // Step 1: Resample using linear interpolation
    double ratio = static_cast<double>(fromRate) / toRate;
    size_t inputFrames = inputLen / channels;
    size_t outputFrames = static_cast<size_t>(inputFrames / ratio);
    
    if (outputFrames == 0) {
        return env.Null();
    }
    
    std::vector<int16_t> resampled(outputFrames * channels);
    
    for (size_t i = 0; i < outputFrames; i++) {
        double srcIndex = i * ratio;
        size_t srcFloor = static_cast<size_t>(srcIndex);
        size_t srcCeil = std::min(srcFloor + 1, inputFrames - 1);
        double fraction = srcIndex - srcFloor;
        
        for (int ch = 0; ch < channels; ch++) {
            int16_t sample1 = input[srcFloor * channels + ch];
            int16_t sample2 = input[srcCeil * channels + ch];
            resampled[i * channels + ch] = static_cast<int16_t>(
                sample1 + (sample2 - sample1) * fraction
            );
        }
    }
    
    // Step 2: Encode ADPCM
    // Header: 4 bytes per channel (predicted sample + index + reserved)
    size_t headerSize = channels * 4;
    size_t dataSize = (resampled.size() + 1) / 2; // 4 bits per sample
    size_t totalSize = headerSize + dataSize;
    
    uint8_t* output = new uint8_t[totalSize];
    memset(output, 0, totalSize);
    
    int predictedSample[2] = {0, 0};
    int index[2] = {0, 0};
    
    size_t outIdx = 0;
    
    // Write header for each channel
    for (int ch = 0; ch < channels; ch++) {
        if (resampled.size() > static_cast<size_t>(ch)) {
            predictedSample[ch] = resampled[ch];
        }
        index[ch] = 0;
        
        // Write predicted sample (2 bytes LE)
        output[outIdx++] = predictedSample[ch] & 0xFF;
        output[outIdx++] = (predictedSample[ch] >> 8) & 0xFF;
        // Write index (1 byte)
        output[outIdx++] = index[ch];
        // Reserved (1 byte)
        output[outIdx++] = 0;
    }
    
    // Encode samples
    uint8_t currentByte = 0;
    int bitPos = 0;
    
    for (size_t i = 0; i < resampled.size(); i++) {
        int ch = i % channels;
        int16_t sample = resampled[i];
        
        int step = stepTable[index[ch]];
        int diff = sample - predictedSample[ch];
        int sign = 0;
        
        if (diff < 0) {
            sign = 8;
            diff = -diff;
        }
        
        int delta = sign;
        int vpdiff = step >> 3;
        
        if (diff >= step) {
            delta |= 4;
            diff -= step;
            vpdiff += step;
        }
        if (diff >= (step >> 1)) {
            delta |= 2;
            diff -= step >> 1;
            vpdiff += step >> 1;
        }
        if (diff >= (step >> 2)) {
            delta |= 1;
            vpdiff += step >> 2;
        }
        
        if ((delta & 8) != 0) predictedSample[ch] -= vpdiff;
        else predictedSample[ch] += vpdiff;
        
        // Clamp
        if (predictedSample[ch] > 32767) predictedSample[ch] = 32767;
        else if (predictedSample[ch] < -32768) predictedSample[ch] = -32768;
        
        // Update index
        index[ch] += indexTable[delta & 0x0F];
        if (index[ch] < 0) index[ch] = 0;
        else if (index[ch] > 88) index[ch] = 88;
        
        // Pack nibble
        if (bitPos == 0) {
            currentByte = delta & 0x0F;
            bitPos = 4;
        } else {
            currentByte |= (delta & 0x0F) << 4;
            output[outIdx++] = currentByte;
            bitPos = 0;
        }
    }
    
    // Flush remaining nibble
    if (bitPos == 4) {
        output[outIdx++] = currentByte;
    }
    
    return Napi::Buffer<uint8_t>::New(env, output, outIdx, [](Napi::Env, uint8_t* data) {
        delete[] data;
    });
}

Napi::Value LibretroAddon::GetSerializeSize(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    size_t size = core.GetSerializeSize();
    return Napi::Number::New(env, static_cast<double>(size));
}

Napi::Value LibretroAddon::Serialize(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    size_t size = core.GetSerializeSize();
    if (size == 0) {
        return env.Null();
    }
    
    // Allocate buffer for save state
    uint8_t* data = new uint8_t[size];
    
    if (!core.Serialize(data, size)) {
        delete[] data;
        return env.Null();
    }
    
    // Return as Buffer (with destructor to free memory)
    return Napi::Buffer<uint8_t>::New(env, data, size, [](Napi::Env, uint8_t* d) {
        delete[] d;
    });
}

Napi::Value LibretroAddon::Unserialize(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    
    if (info.Length() < 1 || !info[0].IsBuffer()) {
        Napi::TypeError::New(env, "Buffer expected").ThrowAsJavaScriptException();
        return Napi::Boolean::New(env, false);
    }
    
    auto buffer = info[0].As<Napi::Buffer<uint8_t>>();
    bool result = core.Unserialize(buffer.Data(), buffer.Length());
    
    return Napi::Boolean::New(env, result);
}

Napi::Object InitAll(Napi::Env env, Napi::Object exports) {
    return LibretroAddon::Init(env, exports);
}

NODE_API_MODULE(libretro_addon, InitAll)

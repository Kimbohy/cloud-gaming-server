#ifndef LIBRETRO_ADDON_H
#define LIBRETRO_ADDON_H

#include <napi.h>
#include <vector>
#include "libretro_core.h"

class LibretroAddon : public Napi::ObjectWrap<LibretroAddon> {
public:
    static Napi::Object Init(Napi::Env env, Napi::Object exports);
    LibretroAddon(const Napi::CallbackInfo& info);
    ~LibretroAddon();

private:
    static Napi::FunctionReference constructor;
    LibretroCore core;
    
    // Persistent I420 buffer to avoid allocations every frame
    static std::vector<uint8_t> i420Buffer;
    static int i420BufferWidth;
    static int i420BufferHeight;

    Napi::Value LoadCore(const Napi::CallbackInfo& info);
    Napi::Value LoadGame(const Napi::CallbackInfo& info);
    Napi::Value RunFrame(const Napi::CallbackInfo& info);
    Napi::Value GetFrameBuffer(const Napi::CallbackInfo& info);
    Napi::Value GetAudioBuffer(const Napi::CallbackInfo& info);
    Napi::Value SetInput(const Napi::CallbackInfo& info);
    Napi::Value GetFrameWidth(const Napi::CallbackInfo& info);
    Napi::Value GetFrameHeight(const Napi::CallbackInfo& info);
    void ClearAudioBuffer(const Napi::CallbackInfo& info);
    void UnloadGame(const Napi::CallbackInfo& info);
    void UnloadCore(const Napi::CallbackInfo& info);
    Napi::Value IsActive(const Napi::CallbackInfo& info);
    
    // Save state methods
    Napi::Value GetSerializeSize(const Napi::CallbackInfo& info);
    Napi::Value Serialize(const Napi::CallbackInfo& info);
    Napi::Value Unserialize(const Napi::CallbackInfo& info);
    
    // Static utility methods
    static Napi::Value ConvertRGBAToI420(const Napi::CallbackInfo& info);
    static Napi::Value ResampleAndEncodeADPCM(const Napi::CallbackInfo& info);
    
    // Audio processing helpers
    static const int indexTable[16];
    static const int stepTable[89];
};

#endif // LIBRETRO_ADDON_H

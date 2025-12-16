#ifndef LIBRETRO_CORE_H
#define LIBRETRO_CORE_H

#include "libretro_types.h"
#include <vector>
#include <cstdint>
#include <mutex>
#include <atomic>
#include <map>

class LibretroCore {
private:
    void* core_handle;
    retro_init_t retro_init;
    retro_deinit_t retro_deinit;
    retro_set_environment_t retro_set_environment;
    retro_set_video_refresh_t retro_set_video_refresh;
    retro_set_audio_sample_t retro_set_audio_sample;
    retro_set_audio_sample_batch_t retro_set_audio_sample_batch;
    retro_set_input_poll_t retro_set_input_poll;
    retro_set_input_state_t retro_set_input_state;
    retro_load_game_t retro_load_game;
    retro_unload_game_t retro_unload_game;
    retro_run_t retro_run;
    retro_get_system_av_info_t retro_get_system_av_info;
    
    // Save state functions
    retro_serialize_size_t retro_serialize_size;
    retro_serialize_t retro_serialize;
    retro_unserialize_t retro_unserialize;

    std::vector<uint8_t> frame_buffer;
    std::vector<int16_t> audio_buffer;
    unsigned frame_width;
    unsigned frame_height;
    size_t frame_pitch;
    bool input_states[16]; // Support for up to 16 buttons
    
    // Track if this instance is currently active
    std::atomic<bool> is_active;
    bool game_loaded;
    bool core_loaded;
    
    // Mutex for this instance
    std::mutex instance_mutex;

    // Global registry to track all active instances and their callbacks
    static std::mutex global_registry_mutex;
    static std::map<void*, LibretroCore*> callback_registry;
    static thread_local LibretroCore* current_running_instance;

    // Static callback functions that dispatch to instance methods
    static bool EnvironmentCallback(unsigned cmd, void* data);
    static void VideoRefreshCallback(const void* data, unsigned width, unsigned height, size_t pitch);
    static void AudioSampleCallback(int16_t left, int16_t right);
    static size_t AudioSampleBatchCallback(const int16_t* data, size_t frames);
    static void InputPollCallback(void);
    static int16_t InputStateCallback(unsigned port, unsigned device, unsigned index, unsigned id);
    
    // Instance methods for callbacks
    bool InstanceEnvironmentCallback(unsigned cmd, void* data);
    void InstanceVideoRefreshCallback(const void* data, unsigned width, unsigned height, size_t pitch);
    void InstanceAudioSampleCallback(int16_t left, int16_t right);
    size_t InstanceAudioSampleBatchCallback(const int16_t* data, size_t frames);
    void InstanceInputPollCallback(void);
    int16_t InstanceInputStateCallback(unsigned port, unsigned device, unsigned index, unsigned id);

public:
    LibretroCore();
    ~LibretroCore();

    bool LoadCore(const char* core_path);
    bool LoadGame(const char* rom_path);
    void UnloadGame();
    void UnloadCore();
    void RunFrame();
    void SetInput(unsigned button, bool pressed);
    
    const std::vector<uint8_t>& GetFrameBuffer() const;
    std::vector<uint8_t> GetFrameBufferCopy() const;
    const std::vector<int16_t>& GetAudioBuffer() const;
    void ClearAudioBuffer();
    
    unsigned GetFrameWidth() const;
    unsigned GetFrameHeight() const;
    
    // Save state functions
    size_t GetSerializeSize() const;
    bool Serialize(void* data, size_t size) const;
    bool Unserialize(const void* data, size_t size);
    
    bool IsActive() const { return is_active.load(); }
};

#endif // LIBRETRO_CORE_H

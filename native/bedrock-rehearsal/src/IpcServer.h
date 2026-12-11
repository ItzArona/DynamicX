#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <string>
#include <thread>

namespace ll::io {
class Logger;
}

namespace dynamicx::rehearsal {

class IpcServer final {
public:
    IpcServer() = default;
    ~IpcServer();

    IpcServer(IpcServer const&)            = delete;
    IpcServer& operator=(IpcServer const&) = delete;

    // Starts the loopback-only authenticated IPC server if and only if
    // DYNAMICX_REHEARSAL_IPC_PORT and DYNAMICX_REHEARSAL_IPC_TOKEN are both configured.
    // Returns true if started or if intentionally inert (both env vars unset).
    // Returns false if partially/invalidly configured or if bind/listen failed.
    bool startIfConfigured(ll::io::Logger& logger);

    void stop(ll::io::Logger* logger);

    [[nodiscard]] bool     isRunning() const noexcept { return mRunning.load(std::memory_order_acquire); }
    [[nodiscard]] uint16_t boundPort() const noexcept { return mBoundPort.load(std::memory_order_acquire); }

private:
    void workerLoop();
    void handleClient(std::uintptr_t clientSocketHandle);
    std::string handleRequestLine(std::string const& line, bool& authenticated, bool& closeAfter);

    std::atomic<bool>                   mRunning{false};
    std::atomic<bool>                   mStopping{false};
    std::atomic<uint16_t>               mBoundPort{0};
    std::shared_ptr<std::atomic<bool>>  mDispatchActive;
    std::uintptr_t                      mListenSocket{~static_cast<std::uintptr_t>(0)};
    bool                                mWsaStarted{false};
    std::string                         mExpectedToken;
    std::thread                         mWorker;
};

} // namespace dynamicx::rehearsal

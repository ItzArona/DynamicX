#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

namespace ll::io {
class Logger;
}
namespace ll::event {
class ListenerBase;
}

namespace dynamicx::rehearsal {

struct ServerDispatchState;

class IpcServer final {
public:
    IpcServer() = default;
    ~IpcServer();

    IpcServer(IpcServer const&)            = delete;
    IpcServer& operator=(IpcServer const&) = delete;

    // Unconfigured instances are inert. Execution has a separate owned-copy gate.
    bool startIfConfigured(ll::io::Logger& logger);
    void stop(ll::io::Logger* logger);

    [[nodiscard]] bool isRunning() const noexcept { return mRunning.load(std::memory_order_acquire); }
    [[nodiscard]] uint16_t boundPort() const noexcept { return mBoundPort.load(std::memory_order_acquire); }

private:
    void workerLoop(std::uintptr_t listenSocket);
    void handleClient(std::uintptr_t clientSocket);
    std::string handleRequestLine(std::string const& line, bool& authenticated, bool& closeAfter);

    std::mutex                              mLifecycleMutex;
    std::atomic<bool>                       mRunning{false};
    std::atomic<bool>                       mStopping{false};
    std::atomic<uint16_t>                   mBoundPort{0};
    std::shared_ptr<ServerDispatchState>     mDispatch;
    std::shared_ptr<ll::event::ListenerBase> mTickListener;
    std::shared_ptr<ll::event::ListenerBase> mCommandListener;
    bool                                    mWsaStarted{false};
    std::string                             mExpectedToken;
    std::string                             mSessionId;
    bool                                    mExecutionEnabled{false};
    std::thread                             mWorker;
};

} // namespace dynamicx::rehearsal

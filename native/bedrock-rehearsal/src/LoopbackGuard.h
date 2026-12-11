#pragma once

#include <cstdint>

namespace ll::io {
class Logger;
}

namespace dynamicx::rehearsal {

struct LoopbackGuardStats {
    bool     enabled{false};
    bool     hookInstalled{false};
    uint64_t rewrittenCount{0};
    uint64_t blockedCount{0};
};

class LoopbackGuard final {
public:
    static bool installIfConfigured(ll::io::Logger& logger);
    static void uninstall(ll::io::Logger* logger);
    static LoopbackGuardStats stats() noexcept;
};

} // namespace dynamicx::rehearsal

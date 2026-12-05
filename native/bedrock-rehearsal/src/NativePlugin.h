#pragma once

#include <memory>

#include "ll/api/mod/NativeMod.h"

namespace dynamicx::rehearsal {

class NativePlugin final {
public:
    static NativePlugin& getInstance();

    bool load();
    bool enable();
    bool disable();
    bool unload();

private:
    NativePlugin() = default;
    std::weak_ptr<ll::mod::NativeMod> mSelf;
};

} // namespace dynamicx::rehearsal

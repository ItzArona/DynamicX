#include "NativePlugin.h"

#include "ll/api/mod/RegisterHelper.h"

namespace dynamicx::rehearsal {

NativePlugin& NativePlugin::getInstance() {
    static NativePlugin instance;
    return instance;
}

bool NativePlugin::load() {
    auto self = ll::mod::NativeMod::current();
    if (!self) {
        return false;
    }
    mSelf = self;
    self->getLogger().warn(
        "DynamicX rehearsal lifecycle skeleton only: no IPC, world observation, real execution or stepping."
    );
    self->getLogger().info(
        "Expected candidate: BDS 1.26.60.6; LeviLamina 26.60.13; runtime-data 26.60.6-server.20. "
        "The running engine version and ABI have not been verified."
    );
    return true;
}

bool NativePlugin::enable() {
    auto self = mSelf.lock();
    if (!self) {
        return false;
    }
    self->getLogger().info("Lifecycle skeleton enabled; all rehearsal capabilities remain disabled.");
    return true;
}

bool NativePlugin::disable() {
    auto self = mSelf.lock();
    if (!self) {
        return false;
    }
    self->getLogger().info("Lifecycle skeleton disabled; no simulation, threads or world state were controlled.");
    return true;
}

bool NativePlugin::unload() {
    if (auto self = mSelf.lock()) {
        self->getLogger().info("Lifecycle skeleton unloaded.");
    }
    mSelf.reset();
    return true;
}

} // namespace dynamicx::rehearsal

LL_REGISTER_MOD(dynamicx::rehearsal::NativePlugin, dynamicx::rehearsal::NativePlugin::getInstance());

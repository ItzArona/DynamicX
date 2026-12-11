#include "NativePlugin.h"

#include "ll/api/Versions.h"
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
    // The preloaded loader is not a candidate in LL's ordinary mod dependency graph.
    auto const loaderVersion = ll::getLoaderVersion();
    if (loaderVersion.major != 26 || loaderVersion.minor != 60 || loaderVersion.patch != 13
        || loaderVersion.preRelease.has_value()) {
        self->getLogger().error("Expected release LeviLamina 26.60.13; found {}.", loaderVersion.to_string());
        return false;
    }
    mSelf = self;
    self->getLogger().warn(
        "DynamicX rehearsal lifecycle skeleton only: no IPC, world observation, real execution or stepping."
    );
    self->getLogger().info("Running loader version accepted: LeviLamina {}.", loaderVersion.to_string());
    self->getLogger().info(
        "Expected candidate: BDS 1.26.60.6; runtime-data 26.60.6-server.20. "
        "Loader version check is not an artifact, BDS or full ABI verification."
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

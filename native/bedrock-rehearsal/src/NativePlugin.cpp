#include "NativePlugin.h"

#include "LoopbackGuard.h"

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
    self->getLogger().info("Running loader version accepted: LeviLamina {}.", loaderVersion.to_string());
    self->getLogger().info(
        "DynamicX rehearsal native plugin loaded (BDS 1.26.60.6 / runtime-data 26.60.6-server.20). "
        "Loopback guard and local IPC remain inert unless explicitly enabled via env vars; stepping is not implemented."
    );
    if (!LoopbackGuard::installIfConfigured(self->getLogger())) {
        return false;
    }
    return true;
}

bool NativePlugin::enable() {
    auto self = mSelf.lock();
    if (!self) {
        return false;
    }
    if (!mIpc.startIfConfigured(self->getLogger())) {
        return false;
    }
    if (mIpc.isRunning()) {
        self->getLogger().info(
            "DynamicX rehearsal plugin enabled (local IPC active on 127.0.0.1:{}; stepping=false).",
            mIpc.boundPort()
        );
    } else {
        self->getLogger().info("DynamicX rehearsal plugin enabled in inert mode (IPC env vars not set).");
    }
    return true;
}

bool NativePlugin::disable() {
    auto self = mSelf.lock();
    if (!self) {
        return false;
    }
    mIpc.stop(&self->getLogger());
    self->getLogger().info("DynamicX rehearsal plugin disabled.");
    return true;
}

bool NativePlugin::unload() {
    auto self = mSelf.lock();
    mIpc.stop(self ? &self->getLogger() : nullptr);
    LoopbackGuard::uninstall(self ? &self->getLogger() : nullptr);
    if (self) {
        self->getLogger().info("DynamicX rehearsal plugin unloaded.");
    }
    mSelf.reset();
    return true;
}

} // namespace dynamicx::rehearsal

LL_REGISTER_MOD(dynamicx::rehearsal::NativePlugin, dynamicx::rehearsal::NativePlugin::getInstance());

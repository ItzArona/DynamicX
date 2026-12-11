#include "LoopbackGuard.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <atomic>
#include <cstdlib>
#include <cstring>
#include <string>

#include "ll/api/io/Logger.h"
#include "ll/api/memory/Hook.h"

namespace dynamicx::rehearsal {

namespace {

using BindFn = int(WSAAPI*)(SOCKET, const sockaddr*, int);

std::atomic<bool>     gGuardEnabled{false};
std::atomic<bool>     gHookInstalled{false};
std::atomic<uint64_t> gRewrittenCount{0};
std::atomic<uint64_t> gBlockedCount{0};

ll::memory::FuncPtr gBindTarget{nullptr};
ll::memory::FuncPtr gBindOriginal{nullptr};

bool isEnvFlagEnabled(char const* name) {
    char   buf[16]{};
    DWORD  len = GetEnvironmentVariableA(name, buf, static_cast<DWORD>(sizeof(buf)));
    if (len == 0 || len >= sizeof(buf)) {
        return false;
    }
    return std::strcmp(buf, "1") == 0;
}

bool isIpv4Loopback(uint32_t hostOrderAddr) noexcept {
    return (hostOrderAddr & 0xFF000000u) == 0x7F000000u;
}

bool isIpv6MappedLoopback(IN6_ADDR const& addr) noexcept {
    if (!IN6_IS_ADDR_V4MAPPED(&addr)) {
        return false;
    }
    return addr.u.Byte[12] == 127;
}

int WSAAPI hookedBind(SOCKET s, const sockaddr* name, int namelen) {
    auto original = reinterpret_cast<BindFn>(gBindOriginal);
    if (!original) {
        WSASetLastError(WSASYSCALLFAILURE);
        return SOCKET_ERROR;
    }
    if (!gGuardEnabled.load(std::memory_order_acquire) || name == nullptr) {
        return original(s, name, namelen);
    }

    if (name->sa_family == AF_INET && namelen >= static_cast<int>(sizeof(sockaddr_in))) {
        auto const* in4      = reinterpret_cast<sockaddr_in const*>(name);
        uint32_t    hostAddr = ntohl(in4->sin_addr.s_addr);
        if (isIpv4Loopback(hostAddr)) {
            return original(s, name, namelen);
        }
        if (hostAddr == INADDR_ANY) {
            sockaddr_in rewritten = *in4;
            rewritten.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            gRewrittenCount.fetch_add(1, std::memory_order_relaxed);
            return original(s, reinterpret_cast<sockaddr const*>(&rewritten), namelen);
        }
        gBlockedCount.fetch_add(1, std::memory_order_relaxed);
        WSASetLastError(WSAEACCES);
        return SOCKET_ERROR;
    }

    if (name->sa_family == AF_INET6 && namelen >= static_cast<int>(sizeof(sockaddr_in6))) {
        auto const* in6 = reinterpret_cast<sockaddr_in6 const*>(name);
        if (IN6_IS_ADDR_LOOPBACK(&in6->sin6_addr) || isIpv6MappedLoopback(in6->sin6_addr)) {
            return original(s, name, namelen);
        }
        if (IN6_IS_ADDR_UNSPECIFIED(&in6->sin6_addr)) {
            sockaddr_in6 rewritten = *in6;
            rewritten.sin6_addr    = in6addr_loopback;
            gRewrittenCount.fetch_add(1, std::memory_order_relaxed);
            return original(s, reinterpret_cast<sockaddr const*>(&rewritten), namelen);
        }
        gBlockedCount.fetch_add(1, std::memory_order_relaxed);
        WSASetLastError(WSAEACCES);
        return SOCKET_ERROR;
    }

    return original(s, name, namelen);
}

} // namespace

bool LoopbackGuard::installIfConfigured(ll::io::Logger& logger) {
    if (!isEnvFlagEnabled("DYNAMICX_REHEARSAL_LOOPBACK_ONLY")) {
        return true;
    }
    if (gHookInstalled.load(std::memory_order_acquire)) {
        gGuardEnabled.store(true, std::memory_order_release);
        return true;
    }

    HMODULE ws2 = GetModuleHandleW(L"ws2_32.dll");
    if (!ws2) {
        ws2 = LoadLibraryW(L"ws2_32.dll");
    }
    if (!ws2) {
        logger.error("DynamicX loopback guard failed: unable to locate ws2_32.dll.");
        return false;
    }

    FARPROC proc = GetProcAddress(ws2, "bind");
    if (!proc) {
        logger.error("DynamicX loopback guard failed: unable to resolve ws2_32!bind.");
        return false;
    }

    gBindTarget   = reinterpret_cast<ll::memory::FuncPtr>(proc);
    gBindOriginal = nullptr;
    gRewrittenCount.store(0, std::memory_order_relaxed);
    gBlockedCount.store(0, std::memory_order_relaxed);
    gGuardEnabled.store(true, std::memory_order_release);

    int rc = ll::memory::hook(
        gBindTarget,
        reinterpret_cast<ll::memory::FuncPtr>(&hookedBind),
        &gBindOriginal,
        ll::memory::HookPriority::High,
        true
    );
    if (rc != 0 || gBindOriginal == nullptr) {
        gGuardEnabled.store(false, std::memory_order_release);
        gBindTarget   = nullptr;
        gBindOriginal = nullptr;
        logger.error("DynamicX loopback guard failed: ll::memory::hook(ws2_32!bind) returned {}.", rc);
        return false;
    }

    gHookInstalled.store(true, std::memory_order_release);
    logger.info(
        "DynamicX loopback guard active (DYNAMICX_REHEARSAL_LOOPBACK_ONLY=1): "
        "wildcard ws2_32!bind rewritten to loopback; non-loopback binds blocked."
    );
    return true;
}

void LoopbackGuard::uninstall(ll::io::Logger* logger) {
    gGuardEnabled.store(false, std::memory_order_release);
    if (gHookInstalled.exchange(false, std::memory_order_acq_rel)) {
        bool ok = false;
        if (gBindTarget != nullptr) {
            ok = ll::memory::unhook(
                gBindTarget,
                reinterpret_cast<ll::memory::FuncPtr>(&hookedBind),
                true
            );
        }
        gBindTarget   = nullptr;
        gBindOriginal = nullptr;
        if (logger) {
            logger->info(
                "DynamicX loopback guard uninstalled (unhook={}, rewritten={}, blocked={}).",
                ok,
                gRewrittenCount.load(std::memory_order_relaxed),
                gBlockedCount.load(std::memory_order_relaxed)
            );
        }
    }
}

LoopbackGuardStats LoopbackGuard::stats() noexcept {
    return LoopbackGuardStats{
        .enabled        = gGuardEnabled.load(std::memory_order_acquire),
        .hookInstalled  = gHookInstalled.load(std::memory_order_acquire),
        .rewrittenCount = gRewrittenCount.load(std::memory_order_relaxed),
        .blockedCount   = gBlockedCount.load(std::memory_order_relaxed),
    };
}

} // namespace dynamicx::rehearsal

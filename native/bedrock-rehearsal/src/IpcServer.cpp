#include "IpcServer.h"

#include "LoopbackGuard.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <algorithm>
#include <charconv>
#include <chrono>
#include <future>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include <rapidjson/document.h>
#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

#include "ll/api/Versions.h"
#include "ll/api/io/Logger.h"
#include "ll/api/service/Bedrock.h"
#include "ll/api/thread/ServerThreadExecutor.h"
#include "mc/deps/nbt/CompoundTag.h"
#include "mc/deps/nbt/CompoundTagVariant.h"
#include "mc/world/level/BlockPos.h"
#include "mc/world/level/BlockSource.h"
#include "mc/world/level/Level.h"
#include "mc/world/level/Tick.h"
#include "mc/world/level/block/Block.h"
#include "mc/world/level/dimension/Dimension.h"

namespace dynamicx::rehearsal {

namespace {

constexpr size_t   kMaxLineBytes        = 64 * 1024;
constexpr size_t   kMinTokenLength      = 16;
constexpr size_t   kMaxTokenLength      = 256;
constexpr int      kSocketTimeoutMs     = 5000;
constexpr int      kPollIntervalMs      = 50;
constexpr int      kServerDispatchMs    = 5000;
constexpr int32_t  kMinCoord            = -30000000;
constexpr int32_t  kMaxCoord            = 30000000;
constexpr int32_t  kMinY                = -64;
constexpr int32_t  kMaxY                = 320;
constexpr char const* kPluginName       = "DynamicXBedrockRehearsal";
constexpr char const* kPluginVersion    = "0.1.0";
constexpr char const* kExpectedBdsVer   = "1.26.60.6";

std::optional<std::string> getEnvString(char const* name) {
    DWORD needed = GetEnvironmentVariableA(name, nullptr, 0);
    if (needed == 0) {
        return std::nullopt;
    }
    if (needed > 1024) {
        return std::nullopt;
    }
    std::string value(needed - 1, '\0');
    DWORD       written = GetEnvironmentVariableA(name, value.data(), needed);
    if (written == 0) {
        return std::nullopt;
    }
    value.resize(written);
    return value;
}

bool constantTimeEquals(std::string_view a, std::string_view b) noexcept {
    size_t const maxLen = (std::max)(a.size(), b.size());
    size_t       diff   = a.size() ^ b.size();
    for (size_t i = 0; i < maxLen; ++i) {
        unsigned char const ca = i < a.size() ? static_cast<unsigned char>(a[i]) : 0u;
        unsigned char const cb = i < b.size() ? static_cast<unsigned char>(b[i]) : 0u;
        diff |= static_cast<size_t>(ca ^ cb);
    }
    return diff == 0;
}

std::string serializeDoc(rapidjson::Document const& doc) {
    rapidjson::StringBuffer                    buf;
    rapidjson::Writer<rapidjson::StringBuffer> writer(buf);
    doc.Accept(writer);
    std::string out(buf.GetString(), buf.GetSize());
    out.push_back('\n');
    return out;
}

void attachRequestId(rapidjson::Document& resp, rapidjson::Value const* reqId) {
    auto& alloc = resp.GetAllocator();
    if (reqId != nullptr) {
        rapidjson::Value idCopy(*reqId, alloc);
        resp.AddMember("id", idCopy, alloc);
    } else {
        resp.AddMember("id", rapidjson::Value(rapidjson::kNullType), alloc);
    }
}

std::string makeErrorResponse(rapidjson::Value const* reqId, char const* code, std::string_view message) {
    rapidjson::Document doc;
    doc.SetObject();
    auto& alloc = doc.GetAllocator();
    attachRequestId(doc, reqId);
    doc.AddMember("ok", false, alloc);
    rapidjson::Value err(rapidjson::kObjectType);
    err.AddMember("code", rapidjson::Value(code, alloc), alloc);
    err.AddMember(
        "message",
        rapidjson::Value(message.data(), static_cast<rapidjson::SizeType>(message.size()), alloc),
        alloc
    );
    doc.AddMember("error", err, alloc);
    return serializeDoc(doc);
}

bool sendAll(SOCKET sock, std::string_view data) {
    size_t total = 0;
    while (total < data.size()) {
        int const sent = ::send(
            sock,
            data.data() + total,
            static_cast<int>(data.size() - total),
            0
        );
        if (sent <= 0) {
            return false;
        }
        total += static_cast<size_t>(sent);
    }
    return true;
}

struct BlockStateEntry {
    std::string                                        key;
    std::variant<int64_t, double, std::string>         value;
};

struct BlockObservation {
    bool                         ok{false};
    std::string                  errorCode;
    std::string                  errorMessage;
    int32_t                      dimension{0};
    int32_t                      x{0};
    int32_t                      y{0};
    int32_t                      z{0};
    uint64_t                     tick{0};
    std::string                  typeName;
    bool                         isAir{false};
    uint16_t                     data{0};
    uint32_t                     networkId{0};
    std::vector<BlockStateEntry> states;
};

struct SpawnObservation {
    bool        ok{false};
    std::string errorCode;
    std::string errorMessage;
    int32_t     dimension{0};
    int32_t     x{0};
    int32_t     y{0};
    int32_t     z{0};
    uint64_t    tick{0};
};

BlockObservation readBlockOnServerThread(int32_t dimension, int32_t x, int32_t y, int32_t z) {
    BlockObservation out;
    out.dimension = dimension;
    out.x         = x;
    out.y         = y;
    out.z         = z;

    auto level = ll::service::getLevel();
    if (!level) {
        out.errorCode    = "LEVEL_UNAVAILABLE";
        out.errorMessage = "Bedrock Level service is not available.";
        return out;
    }

    out.tick = level->getCurrentTick().tickID;

    auto dimRef = level->getDimension(dimension);
    auto dim    = dimRef.lock();
    if (!dim) {
        out.errorCode    = "DIMENSION_UNAVAILABLE";
        out.errorMessage = "Requested dimension is not loaded or does not exist.";
        return out;
    }

    BlockSource& region = dim->getBlockSourceFromMainChunkSource();
    BlockPos     pos{x, y, z};
    if (region.getChunkAt(pos) == nullptr) {
        out.errorCode    = "CHUNK_UNLOADED";
        out.errorMessage = "Target chunk is not currently loaded in memory.";
        return out;
    }

    Block const& block = region.getBlock(pos);
    out.typeName       = block.getTypeName();
    out.isAir          = block.isAir();
    out.data           = block.getData();
    out.networkId      = block.mNetworkId;

    CompoundTag const& ser = *block.mSerializationId;
    if (auto it = ser.mTags.find("states"); it != ser.mTags.end()) {
        if (auto const* statesTag = std::get_if<CompoundTag>(&it->second.mTagStorage)) {
            for (auto const& [k, v] : statesTag->mTags) {
                if (auto const* bt = std::get_if<ByteTag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, static_cast<int64_t>(bt->data)});
                } else if (auto const* st = std::get_if<ShortTag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, static_cast<int64_t>(st->data)});
                } else if (auto const* itag = std::get_if<IntTag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, static_cast<int64_t>(itag->data)});
                } else if (auto const* i64 = std::get_if<Int64Tag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, static_cast<int64_t>(i64->data)});
                } else if (auto const* ft = std::get_if<FloatTag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, static_cast<double>(ft->data)});
                } else if (auto const* dt = std::get_if<DoubleTag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, dt->data});
                } else if (auto const* str = std::get_if<StringTag>(&v.mTagStorage)) {
                    out.states.push_back(BlockStateEntry{k, static_cast<std::string const&>(*str)});
                }
            }
        }
    }

    out.ok = true;
    return out;
}

SpawnObservation readSpawnOnServerThread() {
    SpawnObservation out;
    auto             level = ll::service::getLevel();
    if (!level) {
        out.errorCode    = "LEVEL_UNAVAILABLE";
        out.errorMessage = "Bedrock Level service is not available.";
        return out;
    }
    out.tick             = level->getCurrentTick().tickID;
    BlockPos const spawn = level->getDefaultSpawn();
    out.dimension        = 0;
    out.x                = spawn.x;
    out.y                = spawn.y;
    out.z                = spawn.z;
    out.ok               = true;
    return out;
}

template <typename T, typename Fn>
std::optional<T> dispatchToServerThread(
    std::shared_ptr<std::atomic<bool>> const& active,
    std::atomic<bool> const&                  stopping,
    Fn&&                                      fn
) {
    if (!active || !active->load(std::memory_order_acquire) || stopping.load(std::memory_order_acquire)) {
        return std::nullopt;
    }
    auto promise = std::make_shared<std::promise<T>>();
    auto future  = promise->get_future();
    ll::thread::ServerThreadExecutor::getDefault().execute(
        [active, promise, task = std::forward<Fn>(fn)]() mutable {
            if (!active->load(std::memory_order_acquire)) {
                T cancelled{};
                cancelled.ok           = false;
                cancelled.errorCode    = "IPC_STOPPING";
                cancelled.errorMessage = "IPC server is shutting down.";
                promise->set_value(std::move(cancelled));
                return;
            }
            try {
                promise->set_value(task());
            } catch (std::exception const& ex) {
                T failed{};
                failed.ok           = false;
                failed.errorCode    = "SERVER_THREAD_EXCEPTION";
                failed.errorMessage = ex.what();
                promise->set_value(std::move(failed));
            } catch (...) {
                T failed{};
                failed.ok           = false;
                failed.errorCode    = "SERVER_THREAD_EXCEPTION";
                failed.errorMessage = "Unknown exception on Bedrock server thread.";
                promise->set_value(std::move(failed));
            }
        }
    );

    auto const deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(kServerDispatchMs);
    while (std::chrono::steady_clock::now() < deadline) {
        if (stopping.load(std::memory_order_acquire)) {
            return std::nullopt;
        }
        if (future.wait_for(std::chrono::milliseconds(kPollIntervalMs)) == std::future_status::ready) {
            return future.get();
        }
    }
    return std::nullopt;
}

} // namespace

IpcServer::~IpcServer() {
    stop(nullptr);
}

bool IpcServer::startIfConfigured(ll::io::Logger& logger) {
    if (mRunning.load(std::memory_order_acquire)) {
        return true;
    }

    auto portEnv  = getEnvString("DYNAMICX_REHEARSAL_IPC_PORT");
    auto tokenEnv = getEnvString("DYNAMICX_REHEARSAL_IPC_TOKEN");

    bool const hasPort  = portEnv.has_value() && !portEnv->empty();
    bool const hasToken = tokenEnv.has_value() && !tokenEnv->empty();
    if (!hasPort && !hasToken) {
        return true; // Intentionally inert when unconfigured.
    }
    if (!hasPort || !hasToken) {
        logger.error(
            "DynamicX IPC misconfigured: both DYNAMICX_REHEARSAL_IPC_PORT and "
            "DYNAMICX_REHEARSAL_IPC_TOKEN must be set together. IPC remains disabled."
        );
        return false;
    }

    if (tokenEnv->size() < kMinTokenLength || tokenEnv->size() > kMaxTokenLength) {
        logger.error(
            "DynamicX IPC misconfigured: DYNAMICX_REHEARSAL_IPC_TOKEN length must be between {} and {} bytes.",
            kMinTokenLength,
            kMaxTokenLength
        );
        return false;
    }

    uint32_t    parsedPort = 0;
    char const* begin      = portEnv->data();
    char const* end        = portEnv->data() + portEnv->size();
    auto [ptr, ec]         = std::from_chars(begin, end, parsedPort);
    if (ec != std::errc{} || ptr != end || parsedPort > 65535u) {
        logger.error("DynamicX IPC misconfigured: invalid DYNAMICX_REHEARSAL_IPC_PORT '{}'.", *portEnv);
        return false;
    }

    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        logger.error("DynamicX IPC failed: WSAStartup failed.");
        return false;
    }
    mWsaStarted = true;

    SOCKET listenSock = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listenSock == INVALID_SOCKET) {
        logger.error("DynamicX IPC failed: socket() error {}.", WSAGetLastError());
        WSACleanup();
        mWsaStarted = false;
        return false;
    }

    int exclusive = 1;
    ::setsockopt(listenSock, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<char const*>(&exclusive), sizeof(exclusive));

    sockaddr_in addr{};
    addr.sin_family      = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port        = htons(static_cast<uint16_t>(parsedPort));

    if (::bind(listenSock, reinterpret_cast<sockaddr const*>(&addr), sizeof(addr)) == SOCKET_ERROR) {
        logger.error("DynamicX IPC failed: bind(127.0.0.1:{}) error {}.", parsedPort, WSAGetLastError());
        ::closesocket(listenSock);
        WSACleanup();
        mWsaStarted = false;
        return false;
    }

    if (::listen(listenSock, 4) == SOCKET_ERROR) {
        logger.error("DynamicX IPC failed: listen() error {}.", WSAGetLastError());
        ::closesocket(listenSock);
        WSACleanup();
        mWsaStarted = false;
        return false;
    }

    sockaddr_in actual{};
    int         actualLen = sizeof(actual);
    if (::getsockname(listenSock, reinterpret_cast<sockaddr*>(&actual), &actualLen) != 0) {
        logger.error("DynamicX IPC failed: getsockname() error {}.", WSAGetLastError());
        ::closesocket(listenSock);
        WSACleanup();
        mWsaStarted = false;
        return false;
    }

    mListenSocket   = static_cast<std::uintptr_t>(listenSock);
    mExpectedToken  = std::move(*tokenEnv);
    mBoundPort.store(ntohs(actual.sin_port), std::memory_order_release);
    mStopping.store(false, std::memory_order_release);
    mDispatchActive = std::make_shared<std::atomic<bool>>(true);
    mRunning.store(true, std::memory_order_release);

    mWorker = std::thread([this]() { workerLoop(); });

    logger.info(
        "DynamicX IPC server listening on 127.0.0.1:{} (loopback-only, token-authenticated).",
        mBoundPort.load(std::memory_order_acquire)
    );
    return true;
}

void IpcServer::stop(ll::io::Logger* logger) {
    bool const wasRunning = mRunning.exchange(false, std::memory_order_acq_rel);
    mStopping.store(true, std::memory_order_release);
    if (mDispatchActive) {
        mDispatchActive->store(false, std::memory_order_release);
    }

    if (mListenSocket != static_cast<std::uintptr_t>(INVALID_SOCKET)) {
        SOCKET sock   = static_cast<SOCKET>(mListenSocket);
        mListenSocket = static_cast<std::uintptr_t>(INVALID_SOCKET);
        ::closesocket(sock);
    }

    if (mWorker.joinable()) {
        mWorker.join();
    }

    mExpectedToken.assign(mExpectedToken.size(), '\0');
    mExpectedToken.clear();
    mBoundPort.store(0, std::memory_order_release);
    mDispatchActive.reset();

    if (mWsaStarted) {
        WSACleanup();
        mWsaStarted = false;
    }

    if (wasRunning && logger) {
        logger->info("DynamicX IPC server stopped cleanly.");
    }
}

void IpcServer::workerLoop() {
    while (!mStopping.load(std::memory_order_acquire)) {
        SOCKET const listenSock = static_cast<SOCKET>(mListenSocket);
        if (listenSock == INVALID_SOCKET) {
            break;
        }

        fd_set readSet{};
        FD_ZERO(&readSet);
        FD_SET(listenSock, &readSet);

        timeval tv{};
        tv.tv_sec  = 0;
        tv.tv_usec = kPollIntervalMs * 1000;

        int const ready = ::select(0, &readSet, nullptr, nullptr, &tv);
        if (ready <= 0) {
            continue;
        }
        if (mStopping.load(std::memory_order_acquire)) {
            break;
        }

        sockaddr_in peer{};
        int         peerLen = sizeof(peer);
        SOCKET      client  = ::accept(listenSock, reinterpret_cast<sockaddr*>(&peer), &peerLen);
        if (client == INVALID_SOCKET) {
            continue;
        }

        // Defense-in-depth: verify peer is strictly loopback.
        uint32_t const peerAddr = ntohl(peer.sin_addr.s_addr);
        if ((peerAddr & 0xFF000000u) != 0x7F000000u) {
            ::closesocket(client);
            continue;
        }

        handleClient(static_cast<std::uintptr_t>(client));
        ::closesocket(client);
    }
}

void IpcServer::handleClient(std::uintptr_t clientSocketHandle) {
    SOCKET const sock = static_cast<SOCKET>(clientSocketHandle);
    DWORD const  timeout = static_cast<DWORD>(kSocketTimeoutMs);
    ::setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<char const*>(&timeout), sizeof(timeout));
    ::setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<char const*>(&timeout), sizeof(timeout));

    bool        authenticated = false;
    std::string buffer;
    buffer.reserve(4096);
    char chunk[2048];

    while (!mStopping.load(std::memory_order_acquire)) {
        fd_set readSet{};
        FD_ZERO(&readSet);
        FD_SET(sock, &readSet);

        timeval tv{};
        tv.tv_sec  = 0;
        tv.tv_usec = kPollIntervalMs * 1000;

        int const ready = ::select(0, &readSet, nullptr, nullptr, &tv);
        if (ready < 0) {
            break;
        }
        if (ready == 0) {
            continue;
        }

        int const received = ::recv(sock, chunk, sizeof(chunk), 0);
        if (received <= 0) {
            break;
        }

        if (buffer.size() + static_cast<size_t>(received) > kMaxLineBytes) {
            auto resp = makeErrorResponse(nullptr, "FRAME_TOO_LARGE", "IPC request line exceeds 64 KiB limit.");
            sendAll(sock, resp);
            break;
        }
        buffer.append(chunk, static_cast<size_t>(received));

        size_t nlPos = std::string::npos;
        bool   closeNow = false;
        while ((nlPos = buffer.find('\n')) != std::string::npos) {
            std::string line = buffer.substr(0, nlPos);
            buffer.erase(0, nlPos + 1);
            if (!line.empty() && line.back() == '\r') {
                line.pop_back();
            }
            if (line.empty()) {
                continue;
            }
            std::string response = handleRequestLine(line, authenticated, closeNow);
            if (!sendAll(sock, response)) {
                closeNow = true;
                break;
            }
            if (closeNow) {
                break;
            }
        }
        if (closeNow) {
            break;
        }
    }
}

std::string IpcServer::handleRequestLine(std::string const& line, bool& authenticated, bool& closeAfter) {
    rapidjson::Document req;
    req.Parse(line.c_str(), line.size());
    if (req.HasParseError() || !req.IsObject()) {
        closeAfter = !authenticated;
        return makeErrorResponse(nullptr, "INVALID_JSON", "Request must be a valid JSON object.");
    }

    rapidjson::Value const* reqId = req.HasMember("id") ? &req["id"] : nullptr;
    if (!req.HasMember("op") || !req["op"].IsString()) {
        closeAfter = !authenticated;
        return makeErrorResponse(reqId, "INVALID_REQUEST", "Request must include a string 'op' field.");
    }

    std::string_view const op(req["op"].GetString(), req["op"].GetStringLength());

    if (op == "handshake") {
        if (!req.HasMember("token") || !req["token"].IsString()) {
            closeAfter = true;
            return makeErrorResponse(reqId, "UNAUTHORIZED", "Missing IPC authentication token.");
        }
        std::string_view const token(req["token"].GetString(), req["token"].GetStringLength());
        if (!constantTimeEquals(token, mExpectedToken)) {
            closeAfter = true;
            return makeErrorResponse(reqId, "UNAUTHORIZED", "Invalid IPC authentication token.");
        }
        authenticated = true;

        auto const gameVer   = ll::getGameVersion().to_string();
        auto const loaderVer = ll::getLoaderVersion().to_string();
        auto const guard     = LoopbackGuard::stats();

        rapidjson::Document doc;
        doc.SetObject();
        auto& alloc = doc.GetAllocator();
        attachRequestId(doc, reqId);
        doc.AddMember("ok", true, alloc);

        rapidjson::Value result(rapidjson::kObjectType);
        result.AddMember("protocolVersion", 1, alloc);
        result.AddMember("pluginName", rapidjson::Value(kPluginName, alloc), alloc);
        result.AddMember("pluginVersion", rapidjson::Value(kPluginVersion, alloc), alloc);
        result.AddMember("bdsVersion", rapidjson::Value(kExpectedBdsVer, alloc), alloc);
        result.AddMember("gameVersion", rapidjson::Value(gameVer.c_str(), static_cast<rapidjson::SizeType>(gameVer.size()), alloc), alloc);
        result.AddMember("loaderVersion", rapidjson::Value(loaderVer.c_str(), static_cast<rapidjson::SizeType>(loaderVer.size()), alloc), alloc);
        result.AddMember("networkProtocolVersion", ll::getNetworkProtocolVersion(), alloc);

        rapidjson::Value caps(rapidjson::kObjectType);
        caps.AddMember("ipc", true, alloc);
        caps.AddMember("handshake", true, alloc);
        caps.AddMember("blockObservation", true, alloc);
        caps.AddMember("loopbackGuard", guard.hookInstalled && guard.enabled, alloc);
        caps.AddMember("stepping", false, alloc);
        result.AddMember("capabilities", caps, alloc);

        rapidjson::Value guardObj(rapidjson::kObjectType);
        guardObj.AddMember("enabled", guard.enabled, alloc);
        guardObj.AddMember("hookInstalled", guard.hookInstalled, alloc);
        guardObj.AddMember("rewrittenCount", guard.rewrittenCount, alloc);
        guardObj.AddMember("blockedCount", guard.blockedCount, alloc);
        result.AddMember("loopbackGuard", guardObj, alloc);

        doc.AddMember("result", result, alloc);
        return serializeDoc(doc);
    }

    if (!authenticated) {
        closeAfter = true;
        return makeErrorResponse(reqId, "UNAUTHORIZED", "Authenticate with 'handshake' before invoking operations.");
    }

    if (op == "ping") {
        rapidjson::Document doc;
        doc.SetObject();
        auto& alloc = doc.GetAllocator();
        attachRequestId(doc, reqId);
        doc.AddMember("ok", true, alloc);
        rapidjson::Value result(rapidjson::kObjectType);
        result.AddMember("pong", true, alloc);
        doc.AddMember("result", result, alloc);
        return serializeDoc(doc);
    }

    if (op == "get_spawn") {
        auto obs = dispatchToServerThread<SpawnObservation>(mDispatchActive, mStopping, []() {
            return readSpawnOnServerThread();
        });
        if (!obs.has_value()) {
            return makeErrorResponse(reqId, "SERVER_THREAD_TIMEOUT", "Timed out waiting for Bedrock server thread.");
        }
        if (!obs->ok) {
            return makeErrorResponse(reqId, obs->errorCode.c_str(), obs->errorMessage);
        }
        rapidjson::Document doc;
        doc.SetObject();
        auto& alloc = doc.GetAllocator();
        attachRequestId(doc, reqId);
        doc.AddMember("ok", true, alloc);
        rapidjson::Value result(rapidjson::kObjectType);
        result.AddMember("dimension", obs->dimension, alloc);
        result.AddMember("x", obs->x, alloc);
        result.AddMember("y", obs->y, alloc);
        result.AddMember("z", obs->z, alloc);
        result.AddMember("tick", obs->tick, alloc);
        doc.AddMember("result", result, alloc);
        return serializeDoc(doc);
    }

    if (op == "get_block") {
        if (!req.HasMember("dimension") || !req["dimension"].IsInt() || !req.HasMember("x") || !req["x"].IsInt()
            || !req.HasMember("y") || !req["y"].IsInt() || !req.HasMember("z") || !req["z"].IsInt()) {
            return makeErrorResponse(
                reqId,
                "INVALID_PARAMS",
                "'get_block' requires integer 'dimension', 'x', 'y', and 'z' fields."
            );
        }
        int32_t const dimension = req["dimension"].GetInt();
        int32_t const x         = req["x"].GetInt();
        int32_t const y         = req["y"].GetInt();
        int32_t const z         = req["z"].GetInt();

        if (dimension < 0 || dimension > 2 || x < kMinCoord || x > kMaxCoord || z < kMinCoord || z > kMaxCoord
            || y < kMinY || y > kMaxY) {
            return makeErrorResponse(reqId, "OUT_OF_RANGE", "Requested dimension or coordinates are out of bounds.");
        }

        auto obs = dispatchToServerThread<BlockObservation>(mDispatchActive, mStopping, [dimension, x, y, z]() {
            return readBlockOnServerThread(dimension, x, y, z);
        });
        if (!obs.has_value()) {
            return makeErrorResponse(reqId, "SERVER_THREAD_TIMEOUT", "Timed out waiting for Bedrock server thread.");
        }
        if (!obs->ok) {
            return makeErrorResponse(reqId, obs->errorCode.c_str(), obs->errorMessage);
        }

        rapidjson::Document doc;
        doc.SetObject();
        auto& alloc = doc.GetAllocator();
        attachRequestId(doc, reqId);
        doc.AddMember("ok", true, alloc);

        rapidjson::Value result(rapidjson::kObjectType);
        result.AddMember("dimension", obs->dimension, alloc);
        result.AddMember("x", obs->x, alloc);
        result.AddMember("y", obs->y, alloc);
        result.AddMember("z", obs->z, alloc);
        result.AddMember("tick", obs->tick, alloc);
        result.AddMember(
            "typeName",
            rapidjson::Value(obs->typeName.c_str(), static_cast<rapidjson::SizeType>(obs->typeName.size()), alloc),
            alloc
        );
        result.AddMember("isAir", obs->isAir, alloc);
        result.AddMember("data", static_cast<uint32_t>(obs->data), alloc);
        result.AddMember("networkId", obs->networkId, alloc);

        rapidjson::Value statesObj(rapidjson::kObjectType);
        for (auto const& entry : obs->states) {
            rapidjson::Value keyVal(entry.key.c_str(), static_cast<rapidjson::SizeType>(entry.key.size()), alloc);
            if (auto const* iv = std::get_if<int64_t>(&entry.value)) {
                statesObj.AddMember(keyVal, *iv, alloc);
            } else if (auto const* dv = std::get_if<double>(&entry.value)) {
                statesObj.AddMember(keyVal, *dv, alloc);
            } else if (auto const* sv = std::get_if<std::string>(&entry.value)) {
                statesObj.AddMember(
                    keyVal,
                    rapidjson::Value(sv->c_str(), static_cast<rapidjson::SizeType>(sv->size()), alloc),
                    alloc
                );
            }
        }
        result.AddMember("states", statesObj, alloc);
        doc.AddMember("result", result, alloc);
        return serializeDoc(doc);
    }

    return makeErrorResponse(reqId, "UNKNOWN_OP", "Unsupported IPC operation.");
}

} // namespace dynamicx::rehearsal

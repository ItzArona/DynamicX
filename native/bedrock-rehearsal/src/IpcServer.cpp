#include "IpcServer.h"
#include "LoopbackGuard.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <tlhelp32.h>

#include <algorithm>
#include <charconv>
#include <chrono>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <optional>
#include <set>
#include <string_view>
#include <utility>
#include <vector>

#include <rapidjson/document.h>
#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

#include "ll/api/Versions.h"
#include "ll/api/command/CommandRegistrar.h"
#include "ll/api/event/EventBus.h"
#include "ll/api/event/command/ExecuteCommandEvent.h"
#include "ll/api/event/world/ServerLevelTickEvent.h"
#include "ll/api/io/Logger.h"
#include "ll/api/service/Bedrock.h"
#include "mc/deps/nbt/CompoundTag.h"
#include "mc/deps/nbt/CompoundTagVariant.h"
#include "mc/server/commands/CommandOrigin.h"
#include "mc/world/level/BlockPos.h"
#include "mc/world/level/BlockSource.h"
#include "mc/world/level/Level.h"
#include "mc/world/level/Tick.h"
#include "mc/world/level/block/Block.h"
#include "mc/world/level/dimension/Dimension.h"

namespace dynamicx::rehearsal {
namespace {

using Clock = std::chrono::steady_clock;
using Allocator = rapidjson::Document::AllocatorType;
constexpr size_t kMaxLineBytes = 64 * 1024;
constexpr size_t kMaxResponseBytes = 4 * 1024 * 1024;
constexpr size_t kMaxClients = 8;
constexpr size_t kMaxQueuedRequests = 32;
constexpr size_t kMaxCommands = 256;
constexpr size_t kMaxPoints = 64;
constexpr uint32_t kMaxTicks = 1200;
constexpr uint64_t kMaxSafeInteger = (uint64_t{1} << 53) - 1;
constexpr int kPollMs = 25;
constexpr int kDispatchMs = 5000;
constexpr char const* kPluginName = "DynamicXBedrockRehearsal";
int gModuleAddress;

std::optional<std::string> getEnvString(char const* name) {
    DWORD const needed = GetEnvironmentVariableA(name, nullptr, 0);
    if (needed == 0 || needed > 32768) return std::nullopt;
    std::string value(needed, '\0');
    DWORD const written = GetEnvironmentVariableA(name, value.data(), needed);
    if (written == 0 || written >= needed) return std::nullopt;
    value.resize(written);
    return value;
}

bool constantTimeEquals(std::string_view a, std::string_view b) noexcept {
    size_t diff = a.size() ^ b.size();
    for (size_t i = 0; i < (std::max)(a.size(), b.size()); ++i) {
        diff |= static_cast<size_t>((i < a.size() ? static_cast<unsigned char>(a[i]) : 0u)
            ^ (i < b.size() ? static_cast<unsigned char>(b[i]) : 0u));
    }
    return diff == 0;
}

rapidjson::Value text(std::string_view value, Allocator& alloc) {
    return rapidjson::Value(value.data(), static_cast<rapidjson::SizeType>(value.size()), alloc);
}

std::string serialize(rapidjson::Document const& doc) {
    rapidjson::StringBuffer buffer;
    rapidjson::Writer<rapidjson::StringBuffer> writer(buffer);
    doc.Accept(writer);
    std::string out(buffer.GetString(), buffer.GetSize());
    out.push_back('\n');
    return out;
}

void attachId(rapidjson::Document& doc, rapidjson::Value const* id) {
    auto& alloc = doc.GetAllocator();
    rapidjson::Value copy;
    if (id) copy.CopyFrom(*id, alloc);
    doc.AddMember("id", copy, alloc);
}

std::string errorResponse(rapidjson::Value const* id, char const* code, std::string_view message) {
    rapidjson::Document doc(rapidjson::kObjectType);
    auto& alloc = doc.GetAllocator();
    attachId(doc, id);
    doc.AddMember("ok", false, alloc);
    rapidjson::Value error(rapidjson::kObjectType);
    error.AddMember("code", text(code, alloc), alloc);
    error.AddMember("message", text(message, alloc), alloc);
    doc.AddMember("error", error, alloc);
    return serialize(doc);
}

std::string successResponse(rapidjson::Value const* id, rapidjson::Value result, Allocator& source) {
    (void)source;
    rapidjson::Document doc(rapidjson::kObjectType);
    auto& alloc = doc.GetAllocator();
    attachId(doc, id);
    doc.AddMember("ok", true, alloc);
    rapidjson::Value copy(result, alloc);
    doc.AddMember("result", copy, alloc);
    auto out = serialize(doc);
    if (out.size() > kMaxResponseBytes) return errorResponse(id, "RESULT_TOO_LARGE", "Result exceeds the 4 MiB response limit.");
    return out;
}

bool parseRequest(std::string const& line, rapidjson::Document& req) {
    req.Parse<rapidjson::kParseIterativeFlag | rapidjson::kParseValidateEncodingFlag>(line.data(), line.size());
    if (req.HasParseError() || !req.IsObject() || req.MemberCount() > 16) return false;
    std::set<std::string_view> keys;
    for (auto it = req.MemberBegin(); it != req.MemberEnd(); ++it) {
        if (!keys.emplace(it->name.GetString(), it->name.GetStringLength()).second) return false;
    }
    if (req.HasMember("id")) {
        auto const& id = req["id"];
        if (!(id.IsNull() || id.IsInt64() || id.IsUint64() || (id.IsString() && id.GetStringLength() <= 128))) return false;
    }
    return req.HasMember("op") && req["op"].IsString() && req["op"].GetStringLength() <= 32;
}

struct Point {
    int32_t dimension{0}, x{0}, y{0}, z{0};
};

bool parsePoint(rapidjson::Value const& req, Point& point) {
    if (!req.IsObject()) return false;
    for (auto key : {"dimension", "x", "y", "z"}) if (!req.HasMember(key) || !req[key].IsInt()) return false;
    point = {req["dimension"].GetInt(), req["x"].GetInt(), req["y"].GetInt(), req["z"].GetInt()};
    return point.dimension >= 0 && point.dimension <= 2 && point.x >= -30000000 && point.x <= 30000000
        && point.z >= -30000000 && point.z <= 30000000 && point.y >= -64 && point.y <= 320;
}

rapidjson::Value readBlock(Level& level, Point const& point, Allocator& alloc) {
    rapidjson::Value out(rapidjson::kObjectType);
    out.AddMember("dimension", point.dimension, alloc);
    out.AddMember("x", point.x, alloc);
    out.AddMember("y", point.y, alloc);
    out.AddMember("z", point.z, alloc);
    out.AddMember("tick", level.getCurrentTick().tickID, alloc);
    auto dim = level.getDimension(point.dimension).lock();
    char const* failure = nullptr;
    if (!dim) failure = "DIMENSION_UNAVAILABLE";
    BlockPos pos{point.x, point.y, point.z};
    if (!failure && !dim->getBlockSourceFromMainChunkSource().getChunkAt(pos)) failure = "CHUNK_UNLOADED";
    if (failure) {
        out.AddMember("ok", false, alloc);
        out.AddMember("errorCode", text(failure, alloc), alloc);
        return out;
    }
    auto const& block = dim->getBlockSourceFromMainChunkSource().getBlock(pos);
    out.AddMember("ok", true, alloc);
    out.AddMember("typeName", text(block.getTypeName(), alloc), alloc);
    out.AddMember("isAir", block.isAir(), alloc);
    out.AddMember("data", static_cast<uint32_t>(block.getData()), alloc);
    out.AddMember("networkId", static_cast<uint32_t>(block.mNetworkId), alloc);
    rapidjson::Value states(rapidjson::kObjectType);
    bool truncated = false;
    {
        auto const& tag = static_cast<CompoundTag const&>(block.mSerializationId);
        if (auto it = tag.mTags.find("states"); it != tag.mTags.end()) {
            if (auto const* compound = std::get_if<CompoundTag>(&it->second.mTagStorage)) {
                for (auto const& [key, value] : compound->mTags) {
                    if (states.MemberCount() >= 64 || key.size() > 128) { truncated = true; continue; }
                    rapidjson::Value entry;
                    if (auto p = std::get_if<ByteTag>(&value.mTagStorage)) entry.SetInt64(p->data);
                    else if (auto p = std::get_if<ShortTag>(&value.mTagStorage)) entry.SetInt64(p->data);
                    else if (auto p = std::get_if<IntTag>(&value.mTagStorage)) entry.SetInt64(p->data);
                    else if (auto p = std::get_if<Int64Tag>(&value.mTagStorage)) entry.SetInt64(p->data);
                    else if (auto p = std::get_if<FloatTag>(&value.mTagStorage)) entry.SetDouble(p->data);
                    else if (auto p = std::get_if<DoubleTag>(&value.mTagStorage)) entry.SetDouble(p->data);
                    else if (auto p = std::get_if<StringTag>(&value.mTagStorage)) {
                        auto const& str = static_cast<std::string const&>(*p);
                        entry = text(std::string_view(str).substr(0, 512), alloc);
                        truncated |= str.size() > 512;
                    } else continue;
                    states.AddMember(text(key, alloc), entry, alloc);
                }
            }
        }
    }
    out.AddMember("states", states, alloc);
    out.AddMember("statesTruncated", truncated, alloc);
    return out;
}

bool validCommand(rapidjson::Value const& value) {
    if (!value.IsString() || value.GetStringLength() == 0 || value.GetStringLength() > 4096) return false;
    std::string_view command(value.GetString(), value.GetStringLength());
    return command.find_first_of("\r\n\0", 0, 3) == std::string_view::npos
        && command.find_first_not_of(" \t/") != std::string_view::npos;
}

rapidjson::Value executeCommand(Level& level, CommandOrigin& origin, std::string_view command, Allocator& alloc) {
    auto output = ll::command::CommandRegistrar::getServerInstance().executeCommand(command, origin);
    rapidjson::Value out(rapidjson::kObjectType);
    bool failed = false, truncated = false;
    rapidjson::Value messages(rapidjson::kArrayType);
    for (auto const& message : output.mMessages) {
        failed |= message.mType == CommandOutputMessageType::Error;
        if (messages.Size() >= 8) { truncated = true; continue; }
        rapidjson::Value entry(rapidjson::kObjectType);
        entry.AddMember("type", text(message.mType == CommandOutputMessageType::Error ? "error" : "success", alloc), alloc);
        entry.AddMember("messageId", text(std::string_view(message.mMessageId).substr(0, 512), alloc), alloc);
        truncated |= message.mMessageId.size() > 512;
        rapidjson::Value params(rapidjson::kArrayType);
        for (auto const& param : message.mParams) {
            if (params.Size() >= 8) { truncated = true; break; }
            params.PushBack(text(std::string_view(param).substr(0, 256), alloc), alloc);
            truncated |= param.size() > 256;
        }
        entry.AddMember("params", params, alloc);
        messages.PushBack(entry, alloc);
    }
    out.AddMember("tick", level.getCurrentTick().tickID, alloc);
    out.AddMember("successCount", output.mSuccessCount, alloc);
    out.AddMember("succeeded", !failed && output.mSuccessCount > 0, alloc);
    out.AddMember("messages", messages, alloc);
    out.AddMember("outputTruncated", truncated, alloc);
    return out;
}

DWORD parentPid() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    DWORD parent = 0;
    if (Process32FirstW(snapshot, &entry)) do {
        if (entry.th32ProcessID == GetCurrentProcessId()) { parent = entry.th32ParentProcessID; break; }
    } while (Process32NextW(snapshot, &entry));
    CloseHandle(snapshot);
    return parent;
}

bool pinModule() {
    // EventBus publishes a copied listener list. Removal cannot retract that snapshot.
    // Pin executable code until process exit; logical unload still cancels all work.
    HMODULE module = nullptr;
    return GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
        reinterpret_cast<LPCWSTR>(&gModuleAddress), &module) != 0;
}

bool ownedCopyGate(std::string& session, HANDLE& owner, std::string& reason) {
    auto enabled = getEnvString("DYNAMICX_REHEARSAL_ENABLE_EXECUTION");
    auto root = getEnvString("DYNAMICX_REHEARSAL_OWNED_ROOT");
    auto id = getEnvString("DYNAMICX_REHEARSAL_SESSION_ID");
    if (!enabled && !root && !id) return true;
    if (!enabled || *enabled != "1" || !root || !id || id->size() < 16 || id->size() > 128
        || id->find_first_not_of("0123456789abcdefABCDEF-") != std::string::npos) {
        reason = "Execution requires ENABLE_EXECUTION=1, OWNED_ROOT and a random hexadecimal SESSION_ID.";
        return false;
    }
    try {
        auto directory = std::filesystem::canonical(std::filesystem::u8path(*root));
        auto current = std::filesystem::canonical(std::filesystem::current_path());
        auto temp = std::filesystem::canonical(std::filesystem::temp_directory_path());
        auto relative = directory.lexically_relative(temp);
        if (directory != current || relative.empty() || relative.is_absolute() || *relative.begin() == ".."
            || directory == temp || directory.filename().wstring().find(L"dynamicx-rehearsal-") != 0) {
            reason = "Execution root must be the current dynamicx-rehearsal-* directory strictly inside the OS temp directory.";
            return false;
        }
        auto markerPath = directory / ".dynamicx-rehearsal-owned.json";
        if (std::filesystem::file_size(markerPath) > 4096) { reason = "Owned-copy marker exceeds 4096 bytes."; return false; }
        std::ifstream input(markerPath, std::ios::binary);
        std::string marker((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
        rapidjson::Document doc;
        doc.Parse(marker.data(), marker.size());
        if (doc.HasParseError() || !doc.IsObject() || !doc.HasMember("schemaVersion") || !doc["schemaVersion"].IsInt()
            || doc["schemaVersion"].GetInt() != 1 || !doc.HasMember("sessionId") || !doc["sessionId"].IsString()
            || !constantTimeEquals(std::string_view(doc["sessionId"].GetString(), doc["sessionId"].GetStringLength()), *id)
            || !doc.HasMember("ownerPid") || !doc["ownerPid"].IsUint() || doc["ownerPid"].GetUint() != parentPid()) {
            reason = "Owned-copy marker must match sessionId and the live process that directly spawned BDS.";
            return false;
        }
        owner = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, doc["ownerPid"].GetUint());
        if (!owner || WaitForSingleObject(owner, 0) != WAIT_TIMEOUT) {
            if (owner) CloseHandle(owner);
            owner = nullptr;
            reason = "Owned-copy parent process is unavailable.";
            return false;
        }
        auto guard = LoopbackGuard::stats();
        if (!guard.enabled || !guard.hookInstalled) {
            CloseHandle(owner); owner = nullptr;
            reason = "Execution requires the active loopback-only bind guard.";
            return false;
        }
        session = *id;
        return true;
    } catch (std::exception const& ex) {
        reason = std::string("Owned-copy validation failed: ") + ex.what();
        return false;
    }
}

struct PendingRequest {
    enum Phase { Queued, Running, Done, Cancelled };
    std::atomic<Phase> phase{Queued};
    Clock::time_point deadline;
    std::string line;
    std::promise<std::string> promise;
};

struct ScheduledCommand {
    uint32_t offset;
    uint32_t index;
    std::string command;
};

struct Run {
    std::string id;
    std::string status{"running"};
    std::string errorCode;
    uint64_t startTick{0}, endTick{0};
    uint32_t ticks{0};
    Clock::time_point deadline;
    std::vector<ScheduledCommand> commands;
    std::vector<Point> points;
    std::vector<uint32_t> sampleAt;
    size_t nextCommand{0}, nextSample{0};
    rapidjson::Document results{rapidjson::kObjectType};
};

} // namespace

struct ServerDispatchState {
    // Queue access never waits for a running Bedrock command.
    std::mutex queueMutex;
    std::recursive_mutex mutex;
    std::atomic<bool> active{true};
    bool executionEnabled{false};
    std::unique_ptr<CommandOrigin> commandOrigin;
    std::atomic<bool> originReady{false};
    HANDLE owner{nullptr};
    std::string session;
    std::deque<std::shared_ptr<PendingRequest>> requests;
    std::unique_ptr<Run> run;
    uint64_t nextRun{0};
    ~ServerDispatchState() { if (owner) CloseHandle(owner); }
};

namespace {

bool ownsRuntime(ServerDispatchState const& state) {
    auto guard = LoopbackGuard::stats();
    return state.active && state.executionEnabled && state.owner && WaitForSingleObject(state.owner, 0) == WAIT_TIMEOUT
        && guard.enabled && guard.hookInstalled;
}

rapidjson::Value runResult(Run const& run, Allocator& alloc) {
    rapidjson::Value result(run.results, alloc);
    result.AddMember("runId", text(run.id, alloc), alloc);
    result.AddMember("status", text(run.status, alloc), alloc);
    result.AddMember("startTick", run.startTick, alloc);
    result.AddMember("targetTick", run.startTick + run.ticks, alloc);
    result.AddMember("endTick", run.endTick, alloc);
    result.AddMember("elapsedTicks", run.endTick >= run.startTick ? run.endTick - run.startTick : 0, alloc);
    result.AddMember("stepping", false, alloc);
    result.AddMember("tickPhase", "before_server_level_subtick", alloc);
    if (!run.errorCode.empty()) result.AddMember("errorCode", text(run.errorCode, alloc), alloc);
    return result;
}

void processRun(ServerDispatchState& state, Level& level) {
    if (!state.run || state.run->status != "running") return;
    auto& run = *state.run;
    uint64_t const tick = level.getCurrentTick().tickID;
    if (tick > kMaxSafeInteger) { run.status = "failed"; run.errorCode = "UNSAFE_TICK_RANGE"; return; }
    run.endTick = tick;
    if (!ownsRuntime(state)) { run.status = "cancelled"; run.errorCode = "OWNERSHIP_LOST"; return; }
    if (Clock::now() >= run.deadline) { run.status = "failed"; run.errorCode = "RUN_EXPIRED"; return; }
    if (tick < run.startTick) { run.status = "failed"; run.errorCode = "TICK_REVERSED"; return; }
    auto& alloc = run.results.GetAllocator();
    uint64_t const offset = tick - run.startTick;
    size_t budget = 16;
    while (run.nextCommand < run.commands.size() && run.commands[run.nextCommand].offset <= offset && budget-- > 0) {
        if (!ownsRuntime(state) || Clock::now() >= run.deadline) {
            run.status = "failed"; run.errorCode = "RUN_EXPIRED"; return;
        }
        auto const& command = run.commands[run.nextCommand];
        auto origin = state.commandOrigin->clone();
        if (!origin) { run.status = "failed"; run.errorCode = "COMMAND_ORIGIN_UNAVAILABLE"; return; }
        auto result = executeCommand(level, *origin, command.command, alloc);
        result.AddMember("index", command.index, alloc);
        result.AddMember("tickOffset", command.offset, alloc);
        result.AddMember("actualTickOffset", offset, alloc);
        run.results["commandResults"].PushBack(result, alloc);
        ++run.nextCommand;
        if (!state.active) return;
    }
    if (run.nextCommand < run.commands.size() && run.commands[run.nextCommand].offset <= offset) return;
    while (run.nextSample < run.sampleAt.size() && run.sampleAt[run.nextSample] <= offset) {
        rapidjson::Value sample(rapidjson::kObjectType), blocks(rapidjson::kArrayType);
        sample.AddMember("tickOffset", run.sampleAt[run.nextSample++], alloc);
        sample.AddMember("actualTickOffset", offset, alloc);
        sample.AddMember("tick", tick, alloc);
        for (auto const& point : run.points) blocks.PushBack(readBlock(level, point, alloc), alloc);
        sample.AddMember("blocks", blocks, alloc);
        run.results["observations"].PushBack(sample, alloc);
    }
    if (offset >= run.ticks && run.nextCommand == run.commands.size()) run.status = "completed";
}

std::string handleGameRequest(std::string const& line, ServerDispatchState& state, Level& level) {
    rapidjson::Document req;
    if (!parseRequest(line, req)) return errorResponse(nullptr, "INVALID_REQUEST", "Invalid request shape.");
    auto* id = req.HasMember("id") ? &req["id"] : nullptr;
    std::string_view const op(req["op"].GetString(), req["op"].GetStringLength());
    auto& alloc = req.GetAllocator();
    rapidjson::Value result(rapidjson::kObjectType);
    if (level.getCurrentTick().tickID > kMaxSafeInteger - kMaxTicks) return errorResponse(id, "UNSAFE_TICK_RANGE", "Tick counter cannot be represented losslessly as JSON safe integers.");
    if (op == "get_spawn" || op == "get_tick") {
        result.AddMember("tick", level.getCurrentTick().tickID, alloc);
        result.AddMember("tickPhase", "before_server_level_subtick", alloc);
        if (op == "get_spawn") {
            auto spawn = level.getDefaultSpawn();
            result.AddMember("dimension", 0, alloc);
            result.AddMember("x", spawn.x, alloc); result.AddMember("y", spawn.y, alloc); result.AddMember("z", spawn.z, alloc);
        }
        return successResponse(id, std::move(result), alloc);
    }
    if (op == "get_block") {
        Point point;
        if (!parsePoint(req, point)) return errorResponse(id, "INVALID_PARAMS", "Expected bounded integer dimension/x/y/z.");
        result = readBlock(level, point, alloc);
        if (!result["ok"].GetBool()) return errorResponse(id, result["errorCode"].GetString(), "Requested dimension or chunk is not loaded.");
        return successResponse(id, std::move(result), alloc);
    }
    if (op == "poll_run" || op == "cancel_run") {
        if (!req.HasMember("runId") || !req["runId"].IsString() || !state.run
            || std::string_view(req["runId"].GetString(), req["runId"].GetStringLength()) != state.run->id) {
            return errorResponse(id, "RUN_NOT_FOUND", "Only the latest owned-session run is retained.");
        }
        if (op == "cancel_run" && state.run->status == "running") state.run->status = "cancelled";
        return successResponse(id, runResult(*state.run, alloc), alloc);
    }
    if (op != "execute_command" && op != "begin_run") return errorResponse(id, "UNKNOWN_OP", "Unsupported IPC operation.");
    if (!ownsRuntime(state)) return errorResponse(id, "EXECUTION_DISABLED", "Mutation requires a live backend-owned isolated temporary server.");
    if (!state.commandOrigin) return errorResponse(id, "COMMAND_ORIGIN_UNAVAILABLE", "The owned backend must first send list through server stdin.");
    if (state.run && state.run->status == "running") return errorResponse(id, "RUN_BUSY", "An owned scenario is already running.");
    if (op == "execute_command") {
        if (!req.HasMember("command") || !validCommand(req["command"])) return errorResponse(id, "INVALID_PARAMS", "command must be one nonempty line of at most 4096 UTF-8 bytes.");
        auto origin = state.commandOrigin->clone();
        if (!origin) return errorResponse(id, "COMMAND_ORIGIN_UNAVAILABLE", "Bedrock could not clone its console command origin.");
        return successResponse(id, executeCommand(level, *origin,
            std::string_view(req["command"].GetString(), req["command"].GetStringLength()), alloc), alloc);
    }
    if (!req.HasMember("ticks") || !req["ticks"].IsUint() || req["ticks"].GetUint() == 0 || req["ticks"].GetUint() > kMaxTicks) return errorResponse(id, "INVALID_PARAMS", "ticks must be 1..1200; progression is natural, not controlled stepping.");
    auto run = std::make_unique<Run>();
    run->ticks = req["ticks"].GetUint();
    uint32_t timeoutMs = (std::min)(120000u, (std::max)(10000u, run->ticks * 100u + 5000u));
    if (req.HasMember("runTimeoutMs")) {
        if (!req["runTimeoutMs"].IsUint() || req["runTimeoutMs"].GetUint() < 100 || req["runTimeoutMs"].GetUint() > 120000) return errorResponse(id, "INVALID_PARAMS", "runTimeoutMs must be 100..120000.");
        timeoutMs = req["runTimeoutMs"].GetUint();
    }
    if (req.HasMember("commands")) {
        if (!req["commands"].IsArray() || req["commands"].Size() > kMaxCommands) return errorResponse(id, "INVALID_PARAMS", "commands must be an array of at most 256 entries.");
        for (auto const& command : req["commands"].GetArray()) {
            if (!command.IsObject() || !command.HasMember("tickOffset") || !command["tickOffset"].IsUint()
                || command["tickOffset"].GetUint() >= run->ticks || !command.HasMember("command") || !validCommand(command["command"])) return errorResponse(id, "INVALID_PARAMS", "Each command needs tickOffset in [0,ticks) and a valid command line.");
            run->commands.push_back({command["tickOffset"].GetUint(), static_cast<uint32_t>(run->commands.size()),
                std::string(command["command"].GetString(), command["command"].GetStringLength())});
        }
        std::stable_sort(run->commands.begin(), run->commands.end(), [](auto const& a, auto const& b) { return a.offset < b.offset; });
    }
    if (req.HasMember("observe")) {
        if (!req["observe"].IsArray() || req["observe"].Size() > kMaxPoints) return errorResponse(id, "INVALID_PARAMS", "observe must contain at most 64 positions.");
        for (auto const& value : req["observe"].GetArray()) {
            Point point;
            if (!parsePoint(value, point)) return errorResponse(id, "INVALID_PARAMS", "Observation positions must contain bounded integer dimension/x/y/z.");
            run->points.push_back(point);
        }
    }
    if (req.HasMember("sampleAt")) {
        if (!req["sampleAt"].IsArray() || req["sampleAt"].Size() > 64) return errorResponse(id, "INVALID_PARAMS", "sampleAt must contain at most 64 tick offsets.");
        for (auto const& offset : req["sampleAt"].GetArray()) {
            if (!offset.IsUint() || offset.GetUint() > run->ticks) return errorResponse(id, "INVALID_PARAMS", "sampleAt offsets must be in [0,ticks].");
            run->sampleAt.push_back(offset.GetUint());
        }
    } else { run->sampleAt.push_back(0); run->sampleAt.push_back(run->ticks); }
    std::sort(run->sampleAt.begin(), run->sampleAt.end());
    run->sampleAt.erase(std::unique(run->sampleAt.begin(), run->sampleAt.end()), run->sampleAt.end());
    if (run->sampleAt.size() * run->points.size() > 128) return errorResponse(id, "INVALID_PARAMS", "A run may sample at most 128 position/frame pairs.");
    run->id = state.session + ":" + std::to_string(++state.nextRun);
    run->startTick = run->endTick = level.getCurrentTick().tickID;
    run->deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
    auto& runAlloc = run->results.GetAllocator();
    run->results.AddMember("commandResults", rapidjson::Value(rapidjson::kArrayType), runAlloc);
    run->results.AddMember("observations", rapidjson::Value(rapidjson::kArrayType), runAlloc);
    state.run = std::move(run);
    return successResponse(id, runResult(*state.run, alloc), alloc);
}

void onServerTick(std::shared_ptr<ServerDispatchState> const& state, Level& level) {
    std::lock_guard lock(state->mutex);
    if (!state->active) return;
    size_t budget = 4;
    while (budget-- > 0) {
        std::shared_ptr<PendingRequest> request;
        {
            std::lock_guard queueLock(state->queueMutex);
            if (state->requests.empty()) break;
            request = state->requests.front(); state->requests.pop_front();
        }
        auto expected = PendingRequest::Queued;
        if (Clock::now() >= request->deadline || !request->phase.compare_exchange_strong(expected, PendingRequest::Running)) {
            request->phase.store(PendingRequest::Cancelled);
            continue;
        }
        try {
            request->promise.set_value(handleGameRequest(request->line, *state, level));
        } catch (std::exception const& ex) {
            request->promise.set_value(errorResponse(nullptr, "SERVER_THREAD_EXCEPTION", ex.what()));
        } catch (...) {
            request->promise.set_value(errorResponse(nullptr, "SERVER_THREAD_EXCEPTION", "Unknown server-thread exception."));
        }
        request->phase.store(PendingRequest::Done);
        if (!state->active) return;
    }
    try { processRun(*state, level); }
    catch (...) {
        if (state->run) { state->run->status = "failed"; state->run->errorCode = "SERVER_THREAD_EXCEPTION"; }
    }
}

std::string dispatch(std::shared_ptr<ServerDispatchState> const& state, std::atomic<bool> const& stopping,
                     std::string const& line, rapidjson::Value const* id, uint32_t timeoutMs) {
    auto request = std::make_shared<PendingRequest>();
    request->line = line;
    request->deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
    auto future = request->promise.get_future();
    {
        std::lock_guard lock(state->queueMutex);
        if (!state->active) return errorResponse(id, "IPC_STOPPING", "IPC is shutting down.");
        std::erase_if(state->requests, [](auto const& entry) {
            if (entry->phase.load() == PendingRequest::Cancelled) return true;
            if (Clock::now() < entry->deadline) return false;
            entry->phase.store(PendingRequest::Cancelled);
            return true;
        });
        if (state->requests.size() >= kMaxQueuedRequests) return errorResponse(id, "SERVER_QUEUE_FULL", "Server-thread request queue is full.");
        state->requests.push_back(request);
    }
    while (!stopping.load() && Clock::now() < request->deadline) {
        if (future.wait_for(std::chrono::milliseconds(kPollMs)) == std::future_status::ready) return future.get();
        if (request->phase.load() == PendingRequest::Cancelled) break;
    }
    auto expected = PendingRequest::Queued;
    bool const cancelled = request->phase.compare_exchange_strong(expected, PendingRequest::Cancelled);
    if (stopping.load()) return errorResponse(id, "IPC_STOPPING", "IPC is shutting down.");
    if (cancelled || request->phase.load() == PendingRequest::Cancelled) return errorResponse(id, "REQUEST_EXPIRED", "Request expired before server-thread execution; it will not run later.");
    if (future.wait_for(std::chrono::milliseconds(0)) == std::future_status::ready) return future.get();
    return errorResponse(id, "EXECUTION_TIMEOUT", "A started command cannot be preempted; discard the owned server if its outcome is unknown.");
}

bool sendAll(SOCKET socket, std::string_view data, std::atomic<bool> const& stopping) {
    auto deadline = Clock::now() + std::chrono::seconds(2);
    while (!data.empty() && !stopping.load() && Clock::now() < deadline) {
        int sent = ::send(socket, data.data(), static_cast<int>((std::min)(data.size(), size_t{32768})), 0);
        if (sent > 0) { data.remove_prefix(static_cast<size_t>(sent)); continue; }
        if (sent == 0 || WSAGetLastError() != WSAEWOULDBLOCK) return false;
        fd_set writeSet{}; FD_ZERO(&writeSet); FD_SET(socket, &writeSet);
        timeval tv{0, kPollMs * 1000};
        if (::select(0, nullptr, &writeSet, nullptr, &tv) < 0) return false;
    }
    return data.empty();
}

} // namespace

IpcServer::~IpcServer() { stop(nullptr); }

bool IpcServer::startIfConfigured(ll::io::Logger& logger) {
    std::lock_guard lifecycle(mLifecycleMutex);
    if (mRunning.load()) return true;
    auto portEnv = getEnvString("DYNAMICX_REHEARSAL_IPC_PORT");
    auto token = getEnvString("DYNAMICX_REHEARSAL_IPC_TOKEN");
    if (!portEnv && !token) return true;
    uint32_t port = 0;
    if (!portEnv || !token || token->size() < 16 || token->size() > 256) {
        logger.error("DynamicX IPC needs both a numeric port and a 16..256 byte authentication token."); return false;
    }
    auto [end, ec] = std::from_chars(portEnv->data(), portEnv->data() + portEnv->size(), port);
    if (ec != std::errc{} || end != portEnv->data() + portEnv->size() || port > 65535) {
        logger.error("DynamicX IPC port is invalid."); return false;
    }
    auto state = std::make_shared<ServerDispatchState>();
    std::string reason;
    if (!ownedCopyGate(state->session, state->owner, reason)) { logger.error("DynamicX execution gate rejected: {}", reason); return false; }
    state->executionEnabled = !state->session.empty();
    if (!pinModule()) { logger.error("DynamicX IPC cannot pin its callback code safely."); return false; }
    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
    SOCKET listenSocket = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    auto fail = [&]() {
        if (listenSocket != INVALID_SOCKET) ::closesocket(listenSocket);
        WSACleanup(); return false;
    };
    if (listenSocket == INVALID_SOCKET) return fail();
    int exclusive = 1;
    if (::setsockopt(listenSocket, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<char*>(&exclusive), sizeof(exclusive)) != 0) return fail();
    sockaddr_in addr{}; addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK); addr.sin_port = htons(static_cast<uint16_t>(port));
    u_long nonblocking = 1;
    if (::bind(listenSocket, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 || ::listen(listenSocket, 8) != 0
        || ::ioctlsocket(listenSocket, FIONBIO, &nonblocking) != 0) { logger.error("DynamicX IPC bind/listen failed: {}", WSAGetLastError()); return fail(); }
    int size = sizeof(addr);
    if (::getsockname(listenSocket, reinterpret_cast<sockaddr*>(&addr), &size) != 0) return fail();
    auto listener = ll::event::EventBus::getInstance().emplaceListener<ll::event::ServerLevelTickEvent>(
        [state](ll::event::ServerLevelTickEvent& event) { onServerTick(state, event.level()); });
    if (!listener) { logger.error("DynamicX IPC could not register server-level tick listener."); return fail(); }
    auto commandListener = ll::event::EventBus::getInstance().emplaceListener<ll::event::ExecutedCommandEvent>(
        [state](ll::event::ExecutedCommandEvent& event) {
            if (!state->active || !state->executionEnabled) return;
            std::lock_guard lock(state->mutex);
            if (!state->active || state->originReady.load()) return;
            auto const& context = event.commandContext();
            if (!state->commandOrigin && context.mOrigin
                && context.mOrigin->getOriginType() == CommandOriginType::DedicatedServer
                && context.mOrigin->getPermissionsLevel() >= CommandPermissionLevel::Owner) {
                state->commandOrigin = context.mOrigin->clone();
                state->originReady.store(state->commandOrigin != nullptr);
            }
        });
    if (!commandListener) {
        ll::event::EventBus::getInstance().removeListener(listener);
        logger.error("DynamicX IPC could not register console command listener."); return fail();
    }
    mDispatch = std::move(state); mTickListener = std::move(listener); mCommandListener = std::move(commandListener);
    mExecutionEnabled = mDispatch->executionEnabled; mSessionId = mDispatch->session; mExpectedToken = std::move(*token);
    mBoundPort.store(ntohs(addr.sin_port)); mStopping.store(false); mWsaStarted = true; mRunning.store(true);
    try {
        // The worker exclusively owns and closes the listen socket. stop never races select/accept.
        mWorker = std::thread([this, listenSocket]() { workerLoop(static_cast<std::uintptr_t>(listenSocket)); });
    } catch (...) {
        ll::event::EventBus::getInstance().removeListener(mTickListener);
        ll::event::EventBus::getInstance().removeListener(mCommandListener);
        mTickListener.reset(); mCommandListener.reset(); mDispatch.reset();
        mRunning.store(false); mWsaStarted = false; mBoundPort.store(0); return fail();
    }
    logger.info("DynamicX IPC server listening on 127.0.0.1:{} (token-authenticated; ownedExecution={}; stepping=false; DLL pinned until process exit).", mBoundPort.load(), mExecutionEnabled);
    return true;
}

void IpcServer::stop(ll::io::Logger* logger) {
    std::lock_guard lifecycle(mLifecycleMutex);
    bool wasRunning = mRunning.exchange(false);
    mStopping.store(true);
    if (mDispatch) mDispatch->active.store(false);
    if (mTickListener) {
        ll::event::EventBus::getInstance().removeListener(mTickListener);
        mTickListener.reset();
    }
    if (mCommandListener) {
        ll::event::EventBus::getInstance().removeListener(mCommandListener);
        mCommandListener.reset();
    }
    if (mDispatch) {
        {
            std::lock_guard lock(mDispatch->queueMutex);
            for (auto const& request : mDispatch->requests) request->phase.store(PendingRequest::Cancelled);
            mDispatch->requests.clear();
        }
        std::lock_guard lock(mDispatch->mutex);
        if (mDispatch->run && mDispatch->run->status == "running") mDispatch->run->status = "cancelled";
    }
    if (mWorker.joinable()) mWorker.join();
    mExpectedToken.assign(mExpectedToken.size(), '\0'); mExpectedToken.clear(); mSessionId.clear(); mExecutionEnabled = false;
    mDispatch.reset(); mBoundPort.store(0);
    if (mWsaStarted) { WSACleanup(); mWsaStarted = false; }
    if (wasRunning && logger) logger->info("DynamicX IPC stopped; listeners removed and owned queue cancelled (module remains pinned).");
}

void IpcServer::workerLoop(std::uintptr_t handle) {
    SOCKET const listener = static_cast<SOCKET>(handle);
    struct ClientWorker { std::thread thread; std::shared_ptr<std::atomic<bool>> done; };
    std::vector<ClientWorker> clients;
    clients.reserve(kMaxClients);
    while (!mStopping.load()) {
        for (auto it = clients.begin(); it != clients.end();) {
            if (it->done->load()) { it->thread.join(); it = clients.erase(it); }
            else ++it;
        }
        fd_set readSet{}; FD_ZERO(&readSet); FD_SET(listener, &readSet);
        timeval tv{0, kPollMs * 1000};
        int ready = ::select(0, &readSet, nullptr, nullptr, &tv);
        if (ready < 0) break;
        if (!ready || mStopping.load()) continue;
        sockaddr_in peer{}; int size = sizeof(peer);
        SOCKET client = ::accept(listener, reinterpret_cast<sockaddr*>(&peer), &size);
        if (client == INVALID_SOCKET) continue;
        if ((ntohl(peer.sin_addr.s_addr) & 0xFF000000u) != 0x7F000000u || clients.size() >= kMaxClients) { ::closesocket(client); continue; }
        u_long nonblocking = 1;
        if (::ioctlsocket(client, FIONBIO, &nonblocking) != 0) { ::closesocket(client); continue; }
        auto done = std::make_shared<std::atomic<bool>>(false);
        try {
            clients.push_back({std::thread([this, client, done]() {
                try { handleClient(static_cast<std::uintptr_t>(client)); } catch (...) {}
                ::closesocket(client); done->store(true);
            }), done});
        } catch (...) { ::closesocket(client); }
    }
    ::closesocket(listener);
    for (auto& client : clients) if (client.thread.joinable()) client.thread.join();
}

void IpcServer::handleClient(std::uintptr_t handle) {
    SOCKET const socket = static_cast<SOCKET>(handle);
    auto started = Clock::now(), lastActivity = started, frameStarted = started;
    bool authenticated = false;
    std::string buffer;
    size_t requests = 0;
    char chunk[4096];
    while (!mStopping.load()) {
        auto now = Clock::now();
        if (now - started >= std::chrono::minutes(2) || now - lastActivity >= std::chrono::seconds(authenticated ? 15 : 2)
            || (!buffer.empty() && now - frameStarted >= std::chrono::seconds(2))) break;
        fd_set readSet{}; FD_ZERO(&readSet); FD_SET(socket, &readSet);
        timeval tv{0, kPollMs * 1000};
        int ready = ::select(0, &readSet, nullptr, nullptr, &tv);
        if (ready < 0) break;
        if (!ready) continue;
        int received = ::recv(socket, chunk, sizeof(chunk), 0);
        if (received <= 0) { if (received < 0 && WSAGetLastError() == WSAEWOULDBLOCK) continue; break; }
        if (buffer.empty()) frameStarted = now;
        buffer.append(chunk, static_cast<size_t>(received));
        size_t newline;
        while ((newline = buffer.find('\n')) != std::string::npos) {
            if (newline > kMaxLineBytes) { sendAll(socket, errorResponse(nullptr, "FRAME_TOO_LARGE", "Request exceeds 64 KiB."), mStopping); return; }
            std::string line = buffer.substr(0, newline); buffer.erase(0, newline + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (++requests > 2048) return;
            bool closeAfter = false;
            auto response = handleRequestLine(line, authenticated, closeAfter);
            if (!sendAll(socket, response, mStopping) || closeAfter) return;
            lastActivity = Clock::now();
            frameStarted = lastActivity;
        }
        if (buffer.size() > kMaxLineBytes) { sendAll(socket, errorResponse(nullptr, "FRAME_TOO_LARGE", "Request exceeds 64 KiB."), mStopping); return; }
    }
}

std::string IpcServer::handleRequestLine(std::string const& line, bool& authenticated, bool& closeAfter) {
    rapidjson::Document req;
    if (!parseRequest(line, req)) { closeAfter = !authenticated; return errorResponse(nullptr, "INVALID_REQUEST", "Expected a JSON object with unique fields, a scalar id and string op."); }
    auto* id = req.HasMember("id") ? &req["id"] : nullptr;
    auto& alloc = req.GetAllocator();
    std::string_view const op(req["op"].GetString(), req["op"].GetStringLength());
    rapidjson::Value result(rapidjson::kObjectType);
    if (op == "handshake") {
        if (!req.HasMember("token") || !req["token"].IsString()
            || !constantTimeEquals(std::string_view(req["token"].GetString(), req["token"].GetStringLength()), mExpectedToken)) {
            closeAfter = true; return errorResponse(id, "UNAUTHORIZED", "Invalid IPC authentication token.");
        }
        authenticated = true;
        auto game = ll::getGameVersion().to_string(), loader = ll::getLoaderVersion().to_string();
        auto guard = LoopbackGuard::stats();
        bool const executionReady = mExecutionEnabled && mDispatch->originReady.load() && mDispatch->active.load();
        result.AddMember("commandOriginReady", mDispatch->originReady.load(), alloc);
        result.AddMember("commandOriginBootstrap", "server_stdin_list", alloc);
        result.AddMember("protocolVersion", 1, alloc);
        result.AddMember("executionProtocolVersion", 1, alloc);
        result.AddMember("pluginName", text(kPluginName, alloc), alloc);
        result.AddMember("pluginVersion", "0.2.0", alloc);
        result.AddMember("bdsVersion", "1.26.60.6", alloc);
        result.AddMember("gameVersion", text(game, alloc), alloc);
        result.AddMember("loaderVersion", text(loader, alloc), alloc);
        result.AddMember("networkProtocolVersion", ll::getNetworkProtocolVersion(), alloc);
        result.AddMember("sessionId", text(mSessionId, alloc), alloc);
        result.AddMember("processId", static_cast<uint32_t>(GetCurrentProcessId()), alloc);
        result.AddMember("tickPhase", "before_server_level_subtick", alloc);
        rapidjson::Value caps(rapidjson::kObjectType);
        caps.AddMember("ipc", true, alloc); caps.AddMember("handshake", true, alloc); caps.AddMember("blockObservation", true, alloc);
        caps.AddMember("tickObservation", true, alloc); caps.AddMember("loopbackGuard", guard.enabled && guard.hookInstalled, alloc);
        caps.AddMember("commandExecution", executionReady, alloc); caps.AddMember("realExecution", executionReady, alloc);
        caps.AddMember("executeCommand", executionReady, alloc); caps.AddMember("runScenario", executionReady, alloc);
        caps.AddMember("scenarioExecution", executionReady, alloc); caps.AddMember("stepping", false, alloc);
        caps.AddMember("worldImport", false, alloc); caps.AddMember("physicalUnload", false, alloc);
        result.AddMember("capabilities", caps, alloc);
        rapidjson::Value guardInfo(rapidjson::kObjectType);
        guardInfo.AddMember("enabled", guard.enabled, alloc); guardInfo.AddMember("hookInstalled", guard.hookInstalled, alloc);
        guardInfo.AddMember("rewrittenCount", guard.rewrittenCount, alloc); guardInfo.AddMember("blockedCount", guard.blockedCount, alloc);
        result.AddMember("loopbackGuard", guardInfo, alloc);
        rapidjson::Value limits(rapidjson::kObjectType);
        limits.AddMember("requestBytes", static_cast<uint32_t>(kMaxLineBytes), alloc); limits.AddMember("responseBytes", static_cast<uint32_t>(kMaxResponseBytes), alloc);
        limits.AddMember("maxTicks", kMaxTicks, alloc); limits.AddMember("maxCommands", static_cast<uint32_t>(kMaxCommands), alloc);
        limits.AddMember("maxObservePositions", static_cast<uint32_t>(kMaxPoints), alloc); limits.AddMember("maxSamplePairs", 128, alloc);
        limits.AddMember("commandsPerTick", 16, alloc); limits.AddMember("maxClients", static_cast<uint32_t>(kMaxClients), alloc);
        result.AddMember("limits", limits, alloc);
        return successResponse(id, std::move(result), alloc);
    }
    if (!authenticated) { closeAfter = true; return errorResponse(id, "UNAUTHORIZED", "Authenticate with handshake before operations."); }
    if (op == "ping") { result.AddMember("pong", true, alloc); return successResponse(id, std::move(result), alloc); }
    if (op != "get_spawn" && op != "get_block" && op != "get_tick" && op != "execute_command"
        && op != "begin_run" && op != "poll_run" && op != "cancel_run") return errorResponse(id, "UNKNOWN_OP", "Unsupported IPC operation.");
    uint32_t timeoutMs = kDispatchMs;
    if (req.HasMember("timeoutMs")) {
        if (!req["timeoutMs"].IsUint() || req["timeoutMs"].GetUint() < 100 || req["timeoutMs"].GetUint() > 10000) return errorResponse(id, "INVALID_PARAMS", "timeoutMs must be 100..10000.");
        timeoutMs = req["timeoutMs"].GetUint();
    }
    return dispatch(mDispatch, mStopping, line, id, timeoutMs);
}

} // namespace dynamicx::rehearsal

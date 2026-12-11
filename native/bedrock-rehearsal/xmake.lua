set_project("dynamicx-bedrock-rehearsal")
set_version("0.1.0")
set_xmakever("3.0.0")
set_languages("c++20")
set_allowedplats("windows")
set_allowedarchs("x64")
add_rules("mode.release", "mode.debug")

option("sdk_root")
    set_showmenu(true)
    set_description("Explicit pre-aggregated LL 26.60.13 server SDK; never downloaded automatically")
option_end()


target("DynamicXBedrockRehearsal")
    set_kind("shared")
    set_toolchains("clang-cl")
    set_runtimes("MD")
    set_symbols("debug")
    set_exceptions("none")
    add_files("src/**.cpp")
    add_headerfiles("src/**.h")
    add_includedirs("src")
    add_syslinks("ws2_32")
    add_defines("LL_PLAT_S", "_HAS_CXX23=1", "NOMINMAX", "UNICODE", "WIN32_LEAN_AND_MEAN")
    add_defines("ENTT_PACKED_PAGE=128", "ENTT_SPARSE_PAGE=4096", "ENTT_NO_MIXIN")
    add_cxflags("/utf-8", "/EHa", "/W4", "/permissive-")
    add_cxflags("/EHs", "-Wno-invalid-offsetof", "-Wno-microsoft-include", "-Wno-c++2b-extensions", {tools = {"clang_cl"}})

    on_load(function (target)
        import("core.base.json")
        local function require_relative_file(root, value, label)
            assert(type(value) == "string" and #value > 0, label .. " must be a relative SDK path")
            assert(not path.is_absolute(value) and not value:find(":", 1, true), label .. " must be relative")
            for part in value:gmatch("[^/\\]+") do
                assert(part ~= "..", label .. " must stay inside the SDK root")
            end
            local absolute = path.join(root, value)
            assert(os.isfile(absolute), label .. " is missing: " .. absolute)
            return absolute
        end

        local function require_relative_directory(root, value, label)
            assert(type(value) == "string" and #value > 0, label .. " must be a relative SDK directory")
            assert(not path.is_absolute(value) and not value:find(":", 1, true), label .. " must be relative")
            for part in value:gmatch("[^/\\]+") do
                assert(part ~= "..", label .. " must stay inside the SDK root")
            end
            local absolute = path.join(root, value)
            assert(os.isdir(absolute), label .. " is missing: " .. absolute)
            return absolute
        end
        local configured = get_config("sdk_root")
        assert(configured and #configured > 0, "Missing SDK. Run the read-only scripts/rehearsal-probe.mjs first, then configure --sdk_root=<explicit aggregated SDK>. No download or install is performed.")
        local root = path.absolute(configured)
        assert(os.isdir(root), "SDK root does not exist: " .. root)
        local metadata_file = path.join(root, "dynamicx-bedrock-sdk.json")
        assert(os.isfile(metadata_file), "SDK provenance metadata is missing: " .. metadata_file)
        local metadata = json.loadfile(metadata_file)
        assert(type(metadata) == "table" and metadata.schemaVersion == 1, "SDK metadata must use schemaVersion 1")
        assert(metadata.profileId == "bedrock-bds-1.26.60.6-ll-26.60.13", "SDK profileId mismatch")
        assert(metadata.platform == "win32" and metadata.arch == "x64", "SDK must be Windows x64")
        assert(metadata.bdsVersion == "1.26.60.6", "SDK BDS version mismatch")
        assert(metadata.runtimeDataVersion == "26.60.6-server.20", "SDK runtime-data version mismatch")
        assert(type(metadata.loader) == "table" and metadata.loader.name == "LeviLamina" and metadata.loader.version == "26.60.13", "SDK loader version mismatch")
        assert(metadata.loader.sourceCommit == "b6b6bbf005203eea9eace18ce3e5967970a6795d", "SDK loader source commit mismatch")
        assert(type(metadata.provenance) == "table" and metadata.provenance.sourceCommit == metadata.loader.sourceCommit, "SDK provenance commit missing or mismatched")
        assert(type(metadata.provenance.source) == "string" and #metadata.provenance.source > 0, "SDK provenance source missing")
        assert(type(metadata.provenance.buildMethod) == "string" and #metadata.provenance.buildMethod > 0, "SDK build method missing")
        local hashes = metadata.provenance.artifactSha256
        assert(type(hashes) == "table" and type(hashes.importLibrary) == "string" and #hashes.importLibrary == 64 and hashes.importLibrary:match("^[a-f0-9]+$"), "SDK import-library SHA-256 declaration missing")
        local include = require_relative_directory(root, metadata.includeRoot, "SDK include root")
        local transitive = require_relative_directory(root, metadata.transitiveIncludeRoot, "SDK transitive include root")
        for _, header in ipairs({"ll/api/mod/RegisterHelper.h", "ll/api/mod/NativeMod.h", "ll/api/io/Logger.h", "ll/api/Versions.h", "ll/api/memory/MemoryOperators.h"}) do
            require_relative_file(include, header, "SDK public header")
        end
        for _, header in ipairs({"ll/api/mod/Mod.h", "ll/api/mod/Manifest.h", "ll/api/base/Macro.h", "ll/api/utils/SystemUtils.h", "ll/api/memory/Memory.h", "mc/deps/core/memory/IMemoryAllocator.h", "fmt/core.h", "fmt/format.h"}) do
            require_relative_file(transitive, header, "SDK transitive header")
        end
        assert(metadata.transitiveHeaders == nil or (type(metadata.transitiveHeaders) == "table" and #metadata.transitiveHeaders <= 128), "transitiveHeaders must contain at most 128 paths")
        for _, header in ipairs(metadata.transitiveHeaders or {}) do
            require_relative_file(transitive, header, "Declared transitive header")
        end
        local import_library = require_relative_file(root, metadata.importLibrary, "SDK import library")
        assert(import_library:lower():match("%.lib$"), "SDK import library must be a .lib file")
        local observed_hash = hash.sha256(import_library)
        assert(observed_hash and observed_hash:lower() == hashes.importLibrary, "SDK import library SHA-256 mismatch")
        target:add("includedirs", include, transitive)
        target:add("shflags", import_library, {force = true})
        assert(metadata.linkLibraries == nil or (type(metadata.linkLibraries) == "table" and #metadata.linkLibraries <= 64), "linkLibraries must contain at most 64 paths")
        for _, library in ipairs(metadata.linkLibraries or {}) do
            local absolute = require_relative_file(root, library, "Declared SDK link library")
            assert(absolute:lower():match("%.lib$"), "Declared SDK link library must be a .lib file")
            target:add("shflags", absolute, {force = true})
        end
        cprint("${yellow}SDK metadata and import-library hash matched; full transitive closure, import ABI and runtime provenance remain unverified until a real build and isolated startup.${clear}")
    end)

    after_build(function (target)
        local destination = path.join(os.projectdir(), "bin", "DynamicXBedrockRehearsal")
        os.mkdir(destination)
        os.cp(target:targetfile(), destination)
        os.cp(path.join(os.projectdir(), "manifest.json"), destination)
    end)

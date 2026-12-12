#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <cwchar>
#include <filesystem>
#include <fstream>
#include <limits>
#include <string>
#include <vector>

namespace {
struct Handle {
    HANDLE value{nullptr};
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
DWORD number(wchar_t const* value) {
    if (!value || *value < L'1' || *value > L'9') return 0;
    wchar_t* end = nullptr;
    unsigned long long parsed = std::wcstoull(value, &end, 10);
    return end && !*end && parsed <= (std::numeric_limits<DWORD>::max)() ? static_cast<DWORD>(parsed) : 0;
}
bool sameOwner(DWORD target, DWORD owner) {
    Handle snapshot{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
    if (snapshot.value == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
    DWORD targetParent = 0, helperParent = 0;
    if (Process32FirstW(snapshot.value, &entry)) do {
        if (entry.th32ProcessID == target) targetParent = entry.th32ParentProcessID;
        if (entry.th32ProcessID == GetCurrentProcessId()) helperParent = entry.th32ParentProcessID;
    } while (Process32NextW(snapshot.value, &entry));
    return targetParent == owner && helperParent == owner;
}
}

int wmain(int argc, wchar_t** argv) {
    // Only a sibling BDS launched by the same live Node owner can be paused.
    if (argc != 5 && argc != 6) return 2;
    DWORD const pid = number(argv[1]), owner = number(argv[3]);
    DWORD const wanted = argc == 6 ? number(argv[5]) : 0;
    if (!pid || !owner || (argc == 6 && !wanted) || !sameOwner(pid, owner)) return 3;
    try {
        auto const root = std::filesystem::canonical(argv[2]);
        auto const temp = std::filesystem::canonical(std::filesystem::temp_directory_path());
        auto const relative = root.lexically_relative(temp);
        if (relative.empty() || relative.is_absolute() || *relative.begin() == L".."
            || root.filename().wstring().find(L"dynamicx-rehearsal-") != 0) return 4;
        std::wstring session(argv[4]);
        if (session.size() != 48 || session.find_first_not_of(L"0123456789abcdef") != std::wstring::npos) return 5;
        auto markerPath = root / L".dynamicx-rehearsal-owned.json";
        if (std::filesystem::file_size(markerPath) > 4096 || std::filesystem::is_symlink(markerPath)) return 6;
        std::ifstream input(markerPath, std::ios::binary);
        std::string marker((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
        auto expected = std::string("{\"schemaVersion\":1,\"sessionId\":\"")
            + std::string(session.begin(), session.end()) + "\",\"ownerPid\":" + std::to_string(owner) + "}";
        if (marker != expected) return 7;
        Handle ownerProcess{OpenProcess(SYNCHRONIZE, FALSE, owner)};
        Handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)};
        if (!ownerProcess.value || !process.value || WaitForSingleObject(ownerProcess.value, 0) != WAIT_TIMEOUT) return 8;
        wchar_t image[32768]; DWORD size = 32768;
        if (!QueryFullProcessImageNameW(process.value, 0, image, &size)
            || !std::filesystem::equivalent(root / L"bedrock_server_mod.exe", std::filesystem::path(image))
            || WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT) return 9;
        Handle snapshot{CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)};
        if (snapshot.value == INVALID_HANDLE_VALUE) return 10;
        std::vector<DWORD> threads;
        THREADENTRY32 entry{}; entry.dwSize = sizeof(entry);
        if (Thread32First(snapshot.value, &entry)) do {
            if (entry.th32OwnerProcessID == pid) threads.push_back(entry.th32ThreadID);
        } while (Thread32Next(snapshot.value, &entry));
        for (DWORD id : threads) {
            Handle thread{OpenThread(THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME, FALSE, id)};
            if (!thread.value || GetProcessIdOfThread(thread.value) != pid) continue;
            PWSTR description = nullptr;
            std::wstring name;
            if (SUCCEEDED(GetThreadDescription(thread.value, &description))) {
                if (description) name = description;
                LocalFree(description);
            }
            std::wprintf(L"THREAD %lu %ls\n", id, name.c_str());
            if (wanted && wanted == id) {
                if (name != L"MC_SERVER") return 11;
                DWORD const previous = SuspendThread(thread.value);
                if (previous == static_cast<DWORD>(-1)) return 12;
                // No throwing operations until the exact one-level suspension is undone.
                std::printf("PAUSED %lu\n", id); std::fflush(stdout);
                Sleep(1500);
                DWORD const resumed = ResumeThread(thread.value);
                std::printf("RESUMED %lu %lu\n", id, resumed); std::fflush(stdout);
                return resumed == previous + 1 ? 0 : 13;
            }
        }
        return wanted ? 14 : 0;
    } catch (...) { return 15; }
}

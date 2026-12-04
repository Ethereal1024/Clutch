// The app's only C++: the JNI shim between the Kotlin shell and the
// nodejs-mobile libnode build (pinned v18.20.4 by
// scripts/fetch-android-libnode.sh). Three steps, nothing more:
//   1. setenv HOME/TMPDIR — every path the host JS resolves goes through
//      os.homedir()/os.tmpdir() (N2), so these two lines place ~/.clutch/…
//      inside the app sandbox;
//   2. pipe stdout/stderr into logcat (Android discards them otherwise);
//   3. run node on a worker pthread so the UI thread returns immediately, and
//      join that pthread so the caller's answer is the engine's OWN answer (its
//      exit code, at its exit — not "0" microseconds after the start).
#include <jni.h>
#include <pthread.h>
#include <unistd.h>
#include <fcntl.h>
#include <android/log.h>

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include "node.h"

namespace {

// node's console output goes to stdout/stderr, which Android drops; forward
// both into logcat under the "clutch" tag AND tee them into
// $HOME/engine-stdio.log — when the engine dies at boot (before tunnel.log
// exists) that file is the only forensics left. (tunnel.log stays the richer
// runtime log.)
void *log_pipe_thread(void *fdp) {
    const int fd = *static_cast<int *>(fdp);
    const char *home = getenv("HOME");
    FILE *tee = nullptr;
    if (home) {
        std::string path = std::string(home) + "/engine-stdio.log";
        tee = fopen(path.c_str(), "a");
    }
    char buf[4096];
    ssize_t n;
    while ((n = read(fd, buf, sizeof(buf))) > 0) {
        __android_log_print(ANDROID_LOG_INFO, "clutch", "%.*s", static_cast<int>(n), buf);
        if (tee) {
            fwrite(buf, 1, static_cast<size_t>(n), tee);
            fflush(tee);
        }
    }
    if (tee) fclose(tee);
    return nullptr;
}

// Direct-dup2 into $HOME/engine-stdio.log: synchronous writes by the engine
// itself, so a fatal uncaught exception is on disk BEFORE node's exit handler
// tears the process down (a pipe+thread relay lost that tail to the exit
// crash — this file is the boot forensics, the pipe variant is the fallback
// when HOME is somehow unset).
void redirectStdioToLogcat() {
    const char *home = getenv("HOME");
    if (home) {
        std::string path = std::string(home) + "/engine-stdio.log";
        int fd = open(path.c_str(), O_CREAT | O_WRONLY | O_APPEND, 0600);
        if (fd >= 0) {
            dup2(fd, STDOUT_FILENO);
            dup2(fd, STDERR_FILENO);
            close(fd);
            return;
        }
    }
    int fds[2];
    if (pipe(fds) != 0) return;
    dup2(fds[1], STDOUT_FILENO);
    dup2(fds[1], STDERR_FILENO);
    close(fds[1]);
    static int read_fd = fds[0];
    pthread_t tid;
    if (pthread_create(&tid, nullptr, log_pipe_thread, &read_fd) == 0) pthread_detach(tid);
}

struct NodeArgs {
    // storage owns the bytes; argv holds pointers into it for node::Start
    // (this pinned header's Start takes char**, not const char* const*)
    std::vector<std::string> storage;
    std::vector<char *> argv;
    // what node::Start answered: the engine's real exit code, filled in by
    // node_thread and read after the join below
    int code = -1;
};

void *node_thread(void *p) {
    auto *na = static_cast<NodeArgs *>(p);
    na->code = node::Start(static_cast<int>(na->argv.size()), na->argv.data());
    return nullptr;
}

} // namespace

extern "C" JNIEXPORT jint JNICALL
Java_io_clutch_mobile_NodeEngine_startNodeWithArguments(JNIEnv *env, jclass,
                                                        jobjectArray jargs,
                                                        jstring jHome,
                                                        jstring jTmp) {
    const char *home = env->GetStringUTFChars(jHome, nullptr);
    const char *tmp = env->GetStringUTFChars(jTmp, nullptr);
    setenv("HOME", home, 1);
    setenv("TMPDIR", tmp, 1);
    env->ReleaseStringUTFChars(jHome, home);
    env->ReleaseStringUTFChars(jTmp, tmp);

    redirectStdioToLogcat();

    auto *na = new NodeArgs();
    na->storage.emplace_back("node");
    const jsize count = env->GetArrayLength(jargs);
    for (jsize i = 0; i < count; i++) {
        auto js = static_cast<jstring>(env->GetObjectArrayElement(jargs, i));
        const char *s = env->GetStringUTFChars(js, nullptr);
        na->storage.emplace_back(s);
        env->ReleaseStringUTFChars(js, s);
        env->DeleteLocalRef(js);
    }
    na->argv.reserve(na->storage.size());
    for (const auto &s : na->storage) na->argv.push_back(const_cast<char *>(s.c_str()));

    pthread_t tid;
    if (pthread_create(&tid, nullptr, node_thread, na) != 0) {
        delete na;
        return -1;
    }
    // JOIN, and answer with what node answered: this call IS the engine's
    // lifetime, so it must end when the engine ends and not when its thread is
    // born. The detach that used to be here handed the caller 0 microseconds
    // after the start, which made "is node running?" answer false for an engine
    // that had years of work left: the shell then booted a SECOND engine in the
    // same process (wiping filesDir/nodejs-project under the first) and libnode
    // took the app down with it. Node is initialised once per process — there is
    // no such thing as a second Start here — so the truth has to come from this
    // thread, and this is the only place that has it.
    int code = -1;
    if (pthread_join(tid, nullptr) == 0) code = na->code;
    delete na;
    return static_cast<jint>(code);
}

package io.clutch.mobile

import android.content.Context
import android.util.Log
import java.io.File

/**
 * The Node engine (nodejs-mobile), started once for the whole process lifetime.
 * The shell only sets the stage — every path decision the host JS makes is
 * plain Node reading os.homedir():
 *   HOME   = filesDir  → ~/.clutch/{settings.json,tunnel.log,bundles}, bridge.port
 *   TMPDIR = cacheDir  → anything os.tmpdir()-based (N2)
 * The JS project is deleted and re-copied from assets on that one start, so an
 * app upgrade can never run against stale host files; the engine boots from
 * filesDir/nodejs-project/index.js (scripts/sync-android-host.sh assembles
 * that asset). "Once" is libnode's rule, not this class's preference: an engine
 * that exits leaves the process unable to boot another, and the honest answer
 * then is the shell's engine-error page, not a second node behind its back.
 */
object NodeEngine {
    init {
        System.loadLibrary("native-lib")
    }

    /**
     * This PROCESS has handed its one start to the engine. Never cleared.
     *
     * libnode initialises V8, its platform and the process-wide node environment
     * once per process (node.h's Start is not a restartable library call), so a
     * second start is not "a retry" — it is a second engine in the same process:
     * two event loops, two isolates, two copies of `process`, both rewriting
     * $HOME/bridge.port and its run and tunnel markers over each other, and a
     * native abort when the second one comes up. That is why this flag is its own:
     * it answers "can this process start an engine at all", which is a fact about
     * the process, not about the engine.
     */
    @Volatile
    private var started = false

    /**
     * The engine is alive NOW — and the only party that can answer for it. Set by
     * the caller that starts it, cleared by the node thread in a `finally` when
     * `startNodeWithArguments` RETURNS, which is the moment node itself ended
     * (native-lib.cpp joins the pthread, so that call lasts exactly as long as the
     * engine; the detach it used to do answered 0 the instant the thread was born,
     * which made this flag say "not running" about a running engine). That
     * `finally` is also the exit EDGE TunnelService needs — the process that owns
     * the child is the one that can say it is gone, and no timer can.
     */
    @Volatile
    private var running = false

    /**
     * Called once, on the node thread, with the exit code. Never from the main
     * thread: the surface that owns a wake lock posts it to its own looper.
     */
    @Volatile
    var onExit: ((Int) -> Unit)? = null

    fun isRunning(): Boolean = running

    /** Implemented in cpp/native-lib.cpp: setenv + node::Start on a pthread. */
    external fun startNodeWithArguments(args: Array<String>, home: String, tmp: String): Int

    @Synchronized
    fun ensureStarted(ctx: Context) {
        // one engine per process, and one call that starts it: the copy below
        // DELETES filesDir/nodejs-project and recopies it, so a second caller
        // would pull the payload out from under the engine that is running it
        // (and then have libnode tear the app down for it)
        if (started) return
        started = true
        val project = try {
            copyProject(ctx)
        } catch (e: Throwable) {
            // nothing was started, so nothing claims the process's one start: a
            // later call may try again (this copy is the only step that can fail
            // while no engine exists)
            started = false
            throw e
        }
        running = true // in flight counts: a second caller must not copy the project again
        Thread({
            var code = -1
            try {
                code = startNodeWithArguments(
                    arrayOf(File(project, "index.js").absolutePath),
                    ctx.filesDir.absolutePath, // N2: HOME
                    ctx.cacheDir.absolutePath, // N2: TMPDIR
                )
                // this call lasts the engine's whole life, so code IS the exit
                // code; surface it where adb looks
                Log.e("clutch", "node engine exited with code $code")
            } finally {
                running = false
                onExit?.invoke(code)
            }
        }, "clutch-node").start()
    }

    private fun copyProject(ctx: Context): File {
        val target = File(ctx.filesDir, "nodejs-project")
        target.deleteRecursively()
        target.mkdirs()
        copyAssetDir(ctx, "nodejs-project", target)
        return target
    }

    private fun copyAssetDir(ctx: Context, assetPath: String, target: File) {
        val children = ctx.assets.list(assetPath)
        if (children.isNullOrEmpty()) {
            ctx.assets.open(assetPath).use { input ->
                target.outputStream().use { output -> input.copyTo(output) }
            }
            return
        }
        target.mkdirs()
        for (child in children) copyAssetDir(ctx, "$assetPath/$child", File(target, child))
    }
}

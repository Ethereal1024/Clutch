package io.clutch.mobile

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * TEMPORARY (acceptance patch for the next release — remove once the phone's
 * off-screen run has been read on a real device).
 *
 * The Kotlin shell's lines, in a file the engine can read. Without this, the one
 * thing the acceptance run needs from the native side — WHEN the CPU was held and
 * released, and WHETHER the engine died — exists only in logcat, and logcat needs
 * a cable this run does not have. `adb logcat -s clutch -s TunnelService` was the
 * documented way to see these (MainActivity's engine-error page says so); on a
 * phone in a pocket the only reachable wire is the tunnel, so the same lines go
 * to `filesDir/diag.log`, and ui/log-ship.js ships that file to the far side over
 * the hop.
 *
 * Deliberately not a logging framework: it is `Log.x` plus one append, the file
 * is capped (a phone left running for a week must not fill its sandbox), and a
 * failed write is swallowed — diagnostics must never be the reason the app dies.
 * The format is one line per event, same shape as the engine's tunnel.log, so a
 * reader can merge the two by timestamp.
 */
object Diag {
    // the file the engine ships (HOME = filesDir on this app, see NodeEngine N2)
    private const val NAME = "diag.log"
    private const val CAP = 512 * 1024
    private const val KEEP = 256 * 1024

    private val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US)

    fun i(ctx: Context?, tag: String, msg: String) = write(ctx, Log.INFO, tag, msg)

    fun w(ctx: Context?, tag: String, msg: String) = write(ctx, Log.WARN, tag, msg)

    fun e(ctx: Context?, tag: String, msg: String) = write(ctx, Log.ERROR, tag, msg)

    // logcat first: a dev with a cable must still see it live, and that is the copy
    // with the platform's own timestamps
    @Synchronized
    private fun write(ctx: Context?, level: Int, tag: String, msg: String) {
        Log.println(level, tag, msg)
        if (ctx == null) return
        try {
            val file = File(ctx.filesDir, NAME)
            if (file.length() > CAP) {
                // keep the tail: the newest window is what a report reads, and a
                // rewrite that races nobody (one writer, this object) is enough
                val bytes = file.readBytes()
                file.writeBytes(bytes.copyOfRange(bytes.size - KEEP, bytes.size))
            }
            val levelName =
                when (level) {
                    Log.ERROR -> "E"
                    Log.WARN -> "W"
                    else -> "I"
                }
            val line = "[${stamp.format(Date())}] $levelName/$tag $msg\n"
            file.appendText(line)
        } catch (e: Throwable) {
            /* diagnostics must never be the reason the app dies */
        }
    }
}

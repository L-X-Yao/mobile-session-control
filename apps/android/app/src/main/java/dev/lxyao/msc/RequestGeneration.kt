package dev.lxyao.msc

// A late response may only mutate the UI if no newer request started after it.
// Server switching, opening a chat and starting a history load each own an
// independent counter.
internal class RequestGeneration {
    // Main thread bumps; IO coroutines read. Volatile supplies the
    // happens-before edge so a late response cannot miss a newer bump.
    @Volatile
    private var value = 0

    fun bump(): Int {
        value += 1
        return value
    }

    fun current(): Int = value

    fun isCurrent(snapshot: Int): Boolean = snapshot == value
}

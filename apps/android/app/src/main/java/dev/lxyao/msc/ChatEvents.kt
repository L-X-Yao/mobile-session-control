package dev.lxyao.msc

// Usage-only events feed totals and history, not the chat transcript. Keeping
// the filter here gives the Compose list a testable, side-effect-free rule.
internal fun visibleChatEvents(events: List<MscEvent>): List<MscEvent> =
    events.filter { it.type != "assistant-usage" }

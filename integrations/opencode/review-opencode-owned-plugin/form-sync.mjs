const scheduleRefresh = refresh => {
  const timer = setInterval(() => void refresh(), 1000)
  return () => clearInterval(timer)
}

// OpenCode 2.6.6 emits unscoped form events for server plugin forms.
// Refresh the native cache only for the visible session in the selected checkout.
export function installFormSync(ctx, { schedule = scheduleRefresh, now = Date.now } = {}) {
  const { checkout, checkouts, terminalFormSync, discoverProjects } = ctx.options ?? {}
  if (terminalFormSync !== true) return
  const discovery = discoverProjects === true
  const configured = checkouts === undefined ? (checkout === undefined ? [] : [checkout]) : checkouts
  if ((checkout !== undefined && checkouts !== undefined) || !Array.isArray(configured) ||
      (!discovery && !configured.length) || !configured.every(path => typeof path === "string" && path.startsWith("/"))) return
  const approved = new Set(configured)
  let stopped = false, refreshing = false
  let visibleSession
  let visibleCheckout
  const tracked = new Map()
  const shownRecovery = new Map()
  // A non-resuming synthetic notice is enqueued, not added to the visible
  // transcript. Use its scoped event instead of polling session messages.
  const unsubscribe = discovery && ctx.data.listen?.(event => {
    if (stopped || event.name !== "session.inbox.enqueued") return
    const { sessionID, inboxID, item } = event.details?.data ?? {}
    const route = ctx.ui.router.current()
    const checkout = ctx.location?.directory
    if (typeof checkout !== "string" || !checkout.startsWith("/") ||
        route?.type !== "session" || route.sessionID !== sessionID ||
        typeof inboxID !== "string" || item?.type !== "synthetic") return
    const { text, metadata } = item.payload ?? {}
    const recovery = metadata?.toolsProgrammerEmptyRecovery
    const time = now()
    if (text !== "No saved reviews for this repository and session." ||
        !Number.isFinite(recovery) || Math.abs(time - recovery) >= 10_000) return
    for (const [id, at] of shownRecovery) if (time - at >= 10_000) shownRecovery.delete(id)
    if (shownRecovery.has(inboxID)) return
    shownRecovery.set(inboxID, Math.max(time, recovery))
    ctx.ui.toast.show({ title: "Review history", message: text })
  })
  const cancel = schedule(async () => {
    const location = ctx.location
    const route = ctx.ui.router.current()
    if (stopped || refreshing) return
    const checkout = location?.directory
    const inScope = approved.has(checkout) || (discovery && typeof checkout === "string" && checkout.startsWith("/"))
    const session = inScope && route?.type === "session" ? route.sessionID : undefined
    if (session !== visibleSession || checkout !== visibleCheckout) {
      tracked.clear()
      visibleSession = session
      visibleCheckout = checkout
    }
    if (!session) return
    const { form: forms, message: messages } = ctx.data.session
    const stillVisible = () => {
      const current = ctx.ui.router.current()
      return !stopped && ctx.location?.directory === checkout &&
        current?.type === "session" && current.sessionID === session
    }
    refreshing = true
    try {
      forms.invalidate(session, location)
      await forms.sync(session, location)
      if (!stillVisible()) return
      const pending = new Set((forms.list?.(session, location) ?? [])
        .filter(form => form.sessionID === session && /^Review PR #[1-9][0-9]*$/.test(form.title))
        .map(form => form.id))
      for (const id of pending) tracked.set(id, null)
      const time = now()
      for (const [id, closedAt] of tracked) {
        if (pending.has(id)) continue
        if (closedAt === null) tracked.set(id, time)
        // Reviewer generation alone can take two minutes after submission.
        else if (time - closedAt >= 300_000) tracked.delete(id)
      }
      if (!messages || ![...tracked.values()].some(deadline => deadline !== null)) return
      // A closed selector can precede the notice reaching the transcript.
      // Read for a short window; show the saved notice, never write another.
      messages.invalidate(session)
      await messages.sync(session)
      if (!stillVisible()) return
      for (const notice of messages.list(session) ?? []) {
        if (notice.type !== "synthetic" || typeof notice.text !== "string") continue
        const failure = notice.metadata?.toolsProgrammerReviewFailure
        const id = failure ?? notice.metadata?.toolsProgrammerSelectorExpiry
        const closedAt = tracked.get(id)
        if (typeof closedAt !== "number") continue
        if (failure !== undefined) {
          if (!/^Review for PR #[1-9][0-9]* stopped while [a-z ]+\./.test(notice.text)) continue
        } else if (time - closedAt >= 10_000 ||
            !/^The reviewer selector for PR #[1-9][0-9]* expired\. No reviewers started\./.test(notice.text)) continue
        tracked.delete(id)
        ctx.ui.toast.show({ title: failure === undefined ? "Reviewer selector expired" : "Review stopped", message: notice.text })
      }
    } catch {
      // A reconnect or location switch can interrupt a read. Never create,
      // cancel or submit a form from this compatibility layer.
    } finally {
      refreshing = false
    }
  })
  return () => { stopped = true; cancel(); if (unsubscribe) unsubscribe() }
}

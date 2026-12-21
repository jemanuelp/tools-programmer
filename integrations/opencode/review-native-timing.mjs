export const nativeRequestTimeoutMs = 5000

// Cleanup can wait for a prompt acknowledgement and then an interruption.
// Allow one second for local settlement after both bounded requests.
export const nativeCancellationBudgetMs = 2 * nativeRequestTimeoutMs + 1000

/**
 * Tells connected clients that the list of notes has changed.
 *
 * The notes tools live inside a fresh McpServer built for each request, but
 * change notifications go out through the MCP handler created once in
 * index.ts (its `notify` controls). This tiny module joins the two without an
 * import cycle: index.ts hands over the handler's notifier at start-up, and
 * the tools call notesChanged() after a successful write.
 *
 * Only a function is kept here, never note data, so it is safe to hold at
 * module level.
 *
 * From step 4 notes are per user. The notification carries no note ID, title
 * or owner: it only says "the list changed", and the client then calls
 * resources/list, which returns that client's own notes. So nothing about one
 * user's notes reaches another. The SDK's notifier can't address one user, so
 * other users' clients may re-list for nothing; that costs a call, not privacy.
 * (Don't add resourceUpdated(uri) here as it is: it reaches anyone subscribed
 * to that URI, and note://{id} holds no owner, so another user who guessed an
 * ID would learn when that note changed.)
 */

type Notifier = { resourcesChanged(): void };

let notifier: Notifier | undefined;

/** Called once by index.ts with the handler's notify controls. */
export function connectNotifier(next: Notifier): void {
  notifier = next;
}

/**
 * Publishes notifications/resources/list_changed to every open
 * subscriptions/listen stream that asked for it. A no-op when no stream is
 * open, so tools can always call it.
 */
export function notesChanged(): void {
  notifier?.resourcesChanged();
}

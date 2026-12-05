import type { ViewEntry } from "./ViewEntry";

/**
 * Interface for checking if a user has access to view a specific entry.
 * Implement this interface to provide custom access control logic.
 *
 * Synchronous and given only the entry, so every view index (in memory or
 * in SQLite) can apply it to the entries it reads.
 */
export interface IViewEntryAccessCheck {
  /**
   * Check if the user has read access to the provided entry.
   *
   * @param entry The entry to check access for
   * @returns true if the user can see the entry, false otherwise
   */
  isVisible(entry: ViewEntry): boolean;
}

/**
 * Default access check implementation that allows all entries.
 * Use this as a base class or directly when no access control is needed.
 */
export class AllowAllAccessCheck implements IViewEntryAccessCheck {
  isVisible(_entry: ViewEntry): boolean {
    return true;
  }
}

/**
 * Callback-based access check implementation.
 * Allows providing a simple function for access control without implementing the full interface.
 */
export class CallbackAccessCheck implements IViewEntryAccessCheck {
  constructor(private readonly callback: (entry: ViewEntry) => boolean) {}

  isVisible(entry: ViewEntry): boolean {
    return this.callback(entry);
  }
}

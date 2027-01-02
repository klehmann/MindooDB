import { DIRECTORY_DB_ID, USER_DIRECTORY_DB_ID } from "../core/types";
import type { SyncChangeEvent } from "./SyncEventBus";

/**
 * Ends an open event stream when its subscriber loses access.
 *
 * Access is checked when a stream opens, but a stream can stay open for days.
 * So the check runs again with every heartbeat, and right away when the
 * tenant's `directory` or `userdirectory` changes: a removed device, a
 * withdrawn device certificate or a changed policy arrives there.
 */
export class EventStreamAccess {
  private running = false;
  private again = false;
  private stopped = false;

  constructor(
    private readonly tenantId: string,
    /** Whether the subscriber would still be let in; a check that fails ends the stream. */
    private readonly mayStay: () => Promise<boolean>,
    private readonly end: () => void,
  ) {}

  onChange(event: SyncChangeEvent): void {
    if (
      event.tenantId === this.tenantId &&
      event.storeKind === "docs" &&
      (event.dbId === DIRECTORY_DB_ID || event.dbId === USER_DIRECTORY_DB_ID)
    ) {
      this.verify();
    }
  }

  /** At most one check at a time; what changes during it is checked once more afterwards. */
  verify(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    void (async () => {
      try {
        do {
          this.again = false;
          if (!(await this.mayStay().catch(() => false))) {
            if (!this.stopped) this.end();
            return;
          }
        } while (this.again && !this.stopped);
      } finally {
        this.running = false;
      }
    })();
  }

  stop(): void {
    this.stopped = true;
  }
}

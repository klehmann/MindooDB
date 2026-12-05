/**
 * The sync server's side of guest admissions (docs/accesscontrol.md §6.15):
 * whether an admitted guest's key may sign in and keep its token, and what
 * its token may do on the live channel. Everything is in the tenant's
 * `userdirectory` (`pgst_`, `pgrv_`), so the server keeps no state of its own.
 */

import type { GuestAdmissionAuthority } from "../core/appendonlystores/network/AuthenticationService";
import { guestAdmissionEnd, type GuestAdmissionAccess, type GuestAdmissionInfo } from "../core/guestAdmissions";

/** What the service needs from the tenant directory. */
export interface GuestAdmissionDirectory {
  evaluateGuestAdmission?(
    signingKey: string,
    now?: number,
  ): Promise<
    | { ok: true; admission: GuestAdmissionInfo; access: GuestAdmissionAccess }
    | { ok: false; reason: string; admission?: GuestAdmissionInfo }
  >;
}

export class GuestAdmissionService implements GuestAdmissionAuthority {
  constructor(private readonly directory: GuestAdmissionDirectory) {}

  async check(signingPublicKey: string): Promise<{ known: boolean; ok: boolean; admissionId?: string; expiresAt?: number; reason?: string }> {
    if (typeof this.directory.evaluateGuestAdmission !== "function") return { known: false, ok: false };
    const evaluation = await this.directory.evaluateGuestAdmission(signingPublicKey);
    if (evaluation.ok) {
      return { known: true, ok: true, admissionId: evaluation.admission.admissionId, expiresAt: guestAdmissionEnd(evaluation.admission) };
    }
    return evaluation.admission
      ? { known: true, ok: false, admissionId: evaluation.admission.admissionId, reason: evaluation.reason }
      : { known: false, ok: false };
  }

  async isActive(admissionId: string, signingPublicKey: string): Promise<boolean> {
    return (await this.access(admissionId, signingPublicKey)) !== null;
  }

  /** The admission's access now, or null when it no longer holds (or is not this key's). */
  async access(admissionId: string, signingPublicKey: string): Promise<GuestAdmissionAccess | null> {
    if (typeof this.directory.evaluateGuestAdmission !== "function") return null;
    const evaluation = await this.directory.evaluateGuestAdmission(signingPublicKey);
    return evaluation.ok && evaluation.admission.admissionId === admissionId ? evaluation.access : null;
  }
}

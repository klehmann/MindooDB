/**
 * How well a person's User-Key is protected against losing devices
 * (docs/recovery.md §7): how many own devices hold it, and which prepared
 * ways back exist. Apps use this to remind a person who has only one device
 * and nothing else.
 */
import type { BaseMindooTenantDirectory } from "../BaseMindooTenantDirectory";
import type { UserKeyManager } from "../userkeys/UserKeyManager";
import { normalizePublicKeyPem } from "../userkeys/fingerprint";
import type { RecoveryContactsSetup } from "./RecoveryContactsDocument";
import type { RescueDeviceStatus } from "./RecoveryContactsManager";
import type { PaperRescueRecord } from "./PaperRescueDevice";
import { RECOVERY_CONTACTS_THRESHOLD } from "./RecoveryContactsDocument";

export interface RecoveryProtectionState {
  /**
   * Own devices that hold the User-Key now, rescue devices and devices marked
   * for remote wipe left out. `0` when this person has no User-Key yet.
   */
  ownDevices: number;
  /** Whether this device may certify further own devices (device self-grant). */
  selfGrant: boolean;
  /** The recovery contacts setup, or `null` without one. */
  recoveryContacts: {
    status: RescueDeviceStatus;
    /** Contacts named in the setup. */
    contacts: number;
    /** Contacts that are still members of the tenant (an active device on their grant). */
    reachableContacts: number;
  } | null;
  /** Status of the newest paper rescue device, or `null` without one. */
  paperRescue: RescueDeviceStatus | null;
  /**
   * `true` when losing this device would not lose the User-Key: a second own
   * device, active recovery contacts with enough reachable contacts, or an
   * active paper rescue device.
   */
  protected: boolean;
}

/** Inputs, so the computation can be tested without a tenant. */
export interface RecoveryProtectionInputs {
  userKeys: Pick<UserKeyManager, "listOwnDevicesHoldingUserKey">;
  directory: Pick<BaseMindooTenantDirectory, "getUserGrantOverview">;
  selfGrant: () => Promise<boolean>;
  contactsSetup: () => Promise<RecoveryContactsSetup | null>;
  contactsStatus: () => Promise<RescueDeviceStatus | null>;
  paperRecords: () => Promise<PaperRescueRecord[]>;
  paperStatus: () => Promise<RescueDeviceStatus | null>;
}

export async function computeRecoveryProtectionState(
  input: RecoveryProtectionInputs,
): Promise<RecoveryProtectionState> {
  const [devices, selfGrant, setup, contactsStatus, paper, paperStatus] = await Promise.all([
    input.userKeys.listOwnDevicesHoldingUserKey(),
    input.selfGrant().catch(() => false),
    input.contactsSetup().catch(() => null),
    input.contactsStatus().catch(() => null),
    input.paperRecords().catch(() => [] as PaperRescueRecord[]),
    input.paperStatus().catch(() => null),
  ]);

  // Rescue devices hold the User-Key like any device, but no hardware does.
  const rescueKeys = new Set<string>();
  if (setup) rescueKeys.add(normalizePublicKeyPem(setup.payload.rescueDevice.signingPublicKey));
  for (const record of paper) rescueKeys.add(normalizePublicKeyPem(record.payload.rescueDevice.signingPublicKey));
  const ownDevices = devices.filter((d) => !rescueKeys.has(normalizePublicKeyPem(d.signingPublicKey))).length;

  let recoveryContacts: RecoveryProtectionState["recoveryContacts"] = null;
  if (setup && contactsStatus) {
    let reachable = 0;
    for (const contact of setup.payload.contacts) {
      try {
        const overview = await input.directory.getUserGrantOverview(contact.username);
        if (overview.activeDevices.length > 0) reachable += 1;
      } catch {
        // unknown in this replica: not reachable
      }
    }
    recoveryContacts = {
      status: contactsStatus,
      contacts: setup.payload.contacts.length,
      reachableContacts: reachable,
    };
  }

  const contactsProtect =
    recoveryContacts?.status === "active" &&
    recoveryContacts.reachableContacts >= (setup?.payload.threshold ?? RECOVERY_CONTACTS_THRESHOLD);
  const paperProtects = paperStatus === "active";

  return {
    ownDevices,
    selfGrant,
    recoveryContacts,
    paperRescue: paper.length > 0 ? paperStatus : null,
    protected: ownDevices >= 2 || contactsProtect || paperProtects,
  };
}

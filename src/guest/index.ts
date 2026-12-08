/**
 * `mindoodb/guest`: the slim entry point for guests outside a tenant
 * (docs/accesscontrol.md §6.14), e.g. the haven-ext pages.
 *
 * No tenant, no key bag, no directory sync: a guest holds only what the link
 * carries (the ticket's private key, the mailbox's deposit public key or a
 * content key) and the PIN. It signs in ({@link GuestTicketSession}), then
 *
 * - **deposit**: builds a MindooMail message (format version 1) as a sealed
 *   document with exactly one recipient wrap to the mailbox's deposit key,
 *   attachments as chunks in the attachment store, everything signed with the
 *   ticket key, and pushes it ({@link depositGuestMessage});
 * - **read**: fetches the one document of a read ticket and decrypts it with
 *   the symmetric content key from the link ({@link readGuestDocument}).
 *
 * The entry format and the cryptography are MindooDB's own (same helpers as
 * BaseMindooDB), so the owner's client reads a deposit like any other
 * delivery.
 */

export { isGuestWrappedKey, unwrapGuestContentKey, wrapGuestContentKey, type GuestWrappedKey } from "./guestKeyWrap";
export {
  GuestTicketSession,
  createGuestDeviceKey,
  GuestTicketSignInError,
  type GuestTicketSignInOptions,
  type GuestTicketSessionState,
} from "../appendonlystores/network/GuestTicketClient";
export {
  buildGuestDeposit,
  depositGuestDocument,
  depositGuestMessage,
  GUEST_DELIVERY_BY,
  type GuestDeposit,
  type GuestDocumentInput,
  type GuestMessageAttachment,
  type GuestMessageInput,
} from "./guestDeposit";
export { readGuestDocument, decodeGuestContentKey, type GuestDocument, type GuestDocumentAttachment } from "./guestRead";
export { guestTicketDepositPrefix, normalizeGuestTicketPin } from "../core/guestTickets";
export {
  encodeGuestLink,
  decodeGuestLink,
  webCryptoAdapter,
  GUEST_LINK_VERSION,
  type GuestLink,
  type GuestLinkDeposit,
  type GuestLinkMeet,
  type GuestLinkUi,
} from "./guestLink";
export {
  createGuestCallKeys,
  sealForPublicKey,
  openSealedForKey,
  signAsGuest,
  verifyGuestSignature,
  signInAdmittedGuest,
  GuestCallSignInError,
  GuestLiveChannel,
  requestGuestCallToken,
  type GuestCallKeys,
  type GuestCallToken,
  type SealedForKey,
} from "./guestCall";
export { LOBBY_CHANNEL, GUEST_CALL_CHANNEL_REGEX, isLiveSubChannel } from "../core/guestAdmissions";
export { GuestChat, type GuestChatAttachment, type GuestChatDocument, type GuestChatFile } from "./guestChat";

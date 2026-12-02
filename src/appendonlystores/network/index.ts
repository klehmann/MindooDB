// Network synchronization module for MindooDB
// Provides secure network-based ContentAddressedStore implementations

// Types
export type {
  NetworkEncryptedEntry,
  UserPublicKeys,
  NetworkAuthTokenPayload,
  AuthChallenge,
  AuthResult,
  NetworkSyncCapabilities,
} from "../../core/appendonlystores/network/types";
export { NetworkError, NetworkErrorType } from "../../core/appendonlystores/network/types";

// Interfaces
export type { NetworkTransport, NetworkTransportConfig } from "../../core/appendonlystores/network/NetworkTransport";

// Client-side
export { ClientNetworkContentAddressedStore } from "./ClientNetworkContentAddressedStore";

// Guest tickets (docs/accesscontrol.md §6.14): the guest's side
export { GuestTicketSession, GuestTicketSignInError, type GuestTicketSignInOptions } from "./GuestTicketClient";

// Server-side
export { ServerNetworkContentAddressedStore } from "./ServerNetworkContentAddressedStore";

// Authentication
export { AuthenticationService } from "../../core/appendonlystores/network/AuthenticationService";

// Transport implementations
export { HttpTransport } from "./HttpTransport";

// Shared per-server request gate used by every transport
export {
  RequestScheduler,
  getSharedRequestScheduler,
  resetSharedRequestSchedulers,
  type RequestSchedulerOptions,
} from "./RequestScheduler";

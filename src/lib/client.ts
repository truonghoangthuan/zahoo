import { tauriClient } from "./tauri-client";

export type UnlistenFn = () => void;

export type PushPermissionState =
  | "unsupported"
  | "default"
  | "granted"
  | "denied"
  | "ios_install_required";

export type ZahooClient = typeof tauriClient & {
  loadMediaBlob?(uri: string): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
  pushGetState?(): Promise<{ permission: PushPermissionState; subscribed: boolean }>;
  pushSubscribe?(): Promise<boolean>;
  pushUnsubscribe?(): Promise<void>;
  stageBrowserFiles?(files: File[]): Promise<string[]>;
};

export const isPwaClient: boolean = false;

export const zahooClient: ZahooClient = tauriClient;

export {
  extractErrorCode,
  extractErrorMessage,
  handleExternalLinkClick,
} from "./tauri-client";

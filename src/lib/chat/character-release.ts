declare const __SHINO_MOBILE_PROOFS__: Readonly<Record<string, { manifestHash: string; sceneHash: string }>>;

const startupUrl = "/characters/shino-website/startup-mobile.json";
export const mobileProofs = __SHINO_MOBILE_PROOFS__;
export const mobileCharacterRevision = mobileProofs[startupUrl]?.manifestHash ?? "standard";
export const mobileStartup = mobileProofs[startupUrl]
  ? { url: startupUrl, gestureIds: ["greet_v1", "ack_v1"] } : undefined;

import { createBundledModels } from "@tonari/characters/models";

declare const __SHINO_WEBSITE_MOTION__: boolean;
declare const __SHINO_MOBILE_PROOFS__: Readonly<Record<string, { manifestHash: string; sceneHash: string }>>;

const base = createBundledModels("/characters/avatars").find(({ id }) => id === "shino")!;
const path = "/characters/shino-website";
const foldTiming = { entry: .6, gesture: 2.65, release: 1.5, exit: .6 } as const;
export const foldHoldTiming = __SHINO_WEBSITE_MOTION__ ? {
  cross_arms_v1: {
    duration: foldTiming.entry + foldTiming.gesture,
    hold: foldTiming.entry + foldTiming.gesture * .6875,
    release: foldTiming.release,
  },
} : undefined;

export const shinoModel = {
  ...base,
  ...(__SHINO_WEBSITE_MOTION__ ? {
    modelUrl: "/characters/avatars/shino-fold.vrm",
    preparedGesturesUrl: path + "/fold.parts.json",
    cupPlacementGesturesUrl: path + "/fold.parts.json",
    originalPreparedVariant: { modelUrl: base.modelUrl, gesturesUrl: path + "/other.parts.json" },
  } : {}),
};

export const mobileShinoModel = {
  ...shinoModel,
  preparedGesturesUrl: path + "/fold-mobile.json",
  cupPlacementGesturesUrl: path + "/fold-mobile.json",
  originalPreparedVariant: { modelUrl: base.modelUrl, gesturesUrl: path + "/other-mobile.json" },
};

const startupUrl = path + "/startup-mobile.json";
export const mobileProofs = __SHINO_MOBILE_PROOFS__;
export const mobileStartup = mobileProofs[startupUrl]
  ? { url: startupUrl, gestureIds: ["greet_v1", "ack_v1"] } : undefined;

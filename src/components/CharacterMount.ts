import { createElement, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AvatarStage, createStudyRoom } from "@tonari/characters/react";
import { armFoldTags, gestureLibrary, internalIntents, palmsTogetherGesture, publicIntents, type Intent, type Mood } from "@tonari/characters/gestures";
import { mobileProofs, mobileStartup } from "../lib/chat/character-release";
import { characterEvents } from "../lib/chat/character-events";
import { ShinoMotion } from "../lib/chat/shino-motion";
import { isCuratedHoldTag } from "../lib/chat/tags";
import { shinoModel, mobileShinoModel, foldHoldTiming } from "./shino-prepared-model";

const seatedAnimationUrl = "/characters/animations/study-seated.vrma";
const knownIntents = new Set<Intent>([...publicIntents, ...internalIntents]);
const moods = new Set<Mood>(["neutral", "focused", "happy", "concerned", "relaxed"]);
declare const __SHINO_PREPARED_EXIT_SECONDS__: Readonly<Record<string, number>>;

const createShinoMotion = (progressive = false) => new ShinoMotion(__SHINO_PREPARED_EXIT_SECONDS__, {
  ...(Object.hasOwn(__SHINO_PREPARED_EXIT_SECONDS__, palmsTogetherGesture.id)
    ? { gestures: [...gestureLibrary, palmsTogetherGesture] } : {}),
  ...(foldHoldTiming ? { preparedHoldTiming: foldHoldTiming } : {}),
}, progressive);
const avatarMood = (value: Mood): ComponentProps<typeof AvatarStage>["mood"] =>
  value === "happy" ? "happy" : value === "focused" || value === "concerned" ? "thinking"
    : value === "relaxed" ? "encourage" : "neutral";

type TagDetail = { kind?: string; name?: string; strength?: number; variation?: "gentle" };
type SpeechDetail = { analyser?: AnalyserNode };

function CharacterView({ slot, pending, lowMemory, onMobileFailure }: {
  slot: HTMLElement;
  pending: Event[];
  lowMemory: boolean;
  onMobileFailure?: () => void;
}) {
  const progressive = lowMemory ? mobileStartup : undefined;
  const [motion, setMotion] = useState(() => createShinoMotion(!!progressive));
  const audioLevel = useRef(0);
  const analyser = useRef<AnalyserNode | undefined>(undefined);
  const loadedOnce = useRef(false);
  const [active, setActive] = useState(
    slot.dataset.mode === "page" || slot.closest("dialog")?.open === true,
  );
  const [unavailable, setUnavailable] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [mood, setMood] = useState<Mood>("neutral");
  const initialEvents = useRef(pending);

  useLayoutEffect(() => {
    let replyInProgress = false;
    let voicePending = false;
    let interrupted = false;
    const settleMood = () => {
      if ("setMood" in motion && typeof motion.setMood === "function") motion.setMood("relaxed");
      setMood("relaxed");
    };
    const updateReplyState = () => {
      const inProgress = !interrupted && (replyInProgress || voicePending);
      setSpeaking(inProgress);
      if (!inProgress) {
        motion.releaseHolds();
        settleMood();
      }
    };
    const onOpen = (event: Event) => {
      if ((event as CustomEvent<{ slot?: HTMLElement }>).detail?.slot !== slot) return;
      if (unavailable) slot.dataset.characterState = "unavailable";
      else if (!loadedOnce.current) slot.dataset.characterState = "loading";
      setActive(true);
    };
    const onClose = () => {
      if (slot.dataset.mode !== "page") {
        setActive(false);
        setSpeaking(false);
        delete slot.dataset.characterLoaded;
        delete slot.dataset.characterState;
        loadedOnce.current = false;
        analyser.current = undefined;
        audioLevel.current = 0;
        setMotion(() => createShinoMotion(!!progressive));
        setMood("relaxed");
      }
    };
    const onTag = (event: Event) => {
      if (interrupted) return;
      const detail = (event as CustomEvent<TagDetail>).detail;
      if (detail?.kind === "emo" && moods.has(detail.name as Mood)) {
        setMood(detail.name as Mood);
      } else if (detail?.kind === "act" && armFoldTags.includes(detail.name as (typeof armFoldTags)[number])) {
        motion.hold(detail.name as (typeof armFoldTags)[number]);
      } else if (detail?.kind === "act" && isCuratedHoldTag(detail.name)) {
        motion.hold(detail.name);
      } else if (detail?.kind === "act" && knownIntents.has(detail.name as Intent)) {
        motion.enqueue(detail.name as Intent, detail.name === "take_break" ? detail.variation : undefined);
      }
    };
    const onReplyStart = () => {
      replyInProgress = true;
      interrupted = false;
      motion.clearListeningCues();
      setSpeaking(true);
    };
    const onReplyEnd = () => {
      replyInProgress = false;
      updateReplyState();
    };
    const onSpeechStart = (event: Event) => {
      if (interrupted) return;
      analyser.current = (event as CustomEvent<SpeechDetail>).detail?.analyser;
      setSpeaking(true);
    };
    const onSpeechEnd = () => {
      analyser.current = undefined;
      audioLevel.current = 0;
    };
    const onVoicePending = (event: Event) => {
      voicePending = (event as CustomEvent<boolean>).detail;
      updateReplyState();
    };
    const onBackchannel = () => motion.enqueueListeningCue();
    const handlers: Record<(typeof characterEvents)[number], (event: Event) => void> = {
      "chat:open": onOpen,
      "chat:close": onClose,
      "chat:tag": onTag,
      "chat:reply-start": onReplyStart,
      "chat:reply-end": onReplyEnd,
      "character:speech-start": onSpeechStart,
      "character:speech-end": onSpeechEnd,
      "character:voice-pending": onVoicePending,
      "voice:backchannel": onBackchannel,
      "voice:nod": onBackchannel,
      "voice:barge-in": () => {
        interrupted = true;
        onSpeechEnd();
        motion.interruptReply();
        updateReplyState();
      },
    };
    for (const name of characterEvents) window.addEventListener(name, handlers[name]);
    for (const event of initialEvents.current.splice(0)) handlers[event.type as keyof typeof handlers](event);
    return () => {
      for (const name of characterEvents) window.removeEventListener(name, handlers[name]);
    };
  }, [motion, progressive, slot, unavailable]);

  useEffect(() => {
    if (!active || !speaking) return;
    let frame = 0;
    let samples = new Uint8Array(0);
    const update = () => {
      const node = analyser.current;
      if (node && samples.length !== node.fftSize) samples = new Uint8Array(node.fftSize);
      if (node && samples.length > 0) {
        node.getByteTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) {
          const value = (sample - 128) / 128;
          sum += value * value;
        }
        audioLevel.current = Math.min(1, Math.sqrt(sum / samples.length) * 4);
      } else audioLevel.current = 0;
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [active, speaking]);

  if (!active || unavailable) return null;
  const stageProps = {
    model: lowMemory ? mobileShinoModel : shinoModel,
    lowMemory,
    mobileStartup: progressive,
    mobileProofs: lowMemory ? mobileProofs : undefined,
    onUnavailable: () => {
      onMobileFailure?.();
      setUnavailable(true);
      delete slot.dataset.characterLoaded;
      slot.dataset.characterState = "unavailable";
    },
    seatedAnimationUrl,
    createRoom: createStudyRoom,
    motion,
    speaking,
    audioLevel,
    mood: avatarMood(mood),
    idleMotion: true,
    reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    phase: "conversation" as const,
    debug: { preparedPreviewGestureIds: Object.keys(__SHINO_PREPARED_EXIT_SECONDS__) },
    onFrameDiagnostic: ({ renderSafe }: { renderSafe: boolean }) => {
      if (loadedOnce.current || !renderSafe) return;
      loadedOnce.current = true;
      slot.dataset.characterLoaded = "";
      delete slot.dataset.characterState;
      window.dispatchEvent(new CustomEvent("character:loaded"));
    },
  };
  return createElement("div", { className: "chat-character-renderer" }, createElement(AvatarStage, stageProps));
}

export function mountCharacter(slot: HTMLElement, pending: Event[], lowMemory: boolean, onMobileFailure?: () => void) {
  if (!("preparedFramesOnly" in AvatarStage) || AvatarStage.preparedFramesOnly !== true) {
    throw new Error("The shared avatar stage does not support certified Shino playback");
  }
  const host = slot.querySelector<HTMLElement>("[data-character-mount]");
  if (!host) throw new Error("The Shino mount element is missing");
  const root = createRoot(host);
  flushSync(() => root.render(createElement(CharacterView, { slot, pending, lowMemory, onMobileFailure })));
  return () => root.unmount();
}

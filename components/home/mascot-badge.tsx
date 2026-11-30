"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Environment, useGLTF } from "@react-three/drei";
import { AnimatePresence, motion } from "framer-motion";
import * as THREE from "three";
import { SkeletonUtils } from "three-stdlib";
import { useCursorContext } from "@/components/CursorContext";

const MODEL_URL = "/TuananhDo_Portfolio/models/mascot.glb";
const HEIGHT = 1.75;

// What the mascot says in each part of the page (first line on arrival, others while you stay)
const LINES: Record<string, string[]> = {
  works: [
    "These are the projects I'm proudest of 👇",
    "Click a card to open the case study ↗",
    "The Factory one runs a whole team of AI agents 🤖",
  ],
  stack: ["My daily toolbox 🧰", "React or Next.js? Both, obviously 🤓", "Java Spring Boot on the backend ☕"],
  footer: ["Let's build something together! 📬", "Say hi — I reply fast ⚡", "Thanks for scrolling all the way 🙌"],
};
const POKE_LINES = ["Hehe, that tickles 😄", "Hi there! 👋", "Boop!", "Yes? 👀"];
const HIT_LINES = ["Hey! Stop it 😤", "Ouch, ouch! 🛡️", "Not the glasses! 😵"];
const QUIPS = ["Ooh, {t}! 👀", "{t} — this one was fun to build", "Check out {t} ↗", "{t}? Good pick 😎"];

const CLIP = {
  idle: "Idle_7",
  walk: "Walking",
  run: "Running",
  hello: "Wave_for_Help",
  agree: "Agree_Gesture",
  cheer: "Cheer_with_Both_Hands",
  block: "Block5",
  lookAround: "Look_Around_Dumbfounded",
};

const AY = new THREE.Vector3(0, 1, 0);
const AX = new THREE.Vector3(1, 0, 0);
const qa = (axis: THREE.Vector3, a: number) => new THREE.Quaternion().setFromAxisAngle(axis, a);
const damp = THREE.MathUtils.damp;
const pickLine = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

type Cue = { clip: string; id: number; target: "badge" | "footer" };

// survives the badge being unmounted while the hero is on screen
let lastWaveAt = -Infinity;

// ---- the character inside the circle ------------------------------------------------
type ActorProps = {
  who: "badge" | "footer";
  visible: boolean;
  cue: Cue | null;
  enterFrom: number; // +1 = runs in from the right, -1 = from the left
  exitTo: number; // +1 = runs out to the right, -1 = to the left
  edge: number; // off-screen x distance
  lookY: number; // camera target height
  headFrac: number; // where the head sits in the canvas (0 = top)
  greet: "wave" | "cheer";
  speed: number; // run speed in scene units / s
};

function BadgeModel({ who, visible, cue, enterFrom, exitTo, edge, lookY, headFrac, greet, speed }: ActorProps) {
  const { scene, animations } = useGLTF(MODEL_URL);
  const { camera, gl } = useThree();
  const groupRef = useRef<THREE.Group>(null);

  const model = useMemo(() => {
    const m = SkeletonUtils.clone(scene) as THREE.Group;
    m.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(m);
    const size = box.getSize(new THREE.Vector3());
    const s = HEIGHT / size.y;
    const c = box.getCenter(new THREE.Vector3());
    m.scale.setScalar(s);
    m.position.set(-c.x * s, -box.min.y * s, -c.z * s);
    m.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.frustumCulled = false;
    });
    m.updateMatrixWorld(true);
    return m;
  }, [scene]);

  const mixer = useMemo(() => new THREE.AnimationMixer(model), [model]);
  const actions = useMemo(() => {
    const map = new Map<string, THREE.AnimationAction>();
    for (const clip of animations) map.set(clip.name, mixer.clipAction(clip));
    return map;
  }, [animations, mixer]);

  const face = useMemo(() => {
    const bones = new Map<string, { bone: THREE.Bone; restWorld: THREE.Quaternion; restWorldInv: THREE.Quaternion }>();
    const modelInv = model.getWorldQuaternion(new THREE.Quaternion()).invert();
    const eyes: { obj: THREE.Object3D; axis: "x" | "y" | "z"; base: number }[] = [];
    model.traverse((o) => {
      if ((o as THREE.Bone).isBone) {
        const w = o.getWorldQuaternion(new THREE.Quaternion()).premultiply(modelInv);
        bones.set(o.name.replace(/^mixamorig:?/, ""), { bone: o as THREE.Bone, restWorld: w, restWorldInv: w.clone().invert() });
      }
      if (/^Eye_[LR]$/.test(o.name)) {
        const e = new THREE.Matrix4().extractRotation(o.matrixWorld).elements;
        const ups = [Math.abs(e[1]), Math.abs(e[5]), Math.abs(e[9])];
        const axis = (["x", "y", "z"] as const)[ups.indexOf(Math.max(...ups))];
        eyes.push({ obj: o, axis, base: o.scale[axis] });
      }
    });
    return { bones, eyes };
  }, [model]);

  const st = useRef({
    t: 0,
    cur: null as THREE.AnimationAction | null,
    curName: "",
    endAt: Infinity,
    phase: "out" as "out" | "walkin" | "here" | "leaving",
    x: edge,
    yaw: -Math.PI / 2,
    blinkAt: 2,
    rect: null as DOMRect | null,
    rectAt: 0,
    blinkT: -1,
    pointer: new THREE.Vector2(-9999, -9999), // client px
    lastCue: 0,
  });

  const play = (name: string, once = false, fade = 0.35, maxDur?: number) => {
    const s = st.current;
    const a = actions.get(name);
    if (!a) return;
    if (s.cur === a && !once) return;
    a.reset();
    a.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    a.clampWhenFinished = true;
    a.fadeIn(fade).play();
    if (s.cur && s.cur !== a) s.cur.fadeOut(fade);
    s.cur = a;
    s.curName = name;
    s.endAt = once ? s.t + (maxDur ?? a.getClip().duration - 0.3) : Infinity;
  };

  useEffect(() => {
    camera.lookAt(0, lookY, 0);
  }, [camera, lookY]);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      st.current.pointer.set(e.clientX, e.clientY);
    };
    window.addEventListener("pointermove", move, { passive: true });
    play(CLIP.idle, false, 0);
    return () => {
      window.removeEventListener("pointermove", move);
      mixer.stopAllAction();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mixer]);

  // play gestures requested by the page (section changes, pokes)
  useEffect(() => {
    const s = st.current;
    if (!cue || cue.id === s.lastCue || cue.target !== who) return;
    s.lastCue = cue.id;
    if (s.phase !== "here") return;
    const maxDur = cue.clip === CLIP.agree ? 2.8 : cue.clip === CLIP.lookAround ? 4 : undefined;
    play(cue.clip, true, 0.3, maxDur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cue]);

  useFrame((_, delta) => {
    const s = st.current;
    const dt = Math.min(delta, 1 / 30);
    s.t += dt;

    // entrance: run in from one side, turn to the viewer, greet.
    // exit: run out to the other side, then the container fades.
    if (visible && (s.phase === "out" || s.phase === "leaving")) {
      if (s.phase === "out") {
        s.x = enterFrom * edge;
        s.yaw = -enterFrom * (Math.PI / 2);
      }
      s.phase = "walkin";
      play(CLIP.run, false, 0.12);
    }
    if (!visible && (s.phase === "here" || s.phase === "walkin")) {
      s.phase = "leaving";
      play(CLIP.run, false, 0.12);
    }
    if (s.phase === "leaving") {
      const target = exitTo * edge;
      s.x += Math.sign(target - s.x) * Math.min(Math.abs(target - s.x), speed * dt);
      if (Math.abs(s.x - target) < 0.001) s.phase = "out";
    }
    if (s.phase === "walkin") {
      s.x -= Math.sign(s.x) * Math.min(Math.abs(s.x), speed * dt);
      if (Math.abs(s.x) <= 0.001) {
        s.x = 0;
        s.phase = "here";
        if (greet === "cheer") {
          play(CLIP.cheer, true, 0.3);
        } else if (performance.now() - lastWaveAt > 30000) {
          // wave hello on arrival (not again if it was just a quick scroll up/down)
          lastWaveAt = performance.now();
          play(CLIP.hello, false, 0.3);
          s.endAt = s.t + 2.4; // short looping wave
        } else play(CLIP.idle, false, 0.35);
      }
    }
    if (s.phase === "here" && s.t >= s.endAt) {
      s.endAt = Infinity;
      play(CLIP.idle, false, 0.45);
    }
    const yawTarget =
      s.phase === "walkin" ? -Math.sign(s.x || enterFrom) * (Math.PI / 2) : s.phase === "leaving" ? exitTo * (Math.PI / 2) : 0;
    if (s.phase !== "out") s.yaw = damp(s.yaw, yawTarget, s.phase === "leaving" ? 14 : 8, dt);

    if (groupRef.current) {
      groupRef.current.position.x = s.x;
      groupRef.current.rotation.y = s.yaw;
    }

    mixer.update(dt);

    // look at the cursor (relative to where this canvas sits on the page)
    const head = face.bones.get("Head");
    const neck = face.bones.get("Neck");
    if (head && neck && s.phase === "here" && s.pointer.x > -9000) {
      if (!s.rect || s.t - s.rectAt > 0.4) {
        s.rect = gl.domElement.getBoundingClientRect();
        s.rectAt = s.t;
      }
      const r = s.rect;
      const dx = (s.pointer.x - (r.left + r.width / 2)) / (window.innerWidth / 2);
      const dy = (s.pointer.y - (r.top + r.height * headFrac)) / (window.innerHeight / 2);
      const yaw = THREE.MathUtils.clamp(dx * 0.9, -0.7, 0.7);
      const pitch = THREE.MathUtils.clamp(dy * 0.5, -0.35, 0.35);
      for (const [rb, k] of [
        [neck, 0.35],
        [head, 0.65],
      ] as const) {
        const w = qa(AY, yaw * k).multiply(qa(AX, pitch * k));
        const off = rb.restWorldInv.clone().multiply(w).multiply(rb.restWorld);
        rb.bone.quaternion.multiply(off);
      }
    }

    // blink
    if (s.blinkT < 0 && s.t >= s.blinkAt) {
      s.blinkT = 0;
      s.blinkAt = s.t + (Math.random() < 0.2 ? 0.25 : 2.2 + Math.random() * 3.3);
    }
    let open = 1;
    if (s.blinkT >= 0) {
      s.blinkT += dt;
      const k = s.blinkT / 0.16;
      open = 1 - Math.sin(Math.min(k, 1) * Math.PI) * 0.92;
      if (k >= 1) s.blinkT = -1;
    }
    if (s.curName === CLIP.block) open = 0.25;
    for (const e of face.eyes) e.obj.scale[e.axis] = e.base * Math.max(0.06, open);
  });

  return (
    <group ref={groupRef}>
      <primitive object={model} />
    </group>
  );
}

// ---- speech bubble -----------------------------------------------------------------------
function Bubble({ line, className }: { line: { text: string; id: number } | null; className: string }) {
  return (
    <div className={`pointer-events-none absolute z-10 w-max max-w-[min(260px,60vw)] ${className}`}>
      <AnimatePresence mode="wait">
        {line && (
          <motion.div
            key={line.id}
            initial={{ opacity: 0, y: 8, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.95 }}
            transition={{ duration: 0.22 }}
            className="relative rounded-2xl rounded-bl-sm bg-white px-3.5 py-2 text-xs font-medium leading-snug text-black shadow-[0_8px_30px_rgba(0,0,0,0.45)] md:text-sm"
          >
            {line.text}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const Lights = () => (
  <>
    <hemisphereLight args={["#dfe8ff", "#1a1410", 0.6]} />
    <directionalLight position={[2, 3, 3]} intensity={2} color="#fff3e4" />
    <directionalLight position={[-3, 2, -2]} intensity={2} color="#9ec5ff" />
    <directionalLight position={[3, 2, -3]} intensity={1.1} color="#ffc49c" />
  </>
);

// ---- the fixed corner badge + the footer guest appearance ---------------------------------
export default function MascotBadge() {
  const { animateCursor } = useCursorContext();
  const [badgeOn, setBadgeOn] = useState(false);
  const [footerOn, setFooterOn] = useState(false);
  // stay mounted/rendering a moment after turning off so the character can run out first
  const [badgeLinger, setBadgeLinger] = useState(false);
  const [footerLinger, setFooterLinger] = useState(false);
  const badgePresent = badgeOn || badgeLinger;
  const footerPresent = footerOn || footerLinger;
  // which way the badge character runs (it leaves left towards the footer, comes back from the left)
  const [badgeDir, setBadgeDir] = useState({ enter: 1, exit: 1 });
  const [line, setLine] = useState<{ text: string; id: number } | null>(null);
  const [cue, setCue] = useState<Cue | null>(null);
  const [footerEl, setFooterEl] = useState<HTMLElement | null>(null);
  const footerSpot = useRef<HTMLDivElement>(null);
  const ref = useRef({
    badge: false,
    footer: false,
    badgeTimer: 0,
    footerTimer: 0,
    section: "",
    lineIdx: 0,
    hideTimer: 0,
    nextLine: 0,
    hits: [] as number[],
    id: 0,
  });

  const say = (text: string, ms = 4200) => {
    const r = ref.current;
    r.id += 1;
    setLine({ text, id: r.id });
    window.clearTimeout(r.hideTimer);
    r.hideTimer = window.setTimeout(() => setLine(null), ms);
  };
  const gesture = (clip: string, target: "badge" | "footer") => {
    ref.current.id += 1;
    setCue({ clip, id: ref.current.id, target });
  };

  // the footer lives in the shared layout: render the guest appearance inside it
  useEffect(() => {
    const f = document.getElementById("footer");
    if (!f) return;
    if (getComputedStyle(f).position === "static") f.style.position = "relative";
    const id = window.requestAnimationFrame(() => setFooterEl(f));
    return () => window.cancelAnimationFrame(id);
  }, []);

  // which mascot is on stage + which section is on screen
  useEffect(() => {
    const r = ref.current;
    const check = () => {
      const vh = window.innerHeight;
      const hr = document.getElementById("hero")?.getBoundingClientRect();
      const fr = document.getElementById("footer")?.getBoundingClientRect();
      const pastHero = !hr || hr.bottom < vh * 0.5;
      const desktop = window.innerWidth >= 768;
      // the badge leaves as soon as the footer touches the bottom of the screen;
      // the footer guest runs in once its spot (bottom-right of the footer) is on screen
      const inFooter = desktop && !!fr && fr.top < vh - 4;
      const spot = footerSpot.current?.getBoundingClientRect();
      const badge = pastHero && !inFooter;
      const footer = pastHero && inFooter && !!spot && spot.top + spot.height * 0.35 < vh;

      if (badge !== r.badge) {
        if (!badge) {
          setBadgeLinger(true);
          window.clearTimeout(r.badgeTimer);
          r.badgeTimer = window.setTimeout(() => setBadgeLinger(false), 450);
        }
        // leaving towards the footer -> run left; leaving towards the hero -> run right
        // coming back from the footer -> run in from the left; from the hero -> from the right
        setBadgeDir((d) => (badge ? { ...d, enter: r.footer ? -1 : 1 } : { ...d, exit: footer ? -1 : 1 }));
        r.badge = badge;
        setBadgeOn(badge);
      }
      if (footer !== r.footer) {
        if (!footer) {
          setFooterLinger(true);
          window.clearTimeout(r.footerTimer);
          r.footerTimer = window.setTimeout(() => setFooterLinger(false), 700);
        }
        r.footer = footer;
        setFooterOn(footer);
      }

      if (!pastHero) {
        r.section = "";
        return;
      }
      const mid = vh * 0.5;
      let current = "";
      for (const id of ["works", "stack", "footer"]) {
        const el = document.getElementById(id);
        if (!el) continue;
        const b = el.getBoundingClientRect();
        if (b.top <= mid && b.bottom >= mid * 0.6) current = id;
      }
      if (inFooter) current = "footer";
      const target = footer ? "footer" : "badge";
      if (current && current !== r.section) {
        r.section = current;
        r.lineIdx = 0;
        r.nextLine = performance.now() + 6500;
        const first = LINES[current][0];
        window.setTimeout(() => say(first), inFooter ? 1100 : 350);
        if (current !== "footer") gesture(current === "stack" ? CLIP.lookAround : CLIP.agree, target);
      } else if (current && performance.now() > r.nextLine) {
        // keep chatting while the visitor stays in the same section
        r.lineIdx = (r.lineIdx + 1) % LINES[current].length;
        r.nextLine = performance.now() + 7000;
        say(LINES[current][r.lineIdx]);
      }
    };
    check();
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    const iv = window.setInterval(check, 700);
    return () => {
      window.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
      window.clearInterval(iv);
      window.clearTimeout(r.hideTimer);
    };
     
  }, []);

  // hovering a project card -> comment on it
  useEffect(() => {
    let last: Element | null = null;
    let lastAt = 0;
    const over = (e: PointerEvent) => {
      const card = (e.target as Element | null)?.closest?.('a[href^="/projects/"]');
      if (!card || card === last || performance.now() - lastAt < 1500) return;
      last = card;
      lastAt = performance.now();
      const title = card.querySelector("h3")?.textContent?.trim();
      if (!title) return;
      const t = title.length > 28 ? title.slice(0, 26) + "…" : title;
      say(pickLine(QUIPS).replace("{t}", t), 3500);
      ref.current.nextLine = performance.now() + 6000;
    };
    document.addEventListener("pointerover", over, { passive: true });
    return () => document.removeEventListener("pointerover", over);
     
  }, []);

  const onPoke = (target: "badge" | "footer") => {
    const r = ref.current;
    const now = performance.now();
    r.hits = r.hits.filter((h) => now - h < 1400);
    r.hits.push(now);
    r.nextLine = now + 6000;
    if (r.hits.length >= 3) {
      gesture(CLIP.block, target);
      say(pickLine(HIT_LINES), 2500);
    } else {
      gesture(Math.random() < 0.5 ? CLIP.agree : CLIP.cheer, target);
      say(pickLine(POKE_LINES), 2800);
    }
  };

  const hover = {
    onMouseEnter: () => animateCursor("avatarHover", "POKE"),
    onMouseLeave: () => animateCursor("cursorEnter"),
  };

  return (
    <>
      <motion.div
        className={`fixed bottom-4 left-4 z-40 md:bottom-6 md:left-6 ${badgePresent ? "" : "pointer-events-none"}`}
        initial={false}
        animate={badgePresent ? { opacity: 1, scale: 1, y: 0 } : { opacity: 0, scale: 0.6, y: 30 }}
        transition={{ type: "spring", stiffness: 260, damping: 22 }}
      >
        <Bubble line={badgeOn ? line : null} className="bottom-[96%] left-[66%]" />
        <button
          type="button"
          aria-label="Poke the mascot"
          onClick={() => onPoke("badge")}
          {...hover}
          className="relative block h-24 w-24 overflow-hidden rounded-full border border-white/20 bg-[radial-gradient(circle_at_50%_35%,#2a2a2e,#0b0b0d_70%)] shadow-[0_10px_40px_rgba(0,0,0,0.6)] ring-1 ring-white/5 transition-transform hover:scale-105 md:h-36 md:w-36"
        >
          <Canvas
            camera={{ position: [0, 1.52, 1.6], fov: 28 }}
            dpr={[1, 2]}
            frameloop={badgePresent ? "always" : "never"}
            resize={{ offsetSize: true, scroll: false }}
            gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
            className="pointer-events-none"
          >
            <Lights />
            <Suspense fallback={null}>
              <BadgeModel
                who="badge"
                visible={badgeOn}
                cue={cue}
                enterFrom={badgeDir.enter}
                exitTo={badgeDir.exit}
                edge={0.8}
                lookY={1.5}
                headFrac={0.45}
                greet="wave"
                speed={1.7}
              />
              <Environment preset="city" environmentIntensity={0.4} />
            </Suspense>
          </Canvas>
        </button>
      </motion.div>

      {footerEl &&
        createPortal(
          <div
            ref={footerSpot}
            className={`absolute right-0 bottom-0 hidden h-[min(88%,640px)] w-[34vw] max-w-[520px] md:block ${
              footerPresent ? "" : "pointer-events-none"
            }`}
          >
            <Bubble line={footerOn ? line : null} className="top-[2%] left-[8%]" />
            <button
              type="button"
              aria-label="Poke the mascot"
              onClick={() => onPoke("footer")}
              {...hover}
              className="absolute inset-x-[25%] top-[10%] bottom-0 z-[1] cursor-pointer"
            />
            <Canvas
              camera={{ position: [0, 0.95, 4.3], fov: 30 }}
              dpr={[1, 1.75]}
              frameloop={footerPresent ? "always" : "never"}
              resize={{ offsetSize: true, scroll: false }}
              gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
              className="pointer-events-none"
            >
              <Lights />
              <Suspense fallback={null}>
                <BadgeModel
                  who="footer"
                  visible={footerOn}
                  cue={cue}
                  enterFrom={1}
                  exitTo={1}
                  edge={1.6}
                  lookY={0.9}
                  headFrac={0.18}
                  greet="cheer"
                  speed={2.4}
                />
                <Environment preset="city" environmentIntensity={0.4} />
              </Suspense>
            </Canvas>
          </div>,
          footerEl,
        )}
    </>
  );
}

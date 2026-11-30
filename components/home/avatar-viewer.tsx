"use client";

import { useEffect, useMemo, useRef } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { useGLTF } from "@react-three/drei";
import * as THREE from "three";
import { SkeletonUtils } from "three-stdlib";
import { useCursorContext } from "@/components/CursorContext";

const MODEL_URL = "/TuananhDo_Portfolio/models/mascot.glb";
const HEIGHT = 1.75; // character height in scene units (feet at y = 0)
const GRAVITY = 15;

// Animation clips baked into mascot.glb (Meshy / Mixamo skeleton)
const CLIP = {
  idle: "Idle_7",
  hello: "Big_Wave_Hello",
  walk: "Walking",
  run: "Running",
  block: "Block5",
  fall: "Climb_Attempt_and_Fall_2",
  agree: "Agree_Gesture",
  cheer: "Cheer_with_Both_Hands",
  backflip: "Backflip",
  spell: "Charged_Spell_Cast_1",
  lookAround: "Look_Around_Dumbfounded",
  jacks: "jumping_jacks",
  stroll: "Walk_Slowly_and_Look_Around",
} as const;
type ClipName = (typeof CLIP)[keyof typeof CLIP];

type Mode = "idle" | "action" | "drag" | "air" | "fallen" | "getup" | "walk" | "away";

type BoneRig = {
  bone: THREE.Bone;
  restLocal: THREE.Quaternion;
  restWorld: THREE.Quaternion;
  restWorldInv: THREE.Quaternion;
};

const AX = new THREE.Vector3(1, 0, 0);
const AY = new THREE.Vector3(0, 1, 0);
const AZ = new THREE.Vector3(0, 0, 1);
const qa = (axis: THREE.Vector3, a: number) => new THREE.Quaternion().setFromAxisAngle(axis, a);
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(arr: readonly T[], not?: T) => {
  const list = arr.length > 1 && not !== undefined ? arr.filter((x) => x !== not) : arr;
  return list[Math.floor(Math.random() * list.length)];
};
const damp = THREE.MathUtils.damp;

const BORED: { clip: ClipName; maxDur?: number; loop?: boolean }[] = [
  { clip: CLIP.lookAround, maxDur: 6.3 },
  { clip: CLIP.jacks, loop: true, maxDur: 3.4 },
  { clip: CLIP.stroll, loop: true, maxDur: 7 },
];
const POKES: { clip: ClipName; maxDur?: number }[] = [
  { clip: CLIP.agree, maxDur: 3.2 },
  { clip: CLIP.cheer },
];

export function AvatarModel() {
  const { animateCursor } = useCursorContext();
  const { scene, animations } = useGLTF(MODEL_URL);
  const { gl, camera, raycaster } = useThree();

  const rootRef = useRef<THREE.Group>(null); // world position
  const pivotRef = useRef<THREE.Group>(null); // tilt / spin around the body centre
  const innerRef = useRef<THREE.Group>(null); // squash
  const yawRef = useRef<THREE.Group>(null); // which way the body faces
  const proxyRef = useRef<THREE.Mesh>(null); // invisible hit area that follows the body

  // ---- model setup -----------------------------------------------------------
  const model = useMemo(() => {
    const m = SkeletonUtils.clone(scene) as THREE.Group;
    m.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(m);
    const size = box.getSize(new THREE.Vector3());
    const s = HEIGHT / size.y;
    m.scale.setScalar(s);
    const c = box.getCenter(new THREE.Vector3());
    m.position.set(-c.x * s, -box.min.y * s, -c.z * s);
    m.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        o.frustumCulled = false; // skinned bounds don't follow the animation
      }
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

  // bones (rest pose captured before any clip plays) + eyes / mouth
  const rig = useMemo(() => {
    const bones = new Map<string, BoneRig>();
    model.updateMatrixWorld(true);
    const modelInv = model.getWorldQuaternion(new THREE.Quaternion()).invert();
    model.traverse((o) => {
      if ((o as THREE.Bone).isBone) {
        const b = o as THREE.Bone;
        const w = b.getWorldQuaternion(new THREE.Quaternion()).premultiply(modelInv);
        bones.set(b.name.replace(/^mixamorig:?/, ""), {
          bone: b,
          restLocal: b.quaternion.clone(),
          restWorld: w,
          restWorldInv: w.clone().invert(),
        });
      }
    });
    // eye meshes: find the local axis that points up so we can squash them to blink
    const eyes: { obj: THREE.Object3D; axis: "x" | "y" | "z"; base: THREE.Vector3 }[] = [];
    let mouth: { obj: THREE.Object3D; base: THREE.Vector3 } | null = null;
    model.traverse((o) => {
      if (/^Eye_[LR]$/.test(o.name)) {
        const e = new THREE.Matrix4().extractRotation(o.matrixWorld).elements;
        const ups = [Math.abs(e[1]), Math.abs(e[5]), Math.abs(e[9])]; // y-component of each local axis
        const i = ups.indexOf(Math.max(...ups));
        eyes.push({ obj: o, axis: (["x", "y", "z"] as const)[i], base: o.scale.clone() });
      }
      if (o.name === "Mouth") mouth = { obj: o, base: o.scale.clone() };
    });
    return { bones, eyes, mouth: mouth as { obj: THREE.Object3D; base: THREE.Vector3 } | null };
  }, [model]);

  // ---- behaviour state --------------------------------------------------------
  const st = useRef({
    t: 0,
    mode: "idle" as Mode,
    cur: null as THREE.AnimationAction | null,
    curName: "",
    actionEnd: Infinity,
    onDone: null as null | (() => void),
    pos: new THREE.Vector3(0, 0, 0),
    vel: new THREE.Vector3(),
    yaw: 0,
    yawTarget: 0,
    tilt: 0,
    spin: 0,
    spinVel: 0,
    squash: 1,
    squashVel: 0,
    dangleW: 0,
    lookW: 1,
    lookYaw: 0,
    lookPitch: 0,
    peakY: 0,
    fallenUntil: 0,
    hits: [] as number[],
    lastInteract: 0,
    nextBored: 14,
    lastBored: null as ClipName | null,
    lastPoke: null as ClipName | null,
    blinkAt: 2.5,
    blinkT: -1,
    lastFrame: 0,
    press: null as null | { x: number; y: number },
    dragging: false,
    grabOffset: new THREE.Vector3(),
    dragTarget: new THREE.Vector3(),
    dragHist: [] as { t: number; p: THREE.Vector3 }[],
    pointer: new THREE.Vector2(0, 0), // NDC
    bounds: { x: 1, top: 2.4 },
    isTouch: false,
    homeX: 0,
    running: false,
    standingUp: false,
    away: false,
    helloOnArrive: false,
    scrollP: 0, // how far the hero has been scrolled (0 = top, 1 = gone)
  });

  // play a clip with a smooth cross-fade
  const play = (
    name: ClipName,
    opts: { once?: boolean; fade?: number; timeScale?: number; maxDur?: number; startAt?: number; onDone?: () => void } = {},
  ) => {
    const s = st.current;
    const next = actions.get(name);
    if (!next) return;
    const fade = opts.fade ?? 0.35;
    const ts = opts.timeScale ?? 1;
    if (s.cur === next && !opts.once) {
      next.setEffectiveTimeScale(ts);
    } else {
      next.reset();
      next.setLoop(opts.once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
      next.clampWhenFinished = true;
      next.setEffectiveTimeScale(ts);
      next.setEffectiveWeight(1);
      if (opts.startAt) next.time = opts.startAt;
      next.fadeIn(fade).play();
      if (s.cur && s.cur !== next) s.cur.fadeOut(fade);
      s.cur = next;
    }
    s.curName = name;
    const dur = (next.getClip().duration - (opts.startAt ?? 0)) / ts;
    const end = opts.maxDur ?? (opts.once ? Math.max(0.2, dur - 0.3) : Infinity);
    s.actionEnd = s.t + end;
    s.onDone = opts.onDone ?? null;
  };

  const toIdle = (fade = 0.45) => {
    const s = st.current;
    s.mode = "idle";
    play(CLIP.idle, { fade });
  };

  const settle = () => {
    // after an action: walk home if we were moved, otherwise idle
    const s = st.current;
    s.standingUp = false;
    if (Math.abs(s.pos.x - s.homeX) > 0.08) {
      s.mode = "walk";
      s.running = false;
      play(CLIP.walk, { fade: 0.4 });
    } else toIdle();
  };

  const doAction = (clip: ClipName, opts: { maxDur?: number; loop?: boolean; fade?: number; timeScale?: number } = {}) => {
    const s = st.current;
    s.mode = "action";
    play(clip, { once: !opts.loop, maxDur: opts.maxDur, fade: opts.fade, timeScale: opts.timeScale, onDone: settle });
  };

  const hello = () => doAction(CLIP.hello, { fade: 0.5 });

  // ---- pointer helpers ----------------------------------------------------------
  const plane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), []);
  const toWorld = (clientX: number, clientY: number, out: THREE.Vector3) => {
    const r = gl.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, camera);
    return rc.ray.intersectPlane(plane, out) ?? out;
  };

  const poke = () => {
    const s = st.current;
    s.lastInteract = s.t;
    if (s.mode === "fallen") {
      s.fallenUntil = s.t; // poking a lying character makes it get up
      return;
    }
    if (s.mode === "drag" || s.mode === "air" || s.mode === "getup" || s.away) return;
    s.hits = s.hits.filter((h) => s.t - h < 1.4);
    s.hits.push(s.t);
    const n = s.hits.length;
    if (n >= 8) {
      // enough is enough: counter-attack
      s.hits = [];
      doAction(pick([CLIP.spell, CLIP.backflip] as const), { fade: 0.2 });
    } else if (n >= 3) {
      // being hit -> guard up (keep guarding while the hits continue)
      if (s.curName === CLIP.block) s.actionEnd = Math.max(s.actionEnd, s.t + 1.3);
      else doAction(CLIP.block, { fade: 0.15 });
    } else if (n === 1 || s.mode !== "action") {
      const p = pick(POKES, POKES.find((x) => x.clip === s.lastPoke));
      s.lastPoke = p.clip;
      doAction(p.clip, { maxDur: p.maxDur, fade: 0.3 });
    }
  };

  // ---- global listeners: drag, release, look-at, touch --------------------------
  useEffect(() => {
    const s = st.current;
    s.isTouch =
      typeof window !== "undefined" &&
      (window.matchMedia?.("(hover: none)").matches || "ontouchstart" in window);
    raycaster.layers.enable(1);

    const move = (e: PointerEvent) => {
      const r = gl.domElement.getBoundingClientRect();
      s.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      if (s.press && !s.dragging) {
        if (Math.hypot(e.clientX - s.press.x, e.clientY - s.press.y) > 6) {
          // start dragging
          s.dragging = true;
          s.mode = "drag";
          s.lastInteract = s.t;
          const p = toWorld(e.clientX, e.clientY, new THREE.Vector3());
          s.grabOffset.copy(p).sub(s.pos);
          s.grabOffset.y = THREE.MathUtils.clamp(s.grabOffset.y, 0.6, 1.6);
          s.dragHist = [];
          s.vel.set(0, 0, 0);
          document.body.style.userSelect = "none";
          animateCursor("avatarHover", "WHEE!");
          // keep the idle clip under the procedural dangle
          play(CLIP.idle, { fade: 0.25 });
          s.mode = "drag";
        }
      }
      if (s.dragging) {
        toWorld(e.clientX, e.clientY, s.dragTarget).sub(s.grabOffset);
      }
    };

    const up = () => {
      if (s.dragging) {
        s.dragging = false;
        document.body.style.userSelect = "";
        animateCursor("avatarHover", "POKE");
        // throw velocity from the last ~90ms of pointer movement
        const h = s.dragHist;
        const last = h[h.length - 1];
        const first = h.find((x) => last && last.t - x.t < 0.09) ?? last;
        if (last && first && last.t > first.t) {
          s.vel.copy(last.p).sub(first.p).divideScalar(last.t - first.t);
        }
        s.vel.clampLength(0, 11);
        s.vel.z = 0;
        s.spinVel = -s.vel.x * 1.1;
        s.peakY = s.pos.y;
        s.mode = "air";
      } else if (s.press) {
        poke();
      }
      s.press = null;
    };

    // stop the page from scrolling when a touch starts on the character
    const touchStart = (e: TouchEvent) => {
      if (s.press) e.preventDefault();
    };

    const onScroll = () => {
      const hero = document.getElementById("hero");
      if (!hero) return;
      const r = hero.getBoundingClientRect();
      s.scrollP = THREE.MathUtils.clamp(-r.top / Math.max(1, r.height), 0, 1);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    gl.domElement.addEventListener("touchstart", touchStart, { passive: false });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      gl.domElement.removeEventListener("touchstart", touchStart);
      document.body.style.userSelect = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gl, camera, raycaster]);

  // frame the whole body (R3F points the camera at the origin by default)
  useEffect(() => {
    camera.lookAt(0, 0.95, 0);
  }, [camera]);

  // debug handle for automated checks
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") (window as unknown as { __mascot?: unknown }).__mascot = st.current;
  }, []);

  // say hello as soon as the model is ready
  useEffect(() => {
    play(CLIP.idle, { fade: 0 });
    hello();
    return () => {
      mixer.stopAllAction();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mixer]);

  // ---- per-frame ------------------------------------------------------------------
  const tmpV = useMemo(() => new THREE.Vector3(), []);
  const tmpV2 = useMemo(() => new THREE.Vector3(), []);
  const tmpQ = useMemo(() => new THREE.Quaternion(), []);

  useFrame((state, delta) => {
    const s = st.current;
    const now = performance.now();
    s.lastFrame = now;
    const dt = Math.min(delta, 1 / 30);
    s.t += dt;

    // visible area at z = 0 (keeps the character on screen)
    const vp = state.viewport.getCurrentViewport(camera, tmpV.set(0, 0.9, 0));
    s.bounds.x = Math.max(0.3, vp.width / 2 - 0.35);
    s.bounds.top = camera.position.y + vp.height / 2;

    // finished actions
    if (s.t >= s.actionEnd && s.onDone) {
      const cb = s.onDone;
      s.onDone = null;
      s.actionEnd = Infinity;
      cb();
    }

    // scrolling down: walk out of the hero (the corner badge takes over); back up: walk in again
    if (s.scrollP > 0.22 && !s.away && (s.mode === "idle" || s.mode === "action" || s.mode === "walk")) {
      s.away = true;
      s.running = true;
      s.homeX = -(s.bounds.x + 1.2);
      s.mode = "walk";
      play(CLIP.run, { fade: 0.25 });
    } else if (s.scrollP < 0.15 && s.away) {
      s.away = false;
      s.running = true;
      s.homeX = 0;
      if (s.mode === "away" || s.mode === "walk") {
        s.mode = "walk";
        play(CLIP.run, { fade: 0.25 });
      }
    }

    // ---- modes -----------------------------------------------------------------
    let dangleTarget = 0;
    let lookTarget = 1;
    switch (s.mode) {
      case "idle": {
        s.yawTarget = 0;
        if (s.t - s.lastInteract > s.nextBored) {
          const b = pick(BORED, BORED.find((x) => x.clip === s.lastBored));
          s.lastBored = b.clip;
          s.lastInteract = s.t;
          s.nextBored = rand(9, 14);
          doAction(b.clip, { maxDur: b.maxDur, loop: b.loop });
        }
        break;
      }
      case "action":
        if (s.curName !== CLIP.stroll) s.yawTarget = 0;
        lookTarget = s.curName === CLIP.block || s.curName === CLIP.backflip ? 0 : 0.6;
        break;
      case "drag": {
        dangleTarget = 1;
        lookTarget = 0;
        s.yawTarget = 0;
        const target = s.dragTarget;
        target.x = THREE.MathUtils.clamp(target.x, -s.bounds.x, s.bounds.x);
        target.y = THREE.MathUtils.clamp(target.y, 0, s.bounds.top - 1.2);
        const prevX = s.pos.x;
        s.pos.x = damp(s.pos.x, target.x, 16, dt);
        s.pos.y = damp(s.pos.y, target.y, 16, dt);
        s.dragHist.push({ t: s.t, p: s.pos.clone() });
        if (s.dragHist.length > 12) s.dragHist.shift();
        const vx = (s.pos.x - prevX) / dt;
        s.tilt = damp(s.tilt, THREE.MathUtils.clamp(-vx * 0.12, -0.6, 0.6), 6, dt);
        s.spin = damp(s.spin, 0, 8, dt);
        break;
      }
      case "air": {
        dangleTarget = 1;
        lookTarget = 0;
        s.vel.y -= GRAVITY * dt;
        s.pos.addScaledVector(s.vel, dt);
        s.peakY = Math.max(s.peakY, s.pos.y);
        // bounce off the sides of the canvas
        if (Math.abs(s.pos.x) > s.bounds.x) {
          s.pos.x = Math.sign(s.pos.x) * s.bounds.x;
          s.vel.x *= -0.5;
          s.spinVel *= -0.6;
        }
        if (s.pos.y > s.bounds.top - 1.0 && s.vel.y > 0) s.vel.y *= -0.3;
        s.spin += s.spinVel * dt;
        s.tilt = damp(s.tilt, 0, 3, dt);
        if (s.pos.y <= 0 && s.vel.y < 0) {
          // landed
          s.pos.y = 0;
          const hard = s.peakY > 0.55 || s.vel.y < -4.2;
          s.spin = THREE.MathUtils.euclideanModulo(s.spin + Math.PI, Math.PI * 2) - Math.PI;
          s.spinVel = 0;
          if (hard) {
            // fall on the back, lying across the screen
            s.mode = "fallen";
            s.yaw = s.yawTarget = s.vel.x >= 0 ? Math.PI / 2 : -Math.PI / 2;
            s.spin = 0;
            s.fallenUntil = s.t + 1.6;
            play(CLIP.fall, { once: true, fade: 0.12, startAt: 0.18 });
            s.actionEnd = Infinity;
            s.onDone = null;
            s.squash = 0.85;
          } else {
            s.squash = 0.8;
            s.spin = 0;
            settle();
          }
          s.vel.set(0, 0, 0);
        }
        break;
      }
      case "fallen": {
        lookTarget = 0;
        s.spin = damp(s.spin, 0, 8, dt);
        if (s.t >= s.fallenUntil) {
          s.mode = "getup";
          const standUp = animations.find((a) => /stand.?up|get.?up|getting.?up/i.test(a.name));
          if (standUp) {
            // real stand-up clip (Meshy). It starts lying ~0.62 further back than the fall
            // clip ends, so shift the body to keep the hips in place, then play it a bit faster.
            s.pos.x += 0.62 * Math.sin(s.yaw);
            const ts = 1.3;
            play(standUp.name as ClipName, { once: true, fade: 0.3, startAt: 1.2, timeScale: ts, onDone: settle });
            s.actionEnd = s.t + (6.6 - 1.2) / ts; // upright by ~6.6s into the clip
            s.standingUp = true;
          } else {
            // no stand-up clip: blend from lying back to standing, with a little bounce
            s.yawTarget = 0;
            play(CLIP.idle, { fade: 0.85 });
            s.actionEnd = s.t + 1.0;
            s.onDone = settle;
            s.squash = 0.85;
          }
        }
        break;
      }
      case "away":
        lookTarget = 0;
        break;
      case "getup":
        lookTarget = 0.3;
        // with a stand-up clip keep the lying direction until upright (turning would swing the body)
        if (!s.standingUp) s.yawTarget = 0;
        break;
      case "walk": {
        lookTarget = 0.4;
        const dx = s.homeX - s.pos.x;
        if (Math.abs(dx) < 0.03) {
          s.pos.x = s.homeX;
          s.running = false;
          if (s.away) {
            s.mode = "away";
            play(CLIP.idle, { fade: 0.3 });
          } else if (s.helloOnArrive) {
            s.helloOnArrive = false;
            s.yawTarget = 0;
            hello();
          } else toIdle(0.5);
        } else {
          s.yawTarget = dx > 0 ? Math.PI / 2 : -Math.PI / 2;
          const turned = Math.abs(s.yaw - s.yawTarget) < 0.5;
          const speed = turned ? (s.running ? 2.7 : Math.abs(dx) > 1.5 ? 1.25 : 0.9) : s.running ? 0.6 : 0.15;
          s.pos.x += Math.sign(dx) * Math.min(Math.abs(dx), speed * dt);
        }
        break;
      }
    }
    if (s.mode !== "drag" && s.mode !== "air") s.tilt = damp(s.tilt, 0, 5, dt);
    if (s.mode !== "air" && s.mode !== "fallen") s.spin = damp(s.spin, 0, 6, dt);

    s.yaw = damp(s.yaw, s.yawTarget, s.mode === "fallen" ? 30 : 7, dt);
    s.dangleW = damp(s.dangleW, dangleTarget, dangleTarget > s.dangleW ? 10 : 7, dt);
    s.lookW = damp(s.lookW, lookTarget, 4, dt);
    // squash spring
    s.squashVel += (1 - s.squash) * 180 * dt;
    s.squashVel *= Math.exp(-12 * dt);
    s.squash += s.squashVel * dt;

    // ---- apply transforms --------------------------------------------------------
    if (rootRef.current) rootRef.current.position.set(s.pos.x, s.pos.y, 0);
    if (pivotRef.current) pivotRef.current.rotation.z = s.tilt + s.spin;
    if (innerRef.current) {
      innerRef.current.scale.set(1 + (1 - s.squash) * 0.5, s.squash, 1 + (1 - s.squash) * 0.5);
    }
    if (yawRef.current) yawRef.current.rotation.y = s.yaw;

    // ---- skeleton: clip, then procedural layers ---------------------------------
    mixer.update(dt);

    const B = rig.bones;
    const override = (name: string, w: THREE.Quaternion, weight: number) => {
      const r = B.get(name);
      if (!r || weight <= 0.001) return;
      tmpQ.copy(r.restWorldInv).multiply(w).multiply(r.restWorld);
      const q = r.restLocal.clone().multiply(tmpQ);
      r.bone.quaternion.slerp(q, weight);
    };
    const additive = (name: string, w: THREE.Quaternion) => {
      const r = B.get(name);
      if (!r) return;
      tmpQ.copy(r.restWorldInv).multiply(w).multiply(r.restWorld);
      r.bone.quaternion.multiply(tmpQ);
    };

    // held / flying: body leans back, arms stay low (A-pose) and flap wildly, legs kick
    if (s.dangleW > 0.001) {
      const w = s.dangleW;
      const air = s.mode === "air";
      const f = s.t * (air ? 17 : 13);
      const flapL = Math.sin(f) * 0.5;
      const flapR = Math.sin(f + 1.4) * 0.5;
      const kick = Math.sin(s.t * (air ? 11 : 8));
      const legSwing = THREE.MathUtils.clamp(-s.vel.x * 0.04, -0.4, 0.4);
      override("Spine", qa(AX, -0.22), w);
      override("Spine1", qa(AX, -0.18), w);
      override("Spine2", qa(AX, -0.14), w);
      override("LeftArm", qa(AZ, -0.75 + flapL).multiply(qa(AX, -0.15)), w);
      override("RightArm", qa(AZ, 0.75 - flapR).multiply(qa(AX, -0.15)), w);
      override("LeftForeArm", qa(AZ, 0.35 + Math.sin(f + 0.9) * 0.45), w);
      override("RightForeArm", qa(AZ, -0.35 - Math.sin(f + 2.3) * 0.45), w);
      override("LeftUpLeg", qa(AX, -0.4 + kick * 0.3 + legSwing), w);
      override("RightUpLeg", qa(AX, -0.4 - kick * 0.3 + legSwing), w);
      override("LeftLeg", qa(AX, 0.45 - kick * 0.25), w);
      override("RightLeg", qa(AX, 0.45 + kick * 0.25), w);
      override("Head", qa(AX, 0.18).multiply(qa(AZ, Math.sin(f * 0.35) * 0.12)), w * 0.8);
    }

    // look at the cursor (desktop) or wander (touch)
    const headR = B.get("Head");
    if (headR && s.lookW > 0.01) {
      let tx = 0;
      let ty = 0;
      if (s.isTouch) {
        tx = Math.sin(s.t * 0.37) * 0.35;
        ty = Math.sin(s.t * 0.23) * 0.15;
      } else {
        headR.bone.getWorldPosition(tmpV2).project(camera);
        tx = THREE.MathUtils.clamp((s.pointer.x - tmpV2.x) * 1.2, -0.75, 0.75);
        ty = THREE.MathUtils.clamp((s.pointer.y - tmpV2.y) * 0.8, -0.4, 0.45);
      }
      // the body yaw already turns the head; only look relative to it
      tx = THREE.MathUtils.clamp(tx - s.yaw * 0.6, -0.75, 0.75);
      s.lookYaw = damp(s.lookYaw, tx, 6, dt);
      s.lookPitch = damp(s.lookPitch, ty, 6, dt);
      const yaw = s.lookYaw * s.lookW;
      const pitch = -s.lookPitch * s.lookW;
      additive("Neck", qa(AY, yaw * 0.35).multiply(qa(AX, pitch * 0.3)));
      additive("Head", qa(AY, yaw * 0.65).multiply(qa(AX, pitch * 0.7)));
      additive("Spine2", qa(AY, yaw * 0.12));
    }

    // ---- face: blink + mouth -------------------------------------------------------
    if (s.blinkT < 0 && s.t >= s.blinkAt) {
      s.blinkT = 0;
      s.blinkAt = s.t + (Math.random() < 0.2 ? 0.25 : rand(2.2, 5.5)); // sometimes a double blink
    }
    let open = 1;
    if (s.blinkT >= 0) {
      s.blinkT += dt;
      const k = s.blinkT / 0.16;
      open = 1 - Math.sin(Math.min(k, 1) * Math.PI) * 0.92;
      if (k >= 1) s.blinkT = -1;
    }
    if (s.curName === CLIP.block) open = Math.min(open, 0.25); // squeezing eyes shut
    if (s.mode === "fallen") open = Math.min(open, s.t < s.fallenUntil - 0.6 ? 0.1 : 0.6);
    if (s.mode === "drag" || s.mode === "air") open = Math.min(open, 1.25);
    for (const e of rig.eyes) {
      const target = e.base[e.axis] * Math.max(0.06, open);
      e.obj.scale[e.axis] = open < 0.9 ? target : damp(e.obj.scale[e.axis], target, 20, dt);
    }
    if (rig.mouth) {
      let mx = 1;
      let my = 1;
      if (s.curName === CLIP.hello || s.curName === CLIP.cheer) {
        mx = 1.2;
        my = 1.7;
      } else if (s.curName === CLIP.block || s.mode === "fallen") {
        mx = 0.6;
        my = 0.6;
      } else if (s.mode === "drag" || s.mode === "air") {
        mx = 0.7;
        my = 2.2;
      }
      const m = rig.mouth;
      m.obj.scale.set(
        damp(m.obj.scale.x, m.base.x * mx, 10, dt),
        damp(m.obj.scale.y, m.base.y * my, 10, dt),
        damp(m.obj.scale.z, m.base.z * my, 10, dt),
      );
    }

    // ---- hit proxy follows the body (feet -> head) --------------------------------
    const proxy = proxyRef.current;
    const hips = B.get("Hips")?.bone;
    const head = headR?.bone;
    if (proxy && hips && head && rootRef.current) {
      const a = hips.getWorldPosition(tmpV);
      const b = head.getWorldPosition(tmpV2);
      const dir = b.clone().sub(a);
      const len = dir.length();
      const mid = a.clone().add(b).multiplyScalar(0.5);
      // extend down towards the feet
      mid.addScaledVector(dir.normalize(), -0.35);
      rootRef.current.worldToLocal(mid);
      proxy.position.copy(mid);
      proxy.quaternion.setFromUnitVectors(AY, dir);
      proxy.scale.set(1, (len + 0.9) / 1.6, 1);
    }
  });

  return (
    <group ref={rootRef}>
      <group ref={pivotRef} position={[0, 0.9, 0]}>
        <group ref={innerRef} position={[0, -0.9, 0]}>
          <group ref={yawRef}>
            <primitive object={model} />
          </group>
        </group>
      </group>
      {/* invisible, generous hit area: pointer events + drag (layer 1 so contact shadows ignore it) */}
      <mesh
        ref={proxyRef}
        layers={1}
        onPointerDown={(e) => {
          e.stopPropagation();
          st.current.press = { x: e.nativeEvent.clientX, y: e.nativeEvent.clientY };
        }}
        onPointerOver={() => {
          animateCursor("avatarHover", st.current.dragging ? "WHEE!" : "POKE");
          gl.domElement.style.cursor = "grab";
        }}
        onPointerOut={() => {
          gl.domElement.style.cursor = "auto";
        }}
      >
        <capsuleGeometry args={[0.3, 1.0, 4, 12]} />
        <meshBasicMaterial colorWrite={false} depthWrite={false} />
      </mesh>
    </group>
  );
}

useGLTF.preload(MODEL_URL);

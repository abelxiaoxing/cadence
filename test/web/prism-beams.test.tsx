import { compileFunction } from "node:vm";
import { expect, it } from "vitest";
import {
  applyCrystalDrag,
  createPrismMotionState,
  packBeamsUniform,
  projectRefractedBeams,
  smoothstep,
  stepPrismMotion,
  type Vec2,
} from "../../web/src/optics/prism-math";
import { PRISM_FRAGMENT_SHADER } from "../../web/src/optics/prism-shader";
import { color } from "./workspace-style-checks";

const center = [640, 460];
const radius = 184 * 0.49;
const scenarios = ["dark", "focus", "drag", "light", "transition"];

function frames(scenario: string) {
  const state = createPrismMotionState(scenario !== "light");
  const dt = 1 / 60;
  const targets = {
    dark: scenario === "light" || scenario === "transition" ? 0 : 1,
    focusDim: scenario === "focus" ? 1 : 0,
    hover: scenario === "drag" ? 1 : 0,
    cadence: scenario === "transition" ? 1 : 0,
  };
  state.dragging = scenario === "drag";
  return Array.from({ length: 6 }, () => {
    if (state.dragging) applyCrystalDrag(state, 9, -4, dt);
    const rot = stepPrismMotion(state, dt, targets);
    const packed = packBeamsUniform(
      projectRefractedBeams(rot, state.cadence),
      new Float32Array(40),
    );
    const uBeams = Array.from({ length: 10 }, (_, i) => {
      const [x, y, z, w] = packed.subarray(4 * i);
      return { xy: { x, y }, z, w };
    });
    return { ...state, uBeams };
  });
}

type Frame = ReturnType<typeof frames>[number];
type Work = { angles: number; gaussians: number; active: number[] };
type Pixel = (frame: Frame, px: Vec2, work: Work) => number[];

// Run the shipped stage's control flow and scalar expressions in Node, not a
// separate model of the guards. Lower just its vector operations, evaluating
// the final colour per lane after accumulation. JS doubles, not a GPU emulator.
function replay(source: string): Pixel {
  const stage = source.match(
    /vec3 evalOpticalStage\([^)]*\) \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!stage) throw Error("Missing optical stage");
  const [beams, canvas] = stage.split("curtainSum *= stageEnergy;");
  const body = beams
    .replace(
      /const \w+ (\w+)\[5\] = \w+\[5\]\(([^;]+)\);/g,
      "const $1 = Array.of($2);",
    )
    .replace(
      "(px - uCenter) / uRadius",
      "vec2((px[0]-cx)/radius, (px[1]-cy)/radius)",
    )
    .replace(
      "rel - (bDir * 0.32 + perp * facetSide)",
      "sub(rel, add(scale(bDir,0.32), scale(perp,facetSide)))",
    )
    .replace("bRel / r", "vec2(bRel.x/r,bRel.y/r)")
    .replace("vec3(0.0)", "[0,0,0]")
    .replace(
      /spectralSum \+= SPECTRA\[s\] \* (.*);/,
      "const gain = $1; for(let c=0;c<3;c++) spectralSum[c] += SPECTRA[s][c] * gain;",
    )
    .replace(
      "spectralSum *= stageEnergy;",
      "for(let c=0;c<3;c++) spectralSum[c] *= stageEnergy;",
    )
    .replace(/\bexp\s*\(\s*-sq\s*\(/g, "gaussian(-sq(")
    .replace(/\batan\s*\(/g, "atan(i, env * stageEnergy, ");
  const color = canvas
    .replace("rel - vec2(0.08, -0.34)", "sub(rel,vec2(0.08,-0.34))")
    .replace("shadowRel * vec2(0.84, 1.22)", "mul(shadowRel,vec2(0.84,1.22))")
    .replace(
      "(rel - vec2(0.04, -0.44)) * vec2(0.95, 1.35)",
      "mul(sub(rel,vec2(0.04,-0.44)),vec2(0.95,1.35))",
    )
    .replace(/spectralSum\.([rgb])/g, (_, c) => `rgb[${"rgb".indexOf(c)}]`);
  const code = `${body}
    curtainSum *= stageEnergy;
    const rgb = spectralSum;
    return rgb.map((spectralSum, channel) => {
      const vec3 = (...v) => v[channel] ?? v[0];
      ${color}
    });`.replace(/\b(?:float|int|bool|vec[234]) (?=\w)/g, "let ");
  return compileFunction(
    `
    const { max, min, pow, exp } = Math;
    const float = Number, sq = x => x*x, vec3 = Array.of;
    const clamp = (v,a,b) => min(max(v,a),b), mix = (a,b,t) => a*(1-t)+b*t;
    const vec2 = (x,y) => ({x,y}), length = v => Math.hypot(v.x,v.y);
    const dot = (a,b) => a.x*b.x+a.y*b.y, scale = (v,s) => vec2(v.x*s,v.y*s);
    const add = (a,b) => vec2(a.x+b.x,a.y+b.y), sub = (a,b) => vec2(a.x-b.x,a.y-b.y);
    const mul = (a,b) => vec2(a.x*b.x,a.y*b.y);
    return ({ dark, cadence, focusDim, reveal, hover:uHover, uBeams }, px, work) => {
      const gaussian = x => { work.gaussians++; return exp(x); };
      const atan = (i,energy,y,x) => {
        work.angles++;
        if (energy !== 0) work.active.push(i);
        return Math.atan2(y,x);
      };
      ${code}
    };`,
    ["smoothstep", "cx", "cy", "radius"],
  )(smoothstep, ...center, radius);
}

function compare(frame: Frame, px: Vec2) {
  const before: Work = { angles: 0, gaussians: 0, active: [] };
  const after: Work = { angles: 0, gaussians: 0, active: [] };
  const expected = original(frame, px, before);
  const actual = shipped(frame, px, after);
  if (
    actual.length !== 3 ||
    !actual.every((v, i) => Number.isFinite(v) && v === expected[i])
  )
    throw Error(`RGB at ${px}: ${actual} vs ${expected}`);
  if (after.active.join() !== before.active.join())
    expect(after.active, `nonzero beams at ${px}`).toEqual(before.active);
  return { before, after };
}

it("keeps the original RGB and beam order across mask edges, weak tails and exact theme endpoints", () => {
  const frame = frames("dark")[5];
  // Axial beams start at (0.32,0) for indices 1 and 4. Overlap a weak
  // beam at the visibility threshold with a bright one of different spread.
  const uBeams = frame.uBeams.map((b, i) => ({
    ...b,
    xy: { x: 1, y: 0 },
    z: i === 1 ? 1 : i === 4 ? 0.015 : 0,
  }));
  for (const dark of [0, 2 ** -24, 0.5, 1 - 2 ** -24, 1]) {
    for (const reveal of [0, 0.001, 0.45, 1]) {
      const sample = (x: number, y: number) => {
        const { before, after } = compare({ ...frame, uBeams, dark, reveal }, [
          center[0] + radius * x,
          center[1] + radius * y,
        ]);
        expect(after.angles).toBe(before.active.length);
        expect(after.gaussians).toBeLessThanOrEqual(20 * before.active.length);
      };
      for (const x of [0.349999, 0.35, 0.350001, 1.25, 6]) sample(x, 0);
      for (const dot of [-0.080001, -0.08, -0.079999, 0.32, 0.99])
        sample(0.32 + dot, Math.sqrt(1 - dot * dot));
    }
  }
});

it("reduces actual beam-loop atan and Gaussian evaluations on the same projected frames", () => {
  const rows = scenarios.map((scenario) => {
    const counts = {
      scenario,
      active: 0,
      oldAngles: 0,
      angles: 0,
      oldGaussians: 0,
      gaussians: 0,
    };
    for (const frame of frames(scenario)) {
      for (let y = 20.5; y < 720; y += 40) {
        for (let x = 0.5; x < 1280; x += 40) {
          const { before, after } = compare(frame, [x, y]);
          counts.active += before.active.length;
          counts.oldAngles += before.angles;
          counts.angles += after.angles;
          counts.oldGaussians += before.gaussians;
          counts.gaussians += after.gaussians;
        }
      }
    }
    return counts;
  });
  console.table(rows);
  for (const row of rows) {
    expect(row.active).toBeGreaterThan(0);
    expect(row.angles).toBe(row.active);
    expect(row.gaussians).toBeGreaterThan(0);
    expect(row.oldGaussians).toBe(row.oldAngles * 20);
    expect(row.angles).toBeLessThanOrEqual(row.oldAngles);
    expect(row.gaussians).toBeLessThanOrEqual(row.angles * 20);
    if (row.scenario === "dark") {
      expect(row.angles).toBeLessThan(row.oldAngles);
      expect(row.gaussians).toBeLessThanOrEqual(row.angles * 19);
    }
  }
});

const shipped = replay(PRISM_FRAGMENT_SHADER);
// Independent pre-optimization formula: keep both theme branches and all
// originally evaluated beams, including the ones whose envelope is zero.
const original =
  replay(`vec3 evalOpticalStage(vec2 px, float dark, float focusDim, float cadence, float reveal) {
  vec2 rel = (px - uCenter) / uRadius;
  float rCenter = length(rel);
  const float SHIFTS[5] = float[5](-1.38, -0.68, 0.0, 0.68, 1.38);
  const vec3 SPECTRA[5] = vec3[5](
    vec3(1.00, 0.72, 0.64),
    vec3(1.00, 0.94, 0.74),
    vec3(0.97, 0.99, 1.00),
    vec3(0.60, 0.91, 1.00),
    vec3(0.62, 0.66, 1.00)
  );
  float stageEnergy = reveal * (1.0 - focusDim * 0.18) * (1.0 + uHover * 0.08);
  vec3 spectralSum = vec3(0.0);
  float coreLumSum = 0.0;
  float curtainSum = 0.0;
  for (int i = 0; i < 10; i++) {
    vec4 b = uBeams[i];
    float weight = b.z;
    if (weight < 0.015) continue;
    vec2 bDir = b.xy;
    vec2 perp = vec2(-bDir.y, bDir.x);
    float facetSide = float((i % 3) - 1) * 0.34;
    vec2 bRel = rel - (bDir * 0.32 + perp * facetSide);
    float r = length(bRel);
    vec2 dirN = r > 1e-4 ? bRel / r : bDir;
    float fwd = dot(dirN, bDir);
    if (fwd <= -0.18) continue;
    float fwdMask = smoothstep(-0.08, 0.32, fwd);
    float nearRamp = smoothstep(0.35, 1.25, rCenter);
    float farFade = exp(-0.056 * max(r - 0.8, 0.0));
    float env = weight * fwdMask * nearRamp * farFade;
    float crossVal = dirN.x * bDir.y - dirN.y * bDir.x;
    float ang = atan(crossVal, max(fwd, 1e-4));
    float effSpread = b.w * (0.78 + 0.075 * min(r, 11.0));
    float dispSign = (i % 2 == 0) ? 1.0 : -1.0;
    float disp = (0.044 + 0.012 * min(r, 8.0)) * dispSign * (0.85 + 0.32 * weight) * (0.94 + 0.22 * cadence);
    float wideCurtain = exp(-sq(ang / (effSpread * mix(1.95, 1.48, dark))));
    curtainSum += wideCurtain * env;
    float shaftMain = exp(-sq(ang / (effSpread * 0.58)));
    float ribA = 0.42 * exp(-sq((ang - effSpread * 0.46) / (effSpread * 0.20)));
    float ribB = 0.36 * exp(-sq((ang + effSpread * 0.40) / (effSpread * 0.18)));
    float ribC = 0.22 * exp(-sq((ang - dispSign * effSpread * 0.88) / (effSpread * 0.22)));
    coreLumSum += (shaftMain * 0.84 + wideCurtain * 0.34 + ribA + ribB + ribC) * env;
    for (int s = 0; s < 5; s++) {
      float a = ang - SHIFTS[s] * disp;
      float bandMain = exp(-sq(a / (effSpread * 0.66)));
      float bandWing = 0.50 * exp(-sq(a / (effSpread * 1.48)));
      float bandRib  = 0.32 * exp(-sq((a - dispSign * effSpread * 0.44) / (effSpread * 0.19)));
      spectralSum += SPECTRA[s] * ((bandMain + bandWing + bandRib) * 0.19 * env);
    }
  }
  spectralSum *= stageEnergy;
  coreLumSum *= stageEnergy;
  curtainSum *= stageEnergy;
  vec3 mint = vec3(${color("--bg-canvas", "light").slice(0, 3)}) / 255.0;
  float ambientSculpt = (0.34 + 0.66 * exp(-0.022 * rCenter * rCenter)) * reveal;
  float shadowPocket = clamp(1.0 - smoothstep(0.05, 0.95, coreLumSum * 0.62), 0.0, 1.0);
  vec3 coolStone = vec3(0.782, 0.865, 0.835);
  vec3 lightCanvas = mix(mint, coolStone, ambientSculpt * shadowPocket * 0.40);
  vec2 shadowRel = rel - vec2(0.08, -0.34);
  float shadowD = length(shadowRel * vec2(0.84, 1.22));
  float dropShadow = exp(-shadowD * shadowD * 0.58) * 0.16 * reveal;
  float underCaustic = exp(-sq(length((rel - vec2(0.04, -0.44)) * vec2(0.95, 1.35))) * 1.4) * 0.20 * reveal;
  lightCanvas = mix(lightCanvas, vec3(0.72, 0.78, 0.89), dropShadow);
  lightCanvas = mix(lightCanvas, vec3(1.00, 1.00, 1.00), underCaustic * 0.72);
  float specAvg = (spectralSum.r + spectralSum.g + spectralSum.b) * 0.333333;
  vec3 chroma = spectralSum - vec3(specAvg);
  float whiteLift = smoothstep(0.04, 1.18, coreLumSum * 0.70 + curtainSum * 0.24);
  lightCanvas = mix(lightCanvas, vec3(1.00, 1.00, 1.00), whiteLift * 0.92);
  lightCanvas += chroma * (1.22 + 0.20 * cadence);
  float nearHaloL = exp(-sq(max(rCenter - 1.02, 0.0)) * 2.0) * 0.14 * stageEnergy;
  lightCanvas = mix(lightCanvas, vec3(1.0), nearHaloL);
  lightCanvas = clamp(lightCanvas, 0.0, 1.0);
  vec3 obsidian = vec3(${color("--bg-canvas", "dark").slice(0, 3)}) / 255.0;
  float darkGlow = exp(-0.16 * rCenter) * 0.085 * stageEnergy;
  vec3 darkAtmos = mix(vec3(0.09, 0.18, 0.40), vec3(0.12, 0.24, 0.54), cadence);
  vec3 darkCanvas = obsidian + darkAtmos * darkGlow;
  vec3 beamCool = mix(vec3(0.38, 0.54, 0.88), vec3(0.40, 0.60, 0.98), cadence);
  float shaftCore = pow(max(clamp(coreLumSum * 0.36, 0.0, 1.15), 0.0001), 1.75) * 0.19;
  vec3 darkBeam =
    beamCool * (curtainSum * 0.062 + coreLumSum * 0.125) +
    vec3(0.84, 0.90, 0.98) * shaftCore +
    spectralSum * 0.105 +
    max(chroma, vec3(-0.04)) * 0.56;
  float nearHaloD = exp(-sq(max(rCenter - 0.94, 0.0)) * 2.6) * 0.12 * stageEnergy;
  vec3 darkDelta = darkBeam + mix(vec3(0.26, 0.44, 0.86), vec3(0.34, 0.54, 0.98), cadence) * nearHaloD;
  darkCanvas += darkDelta / (1.0 + max(darkDelta, vec3(0.0)) * 1.45);
  darkCanvas = clamp(darkCanvas, 0.0, 1.0);
  return mix(lightCanvas, darkCanvas, dark);
}`);

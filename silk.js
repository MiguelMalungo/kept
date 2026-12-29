// The light tree in the hero, drawn live instead of played back.
//
// It is 96 pieces of cloth and 900 loose threads. A piece of cloth is a spline
// surface with a 13 x 13 grid of control points, a thread is a spline curve with
// 8, and every control point follows its own path through time. The paths were
// fitted to the two original clips (assets/web/hero.mp4, hero2.mp4), so the
// shapes and the choreography are the footage's; no picture or video frame is
// stored anywhere, only where the silk goes (assets/web/silk-1.bin, silk-2.bin).
//
// The look comes from one rule. Thin translucent cloth gets denser as it turns
// edge-on, so a pixel's optical depth is mass / projected area. Wherever a sheet
// folds over, the projected area goes to zero and the fold lights up by itself.
//
// Per frame: control points are placed on the CPU, cloth and threads are drawn
// into a float buffer that just sums optical depth, and one full-screen pass
// turns that sum into light and adds the mirror floor. While one clip hands over
// to the other there are two trees, each in its own buffer, and that pass mixes
// them. Cost depends on the mesh more than on the number of pixels.

(function () {
  "use strict";

  const SILK = {
    // The first file is all that the first picture needs; index.html asks for it
    // early. The second is the rest of the dance.
    data: ["assets/web/silk-1.bin", "assets/web/silk-2.bin"],

    // The clips ran at 12 fps. Same cut as before: each one plays for 6.875 s,
    // then dissolves into the other over 3 s.
    fps: 12,
    clipSeconds: 6.875,
    blendSeconds: 3,

    intro: 2.8, // seconds for the silk to rise on first paint

    // Width over which a fold's brightness is averaged, in device pixels.
    // 1 is crisp; higher is softer.
    focus: 1,

    // How far light bleeds around a fold or a strand, in 1/624ths of the frame,
    // so the silk looks the same on any screen.
    soft: 0.4,

    // Half the thickness of a thread, in 1/624ths of the frame. The footage
    // cannot resolve them. Finer is also brighter, because the light in a
    // thread does not depend on how wide it is drawn.
    thread: 0.62,

    // Pointer: moving across the silk wafts it, a tap sends a gust outward.
    // Offsets are in frame widths, and everything springs back to the pose.
    wind: 0.55, // how much of the pointer's speed the cloth picks up
    windRadius: 0.13,
    gust: 0.34,
    gustSpeed: 0.62,
    gustWidth: 0.075,
    stiffness: 16,
    damping: 3.4,

    // The most to draw: pixels, and mesh cells along the edge of a sheet. Both
    // shrink if this computer cannot keep up.
    maxPixels: 2.6e6,
    maxPixelsTouch: 1.5e6,
    mesh: 56,
    meshTouch: 40,
  };

  /* ── frame geometry: the clips were 624 px square, floor at row 541 ─────── */

  const HORIZON = 541 / 624;
  const MIRROR = 1067 / 624; // the floor at y shows the silk at MIRROR - y
  const ROOT_X = 295 / 624;
  const THREAD_STEPS = 40;

  /* ── shaders ────────────────────────────────────────────────────────────── */

  const SPLINE = `#version 300 es
  precision highp float; precision highp int; precision highp sampler2D;
  uniform sampler2D uPoints; // a row per sheet or thread: x, y, log mass
  uniform sampler2D uTint;   // same layout: colour
  uniform vec4 uView;        // frame (0..1, y down) -> clip: scale.xy, offset.xy
  uniform int uN;            // control points along an edge

  vec4 basis(float t) {
    float s = 1.0 - t, t2 = t * t, t3 = t2 * t;
    return vec4(s * s * s, 3.0 * t3 - 6.0 * t2 + 4.0,
                -3.0 * t3 + 3.0 * t2 + 3.0 * t + 1.0, t3) / 6.0;
  }
  vec4 slope(float t) {
    float s = 1.0 - t;
    return vec4(-s * s, 3.0 * t * t - 4.0 * t, -3.0 * t * t + 2.0 * t + 1.0, t * t) * 0.5;
  }
  vec4 curve(float t) { return vec4(1.0 - t, 3.0 * t - 2.0, 1.0 - 3.0 * t, t); }
  float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }
`;

  const SHEET_VERT = SPLINE + `
  uniform float uPixel; // size of a pixel, in frame units
  uniform float uBlur;  // half the width a fold is averaged over, in frame units
  uniform float uCell;  // size of a mesh cell, in cloth units
  uniform int uWeave;   // 0: the cloth itself, 1 and 2: its mesh lines along u, v
  in vec2 aUV;
  out vec4 vSilk;  // colour, mass
  out vec2 vFold;  // J, and how much J*J changes over uBlur
  out float vPart; // how much of the cloth this pass draws

  void main() {
    float spans = float(uN - 3);
    vec2 at = min(aUV * spans, vec2(spans - 1e-4));
    ivec2 i = ivec2(at);
    vec2 t = at - vec2(i);
    vec4 bu = basis(t.x), bv = basis(t.y);
    vec4 du = slope(t.x) * spans, dv = slope(t.y) * spans;
    vec4 cu = curve(t.x) * spans * spans, cv = curve(t.y) * spans * spans;

    vec3 p = vec3(0.0), c = vec3(0.0);
    vec2 pu = vec2(0.0), pv = vec2(0.0), puu = vec2(0.0), puv = vec2(0.0), pvv = vec2(0.0);
    for (int a = 0; a < 4; a++) for (int b = 0; b < 4; b++) {
      ivec2 q = ivec2((i.x + a) * uN + i.y + b, gl_InstanceID);
      vec3 k = texelFetch(uPoints, q, 0).xyz;
      float w = bu[a] * bv[b];
      p += w * k;
      pu += du[a] * bv[b] * k.xy;
      pv += bu[a] * dv[b] * k.xy;
      puu += cu[a] * bv[b] * k.xy;
      puv += du[a] * dv[b] * k.xy;
      pvv += bu[a] * cv[b] * k.xy;
      c += w * texelFetch(uTint, q, 0).rgb;
    }

    // J is the area a patch of cloth covers on screen. The slope of J*J across
    // the screen stays finite where J vanishes, so it can be found right here;
    // pixel differences fall apart where cloth is folded finer than a pixel.
    float J = cross2(pu, pv);
    float ju = cross2(puu, pv) + cross2(pu, puv), jv = cross2(puv, pv) + cross2(pu, pvv);
    vec2 g = 2.0 * vec2(ju * pv.y - jv * pu.y, jv * pu.x - ju * pv.x);
    vFold = vec2(J, length(g) * uBlur);
    vSilk = vec4(c, exp(p.z));

    // Where cloth folds or bunches up its triangles turn into slivers, which
    // pixels hit or miss at random: it would glitter. There the lines of the mesh
    // take over. They are about a pixel apart, never thinner, and carry the same
    // light.
    float uu = dot(pu, pu), vv = dot(pv, pv);
    float apart = abs(J) * uCell / (sqrt(max(uu, vv)) * uPixel + 1e-9);
    float fine = 1.0 - smoothstep(0.5, 1.5, apart);
    if (uWeave == 0) {
      vPart = 1.0 - fine;
    } else {
      // A GL line lights one pixel per step along its longer axis. One shorter
      // than a pixel may light none, so it must not count for more than one.
      vec2 k = abs(uWeave == 1 ? pu : pv);
      float steps = max(max(k.x, k.y) * uCell / uPixel, 1.0);
      vPart = fine * dot(k, k) / (uu + vv + 1e-9) * uCell * uCell / (uPixel * uPixel * steps);
    }

    // Beyond the far plane if there is nothing to draw, so it costs no pixels.
    gl_Position = vec4(p.xy * uView.xy + uView.zw, vPart > 0.0 ? 0.0 : 1.001, 1.0);
  }`;

  const SHEET_FRAG = `#version 300 es
  precision highp float;
  in vec4 vSilk;
  in vec2 vFold;
  in float vPart;
  uniform highp int uWeave;
  out vec4 o;

  void main() {
    float depth = vSilk.a * vPart;
    if (uWeave == 0) {
      // Near a fold J*J grows linearly with distance, so 1/|J| can be averaged
      // over the footprint exactly. Clamping it instead would lose light and
      // make the folds sparkle as they move.
      float j2 = vFold.x * vFold.x;
      float s = max(vFold.y, 1e-12);
      float a = sqrt(j2 + s);
      depth *= j2 > s ? 2.0 / (a + sqrt(j2 - s)) : a / s;
    }
    depth = min(depth, 8.0); // opaque; keeps the sum finite
    o = vec4(vSilk.rgb * depth, depth);
  }`;

  // A thread is a ribbon that always faces the viewer. It stores line density
  // (depth summed across it), so its light does not depend on how wide it is drawn.
  const THREAD_VERT = SPLINE + `
  uniform vec2 uWidth; // half-width in frame units, density scale
  out vec4 vSilk;
  out float vAcross;

  const float STEPS = ${(THREAD_STEPS).toFixed(1)};

  void main() {
    float s = float(gl_VertexID >> 1) / STEPS;
    float spans = float(uN - 3);
    float g = min(s * spans, spans - 1e-4);
    int i = int(g);
    vec4 b = basis(g - float(i)), d = slope(g - float(i));
    vec3 p = vec3(0.0);
    vec2 along = vec2(0.0);
    for (int a = 0; a < 4; a++) {
      vec3 k = texelFetch(uPoints, ivec2(i + a, gl_InstanceID), 0).xyz;
      p += b[a] * k;
      along += d[a] * k.xy;
    }
    vAcross = float(gl_VertexID & 1) * 2.0 - 1.0;
    vec2 side = vec2(-along.y, along.x) / max(length(along), 1e-6);
    float ends = clamp(min(s, 1.0 - s) / 0.08, 0.0, 1.0);
    vSilk = vec4(texelFetch(uTint, ivec2(0, gl_InstanceID), 0).rgb, exp(p.z) * ends * uWidth.y);
    gl_Position = vec4((p.xy + side * vAcross * uWidth.x) * uView.xy + uView.zw, 0.0, 1.0);
  }`;

  const THREAD_FRAG = `#version 300 es
  precision highp float;
  in vec4 vSilk;
  in float vAcross;
  out vec4 o;
  void main() {
    float round = 1.0 - vAcross * vAcross;
    float depth = vSilk.a * round * round * 0.9375; // integrates to 1 across
    o = vec4(vSilk.rgb * depth, depth);
  }`;

  const LIGHT_VERT = `#version 300 es
  out vec2 vP;
  void main() {
    vP = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(vP * 2.0 - 1.0, 0.0, 1.0);
  }`;

  const LIGHT_FRAG = `#version 300 es
  precision highp float; precision highp sampler2D;
  uniform sampler2D uDepth, uDepthB;
  uniform float uMix;  // 0: only the first tree, 1: only the second
  uniform vec4 uFrame; // screen uv -> frame (0..1, y down)
  uniform float uRow;  // footage rows per pixel
  uniform vec3 uSoft;  // smoothing: how far out to read (pixels), weights at 0 and there
  uniform float uFade;
  in vec2 vP;
  out vec4 o;

  const float HORIZON = ${HORIZON.toFixed(6)};
  const float MIRROR = ${MIRROR.toFixed(6)};

  // Light through summed cloth: average colour x (1 - transmission).
  vec3 silk(vec4 a) {
    return a.rgb * (a.a > 1e-4 ? (1.0 - exp(-a.a)) / a.a : 1.0);
  }

  // Folds and threads are single bright pixels. This small Gaussian is all the
  // smoothing they get. It covers 5 x 5 pixels in 9 reads: the outer ones land
  // between two pixels, so each fetches both in the right proportion.
  vec4 soft(sampler2D t, vec2 p) {
    vec2 h = uSoft.x / vec2(textureSize(t, 0)), k = vec2(h.x, -h.y);
    vec2 x = vec2(h.x, 0.0), y = vec2(0.0, h.y);
    float a = uSoft.y, b = uSoft.z;
    return a * a * texture(t, p)
      + a * b * (texture(t, p + x) + texture(t, p - x) + texture(t, p + y) + texture(t, p - y))
      + b * b * (texture(t, p + h) + texture(t, p - h) + texture(t, p + k) + texture(t, p - k));
  }

  vec3 trees(vec2 p) {
    vec3 c = silk(soft(uDepth, p));
    return uMix > 0.0 ? mix(c, silk(soft(uDepthB, p)), uMix) : c;
  }

  float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  // A polished slab: slate, a few hairlines of light, and a mirror image that is
  // strong at the horizon and dims toward the viewer. It picks up folds better
  // than flat cloth. All measured off the footage, where the right of the floor
  // also catches a little more light than the left.
  vec3 ground(vec2 f, float below) {
    float b = max(below, 0.0);
    vec3 slate = mix(vec3(0.216, 0.322, 0.408), vec3(0.048, 0.108, 0.147), exp(-b / 14.0));
    slate += f.x * vec3(0.066, 0.082, 0.106) * exp(-b / 9.0);
    vec3 line = vec3(b - 0.7, b - 9.6, b - 15.5);
    slate += dot(exp(-line * line), vec3(0.06 + 0.05 * f.x, 0.03 * f.x, 0.01 + 0.05 * f.x));

    vec2 m = (vec2(f.x, MIRROR - f.y) - uFrame.zw) / uFrame.xy;
    vec3 shine = vec3(0.305, 0.324, 0.286) + vec3(0.714, 0.640, 0.703) * exp(-b / 15.75);
    return slate + max(trees(m) - vec3(0.0, 0.052, 0.102), 0.0) * shine;
  }

  void main() {
    vec2 f = vP * uFrame.xy + uFrame.zw;
    float below = (f.y - HORIZON) * 624.0;             // footage rows past the horizon
    float under = clamp(below / uRow + 0.5, 0.0, 1.0); // 0..1 across one pixel
    vec3 c = under < 1.0 ? trees(vP) : vec3(0.0);
    if (under > 0.0) c = mix(c, ground(f, below), under);

    // Half a step of noise so the long dark gradients never band.
    o = vec4(c * uFade + (hash(gl_FragCoord.xy) - 0.5) / 255.0, 1.0);
  }`;

  /* ── cloth data ─────────────────────────────────────────────────────────── */

  // One gzip stream, cut into files, in the order it is needed: a JSON header, the
  // colours, then a block per time knot, so the tree can appear and start moving
  // long before the last block is in. A block holds the change since the knot
  // before, for the cloth and then for the threads, which are cloth one control
  // point wide.
  //
  // Resolves once the dance can be drawn up to `from` seconds. The rest keeps
  // coming: `silk.until` says how far the dance may have got by now.
  async function load(urls, from) {
    const unzip = new DecompressionStream("gzip"), reader = unzip.readable.getReader();
    (async () => {
      for (const url of urls) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`silk data: HTTP ${res.status}`);
        await res.body.pipeTo(unzip.writable, { preventClose: true });
      }
      await unzip.writable.close();
    })().catch((err) => unzip.writable.abort(err).catch(() => {}));
    let chunk = new Uint8Array(0);
    const take = async (n) => {
      const out = new Uint8Array(n);
      for (let at = 0; at < n;) {
        if (!chunk.length) {
          const { done, value } = await reader.read();
          if (done) throw new Error("silk data: cut short");
          chunk = value;
        }
        const part = chunk.subarray(0, n - at);
        out.set(part, at);
        at += part.length;
        chunk = chunk.subarray(part.length);
      }
      return out;
    };

    const len = new DataView((await take(4)).buffer).getUint32(0, true);
    const { frames, parts, order, clips: knots } = JSON.parse(new TextDecoder().decode(await take(len)));
    let cells = 0;
    for (const part of parts) {
      part.first = cells;
      part.cells = part.count * part.rows * part.cols;
      cells += part.cells;
      const grid = part.colours === part.cells ? part : { count: part.count, rows: 1, cols: 1 };
      part.tint = new Float32Array(part.colours * 4);
      for (let c = 0; c < 3; c++) {
        unfold(await take(part.colours), null, grid).forEach((v, i) => { part.tint[i * 4 + c] = (v / 63) * 1.15; });
      }
    }
    const clips = knots.map((n) => ({
      knots: n, have: 0,
      data: new Float32Array(n * cells * 3),
      sums: parts.map((part) => [0, 1, 2].map(() => new Int32Array(part.cells))),
    }));
    const silk = { cloth: parts[0], thread: parts[1], cells, clips, frames, until: 0, rest: null };

    // When the dance first needs each block, which is the next knot of one clip.
    // Three make a picture; each one after that carries it a little further.
    const met = knots.map(() => 0);
    const due = order.map((c) => c * SILK.clipSeconds + (Math.max(0, met[c]++ - 3) * (frames - 1)) / (knots[c] - 3) / SILK.fps);

    // Four blocks are due at once when the second tree starts to show. The blocks
    // before them save up for that, so a slow download gives an even slow motion
    // and not a standstill: the steadiest course that is never late.
    const course = [...due, Infinity];
    for (let a = 3, b; a < due.length - 1; a = b) {
      let least = Infinity;
      for (let i = a + 1; i < due.length; i++) {
        const each = (due[i] - due[a]) / (i - a);
        if (each <= least) { least = each; b = i; }
      }
      for (let i = a + 1; i < b; i++) course[i] = due[a] + least * (i - a);
    }

    let n = 0;
    const more = async () => {
      const clip = clips[order[n++]];
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p], low = await take(part.cells * 3), high = await take(part.cells * 3);
        for (let c = 0; c < 3; c++) {
          const plane = (b) => b.subarray(c * part.cells, (c + 1) * part.cells);
          const change = unfold(plane(low), plane(high), part), sum = clip.sums[p][c], step = c < 2 ? part.stepXY : part.stepMass;
          for (let i = 0, k = (clip.have * cells + part.first) * 3 + c; i < part.cells; i++, k += 3) {
            sum[i] += change[i];
            clip.data[k] = sum[i] * step;
          }
        }
      }
      clip.have++;
      silk.until = course[n];
    };
    while (n < 3 || due[n] < from) await more();
    silk.rest = (async () => { while (n < order.length) await more(); })()
      .catch((err) => console.warn("Silk data cut short: the tree will come to rest.", err));
    return silk;
  }

  // Values are stored as what the mean of their left and upper neighbours in the
  // grid misses, with the sign in the lowest bit.
  function unfold(low, high, { count, rows, cols }) {
    const d = new Int32Array(low.length);
    for (let s = 0, q = 0; s < count; s++) for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++, q++) {
      const z = high ? low[q] | (high[q] << 8) : low[q];
      const left = j ? d[q - 1] : 0, up = i ? d[q - cols] : 0;
      d[q] = ((z >>> 1) ^ -(z & 1)) + (i && j ? (left + up) >> 1 : left + up);
    }
    return d;
  }

  /* ── choreography ───────────────────────────────────────────────────────── */

  // Cubic B-spline weights for `frame` of a clip described by `knots` knots.
  function timeWeights(knots, frame, frames) {
    const u = Math.min(Math.max(frame / (frames - 1), 0), 1 - 1e-6) * (knots - 3);
    const i = Math.floor(u), t = u - i, s = 1 - t, t2 = t * t, t3 = t2 * t;
    return [i, (s * s * s) / 6, (3 * t3 - 6 * t2 + 4) / 6, (-3 * t3 + 3 * t2 + 3 * t + 1) / 6, t3 / 6];
  }

  const ease = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * x * (x * (6 * x - 15) + 10); };

  // Which clips are showing at time t, as [clip, frame], and how far the second
  // has taken over from the first.
  function score(t) {
    const n = Math.floor(t / SILK.clipSeconds), into = t - n * SILK.clipSeconds;
    const now = [n % 2, into * SILK.fps];
    if (n === 0 || into >= SILK.blendSeconds) return { parts: [now], mix: 0 };
    const leaving = [(n + 1) % 2, (into + SILK.clipSeconds) * SILK.fps];
    return { parts: [leaving, now], mix: into / SILK.blendSeconds };
  }

  // Control points of one clip at one frame, as x, y, log mass, unused.
  function setPose(out, silk, clip, frame) {
    const { knots, data } = silk.clips[clip], row = silk.cells * 3;
    const [k, a, b, c, d] = timeWeights(knots, frame, silk.frames);
    let p = k * row, q = p + row, r = q + row, s = r + row;
    for (let i = 0; i < silk.cells * 4; i += 4, p += 3, q += 3, r += 3, s += 3) {
      out[i] = a * data[p] + b * data[q] + c * data[r] + d * data[s];
      out[i + 1] = a * data[p + 1] + b * data[q + 1] + c * data[r + 1] + d * data[s + 1];
      out[i + 2] = a * data[p + 2] + b * data[q + 2] + c * data[r + 2] + d * data[s + 2];
    }
  }

  // First paint: the silk rises off the floor and opens out. Its mass is scaled
  // with its area so it does not flare while it is bunched up.
  function rise(pose, t) {
    const up = 1 - Math.pow(1 - t / SILK.intro, 3);
    const sx = 0.55 + 0.45 * up, sy = 0.35 + 0.65 * up, mass = Math.log(sx * sy);
    for (let i = 0; i < pose.length; i += 4) {
      pose[i] = ROOT_X + (pose[i] - ROOT_X) * sx;
      pose[i + 1] = HORIZON + (pose[i + 1] - HORIZON) * sy;
      pose[i + 2] += mass;
    }
    return ease(t / (SILK.intro * 0.6)); // how far the light has come up
  }

  /* ── WebGL ──────────────────────────────────────────────────────────────── */

  function build(gl, vert, frag) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, frag]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      gl.attachShader(p, sh);
      gl.deleteShader(sh);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const log = gl.getAttachedShaders(p).map((s) => gl.getShaderInfoLog(s)).join("\n");
      throw new Error(`silk shader: ${gl.getProgramInfoLog(p)}\n${log}`);
    }
    const u = {};
    for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) - 1; i >= 0; i--) {
      const { name } = gl.getActiveUniform(p, i);
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  function makeRenderer(gl, silk) {
    if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) {
      throw new Error("no float render targets");
    }
    const { cloth, thread } = silk;
    const sheet = build(gl, SHEET_VERT, SHEET_FRAG);
    const line = build(gl, THREAD_VERT, THREAD_FRAG);
    const light = build(gl, LIGHT_VERT, LIGHT_FRAG);

    // One grid, instanced once per sheet: its triangles, then its lines.
    const grid = gl.createVertexArray(), corners = gl.createBuffer(), order = gl.createBuffer();
    let mesh = 0, faces = 0, edges = 0;
    const weave = (n) => {
      if (n === mesh) return;
      mesh = n;
      faces = n * n * 6;
      edges = n * (n + 1) * 2;
      const uv = new Float32Array((n + 1) * (n + 1) * 2), idx = new Uint16Array(faces + 2 * edges);
      for (let i = 0, k = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
        uv[k++] = i / n;
        uv[k++] = j / n;
      }
      const at = (i, j) => i * (n + 1) + j;
      for (let i = 0, k = 0; i < n; i++) for (let j = 0; j < n; j++, k += 6) {
        idx.set([at(i, j), at(i + 1, j), at(i, j + 1), at(i, j + 1), at(i + 1, j), at(i + 1, j + 1)], k);
      }
      for (let i = 0, k = faces; i < n; i++) for (let j = 0; j <= n; j++, k += 2) {
        idx.set([at(i, j), at(i + 1, j)], k);
        idx.set([at(j, i), at(j, i + 1)], k + edges);
      }
      gl.bindVertexArray(grid);
      gl.bindBuffer(gl.ARRAY_BUFFER, corners);
      gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(sheet.p, "aUV");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, order);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    };
    const none = gl.createVertexArray();

    const texture = (format, type, w, h, data, filter) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, gl.RGBA, type, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    const layers = [cloth, thread].map((part) => {
      const wide = part.rows * part.cols;
      return {
        part, wide,
        points: texture(gl.RGBA32F, gl.FLOAT, wide, part.count, null, gl.NEAREST),
        tint: texture(gl.RGBA32F, gl.FLOAT, part.colours / part.count, part.count, part.tint, gl.NEAREST),
      };
    });

    // Each tree is summed into its own texture.
    const targets = [0, 1].map(() => ({ frame: gl.createFramebuffer(), depth: null }));
    let W = 0, H = 0;

    const size = (w, h, n) => {
      weave(n);
      if (w === W && h === H) return;
      W = w; H = h;
      gl.canvas.width = w;
      gl.canvas.height = h;
      for (const t of targets) {
        if (t.depth) gl.deleteTexture(t.depth);
        t.depth = texture(gl.RGBA16F, gl.HALF_FLOAT, w, h, null, gl.LINEAR);
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.frame);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.depth, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error("float render target refused");
        }
      }
    };

    const bind = (unit, t) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); };

    // `poses`: control points of one tree, or of two while they dissolve.
    const draw = (poses, mix, fade) => {
      // Same framing as object-fit: cover on a square video.
      const side = Math.max(W, H), sx = side / W, sy = side / H;

      const [sheets, threads] = layers;
      const load = (layer, prog, points) => {
        const { first, cells, cols, count } = layer.part;
        gl.useProgram(prog.p);
        bind(1, layer.tint);
        bind(0, layer.points);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layer.wide, count, gl.RGBA, gl.FLOAT, points.subarray(first * 4, (first + cells) * 4));
        gl.uniform1i(prog.u.uPoints, 0);
        gl.uniform1i(prog.u.uTint, 1);
        gl.uniform1i(prog.u.uN, cols);
        gl.uniform4f(prog.u.uView, 2 * sx, -2 * sy, -sx, sy);
      };

      gl.viewport(0, 0, W, H);
      gl.clearColor(0, 0, 0, 0);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      poses.forEach((points, i) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets[i].frame);
        gl.clear(gl.COLOR_BUFFER_BIT);

        load(sheets, sheet, points);
        gl.uniform1f(sheet.u.uPixel, 1 / side);
        gl.uniform1f(sheet.u.uBlur, 0.5 * SILK.focus / side);
        gl.uniform1f(sheet.u.uCell, 1 / mesh);
        gl.bindVertexArray(grid);
        gl.uniform1i(sheet.u.uWeave, 0);
        gl.drawElementsInstanced(gl.TRIANGLES, faces, gl.UNSIGNED_SHORT, 0, sheets.part.count);
        for (const k of [0, 1]) {
          gl.uniform1i(sheet.u.uWeave, k + 1);
          gl.drawElementsInstanced(gl.LINES, edges, gl.UNSIGNED_SHORT, (faces + k * edges) * 2, sheets.part.count);
        }

        // Never thinner than a pixel, or threads would break up into dots.
        load(threads, line, points);
        const half = Math.max(SILK.thread / 624, 0.9 / side);
        gl.uniform2f(line.u.uWidth, half, 1 / (half * 624));
        gl.bindVertexArray(none);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (THREAD_STEPS + 1), threads.part.count);
      });
      gl.disable(gl.BLEND);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(light.p);
      bind(1, targets[1].depth);
      bind(0, targets[0].depth);
      gl.uniform1i(light.u.uDepth, 0);
      gl.uniform1i(light.u.uDepthB, 1);
      gl.uniform1f(light.u.uMix, poses.length > 1 ? mix : 0);
      gl.uniform1f(light.u.uFade, fade);
      gl.uniform1f(light.u.uRow, 624 / side);
      const blur = Math.min(1.3, Math.max(0.7, SILK.soft * side / 624)); // under 0.7 stair-steps crawl
      const one = Math.exp(-0.5 / (blur * blur)), two = Math.exp(-2 / (blur * blur)), all = 1 + 2 * (one + two);
      gl.uniform3f(light.u.uSoft, 1 + two / (one + two), 1 / all, (one + two) / all);
      gl.uniform4f(light.u.uFrame, 1 / sx, -1 / sy, 0.5 - 0.5 / sx, 0.5 + 0.5 / sy);
      gl.bindVertexArray(none);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    return { size, draw };
  }

  /* ── the hero ───────────────────────────────────────────────────────────── */

  // Starts the silk on `canvas`, listening for the pointer on `stage`. Resolves
  // to a stop function; rejects if this browser cannot draw it, so the caller
  // can fall back to the clips.
  async function mount(canvas, stage) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "high-performance" });
    if (!gl || typeof DecompressionStream === "undefined") throw new Error("WebGL2 unavailable");

    const touch = window.matchMedia("(pointer: coarse)").matches;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = still ? 2 : 0; // where in the dance to begin
    const silk = await load(SILK.data, start);
    const { cells } = silk;
    let renderer = makeRenderer(gl, silk);

    // Each clip keeps its own pose, and how far the pointer has pushed it.
    const trees = silk.clips.map(() => ({
      pose: new Float32Array(cells * 4),
      sway: new Float32Array(cells * 2),
      speed: new Float32Array(cells * 2),
      moving: false,
    }));

    /* size and quality */

    // Changing the size of a canvas empties it. So nothing here does that by itself:
    // it clears `fitted`, and render() fits the canvas just before it draws. At any
    // other moment an empty canvas would reach the screen and the tree would blink.
    let quality = 1, fitted = false;
    const fit = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      const most = touch ? SILK.maxPixelsTouch : SILK.maxPixels;
      const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(most / (w * h))) * quality;
      renderer.size(Math.round(w * dpr), Math.round(h * dpr), Math.round((touch ? SILK.meshTouch : SILK.mesh) * Math.sqrt(quality)));
      fitted = true;
    };

    /* pointer: frame coordinates, y down */

    const ptr = { x: 0, y: 0, vx: 0, vy: 0, seen: 0 };
    const gusts = [];
    const toFrame = (e) => {
      const r = canvas.getBoundingClientRect(), side = Math.max(r.width, r.height);
      return [(e.clientX - r.left - r.width / 2) / side + 0.5, (e.clientY - r.top - r.height / 2) / side + 0.5];
    };
    const onMove = (e) => {
      const [x, y] = toFrame(e), now = e.timeStamp, dt = (now - ptr.seen) / 1000;
      if (dt > 0 && dt < 0.12) {
        ptr.vx += ((x - ptr.x) / dt - ptr.vx) * 0.35;
        ptr.vy += ((y - ptr.y) / dt - ptr.vy) * 0.35;
      } else {
        ptr.vx = ptr.vy = 0;
      }
      ptr.x = x; ptr.y = y; ptr.seen = now;
    };
    const CONTROLS = ".mixer, button, a, input, select, textarea, [role='button']";
    const onDown = (e) => {
      if (e.target.closest && e.target.closest(CONTROLS)) return;
      const [x, y] = toFrame(e);
      gusts.push({ x, y, age: 0 });
      if (gusts.length > 4) gusts.shift();
    };

    const blow = (showing, dt) => {
      const calm = Math.exp(-dt * 7);
      ptr.vx *= calm; ptr.vy *= calm;
      for (const g of gusts) g.age += dt;
      while (gusts.length && gusts[0].age > 2.2) gusts.shift();

      const pace = Math.hypot(ptr.vx, ptr.vy), wind = pace > 0.004;
      const push = Math.min(1, 2.2 / (pace + 1e-6)) * SILK.wind * 9 * dt;
      const wx = ptr.vx * push, wy = ptr.vy * push;
      const r2 = 1 / (SILK.windRadius * SILK.windRadius), w2 = 1 / (SILK.gustWidth * SILK.gustWidth);
      const hold = Math.exp(-SILK.damping * dt), k = SILK.stiffness * dt;

      for (const tree of showing) {
        if (!wind && !gusts.length && !tree.moving) continue;
        const { pose, sway, speed } = tree;
        let most = 0;
        for (let i = 0, j = 0; i < cells * 4; i += 4, j += 2) {
          const x = pose[i], y = pose[i + 1];
          let ax = -k * sway[j], ay = -k * sway[j + 1];
          if (wind) {
            const dx = x - ptr.x, dy = y - ptr.y, f = Math.exp(-(dx * dx + dy * dy) * r2);
            ax += wx * f; ay += wy * f;
          }
          for (const g of gusts) {
            const dx = x - g.x, dy = y - g.y, r = Math.sqrt(dx * dx + dy * dy) + 1e-4;
            const e = r - g.age * SILK.gustSpeed, f = (Math.exp(-e * e * w2 - g.age * 1.6) * SILK.gust * 6 * dt) / r;
            ax += dx * f; ay += dy * f;
          }
          // The hem stays on the floor.
          const free = Math.min(1, Math.max(0, (HORIZON - y) * 3.2));
          speed[j] = (speed[j] + ax * free) * hold;
          speed[j + 1] = (speed[j + 1] + ay * free) * hold;
          sway[j] += speed[j] * dt;
          sway[j + 1] += speed[j + 1] * dt;
          pose[i] += sway[j];
          pose[i + 1] += sway[j + 1];
          most = Math.max(most, Math.abs(sway[j]) + Math.abs(speed[j]), Math.abs(sway[j + 1]) + Math.abs(speed[j + 1]));
        }
        tree.moving = most > 2e-5;
        if (!tree.moving) { sway.fill(0); speed.fill(0); }
      }
    };

    /* one frame */

    let time = start, age = 0; // of the dance, and since the first picture
    let tempo = 0; // 1 is the speed of the clips
    const render = (t, dt) => {
      const { parts, mix } = score(t);
      const showing = parts.map(([clip, frame]) => {
        setPose(trees[clip].pose, silk, clip, frame);
        return trees[clip];
      });
      if (!still) blow(showing, dt);
      if (!fitted) fit();
      const light = !still && age < SILK.intro ? rise(showing[0].pose, age) : 1;
      renderer.draw(showing.map((tree) => tree.pose), mix, light);
      return showing.length;
    };

    /* loop: stops completely when the hero is off screen or the tab is hidden */

    let raf = 0, last = 0, onScreen = true, lost = false, dead = false;

    // Draw less if frames are slow. Judged on the median, so one hiccup while the
    // page loads does not count, and separately for one tree and two, because two
    // cost twice as much.
    const pace = [1, 2].map(() => ({ cuts: 0, before: 0, from: 1 }));
    let times = [], count = 0, settled = false;
    const tune = (dt, n) => {
      if (settled || age < SILK.intro) return;
      if (n !== count) { count = n; times = []; return; }
      if (times.push(dt) < 40) return;
      const median = times.sort((a, b) => a - b)[20], p = pace[n - 1];
      times = [];
      if (p.cuts && median < p.before * 0.92) p.cuts = 0; // that helped
      if (p.cuts === 2) {
        // Drawing less changed nothing, so drawing is not what is slow (a battery
        // saver capping the frame rate, say). Put it back for good.
        quality = p.from;
        settled = true;
      } else if (median > 1 / 45 && quality > 0.45) {
        if (!p.cuts) { p.before = median; p.from = quality; }
        p.cuts++;
        quality *= 0.8;
      } else return;
      fitted = false;
    };

    const tick = (now) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 9.2) return; // silk is slow: a 120 Hz screen gets every second frame
      const dt = last ? Math.min((now - last) / 1000, 0.1) : 0;
      last = now;
      age += dt;
      // The dance must not outrun the download. Short of data it eases into slow
      // motion, and picks up again as more comes in.
      tempo += (Math.min(1, (silk.until - time) / 2.4) - tempo) * Math.min(1, dt / 0.6);
      time = Math.min(time + dt * tempo, silk.until);
      tune(dt, render(time, dt));
    };
    const update = () => {
      const run = !still && onScreen && !document.hidden && !lost && !dead;
      if (run && !raf) { last = 0; raf = requestAnimationFrame(tick); }
      if (!run && raf) { cancelAnimationFrame(raf); raf = 0; }
    };

    const onResize = () => { fitted = false; if (!raf && !lost) render(time, 0); };
    const onLost = (e) => { e.preventDefault(); lost = true; update(); };
    const onRestored = () => { renderer = makeRenderer(gl, silk); lost = fitted = false; render(time, 0); update(); };
    const seen = new IntersectionObserver((list) => { onScreen = list[list.length - 1].isIntersecting; update(); });
    const sized = new ResizeObserver(onResize);

    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onRestored);
    document.addEventListener("visibilitychange", update);
    if (!still) {
      stage.addEventListener("pointermove", onMove, { passive: true });
      stage.addEventListener("pointerdown", onDown);
    }

    render(time, 0);
    seen.observe(canvas);
    sized.observe(canvas);
    update();

    const stop = () => {
      dead = true;
      update();
      seen.disconnect();
      sized.disconnect();
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      document.removeEventListener("visibilitychange", update);
      stage.removeEventListener("pointermove", onMove);
      stage.removeEventListener("pointerdown", onDown);
      const free = gl.getExtension("WEBGL_lose_context");
      if (free) free.loseContext();
    };
    stop.loaded = silk.rest; // settles once all the data is in, or never will be
    return stop;
  }

  window.Silk = { mount, SILK };
})();

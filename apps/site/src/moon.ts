/**
 * Draws moons with WebGL: every host has one, with a surface of its own.
 *
 * A surface (hills, craters, stains) is worked out once per host and kept as a
 * picture of slopes. Lighting it is then cheap, so a moon can wax smoothly.
 */

export interface Body {
  hostId: number
  /** Centre and radius, in CSS pixels. */
  x: number
  y: number
  r: number
  /** 0 is a new moon, all dark. 1 is nearly full. */
  lit: number
  /** 0 is not there. */
  alpha: number
}

interface Look {
  /** Darkest and lightest ground, and the colour of stains. */
  low: number[]
  high: number[]
  stain: number[]
  craters: number
  /** How much of the surface is stained, and how stretched the stains are. */
  stains: number
  stretch: number
}

/** Loosely after real moons. A host keeps the look of its number. */
const LOOKS: Look[] = [
  { low: [0.3, 0.29, 0.29], high: [0.87, 0.83, 0.77], stain: [0.24, 0.24, 0.26], craters: 1, stains: 0.55, stretch: 1 }, // Luna
  { low: [0.62, 0.42, 0.15], high: [0.98, 0.86, 0.5], stain: [0.45, 0.17, 0.07], craters: 0.25, stains: 0.5, stretch: 1 }, // Io
  { low: [0.55, 0.56, 0.6], high: [0.95, 0.96, 0.98], stain: [0.55, 0.3, 0.18], craters: 0.12, stains: 0.42, stretch: 6 }, // Europa
  { low: [0.17, 0.14, 0.12], high: [0.74, 0.66, 0.56], stain: [0.1, 0.09, 0.09], craters: 1.25, stains: 0.35, stretch: 1 }, // Callisto
  { low: [0.55, 0.36, 0.33], high: [0.97, 0.82, 0.76], stain: [0.35, 0.33, 0.38], craters: 0.35, stains: 0.45, stretch: 2.5 }, // Triton
  { low: [0.25, 0.31, 0.36], high: [0.74, 0.84, 0.88], stain: [0.16, 0.2, 0.26], craters: 0.85, stains: 0.4, stretch: 1.6 }, // Titania
  { low: [0.36, 0.15, 0.09], high: [0.88, 0.52, 0.36], stain: [0.2, 0.1, 0.09], craters: 0.9, stains: 0.45, stretch: 1.3 }, // Oberon, redder
  { low: [0.36, 0.38, 0.3], high: [0.85, 0.86, 0.72], stain: [0.27, 0.23, 0.17], craters: 0.7, stains: 0.55, stretch: 2 }, // Ganymede
]

const QUAD = `
attribute vec2 corner; varying vec2 uv;
uniform vec4 place; /* centre, radius, in clip space */
void main() { uv = corner; gl_Position = vec4(place.xy + corner * place.zw, 0., 1.); }`

const SURFACE = `
precision highp float;
varying vec2 uv;
uniform float seed, craterAmount, stainAmount, stretch;

vec3 hash3(vec3 p) {
  p = fract((p + seed * 7.13) * vec3(.1031, .1030, .0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  float a = mix(mix(mix(hash3(i).x, hash3(i + vec3(1, 0, 0)).x, f.x), mix(hash3(i + vec3(0, 1, 0)).x, hash3(i + vec3(1, 1, 0)).x, f.x), f.y),
                mix(mix(hash3(i + vec3(0, 0, 1)).x, hash3(i + vec3(1, 0, 1)).x, f.x), mix(hash3(i + vec3(0, 1, 1)).x, hash3(i + vec3(1, 1, 1)).x, f.x), f.y), f.z);
  return a * 2. - 1.;
}
float fbm(vec3 p) {
  float v = 0., a = .5;
  for (int i = 0; i < 6; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= .5; }
  return v;
}
/* x: height, y: brightness thrown out by young craters */
vec2 craterField(vec3 p, float scale, float often) {
  vec3 q = p * scale, cell = floor(q);
  vec2 sum = vec2(0.);
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) for (int k = -1; k <= 1; k++) {
    vec3 c = cell + vec3(float(i), float(j), float(k));
    vec3 h = hash3(c);
    if (h.z > often) continue;
    vec3 at = c + .2 + .6 * hash3(c + 17.);
    float rad = .14 + .34 * h.x * h.x;
    float d = distance(q, at) / rad;
    if (d > 1.9) continue;
    float bowl = d < 1. ? (d * d * d - 1.) * .55 : 0.;
    float rim = .34 * exp(-pow((d - 1.) / .2, 2.));
    float young = step(.72, h.y);
    sum += rad * vec2(bowl + rim, young * 2.4 * exp(-d * 1.7));
  }
  return vec2(sum.x / scale, sum.y);
}
vec3 ground(vec3 p) {
  float hills = fbm(p * 1.9) * .06 + fbm(p * 9.) * .012;
  vec2 big = craterField(p, 1.7, .5 * craterAmount), mid = craterField(p + 3.1, 3.9, .6 * craterAmount), small = craterField(p + 5.7, 9.5, .6 * craterAmount);
  float height = hills + (big.x + mid.x) * 1.0 + small.x * .8;
  float bright = .5 + fbm(p * 2.7 + 4.) * .55 + fbm(p * 13.) * .22 + big.y * .3 + mid.y * .35 + small.y * .3;
  vec3 s = p * vec3(1., stretch, 1.);
  float stain = smoothstep(.62 - stainAmount * .8, .98 - stainAmount * .8, .5 + fbm(s * 1.5 + 9.) * 1.15);
  return vec3(height, bright, stain);
}
void main() {
  float r2 = dot(uv, uv);
  vec2 q = r2 > .998 ? uv * sqrt(.998 / r2) : uv;
  vec3 n = vec3(q, sqrt(1. - dot(q, q)));
  float t = seed * 2.4, u = .5 + seed;
  mat3 turn = mat3(cos(t), 0., sin(t), 0., 1., 0., -sin(t), 0., cos(t)) * mat3(1., 0., 0., 0., cos(u), -sin(u), 0., sin(u), cos(u));
  vec3 right = normalize(cross(vec3(0., 1., 0.), n)), up = cross(n, right);
  const float e = .004;
  vec3 here = ground(turn * n);
  float hx = ground(turn * normalize(n + right * e)).x - here.x, hy = ground(turn * normalize(n + up * e)).x - here.x;
  vec3 slope = normalize(n - (right * hx + up * hy) / e * .85);
  gl_FragColor = vec4(slope.xy * .5 + .5, clamp(here.y, 0., 1.), clamp(here.z, 0., 1.));
}`

const LIT = `
precision highp float;
varying vec2 uv;
uniform sampler2D surface;
uniform vec3 low, high, stain;
uniform float lit, alpha, edge;
void main() {
  float r2 = dot(uv, uv);
  float cover = 1. - smoothstep(1. - 2. * edge, 1., sqrt(r2));
  if (cover <= 0.) discard;
  vec4 s = texture2D(surface, uv * .5 + .5);
  vec3 round = vec3(uv, sqrt(max(0., 1. - r2)));
  vec3 n = vec3(s.xy * 2. - 1., 0.);
  n.z = sqrt(max(.0, 1. - dot(n.xy, n.xy)));
  /* The sun starts behind the moon and swings round to the front, from the upper left. */
  float phase = mix(3.02, .62, lit);
  vec3 sun = vec3(sin(phase) * vec2(-.86, .51), cos(phase));
  float sees = smoothstep(-.03, .1, dot(round, sun));
  float direct = max(dot(n, sun), 0.);
  float dusty = direct / (direct + max(round.z, .05) + .02) * 1.7;
  float light = sees * mix(direct, dusty, .45);
  vec3 paint = mix(mix(low, high, smoothstep(.12, .92, s.z)), stain, s.w * .72);
  float rim = pow(1. - round.z, 3.2);
  float side = .5 + .5 * dot(normalize(uv + 1e-4), vec2(-.86, .51));
  vec3 dusk = paint * .03 + vec3(.62, .63, .68) * pow(rim, 1.4) * side * side * (1. - lit * .85) + vec3(.045, .05, .064) * rim;
  vec3 colour = paint * paint * light * 1.75 + dusk;
  colour = pow(colour / (1. + colour * .28), vec3(1. / 1.75));
  float a = cover * alpha;
  gl_FragColor = vec4(colour * a, a);
}`

const STAR = `
attribute vec3 star; uniform float scale; varying float shine;
void main() { shine = star.z; gl_Position = vec4(star.xy, 0., 1.); gl_PointSize = scale * (star.z > .85 ? 2.2 : 1.35); }`
const STARLIGHT = `
precision mediump float; varying float shine;
void main() { float d = length(gl_PointCoord - .5) * 2.; float a = (1. - smoothstep(.5, 1., d)) * (.12 + shine * shine * .55); gl_FragColor = vec4(vec3(.93, .93, .98) * a, a); }`

const STARS = 240

export class MoonPainter {
  private gl: WebGLRenderingContext
  private surface: WebGLProgram
  private light: WebGLProgram
  private sky: WebGLProgram
  private corners: WebGLBuffer
  private stars: WebGLBuffer
  private surfaces = new Map<number, { texture: WebGLTexture; px: number }>()

  /** Null if this browser cannot do it. */
  static on(canvas: HTMLCanvasElement): MoonPainter | null {
    try {
      const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false })
      return gl && new MoonPainter(gl)
    } catch (e) {
      console.warn(e)
      return null
    }
  }

  private constructor(gl: WebGLRenderingContext) {
    this.gl = gl
    this.surface = program(gl, QUAD, SURFACE)
    this.light = program(gl, QUAD, LIT)
    this.sky = program(gl, STAR, STARLIGHT)
    this.corners = buffer(gl, [-1, -1, 1, -1, -1, 1, 1, 1])
    // The same sky every time.
    let x = 7
    const random = () => (x = (x * 16807) % 2147483647) / 2147483647
    this.stars = buffer(gl, Array.from({ length: STARS }, () => [random() * 2 - 1, random() * 2 - 1, random() ** 2]).flat())
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }

  private quad(p: WebGLProgram, place: number[]) {
    const { gl } = this
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners)
    const corner = gl.getAttribLocation(p, 'corner')
    gl.enableVertexAttribArray(corner)
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0)
    gl.uniform4fv(gl.getUniformLocation(p, 'place'), place)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  /** A host's surface, fine enough for a moon of this radius in pixels. */
  private surfaceOf(hostId: number, radius: number): WebGLTexture {
    const px = radius > 160 ? 768 : 256
    const known = this.surfaces.get(hostId)
    if (known && known.px >= px) return known.texture
    const { gl } = this
    if (known) gl.deleteTexture(known.texture)
    const texture = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, px, px, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v)
    const target = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, target)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    gl.viewport(0, 0, px, px)
    gl.disable(gl.BLEND)
    gl.useProgram(this.surface)
    const look = LOOKS[hostId % LOOKS.length]
    for (const [name, value] of [['seed', (hostId % 61) + 0.37], ['craterAmount', look.craters], ['stainAmount', look.stains], ['stretch', look.stretch]] as const)
      gl.uniform1f(gl.getUniformLocation(this.surface, name), value)
    this.quad(this.surface, [0, 0, 1, 1])
    gl.enable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.deleteFramebuffer(target)
    this.surfaces.set(hostId, { texture, px })
    return texture
  }

  draw(width: number, height: number, dpr: number, bodies: Body[], sky: boolean) {
    const { gl } = this
    const textures = bodies.map((b) => this.surfaceOf(b.hostId, b.r * dpr))
    const { canvas } = gl
    const [w, h] = [Math.round(width * dpr), Math.round(height * dpr)]
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h })
    gl.viewport(0, 0, w, h)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if (sky) {
      gl.useProgram(this.sky)
      gl.bindBuffer(gl.ARRAY_BUFFER, this.stars)
      const star = gl.getAttribLocation(this.sky, 'star')
      gl.enableVertexAttribArray(star)
      gl.vertexAttribPointer(star, 3, gl.FLOAT, false, 0, 0)
      gl.uniform1f(gl.getUniformLocation(this.sky, 'scale'), dpr * 1.2)
      gl.drawArrays(gl.POINTS, 0, STARS)
    }
    gl.useProgram(this.light)
    const at = (name: string) => gl.getUniformLocation(this.light, name)
    bodies.forEach((b, i) => {
      if (b.alpha <= 0 || b.r < 0.5) return
      const look = LOOKS[b.hostId % LOOKS.length]
      gl.bindTexture(gl.TEXTURE_2D, textures[i])
      gl.uniform3fv(at('low'), look.low)
      gl.uniform3fv(at('high'), look.high)
      gl.uniform3fv(at('stain'), look.stain)
      gl.uniform1f(at('lit'), b.lit)
      gl.uniform1f(at('alpha'), b.alpha)
      gl.uniform1f(at('edge'), 1 / (b.r * dpr))
      this.quad(this.light, [(b.x / width) * 2 - 1, 1 - (b.y / height) * 2, (b.r / width) * 2, (b.r / height) * 2])
    })
  }

  dispose() {
    for (const { texture } of this.surfaces.values()) this.gl.deleteTexture(texture)
    this.surfaces.clear()
  }
}

function buffer(gl: WebGLRenderingContext, data: number[]): WebGLBuffer {
  const b = gl.createBuffer()!
  gl.bindBuffer(gl.ARRAY_BUFFER, b)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW)
  return b
}

function program(gl: WebGLRenderingContext, vertex: string, fragment: string): WebGLProgram {
  const p = gl.createProgram()!
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader')
    gl.attachShader(p, shader)
  }
  gl.linkProgram(p)
  return p
}

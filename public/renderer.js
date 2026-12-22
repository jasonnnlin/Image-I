const VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;
out vec2 vScreenPx;

uniform vec2 uViewport;

void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vec2 ndc01 = aPos * 0.5 + 0.5;
  vScreenPx = vec2(ndc01.x * uViewport.x, (1.0 - ndc01.y) * uViewport.y);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vScreenPx;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uViewport;
uniform vec2 uImgSize;
uniform int uIsFloat;

uniform vec2 uPan;
uniform float uZoom;
uniform int uRotate;
uniform vec2 uFlip;
uniform float uTile;

uniform vec4 uMask;
uniform int uSingleMode;
uniform int uColorize;
uniform int uUseAlpha;
uniform int uInvert;
uniform float uExposure;
uniform float uGamma;
uniform int uBgMode;
uniform int uPixelGrid;
uniform int uNearest;

vec3 getBackground(vec2 px) {
  if (uBgMode == 2) return vec3(0.0);
  if (uBgMode == 3) return vec3(0.118);
  if (uBgMode == 4) return vec3(0.5);
  if (uBgMode == 5) return vec3(1.0);

  float cell = 12.0;
  vec2 c = floor(px / cell);
  float chk = mod(c.x + c.y, 2.0);
  if (uBgMode == 0) {
    return chk < 0.5 ? vec3(0.14, 0.145, 0.16) : vec3(0.20, 0.21, 0.23);
  }
  return chk < 0.5 ? vec3(0.78) : vec3(0.92);
}

vec2 applyTransformToUv(vec2 uvNorm) {
  vec2 tiledUv = fract(uvNorm * uTile);
  vec2 fUv = (tiledUv - 0.5) * uFlip;
  vec2 rUv = fUv;
  if (uRotate == 1) rUv = vec2(fUv.y, -fUv.x);
  else if (uRotate == 2) rUv = vec2(-fUv.x, -fUv.y);
  else if (uRotate == 3) rUv = vec2(-fUv.y, fUv.x);
  return rUv + 0.5;
}

vec4 sampleChannelTex(vec2 texUv, vec2 imgSize) {
  vec2 texelPos = texUv * imgSize;
  if (uNearest == 1 || uZoom >= 2.0) {
    ivec2 ip = clamp(ivec2(floor(texelPos)), ivec2(0), ivec2(imgSize) - 1);
    return texelFetch(uTex, ip, 0);
  }
  return texture(uTex, texUv);
}

vec3 shadeSample(vec4 sampleCol, vec2 texelPos, bool isFloatTex) {
  vec3 exposedRgb = sampleCol.rgb * exp2(uExposure);
  vec4 val = vec4(exposedRgb, sampleCol.a);

  vec3 outRgb = vec3(0.0);
  if (uSingleMode == 1) {
    float ch = dot(val, uMask);
    if (uInvert == 1) ch = 1.0 - ch;
    if (uColorize == 1 && uMask.a < 0.5) {
      outRgb = uMask.rgb * ch;
    } else {
      outRgb = vec3(ch);
    }
    outRgb = pow(max(outRgb, 0.0), vec3(1.0 / max(uGamma, 0.01)));
  } else {
    vec3 masked = val.rgb * uMask.rgb;
    if (uInvert == 1) {
      masked = (1.0 - val.rgb) * uMask.rgb;
    }
    masked = pow(max(masked, 0.0), vec3(1.0 / max(uGamma, 0.01)));
    float outAlpha = (uUseAlpha == 1) ? clamp(val.a, 0.0, 1.0) : 1.0;
    vec3 bg = getBackground(vScreenPx);
    outRgb = mix(bg, masked, outAlpha);
  }

  // Pixel grid overlay
  if (uPixelGrid == 1 && uZoom >= 8.0) {
    vec2 frac = fract(texelPos);
    float lineW = 1.0 / uZoom;
    if (frac.x < lineW || frac.y < lineW) {
      outRgb = mix(outRgb, vec3(0.5), 0.35);
    }
  }

  return outRgb;
}

void main() {
  vec2 effSizeA = (uRotate == 1 || uRotate == 3) ? uImgSize.yx : uImgSize;
  vec2 center = uViewport * 0.5 + uPan;
  vec2 rel = (vScreenPx - center) / uZoom;
  vec2 uvNorm = rel / effSizeA + 0.5;

  if (uvNorm.x < 0.0 || uvNorm.x > 1.0 || uvNorm.y < 0.0 || uvNorm.y > 1.0) {
    fragColor = vec4(0.067, 0.071, 0.086, 1.0);
    return;
  }

  vec2 texUv = applyTransformToUv(uvNorm);
  vec4 sc = sampleChannelTex(texUv, uImgSize);
  fragColor = vec4(shadeSample(sc, texUv * uImgSize, uIsFloat == 1), 1.0);
}
`;

export class WebGLImageRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true
    });
    if (!this.gl) {
      throw new Error('WebGL2 is not supported in this browser');
    }

    this.hasFloatLinear = Boolean(this.gl.getExtension('OES_texture_float_linear'));
    this.program = this._createProgram(VERT_SRC, FRAG_SRC);
    this.vao = this._createQuadVAO();

    this.texture = null;
    this.imgWidth = 0;
    this.imgHeight = 0;
    this.isFloat = false;

    this.uniforms = {};
    const names = [
      'uTex', 'uViewport', 'uImgSize', 'uIsFloat',
      'uPan', 'uZoom', 'uRotate', 'uFlip', 'uTile',
      'uMask', 'uSingleMode', 'uColorize', 'uUseAlpha', 'uInvert', 'uExposure',
      'uGamma', 'uBgMode', 'uPixelGrid', 'uNearest'
    ];
    for (const n of names) {
      this.uniforms[n] = this.gl.getUniformLocation(this.program, n);
    }
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const msg = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`Shader compile error: ${msg}`);
    }
    return shader;
  }

  _createProgram(vsSrc, fsSrc) {
    const gl = this.gl;
    const vs = this._compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const msg = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`Program link error: ${msg}`);
    }
    return prog;
  }

  _createQuadVAO() {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vao;
  }

  _uploadTexture(decoded) {
    const gl = this.gl;
    const isFloat = Boolean(decoded.isFloat);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (isFloat) {
      const filter = this.hasFloatLinear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA32F,
        decoded.width, decoded.height, 0,
        gl.RGBA, gl.FLOAT, decoded.data
      );
    } else if (decoded.bitmap && !decoded.data) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA8,
        gl.RGBA, gl.UNSIGNED_BYTE, decoded.bitmap
      );
      gl.generateMipmap(gl.TEXTURE_2D);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA8,
        decoded.width, decoded.height, 0,
        gl.RGBA, gl.UNSIGNED_BYTE, decoded.data
      );
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    return tex;
  }

  setImage(decoded) {
    if (this.texture) this.gl.deleteTexture(this.texture);
    this.imgWidth = decoded.width;
    this.imgHeight = decoded.height;
    this.isFloat = Boolean(decoded.isFloat);
    this.texture = this._uploadTexture(decoded);
  }

  clear() {
    const gl = this.gl;
    if (this.texture) {
      gl.deleteTexture(this.texture);
      this.texture = null;
    }
    this.imgWidth = 0;
    this.imgHeight = 0;
    this.isFloat = false;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.067, 0.071, 0.086, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  render(state) {
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);

    if (!this.texture || !this.imgWidth || !this.imgHeight) {
      gl.clearColor(0.067, 0.071, 0.086, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }

    const dpr = state.dpr || 1;

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.uniforms.uTex, 0);

    gl.uniform2f(this.uniforms.uViewport, w, h);
    gl.uniform2f(this.uniforms.uImgSize, this.imgWidth, this.imgHeight);
    gl.uniform1i(this.uniforms.uIsFloat, this.isFloat ? 1 : 0);

    gl.uniform2f(this.uniforms.uPan, state.panX * dpr, state.panY * dpr);
    gl.uniform1f(this.uniforms.uZoom, state.zoom * dpr);
    gl.uniform1i(this.uniforms.uRotate, state.rotate);
    gl.uniform2f(this.uniforms.uFlip, state.flipH ? -1 : 1, state.flipV ? -1 : 1);
    gl.uniform1f(this.uniforms.uTile, state.tile);

    const { r, g, b, a } = state.channels;
    const activeCount = (r ? 1 : 0) + (g ? 1 : 0) + (b ? 1 : 0) + (a ? 1 : 0);
    const singleMode = activeCount === 1 ? 1 : 0;
    const useAlpha = (!singleMode && a) ? 1 : 0;

    gl.uniform4f(this.uniforms.uMask, r ? 1 : 0, g ? 1 : 0, b ? 1 : 0, a ? 1 : 0);
    gl.uniform1i(this.uniforms.uSingleMode, singleMode);
    gl.uniform1i(this.uniforms.uColorize, state.colorizeSingle ? 1 : 0);
    gl.uniform1i(this.uniforms.uUseAlpha, useAlpha);
    gl.uniform1i(this.uniforms.uInvert, state.invert ? 1 : 0);
    gl.uniform1f(this.uniforms.uExposure, state.exposure);
    gl.uniform1f(this.uniforms.uGamma, state.gamma);
    gl.uniform1i(this.uniforms.uBgMode, state.bgMode);
    gl.uniform1i(this.uniforms.uPixelGrid, state.pixelGrid ? 1 : 0);
    gl.uniform1i(this.uniforms.uNearest, state.nearest ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }
}

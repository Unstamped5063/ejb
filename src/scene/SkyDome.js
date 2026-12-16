import * as THREE from 'three';

const BACKDROP_VERTEX = /* glsl */ `
  varying vec3 vDirection;
  void main() {
    vDirection = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const BACKDROP_FRAGMENT = /* glsl */ `
  precision mediump float;

  uniform vec3 uEdge;
  uniform vec3 uCenter;

  varying vec3 vDirection;

  // Fine film-like dither to prevent 8-bit gradient banding on dark matte surfaces
  float dither(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  }

  void main() {
    vec3 dir = normalize(vDirection);
    // Soft quiet museum-gallery radial falloff centered gently behind the photo corridor
    float forward = clamp(-dir.z * 0.5 + 0.5, 0.0, 1.0);
    float vertical = 1.0 - smoothstep(0.0, 0.85, abs(dir.y - 0.06));
    float vignette = smoothstep(0.15, 0.95, forward) * (0.55 + 0.45 * vertical);

    vec3 col = mix(uEdge, uCenter, vignette);
    col += dither(gl_FragCoord.xy) * (1.0 / 255.0);

    gl_FragColor = vec4(col, 1.0);
  }
`;

export function createSkyDome() {
  const geometry = new THREE.SphereGeometry(180, 24, 18);
  const uniforms = {
    uEdge: { value: new THREE.Color('#090c11') },
    uCenter: { value: new THREE.Color('#131922') },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader: BACKDROP_VERTEX,
    fragmentShader: BACKDROP_FRAGMENT,
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;

  return {
    mesh,
    update(_time, cameraPosition, atmosphere) {
      mesh.position.copy(cameraPosition);
      uniforms.uEdge.value.copy(atmosphere.edge);
      uniforms.uCenter.value.copy(atmosphere.center);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

import * as THREE from 'three';

const SNOW_VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uCameraZ;
  uniform float uPixelRatio;

  attribute float aSize;
  attribute float aPhase;

  varying float vAlpha;

  void main() {
    vec3 pos = position;

    // Keep snow strictly behind the active photo focus plane (cameraZ - 7.4)
    // so gentle flakes frame the margins and depth without ever crossing faces
    float nearBound = 8.6;
    float spanZ = 30.0;
    float relZ = mod(pos.z - (uCameraZ - nearBound), spanZ) - spanZ;
    pos.z = (uCameraZ - nearBound) + relZ;

    // Calm, peaceful downward drift with subtle lateral sway
    float spanY = 22.0;
    float speed = 0.38 + aPhase * 0.28;
    float yShift = mod(pos.y - uTime * speed + aPhase * 12.0 + spanY * 0.5, spanY) - spanY * 0.5;
    pos.y = yShift;
    pos.x += sin(uTime * (0.35 + aPhase * 0.25) + aPhase * 6.28) * 0.35;

    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    float dist = max(8.5, -mvPosition.z);

    // Delicate 2.5px-7.5px soft snow circles scaled cleanly for high-DPI displays
    gl_PointSize = clamp((aSize * uPixelRatio * 88.0) / dist, 2.4 * uPixelRatio, 7.5 * uPixelRatio);

    float nearFade = smoothstep(8.5, 10.6, -mvPosition.z);
    float farFade = smoothstep(39.0, 17.0, -mvPosition.z);
    vAlpha = nearFade * farFade * (0.38 + aPhase * 0.26);

    gl_Position = projectionMatrix * mvPosition;
  }
`;

const SNOW_FRAGMENT_SHADER = /* glsl */ `
  precision mediump float;

  uniform vec3 uSnowColor;
  varying float vAlpha;

  void main() {
    float r = length(gl_PointCoord - 0.5);
    if (r > 0.5) discard;
    float soft = smoothstep(0.5, 0.08, r);
    gl_FragColor = vec4(uSnowColor, soft * vAlpha);
  }
`;

export function createSnowParticles({ isMobile = false } = {}) {
  const count = isMobile ? 240 : 420;
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const phases = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    positions[i * 3] = (Math.random() - 0.5) * 34;
    positions[i * 3 + 1] = (Math.random() - 0.5) * 22;
    positions[i * 3 + 2] = -Math.random() * 30;
    sizes[i] = 0.45 + Math.random() * 0.65;
    phases[i] = Math.random();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));

  const uniforms = {
    uTime: { value: 0 },
    uCameraZ: { value: 0 },
    uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
    uSnowColor: { value: new THREE.Color('#dce6f2') },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader: SNOW_VERTEX_SHADER,
    fragmentShader: SNOW_FRAGMENT_SHADER,
    uniforms,
    transparent: true,
    depthWrite: false,
  });

  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  // Render behind photos so distant snow stays strictly ambient
  points.renderOrder = 1;

  return {
    points,
    update(time, cameraPosition, _scrollVelocity, atmosphere, pixelRatio) {
      uniforms.uTime.value = time;
      uniforms.uCameraZ.value = cameraPosition.z;
      uniforms.uPixelRatio.value = pixelRatio;
      uniforms.uSnowColor.value.copy(atmosphere.snow);
      points.position.x = cameraPosition.x;
      points.position.y = cameraPosition.y;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

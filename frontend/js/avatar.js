/**
 * Three.js avatar renderer.
 * Loads a GLB model with ARKit blendshapes and applies real-time
 * blendshape weights from Audio2Face-3D for lip-synced animation.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

// ARKit 52 blendshape names (standard order from Audio2Face-3D)
const ARKIT_BLENDSHAPES = [
    'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
    'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight',
    'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookDownLeft', 'eyeLookDownRight',
    'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight',
    'eyeLookUpLeft', 'eyeLookUpRight', 'eyeSquintLeft', 'eyeSquintRight',
    'eyeWideLeft', 'eyeWideRight',
    'jawForward', 'jawLeft', 'jawOpen', 'jawRight',
    'mouthClose', 'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft',
    'mouthFrownRight', 'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft',
    'mouthLowerDownRight', 'mouthPressLeft', 'mouthPressRight', 'mouthPucker',
    'mouthRight', 'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower',
    'mouthShrugUpper', 'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft',
    'mouthStretchRight', 'mouthUpperUpLeft', 'mouthUpperUpRight',
    'noseSneerLeft', 'noseSneerRight', 'tongueOut',
];

export class AvatarRenderer {
    constructor(container) {
        this.container = container;
        this.scene = null;
        this.camera = null;
        this.renderer = null;
        this.avatar = null;
        this.meshesWithMorphTargets = [];
        this.blendshapeMap = {}; // Maps ARKit name → {mesh, index}[]
        this.bones = {};
        this.clock = new THREE.Clock();

        // Current and target blendshape weights for smooth interpolation
        this.currentWeights = new Float32Array(52).fill(0);
        this.targetWeights = new Float32Array(52).fill(0);

        // Idle animation state
        this.idleTime = 0;
        this.nextBlinkTime = 0;
        this.isBlinking = false;
        this.blinkProgress = 0;
        this.isSpeaking = false;
        this._speakingTime = 0;
        this._lastSkeletonUpdateTime = -Infinity;
        this._skeletonQueue = [];
        this._skeletonJointNames = [];
        this._baseBoneTransforms = {};

        this.onLoaded = null; // callback when avatar is ready
    }

    init() {
        // Scene
        this.scene = new THREE.Scene();
        this.scene.background = null;

        // Camera — will be adjusted after model loads to frame the head
        const aspect = this.container.clientWidth / this.container.clientHeight;
        this.camera = new THREE.PerspectiveCamera(30, aspect, 0.01, 1000);
        this.camera.position.set(0, 0, 0.5);
        this.camera.lookAt(0, 0, 0);

        // Renderer
        this.renderer = new THREE.WebGLRenderer({
            antialias: true,
            alpha: true,
            powerPreference: 'high-performance',
        });
        this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.2;
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.setClearColor(0x000000, 0);
        this.container.appendChild(this.renderer.domElement);

        // Lighting — cinematic three-point setup
        const keyLight = new THREE.DirectionalLight(0xfff5e6, 2.0);
        keyLight.position.set(2, 3, 2);
        this.scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0xc4d4ff, 0.8);
        fillLight.position.set(-2, 2, 1);
        this.scene.add(fillLight);

        const rimLight = new THREE.DirectionalLight(0x4488ff, 1.5);
        rimLight.position.set(0, 2, -2);
        this.scene.add(rimLight);

        const ambient = new THREE.AmbientLight(0x404060, 0.5);
        this.scene.add(ambient);

        // Handle resize
        window.addEventListener('resize', () => this._onResize());

        // Start render loop
        this._animate();
    }

    async loadAvatar(url) {
        const loader = new GLTFLoader();

        // Set up KTX2 texture decoder (required for compressed textures)
        const ktx2Loader = new KTX2Loader();
        ktx2Loader.setTranscoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/');
        ktx2Loader.detectSupport(this.renderer);
        loader.setKTX2Loader(ktx2Loader);

        // Set up meshopt decoder (for mesh compression)
        loader.setMeshoptDecoder(MeshoptDecoder);

        return new Promise((resolve, reject) => {
            loader.load(
                url,
                (gltf) => {
                    this.avatar = gltf.scene;
                    this.scene.add(this.avatar);

                    // Find all meshes with morph targets and build blendshape map
                    this.avatar.traverse((child) => {
                        if (child.isBone) {
                            this.bones[child.name] = child;
                        }
                        if (child.isMesh && child.morphTargetDictionary) {
                            this.meshesWithMorphTargets.push(child);
                            this._mapBlendshapes(child);
                        }
                    });

                    console.log(`Avatar loaded: ${this.meshesWithMorphTargets.length} meshes with morph targets`);
                    console.log('Mapped blendshapes:', Object.keys(this.blendshapeMap).length);

                    this._poseArms();
                    this._captureBaseBoneTransforms();

                    // Auto-frame camera on the model's head
                    this._frameCameraOnModel();

                    if (this.onLoaded) this.onLoaded();
                    resolve();
                },
                undefined,
                (error) => {
                    console.error('Failed to load avatar:', error);
                    reject(error);
                }
            );
        });
    }

    /**
     * Map ARKit blendshape names to morph target indices on a mesh.
     * Handles multiple naming conventions:
     *   - "browDownLeft" (camelCase)
     *   - "browDown_L" (underscore + abbreviation, Three.js facecap style)
     *   - Case-insensitive fallback
     */
    _mapBlendshapes(mesh) {
        const dict = mesh.morphTargetDictionary;

        // Build a normalized lookup: strip underscores, lowercase, expand L/R
        const dictNormalized = {};
        for (const key of Object.keys(dict)) {
            const norm = this._normalizeBlendshapeName(key);
            dictNormalized[norm] = { key, index: dict[key] };
        }

        for (let i = 0; i < ARKIT_BLENDSHAPES.length; i++) {
            const name = ARKIT_BLENDSHAPES[i];
            const norm = this._normalizeBlendshapeName(name);

            // Try exact match first, then normalized
            let matchKey = null;
            if (dict[name] !== undefined) {
                matchKey = name;
            } else if (dictNormalized[norm]) {
                matchKey = dictNormalized[norm].key;
            }

            if (matchKey !== null) {
                if (!this.blendshapeMap[i]) {
                    this.blendshapeMap[i] = [];
                }
                this.blendshapeMap[i].push({
                    mesh,
                    index: dict[matchKey],
                });
            }
        }
    }

    /**
     * Normalize blendshape name for matching across conventions.
     * "browDown_L" → "browdownleft", "browDownLeft" → "browdownleft"
     */
    _normalizeBlendshapeName(name) {
        return name
            .replace(/_L$/, 'Left')
            .replace(/_R$/, 'Right')
            .replace(/_/g, '')
            .toLowerCase();
    }

    _poseArms() {
        const bones = this.bones;

        // Avaturn rigs in this project load in a T-pose. These mirrored offsets
        // drop the shoulders and swing the upper arms into a neutral stance
        // without folding the forearms across the torso.
        if (bones.LeftShoulder) {
            bones.LeftShoulder.rotation.z -= 0.05;
        }
        if (bones.RightShoulder) {
            bones.RightShoulder.rotation.z += 0.2;
        }
        if (bones.LeftArm) {
            bones.LeftArm.rotation.x += 1.2;
        }
        if (bones.RightArm) {
            bones.RightArm.rotation.x += 1.1;
        }

        this.avatar.traverse((child) => {
            if (child.isSkinnedMesh) child.skeleton.update();
        });
    }

    _captureBaseBoneTransforms() {
        for (const name of ['Head', 'Neck', 'Spine2', 'Spine1', 'Spine']) {
            const bone = this.bones[name];
            if (!bone) continue;
            this._baseBoneTransforms[name] = {
                position: bone.position.clone(),
                quaternion: bone.quaternion.clone(),
            };
        }
    }

    /**
     * Frame the camera on the head bone, centered in the viewport.
     */
    _frameCameraOnModel() {
        // Try to find the Head bone for precise targeting
        let headBone = null;
        let neckBone = null;
        this.avatar.traverse((child) => {
            if (child.isBone) {
                if (child.name === 'Head') headBone = child;
                if (child.name === 'Neck') neckBone = child;
            }
        });

        let lookTarget;
        if (headBone) {
            // Use actual head bone world position
            const headPos = new THREE.Vector3();
            headBone.getWorldPosition(headPos);
            // Aim slightly below head center (between chin and eyes)
            lookTarget = headPos.clone();
            lookTarget.y -= 0.02;
        } else {
            // Fallback: estimate from bounding box
            const box = new THREE.Box3().setFromObject(this.avatar);
            const size = box.getSize(new THREE.Vector3());
            lookTarget = new THREE.Vector3(0, box.min.y + size.y * 0.85, 0);
        }

        // Store for idle animation reference
        this._modelCenter = lookTarget.clone();

        // Distance: frame head + shoulders comfortably
        const fov = this.camera.fov * (Math.PI / 180);
        const frameDim = 0.45; // ~45cm visible height (head + upper shoulders)
        let dist = frameDim / (2 * Math.tan(fov / 2));
        dist *= 1.3;

        this.camera.position.set(lookTarget.x, lookTarget.y, lookTarget.z + dist);
        this.camera.lookAt(lookTarget);
        this.camera.updateProjectionMatrix();

        console.log(`Camera framed on head bone: target=${lookTarget.toArray().map(v => v.toFixed(3))}, dist=${dist.toFixed(3)}`);
    }

    /**
     * Queue blendshape weights for playback at real-time rate.
     * Frames arrive in bursts but are played back at ~30fps.
     * @param {Float32Array} weights - 52 ARKit blendshape weights (0.0 - 1.0)
     */
    setBlendshapeWeights(weights) {
        if (weights.length !== 52) return;
        if (!this._blendshapeQueue) this._blendshapeQueue = [];
        this._blendshapeQueue.push(new Float32Array(weights));
    }

    setSkeletonFrame(frame) {
        if (!frame || !Array.isArray(frame.joints)) return;
        this._skeletonJointNames = frame.joints;
        this._skeletonQueue.push({
            joints: frame.joints,
            rotations: Array.isArray(frame.rotations) ? frame.rotations : [],
            translations: Array.isArray(frame.translations) ? frame.translations : [],
        });
    }

    setSpeaking(isSpeaking) {
        this.isSpeaking = isSpeaking;
        if (!isSpeaking) {
            this._speakingTime = 0;
        }
    }

    clearSpeechAnimation() {
        if (!this._blendshapeQueue) this._blendshapeQueue = [];
        this._blendshapeQueue.length = 0;
        this._skeletonQueue.length = 0;
        this.currentWeights.fill(0);
        this.targetWeights.fill(0);
        this.isSpeaking = false;
        this._speakingTime = 0;
        this._lastSkeletonUpdateTime = -Infinity;

        for (let i = 0; i < 52; i++) {
            const targets = this.blendshapeMap[i];
            if (!targets) continue;
            for (const target of targets) {
                target.mesh.morphTargetInfluences[target.index] = 0;
            }
        }

        for (const boneName of ['Head', 'Neck']) {
            const bone = this.bones[boneName];
            const base = this._baseBoneTransforms[boneName];
            if (!bone || !base) continue;
            bone.quaternion.copy(base.quaternion);
            bone.position.copy(base.position);
        }
    }

    /**
     * Apply blendshape weights from the queue at ~30fps, with smooth lerp.
     */
    _applyBlendshapes(dt) {
        if (!this._blendshapeQueue) this._blendshapeQueue = [];
        if (!this._bsTimer) this._bsTimer = 0;

        this._bsTimer += dt;

        // Pop a frame from the queue every ~33ms (30fps)
        if (this._blendshapeQueue.length > 0 && this._bsTimer >= 1 / 30) {
            this._bsTimer = 0;
            const frame = this._blendshapeQueue.shift();
            this.targetWeights.set(frame);
        }

        // If queue is empty and we were animating, decay to zero
        if (this._blendshapeQueue.length === 0 && !this._bsDecaying) {
            // Keep current target (will lerp to it)
        }

        // Smooth interpolation: lerp current → target
        const lerpFactor = Math.min(1.0, dt * 12); // Smooth

        for (let i = 0; i < 52; i++) {
            this.currentWeights[i] += (this.targetWeights[i] - this.currentWeights[i]) * lerpFactor;

            const targets = this.blendshapeMap[i];
            if (!targets) continue;

            for (const target of targets) {
                target.mesh.morphTargetInfluences[target.index] = this.currentWeights[i];
            }
        }
    }

    _applySkeleton(dt) {
        if (!this.avatar) return;
        if (!this._skTimer) this._skTimer = 0;

        this._skTimer += dt;
        if (this._skeletonQueue.length > 0 && this._skTimer >= 1 / 30) {
            this._skTimer = 0;
            const frame = this._skeletonQueue.shift();
            this._applySkeletonFrame(frame);
            this._lastSkeletonUpdateTime = this.idleTime;
        }

        const skeletonFresh = this.idleTime - this._lastSkeletonUpdateTime < 0.35;
        if (!skeletonFresh) {
            this._applyProceduralSpeechMotion(dt);
        }
    }

    _applySkeletonFrame(frame) {
        const baseTargets = ['Head', 'Neck'];
        for (const boneName of baseTargets) {
            const boneIndex = frame.joints.indexOf(boneName);
            const bone = this.bones[boneName];
            const base = this._baseBoneTransforms[boneName];
            if (!bone || !base || boneIndex === -1) continue;

            if (boneIndex < frame.rotations.length) {
                const quat = frame.rotations[boneIndex];
                if (Array.isArray(quat) && quat.length === 4) {
                    const targetQuat = new THREE.Quaternion(
                        quat[1],
                        quat[2],
                        quat[3],
                        quat[0]
                    );
                    bone.quaternion.copy(base.quaternion).multiply(targetQuat).normalize();
                }
            }

            if (boneIndex < frame.translations.length) {
                const offset = frame.translations[boneIndex];
                if (Array.isArray(offset) && offset.length === 3) {
                    bone.position.copy(base.position);
                    bone.position.x += offset[0];
                    bone.position.y += offset[1];
                    bone.position.z += offset[2];
                }
            } else {
                bone.position.copy(base.position);
            }
        }
    }

    _applyProceduralSpeechMotion(dt) {
        const head = this.bones.Head;
        const neck = this.bones.Neck;
        const headBase = this._baseBoneTransforms.Head;
        const neckBase = this._baseBoneTransforms.Neck;

        if (head && headBase) {
            head.quaternion.copy(headBase.quaternion);
            head.position.copy(headBase.position);
        }
        if (neck && neckBase) {
            neck.quaternion.copy(neckBase.quaternion);
            neck.position.copy(neckBase.position);
        }

        if (!this.isSpeaking || !headBase) return;

        this._speakingTime += dt;

        const jawOpen = this.currentWeights[24] || 0;
        const mouthWidth = (this.currentWeights[45] || 0) + (this.currentWeights[46] || 0);
        const emphasis = Math.min(1, jawOpen * 1.8 + mouthWidth * 0.5 + 0.08);

        const nod = Math.sin(this._speakingTime * 4.4) * 0.05 * emphasis;
        const sway = Math.sin(this._speakingTime * 2.1) * 0.035 * emphasis;
        const tilt = Math.cos(this._speakingTime * 3.3) * 0.02 * emphasis;

        const neckQuat = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(nod * 0.45, sway * 0.35, tilt * 0.5, 'XYZ')
        );
        const headQuat = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(nod, sway, tilt, 'XYZ')
        );

        if (neck && neckBase) {
            neck.quaternion.copy(neckBase.quaternion).multiply(neckQuat).normalize();
        }

        head.quaternion.copy(headBase.quaternion).multiply(headQuat).normalize();
    }

    /**
     * Idle animation: subtle breathing, eye blinks, micro head movement.
     */
    _updateIdle(dt) {
        this.idleTime += dt;

        // Breathing: subtle head movement
        if (this.avatar && this._modelCenter) {
            const breathe = Math.sin(this.idleTime * 1.5) * 0.0005;
            this.avatar.position.y = breathe;
        }

        // Eye blinks
        if (this.idleTime > this.nextBlinkTime && !this.isBlinking) {
            this.isBlinking = true;
            this.blinkProgress = 0;
        }

        if (this.isBlinking) {
            this.blinkProgress += dt * 8; // Blink speed
            let blinkWeight = 0;

            if (this.blinkProgress < 0.5) {
                blinkWeight = this.blinkProgress * 2; // Close
            } else if (this.blinkProgress < 1.0) {
                blinkWeight = 2 - this.blinkProgress * 2; // Open
            } else {
                this.isBlinking = false;
                this.nextBlinkTime = this.idleTime + 2 + Math.random() * 4; // 2-6 seconds
            }

            // Apply blink to eye blendshapes (indices 8 and 9)
            const blinkTargetsL = this.blendshapeMap[8]; // eyeBlinkLeft
            const blinkTargetsR = this.blendshapeMap[9]; // eyeBlinkRight
            if (blinkTargetsL) {
                for (const t of blinkTargetsL) {
                    t.mesh.morphTargetInfluences[t.index] = Math.max(
                        this.currentWeights[8], blinkWeight
                    );
                }
            }
            if (blinkTargetsR) {
                for (const t of blinkTargetsR) {
                    t.mesh.morphTargetInfluences[t.index] = Math.max(
                        this.currentWeights[9], blinkWeight
                    );
                }
            }
        }

        // Subtle camera sway for cinematic feel
        if (this._modelCenter) {
            const swayX = Math.sin(this.idleTime * 0.3) * 0.003;
            const swayY = Math.cos(this.idleTime * 0.2) * 0.002;
            this.camera.position.x = this._modelCenter.x + swayX;
            this.camera.position.y = this._modelCenter.y + swayY;
        }
    }

    _animate() {
        requestAnimationFrame(() => this._animate());

        const dt = this.clock.getDelta();

        this._applyBlendshapes(dt);
        this._applySkeleton(dt);
        this._updateIdle(dt);

        this.renderer.render(this.scene, this.camera);
    }

    _onResize() {
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h);
    }

    destroy() {
        window.removeEventListener('resize', this._onResize);
        if (this.renderer) {
            this.renderer.dispose();
        }
    }
}

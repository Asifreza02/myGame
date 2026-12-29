import * as THREE from 'three';

const damp = (current, target, dt, rate = 12) => {
  const blend = 1 - Math.exp(-rate * Math.min(Math.max(dt, 0), 0.1));
  return THREE.MathUtils.lerp(current, target, blend);
};

const getClipActionName = (clip) => clip.name.split('|').at(-1).toLowerCase();

export class HumanoidAnimator {
  constructor(poseRoot, model, clips = model.animations || []) {
    this.poseRoot = poseRoot;
    this.model = model;
    this.mixer = new THREE.AnimationMixer(model);
    this.actions = new Map();
    this.activeAction = null;
    this.activeKey = null;

    // Cache bones & weapon once (zero runtime traversal allocations)
    this.weapon = model.getObjectByName('anim-weapon');
    this.spine = model.getObjectByName('Spine1') || model.getObjectByName('Spine');
    this.upperSpine = model.getObjectByName('Spine2') || this.spine;
    this.head = model.getObjectByName('Head') || model.getObjectByName('Neck');
    this.rightArm = model.getObjectByName('RightArm');
    this.rightForeArm = model.getObjectByName('RightForeArm');

    this.wasGrounded = true;
    this.landingTimer = 1.0;
    this.airborneTimer = 0;
    this.smoothCast = 0;
    this.smoothStrafe = 0;
    this.smoothPitch = 0;
    this.smoothAttack = 0;

    const clipFor = (names) => clips.find((clip) => names.includes(getClipActionName(clip)));
    const idleClip = clipFor(['idle']);
    const walkClip = clipFor(['walk']) || idleClip;
    const runClip = clipFor(['run']) || walkClip;
    const jumpClip = clipFor(['jump']) || runClip;
    const attackClip = clipFor(['punch', 'attack']) || runClip;
    const deathClip = clipFor(['death']);

    for (const [key, clip] of Object.entries({
      idle: idleClip,
      walk: walkClip,
      run: runClip,
      jump: jumpClip,
      attack: attackClip,
      death: deathClip,
    })) {
      if (clip) this.actions.set(key, this.mixer.clipAction(clip));
    }

    this.update(0, { grounded: true });
  }

  selectAction(key) {
    const action = this.actions.get(key) || this.actions.get('idle');
    if (!action || action === this.activeAction) return;

    const previous = this.activeAction;
    if (key !== 'attack' && key !== 'jump' && key !== 'death') {
      if (previous && (this.activeKey === 'walk' || this.activeKey === 'run') && (key === 'walk' || key === 'run')) {
        // Synchronize stride phase between walk and run so limbs transition seamlessly
        const prevDuration = previous.getClip().duration || 1;
        const nextDuration = action.getClip().duration || 1;
        const phase = ((previous.time / prevDuration) % 1 + 1) % 1;
        action.time = phase * nextDuration;
      } else {
        action.reset();
      }
    } else {
      action.reset();
    }

    action.enabled = true;
    action.setEffectiveWeight(1);
    action.setEffectiveTimeScale(1);
    if (key === 'attack' || key === 'jump' || key === 'death') {
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
    } else {
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.clampWhenFinished = false;
    }
    action.play();
    const fadeDuration = (key === 'attack' || key === 'jump') ? 0.12 : 0.2;
    if (previous) action.crossFadeFrom(previous, fadeDuration, false);
    this.activeAction = action;
    this.activeKey = key;
  }

  update(dt, state = {}) {
    if (!this.poseRoot || !this.mixer) return;

    const frame = Math.min(Math.max(dt, 0), 0.1);
    const isAlive = state.alive !== false;
    const attackProgress = THREE.MathUtils.clamp(state.attackProgress || 0, 0, 1);
    const castProgress = THREE.MathUtils.clamp(state.castProgress || 0, 0, 1);
    const isCasting = Boolean(state.casting) || castProgress > 0;
    const isGrounded = state.grounded !== false;

    if (!this.wasGrounded && isGrounded) {
      this.landingTimer = 0;
    }
    this.wasGrounded = isGrounded;
    this.landingTimer = Math.min(1.0, this.landingTimer + frame / 0.22);

    // Airborne hysteresis prevents 1-frame terrain bumps from snapping into jump
    if (isGrounded) {
      this.airborneTimer = 0;
    } else {
      this.airborneTimer += frame;
    }
    const isReallyAirborne = (!isGrounded && (this.airborneTimer > 0.2 || (state.verticalVelocity && state.verticalVelocity > 2.2))) || Boolean(state.vaulting);

    let actionKey = 'idle';
    if (!isAlive && this.actions.has('death')) {
      actionKey = 'death';
    } else if (attackProgress > 0) {
      actionKey = 'attack';
    } else if (isReallyAirborne) {
      actionKey = 'jump';
    } else if (state.moving) {
      actionKey = state.sprinting ? 'run' : 'walk';
    }

    this.selectAction(actionKey);

    if (this.activeAction) {
      if (actionKey === 'attack') {
        this.activeAction.time = this.activeAction.getClip().duration * attackProgress;
      } else if (actionKey === 'walk' || actionKey === 'run') {
        const speedRatio = state.speedRatio !== undefined
          ? state.speedRatio
          : (state.sprinting ? 1.0 : 0.64);
        const baseScale = actionKey === 'run'
          ? THREE.MathUtils.clamp(speedRatio / 0.92, 0.78, 1.42)
          : THREE.MathUtils.clamp(speedRatio / 0.62, 0.68, 1.35);
        const directionSign = (state.forward !== undefined && state.forward < -0.18) ? -0.88 : 1.0;
        this.activeAction.setEffectiveTimeScale(baseScale * directionSign);
      } else if (actionKey === 'jump') {
        this.activeAction.setEffectiveTimeScale(1.35);
      } else {
        this.activeAction.setEffectiveTimeScale(1.0);
      }
    }

    this.mixer.update(frame);

    if (!isAlive) {
      this.poseRoot.position.y = damp(this.poseRoot.position.y, 0, frame, 12);
      this.poseRoot.rotation.x = damp(this.poseRoot.rotation.x, 0, frame, 12);
      this.poseRoot.rotation.z = damp(this.poseRoot.rotation.z, 0, frame, 12);
      return;
    }

    const slide = state.sliding ? 1 : 0;
    const vault = state.vaulting ? 1 : 0;
    const hitProgress = THREE.MathUtils.clamp(state.hitProgress || 0, 0, 1);
    const hit = Math.sin(Math.PI * hitProgress);
    const strafe = THREE.MathUtils.clamp(state.strafe || 0, -1, 1);
    const sprintLean = state.moving && state.sprinting && !slide ? 0.055 : 0;
    const aimPitch = THREE.MathUtils.clamp(state.pitch || 0, -0.75, 1.15);

    this.smoothStrafe = damp(this.smoothStrafe, strafe, frame, 12);
    this.smoothPitch = damp(this.smoothPitch, aimPitch, frame, 16);
    this.smoothCast = damp(this.smoothCast, isCasting ? Math.sin(Math.PI * (castProgress || 0.5)) : 0, frame, 22);
    this.smoothAttack = damp(this.smoothAttack, attackProgress > 0 ? Math.sin(Math.PI * attackProgress) : 0, frame, 22);

    const landingCurve = Math.sin(Math.PI * (1 - this.landingTimer)) * (isGrounded ? 1 : 0);
    const landingImpact = Math.max(landingCurve * 0.16, state.landingImpact || 0);

    // Keep poseRoot planted on ground (use spine/head bones for aiming pitch!)
    this.poseRoot.rotation.x = damp(
      this.poseRoot.rotation.x,
      sprintLean + slide * 0.68 + vault * 0.12 + landingImpact * 0.35,
      frame,
      16,
    );
    this.poseRoot.rotation.z = damp(
      this.poseRoot.rotation.z,
      -this.smoothStrafe * 0.07 + hit * 0.08,
      frame,
      14,
    );
    this.poseRoot.position.y = damp(
      this.poseRoot.position.y,
      -slide * 0.24 - landingImpact * 0.45,
      frame,
      18,
    );

    // Additive bone-level upper body aim, cast recoil, and melee twist layered on top of mixer pose
    if (this.spine) {
      this.spine.rotation.x -= this.smoothPitch * 0.26;
    }
    if (this.upperSpine) {
      this.upperSpine.rotation.y += this.smoothAttack * 0.28 - this.smoothCast * 0.12;
      this.upperSpine.rotation.x -= this.smoothCast * 0.08;
    }
    if (this.head) {
      this.head.rotation.x -= this.smoothPitch * 0.38;
    }
    if (this.rightArm) {
      this.rightArm.rotation.x -= this.smoothCast * 0.55;
      this.rightArm.rotation.z -= this.smoothCast * 0.14;
    }
    if (this.rightForeArm) {
      this.rightForeArm.rotation.x -= this.smoothCast * 0.35;
    }

    if (this.weapon) {
      this.weapon.rotation.z = damp(this.weapon.rotation.z, this.smoothAttack * 0.22 + this.smoothCast * 0.14, frame, 20);
      this.weapon.rotation.x = damp(this.weapon.rotation.x, -this.smoothCast * 0.28, frame, 22);
    }
  }
}

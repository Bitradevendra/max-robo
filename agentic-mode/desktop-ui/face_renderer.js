/**
 * LOBO Procedural 60FPS Robot Face & Eye Rig Renderer
 * Direct JavaScript port of ExpressionCanvasRenderer from the companion APK.
 * Features:
 *   - Spring-interpolated eye lids, rotation, scaling, and aperture clipping
 *   - Autonomous micro-saccades & wandering gaze
 *   - Natural procedural blinking with random intervals
 *   - Expressive viseme mouth animation for speaking and calm smiles
 *   - Radial cheek blushes and mood particles (sparkle, zzz, ?, !)
 */

export class ExpressionCanvasRenderer {
  constructor(initialEmotion = "IDLE") {
    this.emotion = initialEmotion;
    this.baseEmotion = initialEmotion;
    this.temporaryEmotionTimer = 0;

    this.timeSeconds = 0;
    this.blinkTimer = 0;
    this.nextBlinkDelay = 3.2;
    this.isBlinking = false;
    this.blinkProgress = 0;

    this.targetGazeX = 0;
    this.targetGazeY = 0;
    this.currentGazeX = 0;
    this.currentGazeY = 0;
    this.saccadeTimer = 0;
    this.nextSaccadeDelay = 1.8;

    this.mouthOpen = 0;
    this.mouthTarget = 0;
    this.blushOpacity = 0.58;
    this.blushTarget = 0.58;

    this.leftEye = {
      w: 22,
      h: 36,
      radius: 11,
      topLid: 0,
      bottomLid: 0,
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
    };

    this.rightEye = {
      w: 22,
      h: 36,
      radius: 11,
      topLid: 0,
      bottomLid: 0,
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
    };

    this.particles = [];
    this.particleSpawnTimer = 0;
  }

  getEmotion() {
    return this.emotion;
  }

  setEmotion(emotion, durationMs) {
    const norm = String(emotion || "IDLE").toUpperCase();
    if (durationMs && durationMs > 0) {
      this.emotion = norm;
      this.temporaryEmotionTimer = durationMs / 1000;
    } else {
      this.emotion = norm;
      this.baseEmotion = norm;
      this.temporaryEmotionTimer = 0;
    }
  }

  setGaze(x, y) {
    this.targetGazeX = Math.max(-1, Math.min(1, x));
    this.targetGazeY = Math.max(-1, Math.min(1, y));
  }

  triggerBlink() {
    this.isBlinking = true;
    this.blinkProgress = 0;
  }

  update(dtSeconds) {
    const dt = Math.min(0.1, Math.max(0.001, dtSeconds));
    this.timeSeconds += dt;

    if (this.temporaryEmotionTimer > 0) {
      this.temporaryEmotionTimer -= dt;
      if (this.temporaryEmotionTimer <= 0) {
        this.emotion = this.baseEmotion;
      }
    }

    // 1. Blinking
    this.updateBlinking(dt);

    // 2. Saccades
    this.updateSaccades(dt);

    // 3. Smooth Gaze lerp
    const gazeLerpRate = 1 - Math.exp(-12 * dt);
    this.currentGazeX += (this.targetGazeX - this.currentGazeX) * gazeLerpRate;
    this.currentGazeY += (this.targetGazeY - this.currentGazeY) * gazeLerpRate;

    // 4. Targets & spring interpolation
    const targets = this.computeEmotionTargets();
    const eyeSpringRate = 1 - Math.exp(-18 * dt);
    this.interpolateEye(this.leftEye, targets.left, eyeSpringRate);
    this.interpolateEye(this.rightEye, targets.right, eyeSpringRate);

    // 5. Blink eyelid compression
    if (this.isBlinking) {
      const lidBlink = Math.sin(this.blinkProgress * Math.PI) * 0.95;
      this.leftEye.topLid = Math.max(this.leftEye.topLid, lidBlink);
      this.rightEye.topLid = Math.max(this.rightEye.topLid, lidBlink);
      this.leftEye.scaleY = Math.max(0.1, 1 - lidBlink * 0.85);
      this.rightEye.scaleY = Math.max(0.1, 1 - lidBlink * 0.85);
    }

    // 6. Blush and mouth transitions
    this.blushOpacity += (targets.blush - this.blushOpacity) * (1 - Math.exp(-8 * dt));
    this.mouthOpen += (targets.mouth - this.mouthOpen) * (1 - Math.exp(-16 * dt));

    // 7. Particles
    this.updateParticles(dt);
  }

  updateBlinking(dt) {
    if (this.isBlinking) {
      this.blinkProgress += dt * 6.5; // ~150ms blink
      if (this.blinkProgress >= 1) {
        this.isBlinking = false;
        this.blinkProgress = 0;
        this.blinkTimer = 0;
        this.nextBlinkDelay = 2.2 + Math.random() * 3.5;
      }
    } else {
      this.blinkTimer += dt;
      if (this.blinkTimer >= this.nextBlinkDelay) {
        this.triggerBlink();
      }
    }
  }

  updateSaccades(dt) {
    if (this.emotion === "SLEEPY" || this.emotion === "FOCUSED") return;

    this.saccadeTimer += dt;
    if (this.saccadeTimer >= this.nextSaccadeDelay) {
      this.saccadeTimer = 0;
      this.nextSaccadeDelay = 1.2 + Math.random() * 2.8;

      const wanderMagnitude = this.emotion === "ALERT" ? 0.6 : 0.28;
      const angle = Math.random() * Math.PI * 2;
      const dist = Math.random() * wanderMagnitude;
      this.targetGazeX = Math.cos(angle) * dist;
      this.targetGazeY = Math.sin(angle) * dist * 0.5;
    }
  }

  updateParticles(dt) {
    this.particleSpawnTimer += dt;

    if (this.emotion === "HAPPY" && this.particleSpawnTimer > 0.45) {
      this.particleSpawnTimer = 0;
      this.spawnParticle("sparkle");
    } else if (this.emotion === "SLEEPY" && this.particleSpawnTimer > 0.8) {
      this.particleSpawnTimer = 0;
      this.spawnParticle("zzz");
    } else if (this.emotion === "CURIOUS" && this.particleSpawnTimer > 1.2) {
      this.particleSpawnTimer = 0;
      this.spawnParticle("question");
    } else if (this.emotion === "ALERT" && this.particleSpawnTimer > 0.9) {
      this.particleSpawnTimer = 0;
      this.spawnParticle("exclamation");
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rotation += p.rotSpeed * dt;
      p.life += dt;
      p.alpha = Math.max(0, 1 - p.life / p.maxLife);
      if (p.life >= p.maxLife) {
        this.particles.splice(i, 1);
      }
    }
  }

  spawnParticle(type) {
    if (this.particles.length > 12) return;

    if (type === "sparkle") {
      const side = Math.random() > 0.5 ? 1 : -1;
      this.particles.push({
        x: 80 + side * (32 + Math.random() * 28),
        y: 54 + (Math.random() * 20 - 10),
        vx: (Math.random() - 0.5) * 10,
        vy: -14 - Math.random() * 16,
        size: 3 + Math.random() * 3,
        alpha: 1,
        life: 0,
        maxLife: 1.0 + Math.random() * 0.6,
        type: "sparkle",
        rotation: Math.random() * Math.PI,
        rotSpeed: (Math.random() - 0.5) * 4,
      });
    } else if (type === "zzz") {
      this.particles.push({
        x: 118 + Math.random() * 12,
        y: 42,
        vx: 8 + Math.random() * 6,
        vy: -10 - Math.random() * 8,
        size: 8 + Math.random() * 3,
        alpha: 1,
        life: 0,
        maxLife: 2.2,
        type: "zzz",
        rotation: 0,
        rotSpeed: 0,
      });
    } else if (type === "question") {
      this.particles.push({
        x: 126,
        y: 36,
        vx: 2,
        vy: -6,
        size: 11,
        alpha: 1,
        life: 0,
        maxLife: 1.8,
        type: "question",
        rotation: 0.15,
        rotSpeed: 0,
      });
    } else if (type === "exclamation") {
      this.particles.push({
        x: 80,
        y: 26,
        vx: 0,
        vy: -5,
        size: 12,
        alpha: 1,
        life: 0,
        maxLife: 1.2,
        type: "exclamation",
        rotation: 0,
        rotSpeed: 0,
      });
    }
  }

  computeEmotionTargets() {
    const breath = Math.sin(this.timeSeconds * 2.2) * 0.04;
    const base = {
      w: 22,
      h: 30 * (1 + breath),
      radius: 11,
      topLid: 0,
      bottomLid: 0,
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
    };

    switch (this.emotion) {
      case "IDLE":
        return {
          left: { ...base },
          right: { ...base },
          blush: 0.58,
          mouth: 0.16,
        };

      case "HAPPY":
        return {
          left: {
            ...base,
            w: 24,
            h: 32,
            radius: 12,
            bottomLid: 0.58,
            rotationDeg: -5,
            scaleY: 1.05,
          },
          right: {
            ...base,
            w: 24,
            h: 32,
            radius: 12,
            bottomLid: 0.58,
            rotationDeg: 5,
            scaleY: 1.05,
          },
          blush: 0.95,
          mouth: 0.42,
        };

      case "CURIOUS":
        return {
          left: {
            ...base,
            w: 25,
            h: 36,
            radius: 12,
            rotationDeg: -8,
            scaleX: 1.1,
            scaleY: 1.1,
            offsetY: -2,
          },
          right: {
            ...base,
            w: 20,
            h: 24,
            radius: 10,
            topLid: 0.25,
            rotationDeg: 6,
            scaleX: 0.95,
            scaleY: 0.9,
            offsetY: 2,
          },
          blush: 0.48,
          mouth: 0.22,
        };

      case "SLEEPY":
        return {
          left: {
            ...base,
            w: 22,
            h: 18,
            topLid: 0.72,
            rotationDeg: 4,
            scaleY: 0.7,
            offsetY: 3,
          },
          right: {
            ...base,
            w: 22,
            h: 18,
            topLid: 0.72,
            rotationDeg: -4,
            scaleY: 0.7,
            offsetY: 3,
          },
          blush: 0.36,
          mouth: 0.09,
        };

      case "FOCUSED":
      case "THINKING":
        return {
          left: {
            ...base,
            w: 23,
            h: 24,
            topLid: 0.44,
            bottomLid: 0.1,
            rotationDeg: -12,
            scaleY: 0.84,
          },
          right: {
            ...base,
            w: 23,
            h: 24,
            topLid: 0.44,
            bottomLid: 0.1,
            rotationDeg: 12,
            scaleY: 0.84,
          },
          blush: 0.18,
          mouth: 0.06,
        };

      case "SPEAKING": {
        const talkMouth = 0.45 + Math.sin(this.timeSeconds * 12) * 0.35;
        const headBob = Math.sin(this.timeSeconds * 12) * 1.2;
        return {
          left: { ...base, offsetY: headBob },
          right: { ...base, offsetY: headBob },
          blush: 0.52,
          mouth: Math.max(0.14, talkMouth),
        };
      }

      case "LISTENING": {
        const pulse = Math.sin(this.timeSeconds * 6) * 0.08;
        return {
          left: {
            ...base,
            w: 24,
            h: 32,
            scaleX: 1 + pulse,
            scaleY: 1 + pulse,
          },
          right: {
            ...base,
            w: 24,
            h: 32,
            scaleX: 1 + pulse,
            scaleY: 1 + pulse,
          },
          blush: 0.6,
          mouth: 0.15,
        };
      }

      case "ALERT":
      case "ALERT_2FA":
      case "WAITING_2FA": {
        const twitch = (Math.random() - 0.5) * 1.0;
        return {
          left: {
            ...base,
            w: 25,
            h: 34,
            radius: 12,
            scaleX: 1.12,
            scaleY: 1.12,
            offsetX: twitch,
          },
          right: {
            ...base,
            w: 25,
            h: 34,
            radius: 12,
            scaleX: 1.12,
            scaleY: 1.12,
            offsetX: twitch,
          },
          blush: 0.25,
          mouth: 0.4,
        };
      }

      default:
        return {
          left: { ...base },
          right: { ...base },
          blush: 0.58,
          mouth: 0.16,
        };
    }
  }

  interpolateEye(current, target, factor) {
    current.w += (target.w - current.w) * factor;
    current.h += (target.h - current.h) * factor;
    current.radius += (target.radius - current.radius) * factor;
    current.topLid += (target.topLid - current.topLid) * factor;
    current.bottomLid += (target.bottomLid - current.bottomLid) * factor;
    current.rotationDeg += (target.rotationDeg - current.rotationDeg) * factor;
    current.scaleX += (target.scaleX - current.scaleX) * factor;
    current.scaleY += (target.scaleY - current.scaleY) * factor;
    current.offsetX += (target.offsetX - current.offsetX) * factor;
    current.offsetY += (target.offsetY - current.offsetY) * factor;
  }

  render(ctx, bounds = { x: 0, y: 0, w: 160, h: 128 }) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(bounds.x, bounds.y, bounds.w, bounds.h);
    ctx.clip();

    const scaleFactor = Math.min(bounds.w / 160, bounds.h / 128);
    const centerX = bounds.x + bounds.w / 2;
    const centerY = bounds.y + bounds.h * 0.44;

    const eyeSeparation = 28 * scaleFactor;
    const maxGazeOffset = 6 * scaleFactor;
    const gazePxX = this.currentGazeX * maxGazeOffset;
    const gazePxY = this.currentGazeY * maxGazeOffset * 0.7;

    // 1. Cheek Blushes
    if (this.blushOpacity > 0.01) {
      this.renderCheekBlush(
        ctx,
        centerX - eyeSeparation * 1.18,
        centerY + 19 * scaleFactor,
        10 * scaleFactor,
        this.blushOpacity
      );
      this.renderCheekBlush(
        ctx,
        centerX + eyeSeparation * 1.18,
        centerY + 19 * scaleFactor,
        10 * scaleFactor,
        this.blushOpacity
      );
    }

    // 2. Left Eye
    const leftPosX = centerX - eyeSeparation + gazePxX + this.leftEye.offsetX * scaleFactor;
    const leftPosY = centerY + gazePxY + this.leftEye.offsetY * scaleFactor;
    this.renderSingleEye(ctx, leftPosX, leftPosY, this.leftEye, scaleFactor, -1);

    // 3. Right Eye
    const rightPosX = centerX + eyeSeparation + gazePxX + this.rightEye.offsetX * scaleFactor;
    const rightPosY = centerY + gazePxY + this.rightEye.offsetY * scaleFactor;
    this.renderSingleEye(ctx, rightPosX, rightPosY, this.rightEye, scaleFactor, 1);

    // 4. Classic Black Mouth
    this.renderClassicMouth(
      ctx,
      centerX + gazePxX * 0.5,
      centerY + 23 * scaleFactor + gazePxY * 0.5,
      scaleFactor
    );

    // 5. Particles
    this.renderParticles(ctx, bounds, scaleFactor);

    ctx.restore();
  }

  renderSingleEye(ctx, cx, cy, state, scale, side) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((state.rotationDeg * Math.PI) / 180);
    ctx.scale(state.scaleX, state.scaleY);

    const w = state.w * scale;
    const h = state.h * scale;
    const r = Math.min(state.radius * scale, w / 2, h / 2);

    ctx.beginPath();
    ctx.roundRect(-w / 2, -h / 2, w, h, [r, r, r, r]);
    ctx.clip();

    if (state.topLid > 0.01 || state.bottomLid > 0.01) {
      const topCut = -h / 2 + h * Math.min(0.96, state.topLid);
      const botCut = h / 2 - h * Math.min(0.96, state.bottomLid);
      ctx.beginPath();
      if (state.bottomLid > 0.45) {
        const archPeak = topCut + (botCut - topCut) * 0.35;
        ctx.moveTo(-w, topCut);
        ctx.lineTo(w, topCut);
        ctx.lineTo(w, botCut + 3 * scale);
        ctx.quadraticCurveTo(0, archPeak - 5 * scale, -w, botCut + 3 * scale);
      } else {
        ctx.rect(-w, topCut, w * 2, Math.max(2 * scale, botCut - topCut));
      }
      ctx.closePath();
      ctx.clip();
    }

    ctx.fillStyle = this.emotion === "ALERT" ? "#1C1917" : "#111111";
    ctx.fillRect(-w / 2 - 2, -h / 2 - 2, w + 4, h + 4);

    if (state.topLid < 0.72) {
      ctx.beginPath();
      ctx.arc((side * 1.5 + 3.2) * scale, -h * 0.2, 2.7 * scale, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
      ctx.fill();

      ctx.beginPath();
      ctx.arc((-side * 1.5 - 2.2) * scale, h * 0.16, 1.3 * scale, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.68)";
      ctx.fill();
    }

    ctx.restore();
  }

  renderCheekBlush(ctx, cx, cy, radius, opacity) {
    ctx.save();
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, `rgba(255, 110, 165, ${0.58 * opacity})`);
    grad.addColorStop(0.55, `rgba(255, 130, 178, ${0.3 * opacity})`);
    grad.addColorStop(1, "rgba(255, 130, 178, 0)");

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, radius * 1.25, radius * 0.78, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  renderClassicMouth(ctx, cx, cy, scale) {
    ctx.save();

    if (this.mouthOpen > 0.24) {
      const mouthW = 16 * scale;
      const mouthH = Math.max(4 * scale, 10 * this.mouthOpen * scale);

      ctx.fillStyle = "#111111";
      ctx.beginPath();
      ctx.ellipse(cx, cy + 1 * scale, mouthW / 2, mouthH / 2, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#FF84A8";
      ctx.beginPath();
      ctx.ellipse(
        cx,
        cy + (1 + (mouthH * 0.18) / scale) * scale,
        (mouthW / 2) * 0.62,
        Math.max(1.5 * scale, (mouthH / 2) * 0.45),
        0,
        0,
        Math.PI * 2
      );
      ctx.fill();
    } else if (this.emotion === "FOCUSED" || this.emotion === "SLEEPY" || this.emotion === "THINKING") {
      const hw = 7 * scale;
      ctx.strokeStyle = "#111111";
      ctx.lineWidth = Math.max(1.8, 2.2 * scale);
      ctx.beginPath();
      ctx.moveTo(cx - hw, cy);
      ctx.quadraticCurveTo(cx, cy + 2 * scale, cx + hw, cy);
      ctx.stroke();
    } else {
      const hw = 9 * scale;
      const smileDepth = this.emotion === "CURIOUS" ? 3 * scale : 5.5 * scale;
      ctx.strokeStyle = "#111111";
      ctx.lineWidth = Math.max(2, 2.4 * scale);
      ctx.beginPath();
      ctx.moveTo(cx - hw, cy - 1 * scale);
      ctx.quadraticCurveTo(cx, cy + smileDepth, cx + hw, cy - 1 * scale);
      ctx.stroke();
    }

    ctx.restore();
  }

  renderParticles(ctx, bounds, scale) {
    for (const p of this.particles) {
      ctx.save();
      ctx.translate(bounds.x + p.x * (bounds.w / 160), bounds.y + p.y * (bounds.h / 128));
      ctx.rotate(p.rotation);
      ctx.globalAlpha = p.alpha;

      if (p.type === "sparkle") {
        ctx.fillStyle = "#111111";
        const s = p.size * scale;
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.quadraticCurveTo(0, 0, s, 0);
        ctx.quadraticCurveTo(0, 0, 0, s);
        ctx.quadraticCurveTo(0, 0, -s, 0);
        ctx.quadraticCurveTo(0, 0, 0, -s);
        ctx.closePath();
        ctx.fill();
      } else if (p.type === "zzz") {
        ctx.fillStyle = "#3F3F46";
        ctx.font = `bold ${Math.round(p.size * scale)}px 'JetBrains Mono', monospace`;
        ctx.fillText("Z", 0, 0);
      } else if (p.type === "question") {
        ctx.fillStyle = "#111111";
        ctx.font = `bold ${Math.round(p.size * scale)}px 'JetBrains Mono', monospace`;
        ctx.fillText("?", 0, 0);
      } else if (p.type === "exclamation") {
        ctx.fillStyle = "#DC2626";
        ctx.font = `bold ${Math.round(p.size * scale)}px 'JetBrains Mono', monospace`;
        ctx.fillText("!", 0, 0);
      }

      ctx.restore();
    }
  }
}

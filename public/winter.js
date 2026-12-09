'use strict';

(() => {
  const canvas = document.getElementById('winterSnow');
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let width, height, flakes, frame, last, surfaces = [], measured = -Infinity;
  let touch = null;
  // Prepare the 16px sprite synchronously so it is ready on the first frame.
  const santa = document.createElement('canvas');
  santa.width = santa.height = 16;
  const spriteContext = santa.getContext('2d');
  const pixels = spriteContext.createImageData(16, 16);
  const rgba = atob('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWIQwMWSwQEL4sBwm+LAMFvgEAACMAAAAKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAjXCEgz6MZHv37ODz9+x0m/voPG/1pBQz+KgAGngAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAcZyEh2+spL/77EBv++xAb/voQG/74EBv+bwUN/qkFFf0hAAWaAQAADgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAqXIfIP5zCA3+cwcM/nIHDP5zCA3+cggN/lkADf5xBQ3+rwUW/S4AB4AAAAAAAAAAAAAAAAAAAAAAJycnZ4mcqvbe4uX+0Nvi/tDb4v7Q2+L+0Nvi/s/a4v6Elab+FREV/twJGv4/AQm7AAAAAAAAAAAAAAAAAAAAADxESdjq8/r+oLbG/kRWY/5EVmP+RFZj/kRWY/5HWmf+uNjw/jVBTP7MBRr+OwMG/QAAAAEAAAAAAAAAAAAAAAAoMzvEbIKS/l85L/54a2f+f1pN/sl8Yf53aGP+dVdO/lZKS/5hfI/+PAEI3yMABeMAAAAAAAAAAAAAAAAAAAAFYUY54XJycv6ZWkX+clNE/pZsWP7en4H+elhI/oVfTf5+V07+aGRl/nlwbeF9g4fkAQEBGgAAAAAAAAAAAAAABFIuItSRkZH+vW5T/uSig/6re2T+iWJQ/sCKcP7zpYT+fldO/m9vd/6FgIH+sNLr/gAAAFcAAAAAAAAAAAAAAAABAACL+Pf3/mFQS/6Mcmr+TkRD/nBDNv5YWlz+hV1R/lpxgv5phpz+Cg0PahYcII8CAgIJAAAAAAAAAAAAAAAAAAAAi/r6+v6Nnqr+kqe3/k1jcv4WHCH+a4OW/n6UpP6iu83+fpKg/gAAAC0AAAAAAAAAAAAAAAAAAAAAAAAAAAEAAIfb6PL+9vn8/qi5xv50WF3+eQgO/oKNlf7Bz9r+8/f7/nWLnPwAAAArAAAAAAAAAAAAAAAAAAAAAAAAAAABAQAUSV5u/tfp9v79/f3+9/b3/unp6f79/f3++vv8/rDU7v4cJCq6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAxUbIHl+n7j91ef1/v39/f79/f3+9/n7/rzY7v5SanzoDA8ROgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAISoxjnWWrvm82vD+vNrw/rDR6f5VboHzAQAAPgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFBgdUQlVk0EJVZNE0Q0+0AQAAKwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==');
  for (let i = 0; i < rgba.length; i++) pixels.data[i] = rgba.charCodeAt(i);
  spriteContext.putImageData(pixels, 0, 0);

  function newFlake(y) {
    return { x: Math.random() * width, y, radius: 1.4 + Math.random() * 2.6,
      speed: 21 + Math.random() * 32, vx: 0, vy: 0, phase: Math.random() * 6.28 };
  }

  function resize() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const groups = Math.max(1, Math.min(22, Math.round(width / 39)));
    flakes = Array.from({ length: groups * 3 },
      () => newFlake(Math.random() * height));
    measured = -Infinity;
  }

  function measure() {
    const panel = document.querySelector('.modal.active') || document.querySelector('.cart-panel.active');
    const nodes = panel ? panel.querySelectorAll('button, img') :
      document.querySelectorAll('.winter-header img, .filter-btn, .product-card:not([inert]) .product-face, .product-card:not([inert]) .btn-add-cart, .cart-button-float');
    surfaces = Array.from(nodes, node => node.getBoundingClientRect())
      .filter(r => r.width && r.top >= 0 && r.top < height && r.right > 0 && r.left < width);
  }

  function draw(now) {
    frame = 0;
    if (!canvas.isConnected || reduced.matches || document.hidden) return;
    const dt = Math.min((now - last) / 1000, .04);
    last = now;
    if (now - measured > 100) { measure(); measured = now; }
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(242,241,255,.77)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < flakes.length; i++) {
      const f = flakes[i];
      f.vx *= Math.exp(-3 * dt);
      f.vy *= Math.exp(-3 * dt);
      if (touch && now - touch.time < 300) {
        const dx = f.x - touch.x, dy = f.y - touch.y;
        const distance = Math.max(1, Math.hypot(dx, dy));
        if (distance < 70) {
          const force = (70 - distance) * 15 * dt / distance;
          f.vx += dx * force;
          f.vy += dy * force;
        }
      }
      const previousY = f.y;
      f.x += (f.vx + 10 * Math.sin(now / 1700 + f.phase)) * dt;
      f.y += (f.speed + f.vy) * dt;
      for (const r of surfaces) {
        if (f.x > r.left && f.x < r.right && previousY < r.top && f.y >= r.top) {
          f.y = r.top;
          f.vy = -f.speed * 1.8;
          f.vx += f.x < (r.left + r.right) / 2 ? -26 : 26;
          // Cross this edge after one bounce so snow never piles up over a control.
          if (f.lastEdge === r.top) { f.y += 1; f.vy = 0; }
          f.lastEdge = r.top;
          break;
        }
      }
      if (f.y > height + 5 || f.x < -8 || f.x > width + 8) { flakes[i] = newFlake(-5); continue; }
      if (i % 3 === 0) {
        ctx.drawImage(santa, Math.round(f.x) - 8, Math.round(f.y) - 8, 16, 16);
        continue;
      }
      for (let arm = 0; arm < 3; arm++) {
        const angle = f.phase + arm * Math.PI / 3 + now / 4500;
        const dx = f.radius * Math.cos(angle), dy = f.radius * Math.sin(angle);
        ctx.moveTo(f.x - dx, f.y - dy);
        ctx.lineTo(f.x + dx, f.y + dy);
      }
    }
    ctx.stroke();
    frame = requestAnimationFrame(draw);
  }

  function sync() {
    cancelAnimationFrame(frame);
    if (!canvas.isConnected || reduced.matches || document.hidden) return;
    resize();
    last = performance.now();
    frame = requestAnimationFrame(draw);
  }
  function repel(e) { touch = { x: e.clientX, y: e.clientY, time: performance.now() }; }
  window.addEventListener('pointermove', repel, { passive: true });
  window.addEventListener('pointerdown', repel, { passive: true });
  window.addEventListener('resize', sync);
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', sync);
  sync();
})();

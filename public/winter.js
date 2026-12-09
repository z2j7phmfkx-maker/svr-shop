'use strict';

(() => {
  const canvas = document.getElementById('winterSnow');
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let width, height, flakes, frame, last, surfaces = [], measured = -Infinity;
  let touch = null;
  const santa = new Image();
  santa.src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqDAkWOSdw1tfcAAAC0ElEQVQ4y4WTXWiTZxTHf0/epB9p2iS1abRpmqZ2ptW5MQXdVruNKmW7mJ3Sovv+stTisKiIMMQNezHGQBiUXsjcJo6CTKayD9iGY7O58MKtoIulVEc/cE3W2ibNmuR9k/d5drFVWhf0f3vO78fhnOcR5E9l0OHYWmK1dpLWIZcjYmY7FUwBKR6Q1a8Ea4fOrKoxs49vMbP+NdJw+sxum0OupeDT+5ICqruCwdHpxkdl1uWTWZdPGi6fzLh8ssdWKs/aPGYQ20kBZUuYZTl7MFDbIWJ3QCkUIIRAAVMZWGmDpyhW72UTvdfQ3wewLpKhUKjrrcO9z3e0NjGvm8usSsG3P4b5+GgP+zJW4c5ZmlD/1u4KPP66A2/ueqHou8GrfPH5qWUCzWrlwLEPqT03QDz8GzmL2YKJAJS22GR3e3dPzmX8I6d6CdXXEDSi7K0vJqEElakYP399jurN2xj45ZvxqJQLc8gTAJb/eNsTK6S/ID7Gk8FKjOgtvOUleFbXosVv4ypSNJRqFEZv0NzTaXmp97gQQlQtFahENJYMBALUV5RxsO1pPE4HXw4O0bqhgf2tmwEoLCnH4arwb2zbU6WUal52BQEfpdPpQ90vtrOuLsDlayPUqSRR7xrWawtEKh7D6ani9AeH3nE43Q/N/DnxrpQyfXeJCrBoGg9vfx1bcSkqUcTA9+fpeOYNdHcZz4YauTl8nVQyMZhKJvoXOcuSCXLjsxm6X95JZbmT0MI0b8/cwWtXbG3axI4tj5DWcxKQ+V+hoOK51/bL4VhKmqYp06m0jMVi0jRNaWRz8sLvs7K6fu0P93Lakgn0+ExML/Kvb1m5yie8zkLsdjtGThL+I8knfSf+ilz5qdvQM5N5BYBKJePhidGIyyjzbdTcPm1szmA4+jefnexf+Krv+A5Dz4Tz/J//x1ZQ2N7c9upRQMzPTk/+euniEQWRfL3/AEXYGpEts7iHAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTEyLTA5VDIyOjU3OjI0KzAwOjAwFhbqqAAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMi0wOVQyMjo1NzoyNCswMDowMGdLUhQAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTItMDlUMjI6NTc6MzgrMDA6MDA7VBkhAAAAAElFTkSuQmCC';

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
      if (i % 3 === 0 && santa.complete && santa.naturalWidth) {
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

'use strict';

const tg = window.Telegram?.WebApp;
if (tg) { tg.ready(); tg.expand(); }

const $ = id => document.getElementById(id);
let shopData = { products: [], concours: {}, shop_settings: {} };
let currentFilter = 'Tous';
let cart = [];
let currentProduct = null;
let selectedChoice = null;
let selectedDeliveryOption = null;
let selectedTimeSlot = null;

function safeMediaUrl(value) {
  try {
    const url = new URL(value, location.origin);
    return url.protocol === 'https:' && (url.origin === location.origin || url.hostname === 'res.cloudinary.com') ? url.href : '';
  } catch { return ''; }
}

function parseNumericValue(value) {
  return Number.parseFloat(String(value ?? '').trim().replace(',', '.'));
}

function formatPrice(amount) {
  const [whole, cents] = Number(amount).toFixed(2).split('.');
  return `${whole}\u00a0,\u00a0${cents}\u00a0€`;
}

function parseTariffs(product) {
  const promotions = new Map();
  String(product.promoTariffs || '').split('|').filter(Boolean).forEach(entry => {
    const [rawSize, rawPrice] = entry.split('=');
    const size = parseNumericValue(rawSize);
    const price = parseNumericValue(rawPrice);
    if (size > 0 && price > 0) promotions.set(size, price);
  });
  return String(product.tariffs || '').split('|').map(entry => {
    const [rawSize, rawPrice] = entry.split('=');
    const size = parseNumericValue(rawSize);
    const normalPrice = parseNumericValue(rawPrice);
    return { size, normalPrice, price: promotions.get(size) || normalPrice, isPromo: promotions.has(size) };
  }).filter(t => t.size > 0 && t.price > 0).sort((a, b) => a.size - b.size);
}

function formatQuantity(product, quantity) {
  const formatted = Number(quantity).toString();
  if (product.category === 'WEED' || product.category === 'HASH') return `${formatted} gr`;
  return product.tariffsLabel ? `${formatted}${product.tariffsLabel}` : formatted;
}

function element(tag, options = {}, children = []) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text != null) node.textContent = String(options.text);
  if (options.src) node.src = safeMediaUrl(options.src);
  if (options.alt != null) node.alt = String(options.alt);
  if (options.disabled) node.disabled = true;
  for (const child of children) if (child) node.appendChild(child);
  return node;
}

async function loadShop() {
  if (!tg?.initData) {
    showTelegramOnlyPage();
    return;
  }

  try {
    const response = await fetch('/api/catalog', {
      headers: {
        Accept: 'application/json',
        'X-Telegram-Init-Data': tg.initData
      },
      cache: 'no-store'
    });
    if (!response.ok) throw new Error('Accès Telegram requis');
    shopData = await response.json();
    if (shopData.shop_settings?.shop_enabled === false) {
      alert(shopData.shop_settings?.maintenance_message || 'La boutique est momentanément indisponible.');
    }
    const concoursActive = shopData.concours?.active === true;
    $('concoursBanner').hidden = !concoursActive;
    $('concoursText').textContent = concoursActive ? (shopData.concours?.description || '') : '';
    createFilters();
    loadProducts();
    restoreCart();
  } catch (error) {
    console.error(error);
    showTelegramOnlyPage();
  }
}

function showTelegramOnlyPage() {
  document.body.replaceChildren();
  const container = element('main', { className: 'telegram-only' });
  container.append(
    element('h1', { text: 'Accès réservé' }),
    element('p', { text: 'Cette boutique est uniquement accessible depuis le bot Telegram.' })
  );
  document.body.appendChild(container);
}

function createFilters() {
  const section = $('filterSection');
  section.replaceChildren();
  ['Tous', 'WEED', 'HASH', 'EXTRA'].forEach(category => {
    const button = element('button', { className: `filter-btn${category === currentFilter ? ' active' : ''}`, text: category[0] + category.slice(1).toLowerCase() });
    button.setAttribute('aria-pressed', String(category === currentFilter));
    button.addEventListener('click', () => {
      currentFilter = category;
      for (const filter of section.children) {
        filter.classList.toggle('active', filter === button);
        filter.setAttribute('aria-pressed', String(filter === button));
      }
      loadProducts();
    });
    section.appendChild(button);
  });
}

function badge(text, type) { return element('span', { className: `badge badge-${type}`, text }); }

let carouselCount = 0;

function loadProducts() {
  const grid = $('productsGrid');
  grid.replaceChildren();
  const products = shopData.products.filter(p => currentFilter === 'Tous' || p.category === currentFilter);
  carouselCount = products.length;
  // Two extra cards at each end keep both neighbours visible across the seam.
  const slides = carouselCount > 1
    ? [...products.slice(-2), ...products, ...products.slice(0, 2)]
    : products;
  for (const product of slides) {
    const card = element('article', { className: 'product-card' });
    const image = element('img', { className: 'product-image', src: product.image, alt: product.name });
    image.loading = 'lazy';
    const info = element('div', { className: 'product-info' });
    const title = element('h2', { className: 'product-name' });
    title.appendChild(element('button', { text: product.name }));
    info.appendChild(title);
    const face = element('div', { className: 'product-face' });
    image.draggable = false;
    const badges = element('div', { className: 'product-badges' });
    if (product.isNew && product.newUntil && new Date().toISOString().slice(0, 10) <= product.newUntil) badges.appendChild(badge('✨ NOUVEAU', 'new'));
    if (product.promoTariffs) badges.appendChild(badge('🏷️ PROMO', 'promo'));
    if (product.stock === 'Stock limité') badges.appendChild(badge('⚠️ STOCK LIMITÉ', 'stock'));
    if (product.stock === 'Rupture de stock' || product.stock === 0) badges.appendChild(badge('❌ RUPTURE', 'rupture'));

    const firstTariff = parseTariffs(product)[0];
    const price = element('div', { className: 'product-price', text: 'À partir de ' });
    price.appendChild(element('span', { text: firstTariff ? `${formatPrice(firstTariff.price)}` : 'N/A' }));

    const unavailable = product.stock === 'Rupture de stock' || product.stock === 0;
    const add = element('button', { className: 'btn-add-cart', disabled: unavailable });
    add.title = unavailable ? `${product.name} en rupture de stock` : `Ajouter ${product.name} au panier`;
    add.setAttribute('aria-label', add.title);
    add.appendChild($('addCartIcon').content.cloneNode(true));
    add.addEventListener('click', event => { event.stopPropagation(); openAddCartModal(product); });
    info.appendChild(add);
    face.append(image, badges, price, info);
    face.style.boxShadow = frameGlow;
    card.appendChild(face);
    card.addEventListener('click', () => openProductModal(product));
    grid.appendChild(card);
  }
  grid.scrollLeft = carouselCount > 1 ? 2 * grid.firstElementChild.getBoundingClientRect().width : 0;

  updateCarousel();
  if (!products.length) grid.appendChild(element('div', { text: 'Aucun produit trouvé' }));
}

const frameGlow = '0 0 7px 0 #5645B8, 0 0 17px 0 rgba(188, 178, 238, 0.48)';
$('openContest').style.boxShadow = frameGlow;
const track = $('productsGrid');
function slideIndex() {
  if (track.children.length < 2) return 0;
  const step = track.children[1].offsetLeft - track.children[0].offsetLeft;
  return Math.round(track.scrollLeft / step);
}

function updateCarousel() {
  const cards = track.children;
  if (!cards.length || !cards[0].clientWidth) return;
  const width = cards[0].getBoundingClientRect().width;
  let position = track.scrollLeft / width;
  const nearest = Math.round(position);
  if (carouselCount > 1 && Math.abs(position - nearest) * width < 1 &&
      (nearest < 2 || nearest >= carouselCount + 2)) {
    const canonical = 2 + ((nearest - 2) % carouselCount + carouselCount) % carouselCount;
    track.scrollLeft = canonical * width;
    position = canonical;
  }
  for (let i = 0; i < cards.length; i++) {
    cards[i].inert = Math.abs(i - position) > .5;
    const distance = Math.max(-1, Math.min(1, i - position));
    cards[i].style.setProperty('--angle', `${-14 * distance}deg`);
    cards[i].style.setProperty('--scale', String(1 - .045 * Math.abs(distance)));
  }
}

function moveSlide(direction) {
  const target = track.children[slideIndex() + direction];
  if (!target) return;
  track.scrollTo({
    left: target.offsetLeft - track.children[0].offsetLeft,
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
  });
}

track.addEventListener('scroll', updateCarousel, { passive: true });
window.addEventListener('resize', updateCarousel);
// Touch and trackpad gestures use native horizontal scrolling.
let mouseStart = null;
let suppressClick = false;
track.addEventListener('pointerdown', event => {
  suppressClick = false;
  if (event.pointerType === 'mouse' && event.button === 0) mouseStart = event.clientX;
});
window.addEventListener('pointerup', event => {
  if (mouseStart === null || event.pointerType !== 'mouse') return;
  const delta = event.clientX - mouseStart;
  mouseStart = null;
  if (Math.abs(delta) < 30) return;
  suppressClick = true;
  moveSlide(delta < 0 ? 1 : -1);
});
window.addEventListener('blur', () => { mouseStart = null; });
track.addEventListener('click', event => {
  if (!suppressClick || !event.detail) return;
  event.preventDefault();
  event.stopPropagation();
  suppressClick = false;
}, true);
track.addEventListener('keydown', event => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  moveSlide(event.key === 'ArrowLeft' ? -1 : 1);
});

function openAddCartModal(product) {
  currentProduct = product;
  selectedChoice = null;
  $('addCartProductName').textContent = product.name;
  $('addCartProductImage').src = safeMediaUrl(product.image);
  const buttons = $('quantityButtons');
  buttons.replaceChildren();
  for (const tariff of parseTariffs(product)) {
    const label = formatQuantity(product, tariff.size);
    const button = element('button', { className: 'quantity-btn', text: `${label} - ${formatPrice(tariff.price)}${tariff.isPromo ? ' (promo)' : ''}` });
    button.addEventListener('click', () => {
      buttons.querySelectorAll('button').forEach(b => b.classList.remove('selected'));
      button.classList.add('selected');
      selectedChoice = { mode: 'tariff', size: tariff.size, price: tariff.price, grams: tariff.size };
    });
    buttons.appendChild(button);
  }
  $('modalAddCart').classList.add('active');
}

function closeAddCartModal() { $('modalAddCart').classList.remove('active'); currentProduct = null; selectedChoice = null; }

function confirmAddToCart() {
  if (!currentProduct || !selectedChoice) return alert('Sélectionne une quantité ou un montant.');
  const key = `${currentProduct.id}:${selectedChoice.mode}:${selectedChoice.size || selectedChoice.amount}`;
  const existing = cart.find(item => item.key === key);
  if (existing) existing.quantity += 1;
  else cart.push({ key, productId: currentProduct.id, name: currentProduct.name, category: currentProduct.category, ...selectedChoice, quantity: 1 });
  updateCart();
  closeAddCartModal();
}

function restoreCart() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem('cart') || '[]');
    if (Array.isArray(parsed)) cart = parsed.filter(item => item && item.productId != null && Number.isInteger(item.quantity) && item.quantity > 0 && item.quantity <= 20);
  } catch { cart = []; }
  updateCart();
}

function updateCart() {
  const container = $('cartItems');
  container.replaceChildren();
  let total = 0;
  let count = 0;
  cart.forEach((item, index) => {
    total += item.price * item.quantity;
    count += item.quantity;
    const box = element('div', { className: 'cart-item' });
    box.appendChild(element('div', { className: 'cart-item-name', text: item.name }));
    const product = shopData.products.find(candidate => String(candidate.id) === String(item.productId)) || item;
    box.appendChild(element('div', { className: 'cart-item-details', text: `${formatQuantity(product, item.grams)} - ${formatPrice(item.price)}` }));
    const row = element('div', { className: 'cart-item-quantity' });
    const minus = element('button', { text: '−' });
    const plus = element('button', { text: '+' });
    minus.addEventListener('click', () => { item.quantity > 1 ? item.quantity-- : cart.splice(index, 1); updateCart(); });
    plus.addEventListener('click', () => { if (item.quantity < 20) item.quantity++; updateCart(); });
    row.append(minus, element('span', { text: `${item.quantity}x` }), plus, element('span', { text: `${formatPrice(item.price * item.quantity)}` }));
    box.appendChild(row);
    const remove = element('button', { className: 'cart-item-remove', text: 'Supprimer ✕' });
    remove.addEventListener('click', () => { cart.splice(index, 1); updateCart(); });
    box.appendChild(remove);
    container.appendChild(box);
  });
  $('cartCount').textContent = count;
  $('cartTotal').textContent = `${formatPrice(total)}`;
  sessionStorage.setItem('cart', JSON.stringify(cart));
}

function openDeliveryModal() {
  if (!cart.length) return alert('Ton panier est vide.');
  if (!tg?.initData) return alert('Ouvre la boutique depuis Telegram pour commander.');
  selectedDeliveryOption = null;
  const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const minimumDelivery = Number(shopData.shop_settings?.minimum_delivery ?? 50);
  const container = $('deliveryOptionsContainer');
  container.replaceChildren();
  $('deliveryWarning').replaceChildren();
  for (const option of [{ label: '🏪 Sur place', value: 'sur_place' }, { label: `🚚 Livraison (min. ${formatPrice(minimumDelivery)})`, value: 'livraison' }]) {
    const disabled = option.value === 'livraison' && total < minimumDelivery;
    const button = element('button', { className: 'quantity-btn', text: option.label, disabled });
    button.addEventListener('click', () => {
      container.querySelectorAll('button').forEach(b => b.classList.remove('selected'));
      button.classList.add('selected');
      selectedDeliveryOption = option.value;
    });
    container.appendChild(button);
  }
  if (total < minimumDelivery) $('deliveryWarning').appendChild(element('div', { className: 'warning-message', text: `Livraison disponible à partir de ${formatPrice(minimumDelivery)} (actuellement ${formatPrice(total)}).` }));
  $('deliveryModal').classList.add('active');
}

function closeDeliveryModal() { $('deliveryModal').classList.remove('active'); selectedDeliveryOption = null; }
function openTimeSlots() {
  if (!selectedDeliveryOption) return alert('Sélectionne une option.');
  $('deliveryModal').classList.remove('active');
  const slots = ['14:00 - 15:00','15:00 - 16:00','16:00 - 17:00','17:00 - 18:00','18:00 - 19:00','19:00 - 20:00','20:00 - 21:00','21:00 - 22:00','22:00 - 23:00','23:00 - 00:00'];
  const container = $('timeSlotsContainer');
  container.replaceChildren();
  slots.forEach(slot => {
    const button = element('button', { className: 'quantity-btn', text: slot });
    button.addEventListener('click', () => { container.querySelectorAll('button').forEach(b => b.classList.remove('selected')); button.classList.add('selected'); selectedTimeSlot = slot; });
    container.appendChild(button);
  });
  $('timeSlotModal').classList.add('active');
}
function closeTimeSlots() { $('timeSlotModal').classList.remove('active'); selectedTimeSlot = null; }

async function submitOrder() {
  if (!selectedTimeSlot) return alert('Sélectionne un créneau.');
  $('loadingOverlay').classList.add('active');
  try {
    const items = cart.map(({ productId, size, quantity }) => ({ productId, mode: 'tariff', size, quantity }));
    const response = await fetch('/api/order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': tg.initData, 'Idempotency-Key': crypto.randomUUID().replaceAll('-', '') },
      body: JSON.stringify({ items, deliveryOption: selectedDeliveryOption, timeSlot: selectedTimeSlot })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Commande refusée');
    alert(`Commande #${result.orderNumber} reçue.`);
    cart = [];
    updateCart();
    closeTimeSlots();
    $('cartPanel').classList.remove('active');
  } catch (error) { alert(error.message); }
  finally { $('loadingOverlay').classList.remove('active'); }
}

function openProductModal(product) {
  $('modalTitle').textContent = product.name;
  $('modalDescription').textContent = product.description || 'Pas de description';
  $('modalMainImage').src = safeMediaUrl(product.image);
  const gallery = $('modalGallery');
  gallery.replaceChildren();
  [product.image, ...(product.gallery || [])].forEach(source => {
    const thumb = element('img', { className: 'gallery-thumb', src: source, alt: product.name });
    thumb.addEventListener('click', () => { $('modalMainImage').src = safeMediaUrl(source); });
    gallery.appendChild(thumb);
  });
  const tariffs = $('modalTariffs');
  tariffs.replaceChildren(element('strong', { text: 'Tarifs :' }));
  parseTariffs(product).forEach(t => tariffs.appendChild(element('div', { className: 'tariff-row', text: `${formatQuantity(product, t.size)} — ${formatPrice(t.price)}${t.isPromo ? ' (promo)' : ''}` })));
  const videos = $('modalVideos');
  videos.replaceChildren();
  (product.videos || []).forEach(source => {
    const video = element('video', { className: 'video-player' });
    video.controls = true;
    video.preload = 'metadata';
    video.src = safeMediaUrl(source);
    videos.appendChild(video);
  });
  $('productModal').classList.add('active');
}

const contestSheet = $('contestSheet');
$('openContest').addEventListener('click', () => contestSheet.showModal());
contestSheet.addEventListener('click', event => {
  if (event.target !== contestSheet) return;
  const bounds = contestSheet.getBoundingClientRect();
  if (event.clientY < bounds.top || event.clientX < bounds.left || event.clientX > bounds.right) contestSheet.close();
});
$('closeAddCartButton').addEventListener('click', closeAddCartModal);
$('cancelAddCartButton').addEventListener('click', closeAddCartModal);
$('confirmAddCartButton').addEventListener('click', confirmAddToCart);
$('openCartButton').addEventListener('click', () => $('cartPanel').classList.add('active'));
document.querySelector('.close-cart-btn').addEventListener('click', () => $('cartPanel').classList.remove('active'));
$('continueButton').addEventListener('click', () => $('cartPanel').classList.remove('active'));
$('checkoutButton').addEventListener('click', openDeliveryModal);
$('closeDeliveryButton').addEventListener('click', closeDeliveryModal);
$('cancelDeliveryButton').addEventListener('click', closeDeliveryModal);
$('confirmDeliveryButton').addEventListener('click', openTimeSlots);
$('closeTimeSlotButton').addEventListener('click', closeTimeSlots);
$('cancelTimeSlotButton').addEventListener('click', closeTimeSlots);
$('confirmTimeSlotButton').addEventListener('click', submitOrder);
$('closeProductButton').addEventListener('click', () => $('productModal').classList.remove('active'));
['modalAddCart','deliveryModal','timeSlotModal','productModal'].forEach(id => $(id).addEventListener('click', event => { if (event.target.id === id) event.target.classList.remove('active'); }));

loadShop();

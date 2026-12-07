(function () {
    if (window.__hodgesCartExpiryInit) return;
    window.__hodgesCartExpiryInit = true;
  
    var ATTR = 'cart_last_activity_at';
    var expiryMinutes = Number(window.HodgesCartExpiryMinutes);
    if (!isFinite(expiryMinutes) || expiryMinutes < 1) expiryMinutes = 5;
    var MAX_AGE_MS = expiryMinutes * 60 * 1000;
    var NOTICE_KEY = 'hodges_cart_expired_notice';
    var RELOAD_KEY = 'hodges_cart_expiry_reloaded';
    var RESET_COOKIE = 'hodges_reset_cart_activity';
    var SKIP_HEADER = 'X-Hodges-Cart-Expiry';
    var PRESERVE_ATTRIBUTES = {
      collection_products_per_page: true,
      collection_layout: true
    };
    var STORED_CART_FIELDS = [
      'eventDate',
      'deliveryDate',
      'address-type',
      'ordered-before',
      'previously-delivered',
      'name',
      'phone',
      'how-did-you-hear-about-us',
      'calendaralertText',
      'delAddTime',
      'deliveryDateNextDayAtSelection',
      'deliveryDateSelectedAtMs'
    ];
  
    var nativeFetch = window.fetch;
    var clearing = false;
    var armStamps = false;
    var pendingStamp = false;
    var expiredThisPage = false;
    var memoryStamp = 0;
    var stampChain = Promise.resolve();
    var checkChain = Promise.resolve();
    var stampWaiters = [];
    var firstCheck = true;
  
    function messageText() {
      return window.HodgesCartExpiryMessage || ('Your cart expired after ' + expiryMinutes + ' minutes of inactivity.');
    }
  
    function pathnameOf(url) {
      try {
        return new URL(url, window.location.href).pathname.replace(/\/+$/, '') || '/';
      } catch (e) {
        return '';
      }
    }
  
    function isCartMutation(url, method) {
      var verb = String(method || 'GET').toUpperCase();
      if (verb !== 'POST' && verb !== 'PUT' && verb !== 'PATCH') return false;
      return /\/cart\/(add|change|update|clear)(\.js)?$/.test(pathnameOf(url));
    }
  
    function isCartFormAction(action) {
      var path = pathnameOf(action || '');
      return /\/cart\/add(\.js)?$/.test(path);
    }
  
    function bodyToText(body) {
        if (body == null) return '';
        if (typeof body === 'string') return body;
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
        if (typeof FormData !== 'undefined' && body instanceof FormData) {
          var parts = [];
          body.forEach(function (value, key) {
            parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
          });
          return parts.join('&');
        }
        try { return JSON.stringify(body); } catch (e) { return ''; }
      }
    
      function activityResettingRequest(url, body) {
        var path = pathnameOf(url);
        if (/\/cart\/add(\.js)?$/.test(path)) return true;
        if (/\/cart\/clear(\.js)?$/.test(path)) return false;
        var text = bodyToText(body);
        if (!text) return false;
        if (/\/cart\/update(\.js)?$/.test(path)) {
          if (/(^|&)updates(\[|=)/.test(text) || /"updates"/.test(text)) return true;
          return false;
        }
        if (/\/cart\/change(\.js)?$/.test(path)) {
          if (/quantity=/.test(text) || /"quantity"/.test(text)) return true;
          if (/properties/.test(text)) return true;
        }
        return false;
      }
  
    function headerValue(input, init, name) {
      var sources = [];
      var found = '';
      if (init && init.headers) sources.push(init.headers);
      if (input && typeof input !== 'string' && input.headers) sources.push(input.headers);
      sources.some(function (headers) {
        if (!headers) return false;
        if (typeof headers.get === 'function') {
          found = headers.get(name) || '';
          return !!found;
        }
        if (Array.isArray(headers)) {
          headers.forEach(function (pair) {
            if (pair && String(pair[0]).toLowerCase() === name.toLowerCase()) found = pair[1];
          });
          return !!found;
        }
        Object.keys(headers).forEach(function (key) {
          if (key.toLowerCase() === name.toLowerCase()) found = headers[key];
        });
        return !!found;
      });
      return found;
    }
  
    function readCookie(name) {
      var match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      return match ? decodeURIComponent(match[1]) : '';
    }
  
    function clearOrderCookie() {
      document.cookie = RESET_COOKIE + '=; path=/; max-age=0; SameSite=Lax';
    }
  
    function onCartPage() {
      return /\/cart$/.test(pathnameOf(window.location.href));
    }
  
    function dismissNotice() {
      window.__hodgesCartExpired = false;
      try { sessionStorage.removeItem(NOTICE_KEY); } catch (e) {}
      var notes = document.querySelectorAll('[data-cart-expired-notice], [data-cart-expiry-popup]');
      Array.prototype.forEach.call(notes, function (node) {
        if (node.parentNode) node.parentNode.removeChild(node);
      });
    }
  
    function clearStoredCartDetails() {
      STORED_CART_FIELDS.forEach(function (key) {
        try { localStorage.removeItem(key); } catch (e) {}
      });
    }
  
    function zeroCount() {
      if (window.theme) window.theme.cartCount = 0;
      var counts = document.querySelectorAll('.header__cart-count');
      Array.prototype.forEach.call(counts, function (el) {
        el.textContent = '0';
      });
    }
  
    function cartStillShowsItems() {
      return !!(
        document.querySelector('#mini-cart .mini-cart__line-item') ||
        document.querySelector('[data-section-type="cart"] .line-item')
      );
    }
  
    function showExpiryPopup() {
      if (!document.body || document.querySelector('[data-cart-expiry-popup]')) return;
      var popup = document.createElement('div');
      popup.className = 'cart-expiry-popup';
      popup.setAttribute('data-cart-expiry-popup', '');
      popup.innerHTML = '<div class="cart-expiry-popup__dialog" role="dialog" aria-modal="true" aria-labelledby="cart-expiry-popup-message">' +
        '<button type="button" class="cart-expiry-popup__close" aria-label="Close">&times;</button>' +
        '<p id="cart-expiry-popup-message" class="cart-expiry-popup__message"></p>' +
        '<button type="button" class="button button--primary cart-expiry-popup__ok">OK</button>' +
        '</div>';
      popup.querySelector('.cart-expiry-popup__message').textContent = messageText();
      function closePopup() {
        if (popup.parentNode) popup.parentNode.removeChild(popup);
      }
      popup.querySelector('.cart-expiry-popup__close').addEventListener('click', closePopup);
      popup.querySelector('.cart-expiry-popup__ok').addEventListener('click', closePopup);
      popup.addEventListener('click', function (event) {
        if (event.target === popup) closePopup();
      });
      document.body.appendChild(popup);
    }
  
    function showNotice() {
      if (!onCartPage()) return;
      var pending = window.__hodgesCartExpired;
      if (!pending) {
        try { pending = sessionStorage.getItem(NOTICE_KEY) === '1'; } catch (e) {}
      }
      if (!pending) return;
      window.__hodgesCartExpired = false;
      try {
        sessionStorage.removeItem(NOTICE_KEY);
        sessionStorage.removeItem(RELOAD_KEY);
      } catch (e) {}
      if (document.body) showExpiryPopup();
      else document.addEventListener('DOMContentLoaded', showExpiryPopup);
    }
  
    function snapshotExpired() {
      if (!onCartPage()) return false;
      if (window.__hodgesCartLiquidExpired === true) return true;
      var count = Number(window.__hodgesCartItemCount);
      if (!count) return false;
      var raw = window.__hodgesCartActivityAt;
      if (!raw) return false;
      var parsed = Date.parse(raw);
      if (isNaN(parsed)) return false;
      return (Date.now() - parsed) > MAX_AGE_MS;
    }
  
    function showEmptyCartSection() {
      var section = document.querySelector('[data-section-type="cart"]');
      if (!section) return;
      var filled = section.querySelector('#eventDate, .line-item, .cart__additional-details');
      section.setAttribute('data-cart-expired', '1');
      section.setAttribute('data-item-count', '0');
      if (filled) {
        var heading = window.__hodgesCartEmptyHeading || 'Your cart is empty';
        var button = window.__hodgesCartEmptyButton || 'Continue shopping';
        var link = window.__hodgesCartEmptyLink || '/';
        section.innerHTML = '<div class="container"><div class="empty-state">' +
          '<p class="empty-state__heading heading h1"></p>' +
          '<div class="empty-state__button-container"><a class="empty-state__button button button--primary"></a></div>' +
          '</div></div>';
        section.querySelector('.empty-state__heading').textContent = heading;
        var anchor = section.querySelector('a.empty-state__button');
        anchor.textContent = button;
        anchor.setAttribute('href', link);
      }
      document.documentElement.classList.remove('cart-is-expired');
    }
  
    function revealExpiredCart() {
      showEmptyCartSection();
      showExpiryPopup();
      zeroCount();
      var loader = document.getElementById('loaderbg');
      if (loader) loader.style.display = 'none';
    }
  
    function beginServerExpiry() {
      if (!snapshotExpired()) return;
      window.__hodgesCartServerExpired = true;
      document.documentElement.classList.add('cart-is-expired');
      clearStoredCartDetails();
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', revealExpiredCart);
      else revealExpiredCart();
    }
  
    function dispatchRefresh() {
      document.documentElement.dispatchEvent(new CustomEvent('cart:refresh', {
        bubbles: true,
        detail: { scrollToTop: false }
      }));
    }
  
    function refreshCartUi() {
      zeroCount();
      var attempts = 0;
      function tick() {
        showNotice();
        if (!cartStillShowsItems()) return;
        attempts += 1;
        if (attempts === 1 || attempts === 4) dispatchRefresh();
        if (attempts < 8) {
          setTimeout(tick, 400);
          return;
        }
        window.location.reload();
      }
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tick);
      else tick();
    }
  
    function postCart(url, body) {
      return nativeFetch.call(window, url, {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-Hodges-Cart-Expiry': '1'
        },
        body: JSON.stringify(body || {})
      }).then(function (response) {
        if (!response.ok) throw new Error('Cart request failed');
        return response;
      });
    }
  
    function releaseStampWaiters() {
      var waiters = stampWaiters.splice(0);
      waiters.forEach(function (resolve) { resolve(); });
    }
  
    function stampActivity(options) {
      var wait = options && options.wait;
      if (clearing || window.__hodgesCartServerExpired) return Promise.resolve();
      if (!armStamps) {
        pendingStamp = true;
        if (!wait) return Promise.resolve();
        return new Promise(function (resolve) {
          stampWaiters.push(resolve);
        });
      }
      document.documentElement.classList.remove('cart-is-expired');
      memoryStamp = Date.now();
      dismissNotice();
      var sentAt = new Date().toISOString();
      stampChain = stampChain.then(function () {
        if (clearing) return;
        return postCart('/cart/update.js', {
          attributes: { cart_last_activity_at: sentAt }
        }).catch(function () {});
      });
      return stampChain;
    }
  
    function clearActivityAttribute() {
      return postCart('/cart/update.js', {
        attributes: { cart_last_activity_at: '' }
      }).catch(function () {});
    }
  
    function blankedAttributes(attributes) {
      var blank = {};
      Object.keys(attributes || {}).forEach(function (key) {
        if (PRESERVE_ATTRIBUTES[key]) return;
        blank[key] = '';
      });
      blank[ATTR] = '';
      return blank;
    }
  
    function expireCart(cart) {
      if (clearing) return Promise.resolve();
      return nativeFetch.call(window, '/cart.js', {
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json' }
      }).then(function (response) {
        if (!response.ok) throw new Error('cart.js failed');
        return response.json();
      }).then(function (fresh) {
        var items = (fresh && fresh.items) || [];
        var age = activityAge((fresh && fresh.attributes) || {});
        if (!items.length) return;
        if (memoryStamp && Date.now() - memoryStamp <= MAX_AGE_MS) return;
        if (age === null) return stampActivity();
        if (age <= MAX_AGE_MS) return;
        return clearExpiredCart(fresh || cart);
      }).catch(function () {});
    }
  
    function clearExpiredCart(cart) {
      if (clearing) return Promise.resolve();
      clearing = true;
      expiredThisPage = true;
      pendingStamp = false;
      document.documentElement.classList.add('cart-is-expired');
      zeroCount();
  
      return postCart('/cart/clear.js', {})
        .then(function () {
          return postCart('/cart/update.js', {
            attributes: blankedAttributes(cart && cart.attributes)
          }).catch(function () {});
        })
        .then(function () {
          clearStoredCartDetails();
          try {
            sessionStorage.removeItem(NOTICE_KEY);
            sessionStorage.removeItem(RELOAD_KEY);
          } catch (e) {}
          window.__hodgesCartExpired = false;
          if (onCartPage()) {
            showEmptyCartSection();
            showExpiryPopup();
            zeroCount();
          } else {
            refreshCartUi();
          }
          window.__hodgesCartServerExpired = false;
        })
        .catch(function () {
          if (!window.__hodgesCartServerExpired) {
            document.documentElement.classList.remove('cart-is-expired');
          }
          expiredThisPage = false;
        })
        .then(function () {
          clearing = false;
        });
    }
  
    function activityAge(attributes) {
      var raw = attributes && attributes[ATTR];
      if (!raw) return null;
      var parsed = Date.parse(raw);
      if (isNaN(parsed)) return null;
      return Date.now() - parsed;
    }
  
    function evaluate(cart, isFinal) {
      if (clearing) return Promise.resolve();
      if (window.__hodgesCartServerExpired) return clearExpiredCart(cart);
      var items = (cart && cart.items) || [];
      var attributes = (cart && cart.attributes) || {};
      var age = activityAge(attributes);
      var orderReset = readCookie(RESET_COOKIE) === '1';
  
      if (orderReset) {
        if (items.length) {
          clearOrderCookie();
          clearStoredCartDetails();
          return stampActivity();
        }
        if (!isFinal) return Promise.resolve();
        clearOrderCookie();
        clearStoredCartDetails();
        if (attributes[ATTR]) return clearActivityAttribute();
        return Promise.resolve();
      }
  
      if (memoryStamp && Date.now() - memoryStamp <= MAX_AGE_MS) {
        return Promise.resolve();
      }
  
      if (!items.length) {
        if (isFinal && attributes[ATTR]) return clearActivityAttribute();
        return Promise.resolve();
      }
  
      if (age === null) return stampActivity();
      if (age > MAX_AGE_MS) return expireCart(cart);
      return Promise.resolve();
    }
  
    function armStampQueue() {
      if (armStamps) return Promise.resolve();
      armStamps = true;
      var queued = pendingStamp;
      pendingStamp = false;
      var skipQueued = expiredThisPage;
      expiredThisPage = false;
      var done = (queued && !skipQueued) ? stampActivity() : Promise.resolve();
      return done.then(releaseStampWaiters);
    }
  
    function runCheck(isFinal) {
      if (window.Shopify && window.Shopify.designMode) return armStampQueue();
      var shouldArm = firstCheck;
      firstCheck = false;
      var stampAtStart = memoryStamp;
  
      checkChain = checkChain.then(function () {
        if (clearing) return;
        return nativeFetch.call(window, '/cart.js', {
          credentials: 'same-origin',
          headers: { 'Accept': 'application/json' }
        }).then(function (response) {
          if (!response.ok) throw new Error('cart.js failed');
          return response.json();
        }).then(function (cart) {
          if (memoryStamp !== stampAtStart) return;
          return evaluate(cart, isFinal);
        });
      }).catch(function () {}).then(function () {
        if (shouldArm) return armStampQueue();
      });
  
      return checkChain;
    }
  
    if (typeof nativeFetch === 'function') {
      window.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var method = (init && init.method) || (input && input.method) || 'GET';
        var skipped = headerValue(input, init, SKIP_HEADER) === '1';
        var tracked = !skipped && isCartMutation(url, method) && activityResettingRequest(url, init && init.body);
        return nativeFetch.apply(this, arguments).then(function (response) {
          if (tracked && response && response.ok && !window.__hodgesCartDetailsSave) stampActivity();
          return response;
        });
      };
    }
  
    var nativeOpen = XMLHttpRequest.prototype.open;
    var nativeSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__hodgesCartMethod = method;
      this.__hodgesCartUrl = url;
      return nativeOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var xhr = this;
      if (isCartMutation(xhr.__hodgesCartUrl, xhr.__hodgesCartMethod) && activityResettingRequest(xhr.__hodgesCartUrl, arguments[0])) {
        xhr.addEventListener('load', function () {
          if (xhr.status >= 200 && xhr.status < 300 && !window.__hodgesCartDetailsSave) stampActivity();
        });
      }
      return nativeSend.apply(this, arguments);
    };
  
    document.addEventListener('submit', function (event) {
      var form = event.target;
      if (!form || !form.getAttribute) return;
      if (document.documentElement.classList.contains('cart-is-expired')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      var method = String(form.getAttribute('method') || 'get').toUpperCase();
      if (method === 'GET') return;
      if (!isCartFormAction(form.getAttribute('action') || form.action || '')) return;
      var input = form.querySelector('input[name="attributes[cart_last_activity_at]"]');
      if (!input) {
        input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'attributes[cart_last_activity_at]';
        form.appendChild(input);
      }
      input.value = new Date().toISOString();
    }, true);
  
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      var node = event.target;
      if (node && node.nodeType !== 1) node = node.parentElement;
      var link = node && node.closest ? node.closest('a[href]') : null;
      if (!link || (link.target && link.target !== '_self')) return;
      var href = link.getAttribute('href') || '';
      if (!/\/cart\/(add|change|update|clear)(\.js)?$/.test(pathnameOf(href))) return;
      event.preventDefault();
      if (document.documentElement.classList.contains('cart-is-expired')) return;
      stampActivity({ wait: true }).then(function () {
        if (document.documentElement.classList.contains('cart-is-expired')) return;
        window.location.href = link.href;
      });
    }, true);
  
    if (onCartPage()) {
      beginServerExpiry();
      document.addEventListener('DOMContentLoaded', showNotice);
      document.addEventListener('cart:rerendered', showNotice);
      window.addEventListener('pageshow', function (event) {
        showNotice();
        if (event.persisted) runCheck(true);
      });
      runCheck(false);
      setTimeout(function () { runCheck(false); }, 2500);
      setTimeout(function () { runCheck(true); }, readCookie(RESET_COOKIE) === '1' ? 15000 : 8000);
    } else {
      armStampQueue();
    }
  })();
  
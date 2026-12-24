/* SpoFlix TV polyfills — Samsung Tizen 3.0 (Chromium M47, Dec 2015).
 * Loaded only on TV browsers before app-tv.js. Everything is guarded so
 * native implementations are never overridden. Plain ES5 syntax. */
(function () {
  'use strict';
  var w = window;

  // String.prototype.padStart (Chrome 57+)
  if (!String.prototype.padStart) {
    String.prototype.padStart = function (len, ch) {
      var s = String(this);
      var fill = ch === undefined ? ' ' : String(ch);
      while (s.length < len) s = fill + s;
      return s;
    };
  }

  // Object.entries / values / keys (Chrome 54+)
  if (!Object.entries) {
    Object.keys = Object.keys || function () { return []; };
    Object.entries = function (obj) {
      var out = [];
      for (var k in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) out.push([k, obj[k]]);
      }
      return out;
    };
    Object.values = function (obj) {
      return Object.entries(obj).map(function (p) { return p[1]; });
    };
  }

  // Array.prototype.includes (Chrome 47+/borderline on M47)
  if (!Array.prototype.includes) {
    Array.prototype.includes = function (search, from) {
      if (this == null) throw new TypeError('includes called on null');
      var o = Object(this), len = o.length >>> 0, i = from | 0;
      if (i < 0) i = Math.max(len + i, 0);
      for (; i < len; i++) if (o[i] === search) return true;
      return false;
    };
  }

  // NodeList / HTMLCollection forEach (Chrome 51+)
  ['NodeList', 'HTMLCollection'].forEach(function (name) {
    var proto = w[name] && w[name].prototype;
    if (proto && !proto.forEach) {
      proto.forEach = Array.prototype.forEach;
    }
  });

  // Promise.prototype.finally (Chrome 63+)
  if (w.Promise && !w.Promise.prototype.finally) {
    w.Promise.prototype.finally = function (cb) {
      return this.then(
        function (v) { return w.Promise.resolve(cb()).then(function () { return v; }); },
        function (e) { return w.Promise.resolve(cb()).then(function () { throw e; }); }
      );
    };
  }

  // Minimal URLSearchParams (Chrome 49+)
  if (!w.URLSearchParams) {
    function URLSearchParamsPoly(init) {
      this._pairs = [];
      var self = this;
      function add(k, v) { self._pairs.push([String(k), String(v)]); }
      if (typeof init === 'string') {
        init.replace(/^\?/, '').split('&').forEach(function (part) {
          if (!part) return;
          var kv = part.split('=');
          add(decodeURIComponent(kv[0]), kv.length > 1 ? decodeURIComponent(kv.slice(1).join('=')) : '');
        });
      } else if (init && typeof init === 'object') {
        if (typeof init.forEach === 'function' && !Array.isArray(init)) {
          init.forEach(function (v, k) { add(k, v); });
        } else {
          Object.keys(init).forEach(function (k) { add(k, init[k]); });
        }
      }
    }
    URLSearchParamsPoly.prototype.append = function (k, v) { this._pairs.push([String(k), String(v)]); };
    URLSearchParamsPoly.prototype.set = function (k, v) {
      var found = false;
      this._pairs = this._pairs.filter(function (p) {
        if (p[0] === String(k)) { if (!found) { p[1] = String(v); found = true; return true; } return false; }
        return true;
      });
      if (!found) this._pairs.push([String(k), String(v)]);
    };
    URLSearchParamsPoly.prototype.get = function (k) {
      for (var i = 0; i < this._pairs.length; i++) if (this._pairs[i][0] === String(k)) return this._pairs[i][1];
      return null;
    };
    URLSearchParamsPoly.prototype.has = function (k) { return this.get(k) !== null; };
    URLSearchParamsPoly.prototype.delete = function (k) {
      this._pairs = this._pairs.filter(function (p) { return p[0] !== String(k); });
    };
    URLSearchParamsPoly.prototype.toString = function () {
      return this._pairs.map(function (p) {
        return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]);
      }).join('&');
    };
    w.URLSearchParams = URLSearchParamsPoly;
  }

  // URL.prototype.searchParams bridge (M47 URL lacks it entirely)
  if (w.URL && !w.URL.prototype.searchParams) {
    var NativeURL = w.URL;
    w.URL = function (url, base) {
      var u = base !== undefined ? new NativeURL(url, base) : new NativeURL(url);
      var params = new w.URLSearchParams(u.search);
      Object.defineProperty(u, 'searchParams', {
        get: function () { return params; },
        configurable: true
      });
      // Keep url.search in sync when params mutate: wrap mutators.
      ['append', 'set', 'delete'].forEach(function (m) {
        var orig = params[m] && params[m].bind(params);
        if (orig) params[m] = function () {
          var r = orig.apply(null, arguments);
          u.search = params.toString();
          return r;
        };
      });
      return u;
    };
    w.URL.prototype = NativeURL.prototype;
    w.URL.createObjectURL = NativeURL.createObjectURL && NativeURL.createObjectURL.bind(NativeURL);
    w.URL.revokeObjectURL = NativeURL.revokeObjectURL && NativeURL.revokeObjectURL.bind(NativeURL);
  }

  // AbortController stub (Chrome 66+). fetch on M47 ignores `signal`,
  // so a no-op implementation is enough to keep code paths alive.
  if (typeof w.AbortController !== 'function') {
    w.AbortController = function () {
      this.signal = { aborted: false };
    };
    w.AbortController.prototype.abort = function () {
      this.signal.aborted = true;
    };
  }

  // Element.prototype.remove (Chrome 23+; safe no-op guard)
  if (w.Element && !w.Element.prototype.remove) {
    w.Element.prototype.remove = function () {
      if (this.parentNode) this.parentNode.removeChild(this);
    };
  }

  // Array.prototype.find / findIndex safety (Chrome 45+; M47 ok, guard anyway)
  if (!Array.prototype.find) {
    Array.prototype.find = function (fn, thisArg) {
      for (var i = 0; i < this.length; i++) {
        if (fn.call(thisArg, this[i], i, this)) return this[i];
      }
      return undefined;
    };
  }
  if (!Array.prototype.findIndex) {
    Array.prototype.findIndex = function (fn, thisArg) {
      for (var i = 0; i < this.length; i++) {
        if (fn.call(thisArg, this[i], i, this)) return i;
      }
      return -1;
    };
  }

  // String.prototype.startsWith / endsWith / includes (Chrome 41+; guard anyway)
  if (!String.prototype.startsWith) {
    String.prototype.startsWith = function (s, pos) {
      return this.substr(pos || 0, s.length) === s;
    };
  }
  if (!String.prototype.endsWith) {
    String.prototype.endsWith = function (s) {
      return this.slice(-s.length) === s;
    };
  }
  if (!String.prototype.includes) {
    String.prototype.includes = function (s, pos) {
      return this.indexOf(s, pos) !== -1;
    };
  }

  // Number.isFinite / isNaN (Chrome 19+/34+; guard anyway)
  if (!Number.isFinite) Number.isFinite = function (v) { return typeof v === 'number' && isFinite(v); };
  if (!Number.isNaN) Number.isNaN = function (v) { return typeof v === 'number' && v !== v; };

  // Array.from / Object.assign (Chrome 45+; guard anyway)
  if (!Array.from) {
    Array.from = function (iter) {
      var out = [];
      if (!iter) return out;
      if (typeof iter.length === 'number') {
        for (var i = 0; i < iter.length; i++) out.push(iter[i]);
      } else if (iter.forEach) {
        iter.forEach(function (v) { out.push(v); });
      }
      return out;
    };
  }
  if (!Object.assign) {
    Object.assign = function (target) {
      for (var i = 1; i < arguments.length; i++) {
        var src = arguments[i];
        for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
      }
      return target;
    };
  }
})();

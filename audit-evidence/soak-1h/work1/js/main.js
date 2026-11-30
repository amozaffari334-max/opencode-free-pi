(function (root, factory) {
  'use strict';

  var api = factory();

  // Export for Node (CommonJS) and expose a browser global for the page.
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ContactValidation = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ------------------------------------------------------------------
     Validation helpers (pure, no DOM access)
     ------------------------------------------------------------------ */
  var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  function toTrimmedString(value) {
    return String(value == null ? '' : value).trim();
  }

  function validateName(value) {
    var trimmed = toTrimmedString(value);
    if (!trimmed) return 'Please enter your name.';
    if (trimmed.length < 2) return 'Name must be at least 2 characters.';
    return '';
  }

  function validateEmail(value) {
    var trimmed = toTrimmedString(value);
    if (!trimmed) return 'Please enter your email address.';
    if (!EMAIL_PATTERN.test(trimmed)) return 'Please enter a valid email address.';
    return '';
  }

  function validateMessage(value) {
    var trimmed = toTrimmedString(value);
    if (!trimmed) return 'Please enter a message.';
    if (trimmed.length < 10) return 'Message must be at least 10 characters.';
    return '';
  }

  var validators = {
    name: validateName,
    email: validateEmail,
    message: validateMessage
  };

  function validateField(key, value) {
    var validator = validators[key];
    return validator ? validator(value) : '';
  }

  function validateForm(values) {
    values = values || {};
    var errors = {};
    Object.keys(validators).forEach(function (key) {
      var message = validators[key](values[key]);
      if (message) errors[key] = message;
    });
    return errors;
  }

  function isValidForm(values) {
    return Object.keys(validateForm(values)).length === 0;
  }

  /* ------------------------------------------------------------------
     Theme toggle (dark mode)
     ------------------------------------------------------------------ */
  var THEME_KEY = 'theme';

  function getStoredTheme() {
    try {
      var value = window.localStorage.getItem(THEME_KEY);
      return value === 'light' || value === 'dark' ? value : null;
    } catch (error) {
      return null;
    }
  }

  function getSystemTheme() {
    if (!window.matchMedia) return 'light';
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function updateThemeToggle(theme) {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    Array.prototype.forEach.call(buttons, function (button) {
      var isDark = theme === 'dark';
      var icon = button.querySelector('.theme-toggle-icon');

      button.setAttribute('aria-pressed', isDark ? 'true' : 'false');

      if (icon) icon.textContent = isDark ? '🌙' : '☀️';
    });
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    updateThemeToggle(theme);
  }

  function initThemeToggle() {
    var root = document.documentElement;
    var theme = root.getAttribute('data-theme');

    if (theme !== 'light' && theme !== 'dark') {
      theme = getStoredTheme() || getSystemTheme();
      root.setAttribute('data-theme', theme);
    }

    var buttons = document.querySelectorAll('[data-theme-toggle]');
    Array.prototype.forEach.call(buttons, function (button) {
      button.addEventListener('click', function () {
        var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';

        try {
          window.localStorage.setItem(THEME_KEY, next);
        } catch (error) {
          // Storage may be unavailable (private mode, blocked cookies); the
          // theme still changes for the current page.
        }

        applyTheme(next);
      });
    });

    updateThemeToggle(theme);

    // If the visitor has not made an explicit choice, follow the OS setting.
    if (window.matchMedia) {
      var query = window.matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () {
        if (!getStoredTheme()) applyTheme(getSystemTheme());
      };

      if (typeof query.addEventListener === 'function') {
        query.addEventListener('change', onChange);
      } else if (typeof query.addListener === 'function') {
        query.addListener(onChange);
      }
    }

    // Keep the theme in sync when it changes in another tab.
    window.addEventListener('storage', function (event) {
      if (event.key !== THEME_KEY) return;
      applyTheme(getStoredTheme() || getSystemTheme());
    });
  }

  /* ------------------------------------------------------------------
     Mobile navigation toggle
     ------------------------------------------------------------------ */
  function initNavigation() {
    var nav = document.querySelector('header nav');
    if (!nav) return;

    // Guard against double-initialisation if the script is included twice.
    if (nav.getAttribute('data-nav-enhanced') === 'true') return;
    if (!nav.querySelector('a')) return;
    nav.setAttribute('data-nav-enhanced', 'true');

    // Prefer an existing list so the page keeps its list semantics; otherwise
    // group the loose links so they can be shown/hidden as a single unit.
    var list = nav.querySelector('ul');
    var ownsList = false;

    if (!list) {
      list = document.createElement('div');
      list.className = 'nav-links';
      ownsList = true;
      Array.prototype.slice.call(nav.querySelectorAll('a')).forEach(function (link) {
        list.appendChild(link);
      });
    } else if (!list.classList.contains('nav-list')) {
      list.classList.add('nav-links');
    }

    if (!list.id) list.id = 'primary-nav';

    var toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'nav-toggle';
    toggle.setAttribute('aria-controls', list.id);
    toggle.setAttribute('aria-expanded', 'false');

    var bars = document.createElement('span');
    bars.className = 'nav-toggle-bar';
    bars.setAttribute('aria-hidden', 'true');

    var label = document.createElement('span');
    label.className = 'nav-toggle-text';
    label.textContent = 'Menu';

    toggle.appendChild(bars);
    toggle.appendChild(label);

    nav.insertBefore(toggle, nav.firstChild);
    if (ownsList) nav.appendChild(list);
    nav.classList.add('nav-js');

    // The landing page stacks its navigation at a wider breakpoint than the
    // shared stylesheet, so pick the breakpoint that matches this nav.
    var breakpoint = nav.classList.contains('site-nav')
      ? '(max-width: 767.98px)'
      : '(max-width: 479.98px)';
    var mobile = window.matchMedia(breakpoint);
    var open = false;

    function setListVisible(visible) {
      // Inline display is needed because rules such as `.nav-list { display:
      // flex }` override the `hidden` attribute.
      list.hidden = !visible;
      list.style.display = visible ? '' : 'none';
    }

    function render() {
      var isMobile = mobile.matches;

      toggle.hidden = !isMobile;
      setListVisible(!isMobile || open);
      toggle.setAttribute('aria-expanded', isMobile && open ? 'true' : 'false');
      nav.classList.toggle('nav-open', isMobile && open);
      label.textContent = isMobile && open ? 'Close' : 'Menu';
    }

    function setOpen(next, focusFirstLink) {
      open = !!next;
      render();

      if (open && focusFirstLink) {
        var first = list.querySelector('a');
        if (first) first.focus();
      }
    }

    toggle.addEventListener('click', function () {
      setOpen(!open, !open);
    });

    list.addEventListener('click', function (event) {
      var target = event.target;
      if (target && target.closest && target.closest('a')) {
        setOpen(false, false);
        if (mobile.matches) toggle.focus();
      }
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && open && mobile.matches) {
        setOpen(false, false);
        toggle.focus();
      }
    });

    document.addEventListener('click', function (event) {
      if (!open || !mobile.matches) return;
      if (!nav.contains(event.target)) setOpen(false, false);
    });

    function onBreakpointChange() {
      if (!mobile.matches) open = false;
      render();
    }

    if (typeof mobile.addEventListener === 'function') {
      mobile.addEventListener('change', onBreakpointChange);
    } else if (typeof mobile.addListener === 'function') {
      mobile.addListener(onBreakpointChange);
    }

    render();
  }

  /* ------------------------------------------------------------------
     Contact form validation with inline error messages
     ------------------------------------------------------------------ */
  function initContactForm() {
    var form = document.getElementById('contact-form');
    if (!form) return;

    var status = document.getElementById('form-status');

    var fields = {
      name: {
        input: document.getElementById('name'),
        error: document.getElementById('name-error'),
        validate: validateName
      },
      email: {
        input: document.getElementById('email'),
        error: document.getElementById('email-error'),
        validate: validateEmail
      },
      message: {
        input: document.getElementById('message'),
        error: document.getElementById('message-error'),
        validate: validateMessage
      }
    };

    function setStatus(message, kind) {
      if (!status) return;
      status.textContent = message;
      status.classList.remove('is-error', 'is-success');
      if (kind) status.classList.add('is-' + kind);
    }

    function errorElement(field) {
      if (field.error) return field.error;

      // Fallback: create the inline error element if the markup lacks one.
      var error = document.createElement('span');
      error.className = 'error';
      error.id = (field.input.id || 'field') + '-error';
      error.setAttribute('aria-live', 'polite');
      field.input.parentNode.insertBefore(error, field.input.nextSibling);
      field.error = error;
      return error;
    }

    function showError(field, message) {
      if (!field.input) return;

      var error = errorElement(field);
      error.textContent = message;
      field.input.setAttribute('aria-invalid', message ? 'true' : 'false');

      // Keep the error associated with the field for assistive technology.
      var describedBy = (field.input.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter(Boolean);

      if (error.id && describedBy.indexOf(error.id) === -1) {
        describedBy.push(error.id);
        field.input.setAttribute('aria-describedby', describedBy.join(' '));
      }

      var container = field.input.parentNode;
      if (container && container.classList) {
        container.classList.toggle('has-error', !!message);
      }
    }

    function validateField(key) {
      var field = fields[key];
      if (!field || !field.input) return true;

      var message = field.validate(field.input.value);
      showError(field, message);
      return !message;
    }

    Object.keys(fields).forEach(function (key) {
      var field = fields[key];
      if (!field.input) return;

      // Ensure the error element exists and is linked up front.
      showError(field, '');

      field.input.addEventListener('blur', function () {
        validateField(key);
      });

      field.input.addEventListener('input', function () {
        if (field.input.getAttribute('aria-invalid') === 'true') {
          validateField(key);
        }
        setStatus('');
      });
    });

    form.addEventListener('submit', function (event) {
      event.preventDefault();

      var firstInvalid = null;

      Object.keys(fields).forEach(function (key) {
        var field = fields[key];
        if (!field.input) return;

        var message = field.validate(field.input.value);
        showError(field, message);

        if (message && !firstInvalid) firstInvalid = field.input;
      });

      if (firstInvalid) {
        firstInvalid.focus();
        setStatus('Please fix the errors above and try again.', 'error');
        return;
      }

      setStatus('Thanks! Your message has been sent.', 'success');
      form.reset();

      Object.keys(fields).forEach(function (key) {
        if (fields[key].input) showError(fields[key], '');
      });
    });
  }

  /* ------------------------------------------------------------------
     Footer year
     ------------------------------------------------------------------ */
  function initFooterYear() {
    var nodes = document.querySelectorAll('[data-year]');
    if (!nodes.length) return;

    var year = String(new Date().getFullYear());
    Array.prototype.forEach.call(nodes, function (node) {
      node.textContent = year;
    });
  }

  // Only touch the DOM when running in a browser.
  if (typeof document !== 'undefined') {
    initThemeToggle();
    initNavigation();
    initContactForm();
    initFooterYear();
  }

  return {
    validateName: validateName,
    validateEmail: validateEmail,
    validateMessage: validateMessage,
    validateField: validateField,
    validateForm: validateForm,
    isValidForm: isValidForm,
    validators: validators
  };
});
